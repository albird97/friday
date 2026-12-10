import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaToolResultBlockParam,
  BetaToolUnion,
  BetaToolUseBlock,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { claudeAgentProvider } from "./ai/claude-agent.js";
import { AiError, aiErrorReply, redact } from "./ai/errors.js";
import { KeyedLock, type AiProvider, type ProviderName } from "./ai/provider.js";
import { carryOver } from "./ai/summary.js";
import { logTool } from "./ai/toollog.js";
import { removeAgentTranscript } from "./ai/transcripts.js";
import { config } from "./config.js";
import { chunk, clip, SKIP, toWhatsApp } from "./format.js";
import { memoriesFor, SHARED } from "./memory.js";
import { currentModel, personOf } from "./model.js";
import { aiFallbackStats, recordFallback, recordTool, recordTurn, type Outcome } from "./monitor.js";
import { buildSystemPrompt, systemBlocks } from "./prompt.js";
import { isStale, loadSession, recapWithTools, saveSession, type Session } from "./session.js";
import { runTool, toolsFor } from "./tools.js";
import { newTurn, readsOutside, type TurnInfo } from "./turn.js";
import type { ChatContext, Outbox, ProgressHandle } from "./types.js";
import { recordUsage, type Person } from "./usage.js";

let client: Anthropic | undefined; // created on first use, once the environment is fully configured

const MAX_STEPS = 12;
const BETAS = [
  "server-side-fallback-2026-07-01", // fallbacks: "default" — if a safety classifier declines, retry on a fallback model
  "thinking-binding-controls-2026-08-01", // drop (rather than reject) thinking blocks if the history ever mismatches
];

/** One ongoing conversation with Claude: where its history lives, what it can do, and where its words go. */
export type Conversation = {
  /** Session id: the chat id, or e.g. "errand:12". */
  key: string;
  /** For log lines. */
  label: string;
  /** Whose token use this is, for /usage. */
  usageBy: Person;
  /**
   * System prompt for a fresh session; `previous` is the stale one it replaces, if any, and `summary` what came before
   * it (src/ai/summary.ts).
   */
  system: (previous: Session | undefined, summary?: string) => string;
  /** Whose memories lasting facts from this conversation go into (src/ai/summary.ts); none for errands. */
  memoryOwner?: string;
  tools: BetaToolUnion[];
  runTool: (name: string, input: unknown) => Promise<{ content: string; isError: boolean }>;
  /** Delivers Claude's visible reply. */
  say: (text: string) => Promise<void>;
  typing: () => Promise<void>;
  /** Tells someone about refusals and errors (for errands: the person who asked, not the other side). */
  problem: (text: string) => Promise<void>;
  /** Optional per-turn cost guard in USD (claude-agent-sdk only; 0 or omitted = unlimited). */
  maxBudgetUsd?: number;
  /** Optional notification when a tool starts running (used for live progress indicators on slow turns). */
  onToolStart?: (toolName: string) => void;
  /**
   * Claude used one of the provider's own tools, which don't go through `runTool`: the API's server-side web search and
   * fetch, or Claude Code's WebSearch and WebFetch. Called before any later tool of the turn runs.
   */
  onBuiltInTool?: (toolName: string) => void;
};

/**
 * After a mid-answer fallback, blocks before the last `fallback` marker that belong to the declined model
 * (thinking, unfinished tool calls) must not be sent back. Everything else is replayed verbatim.
 */
function echoable(content: BetaContentBlock[]): BetaContentBlockParam[] {
  const boundary = content.findLastIndex((b) => b.type === "fallback");
  if (boundary < 0) return content as BetaContentBlockParam[];
  const answered = new Set(content.flatMap((b) => ("tool_use_id" in b ? [b.tool_use_id] : [])));
  return content.filter(
    (b, i) =>
      i >= boundary ||
      b.type === "text" ||
      (b.type === "server_tool_use" && answered.has(b.id)) ||
      ("tool_use_id" in b && answered.has(b.tool_use_id)),
  ) as BetaContentBlockParam[];
}

