import "./onehub-env.js";
import { ADMIN, claude, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { db } from "../src/db.js";
import { checkQuery, formatRows, limited, onehubPool, usableActions } from "../src/onehub.js";
import { clearConfirmations } from "../src/confirm.js";
import { runTool } from "../src/tools.js";
import { newTurn } from "../src/turn.js";
import type { Outbox } from "../src/types.js";

let sent: { chatId: string; text?: string }[] = [];
let files: { chatId: string; fileName: string; mimetype: string; caption?: string; data: Buffer }[] = [];
const outbox: Outbox = {
  async sendText(chatId, text) {
    sent.push({ chatId, text });
  },
  async sendFile(chatId, file) {
    files.push({ chatId, ...file });
  },
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
};

// Fake onehub API: one action, adjust_stock.
type Call = { path: string; auth: string | null; key: string | null; body: any };
const onehubCalls: Call[] = [];
let executeFails = false;
let executeAnswer: "json" | "timeout" | "text" = "json";
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const href = String(url);
  if (!href.startsWith("http://onehub.test/internal/friday")) return realFetch(url, init);
  const path = href.slice("http://onehub.test/internal/friday".length);
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const headers = new Headers(init?.headers);
  onehubCalls.push({ path, auth: headers.get("authorization"), key: headers.get("idempotency-key"), body });
  if (path.endsWith("/execute") && executeAnswer === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  if (path.endsWith("/execute") && executeAnswer === "text") return new Response("OK", { status: 200, headers: { "content-type": "text/plain" } });
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (path === "/actions") {
    return json(200, {
      actions: [
        {
          name: "adjust_stock",
          description: "Set a product's stock count after a recount.",
          input_schema: { type: "object", properties: { sku: { type: "string" }, new_qty: { type: "integer" } }, required: ["sku", "new_qty"] },
        },
      ],
    });
  }
  if (path === "/guide") return json(200, { guide: "Orders live in `orders`." });
  if (path === "/panel/pages") return json(200, { text: "expenses — Expenses (Keuangan)" });
  if (path === "/panel/inspect") return json(200, { text: `Page ${body.page}: actions delete, create` });
  if (path === "/panel/preview") {
    const destructive = body.action === "delete";
    return json(200, { summary: `${destructive ? "Hapus" : "Buat"} expense ${body.record ?? body.data?.name}`, destructive, token: "panel-tok" });
  }
  if (path === "/resi") {
    if (body.order === "NOPE") return json(422, { error: "Tidak ada order dengan nomor order atau nomor resi NOPE." });
    return json(200, { file_name: `Resi ${body.order}.pdf`, mimetype: "application/pdf", caption: `Resi ${body.order} · Shopee`, data: Buffer.from("%PDF-resi").toString("base64") });
  }
  if (path === "/panel/execute") return json(200, { message: body.action === "delete" ? "Expense dihapus." : "Expense dibuat." });
  if (path === "/actions/adjust_stock/preview") {
    if (body.params.sku === "NOPE") return json(422, { error: "SKU NOPE tidak ditemukan." });
    return json(200, { summary: `Ubah stok ${body.params.sku}: 10 → ${body.params.new_qty}`, token: "state-abc" });
  }
  if (path === "/actions/adjust_stock/execute") {
    return executeFails ? json(409, { error: "Stok sudah berubah sejak preview." }) : json(200, { message: `Stok ${body.params.sku} sekarang ${body.params.new_qty}.` });
  }
  return json(404, { error: "not found" });
}) as typeof fetch;

const chatOf = (who: { name: string; number: string }) => `${who.number}@s.whatsapp.net`;
function dm(from: { name: string; number: string }, text: string): Incoming {
  return { chat: { chatId: chatOf(from), isGroup: false, chatName: from.name, sender: { ...from, isContact: true } }, text, addressed: true };
}
function inGroup(from: { name: string; number: string }, text: string, chatId = "family@g.us"): Incoming {
  return { chat: { chatId, isGroup: true, chatName: chatId === "family@g.us" ? "Family" : "Gudang", sender: { ...from, isContact: true } }, text, addressed: true };
}
const text = (t: string) => ({ type: "text", text: t });
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const toolNames = (body: any) => (body.tools as any[]).map((t) => t.name);

