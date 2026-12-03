import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { clip } from "../format.js";
import { addMemory, memoriesFor } from "../memory.js";
import { recapOf, type Session } from "../session.js";
import { recordUsage, type Person } from "../usage.js";
import { redact } from "./errors.js";

// A conversation starts over after an hour of quiet or once it passes SESSION_MAX_TOKENS: that keeps every message
// cheap, since each one re-sends the whole conversation. What carries over used to be only the last 12 messages (the
// recap). Now, in one call to a small model:
// - a short summary of everything before goes along too, folded into the next one, so a long conversation keeps its
//   facts, decisions and open ends however often it starts over;
// - lasting facts about the people (long-term memory) are saved as their memories, the same ones `remember` writes,
//   so Friday knows them in every later conversation even if nobody said "remember this". Only into the chat's own
//   memories (the person's, or the group's), never shared ones, and never what the prompt keeps out of memories.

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
created (reminders, documents, messages sent), and anything still open. Drop greetings, small talk and anything settled that \
no longer matters. Short bullet points in the language the people use, at most about 300 words.
${
  facts
    ? `
Under "${FACTS}" list lasting facts about the people worth knowing in every future conversation, one per line starting with \
"- ", at most ${MAX_NEW_FACTS}, each a short standalone sentence naming who it is about (e.g. "- Sarah is allergic to \
shrimp."): preferences, family and friends' names, birthdays and anniversaries, where they live or work, long-running \
plans. Not: one-off tasks or anything only relevant today; anything already in "Already remembered"; passwords, PINs, \
card or account numbers, health details they didn't ask to keep; anything read from their Google, Spotify, Shopee, Hevy or \
onehub data. Write "- (none)" if nothing qualifies.`
    : ""
}
Only what the conversation says: never guess. Output only the sections asked for.`;

export type CarryOver = { summary?: string; saved: number };

/**
 * What carries into the conversation that replaces `previous`: its summary (or undefined when the recap alone already
 * holds all of it, or summaries are off; on failure the previous summary still carries over). With `memoryOwner`,
 * lasting facts are saved as that owner's memories first, so the new conversation's prompt already has them.
 * Never throws: a missing summary must not cost anyone their reply.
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
  const input = [
    previous.summary ? `Summary so far:\n${previous.summary}` : "",
    learning ? `Already remembered:\n${remembered.map((m) => `- ${m.fact}`).join("\n") || "(nothing yet)"}` : "",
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
    if (learning) {
      const known = new Set(remembered.map((m) => m.fact.trim().toLowerCase()));
      const room = Math.min(MAX_NEW_FACTS, AUTO_MEMORY_LIMIT - remembered.length);
      for (const line of factsPart.split("\n")) {
        const fact = line.replace(/^\s*[-•*]\s*/, "").trim();
        if (saved >= room || !line.trim().match(/^[-•*]/) || fact.length < 3 || fact.length > 300 || /^\(?none\)?\.?$/i.test(fact)) continue;
        if (known.has(fact.toLowerCase())) continue;
        addMemory(memoryOwner!, fact);
        known.add(fact.toLowerCase());
        saved++;
      }
    }
    console.log(`[${label}] carried the last conversation over (${response.model}: in ${u.input_tokens}, out ${u.output_tokens}; ${saved} new memories)`);
    return { summary: summarizing ? summary : undefined, saved };
  } catch (err) {
    console.warn(`[${label}] couldn't summarize the last conversation; the recap alone carries over:`, redact(err instanceof Error ? err.message : String(err)));
    return kept;
  }
}
