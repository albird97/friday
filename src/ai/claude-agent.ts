import fs from "node:fs";
import path from "node:path";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { BetaContentBlockParam, BetaToolUnion, BetaUsage } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Conversation } from "../agent.js";
import { config } from "../config.js";
import { db } from "../db.js";
import { SKIP, toWhatsApp } from "../format.js";
import { currentModel, personOf } from "../model.js";
import { recordTool } from "../monitor.js";
import { recapOf, type Session } from "../session.js";
import { recordUsage } from "../usage.js";
import { AiError, type AiErrorKind, redact } from "./errors.js";
import { Semaphore, type AiProvider } from "./provider.js";
import { logTool } from "./toollog.js";
import { projectsDir } from "./transcripts.js";

// Runs a turn through the Claude Agent SDK: the Claude Code harness, started as its own process for each turn, with
// Friday's tools served to it in-process over MCP. It authenticates with ANTHROPIC_API_KEY and nothing else: Anthropic
// doesn't allow a Claude subscription (claude.ai sign-in, CLAUDE_CODE_OAUTH_TOKEN) to serve other people's requests,
// which is all Friday does. So this bills the same API account as the anthropic-api provider.
//
// Claude Code is a coding agent; here it may do nothing but talk, use Friday's tools and search the web. Its own
// tools (shell, files, subagents…) are switched off three ways (not offered, forbidden, and denied by "dontAsk" unless
// listed), its settings and CLAUDE.md files aren't read, and it
// runs in an empty folder under Friday's data.
//
// The SDK and MCP modules load on the first turn, not at startup: Friday's heap is capped at 192 MB and the default
// provider never needs them.

const SERVER = "friday";
const PREFIX = `mcp__${SERVER}__`;
const MAX_STEPS = 12; // as in agent.ts
/** Claude Code's own tools that stand in for the Messages API's server-side web tools. */
const WEB_TOOLS: Record<string, string> = { web_search: "WebSearch", web_fetch: "WebFetch" };
/** Never available, whatever else is configured. */
const FORBIDDEN = ["Bash", "BashOutput", "KillShell", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "Agent", "Task", "Skill", "TodoWrite", "ExitPlanMode"];

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => AsyncIterable<SDKMessage>;

const dirs = () => ({ home: config.agentDir, claude: path.join(config.agentDir, "config"), work: path.join(config.agentDir, "work") });

