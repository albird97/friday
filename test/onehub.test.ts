import "./onehub-env.js";
import { ADMIN, claude, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleIncoming, type Incoming } from "../src/bot.js";
import sharp from "sharp";
import { db } from "../src/db.js";
import { saveImage } from "../src/images.js";
import { checkQuery, formatRows } from "../src/onehub.js";
import { clearPanelConfirmations } from "../src/onehubpanel.js";
import { runTool } from "../src/tools.js";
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
type Call = { path: string; auth: string | null; body: any };
const onehubCalls: Call[] = [];
let executeFails = false;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const href = String(url);
  if (!href.startsWith("http://onehub.test/internal/friday")) return realFetch(url, init);
  const path = href.slice("http://onehub.test/internal/friday".length);
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  onehubCalls.push({ path, auth: new Headers(init?.headers).get("authorization"), body });
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (path === "/actions") {
    return json(200, {
      actions: [
        {
          name: "adjust_stock",
          description: "Set a product's stock count after a recount.",
          input_schema: { type: "object", properties: { sku: { type: "string" }, new_qty: { type: "integer" } }, required: ["sku", "new_qty"] },
        },
        {
          name: "invoice_photo",
          description: "Turn invoice photos into a draft purchase order.",
          input_schema: { type: "object", properties: { supplier: { type: "string" }, foto: { type: "array", items: { type: "integer" } } } },
          image_params: ["foto"],
        },
      ],
    });
  }
  if (path === "/guide") return json(200, { guide: "Orders live in `orders`." });
  if (path === "/panel/pages") return json(200, { text: "expenses — Expenses (Keuangan)" });
  if (path === "/panel/inspect") return json(200, { text: `Page ${body.page}: actions delete, create` });
  if (path === "/panel/preview") {
    const destructive = body.action === "delete";
    // Record "77" stands for a page onehub itself guards (accounts, shop settings): it sends its own code with the preview.
    const guarded = destructive && body.record === "77" ? { confirmation_code: "004217", confirmation_required_by_onehub: true } : {};
    return json(200, { summary: `${destructive ? "Hapus" : "Buat"} expense ${body.record ?? body.data?.name}`, destructive, token: "panel-tok", ...guarded });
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
  if (path === "/actions/invoice_photo/preview") return json(200, { summary: `Baca ${body.params.foto.length} foto`, token: "photo-tok" });
  if (path === "/actions/invoice_photo/execute") return json(200, { message: "Sedang dibaca AI." });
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
  clearPanelConfirmations();
});