/** Runs Claude until it has answered, executing tools along the way. Returns false on a refusal. */
async function runTurn(session: Session, conv: Conversation): Promise<boolean> {
  for (let step = 0; step < MAX_STEPS; step++) {
    await conv.typing();
    client ??= new Anthropic({ maxRetries: 3, timeout: config.FRIDAY_AI_TIMEOUT_SECONDS * 1000 });
    const response = await client.beta.messages
      .stream({
        model: currentModel(conv.key, personOf(conv.key, conv.usageBy.number)),
        max_tokens: 32_000,
        betas: BETAS,
        fallbacks: "default",
        thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
        output_config: { effort: config.FRIDAY_EFFORT },
        cache_control: { type: "ephemeral" },
        system: systemBlocks(session.system),
        tools: conv.tools,
        messages: session.messages,
      })
      .finalMessage();

    const u = response.usage;
    session.tokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + u.output_tokens;
    const written1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    recordUsage(conv.usageBy, response.model, {
      input: u.input_tokens,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite5m: (u.cache_creation_input_tokens ?? 0) - written1h,
      cacheWrite1h: written1h,
      output: u.output_tokens,
      webSearches: u.server_tool_use?.web_search_requests ?? 0,
    });
    console.log(
      `[${conv.label}] ${response.model} ${response.stop_reason}: in ${u.input_tokens} + cached ${u.cache_read_input_tokens ?? 0} + written ${u.cache_creation_input_tokens ?? 0}, out ${u.output_tokens}`,
    );

    if (response.stop_reason === "refusal") {
      await conv.problem("Sorry, I can't help with that one.");
      return false;
    }

    session.messages.push({ role: "assistant", content: echoable(response.content) });
    // The API already ran its own tools within this response, so they come before any tool run below.
    for (const block of response.content) if (block.type === "server_tool_use") conv.onBuiltInTool?.(block.name);

    const raw = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const text = raw.trim() === SKIP ? "" : toWhatsApp(raw);
    if (text) await conv.say(text);

    if (response.stop_reason === "pause_turn") continue; // server-side web tools want another round

    const toolUses = response.content.filter((b): b is BetaToolUseBlock => b.type === "tool_use");
    if (toolUses.length === 0) return true;

    const results = await Promise.all(
      toolUses.map(async (use): Promise<BetaToolResultBlockParam> => {
        if (response.stop_reason === "max_tokens") {
          return {
            type: "tool_result",
            tool_use_id: use.id,
            is_error: true,
            content: "Your output hit the length limit, so this input was cut off. Retry with shorter content.",
          };
        }
        conv.onToolStart?.(use.name);
        const started = Date.now();
        const result = await conv.runTool(use.name, use.input);
        recordTool(use.name, !result.isError, Date.now() - started);
        logTool(conv.label, use.name, result);
        const note = `${use.name}${result.isError ? " (error)" : ""}: ${result.content.replace(/\s+/g, " ").trim().slice(0, 180)}`;
        session.toolNotes = [...(session.toolNotes ?? []), note].slice(-20);
        return { type: "tool_result", tool_use_id: use.id, content: result.content, ...(result.isError && { is_error: true }) };
      }),
    );
    session.messages.push({ role: "user", content: results });
  }

  await conv.problem("That took more steps than I allow myself. Tell me how you'd like to continue.");
  return true;
}

/** The original provider: Friday's own loop over the Messages API (runTurn above). */
export const anthropicApiProvider: AiProvider = {
  name: "anthropic-api",
  runTurn,
  check: () => (process.env.ANTHROPIC_API_KEY ? [] : ["ANTHROPIC_API_KEY is missing."]),
};

const providers: Record<ProviderName, AiProvider> = { "anthropic-api": anthropicApiProvider, "claude-agent-sdk": claudeAgentProvider };

/** The provider that answers, and the one tried when it fails before doing anything (if configured and different). */
export function aiProviders(): { primary: AiProvider; fallback?: AiProvider } {
  const primary = providers[config.FRIDAY_AI_PROVIDER];
  const fallback = config.FRIDAY_AI_FALLBACK && config.FRIDAY_AI_FALLBACK !== primary.name ? providers[config.FRIDAY_AI_FALLBACK] : undefined;
  return { primary, ...(fallback && { fallback }) };
}

/** Startup and /status: which providers are set up, and what keeps them from working (without calling Claude). */
export function aiHealth(): { provider: ProviderName; fallback?: ProviderName; problems: string[] } {
  const { primary, fallback } = aiProviders();
  const problems = [...primary.check().map((p) => `${primary.name}: ${p}`), ...(fallback?.check().map((p) => `${fallback.name} (fallback): ${p}`) ?? [])];
  return { provider: primary.name, ...(fallback && { fallback: fallback.name }), problems };
}

