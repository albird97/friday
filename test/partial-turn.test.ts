import { ADMIN, claude } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { db } from "../src/db.js";
import { loadSession } from "../src/session.js";
import type { Outbox } from "../src/types.js";

// A turn that fails after it already did something: kept, and the person told what was done, so a retry doesn't do it twice.

let sent: string[] = [];
const outbox: Outbox = {
  async sendText(_chatId, text) {
    sent.push(text);
  },
  async sendFile() {},
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
};
const chatId = `${ADMIN.number}@s.whatsapp.net`;
const dm = (text: string): Incoming => ({ chat: { chatId, isGroup: false, chatName: ADMIN.name, sender: { ...ADMIN, isContact: true } }, text, addressed: true });
const reminders = () => db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE text = 'Bayar listrik'").get() as { n: number };

beforeEach(() => {
  sent = [];
  claude.reset();
  db.prepare("DELETE FROM sessions").run();
  db.prepare("DELETE FROM reminders").run();
});

describe("a turn that fails after acting", () => {
  it("keeps what was done in the conversation and tells the person, instead of asking them to try again", async () => {
    claude.replies.push(
      { content: [{ type: "tool_use", id: "toolu_1", name: "create_reminder", input: { text: "Bayar listrik", when: "2099-01-01T17:00" } }], stop_reason: "tool_use" },
      { content: [], stop_reason: "end_turn", status: 400 }, // the next step fails, and isn't retried
    );
    await handleIncoming(dm("ingatkan bayar listrik 1 Jan 2099 jam 5 sore"), outbox);
    assert.equal(reminders().n, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^Something went wrong partway through\. This was already done:\n- Created reminder #\d+ "Bayar listrik"/);
    assert.match(sent[0], /The rest didn't happen\. Tell me what's still needed rather than sending the same request again/);
    assert.doesNotMatch(sent[0], /Try again/);

    // The session holds the message and a note of what was done, ending on a complete exchange.
    const messages = loadSession(chatId)!.messages;
    assert.deepEqual(messages.map((m) => m.role), ["user", "assistant"]);
    assert.match(JSON.stringify(messages[1].content), /failed partway through[\s\S]*Already done before it failed:\\n- create_reminder: Created reminder/);

    // So the next message knows, and a valid history goes to Claude.
    claude.reset();
    claude.replies.push({ content: [{ type: "text", text: "Pengingatnya sudah ada." }], stop_reason: "end_turn" });
    await handleIncoming(dm("jadi sudah dibuat?"), outbox);
    const history = claude.requests[0].body.messages as { role: string }[];
    assert.deepEqual(history.map((m) => m.role), ["user", "assistant", "user"]);
    assert.match(JSON.stringify(history), /Already done before it failed/);
    assert.equal(reminders().n, 1);
  });

  it("still leaves the session as it was when nothing was said or done", async () => {
    claude.replies.push({ content: [], stop_reason: "end_turn", status: 400 });
    await handleIncoming(dm("halo"), outbox);
    assert.equal(loadSession(chatId), undefined);
    assert.match(sent[0], /Something in that message tripped me up/);
  });
});
