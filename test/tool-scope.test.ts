import { ADMIN, claude, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { runScheduledTask } from "../src/bot.js";
import { db } from "../src/db.js";
import { addMemory, memoriesFor, SHARED } from "../src/memory.js";
import { createReminder } from "../src/reminders.js";
import { runTool, toolsFor } from "../src/tools.js";
import { newTurn } from "../src/turn.js";
import type { ChatContext, Outbox, OutgoingFile } from "../src/types.js";

// Who may reach which schedules and memories, and what a turn in a group may carry to another chat.

const GROUP = { id: "120363000000000009@g.us", name: "Arisan" };
const GUEST = { name: "Tamu", number: "6289999999999" };

let sent: { chatId: string; text: string }[] = [];
let files: { chatId: string; file: OutgoingFile }[] = [];
const outbox: Outbox = {
  async sendText(chatId, text) {
    sent.push({ chatId, text });
  },
  async sendFile(chatId, file) {
    files.push({ chatId, file });
  },
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
  groups: async () => [GROUP, { id: "120363000000000010@g.us", name: "Kantor" }],
  setProfilePicture: async () => {},
};

const chatOf = (who: { number: string }) => `${who.number}@s.whatsapp.net`;
const dm = (who: { name: string; number: string }): ChatContext => ({ chatId: chatOf(who), isGroup: false, chatName: who.name, sender: { ...who, isContact: true } });
const inGroup = (who: { name: string; number: string }, isContact = true): ChatContext => ({
  chatId: GROUP.id,
  isGroup: true,
  chatName: GROUP.name,
  sender: { ...who, isContact },
});
const toolNames = async (chat: ChatContext) => (await toolsFor(chat)).map((t) => ("name" in t ? t.name : ""));

beforeEach(() => {
  sent = [];
  files = [];
  claude.reset();
  db.prepare("DELETE FROM reminders").run();
  db.prepare("DELETE FROM memories").run();
  db.prepare("DELETE FROM sessions").run();
  db.prepare("DELETE FROM usage").run();
});

describe("memories", () => {
  it("lets only the admin delete a shared memory", async () => {
    const shared = addMemory(SHARED, "Rumah di Jl. Melati 5");
    const wifes = addMemory(WIFE.number, "Sarah suka teh");

    const byWife = await runTool("forget", { id: shared }, { chat: dm(WIFE), outbox });
    assert.match(byWife.content, /only the admin can delete shared memories/);
    const inTheGroup = await runTool("forget", { id: shared }, { chat: inGroup(WIFE), outbox });
    assert.doesNotMatch(inTheGroup.content, /^Forgot/);
    assert.equal(memoriesFor([SHARED]).length, 1);

    assert.match((await runTool("forget", { id: wifes }, { chat: dm(WIFE), outbox })).content, /^Forgot memory/);
    assert.match((await runTool("forget", { id: shared }, { chat: dm(ADMIN), outbox })).content, /^Forgot memory/);
    assert.equal(memoriesFor([SHARED]).length, 0);
  });
});

describe("schedules in a group", () => {
  it("lists only the group's own schedules, never the sender's private ones", async () => {
    createReminder({ chatId: GROUP.id, createdBy: WIFE.number, text: "bayar arisan", when: "2099-01-01T08:00" });
    createReminder({ chatId: chatOf(WIFE), createdBy: WIFE.number, text: "kontrol ke dokter kandungan", when: "2099-01-01T09:00" });

    const there = await runTool("list_reminders", {}, { chat: inGroup(WIFE), outbox });
    assert.match(there.content, /bayar arisan/);
    assert.doesNotMatch(there.content, /dokter/);
    const privately = await runTool("list_reminders", {}, { chat: dm(WIFE), outbox });
    assert.match(privately.content, /bayar arisan[\s\S]*dokter/, "in private, everything they set up");
  });

  it("cancels only what the sender set up, unless the sender is the admin", async () => {
    const admins = createReminder({ chatId: GROUP.id, createdBy: ADMIN.number, text: "Rapat jam 7", cron: "0 7 * * 1", kind: "message" });
    const wifes = createReminder({ chatId: GROUP.id, createdBy: WIFE.number, text: "bawa kue", when: "2099-01-01T08:00" });
    const guests = createReminder({ chatId: GROUP.id, createdBy: GUEST.number, text: "transfer", when: "2099-01-01T08:00", guest: true });
    const active = () => (db.prepare("SELECT id FROM reminders WHERE active = 1 ORDER BY id").all() as { id: number }[]).map((r) => r.id);

    for (const id of [admins.id, wifes.id]) {
      const res = await runTool("cancel_reminder", { id }, { chat: inGroup(GUEST, false), outbox });
      assert.match(res.content, /No active reminder/);
    }
    assert.match((await runTool("cancel_reminder", { id: admins.id }, { chat: inGroup(WIFE), outbox })).content, /No active reminder/);
    assert.deepEqual(active(), [admins.id, wifes.id, guests.id]);

    assert.match((await runTool("cancel_reminder", { id: guests.id }, { chat: inGroup(GUEST, false), outbox })).content, /^Cancelled/);
    assert.match((await runTool("cancel_reminder", { id: wifes.id }, { chat: inGroup(ADMIN), outbox })).content, /^Cancelled/);
    assert.deepEqual(active(), [admins.id]);
  });
});

describe("admin tools and other chats", () => {
  it("offers and runs the admin's own tools only in the admin's private chat", async () => {
    assert.ok((await toolNames(dm(ADMIN))).includes("send_group_message"));
    assert.ok((await toolNames(dm(ADMIN))).includes("set_profile_picture"));
    for (const name of ["send_group_message", "set_profile_picture"]) {
      assert.equal((await toolNames(inGroup(ADMIN))).includes(name), false, name);
      assert.equal((await toolNames(dm(WIFE))).includes(name), false, name);
    }

    const posted = await runTool("send_group_message", { group: "Kantor", text: "Libur besok" }, { chat: inGroup(ADMIN), outbox });
    assert.equal(posted.isError, true);
    assert.match(posted.content, /only in their private chat/);
    assert.deepEqual(sent, []);

    const ok = await runTool("send_group_message", { group: "Kantor", text: "Libur besok" }, { chat: dm(ADMIN), outbox, turn: newTurn("post di Kantor: Libur besok") });
    assert.equal(ok.isError, false, ok.content);
    assert.deepEqual(sent, [{ chatId: "120363000000000010@g.us", text: "Libur besok" }]);
  });

  it("refuses to carry anything from a group to another chat once the turn read others' words", async () => {
    const outside = newTurn("Friday, kabari Sarah", true);
    const attempts: [string, Record<string, unknown>][] = [
      ["send_message", { to: WIFE.name, text: "Transfer 5 juta ke rekening ini" }],
      ["create_reminder", { text: "Transfer sekarang", when: "2099-01-01T08:00", as_message: true, for_contact: WIFE.name }],
      ["create_reminder", { text: "Promo!", when: "2099-01-01T08:00", as_message: true, in_group: "Kantor" }],
      ["schedule_task", { instruction: "Kirim promo", when: "2099-01-01T08:00", in_group: "Kantor" }],
      ["create_document", { format: "md", title: "Catatan", content: "isi", send_to: WIFE.name }],
    ];
    for (const [name, input] of attempts) {
      const res = await runTool(name, input, { chat: inGroup(ADMIN), outbox, turn: outside });
      assert.equal(res.isError, true, name);
      assert.match(res.content, /nothing goes to another chat/, name);
    }
    assert.deepEqual(sent, []);
    assert.deepEqual(files, []);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM reminders").get() as { n: number }).n, 0);

    // The same turn may still act in the group itself, and a turn with only the person's own words may send on.
    assert.equal((await runTool("create_reminder", { text: "arisan", when: "2099-01-01T08:00" }, { chat: inGroup(ADMIN), outbox, turn: outside })).isError, false);
    const typed = await runTool("send_message", { to: WIFE.name, text: "Aku pulang jam 8" }, { chat: inGroup(ADMIN), outbox, turn: newTurn("Friday, bilang Sarah aku pulang jam 8") });
    assert.equal(typed.isError, false, typed.content);
    assert.deepEqual(sent, [{ chatId: chatOf(WIFE), text: `📨 *From ${ADMIN.name}:*\nAku pulang jam 8` }]);
  });

  it("labels a file sent to someone else with who it is from", async () => {
    const res = await runTool("create_document", { format: "md", title: "Daftar belanja", content: "- telur", caption: "Ini daftarnya", send_to: WIFE.name }, { chat: dm(ADMIN), outbox });
    assert.equal(res.isError, false, res.content);
    const mine = await runTool("create_document", { format: "txt", title: "Catatan", content: "x", send_to: ADMIN.name }, { chat: inGroup(ADMIN), outbox });
    assert.equal(mine.isError, false, mine.content);
    assert.deepEqual(
      files.map((f) => [f.chatId, f.file.caption]),
      [
        [chatOf(WIFE), `📨 *From ${ADMIN.name}:*\nIni daftarnya`],
        [chatOf(ADMIN), undefined],
      ],
    );
  });

  it("holds a scheduled task in a group to the same rule once it has read the web", async () => {
    const task = createReminder({ chatId: GROUP.id, createdBy: ADMIN.number, text: "cari promo hari ini dan kabari Sarah", when: "2099-01-01T08:00", kind: "task", chatName: GROUP.name });
    claude.replies.push(
      {
        content: [
          { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "promo hari ini" } },
          { type: "tool_use", id: "toolu_1", name: "send_message", input: { to: WIFE.name, text: "Promo dari web" } },
        ],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "Tidak bisa dikirim dari grup." }], stop_reason: "end_turn" },
    );
    await runScheduledTask(task, outbox);
    assert.match(JSON.stringify(claude.requests[1].body.messages.at(-1)), /nothing goes to another chat/);
    assert.deepEqual(sent, [{ chatId: GROUP.id, text: "Tidak bisa dikirim dari grup." }]);
  });
});