/** Live provider queue, warm-worker reuse, and fallback stats for /admin and /status. */
export function aiRuntimeStats() {
  const health = aiHealth();
  const fb = aiFallbackStats();
  return {
    provider: health.provider,
    fallback: health.fallback ?? null,
    problems: health.problems,
    running: claudeAgentProvider.running,
    queued: claudeAgentProvider.queued,
    warm: claudeAgentProvider.warm,
    warmHits: claudeAgentProvider.warmHits,
    fallbacks: fb.count,
    lastFallbackAt: fb.lastAt,
  };
}

/** Stops turns in progress (on shutdown, once the grace period for finishing them is over). */
export async function stopAi(): Promise<void> {
  await Promise.all(Object.values(providers).map((p) => p.shutdown?.()));
}

/**
 * Whether a failed turn may go to the fallback provider. Only failures of the provider itself: not a timeout (the person
 * already waited), a rate limit or quota (the same account behind both), or a request Claude rejected.
 */
function mayFallBack(err: unknown): boolean {
  if (err instanceof AiError) return err.kind === "crash" || err.kind === "unavailable" || err.kind === "server" || err.kind === "auth";
  if (err instanceof Anthropic.RateLimitError || err instanceof Anthropic.BadRequestError || err instanceof Anthropic.PermissionDeniedError) return false;
  return true;
}

function errorReply(err: unknown): string {
  if (err instanceof AiError) return aiErrorReply(err);
  if (err instanceof Anthropic.AuthenticationError) return "My Claude API key isn't working. (Admin: check ANTHROPIC_API_KEY in .env.)";
  if (err instanceof Anthropic.PermissionDeniedError) return "My Claude API key isn't allowed to do that. (Admin: check the key's permissions and model access.)";
  if (err instanceof Anthropic.RateLimitError) return "I'm getting too many requests right now. Try again in a minute.";
  if (err instanceof Anthropic.BadRequestError) {
    return "Something in that message tripped me up (maybe a file that's too large or unsupported). Try again, or send /reset to start fresh.";
  }
  if (err instanceof Anthropic.APIConnectionError) return "I can't reach Claude right now. Check the internet connection and try again.";
  if (err instanceof Anthropic.APIError) return "Claude is having trouble right now. Try again in a moment.";
  return "Sorry, something went wrong on my side. Please try again.";
}

/** A tool result's first sentence on one line: what it did, without the hints meant for Claude. */
const firstSentence = (text: string) => clip(text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s/)[0], 160);

/** Stands in for a failed turn's answer in the session, so Friday knows later what it had already done. */
function partialNote(done: { tool: string; result: string }[], said: string[]): string {
  const did = done.map((d) => `- ${d.tool}: ${firstSentence(d.result)}`).join("\n");
  const told = said.map((s) => `"${clip(s.replace(/\s+/g, " ").trim(), 300)}"`).join(" ");
  return (
    "[My answer to this message failed partway through with an error.\n" +
    (did ? `Already done before it failed:\n${did}\n` : "") +
    (told ? `Already said: ${told}\n` : "") +
    "Nothing else was done. If they ask again, don't redo what's listed here.]"
  );
}

/** What the person is told when a turn fails after it already said or did something. */
function partialReply(done: { tool: string; result: string }[]): string {
  const did = done.map((d) => `- ${firstSentence(d.result)}`).join("\n");
  return (
    (did ? `Something went wrong partway through. This was already done:\n${did}\n` : "Something went wrong partway through, after what I already said above. ") +
    "The rest didn't happen. Tell me what's still needed rather than sending the same request again, so nothing is done twice."
  );
}

/** Runs one provider's turn. Only claude-agent-sdk keeps its own copy of the conversation, so any other turn ends it. */
function turnWith(provider: AiProvider, session: Session, conv: Conversation): Promise<boolean> {
  if (provider.name !== "claude-agent-sdk") delete session.agentSession;
  return provider.runTurn(session, conv);
}

const turns = new KeyedLock();

/**
 * Adds one user turn (`content`: text, images, documents) to a conversation and lets Claude answer it. A conversation
 * runs one turn at a time, whoever calls (bot.ts queues each chat too; this also covers errands and anything new).
 */
export function converse(conv: Conversation, content: BetaContentBlockParam[]): Promise<void> {
  return turns.run(conv.key, () => converseNow(conv, content));
}