/** The Claude Code process's whole environment: what it needs, the API key, and none of Friday's other secrets. */
function childEnv(): Record<string, string> {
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
    // Every Friday tool stays in front of Claude, as with the API, instead of behind a search step.
    ENABLE_TOOL_SEARCH: "false",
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

type Attempt = { resume?: string; recap?: string };
type Outcome = { refused: boolean; sessionId?: string; text: string; tokens: number };

/** Replaces the SDK's query() (tests). */
export const agentDeps: { query?: QueryFn } = {};

export function createClaudeAgentProvider(deps: { query?: QueryFn } = agentDeps): AiProvider & { readonly running: number; readonly queued: number; prune(now?: number): number } {
  const slots = new Semaphore(config.CLAUDE_AGENT_MAX_CONCURRENT);
  const active = new Set<AbortController>();
  let stopping = false;

  async function attempt(session: Session, conv: Conversation, a: Attempt, acted: { value: boolean }): Promise<Outcome> {
    const { claude, work } = dirs();
    fs.mkdirSync(claude, { recursive: true, mode: 0o700 });
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });

    const last = session.messages.at(-1);
    if (!last || last.role !== "user") throw new AiError("bad_request", "The conversation doesn't end with a user message.");
    const content = (typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content) as BetaContentBlockParam[];
    const prompt = a.recap ? [{ type: "text" as const, text: `Earlier in this conversation (a recap, for context):\n${a.recap}` }, ...content] : content;

    const query = deps.query ?? ((await import("@anthropic-ai/claude-agent-sdk")).query as unknown as QueryFn);
    const mcp = await fridayMcpServer(conv.tools, async (name, input) => {
      acted.value = true;
      const started = Date.now();
      const result = await conv.runTool(name, input);
      recordTool(name, !result.isError, Date.now() - started);
      logTool(conv.label, name, result);
      return result;
    });
    const mcpTools = conv.tools.flatMap((t) => ("input_schema" in t ? [`${PREFIX}${t.name}`] : []));
    const builtIn = conv.tools.flatMap((t) => ("name" in t && WEB_TOOLS[t.name] ? [WEB_TOOLS[t.name]] : []));
    const allowed = new Set([...builtIn, ...mcpTools]);

    const abort = new AbortController();
    active.add(abort);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, config.FRIDAY_AI_TIMEOUT_SECONDS * 1000); // not unref'd: a turn in progress must always come to an end

    // The prompt stays open until the turn ends: Friday's tools answer over this same connection.
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    async function* input(): AsyncGenerator<SDKUserMessage> {
      yield { type: "user", message: { role: "user", content: prompt as never }, parent_tool_use_id: null };
      await finished;
    }

    const options: Options = {
      abortController: abort,
      cwd: work,
      env: childEnv(),
      ...(config.CLAUDE_AGENT_EXECUTABLE && { pathToClaudeCodeExecutable: config.CLAUDE_AGENT_EXECUTABLE }),
      // Recorded once per conversation, so it can't drift mid-session and break the cache. Claude Code caches it (with
      // the tools) for an hour, per chat: unlike systemBlocks() for anthropic-api it sends it as one block, so chats
      // don't share the common part.
      systemPrompt: { type: "custom", prompt: session.system, snapshot: true },
      model: currentModel(conv.key, personOf(conv.key, conv.usageBy.number)),
      effort: config.FRIDAY_EFFORT,
      maxTurns: MAX_STEPS,
      tools: builtIn,
      allowedTools: [...allowed],
      disallowedTools: FORBIDDEN,
      permissionMode: "dontAsk",
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: { [SERVER]: { type: "sdk", name: SERVER, instance: mcp } },
      ...(a.resume && { resume: a.resume }),
      stderr: (data) => {
        const line = redact(data.trim());
        if (line) console.warn(`[${conv.label}] claude-agent: ${line.slice(0, 500)}`);
      },
    };

    const requests = new Map<string, { model: string; usage: BetaUsage }>();
    const said: string[] = [];
    let sessionId: string | undefined;
    let refused = false;
    let failure: AiErrorKind | undefined;
    let result: Extract<SDKMessage, { type: "result" }> | undefined;
    try {
      await conv.typing();
      for await (const msg of query({ prompt: input(), options })) {
        if (msg.type === "system" && msg.subtype === "init") {
          sessionId = msg.session_id;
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
          if (m.content.some((b) => b.type === "tool_use")) await conv.typing();
        } else if (msg.type === "result") {
          result = msg;
          break;
        }
      }
    } catch (err) {
      if (err instanceof AiError) throw err;
      if (timedOut) throw new AiError("timeout", `The turn took longer than ${config.FRIDAY_AI_TIMEOUT_SECONDS} s.`, { cause: err });
      if (stopping) throw new AiError("crash", "Friday is shutting down.", { cause: err });
      const message = err instanceof Error ? err.message : String(err);
      const missing = (err as NodeJS.ErrnoException)?.code === "ENOENT" || /ENOENT|not found|no such file/i.test(message);
      throw new AiError(failure ?? (missing ? "unavailable" : "crash"), `Claude Code failed: ${message}`, { cause: err });
    } finally {
      clearTimeout(timer);
      finish();
      active.delete(abort);
      if (!abort.signal.aborted) abort.abort(); // ends the process if it is still there
      // Spent even if the turn failed. Claude Code's own side calls (e.g. inside WebSearch) aren't itemised here.
      // Each request's usage comes as its reply starts: input and cache are final, output only counts the first
      // tokens (2 of 63 on the first live turn, 3 Dec 2026). The result has the turn's final output and web searches
      // (main loop only: our one model), so with a result those go on its last request. Without one (a crash, a
      // timeout, or a result without usage) the started counts are all there is.
      const turn = result?.usage as Partial<BetaUsage> | undefined;
      const sent = [...requests.values()];
      sent.forEach(({ model, usage: u }, i) => {
        const written1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
        const last = i === sent.length - 1;
        recordUsage(conv.usageBy, model, {
          input: u.input_tokens,
          cacheRead: u.cache_read_input_tokens ?? 0,
          cacheWrite5m: (u.cache_creation_input_tokens ?? 0) - written1h,
          cacheWrite1h: written1h,
          output: turn?.output_tokens !== undefined ? (last ? turn.output_tokens : 0) : u.output_tokens,
          webSearches: turn?.output_tokens !== undefined ? (last ? (turn.server_tool_use?.web_search_requests ?? 0) : 0) : (u.server_tool_use?.web_search_requests ?? 0),
        });
      });
    }

    if (!result) throw new AiError(failure ?? "crash", "Claude Code stopped without finishing the turn.");
    const lastUsage = [...requests.values()].at(-1)?.usage;
    const tokens = lastUsage ? lastUsage.input_tokens + (lastUsage.cache_read_input_tokens ?? 0) + (lastUsage.cache_creation_input_tokens ?? 0) + lastUsage.output_tokens : session.tokens;
    console.log(`[${conv.label}] claude-agent ${result.subtype}${result.is_error ? " (error)" : ""}: ${result.num_turns} steps, ${requests.size} requests, ~$${result.total_cost_usd.toFixed(4)}, ${result.duration_ms} ms`);

    if (result.subtype === "error_max_turns") {
      await conv.problem("That took more steps than I allow myself. Tell me how you'd like to continue.");
    } else if (result.subtype !== "success" || result.is_error) {
      if (refused) return { refused, sessionId, text: said.join("\n\n"), tokens };
      const detail = result.subtype === "success" ? `an error: ${result.result}` : `${result.subtype}: ${result.errors.join("; ")}`;
      throw new AiError(failure ?? "server", `Claude Code ended the turn with ${detail}`);
    }
    return { refused, sessionId, text: said.join("\n\n"), tokens };
  }

  return {
    name: "claude-agent-sdk",

    get running() {
      return slots.running;
    },
    get queued() {
      return slots.queued;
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
        // A provider switch mid-conversation: Claude Code hasn't seen the earlier turns, so it gets their recap.
        const earlier = session.agentSession ? undefined : recapOf(session.messages.slice(0, -1)) || undefined;
        let outcome: Outcome;
        try {
          outcome = await attempt(session, conv, { resume: session.agentSession, recap: earlier }, acted);
        } catch (err) {
          // Once anything was said or done, trying again could say or do it twice.
          if (!(err instanceof AiError) || acted.value || stopping) throw err;
          const resumed = session.agentSession !== undefined;
          // A resumed conversation that fails outright may have lost its transcript (or broken it): start a new one from
          // the visible history. A crash of a new one gets one more try.
          if (!(resumed ? ["crash", "server", "bad_request"] : ["crash"]).includes(err.kind)) throw err;
          console.warn(`[${conv.label}] claude-agent: ${err.message} Trying once more${resumed ? " in a new session" : ""}.`);
          outcome = await attempt(session, conv, { recap: recapOf(session.messages.slice(0, -1)) || undefined }, acted);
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
        session.tokens = outcome.tokens;
        return true;
      });
    },

    async shutdown() {
      stopping = true;
      for (const abort of active) abort.abort();
    },

    /**
     * Deletes Claude Code's copies of conversations no chat points at any more (after /reset, or once a session went
     * stale), so they're kept no longer than Friday's own. Recent files are left alone: a turn may be writing one.
     */
    prune(now = Date.now()) {
      const projects = projectsDir();
      if (!fs.existsSync(projects)) return 0;
      const live = new Set((db.prepare("SELECT agent_session FROM sessions WHERE agent_session IS NOT NULL").all() as { agent_session: string }[]).map((r) => r.agent_session));
      let removed = 0;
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
      return removed;
    },
  };
}

export const claudeAgentProvider = createClaudeAgentProvider();
