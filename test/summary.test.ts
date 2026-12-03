import { ADMIN, claude } from "./setup.js";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { config } from "../src/config.js";
import { db } from "../src/db.js";
import { addMemory, memoriesFor } from "../src/memory.js";
import { expireSession, loadSession, saveSession } from "../src/session.js";
import type { Outbox } from "../src/types.js";

// A conversation that starts over (an hour of quiet, or past SESSION_MAX_TOKENS) carries a summary of everything
// before it, not just its last messages, so long conversations keep their context while each message stays cheap.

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
const text = (t: string) => ({ type: "text", text: t });

/** A stored conversation that has gone stale: `exchanges` questions and answers, the first one about a booking code. */
function staleConversation(exchanges: number, summary?: string) {
  const messages: BetaMessageParam[] = [];
  for (let i = 0; i < exchanges; i++) {
    messages.push({ role: "user", content: [{ type: "text", text: i === 0 ? "Kode booking hotel saya QX77, tolong catat" : `pertanyaan ${i}` }] });
    messages.push({ role: "assistant", content: [{ type: "text", text: i === 0 ? "Dicatat: QX77." : `jawaban ${i}` }] });
  }
  saveSession(chatId, { system: "old prompt", messages, tokens: 1000, updatedAt: 0, ...(summary && { summary }) });
}

const defaults = { ...config };
beforeEach(() => {
  claude.reset();
  sent = [];
  db.prepare("DELETE FROM sessions").run();
  db.prepare("DELETE FROM memories").run();
});
afterEach(() =>
  Object.assign(config, {
    FRIDAY_AI_PROVIDER: defaults.FRIDAY_AI_PROVIDER,
    FRIDAY_SUMMARY_MODEL: defaults.FRIDAY_SUMMARY_MODEL,
    FRIDAY_AUTO_MEMORY: defaults.FRIDAY_AUTO_MEMORY,
  }),
);
const facts = () => memoriesFor([ADMIN.number]).map((m) => m.fact);