/** Resolves once the turn running in conversation `key` (if any) has ended, e.g. to act on what a tool asked for after it. */
export function afterTurn(key: string): Promise<void> {
  return turns.run(key, async () => {});
}

async function converseNow(conv: Conversation, content: BetaContentBlockParam[]): Promise<void> {
  const previous = loadSession(conv.key);
  let session: Session;
  if (previous && !isStale(previous)) session = previous;
  else {
    // Starting over keeps each message cheap; the summary keeps what came before.
    if (previous?.messages.length) await conv.typing();
    const { summary } = previous?.messages.length ? await carryOver(previous, conv.usageBy, conv.label, conv.memoryOwner) : { summary: previous?.summary };
    session = { system: conv.system(previous, summary), messages: [], tokens: 0, updatedAt: Date.now(), ...(summary && { summary }) };
  }
  const checkpoint = session.messages.length;
  const agentSession = session.agentSession;
  const storedAgentSession = previous?.agentSession;
  session.messages.push({ role: "user", content });

  // Whether this turn said or did anything yet: after that, a fallback could say or do it twice. What it did and said is
  // kept, so that a turn failing after it can tell the person and keep it in the conversation.
  let acted = false;
  const done: { tool: string; result: string }[] = [];
  const said: string[] = [];
  const tracked: Conversation = {
    ...conv,
    say: (text) => ((acted = true), said.push(text), conv.say(text)),
    runTool: async (name, input) => {
      acted = true;
      const result = await conv.runTool(name, input);
      if (!result.isError) done.push({ tool: name, result: result.content });
      return result;
    },
  };

  const save = () => {
    session.updatedAt = Date.now();
    saveSession(conv.key, session);
    // A new session (or the other provider) replaced Claude Code's copy: it goes now, as Friday's own did.
    if (storedAgentSession && storedAgentSession !== session.agentSession) removeAgentTranscript(storedAgentSession);
  };

  const { primary, fallback } = aiProviders();
  const started = Date.now();
  let outcome: Outcome = "ok";
  let failure: unknown;
  try {
    let answered: boolean;
    try {
      answered = await turnWith(primary, session, tracked);
    } catch (err) {
      if (!fallback || acted || !mayFallBack(err)) throw err;
      const reason = redact(err instanceof Error ? err.message : String(err));
      console.warn(`[${conv.label}] ${primary.name} failed before answering (${reason}); trying ${fallback.name}.`);
      recordFallback(reason);
      session.messages.length = checkpoint + 1; // just the user's message again
      answered = await turnWith(fallback, session, tracked);
    }
    if (!answered) {
      outcome = "refused";
      session.messages.length = checkpoint; // forget the refused exchange
      if (session === previous && session.agentSession === agentSession) return; // nothing new to save
    }
    save();
  } catch (err) {
    outcome = "failed";
    failure = err;
    console.error(`[${conv.label}] turn failed (${primary.name}${fallback ? `, fallback ${fallback.name}` : ""})`, err instanceof AiError ? `${err.kind}: ${err.message}` : err);
    if (!acted) {
      // The stored session is untouched, so the next message picks up from before this one.
      await conv.problem(errorReply(err)).catch(() => {});
      return;
    }
    // Something was already said or done: forgetting the turn would have a retry do it twice. The session keeps the
    // message and what was done (not the half-finished steps, which the API wouldn't take back), and the person is told.
    session.messages.length = checkpoint + 1;
    session.messages.push({ role: "assistant", content: [{ type: "text", text: partialNote(done, said) }] });
    try {
      save();
    } catch (saveErr) {
      console.error(`[${conv.label}] couldn't save what the failed turn did`, saveErr);
    }
    await conv.problem(partialReply(done)).catch(() => {});
  } finally {
    const { number, name } = conv.usageBy;
    recordTurn({ at: started, chatId: conv.key, chatName: conv.label, number, name, ms: Date.now() - started, outcome }, failure);
  }
}

