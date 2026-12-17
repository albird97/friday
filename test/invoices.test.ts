import "./invoices-env.js";
import { ADMIN, claude, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { db } from "../src/db.js";
import { invoicePdf, rupiah, tanggal } from "../src/docs/invoice.js";
import { nextInvoiceNumber } from "../src/invoices.js";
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
const chatOf = (who: { name: string; number: string }) => ({
  chatId: `${who.number}@s.whatsapp.net`,
  isGroup: false,
  chatName: who.name,
  sender: { ...who, isContact: true },
});
const dm = (who: { name: string; number: string }, text: string): Incoming => ({ chat: chatOf(who), text, addressed: true });
const toolNames = (body: any) => (body.tools as any[]).map((t) => t.name);
// The PDF's text, uncompressed by pdfkit's default for a test: good enough to find the words in it.
const words = async (data: Buffer) => {
  const { inflateSync } = await import("node:zlib");
  const raw = data.toString("latin1");
  let out = "";
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try {
      out += inflateSync(Buffer.from(m[1], "latin1")).toString("latin1");
    } catch {}
  }
  return [...out.matchAll(/<([0-9a-f]+)>/gi)].map((m) => Buffer.from(m[1], "hex").toString("latin1")).join("");
};

const paid = {
  client: "Crystal of the Sea",
  lines: [
    { description: "Paket endorsement: 1x Instagram Reels + 2x Instagram Story per paket", qty: 4, price: 225000 },
    { description: "Whitecart + Boost Code (include)", qty: 1, price: 0 },
  ],
  note: "Total deliverables: 4x Instagram Reels + 8x Instagram Story",
  date: "2026-12-17",
};

beforeEach(() => {
  claude.reset();
  sent = [];
  files = [];
  db.exec("DELETE FROM invoices");
});

describe("invoice format", () => {
  it("writes rupiah and dates the Indonesian way", () => {
    assert.equal(rupiah(900000), "900.000");
    assert.equal(rupiah(0), "0");
    assert.equal(rupiah(12500000), "12.500.000");
    assert.equal(tanggal("2026-12-07"), "7 Desember 2026");
  });

  it("asks for payment to the account on a paid invoice, and not on a barter", async () => {
    const base = { number: "N/1", date: "2026-12-17", platform: "Instagram", from: { name: "E" }, to: { name: "B" }, bank: { bank: "BCA", accountNumber: "1234567890", accountName: "E S" } };
    const paidText = await words(await invoicePdf({ ...base, lines: [{ description: "Reels", qty: 2, price: 450000 }] }));
    assert.match(paidText, /Rp900\.000/);
    assert.match(paidText, /1234567890/);
    const barterText = await words(await invoicePdf({ ...base, lines: [{ description: "Reels", qty: 1, price: 0 }] }));
    assert.match(barterText, /barter/);
    assert.doesNotMatch(barterText, /1234567890/);
  });
});

describe("invoices", () => {
  it("are offered only to INVOICE_USERS in their private chat", async () => {
    claude.replies.push({ content: [{ type: "text", text: "Hai" }], stop_reason: "end_turn" }, { content: [{ type: "text", text: "Hai" }], stop_reason: "end_turn" });
    await handleIncoming(dm(WIFE, "hai"), outbox);
    await handleIncoming(dm(ADMIN, "hai"), outbox);
    assert.ok(toolNames(claude.requests[0].body).includes("create_invoice"));
    assert.ok(!toolNames(claude.requests[1].body).includes("create_invoice"));
    const refused = await runTool("create_invoice", paid, { chat: chatOf(ADMIN), outbox });
    assert.equal(refused.isError, true);
    assert.equal(files.length, 0);
  });

  it("sends the PDF here, numbered per month, and records it", async () => {
    const first = await runTool("create_invoice", paid, { chat: chatOf(WIFE), outbox });
    assert.notEqual(first.isError, true, first.content);
    const second = await runTool("create_invoice", { ...paid, client: "Plivy Official", date: "2026-12-20" }, { chat: chatOf(WIFE), outbox });
    const january = await runTool("create_invoice", { ...paid, date: "2027-01-03" }, { chat: chatOf(WIFE), outbox });
    assert.match(first.content, /INV\/CHLOE\/2026\/12\/001/);
    assert.match(second.content, /INV\/CHLOE\/2026\/12\/002/);
    assert.match(january.content, /INV\/CHLOE\/2027\/01\/001/);
    assert.equal(files[0].chatId, chatOf(WIFE).chatId);
    assert.equal(files[0].fileName, "Invoice_Endorsement_Crystal_of_the_Sea.pdf");
    assert.equal(files[0].mimetype, "application/pdf");
    assert.equal(files[0].caption, "INV/CHLOE/2026/12/001 · Crystal of the Sea · Rp900.000");
    assert.ok(files[0].data.subarray(0, 5).toString() === "%PDF-");
    const text = await words(files[0].data);
    for (const expected of ["INVOICE", "Endorsement Instagram", "17 Desember 2026", "Ellyvia Jesslyn", "@chloestelline.w", "Crystal of the Sea", "225.000", "900.000", "BCA", "1234567890", "Total deliverables"]) {
      assert.ok(text.includes(expected), `missing ${expected}`);
    }
    assert.equal(nextInvoiceNumber("2026-12-31").number, "INV/CHLOE/2026/12/003");
  });

  it("keeps the number when one is remade, and refuses numbers it never made", async () => {
    await runTool("create_invoice", paid, { chat: chatOf(WIFE), outbox });
    const remade = await runTool("create_invoice", { ...paid, number: "INV/CHLOE/2026/12/001", lines: [{ description: "Reels", qty: 1, price: 500000 }] }, { chat: chatOf(WIFE), outbox });
    assert.match(remade.content, /INV\/CHLOE\/2026\/12\/001.*Rp500\.000/);
    const rows = db.prepare("SELECT number, total FROM invoices").all();
    assert.deepEqual(rows.map((r: any) => [r.number, r.total]), [["INV/CHLOE/2026/12/001", 500000]]);
    const unknown = await runTool("create_invoice", { ...paid, number: "INV/CHLOE/2026/12/009" }, { chat: chatOf(WIFE), outbox });
    assert.equal(unknown.isError, true);
    assert.equal(files.length, 2);
  });

  it("lists recent ones, barter included", async () => {
    await runTool("create_invoice", paid, { chat: chatOf(WIFE), outbox });
    await runTool("create_invoice", { client: "Little Bloom", lines: [{ description: "1x Reels", price: 0 }], date: "2026-12-18" }, { chat: chatOf(WIFE), outbox });
    assert.match(files[1].caption ?? "", /barter/);
    const list = await runTool("list_invoices", {}, { chat: chatOf(WIFE), outbox });
    assert.match(list.content, /INV\/CHLOE\/2026\/12\/002 · 2026-12-18 · Little Bloom · barter/);
    assert.match(list.content, /INV\/CHLOE\/2026\/12\/001 · 2026-12-17 · Crystal of the Sea · Rp900\.000/);
  });
});
