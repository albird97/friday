import { ADMIN, claude } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleIncoming, idle, type Incoming, type Media } from "../src/bot.js";
import { keepRunningOnErrors, logUncaughtException, logUnhandledRejection } from "../src/logging.js";
import { noteWhatsApp, whatsappStatus } from "../src/monitor.js";
import type { Outbox } from "../src/types.js";
import { closedState, reconnectDelay } from "../src/whatsapp.js";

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

const PRIVATE = `${ADMIN.number}@s.whatsapp.net`;
const dm = (text: string, media?: Media): Incoming => ({
  chat: { chatId: PRIVATE, isGroup: false, chatName: ADMIN.name, sender: { ...ADMIN, isContact: true } },
  text,
  media,
  addressed: true,
});

beforeEach(() => {
  claude.reset();
  sent = [];
});

describe("a message whose handling gets stuck", () => {
  it("frees its chat after the time limit, is logged, and the person is told", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const never: Media = { kind: "image", mimetype: "image/jpeg", size: 10, download: () => new Promise<Buffer>(() => {}) };
    await handleIncoming(dm("lihat ini", never), outbox, 50);
    assert.equal(sent.at(-1)!.chatId, PRIVATE);
    assert.match(sent.at(-1)!.text, /macet/);
    assert.ok(errors.mock.calls.some((c) => /took over/.test(String(c.arguments[0]))));

    // The chat answers again, and a shutdown no longer waits on the stuck one.
    claude.replies.push({ content: [{ type: "text", text: "Halo lagi" }], stop_reason: "end_turn" });
    await handleIncoming(dm("halo"), outbox);
    assert.equal(sent.at(-1)!.text, "Halo lagi");
    await idle();
  });
});

describe("reconnecting to WhatsApp", () => {
  const middle = () => 0.5;

  it("backs off from 3 s up to 5 minutes, with jitter", () => {
    assert.deepEqual([0, 1, 2, 3].map((n) => reconnectDelay(n, 428, middle)), [3000, 6000, 12_000, 24_000]);
    assert.equal(reconnectDelay(30, 428, middle), 300_000);
    assert.equal(reconnectDelay(0, undefined, () => 0), 2400);
    assert.equal(reconnectDelay(0, 500, () => 0.999999), 3600);
  });

  it("starts slow when the login is used elsewhere (440) or refused (403)", () => {
    for (const status of [440, 403]) {
      assert.equal(reconnectDelay(0, status, middle), 300_000);
      assert.equal(reconnectDelay(10, status, middle), 1_800_000);
    }
  });

  it("keeps restarting at once when WhatsApp asks, and waiting 3 s after a log-out", () => {
    assert.equal(reconnectDelay(5, 515, middle), 0);
    assert.equal(reconnectDelay(5, 401, middle), 3000);
  });

  it("tells the dashboard which kind of close it was", () => {
    assert.deepEqual([440, 403, 401, 428, undefined].map(closedState), ["replaced", "forbidden", "loggedOut", "closed", "closed"]);
    noteWhatsApp("replaced", "440");
    assert.equal(whatsappStatus().state, "replaced");
    noteWhatsApp("forbidden", "403");
    assert.equal(whatsappStatus().state, "forbidden");
  });
});

describe("an error nobody caught", () => {
  it("is logged for the dashboard and Friday keeps running", (t) => {
    const errors = t.mock.method(console, "error", () => {});
    keepRunningOnErrors();
    try {
      assert.ok(process.listeners("unhandledRejection").includes(logUnhandledRejection));
      assert.ok(process.listeners("uncaughtException").includes(logUncaughtException));
      logUnhandledRejection(new Error("pool lost its connection"));
      logUncaughtException(new Error("request aborted"));
      assert.equal(errors.mock.callCount(), 2);
      assert.match(String(errors.mock.calls[0].arguments[0]), /keeps running/);
    } finally {
      process.off("unhandledRejection", logUnhandledRejection);
      process.off("uncaughtException", logUncaughtException);
    }
  });
});
