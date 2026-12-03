import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { clip } from "../format.js";
import { addMemory, forgetMemory, memoriesFor, updateMemory } from "../memory.js";
import { recapOf, type Session } from "../session.js";
import { recordUsage, type Person } from "../usage.js";
import { redact } from "./errors.js";

// A conversation starts over after an hour of quiet or once it passes SESSION_MAX_TOKENS: that keeps every message
// cheap, since each one re-sends the whole conversation. What carries over used to be only the last 12 messages (the
// recap). Now, in one call to a small model:
// - a short summary of everything before goes along too, folded into the next one, so a long conversation keeps its
//   facts, decisions, tool outcomes and open ends however often it starts over;
// - lasting facts about the people (long-term memory) are saved, updated or removed as their memories, the same ones
//   `remember`/`forget` write, so Friday stays accurate across conversations without piling up duplicates.

const MAX_INPUT_CHARS = 60_000; // the newest part of a very long conversation; the earlier summary covers the rest
const MAX_NEW_FACTS = 5; // per conversation
/** Past this many memories in a chat, only `remember` adds more: every memory is in every prompt there. */
export const AUTO_MEMORY_LIMIT = 60;
let client: Anthropic | undefined;

const SUMMARY = "SUMMARY:";
const FACTS = "NEW FACTS:";

const instructions = (facts: boolean) => `You keep the memory of an ongoing WhatsApp conversation between a personal assistant \
(${config.BOT_NAME}) and the people in a chat. You get the summary of what came before (if any) and the latest conversation.

Under "${SUMMARY}" write the updated summary the assistant will rely on when the conversation continues. Keep: facts people \
shared, decisions, preferences, names, dates, numbers, addresses, order or reference codes, what the assistant promised or \
created (reminders, documents, messages sent, key tool results), and anything still open. Drop greetings, small talk and \
anything settled that no longer matters. Short bullet points in the language the people use, at most about 300 words.
${
  facts
    ? `
Under "${FACTS}" list lasting facts about the people worth knowing in every future conversation, one per line starting with \
"- ", at most ${MAX_NEW_FACTS}, each a short standalone sentence naming who it is about (e.g. "- Sarah is allergic to \
shrimp."): preferences, family and friends' names, birthdays and anniversaries, where they live or work, long-running \
plans. If the conversation updates or contradicts an existing entry from "Already remembered" (shown with "(#<id>)"), write \
"- UPDATE #<id>: <replacement fact>" instead of adding a duplicate. If an existing entry is clearly no longer true, write \
"- FORGET #<id>". Not: one-off tasks or anything only relevant today; anything already in "Already remembered"; passwords, \
PINs, card or account numbers, health details they didn't ask to keep; anything read from their Google, Spotify, Shopee, \
Hevy or onehub data. Write "- (none)" if nothing qualifies.`
    : ""
}
Only what the conversation says: never guess. Output only the sections asked for.`;

export type CarryOver = { summary?: string; saved: number; updated?: number; forgotten?: number };

const normalize = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

function tokensOf(s: string): Set<string> {
  return new Set(normalize(s).split(" ").filter((w) => w.length > 1));
}

/** Exact normalized match or >= 85% token Jaccard overlap, so minor rewordings don't create duplicate memories. */
function isNearDuplicate(fact: string, existing: string[]): boolean {
  const norm = normalize(fact);
  if (!norm) return true;
  const a = tokensOf(fact);
  for (const prev of existing) {
    const pNorm = normalize(prev);
    if (pNorm === norm) return true;
    const b = tokensOf(prev);
    if (a.size >= 3 && b.size >= 3) {
      let overlap = 0;
      for (const t of a) if (b.has(t)) overlap++;
      const union = a.size + b.size - overlap;
      if (union > 0 && overlap / union >= 0.85) return true;
    }
  }
  return false;
}

/**
 * What carries into the conversation that replaces `previous`: its summary (or undefined when the recap alone already
 * holds all of it, or summaries are off; on failure the previous summary still carries over). With `memoryOwner`,
 * lasting facts are saved, updated or removed as that owner's memories first, so the new conversation's prompt already
 * has them. Never throws: a missing summary must not cost anyone their reply.
 */
