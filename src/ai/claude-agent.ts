import fs from "node:fs";
import path from "node:path";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { BetaContentBlockParam, BetaToolUnion, BetaUsage } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Conversation } from "../agent.js";
import { config } from "../config.js";
import { db } from "../db.js";
import { clip, SKIP, toWhatsApp } from "../format.js";
import { currentModel, personOf } from "../model.js";
import { recordTool } from "../monitor.js";
import { isStale, recapOf, type Session } from "../session.js";
import { recordUsage } from "../usage.js";
import { AiError, type AiErrorKind, redact } from "./errors.js";
import { Semaphore, type AiProvider } from "./provider.js";
import { logTool } from "./toollog.js";
import { hasAgentTranscript, onSessionInvalidated, projectsDir } from "./transcripts.js";

// Runs a turn through the Claude Agent SDK: the Claude Code harness, with Friday's tools served to it in-process over
// MCP. It authenticates with ANTHROPIC_API_KEY and nothing else: Anthropic doesn't allow a Claude subscription
// (claude.ai sign-in, CLAUDE_CODE_OAUTH_TOKEN) to serve other people's requests, which is all Friday does.
//
// Claude Code is a coding agent; here it may do nothing but talk, use Friday's tools and search the web. Its own
// tools (shell, files, subagents…) are switched off three ways (not offered, forbidden, and denied by "dontAsk" unless
// listed), its settings and CLAUDE.md files aren't read, and it runs in an empty folder under Friday's data.
//
// Between quick back-and-forth turns in the same chat, a finished process may stay warm for CLAUDE_AGENT_IDLE_SECONDS
// so follow-up messages skip process cold-start. It is evicted immediately when another chat needs a slot, when the
// session resets/expires, or when the idle timer fires.
//
// The SDK and MCP modules load on the first turn, not at startup: Friday's heap is capped at 192 MB and the default
// provider never needs them.

const SERVER = "friday";
const PREFIX = `mcp__${SERVER}__`;
const MAX_STEPS = 12; // as in agent.ts
/** Auto-enable Claude Code's deferred tool search once a chat exposes this many Friday MCP tools. */
const TOOL_SEARCH_THRESHOLD = 25;
/** Claude Code's own tools that stand in for the Messages API's server-side web tools. */
const WEB_TOOLS: Record<string, string> = { web_search: "WebSearch", web_fetch: "WebFetch" };
/** Never available, whatever else is configured. */
const FORBIDDEN = ["Bash", "BashOutput", "KillShell", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "Agent", "Task", "Skill", "TodoWrite", "ExitPlanMode"];
/** Auxiliary subdirs under CLAUDE_CONFIG_DIR that can accumulate temporary/debug files over time. */
const CACHE_SUBDIRS = ["debug", "todos", "shell-snapshots", "file-history", "paste-cache", "session-env", "plans"];

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => AsyncIterable<SDKMessage>;

const dirs = () => ({ home: config.agentDir, claude: path.join(config.agentDir, "config"), work: path.join(config.agentDir, "work") });

function useToolSearch(customToolCount: number): boolean {
  if (config.CLAUDE_AGENT_TOOL_SEARCH === "on") return true;
  if (config.CLAUDE_AGENT_TOOL_SEARCH === "off") return false;
  return customToolCount >= TOOL_SEARCH_THRESHOLD;
}

/** The Claude Code process's whole environment: what it needs, the API key, and none of Friday's other secrets. */
function childEnv(toolSearch: boolean): Record<string, string> {
  const { home, claude } = dirs();
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG ?? "C.UTF-8",
    TZ: config.TIMEZONE,
    CLAUDE_CONFIG_DIR: claude,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    CLAUDE_AGENT_SDK_CLIENT_APP: "friday",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    // As many retries as the anthropic-api client (3), not Claude Code's 10: a refused key or an outage is told
    // within seconds, not after minutes of backing off.
    CLAUDE_CODE_MAX_RETRIES: "3",
    // Cache writes live an hour, as with anthropic-api (Friday's sessions also last an hour of quiet), not 5 minutes.
    ENABLE_PROMPT_CACHING_1H: "1",
    // Keep small tool lists inline; defer huge tool lists (e.g. admin with all integrations) to shrink cache writes.
    ENABLE_TOOL_SEARCH: toolSearch ? "true" : "false",
    // Deliberately absent: ANTHROPIC_AUTH_TOKEN and CLAUDE_CODE_OAUTH_TOKEN, so only the API key can authenticate.
  };
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
}