describe("long conversations", () => {
  it("carries a summary of everything before into the next conversation, made by the small model", async () => {
    staleConversation(14); // 28 messages: the booking code is long out of the last-12 recap
    claude.replies.push({ content: [text("SUMMARY:\n- Kode booking hotel: QX77")], stop_reason: "end_turn" }, { content: [text("QX77.")], stop_reason: "end_turn" });
    await handleIncoming(dm("kode booking saya apa?"), outbox);

    const [summarizing, answering] = claude.requests.map((r) => r.body);
    assert.equal(summarizing.model, "claude-haiku-5-5");
    assert.deepEqual(summarizing.output_config, { effort: "low" });
    assert.match(summarizing.messages[0].content, /Kode booking hotel saya QX77/);
    const system = JSON.stringify(answering.system);
    assert.match(system, /a summary[^"]*\\n- Kode booking hotel: QX77/);
    assert.match(system, /jawaban 13/, "the last messages come along too");
    assert.doesNotMatch(JSON.stringify(answering.system[0]), /QX77/, "in the chat's own part: the shared cached part is unchanged");
    assert.equal(answering.messages.length, 1, "the new conversation starts small");
    assert.deepEqual(sent, ["QX77."]);
    assert.equal(loadSession(chatId)!.summary, "- Kode booking hotel: QX77");
  });

  it("folds the earlier summary into the next one, so nothing drops out over many restarts", async () => {
    staleConversation(2, "- Kode booking hotel: QX77");
    claude.replies.push(
      { content: [text("SUMMARY:\n- Kode booking hotel: QX77\n- Check-in Jumat")], stop_reason: "end_turn" },
      { content: [text("Siap.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm("check-in hari Jumat ya"), outbox);
    assert.match(claude.requests[0].body.messages[0].content, /^Summary so far:\n- Kode booking hotel: QX77\n\nLatest conversation:\n/);
    assert.match(JSON.stringify(claude.requests[1].body.system), /Check-in Jumat/);
  });

  it("doesn't call the small model when the last messages already are the whole conversation", async () => {
    staleConversation(2);
    claude.replies.push({ content: [text("Halo lagi.")], stop_reason: "end_turn" });
    await handleIncoming(dm("halo"), outbox);
    assert.equal(claude.requests.length, 1);
    assert.match(JSON.stringify(claude.requests[0].body.system), /Kode booking hotel saya QX77/, "the recap still carries it");
  });

  it("still answers, with the recap, when the summary can't be made", async () => {
    staleConversation(14);
    claude.replies.push(
      { content: [], stop_reason: "end_turn", status: 500 },
      { content: [], stop_reason: "end_turn", status: 500 }, // its one retry
      { content: [text("Tetap dijawab.")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm("halo"), outbox);
    assert.deepEqual(sent, ["Tetap dijawab."]);
    assert.match(JSON.stringify(claude.requests.at(-1)!.body.system), /jawaban 13/);
  });

  it("can be switched off", async () => {
    config.FRIDAY_SUMMARY_MODEL = "";
    staleConversation(14);
    claude.replies.push({ content: [text("ok")], stop_reason: "end_turn" });
    await handleIncoming(dm("halo"), outbox);
    assert.equal(claude.requests.length, 1);
  });

  it("works the same with claude-agent-sdk, where Claude Code starts the new conversation", async () => {
    config.FRIDAY_AI_PROVIDER = "claude-agent-sdk";
    staleConversation(14);
    claude.replies.push({ content: [text("SUMMARY:\n- Kode booking hotel: QX77")], stop_reason: "end_turn" }, { content: [text("QX77.")], stop_reason: "end_turn" });
    await handleIncoming(dm("kode booking saya apa?"), outbox);
    assert.equal(claude.requests[0].body.model, "claude-haiku-5-5");
    assert.match(JSON.stringify(claude.requests[1].body.system), /Kode booking hotel: QX77/);
    assert.deepEqual(sent, ["QX77."]);

    // And inside one conversation Claude Code resumes it whole, with the prompt and history cached for an hour.
    claude.replies.push({ content: [text("Masih QX77.")], stop_reason: "end_turn" });
    await handleIncoming(dm("yakin?"), outbox);
    const resumed = claude.requests[2].body;
    assert.match(JSON.stringify(resumed.messages), /kode booking saya apa[\s\S]*QX77\.[\s\S]*yakin/);
    assert.ok(resumed.system.some((b: any) => b.cache_control?.ttl === "1h"));
    expireSession(chatId);
  });
});

describe("long-term memory", () => {
  beforeEach(() => (config.FRIDAY_AUTO_MEMORY = true));

  it("learns lasting facts when a conversation ends, and knows them in the next one", async () => {
    staleConversation(2);
    claude.replies.push(
      {
        content: [text("SUMMARY:\n- Albert mencatat kode booking QX77\nNEW FACTS:\n- Albert suka kopi tubruk.\n- Albert's daughter is Nara, born 4 May 2019.\n- Albert suka kopi tubruk.")],
        stop_reason: "end_turn",
      },
      { content: [text("Kopi tubruk, seperti biasa?")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm("pesan kopi dong"), outbox);

    const learning = claude.requests[0].body;
    assert.equal(learning.model, "claude-haiku-5-5");
    assert.match(learning.system, /NEW FACTS:[\s\S]*passwords, PINs[\s\S]*Google, Spotify, Shopee, Hevy/);
    assert.match(learning.messages[0].content, /Already remembered:\n\(nothing yet\)/);
    assert.deepEqual(facts(), ["Albert suka kopi tubruk.", "Albert's daughter is Nara, born 4 May 2019."], "each fact once");
    assert.match(JSON.stringify(claude.requests[1].body.system), /What you remember[^"]*Albert suka kopi tubruk[^"]*Nara/);
    assert.equal(loadSession(chatId)!.summary, undefined, "a short conversation needs no summary: the recap holds it all");
  });

  it("only adds what it doesn't know yet, and nothing when there's nothing new", async () => {
    addMemory(ADMIN.number, "Albert suka kopi tubruk.");
    staleConversation(2);
    claude.replies.push(
      { content: [text("SUMMARY:\n- ok\nNEW FACTS:\n- albert suka kopi tubruk.\n- (none)")], stop_reason: "end_turn" },
      { content: [text("ok")], stop_reason: "end_turn" },
    );
    await handleIncoming(dm("halo"), outbox);
    assert.match(claude.requests[0].body.messages[0].content, /Already remembered:\n- Albert suka kopi tubruk\./);
    assert.deepEqual(facts(), ["Albert suka kopi tubruk."]);
  });

  it("keeps learned facts to the chat they came from", async () => {
    const group = "120363000000000001@g.us";
    saveSession(group, {
      system: "old",
      messages: [
        { role: "user", content: [{ type: "text", text: "Albert: arisan tiap Minggu pertama" }] },
        { role: "assistant", content: [{ type: "text", text: "Dicatat." }] },
      ],
      tokens: 100,
      updatedAt: 0,
    });
    claude.replies.push(
      { content: [text("SUMMARY:\n- arisan\nNEW FACTS:\n- Arisan grup ini tiap Minggu pertama.")], stop_reason: "end_turn" },
      { content: [text("Siap")], stop_reason: "end_turn" },
    );
    await handleIncoming({ chat: { chatId: group, isGroup: true, chatName: "Keluarga", sender: { ...ADMIN, isContact: true } }, text: "Friday, kapan arisan?", addressed: true }, outbox);
    assert.deepEqual(memoriesFor([group]).map((m) => m.fact), ["Arisan grup ini tiap Minggu pertama."]);
    assert.deepEqual(facts(), [], "not in Albert's private memories");
    assert.deepEqual(memoriesFor(["shared"]), [], "never shared everywhere");
  });

  it("stops adding on its own once a chat remembers a lot, so prompts stay small", async () => {
    for (let i = 0; i < 60; i++) addMemory(ADMIN.number, `fakta ${i}`);
    staleConversation(2);
    claude.replies.push({ content: [text("ok")], stop_reason: "end_turn" });
    await handleIncoming(dm("halo"), outbox);
    assert.equal(claude.requests.length, 1, "no extra call: nothing to summarize or learn");
    assert.equal(facts().length, 60);
  });

  it("updates and forgets outdated memories, suppresses near-duplicates, and carries tool actions into summaries", async () => {
    const workId = addMemory(ADMIN.number, "Albert works at OldCorp in Jakarta.");
    const hobbyId = addMemory(ADMIN.number, "Albert drinks soda every morning.");
    saveSession(chatId, {
      system: "old",
      messages: [
        { role: "user", content: [{ type: "text", text: "Sekarang aku pindah kerja ke NewCorp dan sudah berhenti minum soda." }] },
        { role: "assistant", content: [{ type: "text", text: "Selamat atas kerja barunya!" }] },
      ],
      toolNotes: ["create_document: Sent CV-Albert.pdf (18 KB) to this chat."],
      tokens: 100,
      updatedAt: 0,
    });
    claude.replies.push(
      {
        content: [
          text(
            `SUMMARY:\n- Albert pindah ke NewCorp; CV-Albert.pdf sudah dibuat.\nNEW FACTS:\n- UPDATE #${workId}: Albert works at NewCorp in Jakarta.\n- FORGET #${hobbyId}\n- Albert works at NewCorp in Jakarta!`,
          ),
        ],
        stop_reason: "end_turn",
      },
      { content: [text("Siap!")], stop_reason: "end_turn" },
    );

    await handleIncoming(dm("halo"), outbox);
    const summaryPrompt = claude.requests[0].body.messages[0].content as string;
    assert.match(summaryPrompt, /Tool actions in this conversation:\n- create_document: Sent CV-Albert\.pdf/);
    assert.match(summaryPrompt, new RegExp(`Albert works at OldCorp in Jakarta\\. \\(#${workId}\\)`));
    assert.deepEqual(facts(), ["Albert works at NewCorp in Jakarta."], "updated in place, forgotten old one, skipped near-duplicate");
  });
});
