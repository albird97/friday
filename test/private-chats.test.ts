import { ADMIN, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { db } from "../src/db.js";
import { deletePrivateSessions, expirePrivateSessions, loadSession, privateChatIds, saveSession } from "../src/session.js";
import type { Outbox } from "../src/types.js";

const outbox: Outbox = {
  async sendText() {},
  async sendFile() {},
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
};

const PHONE = `${ADMIN.number}@s.whatsapp.net`;
const LID = "201234567890123@lid";
const turn = (chatId: string, number: string) =>
  db.prepare("INSERT INTO turns (at, day, chat_id, chat_name, number, name, ms, outcome) VALUES (?, '2026-12-10', ?, 'x', ?, 'x', 1, 'ok')").run(Date.now(), chatId, number);
const session = (chatId: string) => saveSession(chatId, { system: "s", messages: [{ role: "user", content: "hi" }], tokens: 1, updatedAt: Date.now() });

beforeEach(() => {
  db.prepare("DELETE FROM turns").run();
  db.prepare("DELETE FROM sessions").run();
  // Albert's chat as Baileys 7 often names it, plus chats with him that aren't private ones.
  for (const chatId of [LID, LID, "family@g.us", "errand:3", "cli", `cli:${ADMIN.number}`]) turn(chatId, ADMIN.number);
  turn("209999999999999@lid", WIFE.number);
});

describe("a person's private chats", () => {
  it("are the chat Friday writes to plus every 1:1 chat they were answered in, also one keyed by LID", () => {
    assert.deepEqual(privateChatIds(ADMIN.number, outbox), [PHONE, LID]);
    assert.deepEqual(privateChatIds("6287777777777", outbox), ["6287777777777@s.whatsapp.net"], "no turns yet");
  });

  it("can all be started over or forgotten, leaving groups and other people alone", () => {
    for (const chatId of [PHONE, LID, "family@g.us", "209999999999999@lid"]) session(chatId);
    expirePrivateSessions(ADMIN.number, outbox);
    assert.deepEqual([PHONE, LID, "family@g.us"].map((id) => loadSession(id)?.updatedAt === 0), [true, true, false]);

    deletePrivateSessions(ADMIN.number, outbox);
    assert.equal(loadSession(PHONE), undefined);
    assert.equal(loadSession(LID), undefined);
    assert.ok(loadSession("family@g.us"));
    assert.ok(loadSession("209999999999999@lid"));
  });
});