/** Friday's own tool definitions, as an MCP server the Claude Code process calls back into. */
export async function fridayMcpServer(tools: BetaToolUnion[], call: (name: string, input: unknown) => Promise<{ content: string; isError: boolean }>): Promise<McpServer> {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const custom = tools.flatMap((t) => ("input_schema" in t ? [{ name: t.name, description: t.description ?? "", inputSchema: t.input_schema }] : []));
  const mcp = new McpServer({ name: SERVER, version: "1.0.0" });
  // Friday's schemas are JSON Schema already (from zod), so they're served as they are rather than through zod again.
  mcp.server.registerCapabilities({ tools: {} });
  mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: custom.map((t) => ({ ...t, inputSchema: t.inputSchema as { type: "object" } })) }));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (!custom.some((t) => t.name === req.params.name)) return { content: [{ type: "text", text: `Unknown tool ${req.params.name}.` }], isError: true };
    const result = await call(req.params.name, req.params.arguments ?? {});
    return { content: [{ type: "text", text: result.content }], ...(result.isError && { isError: true }) };
  });
  return mcp;
}

/** Push-driven AsyncIterable<SDKUserMessage> so a warm Claude Code process can accept multiple turns over stdin. */
class MessageStream implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private waiting: ((res: IteratorResult<SDKUserMessage>) => void) | undefined;
  private closed = false;

  push(msg: SDKUserMessage): void {
    if (this.closed) return;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ value: msg, done: false });
    } else {
      this.queue.push(msg);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.queue.length > 0) return Promise.resolve({ value: this.queue.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

const ERROR_KINDS: Record<string, AiErrorKind> = {
  authentication_failed: "auth",
  oauth_org_not_allowed: "auth",
  account_on_hold: "auth",
  verification_required: "auth",
  cloud_credential_error: "auth",
  billing_error: "quota",
  rate_limit: "rate_limit",
  overloaded: "rate_limit",
  invalid_request: "bad_request",
  model_not_found: "bad_request",
  max_output_tokens: "bad_request",
  server_error: "server",
  unknown: "server",
};

type ToolHandler = (name: string, input: unknown) => Promise<{ content: string; isError: boolean }>;

type WarmWorker = {
  chatKey: string;
  sessionId: string;
  model: string;
  toolSig: string;
  effort: string;
  budgetUsd: number;
  toolSearch: boolean;
  expectedMessages: number;
  abort: AbortController;
  stream: MessageStream;
  iterator: AsyncIterator<SDKMessage>;
  setToolHandler: (fn: ToolHandler) => void;
  setBuiltInHandler: (fn: Conversation["onBuiltInTool"]) => void;
  setLabel: (label: string) => void;
  idleTimer?: ReturnType<typeof setTimeout>;
};

type Attempt = { resume?: string; recap?: string; worker?: WarmWorker };
type Outcome = { refused: boolean; sessionId?: string; text: string; tokens: number; toolNotes: string[]; parked?: WarmWorker };

/** Replaces the SDK's query() (tests). */
export const agentDeps: { query?: QueryFn } = {};

export type ClaudeAgentProvider = AiProvider & {
  readonly running: number;
  readonly queued: number;
  readonly warm: number;
  readonly warmHits: number;
  invalidate(chatKey?: string): void;
  prune(now?: number): number;
};

function toolSignature(tools: BetaToolUnion[]): string {
  return tools.map((t) => ("name" in t ? t.name : "")).sort().join(",");
}

function summarizeToolNote(name: string, result: { content: string; isError: boolean }): string {
  const first = result.content.replace(/\s+/g, " ").trim();
  const short = first.length > 180 ? `${clip(first, 180)}…` : first;
  return `${name}${result.isError ? " (error)" : ""}: ${short}`;
}

export function createClaudeAgentProvider(
  deps: { query?: QueryFn } = agentDeps,
  opts: { listenInvalidations?: boolean } = {},
): ClaudeAgentProvider {
  const slots = new Semaphore(config.CLAUDE_AGENT_MAX_CONCURRENT);
  const active = new Set<AbortController>();
  let warmWorker: WarmWorker | undefined;
  let warmHits = 0;
  let stopping = false;

  function closeWorker(worker: WarmWorker | undefined): void {
    if (!worker) return;
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    if (warmWorker === worker) warmWorker = undefined;
    worker.stream.close();
    if (!worker.abort.signal.aborted) worker.abort.abort();
    void worker.iterator.return?.().catch(() => {});
  }

  function parkWorker(worker: WarmWorker): void {
    if (warmWorker && warmWorker !== worker) closeWorker(warmWorker);
    warmWorker = worker;
    worker.idleTimer = setTimeout(() => closeWorker(worker), config.CLAUDE_AGENT_IDLE_SECONDS * 1000);
    worker.idleTimer.unref();
  }

  function takeMatchingWarm(
    session: Session,
    conv: Conversation,
    params: { model: string; toolSig: string; budgetUsd: number; toolSearch: boolean },
  ): WarmWorker | undefined {
    const w = warmWorker;
    if (!w) return undefined;
    const matches =
      w.chatKey === conv.key &&
      session.agentSession !== undefined &&
      w.sessionId === session.agentSession &&
      w.model === params.model &&
      w.toolSig === params.toolSig &&
      w.effort === config.FRIDAY_EFFORT &&
      w.budgetUsd === params.budgetUsd &&
      w.toolSearch === params.toolSearch &&
      w.expectedMessages === session.messages.length - 1 &&
      !w.abort.signal.aborted &&
      (deps.query !== undefined || hasAgentTranscript(w.sessionId));
    if (matches) {
      if (w.idleTimer) clearTimeout(w.idleTimer);
      w.idleTimer = undefined;
      warmWorker = undefined;
      return w;
    }
    // Evict before spawning a new process so total Claude Code processes stay within CLAUDE_AGENT_MAX_CONCURRENT.
    if (slots.running >= config.CLAUDE_AGENT_MAX_CONCURRENT) closeWorker(w);
    return undefined;
  }

  async function attempt(session: Session, conv: Conversation, a: Attempt, acted: { value: boolean }): Promise<Outcome> {
    const { claude, work } = dirs();
    fs.mkdirSync(claude, { recursive: true, mode: 0o700 });
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });

    const last = session.messages.at(-1);
    if (!last || last.role !== "user") throw new AiError("bad_request", "The conversation doesn't end with a user message.");
    const content = (typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content) as BetaContentBlockParam[];
    const prompt = a.recap ? [{ type: "text" as const, text: `Earlier in this conversation (a recap, for context):\n${a.recap}` }, ...content] : content;

    const model = currentModel(conv.key, personOf(conv.key, conv.usageBy.number));
    const mcpTools = conv.tools.flatMap((t) => ("input_schema" in t ? [`${PREFIX}${t.name}`] : []));
    const builtIn = conv.tools.flatMap((t) => ("name" in t && WEB_TOOLS[t.name] ? [WEB_TOOLS[t.name]] : []));
    const allowed = new Set([...builtIn, ...mcpTools]);
    const toolSearch = useToolSearch(mcpTools.length);
    const budgetUsd = conv.maxBudgetUsd ?? 0;
    const toolNotes: string[] = [];

    const runOneTool: ToolHandler = async (name, input) => {
      acted.value = true;
      conv.onToolStart?.(name);
      const started = Date.now();
      const result = await conv.runTool(name, input);
      recordTool(name, !result.isError, Date.now() - started);
      logTool(conv.label, name, result);
      toolNotes.push(summarizeToolNote(name, result));
      return result;
    };

    let worker = a.worker;
    if (worker) {
      worker.setToolHandler(runOneTool);
      worker.setBuiltInHandler(conv.onBuiltInTool);
      worker.setLabel(conv.label);
      worker.stream.push({ type: "user", message: { role: "user", content: prompt as never }, parent_tool_use_id: null });
      warmHits++;
    } else {
      const query = deps.query ?? ((await import("@anthropic-ai/claude-agent-sdk")).query as unknown as QueryFn);
      let currentToolHandler = runOneTool;
      let currentBuiltInHandler = conv.onBuiltInTool;
      let currentLabel = conv.label;
      const mcp = await fridayMcpServer(conv.tools, (name, input) => currentToolHandler(name, input));
      const abort = new AbortController();
      const stream = new MessageStream();
      stream.push({ type: "user", message: { role: "user", content: prompt as never }, parent_tool_use_id: null });

      const options: Options = {
        abortController: abort,
        cwd: work,
        env: childEnv(toolSearch),
        ...(config.CLAUDE_AGENT_EXECUTABLE && { pathToClaudeCodeExecutable: config.CLAUDE_AGENT_EXECUTABLE }),
        // Recorded once per conversation, so it can't drift mid-session and break the cache. Claude Code caches it (with
        // the tools) for an hour, per chat: unlike systemBlocks() for anthropic-api it sends it as one block, so chats
        // don't share the common part.
        systemPrompt: { type: "custom", prompt: session.system, snapshot: true },
        model,
        effort: config.FRIDAY_EFFORT,
        maxTurns: MAX_STEPS,
        ...(budgetUsd > 0 && { maxBudgetUsd: budgetUsd }),
        tools: builtIn,
        allowedTools: [...allowed],
        disallowedTools: FORBIDDEN,
        permissionMode: "dontAsk",
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: { [SERVER]: { type: "sdk", name: SERVER, instance: mcp } },
        ...(a.resume && { resume: a.resume }),
        hooks: {
          // Claude Code runs its web tools itself, not through Friday's MCP server. It waits for this hook before each
          // one, so Friday knows of it before any later tool of the turn (the assistant message may arrive later).
          PreToolUse: [
            {
              matcher: Object.values(WEB_TOOLS).join("|"),
              hooks: [
                async (input) => {
                  if (input.hook_event_name === "PreToolUse") currentBuiltInHandler?.(input.tool_name);
                  return {};
                },
              ],
            },
          ],
        },
        stderr: (data) => {
          const line = redact(data.trim());
          if (line) console.warn(`[${currentLabel}] claude-agent: ${line.slice(0, 500)}`);
        },
      };

      const iterator = query({ prompt: stream, options })[Symbol.asyncIterator]();
      worker = {
        chatKey: conv.key,
        sessionId: a.resume ?? "",
        model,
        toolSig: toolSignature(conv.tools),
        effort: config.FRIDAY_EFFORT,
        budgetUsd,
        toolSearch,
        expectedMessages: 0,
        abort,
        stream,
        iterator,
        setToolHandler: (fn) => (currentToolHandler = fn),
        setBuiltInHandler: (fn) => (currentBuiltInHandler = fn),
        setLabel: (label) => (currentLabel = label),
      };
    }

    const abort = worker.abort;
    active.add(abort);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, config.FRIDAY_AI_TIMEOUT_SECONDS * 1000); // not unref'd: a turn in progress must always come to an end

    const requests = new Map<string, { model: string; usage: BetaUsage }>();
    const said: string[] = [];
    let sessionId: string | undefined = worker.sessionId || undefined;
    let refused = false;
    let failure: AiErrorKind | undefined;
    let result: Extract<SDKMessage, { type: "result" }> | undefined;
    let keepWarm = false;
    try {
      await conv.typing();
      while (true) {
        const next = await worker.iterator.next();
        if (next.done) break;
        const msg = next.value;
        if (msg.type === "system" && msg.subtype === "init") {
          sessionId = msg.session_id;
          worker.sessionId = msg.session_id;
          // The guarantee that no subscription answers anyone: the process must be on the API key.
          if (msg.apiKeySource !== "ANTHROPIC_API_KEY") {
            abort.abort();
            throw new AiError("auth", `Claude Code authenticated with "${msg.apiKeySource}", not ANTHROPIC_API_KEY; refusing to run.`);
          }
        } else if (msg.type === "system" && msg.subtype === "model_refusal_no_fallback") {
          refused = true;
        } else if (msg.type === "system" && msg.subtype === "api_retry") {
          console.warn(`[${conv.label}] claude-agent: retrying a request (${msg.error}, attempt ${msg.attempt}/${msg.max_retries})`);
        } else if (msg.type === "assistant" && msg.parent_tool_use_id === null) {
          // An error arrives as a made-up assistant message ("API Error: …"); it's for logs, not for the chat.
          if (msg.error) {
            failure = ERROR_KINDS[msg.error] ?? "server";
            continue;
          }
          const m = msg.message;
          if (m.id && m.usage) requests.set(m.id, { model: m.model, usage: m.usage });
          if (m.stop_reason === "refusal") refused = true;
          const raw = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
          const text = raw.trim() === SKIP ? "" : toWhatsApp(raw);
          if (text) {
            acted.value = true;
            said.push(text);
            await conv.say(text);
          }
          const toolUse = m.content.find((b) => b.type === "tool_use");
          if (toolUse) {
            if ("name" in toolUse && typeof toolUse.name === "string" && !toolUse.name.startsWith(PREFIX)) {
              conv.onToolStart?.(toolUse.name);
            }
            await conv.typing();
          }
        } else if (msg.type === "result") {
          result = msg;
          break;
        }
      }
      keepWarm =
        result !== undefined &&
        result.subtype === "success" &&
        !result.is_error &&
        !refused &&
        !!sessionId &&
        config.CLAUDE_AGENT_IDLE_SECONDS > 0 &&
        !stopping &&
        (budgetUsd === 0 || result.total_cost_usd < budgetUsd * 0.5);
    } catch (err) {
      if (err instanceof AiError) throw err;
      if (timedOut) throw new AiError("timeout", `The turn took longer than ${config.FRIDAY_AI_TIMEOUT_SECONDS} s.`, { cause: err });
      if (stopping) throw new AiError("crash", "Friday is shutting down.", { cause: err });
      const message = err instanceof Error ? err.message : String(err);
      const missing = (err as NodeJS.ErrnoException)?.code === "ENOENT" || /ENOENT|not found|no such file/i.test(message);
      throw new AiError(failure ?? (missing ? "unavailable" : "crash"), `Claude Code failed: ${message}`, { cause: err });
    } finally {
      clearTimeout(timer);
      active.delete(abort);
      if (!keepWarm) closeWorker(worker);
      // Spent even if the turn failed. Claude Code's own side calls (e.g. inside WebSearch) aren't recorded: the result's
      // modelUsage has them only as a running total for the whole session (docs/ai-provider.md, Known limitations).
      // Each request's usage comes as its reply starts: input and cache are final, output only counts the first
      // tokens (2 of 63 on the first live turn, 3 Dec 2026). The result has the turn's final output and web searches
      // (main loop only: our one model), so with a result those go on its last request. Without one (a crash, a
      // timeout, or a result without usage) the started counts are all there is.
      const turn = result?.usage as Partial<BetaUsage> | undefined;
      const sent = [...requests.values()];
      sent.forEach(({ model: usedModel, usage: u }, i) => {
        const written1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
        const lastReq = i === sent.length - 1;
        recordUsage(conv.usageBy, usedModel, {
          input: u.input_tokens,
          cacheRead: u.cache_read_input_tokens ?? 0,
          cacheWrite5m: (u.cache_creation_input_tokens ?? 0) - written1h,
          cacheWrite1h: written1h,
          output: turn?.output_tokens !== undefined ? (lastReq ? turn.output_tokens : 0) : u.output_tokens,
          webSearches: turn?.output_tokens !== undefined ? (lastReq ? (turn.server_tool_use?.web_search_requests ?? 0) : 0) : (u.server_tool_use?.web_search_requests ?? 0),
        });
      });
    }

    if (!result) throw new AiError(failure ?? "crash", "Claude Code stopped without finishing the turn.");
    const lastUsage = [...requests.values()].at(-1)?.usage;
    const turnOutput = (result.usage as Partial<BetaUsage> | undefined)?.output_tokens;
    const tokens = lastUsage
      ? lastUsage.input_tokens + (lastUsage.cache_read_input_tokens ?? 0) + (lastUsage.cache_creation_input_tokens ?? 0) + (turnOutput ?? lastUsage.output_tokens)
      : session.tokens;
    console.log(
      `[${conv.label}] claude-agent${a.worker ? " (warm)" : ""} ${result.subtype}${result.is_error ? " (error)" : ""}: ${result.num_turns} steps, ${requests.size} requests, ~$${result.total_cost_usd.toFixed(4)}, ${result.duration_ms} ms`,
    );

    if (result.subtype === "error_max_turns") {
      await conv.problem("That took more steps than I allow myself. Tell me how you'd like to continue.");
    } else if (result.subtype === "error_max_budget_usd") {
      await conv.problem("That reached my cost limit for one reply. Tell me how you'd like to continue in smaller parts.");
    } else if (result.subtype !== "success" || result.is_error) {
      if (refused) return { refused, sessionId, text: said.join("\n\n"), tokens, toolNotes };
      const detail = result.subtype === "success" ? `an error: ${result.result}` : `${result.subtype}: ${result.errors.join("; ")}`;
      throw new AiError(failure ?? "server", `Claude Code ended the turn with ${detail}`);
    }
    return { refused, sessionId, text: said.join("\n\n"), tokens, toolNotes, ...(keepWarm && { parked: worker }) };
  }

  const provider: ClaudeAgentProvider = {
    name: "claude-agent-sdk",

    get running() {
      return slots.running;
    },
    get queued() {
      return slots.queued;
    },
    get warm() {
      return warmWorker ? 1 : 0;
    },
    get warmHits() {
      return warmHits;
    },

    invalidate(chatKey?: string) {
      if (!warmWorker) return;
      if (chatKey === undefined || warmWorker.chatKey === chatKey) closeWorker(warmWorker);
    },

    check() {
      const problems: string[] = [];
      if (!process.env.ANTHROPIC_API_KEY) problems.push("ANTHROPIC_API_KEY is missing; claude-agent-sdk authenticates with it alone.");
      if (config.CLAUDE_AGENT_EXECUTABLE && !fs.existsSync(config.CLAUDE_AGENT_EXECUTABLE)) problems.push(`CLAUDE_AGENT_EXECUTABLE (${config.CLAUDE_AGENT_EXECUTABLE}) doesn't exist.`);
      try {
        fs.mkdirSync(config.agentDir, { recursive: true, mode: 0o700 });
        fs.accessSync(config.agentDir, fs.constants.W_OK);
      } catch {
        problems.push(`Can't write to ${config.agentDir} (CLAUDE_AGENT_DIR).`);
      }
      return problems;
    },

    async runTurn(session, conv) {
      if (stopping) throw new AiError("crash", "Friday is shutting down.");
      return slots.run(async () => {
        const acted = { value: false };
        const model = currentModel(conv.key, personOf(conv.key, conv.usageBy.number));
        const mcpCount = conv.tools.filter((t) => "input_schema" in t).length;
        const warm = takeMatchingWarm(session, conv, {
          model,
          toolSig: toolSignature(conv.tools),
          budgetUsd: conv.maxBudgetUsd ?? 0,
          toolSearch: useToolSearch(mcpCount),
        });
        // A provider switch mid-conversation: Claude Code hasn't seen the earlier turns, so it gets their recap.
        const earlier = session.agentSession ? undefined : recapOf(session.messages.slice(0, -1)) || undefined;
        let outcome: Outcome;
        try {
          outcome = await attempt(session, conv, warm ? { worker: warm } : { resume: session.agentSession, recap: earlier }, acted);
        } catch (err) {
          // Once anything was said or done, trying again could say or do it twice.
          if (!(err instanceof AiError) || acted.value || stopping) throw err;
          // If a warm worker died while parked, try resuming its transcript in a fresh process first.
          if (warm && session.agentSession && (err.kind === "crash" || err.kind === "server")) {
            console.warn(`[${conv.label}] claude-agent: warm worker ended (${err.message}); resuming in a fresh process.`);
            try {
              outcome = await attempt(session, conv, { resume: session.agentSession }, acted);
            } catch (retryErr) {
              if (!(retryErr instanceof AiError) || acted.value || stopping) throw retryErr;
              if (!["crash", "server", "bad_request"].includes(retryErr.kind)) throw retryErr;
              console.warn(`[${conv.label}] claude-agent: ${retryErr.message} Trying once more in a new session.`);
              outcome = await attempt(session, conv, { recap: recapOf(session.messages.slice(0, -1)) || undefined }, acted);
            }
          } else {
            const resumed = session.agentSession !== undefined;
            // A resumed conversation that fails outright may have lost its transcript (or broken it): start a new one from
            // the visible history. A crash of a new one gets one more try.
            if (!(resumed ? ["crash", "server", "bad_request"] : ["crash"]).includes(err.kind)) throw err;
            console.warn(`[${conv.label}] claude-agent: ${err.message} Trying once more${resumed ? " in a new session" : ""}.`);
            outcome = await attempt(session, conv, { recap: recapOf(session.messages.slice(0, -1)) || undefined }, acted);
          }
        }
        if (outcome.refused) {
          await conv.problem("Sorry, I can't help with that one.");
          // The refused exchange is forgotten here (agent.ts drops it from `messages`); Claude Code's transcript keeps
          // it, so the next turn starts a new session from the recap instead.
          delete session.agentSession;
          return false;
        }
        if (outcome.sessionId) session.agentSession = outcome.sessionId;
        if (outcome.text) session.messages.push({ role: "assistant", content: [{ type: "text", text: outcome.text }] });
        if (outcome.toolNotes.length) {
          session.toolNotes = [...(session.toolNotes ?? []), ...outcome.toolNotes].slice(-20);
        }
        session.tokens = outcome.tokens;
        if (outcome.parked) {
          outcome.parked.expectedMessages = session.messages.length;
          parkWorker(outcome.parked);
        }
        return true;
      });
    },

    async shutdown() {
      stopping = true;
      closeWorker(warmWorker);
      for (const abort of active) abort.abort();
    },

    /**
     * Deletes Claude Code's copies of conversations no chat points at any more (after /reset, or once a session went
     * stale), plus stale temporary/debug files under CLAUDE_CONFIG_DIR, so disk usage stays bounded.
     */
    prune(now = Date.now()) {
      let removed = 0;
      const projects = projectsDir();
      if (fs.existsSync(projects)) {
        // A stale session is never resumed (its next message starts over from Friday's own copy), so its transcript goes
        // too, also when the chat went quiet and that next message never came.
        const rows = db.prepare("SELECT agent_session, updated_at, tokens FROM sessions WHERE agent_session IS NOT NULL").all() as { agent_session: string; updated_at: number; tokens: number }[];
        const live = new Set(rows.filter((r) => !isStale({ updatedAt: r.updated_at, tokens: r.tokens } as Session, now)).map((r) => r.agent_session));
        for (const project of fs.readdirSync(projects, { withFileTypes: true })) {
          if (!project.isDirectory()) continue;
          const dir = path.join(projects, project.name);
          for (const entry of fs.readdirSync(dir)) {
            const id = entry.replace(/\.jsonl$/, "");
            if (live.has(id)) continue;
            const file = path.join(dir, entry);
            if (now - fs.statSync(file).mtimeMs < 3_600_000) continue;
            fs.rmSync(file, { recursive: true, force: true });
            removed++;
          }
        }
      }
      const { claude } = dirs();
      const staleMs = 24 * 3_600_000;
      for (const sub of CACHE_SUBDIRS) {
        const dir = path.join(claude, sub);
        if (!fs.existsSync(dir)) continue;
        for (const entry of fs.readdirSync(dir)) {
          const file = path.join(dir, entry);
          try {
            if (now - fs.statSync(file).mtimeMs < staleMs) continue;
            fs.rmSync(file, { recursive: true, force: true });
            removed++;
          } catch {
            // file may have disappeared concurrently
          }
        }
      }
      return removed;
    },
  };

  if (opts.listenInvalidations) onSessionInvalidated((chatKey) => provider.invalidate(chatKey));
  return provider;
}

export const claudeAgentProvider = createClaudeAgentProvider(agentDeps, { listenInvalidations: true });