function progressLabel(toolName: string): string {
  const n = toolName.toLowerCase();
  if (n.includes("web_search") || n.includes("websearch") || n.includes("web_fetch") || n.includes("webfetch")) return "⏳ Sedang mencari informasi di web…";
  if (n.startsWith("create_document") || n.startsWith("create_spreadsheet") || n.startsWith("create_presentation")) return "⏳ Sedang menyiapkan dokumen…";
  if (n.includes("image")) return "⏳ Sedang memproses gambar…";
  if (n.includes("market")) return "⏳ Sedang menganalisis data pasar…";
  if (n.startsWith("onehub") || n.startsWith("panel")) return "⏳ Sedang mengecek data onehub…";
  if (n.startsWith("google")) return "⏳ Sedang mengecek Google…";
  if (n.startsWith("shopee")) return "⏳ Sedang mengecek data Shopee…";
  if (n.startsWith("hevy") || n.includes("workout")) return "⏳ Sedang mengecek data latihan…";
  if (n.startsWith("spotify")) return "⏳ Sedang mengecek Spotify…";
  return "⏳ Sebentar ya, sedang memproses…";
}

/**
 * Answers one incoming message in `chat`. `content` is the user's turn (text, images, documents); `opts.turn` is what
 * the person typed and whether outsiders' text is already in it (without it, the person typed nothing).
 */
export async function respond(
  chat: ChatContext,
  content: BetaContentBlockParam[],
  outbox: Outbox,
  opts?: { maxBudgetUsd?: number; turn?: TurnInfo },
): Promise<void> {
  const turn = opts?.turn ?? newTurn("");
  const maxBudgetUsd = opts?.maxBudgetUsd ?? (chat.isGroup && !chat.sender.isContact && config.FRIDAY_MAX_TASK_USD > 0 ? config.FRIDAY_MAX_TASK_USD : config.FRIDAY_MAX_TURN_USD);
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  let progressPromise: Promise<ProgressHandle | undefined> | undefined;
  let progressHandle: ProgressHandle | undefined;
  let currentLabel = "⏳ Sebentar ya, sedang memproses…";
  let delivered = false;

  const clearProgressTimer = () => {
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = undefined;
    }
  };

  const deliverText = async (text: string, isProblem: boolean) => {
    clearProgressTimer();
    if (progressPromise) {
      progressHandle = await progressPromise.catch(() => undefined);
      progressPromise = undefined;
    }
    const parts = isProblem ? [text] : chunk(text);
    let startIndex = 0;
    if (!delivered && progressHandle?.replace && parts.length > 0) {
      const replace = progressHandle.replace;
      progressHandle = undefined;
      if (await replace(parts[0])) startIndex = 1;
    }
    delivered = true;
    for (let i = startIndex; i < parts.length; i++) {
      await outbox.sendText(chat.chatId, parts[i], chat.replyTo);
    }
  };

  const onToolStart = (toolName: string) => {
    if (delivered || !outbox.sendProgress || config.FRIDAY_PROGRESS_AFTER_SECONDS <= 0) return;
    currentLabel = progressLabel(toolName);
    if (progressHandle) {
      void progressHandle.update(currentLabel).catch(() => {});
      return;
    }
    if (progressTimer || progressPromise) return;
    progressTimer = setTimeout(() => {
      progressTimer = undefined;
      if (delivered || !outbox.sendProgress) return;
      progressPromise = outbox.sendProgress(chat.chatId, currentLabel, chat.replyTo).then((handle) => {
        progressHandle = handle;
        return handle;
      });
    }, config.FRIDAY_PROGRESS_AFTER_SECONDS * 1000);
    progressTimer.unref();
  };

  try {
    await converse(
      {
        key: chat.chatId,
        label: chat.chatName,
        usageBy: chat.sender,
        // Like `remember`: a group's own memories, or the person's; strangers have none.
        ...((chat.isGroup || chat.sender.isContact) && { memoryOwner: chat.isGroup ? chat.chatId : chat.sender.number }),
        system: (previous, summary) => {
          const owners = [SHARED, chat.isGroup ? chat.chatId : chat.sender.number];
          return buildSystemPrompt(chat, memoriesFor(owners), previous ? recapWithTools(previous) : "", summary);
        },
        tools: await toolsFor(chat),
        runTool: (name, input) => runTool(name, input, { chat, outbox, turn }),
        say: (text) => deliverText(text, false),
        typing: () => outbox.typing(chat.chatId),
        problem: (text) => deliverText(text, true),
        onToolStart,
        onBuiltInTool: (name) => {
          if (readsOutside(name)) turn.readOutside = true;
        },
        ...(maxBudgetUsd > 0 && { maxBudgetUsd }),
      },
      content,
    );
  } finally {
    clearProgressTimer();
  }
}
