import { claude, WIFE } from "./setup.js";
import { dm, outbox, reply, sent } from "./attachments-env.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleIncoming, runScheduledTask } from "../src/bot.js";
import { takeDailyQuota } from "../src/contacts.js";
import { db } from "../src/db.js";
import sharp from "sharp";
import { createReminder } from "../src/reminders.js";

describe("the daily message quota", () => {
  it("isn't taken by a message with nothing to answer", async () => {
    for (let i = 0; i < 5; i++) await handleIncoming(dm(WIFE, ""), outbox); // a location, a pin
    claude.replies.push(reply("Halo!"));
    await handleIncoming(dm(WIFE, "halo"), outbox);
    assert.deepEqual(sent.map((s) => s.text), ["Halo!"]);
  });

  it("skips a scheduled task over its owner's limit without a word in the task's chat", async () => {
    while (takeDailyQuota(WIFE.number)); // used up for today
    const task = createReminder({ chatId: "120363000000000077@g.us", createdBy: WIFE.number, text: "ringkas berita", cron: "0 7 * * *", kind: "task" });
    await runScheduledTask(task, outbox);
    assert.equal(sent.length, 0);
    assert.equal(claude.requests.length, 0);
    const lastSaid = () => (db.prepare("SELECT last_said FROM reminders WHERE id = ?").get(task.id) as { last_said: string | null }).last_said;
    assert.equal(lastSaid(), null, "a run that never happened isn't recorded as one with nothing to say");

    await handleIncoming(dm(WIFE, "halo"), outbox);
    assert.match(sent[0].text, /You've reached today's limit/, "a message she types is still told");
  });
});

describe("a picture that claims a huge canvas", () => {
  it("isn't decoded, so it can't use up Friday's memory", async () => {
    // 64 megapixels of one colour is a few kilobytes as a file and hundreds of megabytes once decoded.
    const huge = await sharp({ create: { width: 8000, height: 8000, channels: 3, background: "#fff" } }).tiff({ compression: "deflate" }).toBuffer();
    const fine = await sharp({ create: { width: 800, height: 800, channels: 3, background: "#fff" } }).tiff({ compression: "deflate" }).toBuffer();
    const said = () => JSON.stringify(claude.requests.at(-1)!.body.messages.at(-1).content);
    db.prepare("DELETE FROM usage").run();

    claude.replies.push(reply("Tidak bisa dibuka."));
    await handleIncoming(dm(WIFE, "ini apa", { kind: "image", mimetype: "image/tiff", size: huge.length, download: async () => huge }), outbox);
    assert.match(said(), /an image you can't open/);

    claude.replies.push(reply("Kotak putih."));
    await handleIncoming(dm(WIFE, "ini apa", { kind: "image", mimetype: "image/tiff", size: fine.length, download: async () => fine }), outbox);
    assert.match(said(), /"media_type":"image\/jpeg"/, "an ordinary one is still converted");
  });
});
