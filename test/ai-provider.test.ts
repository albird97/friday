import { ADMIN, claude, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { aiHealth, converse, type Conversation } from "../src/agent.js";
import { agentDeps, claudeAgentProvider, createClaudeAgentProvider, type QueryFn } from "../src/ai/claude-agent.js";
import { redact } from "../src/ai/errors.js";
import { handleIncoming, runScheduledTask, type Incoming } from "../src/bot.js";
import { config } from "../src/config.js";
import { db } from "../src/db.js";
import { createReminder, fireDueReminders } from "../src/reminders.js";
import { deleteSession, expireSession, loadSession } from "../src/session.js";
import type { Outbox } from "../src/types.js";

// The claude-agent-sdk provider. The first group runs the real Claude Code binary (bundled with the SDK) against the
// fake Messages API from setup.ts, so authentication, Friday's tools over MCP, sessions and resuming are the real
// thing. The second scripts the SDK's messages to reach failures the fake API can't produce cheaply.

type Sent = { chatId: string; text: string };
let sent: Sent[] = [];
const outbox: Outbox = {
  async sendText(chatId, text) {
    sent.push({ chatId, text });
  },
  async sendFile() {},
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
};

const chatOf = (p: { number: string }) => `${p.number}@s.whatsapp.net`;
const dm = (from: { name: string; number: string }, text: string): Incoming => ({
  chat: { chatId: chatOf(from), isGroup: false, chatName: from.name, sender: { ...from, isContact: true } },
  text,
  addressed: true,
});
const text = (t: string) => ({ type: "text", text: t });
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name: `mcp__friday__${name}`, input });
const textsTo = (p: { number: string }) => sent.filter((s) => s.chatId === chatOf(p)).map((s) => s.text);
const allText = (body: any) => JSON.stringify(body.messages);
const agentSessionOf = (chatId: string) => (db.prepare("SELECT agent_session FROM sessions WHERE chat_id = ?").get(chatId) as { agent_session: string | null } | undefined)?.agent_session;

const defaults = { ...config };
function reset() {
  claude.reset();
  sent = [];
  agentDeps.query = undefined;
  Object.assign(config, {
    FRIDAY_AI_PROVIDER: "claude-agent-sdk",
    FRIDAY_AI_FALLBACK: "",
    FRIDAY_AI_TIMEOUT_SECONDS: defaults.FRIDAY_AI_TIMEOUT_SECONDS,
    CLAUDE_AGENT_EXECUTABLE: "",
  });
  db.prepare("DELETE FROM sessions").run();
  db.prepare("DELETE FROM usage").run(); // the daily message limit in setup.ts is 3
  db.prepare("DELETE FROM token_usage").run();
}
beforeEach(reset);
afterEach(() => Object.assign(config, { FRIDAY_AI_PROVIDER: defaults.FRIDAY_AI_PROVIDER, FRIDAY_AI_FALLBACK: "" }));