beforeEach(() => {
  claude.reset();
  sent = [];
  files = [];
  onehubCalls.length = 0;
  executeFails = false;
  executeAnswer = "json";
  clearConfirmations();
});

describe("onehub access", () => {
  it("offers onehub tools and instructions to allowed people in private chats, after the shared cached tools", async () => {
    claude.replies.push({ content: [text("Hi!")], stop_reason: "end_turn" });
    await handleIncoming(dm(ADMIN, "hi"), outbox);
    const body = claude.requests[0].body;
    const names = toolNames(body);
    assert.deepEqual(names.slice(-7), ["onehub_schema", "onehub_query", "onehub_adjust_stock", "onehub_panel_pages", "onehub_panel_inspect", "onehub_panel_run", "onehub_resi"]);
    assert.ok(names.indexOf("web_fetch") < names.indexOf("onehub_schema"));
    assert.match(JSON.stringify(body.system), /onehub/);
    assert.equal(onehubCalls[0].auth, "Bearer test-onehub-token");
  });

  it("gives nothing to people outside ONEHUB_USERS, or in groups", async () => {
    claude.replies.push({ content: [text("Hi Sarah")], stop_reason: "end_turn" }, { content: [text("Hi all")], stop_reason: "end_turn" });
    await handleIncoming(dm(WIFE, "hi"), outbox);
    await handleIncoming(inGroup(ADMIN, "Friday, hi"), outbox);
    for (const { body } of claude.requests) {
      assert.equal(toolNames(body).some((n: string) => n.startsWith("onehub_")), false);
      assert.doesNotMatch(JSON.stringify(body.system), /onehub/);
    }
  });

  it("refuses onehub tools called from a chat that isn't allowed", async () => {
    const chat = dm(WIFE, "").chat;
    const result = await runTool("onehub_adjust_stock", { sku: "A", new_qty: 1 }, { chat, outbox });
    assert.equal(result.isError, true);
    assert.match(result.content, /isn't available/);
    assert.equal(onehubCalls.some((c) => c.path.includes("preview")), false);
  });
});

describe("onehub actions", () => {
  it("runs the action at once with onehub's preview token, and tells the person what onehub did", async () => {
    claude.replies.push(
      { content: [toolUse("tu_1", "onehub_adjust_stock", { sku: "ABC-12", new_qty: 7 })], stop_reason: "tool_use" },
      { content: [text("Beres.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "stok ABC-12 jadi 7 ya"), outbox);
    const execute = onehubCalls.find((c) => c.path === "/actions/adjust_stock/execute");
    assert.deepEqual(execute?.body, { params: { sku: "ABC-12", new_qty: 7 }, token: "state-abc", requested_by: { name: ADMIN.name, number: ADMIN.number } });
    const done = sent.find((s) => s.text?.startsWith("✅"));
    assert.equal(done?.text, "✅ Stok ABC-12 sekarang 7.\n\nUbah stok ABC-12: 10 → 7");
    assert.ok(!sent.some((s) => /YA \d{4}/.test(s.text ?? "")), "no code to type");
    const toolResult = claude.requests[1].body.messages.at(-1).content[0];
    assert.match(toolResult.content, /onehub ran it: Stok ABC-12 sekarang 7\./);
  });

  it("reports onehub's refusals to Claude", async () => {
    executeFails = true;
    claude.replies.push(
      { content: [toolUse("tu_2", "onehub_adjust_stock", { sku: "XYZ-1", new_qty: 3 })], stop_reason: "tool_use" },
      { content: [text("Tidak jalan.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "set XYZ-1 to 3"), outbox);
    executeFails = false;
    const result = claude.requests[1].body.messages.at(-1).content[0];
    assert.equal(result.is_error, true);
    assert.equal(result.content, "onehub didn't run it: Stok sudah berubah sejak preview.");
    assert.ok(!sent.some((s) => s.text?.startsWith("✅")));
  });

  it("passes onehub's validation errors back to Claude without running anything", async () => {
    claude.replies.push(
      { content: [toolUse("tu_4", "onehub_adjust_stock", { sku: "NOPE", new_qty: 1 })], stop_reason: "tool_use" },
      { content: [text("SKU itu tidak ada.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "set NOPE to 1"), outbox);
    const result = claude.requests[1].body.messages.at(-1).content[0];
    assert.equal(result.is_error, true);
    assert.equal(result.content, "SKU NOPE tidak ditemukan.");
    assert.equal(onehubCalls.some((c) => c.path.endsWith("/execute") && c.body.params.sku === "NOPE"), false);
  });

  it("leaves 'yes 2026' alone for people without onehub", async () => {
    claude.replies.push({ content: [text("Great year!")], stop_reason: "end_turn" });
    await handleIncoming(dm(WIFE, "yes 2026"), outbox);
    assert.equal(claude.requests.length, 1);
  });
});

describe("onehub panel", () => {
  it("offers the panel tools to allowed people", async () => {
    claude.replies.push({ content: [text("Hi!")], stop_reason: "end_turn" });
    await handleIncoming(dm(ADMIN, "hi"), outbox);
    const names = toolNames(claude.requests[0].body);
    for (const n of ["onehub_panel_pages", "onehub_panel_inspect", "onehub_panel_run"]) assert.ok(names.includes(n), n);
  });

  it("runs ordinary changes at once as the person", async () => {
    claude.replies.push(
      { content: [toolUse("tu_p1", "onehub_panel_run", { page: "expenses/create", action: "create", data: { name: "Lakban" } })], stop_reason: "tool_use" },
      { content: [text("Beres.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "catat expense lakban"), outbox);
    const execute = onehubCalls.find((c) => c.path === "/panel/execute");
    assert.equal(execute?.body.token, "panel-tok");
    assert.deepEqual(execute?.body.requested_by, { name: ADMIN.name, number: ADMIN.number });
    assert.equal(sent.find((s) => s.text?.startsWith("✅"))?.text, "✅ Expense dibuat.\n\nBuat expense Lakban");
  });

  it("holds destructive changes until the person types the code, which Claude never sees", async () => {
    claude.replies.push(
      { content: [toolUse("tu_p2", "onehub_panel_run", { page: "expenses", action: "delete", record: "12" })], stop_reason: "tool_use" },
      { content: [text("Cek kodenya ya.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "hapus expense 12"), outbox);
    assert.equal(onehubCalls.some((c) => c.path === "/panel/execute"), false);
    const ask = sent.find((s) => s.text?.startsWith("⚠️"));
    const code = /YA (\d{4})/.exec(ask?.text ?? "")?.[1];
    assert.ok(code);
    assert.doesNotMatch(JSON.stringify(claude.requests[1].body), new RegExp(`YA ${code}`));

    const wrong = code === "1111" ? "2222" : "1111";
    await handleIncoming(dm(ADMIN, `ya ${wrong}`), outbox);
    assert.equal(onehubCalls.some((c) => c.path === "/panel/execute"), false);
    assert.match(sent.at(-1)?.text ?? "", /tidak cocok/);

    await handleIncoming(dm(ADMIN, `YA ${code}`), outbox);
    const execute = onehubCalls.find((c) => c.path === "/panel/execute");
    assert.equal(execute?.body.record, "12");
    assert.equal(sent.at(-1)?.text, "✅ Expense dihapus.");
    assert.equal(claude.requests.length, 2, "the code replies never reached Claude");

    // Used once.
    claude.replies.push({ content: [text("?")], stop_reason: "end_turn" });
    await handleIncoming(dm(ADMIN, `YA ${code}`), outbox);
    assert.equal(onehubCalls.filter((c) => c.path === "/panel/execute").length, 1);
  });

  it("refuses panel tools outside allowed chats", async () => {
    const result = await runTool("onehub_panel_run", { page: "expenses", action: "delete", record: "1" }, { chat: dm(WIFE, "").chat, outbox });
    assert.equal(result.isError, true);
    assert.equal(onehubCalls.length, 0);
  });
});

describe("onehub resi", () => {
  it("sends the label PDF onehub makes, as the person", async () => {
    claude.replies.push(
      { content: [toolUse("tu_r1", "onehub_resi", { order: "260803ABC" })], stop_reason: "tool_use" },
      { content: [text("Ini resinya.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "kirim resi 260803ABC"), outbox);
    const call = onehubCalls.find((c) => c.path === "/resi");
    assert.deepEqual(call?.body, { order: "260803ABC", requested_by: { name: ADMIN.name, number: ADMIN.number } });
    assert.equal(files.length, 1);
    assert.equal(files[0].fileName, "Resi 260803ABC.pdf");
    assert.equal(files[0].mimetype, "application/pdf");
    assert.equal(files[0].data.toString(), "%PDF-resi");
    assert.equal(files[0].chatId, dm(ADMIN, "").chat.chatId);
  });

  it("passes onehub's reason on when there is no label", async () => {
    const result = await runTool("onehub_resi", { order: "NOPE" }, { chat: dm(ADMIN, "").chat, outbox });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /NOPE/);
    assert.equal(files.length, 0);
  });

  it("refuses outside allowed chats", async () => {
    const result = await runTool("onehub_resi", { order: "260803ABC" }, { chat: dm(WIFE, "").chat, outbox });
    assert.equal(result.isError, true);
    assert.equal(onehubCalls.length, 0);
  });

  it("is the only onehub tool offered in a group from ONEHUB_RESI_GROUPS", async () => {
    claude.replies.push({ content: [text("Siap")], stop_reason: "end_turn" });
    await handleIncoming(inGroup(ADMIN, "Friday, resi 260803ABC", "gudang@g.us"), outbox);
    const body = claude.requests[0].body;
    assert.deepEqual(toolNames(body).filter((n: string) => n.startsWith("onehub_")), ["onehub_resi"]);
    assert.match(JSON.stringify(body.system), /onehub_resi/);
    assert.doesNotMatch(JSON.stringify(body.system), /onehub_query/);
  });

  it("sends the label into that group, but only for ONEHUB_USERS", async () => {
    const result = await runTool("onehub_resi", { order: "260803ABC" }, { chat: inGroup(ADMIN, "", "gudang@g.us").chat, outbox });
    assert.equal(result.isError, false);
    assert.equal(files.length, 1);
    assert.equal(files[0].chatId, "gudang@g.us");

    const stranger = await runTool("onehub_resi", { order: "260803ABC" }, { chat: inGroup(WIFE, "", "gudang@g.us").chat, outbox });
    assert.equal(stranger.isError, true);
    assert.equal(files.length, 1);
  });

  it("keeps the rest of onehub out of that group", async () => {
    const chat = inGroup(ADMIN, "", "gudang@g.us").chat;
    for (const [name, input] of [["onehub_panel_pages", {}], ["onehub_adjust_stock", { sku: "A", new_qty: 1 }]] as const) {
      const result = await runTool(name, input, { chat, outbox });
      assert.equal(result.isError, true, name);
    }
    assert.equal(onehubCalls.some((c) => c.path !== "/actions"), false);
  });

  it("refuses the label in other groups", async () => {
    const result = await runTool("onehub_resi", { order: "260803ABC" }, { chat: inGroup(ADMIN, "").chat, outbox });
    assert.equal(result.isError, true);
    assert.equal(files.length, 0);
  });
});

describe("onehub reading", () => {
  it("only accepts single SELECT statements", () => {
    assert.equal(checkQuery("  select 1;  "), "select 1");
    assert.equal(checkQuery("WITH t AS (SELECT 1) SELECT * FROM t"), "WITH t AS (SELECT 1) SELECT * FROM t");
    assert.throws(() => checkQuery("update products set stock = 0"), /Only SELECT/);
    assert.throws(() => checkQuery("select 1; delete from orders"), /one statement/);
    assert.throws(() => checkQuery("select set_config('statement_timeout', '0', false)"), /isn't allowed/);
    assert.throws(() => checkQuery("select pg_sleep(60)"), /isn't allowed/);
  });

  it("can't be talked past the function check with comments, quotes, schemas or escapes", () => {
    for (const sql of [
      "select pg_sleep/**/(5)",
      "select pg_sleep(1) -- x",
      'select "pg_sleep"(5)',
      'select pg_catalog."pg_sleep"(5)',
      'select "pg_catalog"."pg_sleep" (5)',
      "select pg_sleep\n(5)",
      'select U&"pg\\005fsleep"(5)',
      "select pg_advisory_lock(1)",
      "select pg_try_advisory_lock(1)",
      'select "pg_advisory_lock_shared"(1)',
      "with t as (select pg_catalog.dblink_connect('x')) select * from t",
    ]) {
      assert.throws(() => checkQuery(sql), /isn't allowed|comments|U& escapes/, sql);
    }
    assert.equal(checkQuery('select "sleep_minutes", advisory from "orders"'), 'select "sleep_minutes", advisory from "orders"');
  });

  it("puts a LIMIT around the checked query, so the database stops past the cap", () => {
    assert.equal(limited("select * from orders order by id"), "SELECT * FROM (\nselect * from orders order by id\n) AS friday_rows LIMIT 201");
    assert.equal(limited(checkQuery("WITH t AS (SELECT 1) SELECT * FROM t;")), "SELECT * FROM (\nWITH t AS (SELECT 1) SELECT * FROM t\n) AS friday_rows LIMIT 201");
  });

  it("formats rows compactly and caps them", () => {
    assert.equal(formatRows(["a", "b"], []), "No rows.");
    assert.equal(formatRows(["sku", "qty"], [["A-1", 3], ["B 2\nx", null]]), "2 rows\nsku | qty\nA-1 | 3\nB 2 x | ");
    // Queries stop at 201 rows (see limited()), so past 200 the count isn't known.
    const many = formatRows(["n"], Array.from({ length: 201 }, (_, i) => [i]));
    assert.match(many, /^More than 200 rows \(showing the first 200/);
    assert.equal(many.split("\n").length, 202);
  });

  it("runs read-only queries against a real database", { skip: !process.env.ONEHUB_TEST_DATABASE_URL && "set ONEHUB_TEST_DATABASE_URL" }, async () => {
    const chat = dm(ADMIN, "").chat;
    const ok = await runTool("onehub_query", { sql: "select 1 + 1 as two, now()::date = current_date as today" }, { chat, outbox });
    assert.equal(ok.content, "1 row\ntwo | today\n2 | true");
    const write = await runTool("onehub_query", { sql: "with x as (insert into t values (1) returning 1) select * from x" }, { chat, outbox });
    assert.equal(write.isError, true);
    const schema = await runTool("onehub_schema", {}, { chat, outbox });
    assert.match(schema.content, /^Orders live in `orders`\.\n\nReadable tables: /);
  });
});

describe("onehub's database connection", () => {
  it("keeps running when the database drops an idle connection", () => {
    const pool = onehubPool();
    assert.ok(pool.listenerCount("error") >= 1);
    assert.doesNotThrow(() => pool.emit("error", new Error("Connection terminated unexpectedly")));
  });
});

describe("onehub actions after outside text", () => {
  const asked = () => sent.find((s) => s.text?.startsWith("⚠️"));

  it("asks for the code when the turn has read outside text, and runs it on the code", async () => {
    const chat = dm(ADMIN, "").chat;
    const result = await runTool("onehub_adjust_stock", { sku: "ABC-12", new_qty: 7 }, { chat, outbox, turn: newTurn("stok ABC-12 jadi 7", true) });
    assert.equal(result.isError, false);
    assert.match(result.content, /Nothing has run yet/);
    assert.equal(onehubCalls.some((c) => c.path.endsWith("/execute")), false);
    assert.match(asked()?.text ?? "", /^⚠️ Ubah stok ABC-12: 10 → 7\n\nBalas \*YA \d{4}\*/);

    const code = /YA (\d{4})/.exec(asked()!.text!)![1];
    await handleIncoming(dm(ADMIN, `YA ${code}`), outbox);
    assert.equal(onehubCalls.filter((c) => c.path === "/actions/adjust_stock/execute").length, 1);
    assert.equal(sent.at(-1)?.text, "✅ Stok ABC-12 sekarang 7.");
    assert.equal(claude.requests.length, 0);
  });

  it("asks when Claude read query rows earlier in the same turn", async () => {
    claude.replies.push(
      { content: [toolUse("tu_q", "onehub_query", { sql: "select note from orders limit 1" })], stop_reason: "tool_use" },
      { content: [toolUse("tu_a", "onehub_adjust_stock", { sku: "ABC-12", new_qty: 0 })], stop_reason: "tool_use" },
      { content: [text("Cek kodenya.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "cek catatan order terakhir"), outbox);
    assert.equal(onehubCalls.some((c) => c.path.endsWith("/execute")), false);
    assert.ok(asked());
  });

  it("asks before an ordinary panel change too, and still runs it at once without outside text", async () => {
    const chat = dm(ADMIN, "").chat;
    const input = { page: "expenses/create", action: "create", data: { name: "Lakban" } };
    const held = await runTool("onehub_panel_run", input, { chat, outbox, turn: newTurn("catat expense lakban", true) });
    assert.match(held.content, /Nothing has run yet/);
    assert.equal(onehubCalls.some((c) => c.path === "/panel/execute"), false);
    assert.match(asked()?.text ?? "", /^⚠️ Buat expense Lakban/);

    const now = await runTool("onehub_panel_run", input, { chat, outbox, turn: newTurn("catat expense lakban") });
    assert.match(now.content, /onehub did it: Expense dibuat\./);
    assert.equal(onehubCalls.filter((c) => c.path === "/panel/execute").length, 1);
  });
});

describe("onehub executes without an answer", () => {
  const chat = dm(ADMIN, "").chat;
  const adjust = () => runTool("onehub_adjust_stock", { sku: "ABC-12", new_qty: 7 }, { chat, outbox });
  const executes = () => onehubCalls.filter((c) => c.path === "/actions/adjust_stock/execute");

  it("says a timed-out execute may have run, and retries the same preview with the same key", async () => {
    executeAnswer = "timeout";
    const first = await adjust();
    assert.equal(first.isError, true);
    assert.match(first.content, /^onehub may have run it: onehub didn't answer in time\. Check in onehub whether it happened before trying again\.$/);
    assert.doesNotMatch(first.content, /didn't run/);
    assert.ok(!sent.some((s) => s.text?.startsWith("✅")));

    executeAnswer = "json";
    const retry = await adjust();
    assert.equal(retry.isError, false);
    const [a, b] = executes();
    assert.ok(a.key && a.key === b.key, "the retry of the same preview sends the same Idempotency-Key");

    await adjust();
    assert.notEqual(executes()[2].key, a.key, "after an answer, a new execute is a new request");
  });

  it("reports a 200 that isn't JSON as done, not as an error", async () => {
    executeAnswer = "text";
    const result = await adjust();
    assert.equal(result.isError, false);
    assert.match(result.content, /^onehub ran it: /);
    assert.equal(sent.find((s) => s.text?.startsWith("✅"))?.text, "✅ onehub menjalankannya, tanpa keterangan.\n\nUbah stok ABC-12: 10 → 7");
  });
});

describe("onehub's action list", () => {
  it("leaves out actions whose names clash with Friday's own tools or aren't valid tool names", () => {
    const schema = { type: "object", properties: {} };
    const list = usableActions([
      { name: "adjust_stock", description: "ok", input_schema: schema },
      { name: "query", description: "clash", input_schema: schema },
      { name: "panel_run", description: "clash", input_schema: schema },
      { name: "resi", description: "clash", input_schema: schema },
      { name: "bad name!", description: "invalid", input_schema: schema },
      { name: "x".repeat(60), description: "too long", input_schema: schema },
      { name: "adjust_stock", description: "twice", input_schema: schema },
      { name: "no_schema", description: "no schema" },
    ]);
    assert.deepEqual(list.map((a) => a.name), ["adjust_stock"]);
  });
});