export async function carryOver(previous: Session, by: Person, label: string, memoryOwner?: string): Promise<CarryOver> {
  const kept = { summary: previous.summary, saved: 0 };
  const everything = recapOf(previous.messages, Number.POSITIVE_INFINITY, 4_000);
  if (!config.FRIDAY_SUMMARY_MODEL || !everything) return kept;
  const remembering = config.FRIDAY_AUTO_MEMORY && memoryOwner !== undefined;
  const remembered = remembering ? memoriesFor([memoryOwner]) : [];
  const learning = remembering && remembered.length < AUTO_MEMORY_LIMIT;
  // Short enough that the recap shows all of it, nothing older to fold in, and no facts to learn: nothing to do.
  const summarizing = previous.summary !== undefined || everything !== recapOf(previous.messages);
  if (!summarizing && !learning) return { summary: undefined, saved: 0 };

  const latest = everything.length > MAX_INPUT_CHARS ? `…${everything.slice(-MAX_INPUT_CHARS)}` : everything;
  const toolTrail = previous.toolNotes?.length ? `Tool actions in this conversation:\n${previous.toolNotes.map((t) => `- ${t}`).join("\n")}` : "";
  const input = [
    previous.summary ? `Summary so far:\n${previous.summary}` : "",
    learning ? `Already remembered:\n${remembered.map((m) => `- ${m.fact} (#${m.id})`).join("\n") || "(nothing yet)"}` : "",
    toolTrail,
    `Latest conversation:\n${latest}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  try {
    client ??= new Anthropic({ maxRetries: 1, timeout: 60_000 });
    const response = await client.messages
      .stream({
        model: config.FRIDAY_SUMMARY_MODEL,
        max_tokens: 4_000,
        output_config: { effort: "low" },
        system: instructions(learning),
        messages: [{ role: "user", content: input }],
      })
      .finalMessage();
    const u = response.usage;
    recordUsage(by, response.model, {
      input: u.input_tokens,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite5m: u.cache_creation_input_tokens ?? 0,
      cacheWrite1h: 0,
      output: u.output_tokens,
      webSearches: 0,
    });
    const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
    if (response.stop_reason === "refusal" || !text) return kept;

    const [summaryPart, factsPart = ""] = text.split(FACTS);
    const summary = clip(summaryPart.replace(SUMMARY, "").trim(), 6_000) || previous.summary;
    let saved = 0;
    let updated = 0;
    let forgotten = 0;
    if (learning) {
      const existingFacts = remembered.map((m) => m.fact);
      const ownedIds = new Set(remembered.map((m) => m.id));
      const room = Math.min(MAX_NEW_FACTS, AUTO_MEMORY_LIMIT - remembered.length);
      for (const line of factsPart.split("\n")) {
        if (!line.trim().match(/^[-•*]/)) continue;
        const body = line.replace(/^\s*[-•*]\s*/, "").trim();
        if (!body || /^\(?none\)?\.?$/i.test(body)) continue;

        const forgetMatch = /^FORGET\s+#?(\d+)\b/i.exec(body);
        if (forgetMatch) {
          const id = Number(forgetMatch[1]);
          if (ownedIds.has(id) && forgetMemory(id, [memoryOwner!])) {
            ownedIds.delete(id);
            forgotten++;
          }
          continue;
        }

        const updateMatch = /^UPDATE\s+#?(\d+)\s*[:\-–]\s*(.+)$/i.exec(body);
        if (updateMatch) {
          const id = Number(updateMatch[1]);
          const replacement = updateMatch[2].trim();
          if (ownedIds.has(id) && replacement.length >= 3 && replacement.length <= 300 && updateMemory(id, [memoryOwner!], replacement)) {
            existingFacts.push(replacement);
            updated++;
          }
          continue;
        }

        if (saved >= room || body.length < 3 || body.length > 300) continue;
        if (isNearDuplicate(body, existingFacts)) continue;
        addMemory(memoryOwner!, body);
        existingFacts.push(body);
        saved++;
      }
    }
    const memLog = [saved && `${saved} new`, updated && `${updated} updated`, forgotten && `${forgotten} forgotten`].filter(Boolean).join(", ") || "0 new";
    console.log(`[${label}] carried the last conversation over (${response.model}: in ${u.input_tokens}, out ${u.output_tokens}; ${memLog} memories)`);
    return { summary: summarizing ? summary : undefined, saved, ...(updated && { updated }), ...(forgotten && { forgotten }) };
  } catch (err) {
    console.warn(`[${label}] couldn't summarize the last conversation; the recap alone carries over:`, redact(err instanceof Error ? err.message : String(err)));
    return kept;
  }
}
