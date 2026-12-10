import { ADMIN, claude, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { contactByNumber, removeContact } from "../src/contacts.js";
import { db } from "../src/db.js";
import type { Outbox } from "../src/types.js";

let sent: { chatId: string; text: string }[] = [];
const outbox: Outbox = {
  async sendText(chatId, text) {
    sent.push({ chatId, text });
  },
  async sendFile() {},
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
};

const GROUP = "120363000000000055@g.us";
const OTHER = { name: "Budi", number: "6285555555555" };
const private_ = (n: string) => `${n}@s.whatsapp.net`;
const dm = (from: { name: string; number: string }, text: string, chatId = private_(from.number)): Incoming => ({
  chat: { chatId, isGroup: false, chatName: from.name, sender: { ...from, isContact: true } },
  text,
  addressed: true,
});
const inGroup = (from: { name: string; number: string }, text: string): Incoming => ({
  chat: { chatId: GROUP, isGroup: true, chatName: "Kongkow", sender: { ...from, isContact: from !== OTHER } },
  text,
  addressed: true,
});

beforeEach(() => {
  claude.reset();
  sent = [];
});

describe("while Friday is paused", () => {
  it("doesn't hand the admin's unknown slash text to Claude, in a private chat or a quieted group", async () => {
    await handleIncoming(dm(ADMIN, "/stop"), outbox);
    sent = [];
    await handleIncoming(dm(ADMIN, "/bukanperintah tolong jawab"), outbox);
    assert.equal(claude.requests.length, 0);
    assert.match(sent.at(-1)!.text, /sedang dihentikan/);
    await handleIncoming(dm(ADMIN, "/lanjut"), outbox);
    assert.match(sent.at(-1)!.text, /aktif lagi/);

    await handleIncoming(inGroup(ADMIN, "/diam 1j"), outbox);
    sent = [];
    await handleIncoming(inGroup(ADMIN, "/bukanperintah"), outbox);
    assert.equal(claude.requests.length, 0);
    assert.equal(sent.length, 0, "nothing in the quieted group");
    await handleIncoming(inGroup(ADMIN, "/bangun"), outbox);
    assert.match(sent.at(-1)!.text, /aktif lagi/);
  });
});

describe("/id", () => {
  it("answers in a group privately, so the group doesn't see the sender's number", async () => {
    await handleIncoming(inGroup(OTHER, "/id"), outbox);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chatId, private_(OTHER.number));
    assert.match(sent[0].text, new RegExp(`Chat id: ${GROUP}\\nYour number: \\+${OTHER.number}`));

    await handleIncoming(dm(WIFE, "/id"), outbox);
    assert.equal(sent[1].chatId, private_(WIFE.number));
  });
});

describe("/add", () => {
  it("refuses a number without its country code", async () => {
    await handleIncoming(dm(ADMIN, "/add Tante Rina 081234567890"), outbox);
    assert.match(sent.at(-1)!.text, /kode negara[\s\S]*\/add Tante Rina 6281234567890/);
    assert.equal(contactByNumber("081234567890"), undefined);
  });

  it("settles the person's website access request", async () => {
    const number = "6287100000001";
    db.prepare("INSERT INTO access_requests (number, name, day) VALUES (?, 'Rina', '2026-12-01')").run(number);
    await handleIncoming(dm(ADMIN, `/add Rina ${number}`), outbox);
    assert.ok(contactByNumber(number));
    assert.equal(db.prepare("SELECT 1 FROM access_requests WHERE number = ?").get(number), undefined);
    removeContact(number);
  });
});

describe("announcements", () => {
  it("are noted for the person even when their reply comes from a chat keyed by LID", async () => {
    await handleIncoming(dm(ADMIN, "/umumkan Friday sekarang bisa membaca catatan suara"), outbox);
    claude.replies.push({ content: [{ type: "text", text: "Iya!" }], stop_reason: "end_turn" });
    await handleIncoming(dm(WIFE, "beneran?", "209999999999999@lid"), outbox);
    assert.match(JSON.stringify(claude.requests.at(-1)!.body.messages.at(-1)), /System note[^"]*already sent[^"]*catatan suara/);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM announcement_notes").get() as { n: number }).n, 0, "given once");
  });
});
