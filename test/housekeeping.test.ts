import { ADMIN, claude, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { pruneAccessRequests } from "../src/access.js";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { setDisabled } from "../src/contacts.js";
import { db } from "../src/db.js";
import { MAX_AGE_MS, pruneGroupLog } from "../src/groupcontext.js";
import { pruneImages, saveImage } from "../src/images.js";
import { localDay } from "../src/time.js";
import type { Outbox } from "../src/types.js";

const GROUP = "120363000000000088@g.us";
const QUIET = "120363000000000089@g.us";
const OTHER = { name: "Budi", number: "6285555555555" };
const KEY = "3f2a9c1e-5b7d-4e8f-a1b2-c3d4e5f60718";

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

const say = (from: { name: string; number: string }, text: string, addressed = false, chatId = GROUP): Incoming => ({
  chat: { chatId, isGroup: true, chatName: "Arisan", sender: { ...from, isContact: from !== OTHER } },
  text,
  addressed,
});
const kept = (chatId = GROUP) => (db.prepare("SELECT text FROM group_log WHERE chat_id = ? ORDER BY id").all(chatId) as { text: string }[]).map((r) => r.text);

beforeEach(() => {
  sent = [];
  claude.reset();
  db.prepare("DELETE FROM group_log").run();
});

describe("unaddressed group messages", () => {
  it("aren't kept from someone switched off in the dashboard", async () => {
    await handleIncoming(say(ADMIN, "/context on", true), outbox);
    setDisabled(WIFE.number, true);
    try {
      await handleIncoming(say(WIFE, "nanti aku telat ya"), outbox);
      assert.deepEqual(kept(), []);
    } finally {
      setDisabled(WIFE.number, false);
    }
    await handleIncoming(say(WIFE, "nanti aku telat ya"), outbox);
    assert.deepEqual(kept(), ["nanti aku telat ya"]);
  });

  it("never keep a Hevy key: one sent on its own or with /hevy gets the warning, other text is kept without it", async () => {
    sent = [];
    await handleIncoming(say(OTHER, `/hevy ${KEY}`), outbox);
    await handleIncoming(say(OTHER, ` ${KEY.toUpperCase()} `), outbox);
    assert.deepEqual(kept(), []);
    assert.equal(sent.length, 2);
    for (const warning of sent) {
      assert.equal(warning.chatId, GROUP);
      assert.match(warning.text, /Jangan kirim API key di grup/);
    }

    sent = [];
    await handleIncoming(say(OTHER, `ini key hevy aku ${KEY} jangan disebar`), outbox);
    assert.deepEqual(kept(), [], "a key in a sentence about it isn't kept either");
    assert.match(sent.at(-1)!.text, /Jangan kirim API key di grup/);

    sent = [];
    await handleIncoming(say(OTHER, `pesanan nomor ${KEY} sudah dikirim`), outbox);
    assert.deepEqual(kept(), ["pesanan nomor [key removed] sudah dikirim"]);
    assert.deepEqual(sent, [], "no warning for an id nothing calls a key");
  });
});

describe("housekeeping", () => {
  it("forgets group context older than 24 hours in every group, also one where nobody writes anymore", () => {
    const now = Date.now();
    const add = db.prepare("INSERT INTO group_log (chat_id, sender, text, at) VALUES (?, 'Budi', ?, ?)");
    add.run(QUIET, "lama", now - MAX_AGE_MS - 1000);
    add.run(QUIET, "baru", now - 1000);
    add.run(GROUP, "lama juga", now - MAX_AGE_MS - 1);
    pruneGroupLog(now);
    assert.deepEqual(kept(QUIET), ["baru"]);
    assert.deepEqual(kept(GROUP), []);
  });

  it("forgets access requests older than 30 days", () => {
    db.prepare("DELETE FROM access_requests").run();
    const now = new Date("2026-12-10T12:00:00+07:00");
    const ask = db.prepare("INSERT INTO access_requests (number, name, day) VALUES (?, ?, ?)");
    ask.run("6287000000001", "Rina", "2026-11-10"); // 30 days ago: kept
    ask.run("6287000000002", "Tono", "2026-11-09"); // 31 days ago
    ask.run("6287000000003", "Wati", localDay(now));
    pruneAccessRequests(now.getTime());
    assert.deepEqual((db.prepare("SELECT name FROM access_requests ORDER BY name").all() as { name: string }[]).map((r) => r.name), ["Rina", "Wati"]);
  });

  it("forgets photos older than 30 days", () => {
    const id = saveImage("x@s.whatsapp.net", "image/png", Buffer.from("png"));
    db.prepare("UPDATE images SET created_at = ? WHERE id = ?").run(Date.now() - 31 * 86_400_000, id);
    pruneImages();
    assert.equal(db.prepare("SELECT 1 FROM images WHERE id = ?").get(id), undefined);
    assert.equal(fs.existsSync(path.join(process.env.DATA_DIR!, "images", `${id}.png`)), false);
  });
});
