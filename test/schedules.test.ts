import { ADMIN, claude, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { runScheduledTask } from "../src/bot.js";
import { config } from "../src/config.js";
import { db } from "../src/db.js";
import { createReminder, fireDueReminders, listReminders, MAX_GUEST_REMINDERS, MAX_SCHEDULES, type Reminder } from "../src/reminders.js";
import { runTool } from "../src/tools.js";
import type { ChatContext, Outbox } from "../src/types.js";

const GROUP = { id: "120363000000000001@g.us", name: "Futsal Kamis" };

let sent: { chatId: string; text: string }[] = [];
const outbox: Outbox = {
  async sendText(chatId, text) {
    sent.push({ chatId, text });
  },
  async sendFile() {},
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
  groups: async () => [GROUP, { id: "120363000000000002@g.us", name: "Keluarga" }],
};

const dm = (who: { name: string; number: string }, isContact = true): ChatContext => ({
  chatId: `${who.number}@s.whatsapp.net`,
  isGroup: false,
  chatName: who.name,
  sender: { ...who, isContact },
});

beforeEach(() => {
  sent = [];
  claude.reset();
  db.prepare("DELETE FROM reminders").run();
});

describe("scheduled messages and tasks", () => {
  it("sends a scheduled message exactly as written, and a reminder with its label", async () => {
    const message = createReminder({ chatId: "chat-a", createdBy: ADMIN.number, text: "Selamat pagi semua ☀️", cron: "0 7 * * *", kind: "message" });
    createReminder({ chatId: "chat-a", createdBy: ADMIN.number, text: "minum vitamin", cron: "0 7 * * *" });
    await fireDueReminders(outbox, new Date(message.due_at + 1000));
    assert.deepEqual(sent.map((s) => s.text).sort(), ["Selamat pagi semua ☀️", "⏰ *Reminder:* minum vitamin"]);
    assert.ok(listReminders(["chat-a"], "x").every((r) => r.due_at > message.due_at));
  });

  it("hands a due task to Friday once and moves it to its next run", async () => {
    const task = createReminder({ chatId: "chat-a", createdBy: ADMIN.number, text: "kirim poll futsal", cron: "0 17 * * 5", kind: "task" });
    const ran: Reminder[] = [];
    const runTask = async (t: Reminder) => void ran.push(t);
    await fireDueReminders(outbox, new Date(task.due_at + 1000), undefined, runTask);
    await fireDueReminders(outbox, new Date(task.due_at + 20_000), undefined, runTask);
    assert.deepEqual(ran.map((t) => t.text), ["kirim poll futsal"]);
    assert.equal(sent.length, 0, "a task sends nothing by itself");
    assert.equal(listReminders(["chat-a"], "x")[0].due_at - task.due_at, 7 * 24 * 3600_000);
  });

  it("skips a message or task that is over an hour late, but still sends a late reminder", async () => {
    const message = createReminder({ chatId: "chat-a", createdBy: ADMIN.number, text: "Selamat pagi", cron: "0 7 * * *", kind: "message" });
    createReminder({ chatId: "chat-a", createdBy: ADMIN.number, text: "poll", cron: "0 7 * * *", kind: "task" });
    createReminder({ chatId: "chat-a", createdBy: ADMIN.number, text: "obat", cron: "0 7 * * *" });
    const ran: Reminder[] = [];
    await fireDueReminders(outbox, new Date(message.due_at + 3 * 3600_000), undefined, async (t) => void ran.push(t));
    assert.equal(ran.length, 0);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /obat[\s\S]*was due/);
    assert.ok(listReminders(["chat-a"], "x").every((r) => r.due_at > message.due_at + 3 * 3600_000));
  });

  it("keeps tasks from repeating more than hourly or piling up", () => {
    assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "t", cron: "*/30 * * * *", kind: "task" }), /once an hour/);
    assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "t", cron: "0,30 8 * * *", kind: "task" }), /once an hour/);
    for (let i = 0; i < 10; i++) createReminder({ chatId: "c", createdBy: WIFE.number, text: `t${i}`, cron: `${i} * * * *`, kind: "task" });
    assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "t", cron: "0 9 * * *", kind: "task" }), /10 scheduled tasks/);
    createReminder({ chatId: "c", createdBy: WIFE.number, text: "fixed", cron: "*/15 * * * *", kind: "message" });
  });

  it("refuses a cron with a seconds field, for every kind", () => {
    for (const kind of ["reminder", "message", "task"] as const) {
      assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "spam", cron: "* * * * * *", kind }), /5-field cron.*seconds/);
      assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "spam", cron: "0 0 8 * * *", kind }), /5-field cron/);
    }
    assert.equal(listReminders(["c"], WIFE.number).length, 0);
  });

  it("keeps reminders and scheduled messages at least 15 minutes apart", () => {
    for (const kind of ["reminder", "message"] as const) {
      assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "t", cron: "* * * * *", kind }), /every 15 minutes/);
      assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "t", cron: "*/10 * * * *", kind }), /every 15 minutes/);
      assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "t", cron: "0,5 8 * * *", kind }), /every 15 minutes/);
      createReminder({ chatId: "c", createdBy: WIFE.number, text: "t", cron: "0,15 8 * * *", kind });
    }
    assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "t", cron: "*/15 * * * *", kind: "task" }), /once an hour/);
  });

  it(`caps each person's active reminders and scheduled messages at ${MAX_SCHEDULES}`, () => {
    for (let i = 0; i < MAX_SCHEDULES; i++) {
      createReminder({ chatId: "c", createdBy: WIFE.number, text: `r${i}`, when: "2099-01-01T08:00", kind: i % 2 ? "message" : "reminder" });
    }
    assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "one more", when: "2099-01-01T09:00" }), /already have 30 reminders and scheduled messages/);
    assert.throws(() => createReminder({ chatId: "c", createdBy: WIFE.number, text: "one more", cron: "0 9 * * *", kind: "message" }), /cancel one first/);
    // Someone else, and tasks, have their own allowance.
    createReminder({ chatId: "c", createdBy: ADMIN.number, text: "admin's", when: "2099-01-01T09:00" });
    createReminder({ chatId: "c", createdBy: WIFE.number, text: "task", cron: "0 9 * * *", kind: "task" });
    // A cancelled one frees a place.
    db.prepare("UPDATE reminders SET active = 0 WHERE text = 'r0'").run();
    createReminder({ chatId: "c", createdBy: WIFE.number, text: "one more", when: "2099-01-01T09:00" });
  });

  it("lets a guest in a group set only a few one-off reminders for that group", async () => {
    const guest = { chatId: GROUP.id, isGroup: true, chatName: GROUP.name, sender: { name: "Tamu", number: "6289999999999", isContact: false } };
    const asGuest = (input: Record<string, unknown>) => runTool("create_reminder", { text: "bayar kas", ...input }, { chat: guest, outbox });

    for (const input of [{ repeat_cron: "0 8 * * *" }, { when: "2099-01-01T08:00", as_message: true }, { when: "2099-01-01T08:00", for_contact: WIFE.name }]) {
      const refused = await asGuest(input);
      assert.equal(refused.isError, true, JSON.stringify(input));
      assert.match(refused.content, /Only known contacts/);
    }
    for (let i = 0; i < MAX_GUEST_REMINDERS; i++) assert.equal((await asGuest({ when: `2099-01-0${i + 1}T08:00` })).isError, false);
    const fourth = await asGuest({ when: "2099-01-09T08:00" });
    assert.equal(fourth.isError, true);
    assert.match(fourth.content, /already have 3 reminders waiting/);
    assert.deepEqual(
      (db.prepare("SELECT chat_id, kind, cron FROM reminders").all() as object[]).map((r) => ({ ...r })),
      Array.from({ length: MAX_GUEST_REMINDERS }, () => ({ chat_id: GROUP.id, kind: "reminder", cron: null })),
    );
  });

  it("labels a scheduled message for someone else with who it is from", async () => {
    const res = await runTool("create_reminder", { text: "Jangan lupa jemput Adik", when: "2099-01-01T15:00", as_message: true, for_contact: WIFE.name }, { chat: dm(ADMIN), outbox });
    assert.equal(res.isError, false, res.content);
    const own = await runTool("create_reminder", { text: "Catatan untuk diri sendiri", when: "2099-01-01T15:00", as_message: true, for_contact: ADMIN.name }, { chat: dm(ADMIN), outbox });
    assert.equal(own.isError, false, own.content);
    const reminder = await runTool("create_reminder", { text: "minum obat", when: "2099-01-01T15:00", for_contact: WIFE.name }, { chat: dm(ADMIN), outbox });
    assert.equal(reminder.isError, false, reminder.content);

    const { due } = db.prepare("SELECT MAX(due_at) AS due FROM reminders").get() as { due: number };
    await fireDueReminders(outbox, new Date(due + 1000));
    const byText = (a: { text: string }, b: { text: string }) => a.text.localeCompare(b.text);
    assert.deepEqual(
      sent.sort(byText),
      [
        { chatId: `${ADMIN.number}@s.whatsapp.net`, text: "Catatan untuk diri sendiri" },
        { chatId: `${WIFE.number}@s.whatsapp.net`, text: `⏰ *Reminder:* minum obat (from ${ADMIN.name})` },
        { chatId: `${WIFE.number}@s.whatsapp.net`, text: `📨 *From ${ADMIN.name}:*\nJangan lupa jemput Adik` },
      ].sort(byText),
    );
  });

  it("lets the admin schedule in a group from a private chat, and nobody else", async () => {
    const ok = await runTool("schedule_task", { instruction: "Kirim poll siapa ikut futsal", repeat_cron: "0 17 * * 4", in_group: "futsal" }, { chat: dm(ADMIN), outbox });
    assert.equal(ok.isError, false, ok.content);
    assert.match(ok.content, /in Futsal Kamis/);
    const row = db.prepare("SELECT chat_id, kind, chat_name FROM reminders WHERE text LIKE 'Kirim poll%'").get();
    assert.deepEqual(row, { chat_id: GROUP.id, kind: "task", chat_name: GROUP.name });

    const message = await runTool("create_reminder", { text: "Selamat pagi!", repeat_cron: "0 7 * * *", as_message: true, in_group: "keluarga" }, { chat: dm(ADMIN), outbox });
    assert.equal(message.isError, false, message.content);
    assert.match(message.content, /scheduled message[\s\S]*Keluarga/);

    const wife = await runTool("schedule_task", { instruction: "x", repeat_cron: "0 17 * * 4", in_group: "futsal" }, { chat: dm(WIFE), outbox });
    assert.equal(wife.isError, true);
    const stranger = await runTool("schedule_task", { instruction: "berita", repeat_cron: "0 7 * * *" }, { chat: dm({ name: "X", number: "6289999999999" }, false), outbox });
    assert.equal(stranger.isError, true);
  });

  it("runs a due task as a message from its owner in that chat, never as a command", async () => {
    const task = createReminder({ chatId: GROUP.id, createdBy: ADMIN.number, text: "/umumkan halo", when: "2099-01-01T17:00", kind: "task", chatName: GROUP.name });
    claude.replies.push({ content: [{ type: "text", text: "Ini rangkuman minggu ini." }], stop_reason: "end_turn" });
    await runScheduledTask(task, outbox);
    assert.equal(claude.requests.length, 1);
    const userText = claude.requests[0].body.messages.at(-1).content.findLast((b: any) => b.type === "text").text as string;
    assert.match(userText, new RegExp(`${ADMIN.name}: \\[Scheduled task #${task.id} that ${ADMIN.name} set up, due now: /umumkan halo\\]`));
    assert.deepEqual(sent, [{ chatId: GROUP.id, text: "Ini rangkuman minggu ini." }]);
  });

  it("lets a task stay quiet, and tells the next run what the last one said", async () => {
    const task = createReminder({ chatId: GROUP.id, createdBy: ADMIN.number, text: "cek poll, umumkan kalau ada vote", cron: "0 * * * *", kind: "task", chatName: GROUP.name });
    const due = () => db.prepare("SELECT * FROM reminders WHERE id = ?").get(task.id) as Reminder;
    const userText = () => claude.requests.at(-1)!.body.messages.at(-1).content.findLast((b: any) => b.type === "text").text as string;

    claude.replies.push({ content: [{ type: "text", text: "[skip]" }], stop_reason: "end_turn" });
    await runScheduledTask(due(), outbox);
    assert.deepEqual(sent, [], "nothing to say, nothing sent");
    assert.match(JSON.stringify(claude.requests[0].body.system), /reply exactly \[skip\]/);

    claude.replies.push({ content: [{ type: "text", text: "Budi ikut 🎉" }], stop_reason: "end_turn" });
    await runScheduledTask(due(), outbox);
    assert.match(userText(), /The last time it ran you sent nothing\./);
    assert.deepEqual(sent, [{ chatId: GROUP.id, text: "Budi ikut 🎉" }]);

    claude.replies.push({ content: [{ type: "text", text: " [skip]\n" }], stop_reason: "end_turn" });
    await runScheduledTask(due(), outbox);
    assert.match(userText(), /Your message the last time it ran: "Budi ikut 🎉"/);
    assert.equal(sent.length, 1);
    assert.equal(due().last_said, "");
  });

  it("stops a task whose owner is no longer a contact", async () => {
    const task = createReminder({ chatId: "chat-a", createdBy: "6280000000000", text: "berita pagi", cron: "0 7 * * *", kind: "task" });
    await runScheduledTask(task, outbox);
    assert.equal(claude.requests.length, 0);
    assert.equal(listReminders(["chat-a"], "x").length, 0);
  });

  it("sends no progress note for a task, so what it said is all recorded and a quiet run leaves nothing behind", async () => {
    const before = config.FRIDAY_PROGRESS_AFTER_SECONDS;
    config.FRIDAY_PROGRESS_AFTER_SECONDS = 0.01;
    const progress: string[] = [];
    let typing = 0;
    const slow: Outbox = {
      ...outbox,
      // Every second step waits long past the progress threshold, while a tool runs.
      typing: async () => void (++typing % 2 === 0 && (await new Promise((r) => setTimeout(r, 100)))),
      sendProgress: async (_chatId, text) => {
        progress.push(text);
        return { update: async () => {}, replace: async (final) => (progress.push(`replaced: ${final}`), true) };
      },
    };
    const task = createReminder({ chatId: GROUP.id, createdBy: ADMIN.number, text: "cek pengingat grup", cron: "0 * * * *", kind: "task", chatName: GROUP.name });
    const row = () => db.prepare("SELECT * FROM reminders WHERE id = ?").get(task.id) as Reminder;
    const toolTurn = (reply: string) =>
      claude.replies.push(
        { content: [{ type: "tool_use", id: "toolu_1", name: "list_reminders", input: {} }], stop_reason: "tool_use" },
        { content: [{ type: "text", text: reply }], stop_reason: "end_turn" },
      );
    try {
      toolTurn("Ada 1 jadwal di grup ini.");
      await runScheduledTask(row(), slow);
      assert.deepEqual(sent, [{ chatId: GROUP.id, text: "Ada 1 jadwal di grup ini." }]);
      assert.equal(row().last_said, "Ada 1 jadwal di grup ini.");

      toolTurn("[skip]");
      await runScheduledTask(row(), slow);
      assert.equal(sent.length, 1, "a quiet run sends nothing");
      assert.equal(row().last_said, "");
      assert.deepEqual(progress, [], "no ⏳ note, neither edited into the answer nor left behind");
    } finally {
      config.FRIDAY_PROGRESS_AFTER_SECONDS = before;
    }
  });
});
