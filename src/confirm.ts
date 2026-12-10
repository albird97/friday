import { randomInt } from "node:crypto";
import { clip } from "./format.js";
import type { ChatContext, Outbox } from "./types.js";

// Actions that wait for the person to type a code Friday sends them ("YA 1234"). The code goes straight to WhatsApp
// and is checked here, before Claude sees the message, so text in an email, a web page or the conversation can't
// confirm anything on its own. One action waits per chat; a newer one replaces it.

const CONFIRM_MINUTES = 10;

export type PendingAction = {
  /** What will happen, in the person's language; sent to them with the code. */
  summary: string;
  /** Does it once the code is right; its result is sent as "✅ …", an error as "❌ …". */
  run: () => Promise<string>;
};

type Pending = PendingAction & { code: string; number: string; expires: number };

const pending = new Map<string, Pending>();
/** What ran after a code since the chat's last turn, so Claude knows on the next message. */
const outcomes = new Map<string, string[]>();

/** Sends the person `action.summary` and a code, and holds the action until they type it. Private chats only. */
export async function askConfirmation(chat: ChatContext, outbox: Outbox, action: PendingAction): Promise<string> {
  // In a group, anyone could read the code and type it.
  if (chat.isGroup) throw new Error("This needs the person to confirm with a code, which only works in their private chat with me.");
  const code = String(randomInt(1000, 10_000));
  pending.set(chat.chatId, { ...action, code, number: chat.sender.number, expires: Date.now() + CONFIRM_MINUTES * 60_000 });
  await outbox.sendText(chat.chatId, `⚠️ ${action.summary}\n\nBalas *YA ${code}* dalam ${CONFIRM_MINUTES} menit untuk menjalankan. Abaikan pesan ini kalau tidak jadi.`);
  return (
    "Nothing has run yet: the person was sent what it will do and a code to type. When they reply with it, Friday runs " +
    "it and tells them the result. Don't repeat the details or ask for the code; answer in one short line at most."
  );
}

/**
 * "YA 1234" in reply to a held action: runs it without Claude. Returns true when the message was that reply (right or
 * wrong code), so it isn't also sent to Claude.
 */
export async function confirmPending(chat: ChatContext, text: string, outbox: Outbox): Promise<boolean> {
  const match = /^\s*(?:ya|yes|ok)\s+(\d{4})\s*$/i.exec(text);
  if (!match || chat.isGroup) return false;
  const wait = pending.get(chat.chatId);
  if (!wait || wait.number !== chat.sender.number) return false;
  if (Date.now() > wait.expires) {
    pending.delete(chat.chatId);
    await outbox.sendText(chat.chatId, "Kodenya sudah kedaluwarsa, jadi tidak ada yang dijalankan. Minta ulang ke Friday kalau masih perlu.");
    return true;
  }
  if (match[1] !== wait.code) {
    await outbox.sendText(chat.chatId, "Kodenya tidak cocok, tidak ada yang dijalankan. Periksa lagi pesan konfirmasinya.");
    return true;
  }
  pending.delete(chat.chatId);
  let outcome: string;
  let reply: string;
  try {
    const result = await wait.run();
    [outcome, reply] = [result, `✅ ${result}`];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    [outcome, reply] = [`failed: ${message}`, `❌ ${message}`];
  }
  // Noted before the reply goes out, so Claude hears of it even if sending fails.
  const line = `${wait.summary} → ${outcome}`.replace(/\s+/g, " ").trim();
  outcomes.set(chat.chatId, [...(outcomes.get(chat.chatId) ?? []), clip(line, 300)]);
  await outbox.sendText(chat.chatId, reply);
  return true;
}

/** What ran after a code since this chat's last turn, once: Claude never saw the "YA 1234" reply. */
export function confirmationNotes(chat: ChatContext): string | undefined {
  const ran = outcomes.get(chat.chatId);
  if (!ran) return undefined;
  outcomes.delete(chat.chatId);
  return `[System note: after the person confirmed with a code, this ran: ${ran.join("; ")}]`;
}

/** For tests. */
export function clearConfirmations(): void {
  pending.clear();
  outcomes.clear();
}