describe("provider selection", () => {
  it("keeps the Messages API as the default, with no fallback", () => {
    Object.assign(config, { FRIDAY_AI_PROVIDER: defaults.FRIDAY_AI_PROVIDER, FRIDAY_AI_FALLBACK: defaults.FRIDAY_AI_FALLBACK });
    assert.deepEqual(aiHealth(), { provider: "anthropic-api", problems: [] });
  });

  it("reports a provider that can't work, without calling Claude", () => {
    Object.assign(config, { FRIDAY_AI_FALLBACK: "anthropic-api", CLAUDE_AGENT_EXECUTABLE: "/nowhere/claude" });
    const health = aiHealth();
    assert.equal(health.provider, "claude-agent-sdk");
    assert.equal(health.fallback, "anthropic-api");
    assert.match(health.problems.join("\n"), /CLAUDE_AGENT_EXECUTABLE \(\/nowhere\/claude\) doesn't exist/);
  });

  it("keeps credentials out of the logs", () => {
    assert.equal(redact("bad key sk-ant-api03-abcdefghijklmnop rejected"), "bad key [redacted] rejected");
    assert.equal(redact(`header ${process.env.ANTHROPIC_API_KEY}`), "header [redacted]");
  });
});

describe("claude-agent-sdk with the real Claude Code", () => {
  it("answers on the API key alone, with Friday's prompt and only Friday's tools", async () => {
    claude.replies.push({ content: [text("Halo Albert!")], stop_reason: "end_turn" });
    await handleIncoming(dm(ADMIN, "halo"), outbox);

    assert.deepEqual(textsTo(ADMIN), ["Halo Albert!"]);
    const [{ headers, body }] = claude.requests;
    assert.equal(headers["x-api-key"], process.env.ANTHROPIC_API_KEY);
    assert.equal(headers.authorization, undefined, "no bearer token: never a subscription sign-in");
    assert.match(JSON.stringify(body.system), /You are Friday/);
    const names: string[] = body.tools.map((t: any) => t.name);
    assert.ok(names.includes("mcp__friday__create_reminder"));
    assert.deepEqual(names.filter((n) => !n.startsWith("mcp__friday__")).sort(), ["WebFetch", "WebSearch"], "no shell, files or subagents");
    assert.match(agentSessionOf(chatOf(ADMIN)) ?? "", /^[0-9a-f-]{36}$/);
  });

  it("creates a reminder with Friday's tool, and the reminder is delivered on time", async () => {
    claude.replies.push(
      { content: [toolUse("toolu_1", "create_reminder", { text: "Bayar listrik", when: "2099-01-01T17:00" })], stop_reason: "tool_use" },
      { content: [text("Siap, saya ingatkan.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "ingatkan bayar listrik 1 Jan 2099 jam 5 sore"), outbox);

    assert.deepEqual(textsTo(ADMIN), ["Siap, saya ingatkan."]);
    const row = db.prepare("SELECT chat_id, created_by, due_at FROM reminders WHERE text = 'Bayar listrik'").get() as { chat_id: string; created_by: string; due_at: number };
    assert.deepEqual({ ...row, due_at: undefined }, { chat_id: chatOf(ADMIN), created_by: ADMIN.number, due_at: undefined });
    assert.match(allText(claude.requests[1].body), /Created reminder/, "the tool's result went back to Claude");
    // Both requests billed in full: the output counts arrive only at the end of each reply (20 each in the fake API).
    const spent = db.prepare("SELECT SUM(input) AS input, SUM(output) AS output FROM token_usage WHERE number = ?").get(ADMIN.number) as object;
    assert.deepEqual({ ...spent }, { input: 200, output: 40 });

    sent = [];
    await fireDueReminders(outbox, new Date(row.due_at));
    assert.deepEqual(textsTo(ADMIN), ["⏰ *Reminder:* Bayar listrik"]);
  });

  it("keeps each person's conversation to themselves, and continues each one", async () => {
    claude.replies.push(
      { content: [text("Halo Albert")], stop_reason: "end_turn" },
      { content: [text("Halo Sarah")], stop_reason: "end_turn" },
      { content: [text("Lanjut, Albert")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "rahasia albert: 1234"), outbox);
    await handleIncoming(dm(WIFE, "halo dari sarah"), outbox);
    await handleIncoming(dm(ADMIN, "tadi saya bilang apa?"), outbox);

    const [, wife, adminAgain] = claude.requests.map((r) => allText(r.body));
    assert.doesNotMatch(wife, /rahasia albert/);
    assert.match(adminAgain, /rahasia albert: 1234[\s\S]*Halo Albert[\s\S]*tadi saya bilang apa/);
    assert.doesNotMatch(adminAgain, /halo dari sarah/);
    assert.notEqual(agentSessionOf(chatOf(ADMIN)), agentSessionOf(chatOf(WIFE)));
    assert.deepEqual(textsTo(WIFE), ["Halo Sarah"]);
  });

  it("remembers a person across conversations", async () => {
    claude.replies.push(
      { content: [toolUse("toolu_1", "remember", { fact: "Sarah suka teh melati" })], stop_reason: "tool_use" },
      { content: [text("Dicatat.")], stop_reason: "end_turn" },
      { content: [text("Teh melati!")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(WIFE, "ingat ya, aku suka teh melati"), outbox);
    const first = agentSessionOf(chatOf(WIFE));
    expireSession(chatOf(WIFE)); // a new conversation, as after an hour of quiet
    await handleIncoming(dm(WIFE, "minuman favoritku apa?"), outbox);

    assert.match(JSON.stringify(claude.requests[2].body.system), /Sarah suka teh melati/);
    assert.notEqual(agentSessionOf(chatOf(WIFE)), first, "a new conversation is a new Claude Code session");
  });

  it("picks the conversation up after a restart, and from a recap if Claude Code's copy is gone", async () => {
    claude.replies.push(
      { content: [text("Nomor resi dicatat.")], stop_reason: "end_turn" },
      { content: [text("Resinya JX123.")], stop_reason: "end_turn" },
      { content: [text("Masih JX123.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "resi paket: JX123"), outbox);

    // A restart: nothing in memory, only the database and Claude Code's files on disk.
    const restarted = createClaudeAgentProvider({});
    const conv: Conversation = {
      key: chatOf(ADMIN),
      label: ADMIN.name,
      usageBy: ADMIN,
      system: () => "unused: the stored session is still fresh",
      tools: [],
      runTool: async () => ({ content: "", isError: true }),
      say: (t) => outbox.sendText(chatOf(ADMIN), t),
      typing: async () => {},
      problem: (t) => outbox.sendText(chatOf(ADMIN), t),
    };
    const session = loadSession(chatOf(ADMIN))!;
    session.messages.push({ role: "user", content: [{ type: "text", text: "resinya apa?" }] });
    assert.equal(await restarted.runTurn(session, conv), true);
    assert.match(allText(claude.requests[1].body), /resi paket: JX123/, "resumed with the full history");
    assert.match(JSON.stringify(claude.requests[1].body.system), /You are Friday/, "with the stored system prompt");

    // Claude Code's copy lost (disk wiped, files pruned): one new session, carrying the visible history as a recap.
    fs.rmSync(path.join(config.agentDir, "config", "projects"), { recursive: true, force: true });
    const before = agentSessionOf(chatOf(ADMIN));
    await handleIncoming(dm(ADMIN, "masih ingat resinya?"), outbox);
    assert.deepEqual(textsTo(ADMIN).at(-1), "Masih JX123.");
    assert.match(allText(claude.requests.at(-1)!.body), /a recap, for context[\s\S]*resi paket: JX123/);
    assert.notEqual(agentSessionOf(chatOf(ADMIN)), before);
  });

  it("runs a scheduled task through Claude Code and keeps what it said", async () => {
    const task = createReminder({ chatId: chatOf(ADMIN), createdBy: ADMIN.number, text: "Kirim ringkasan cuaca", when: "2099-01-01T07:00", kind: "task" });
    claude.replies.push({ content: [text("Cerah hari ini.")], stop_reason: "end_turn" });
    await runScheduledTask(task, outbox);

    assert.deepEqual(textsTo(ADMIN), ["Cerah hari ini."]);
    assert.match(allText(claude.requests[0].body), /Scheduled task #\d+ that Albert set up, due now: Kirim ringkasan cuaca/);
    assert.equal((db.prepare("SELECT last_said FROM reminders WHERE id = ?").get(task.id) as { last_said: string }).last_said, "Cerah hari ini.");
  });

  it("tells the person when the API key is refused, without passing on Claude Code's own error text", async () => {
    // Claude Code tries a refused key 1 + CLAUDE_CODE_MAX_RETRIES times before giving up.
    for (let i = 0; i < 4; i++) claude.replies.push({ content: [], stop_reason: "end_turn", status: 401 });
    await handleIncoming(dm(ADMIN, "halo"), outbox);
    assert.deepEqual(textsTo(ADMIN), ["My Claude API key isn't working. (Admin: check ANTHROPIC_API_KEY in .env.)"]);
    assert.equal(agentSessionOf(chatOf(ADMIN)), undefined, "a failed turn leaves the stored session as it was");
  });

  it("deletes Claude Code's copy once the chat's session is gone (/reset)", async () => {
    claude.replies.push({ content: [text("ok")], stop_reason: "end_turn" });
    await handleIncoming(dm(WIFE, "halo"), outbox);
    const id = agentSessionOf(chatOf(WIFE))!;
    const files = () => fs.readdirSync(path.join(config.agentDir, "config", "projects"), { recursive: true }).map(String).filter((f) => f.includes(id));
    assert.ok(files().length > 0);

    // Even an hour-old file stays while its chat's session is live.
    const projects = path.join(config.agentDir, "config", "projects");
    const hourAgo = new Date(Date.now() - 2 * 3_600_000);
    for (const f of files()) fs.utimesSync(path.join(projects, f), hourAgo, hourAgo);
    claudeAgentProvider.prune(Date.now());
    assert.ok(files().length > 0, "nothing of a chat's live session goes");
    deleteSession(chatOf(WIFE));
    assert.deepEqual(files(), [], "gone at once, as the privacy page promises for the chat history");
  });

  it("deletes the copy of a chat that went quiet, whose session will never be resumed", async () => {
    claude.replies.push({ content: [text("ok")], stop_reason: "end_turn" });
    await handleIncoming(dm(WIFE, "halo"), outbox);
    const id = agentSessionOf(chatOf(WIFE))!;
    const files = () => fs.readdirSync(path.join(config.agentDir, "config", "projects"), { recursive: true }).map(String).filter((f) => f.includes(id));
    assert.ok(files().length > 0);
    claudeAgentProvider.prune(Date.now() + 2 * 3_600_000); // past SESSION_IDLE_HOURS: the session is stale
    assert.deepEqual(files(), []);
  });

  it("deletes the old copy when a conversation starts over", async () => {
    claude.replies.push({ content: [text("satu")], stop_reason: "end_turn" }, { content: [text("dua")], stop_reason: "end_turn" });
    await handleIncoming(dm(WIFE, "halo"), outbox);
    const old = agentSessionOf(chatOf(WIFE))!;
    expireSession(chatOf(WIFE));
    await handleIncoming(dm(WIFE, "halo lagi"), outbox);
    const all = fs.readdirSync(path.join(config.agentDir, "config", "projects"), { recursive: true }).map(String);
    assert.equal(all.filter((f) => f.includes(old)).length, 0);
    assert.ok(all.some((f) => f.includes(agentSessionOf(chatOf(WIFE))!)));
  });

  it("removes stray copies no chat points at, once they're an hour old", async () => {
    const stray = path.join(config.agentDir, "config", "projects", "-stray", "11111111-2222-4333-8444-555555555555.jsonl");
    fs.mkdirSync(path.dirname(stray), { recursive: true });
    fs.writeFileSync(stray, "{}\n");
    claudeAgentProvider.prune(Date.now());
    assert.equal(fs.existsSync(stray), true, "too recent: a turn may be writing it");
    claudeAgentProvider.prune(Date.now() + 2 * 3_600_000);
    assert.equal(fs.existsSync(stray), false);
  });
});

// ── Scripted SDK messages ───────────────────────────────────────────────────────────────────────────────────────────

const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const init = (session: string, apiKeySource = "ANTHROPIC_API_KEY") => ({ type: "system", subtype: "init", session_id: session, apiKeySource });
const says = (t: string, id = "msg_1") => ({ type: "assistant", parent_tool_use_id: null, message: { id, model: "claude-opus-5-5", content: [{ type: "text", text: t }], stop_reason: "end_turn", usage } });
const apiError = (error: string) => ({ type: "assistant", parent_tool_use_id: null, error, message: { id: "err", model: "<synthetic>", content: [{ type: "text", text: `API Error: ${error}` }], usage } });
const done = (extra: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0, duration_ms: 1, result: "", ...extra });
const sessionId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A stand-in for the SDK's query(): reads the one prompt, then plays `script`. Records what it was given. */
function scripted(script: (options: any, call: number) => AsyncGenerator<any>): QueryFn & { calls: { prompt: any; options: any }[] } {
  const calls: { prompt: any; options: any }[] = [];
  const fn = (async function* ({ prompt, options }: { prompt: AsyncIterable<any>; options: any }) {
    const first = await prompt[Symbol.asyncIterator]().next();
    calls.push({ prompt: first.value, options });
    yield* script(options, calls.length);
  }) as unknown as QueryFn & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

/** Calls one of Friday's tools the way Claude Code does: over MCP, on the server the provider handed the SDK. */
async function callTool(options: any, name: string, args: Record<string, unknown>) {
  const [client, server] = InMemoryTransport.createLinkedPair();
  await options.mcpServers.friday.instance.connect(server);
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await mcp.connect(client);
  const result = await mcp.callTool({ name, arguments: args });
  await mcp.close();
  return result;
}

const untilAborted = (options: any) => new Promise<void>((_, reject) => options.abortController.signal.addEventListener("abort", () => reject(new Error("aborted"))));

describe("claude-agent-sdk failures (scripted SDK)", () => {
  it("runs Claude Code in its own folder with only the API key, even when a subscription token is around", async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-subscription-token-should-never-be-used";
    try {
      agentDeps.query = scripted(async function* () {
        yield init(sessionId(1));
        yield says("ok");
        yield done();
      });
      await handleIncoming(dm(ADMIN, "halo"), outbox);
      const { options } = (agentDeps.query as any).calls[0];
      assert.equal(options.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_API_KEY);
      assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
      assert.equal(options.env.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.equal(options.env.GOOGLE_CLIENT_SECRET, undefined, "none of Friday's other secrets");
      assert.ok(options.env.HOME.startsWith(config.agentDir) && options.env.CLAUDE_CONFIG_DIR.startsWith(config.agentDir));
      assert.ok(options.cwd.startsWith(config.agentDir));
      assert.deepEqual(options.settingSources, [], "no CLAUDE.md or settings from disk");
      assert.equal(options.permissionMode, "dontAsk");
      assert.ok(options.disallowedTools.includes("Bash") && options.disallowedTools.includes("Write"));
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });

  it("refuses to answer if Claude Code isn't on the API key (e.g. a claude.ai sign-in)", async () => {
    agentDeps.query = scripted(async function* () {
      yield init(sessionId(2), "none");
      yield says("answered on a subscription");
      yield done();
    });
    await handleIncoming(dm(ADMIN, "halo"), outbox);
    assert.deepEqual(textsTo(ADMIN), ["My Claude API key isn't working. (Admin: check ANTHROPIC_API_KEY in .env.)"]);
  });

  it("stops a turn that takes too long, and doesn't hand it to the fallback", async () => {
    Object.assign(config, { FRIDAY_AI_TIMEOUT_SECONDS: 1, FRIDAY_AI_FALLBACK: "anthropic-api" });
    agentDeps.query = scripted(async function* (options) {
      yield init(sessionId(3));
      await untilAborted(options);
    });
    const started = Date.now();
    await handleIncoming(dm(ADMIN, "halo"), outbox);
    assert.ok(Date.now() - started < 5_000);
    assert.deepEqual(textsTo(ADMIN), ["That took too long, so I stopped. Try again, or ask for something smaller."]);
    assert.equal(claude.requests.length, 0);
  });

  for (const [error, reply] of [
    ["rate_limit", "I'm getting too many requests right now. Try again in a minute."],
    ["overloaded", "I'm getting too many requests right now. Try again in a minute."],
    ["billing_error", "My Claude credit has run out. (Admin: check billing at console.anthropic.com.)"],
    ["authentication_failed", "My Claude API key isn't working. (Admin: check ANTHROPIC_API_KEY in .env.)"],
  ]) {
    it(`explains ${error} (after Claude Code's own retries) without showing its error text`, async () => {
      agentDeps.query = scripted(async function* () {
        yield init(sessionId(4));
        yield apiError(error);
        yield done({ is_error: true, result: `API Error: ${error}` });
      });
      await handleIncoming(dm(ADMIN, "halo"), outbox);
      assert.deepEqual(textsTo(ADMIN), [reply]);
    });
  }

  it("tries once more when Claude Code dies before doing anything", async () => {
    agentDeps.query = scripted(async function* (_options, call) {
      if (call === 1) throw new Error("Claude Code process exited with code 1");
      yield init(sessionId(5));
      yield says("Berhasil pada percobaan kedua.");
      yield done();
    });
    await handleIncoming(dm(ADMIN, "halo"), outbox);
    assert.deepEqual(textsTo(ADMIN), ["Berhasil pada percobaan kedua."]);
    assert.equal((agentDeps.query as any).calls.length, 2);
  });

  it("never repeats a turn that already ran a tool, nor hands it to the fallback", async () => {
    config.FRIDAY_AI_FALLBACK = "anthropic-api";
    agentDeps.query = scripted(async function* (options) {
      yield init(sessionId(6));
      await callTool(options, "remember", { fact: "Albert suka kopi tubruk" });
      throw new Error("Claude Code process exited with code 137");
    });
    await handleIncoming(dm(ADMIN, "ingat: kopi tubruk"), outbox);
    assert.equal((agentDeps.query as any).calls.length, 1);
    assert.equal(claude.requests.length, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM memories WHERE fact = 'Albert suka kopi tubruk'").get() as { n: number }).n, 1);
    assert.equal(textsTo(ADMIN).length, 1);
    assert.match(textsTo(ADMIN)[0], /^Something went wrong partway through\. This was already done:\n- Saved memory #\d+ \(private\)\.\nThe rest didn't happen\./);
    assert.match(JSON.stringify(loadSession(chatOf(ADMIN))!.messages), /ingat: kopi tubruk[\s\S]*Already done before it failed:\\n- remember: Saved memory/);
  });

  it("falls back to the Messages API when Claude Code can't run", async () => {
    config.FRIDAY_AI_FALLBACK = "anthropic-api";
    agentDeps.query = scripted(async function* () {
      throw Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
    });
    claude.replies.push({ content: [text("Dijawab lewat API.")], stop_reason: "end_turn" });
    await handleIncoming(dm(ADMIN, "halo"), outbox);
    assert.deepEqual(textsTo(ADMIN), ["Dijawab lewat API."]);
    assert.match(allText(claude.requests[0].body), /halo/);
    assert.equal(loadSession(chatOf(ADMIN))!.agentSession, undefined, "the API's turn isn't in any Claude Code session");
  });

  it("runs no more Claude Code processes at once than allowed, and answers everyone", async () => {
    let running = 0;
    let most = 0;
    agentDeps.query = scripted(async function* (_options, call) {
      running++;
      most = Math.max(most, running);
      yield init(sessionId(100 + call));
      await new Promise((resolve) => setTimeout(resolve, 30));
      yield says(`jawaban ${call}`, `msg_${call}`);
      running--;
      yield done();
    });
    const people = [ADMIN, WIFE, { name: "Rani", number: "6286666666666" }];
    await Promise.all(people.map((p) => handleIncoming(dm(p, "halo"), outbox)));
    assert.equal(most, config.CLAUDE_AGENT_MAX_CONCURRENT);
    assert.equal(sent.length, 3);
    assert.equal(new Set(people.map((p) => agentSessionOf(chatOf(p)))).size, 3, "every chat its own session");
  });

  it("runs one turn at a time per conversation, in order, whoever starts them", async () => {
    const order: string[] = [];
    agentDeps.query = scripted(async function* (_options, call) {
      order.push(`start ${call}`);
      yield init(sessionId(200));
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push(`end ${call}`);
      yield says(`ok ${call}`, `msg_${call}`);
      yield done();
    });
    const conv: Conversation = {
      key: "errand:99",
      label: "errand test",
      usageBy: ADMIN,
      system: () => "You run an errand.",
      tools: [],
      runTool: async () => ({ content: "", isError: true }),
      say: (t) => outbox.sendText("errand", t),
      typing: async () => {},
      problem: (t) => outbox.sendText("errand", t),
    };
    await Promise.all([converse(conv, [{ type: "text", text: "satu" }]), converse(conv, [{ type: "text", text: "dua" }])]);
    assert.deepEqual(order, ["start 1", "end 1", "start 2", "end 2"]);
    const prompts = (agentDeps.query as any).calls.map((c: any) => JSON.stringify(c.prompt.message.content));
    assert.match(prompts[0], /satu/);
    assert.match(prompts[1], /dua/);
    assert.equal((agentDeps.query as any).calls[1].options.resume, sessionId(200), "the second continues the first");
  });

  it("forgets a refused exchange, Claude Code's copy included", async () => {
    agentDeps.query = scripted(async function* (_options, call) {
      yield init(sessionId(300 + call));
      if (call === 2) yield { type: "system", subtype: "model_refusal_no_fallback", content: "declined", session_id: sessionId(302) };
      else yield says("ok", `msg_${call}`);
      yield done(call === 2 ? { is_error: true, subtype: "error_during_execution", errors: ["refused"] } : {});
    });
    await handleIncoming(dm(ADMIN, "halo"), outbox);
    await handleIncoming(dm(ADMIN, "something refused"), outbox);
    assert.deepEqual(textsTo(ADMIN), ["ok", "Sorry, I can't help with that one."]);
    const session = loadSession(chatOf(ADMIN))!;
    assert.equal(session.agentSession, undefined);
    assert.doesNotMatch(JSON.stringify(session.messages), /something refused/);
  });

  it("reuses a warm Claude Code worker for consecutive turns in the same chat, and evicts on another chat or reset", async () => {
    config.CLAUDE_AGENT_IDLE_SECONDS = 30;
    try {
      let spawns = 0;
      agentDeps.query = (({ prompt, options }: { prompt: AsyncIterable<any>; options: any }) => {
        const spawn = ++spawns;
        return (async function* () {
          let turn = 0;
          for await (const msg of prompt) {
            turn++;
            if (turn === 1) yield init(sessionId(400 + spawn));
            const body = JSON.stringify(msg.message.content);
            yield says(`spawn#${spawn} turn#${turn}: ${body.includes("kedua") ? "lanjutan" : "awal"}`, `msg_${spawn}_${turn}`);
            yield done({ usage: { output_tokens: 42 } });
          }
          void options;
        })();
      }) as unknown as QueryFn;

      const beforeHits = claudeAgentProvider.warmHits;
      await handleIncoming(dm(ADMIN, "pesan pertama"), outbox);
      assert.equal(spawns, 1);
      assert.equal(claudeAgentProvider.warm, 1);
      // session.tokens should include final output_tokens (42) from result.usage, not just assistant start (5).
      assert.equal(loadSession(chatOf(ADMIN))!.tokens, 10 + 42);

      await handleIncoming(dm(ADMIN, "pesan kedua"), outbox);
      assert.equal(spawns, 1, "reused the warm process without spawning a second one");
      assert.equal(claudeAgentProvider.warmHits, beforeHits + 1);
      assert.match(textsTo(ADMIN).at(-1)!, /spawn#1 turn#2: lanjutan/);

      // A different chat evicts the warm worker and spawns its own.
      await handleIncoming(dm(WIFE, "halo dari sarah"), outbox);
      assert.equal(spawns, 2);

      // /reset invalidates the warm worker immediately.
      deleteSession(chatOf(WIFE));
      assert.equal(claudeAgentProvider.warm, 0);
    } finally {
      claudeAgentProvider.invalidate();
      config.CLAUDE_AGENT_IDLE_SECONDS = defaults.CLAUDE_AGENT_IDLE_SECONDS;
    }
  });

  it("enforces maxBudgetUsd and replies cleanly on error_max_budget_usd", async () => {
    config.FRIDAY_MAX_TURN_USD = 0.15;
    try {
      let seenBudget: number | undefined;
      agentDeps.query = scripted(async function* (options) {
        seenBudget = options.maxBudgetUsd;
        yield init(sessionId(501));
        yield done({ subtype: "error_max_budget_usd", is_error: true, errors: ["budget exceeded"] });
      });
      await handleIncoming(dm(ADMIN, "riset panjang"), outbox);
      assert.equal(seenBudget, 0.15);
      assert.match(textsTo(ADMIN).at(-1)!, /cost limit/);
    } finally {
      config.FRIDAY_MAX_TURN_USD = defaults.FRIDAY_MAX_TURN_USD;
    }
  });

  it("prunes stale auxiliary Claude Code cache directories older than 24h", () => {
    const staleFile = path.join(config.agentDir, "config", "debug", "old.log");
    const freshFile = path.join(config.agentDir, "config", "debug", "fresh.log");
    fs.mkdirSync(path.dirname(staleFile), { recursive: true });
    fs.writeFileSync(staleFile, "old");
    fs.writeFileSync(freshFile, "fresh");
    const oldTime = new Date(Date.now() - 48 * 3_600_000);
    fs.utimesSync(staleFile, oldTime, oldTime);

    const removed = claudeAgentProvider.prune(Date.now());
    assert.ok(removed >= 1);
    assert.equal(fs.existsSync(staleFile), false);
    assert.equal(fs.existsSync(freshFile), true);
  });
});
