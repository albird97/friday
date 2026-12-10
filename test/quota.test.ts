import { claude, WIFE } from "./setup.js";
import { dm, outbox, reply, sent } from "./attachments-env.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleIncoming, runScheduledTask } from "../src/bot.js";
import { takeDailyQuota } from "../src/contacts.js";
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

    await handleIncoming(dm(WIFE, "halo"), outbox);
    assert.match(sent[0].text, /You've reached today's limit/, "a message she types is still told");
  });
});
