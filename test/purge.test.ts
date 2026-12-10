import { ADMIN, claude } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { addContact, contactByNumber } from "../src/contacts.js";
import { db } from "../src/db.js";
import { chatModel, personModel, setChatModel, setPersonModel } from "../src/model.js";
import { createReminder } from "../src/reminders.js";
import { loadSession, saveSession } from "../src/session.js";
import { setStyle, styleOf } from "../src/styles.js";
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

const BUDI = { name: "Budi", number: "6285700000001" };
const PHONE = `${BUDI.number}@s.whatsapp.net`;
const LID = "201111111111111@lid";
const GROUP = "120363000000000099@g.us";
const dm = (text: string): Incoming => ({
  chat: { chatId: `${ADMIN.number}@s.whatsapp.net`, isGroup: false, chatName: ADMIN.name, sender: { ...ADMIN, isContact: true } },
  text,
  addressed: true,
});
const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { n: number }).n;
const session = (chatId: string) => saveSession(chatId, { system: "s", messages: [{ role: "user", content: "hi" }], tokens: 1, updatedAt: Date.now() });

beforeEach(() => {
  sent = [];
  claude.reset();
});

describe("/remove", () => {
  it("stops everything Friday did for the person and forgets their data, but keeps the admin's accounting", async () => {
    addContact(BUDI.name, BUDI.number);
    // Budi's private chat as Baileys 7 often names it, known from a turn.
    db.prepare("INSERT INTO turns (at, day, chat_id, chat_name, number, name, ms, outcome) VALUES (?, '2026-12-10', ?, 'Budi', ?, 'Budi', 1, 'ok')").run(Date.now(), LID, BUDI.number);
    db.prepare("INSERT INTO token_usage (day, number, name, model, input, cache_read, cache_write, output) VALUES ('2026-12-10', ?, 'Budi', 'claude-opus-5-5', 1, 0, 0, 1)").run(BUDI.number);

    const when = "2099-01-01T08:00";
    const his = createReminder({ chatId: GROUP, createdBy: BUDI.number, text: "arisan", when });
    const forHim = createReminder({ chatId: LID, createdBy: ADMIN.number, text: "minum obat", when, kind: "message" });
    const admins = createReminder({ chatId: GROUP, createdBy: ADMIN.number, text: "rapat", when });
    db.prepare("INSERT INTO memories (owner, fact, created_at) VALUES (?, 'suka kopi', 0), (?, 'admin suka teh', 0)").run(BUDI.number, ADMIN.number);
    for (const chatId of [PHONE, LID]) session(chatId);
    setChatModel(LID, "claude-haiku-5-5");
    setPersonModel(BUDI.number, "claude-sonnet-5-5");
    setStyle(LID, "Budi", "chill");
    const errand = db
      .prepare(
        `INSERT INTO errands (requester_number, requester_chat, requester_name, target_number, target_chat, target_name, goal, first_message, code, status, created_at, updated_at)
         VALUES (?, ?, 'Budi', '6289000000001', '6289000000001@s.whatsapp.net', 'Resto', 'pesan meja', 'halo', '', 'active', 0, 0)`,
      )
      .run(BUDI.number, LID).lastInsertRowid;
    session(`errand:${errand}`);
    db.prepare("INSERT INTO spotify_shares (owner, partner, created_at) VALUES (?, ?, 0), (?, ?, 0)").run(ADMIN.number, BUDI.number, BUDI.number, ADMIN.number);
    db.prepare("INSERT INTO access_requests (number, name, day) VALUES (?, 'Budi', '2026-12-01')").run(BUDI.number);
    db.prepare("INSERT INTO google_links (state, number, created_at) VALUES ('pending-state', ?, ?)").run(BUDI.number, Date.now());
    // Google's disconnect is made to fail; Hevy must still be disconnected.
    db.exec("CREATE TEMP TRIGGER google_fails BEFORE DELETE ON google_accounts BEGIN SELECT RAISE(ABORT, 'google is down'); END");
    db.prepare("INSERT INTO google_accounts (number, email, refresh_token, scopes, connected_at) VALUES (?, 'b@x.test', 'garbage', '', 0)").run(BUDI.number);
    db.prepare("INSERT INTO hevy_accounts (number, name, api_key, connected_at) VALUES (?, 'budi', 'x', 0)").run(BUDI.number);

    const original = console.error;
    console.error = () => {};
    try {
      await handleIncoming(dm("/remove Budi"), outbox);
    } finally {
      console.error = original;
      db.exec("DROP TRIGGER google_fails");
    }

    assert.equal(contactByNumber(BUDI.number), undefined);
    const active = (id: number) => (db.prepare("SELECT active FROM reminders WHERE id = ?").get(id) as { active: number }).active;
    assert.deepEqual([active(his.id), active(forHim.id), active(admins.id)], [0, 0, 1], "his and those to him stop, the admin's own stays");
    assert.equal(count("SELECT COUNT(*) AS n FROM memories WHERE owner = ?", BUDI.number), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM memories WHERE owner = ?", ADMIN.number), 1);
    assert.equal(loadSession(PHONE), undefined);
    assert.equal(loadSession(LID), undefined, "the chat keyed by LID goes too");
    assert.equal(loadSession(`errand:${errand}`), undefined);
    assert.deepEqual([chatModel(LID), personModel(BUDI.number), styleOf(LID)], [undefined, undefined, undefined]);
    assert.equal(count("SELECT COUNT(*) AS n FROM errands WHERE requester_number = ?", BUDI.number), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM spotify_shares WHERE owner = ? OR partner = ?", BUDI.number, BUDI.number), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM access_requests WHERE number = ?", BUDI.number), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM google_links WHERE number = ?", BUDI.number), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM hevy_accounts WHERE number = ?", BUDI.number), 0, "disconnected despite Google failing");
    // The admin's accounting stays.
    assert.equal(count("SELECT COUNT(*) AS n FROM token_usage WHERE number = ?", BUDI.number), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM turns WHERE number = ?", BUDI.number), 1);

    const reply = sent.at(-1)!.text;
    assert.match(reply, /Budi dihapus/);
    assert.match(reply, /2 pengingat/);
    assert.match(reply, /1 ingatan dan 1 titip pesan/);
    assert.match(reply, /gagal diputus: Google/);
    assert.match(reply, /pemakaian token[^\n]*tetap/);
    assert.equal(claude.requests.length, 0);
  });
});
