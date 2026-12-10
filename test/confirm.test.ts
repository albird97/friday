import { ADMIN, claude, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { askConfirmation, clearConfirmations, confirmationNotes, confirmPending } from "../src/confirm.js";
import { db } from "../src/db.js";
import type { ChatContext, Outbox } from "../src/types.js";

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

const chatOf = (who: { name: string; number: string }): ChatContext => ({
  chatId: `${who.number}@s.whatsapp.net`,
  isGroup: false,
  chatName: who.name,
  sender: { ...who, isContact: true },
});
const dm = (who: { name: string; number: string }, text: string): Incoming => ({ chat: chatOf(who), text, addressed: true });
const codeIn = (text: string | undefined) => /YA (\d{4})/.exec(text ?? "")?.[1] ?? assert.fail(`no code in ${text}`);
const otherCode = (code: string) => (code === "1111" ? "2222" : "1111");

let runs = 0;
const action = (summary = "Kirim email ke budi@contoh.id", result = "Email terkirim.") => ({
  summary,
  run: async () => {
    runs++;
    return result;
  },
});

beforeEach(() => {
  claude.reset();
  sent = [];
  runs = 0;
  clearConfirmations();
  db.prepare("DELETE FROM usage").run(); // the daily message limit in setup.ts is 3
});

describe("confirmation codes", () => {
  it("sends the summary and a code, and tells Claude nothing has run", async () => {
    const forClaude = await askConfirmation(chatOf(ADMIN), outbox, action());
    assert.match(sent[0].text, /^⚠️ Kirim email ke budi@contoh\.id\n\nBalas \*YA \d{4}\* dalam 10 menit untuk menjalankan\. Abaikan pesan ini kalau tidak jadi\.$/);
    assert.equal(sent[0].chatId, chatOf(ADMIN).chatId);
    assert.match(forClaude, /Nothing has run yet/);
    assert.doesNotMatch(forClaude, /\d{4}/, "Claude never learns the code");
    assert.equal(runs, 0);
  });

  it("runs the action on the right code, once, and refuses a wrong one", async () => {
    await askConfirmation(chatOf(ADMIN), outbox, action());
    const code = codeIn(sent[0].text);

    assert.equal(await confirmPending(chatOf(ADMIN), `ya ${otherCode(code)}`, outbox), true);
    assert.equal(sent.at(-1)!.text, "Kodenya tidak cocok, tidak ada yang dijalankan. Periksa lagi pesan konfirmasinya.");
    assert.equal(runs, 0);

    assert.equal(await confirmPending(chatOf(ADMIN), ` OK ${code} `, outbox), true);
    assert.equal(sent.at(-1)!.text, "✅ Email terkirim.");
    assert.equal(runs, 1);

    assert.equal(await confirmPending(chatOf(ADMIN), `YA ${code}`, outbox), false, "used up: an ordinary message now");
    assert.equal(runs, 1);
  });

  it("reports a failed action", async () => {
    await askConfirmation(chatOf(ADMIN), outbox, {
      summary: "Hapus expense 12",
      run: async () => {
        throw new Error("onehub didn't do it: sudah dihapus.");
      },
    });
    assert.equal(await confirmPending(chatOf(ADMIN), `YA ${codeIn(sent[0].text)}`, outbox), true);
    assert.equal(sent.at(-1)!.text, "❌ onehub didn't do it: sudah dihapus.");
    assert.match(confirmationNotes(chatOf(ADMIN)) ?? "", /Hapus expense 12 → failed: onehub didn't do it/);
  });

  it("expires after 10 minutes", async () => {
    await askConfirmation(chatOf(ADMIN), outbox, action());
    const code = codeIn(sent[0].text);
    const now = Date.now();
    mock.method(Date, "now", () => now + 10 * 60_000 + 1000);
    try {
      assert.equal(await confirmPending(chatOf(ADMIN), `YA ${code}`, outbox), true);
    } finally {
      mock.restoreAll();
    }
    assert.equal(sent.at(-1)!.text, "Kodenya sudah kedaluwarsa, jadi tidak ada yang dijalankan. Minta ulang ke Friday kalau masih perlu.");
    assert.equal(runs, 0);
    assert.equal(await confirmPending(chatOf(ADMIN), `YA ${code}`, outbox), false, "gone once expired");
  });

  it("belongs to the person who was asked", async () => {
    await askConfirmation(chatOf(ADMIN), outbox, action());
    const code = codeIn(sent[0].text);
    const impostor: ChatContext = { ...chatOf(ADMIN), sender: { ...WIFE, isContact: true } };
    assert.equal(await confirmPending(impostor, `YA ${code}`, outbox), false);
    assert.equal(await confirmPending(chatOf(WIFE), `YA ${code}`, outbox), false, "nor does it carry over to their chat");
    assert.equal(runs, 0);
    assert.equal(await confirmPending(chatOf(ADMIN), `YA ${code}`, outbox), true);
    assert.equal(runs, 1);
  });

  it("is only for private chats", async () => {
    const group: ChatContext = { chatId: "family@g.us", isGroup: true, chatName: "Family", sender: { ...ADMIN, isContact: true } };
    await assert.rejects(askConfirmation(group, outbox, action()), /private chat/);
    assert.equal(sent.length, 0, "no code where others could read it");
    assert.equal(await confirmPending(group, "YA 1234", outbox), false);
  });

  it("keeps only the latest request in a chat", async () => {
    await askConfirmation(chatOf(ADMIN), outbox, action("Kirim email ke budi@contoh.id", "Email ke Budi terkirim."));
    const first = codeIn(sent[0].text);
    await askConfirmation(chatOf(ADMIN), outbox, action("Kirim email ke rina@contoh.id", "Email ke Rina terkirim."));
    const second = codeIn(sent[1].text);
    if (first !== second) {
      assert.equal(await confirmPending(chatOf(ADMIN), `YA ${first}`, outbox), true);
      assert.match(sent.at(-1)!.text, /tidak cocok/);
    }
    assert.equal(await confirmPending(chatOf(ADMIN), `YA ${second}`, outbox), true);
    assert.equal(sent.at(-1)!.text, "✅ Email ke Rina terkirim.");
    assert.equal(runs, 1);
  });

  it("tells Claude what ran on the person's next message, once, and never shows it the code reply", async () => {
    await askConfirmation(chatOf(ADMIN), outbox, action());
    await handleIncoming(dm(ADMIN, `YA ${codeIn(sent[0].text)}`), outbox);
    assert.equal(sent.at(-1)!.text, "✅ Email terkirim.");
    assert.equal(claude.requests.length, 0, "the code reply never reaches Claude");

    claude.replies.push({ content: [{ type: "text", text: "Sudah." }], stop_reason: "end_turn" }, { content: [{ type: "text", text: "Oke." }], stop_reason: "end_turn" });
    await handleIncoming(dm(ADMIN, "sudah terkirim?"), outbox);
    await handleIncoming(dm(ADMIN, "makasih"), outbox);
    const lastTurn = (i: number) => JSON.stringify(claude.requests[i].body.messages.at(-1).content);
    assert.match(lastTurn(0), /\[System note: after the person confirmed with a code, this ran: Kirim email ke budi@contoh\.id → Email terkirim\.\]/);
    assert.doesNotMatch(lastTurn(1), /System note: after the person confirmed/);
    assert.equal(confirmationNotes(chatOf(ADMIN)), undefined);
  });
});
