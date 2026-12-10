import { claude } from "./setup.js";
import { beforeEach } from "node:test";
import type { Incoming, Media } from "../src/bot.js";
import { db } from "../src/db.js";
import type { Outbox } from "../src/types.js";

/** What Friday sent to WhatsApp in the current test. */
export const sent: { chatId: string; text: string }[] = [];

export const outbox: Outbox = {
  async sendText(chatId, text) {
    sent.push({ chatId, text });
  },
  async sendFile() {},
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
};

/** A private message from a contact. */
export function dm(from: { name: string; number: string }, text: string, media?: Media): Incoming {
  return { chat: { chatId: `${from.number}@s.whatsapp.net`, isGroup: false, chatName: from.name, sender: { ...from, isContact: true } }, text, media, addressed: true };
}

export const reply = (text: string) => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });
/** The blocks of the user turn in Claude request `i`. */
export const lastUserTurn = (i = 0) => claude.requests[i].body.messages.at(-1).content as any[];
export const lastUserText = (i = 0) => lastUserTurn(i).findLast((b: any) => b.type === "text")?.text as string;

beforeEach(() => {
  claude.reset();
  sent.length = 0;
  db.prepare("DELETE FROM sessions").run();
  db.prepare("DELETE FROM usage").run();
});