describe("onehub access", () => {
  it("offers onehub tools and instructions to allowed people in private chats, after the shared cached tools", async () => {
    claude.replies.push({ content: [text("Hi!")], stop_reason: "end_turn" });
    await handleIncoming(dm(ADMIN, "hi"), outbox);
    const body = claude.requests[0].body;
    const names = toolNames(body);
    assert.deepEqual(names.slice(-8), ["onehub_schema", "onehub_query", "onehub_adjust_stock", "onehub_invoice_photo", "onehub_panel_pages", "onehub_panel_inspect", "onehub_panel_run", "onehub_resi"]);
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

describe("onehub photos", () => {
  const png = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: "#cccccc" } }).png().toBuffer();

  it("numbers photos for onehub people and sends the photos themselves, shrunk to JPEG, for image parameters", async () => {
    const big = await png(3000, 1200);
    claude.replies.push({ content: [text("Oke.")], stop_reason: "end_turn" });
    await handleIncoming({ ...dm(ADMIN, "nota SG"), media: { kind: "image", mimetype: "image/png", size: big.length, download: async () => big } } as Incoming, outbox);
    const note = JSON.stringify(claude.requests[0].body.messages.at(-1).content);
    const id = Number(/image #(\d+)/.exec(note)?.[1]);
    assert.ok(id > 0, note);

    claude.replies.push(
      { content: [toolUse("tu_p1", "onehub_invoice_photo", { supplier: "SG", foto: [id, `#${id}`] })], stop_reason: "tool_use" },
      { content: [text("Lagi dibaca.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "jadikan PO"), outbox);

    const preview = onehubCalls.find((c) => c.path === "/actions/invoice_photo/preview")!;
    const execute = onehubCalls.find((c) => c.path === "/actions/invoice_photo/execute")!;
    assert.equal(preview.body.params.supplier, "SG");
    assert.equal(preview.body.params.foto.length, 2);
    assert.deepEqual(execute.body.params, preview.body.params);
    const photo = preview.body.params.foto[0];
    assert.equal(photo.mimetype, "image/jpeg");
    const meta = await sharp(Buffer.from(photo.data, "base64")).metadata();
    assert.equal(meta.format, "jpeg");
    assert.equal(meta.width, 2576);
    assert.ok(sent.some((s) => s.text === "✅ Sedang dibaca AI.\n\nBaca 2 foto"));
  });

  it("only sends photos seen in the same chat", async () => {
    const other = saveImage(chatOf(WIFE), "image/png", await png(10, 10));
    claude.replies.push(
      { content: [toolUse("tu_p2", "onehub_invoice_photo", { supplier: "SG", foto: [other] })], stop_reason: "tool_use" },
      { content: [text("Fotonya tidak ada.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "pakai foto itu"), outbox);
    assert.equal(onehubCalls.some((c) => c.path.startsWith("/actions/invoice_photo")), false);
    const toolResult = claude.requests[1].body.messages.at(-1).content[0];
    assert.equal(toolResult.is_error, true);
    assert.match(toolResult.content, new RegExp(`Image #${other} isn't in this chat`));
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

  it("shows onehub's own code when the preview carries one, and sends the person's reply back with execute", async () => {
    claude.replies.push(
      { content: [toolUse("tu_p3", "onehub_panel_run", { page: "expenses", action: "delete", record: "77" })], stop_reason: "tool_use" },
      { content: [text("Cek kodenya ya.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "hapus expense 77"), outbox);
    const ask = sent.find((s) => s.text?.startsWith("⚠️"));
    assert.match(ask?.text ?? "", /YA 004217/, "the code onehub will check, not one Friday made up");
    assert.doesNotMatch(JSON.stringify(claude.requests[1].body), /004217/, "Claude never sees it");

    await handleIncoming(dm(ADMIN, "ya 004218"), outbox);
    assert.equal(onehubCalls.some((c) => c.path === "/panel/execute"), false, "a wrong code never reaches onehub");
    assert.match(sent.at(-1)?.text ?? "", /tidak cocok/);

    await handleIncoming(dm(ADMIN, "YA 004217"), outbox);
    const execute = onehubCalls.find((c) => c.path === "/panel/execute");
    assert.equal(execute?.body.record, "77");
    assert.equal(execute?.body.token, "panel-tok");
    assert.equal(execute?.body.confirmation_code, "004217");
    assert.equal(sent.at(-1)?.text, "✅ Expense dihapus.");
  });

  it("sends no confirmation_code when onehub's preview carried none", async () => {
    claude.replies.push(
      { content: [toolUse("tu_p4", "onehub_panel_run", { page: "expenses", action: "delete", record: "12" })], stop_reason: "tool_use" },
      { content: [text("Cek kodenya ya.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm(ADMIN, "hapus expense 12"), outbox);
    const code = /YA (\d{4})\*/.exec(sent.find((s) => s.text?.startsWith("⚠️"))?.text ?? "")?.[1];
    assert.ok(code, "Friday's own four-digit code");
    await handleIncoming(dm(ADMIN, `YA ${code}`), outbox);
    const execute = onehubCalls.find((c) => c.path === "/panel/execute");
    assert.ok(execute);
    assert.equal("confirmation_code" in execute.body, false);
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

  it("formats rows compactly and caps them", () => {
    assert.equal(formatRows(["a", "b"], []), "No rows.");
    assert.equal(formatRows(["sku", "qty"], [["A-1", 3], ["B 2\nx", null]]), "2 rows\nsku | qty\nA-1 | 3\nB 2 x | ");
    const many = formatRows(["n"], Array.from({ length: 250 }, (_, i) => [i]));
    assert.match(many, /^250 rows \(showing the first 200/);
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
