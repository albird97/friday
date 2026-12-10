import { ADMIN, claude, DASHBOARD, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { clearSignInBlocks, loginAllowed, noteFailure, signIn, startSession } from "../src/admin/auth.js";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { db } from "../src/db.js";
import type { Outbox } from "../src/types.js";

// Someone guessing dashboard passwords from many addresses must not be able to lock the admin out, and if the admin is
// locked out anyway, WhatsApp is the way back in.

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
const toAdmin = () => sent.filter((s) => s.chatId === `${ADMIN.number}@s.whatsapp.net`).map((s) => s.text);

beforeEach(() => {
  clearSignInBlocks();
  claude.reset();
  sent = [];
});

const admin = (ip: string) => signIn({ username: DASHBOARD.username, password: DASHBOARD.password, ip, agent: "admin's phone" });
const stranger = (ip: string) => signIn({ username: "admin", password: "tebakan", ip, agent: "evil" });
/** The admin's earlier sessions ended (signed out, or another browser): only the record of a sign-in remains. */
const endSessions = () => db.prepare("DELETE FROM admin_sessions").run();
const okRows = () => (db.prepare("SELECT COUNT(*) AS n FROM admin_logins WHERE result = 'ok'").get() as { n: number }).n;

/** 30 wrong passwords from 30 different addresses: sign-ins from new addresses pause for 15 minutes. */
async function blockEveryone(prefix: string): Promise<void> {
  for (let i = 0; i < 30; i++) assert.equal((await stranger(`${prefix}${i.toString(16)}::1`)).result, "wrong");
  assert.equal((await stranger(`${prefix}ff::1`)).result, "blocked");
}

describe("the everyone-block spares the admin", () => {
  it("even after a flood of refused tries pushed every sign-in out of the login history", async () => {
    assert.equal((await admin("198.51.100.7")).result, "ok");
    endSessions();
    await blockEveryone("2001:db8:1:");
    // One "blocked" row per new address per minute: 520 of them leave none of the 500 rows kept to the admin.
    for (let i = 0x100; i < 0x100 + 520; i++) assert.equal((await stranger(`2001:db8:${i.toString(16)}::1`)).result, "blocked");
    assert.equal(okRows(), 0, "the admin's sign-in is gone from admin_logins");

    assert.equal((await admin("198.51.100.7")).result, "ok");
  });

  it("when their phone's IPv6 address rotates within its /64", async () => {
    assert.equal((await admin("2001:db8:aa:1::1111")).result, "ok");
    endSessions();
    await blockEveryone("2001:db8:2:");
    assert.equal((await admin("2001:db8:aa:1::2222")).result, "ok", "same /64, new address");
    endSessions();
    assert.equal((await admin("2001:db8:aa:2::1111")).result, "blocked", "another /64 is someone else");
  });

  it("while a session from that /64 is still open", async () => {
    startSession("2001:db8:bb:1::1", "laptop");
    await blockEveryone("2001:db8:3:");
    assert.equal((await admin("2001:db8:bb:1::99")).result, "ok");
  });

  it("but not for addresses whose last sign-in is more than 30 days old", async () => {
    const longAgo = Date.now() - 31 * 24 * 3600_000;
    db.prepare("INSERT INTO admin_trusted (key, last_ok) VALUES (?, ?)").run("192.0.2.77", longAgo);
    await blockEveryone("2001:db8:4:");
    assert.equal((await admin("192.0.2.77")).result, "blocked");
  });
});

describe("/dashboard buka", () => {
  const GROUP = "120363000000000001@g.us";
  const dm = (from: { name: string; number: string }, text: string): Incoming => ({
    chat: { chatId: `${from.number}@s.whatsapp.net`, isGroup: false, chatName: from.name, sender: { ...from, isContact: true } },
    text,
    addressed: true,
  });
  const inGroup = (from: { name: string; number: string }, text: string): Incoming => ({
    chat: { chatId: GROUP, isGroup: true, chatName: "Kongkow", sender: { ...from, isContact: true } },
    text,
    addressed: true,
  });
  function lockOut(): void {
    for (let i = 0; i < 5; i++) noteFailure("198.51.100.90");
    for (let i = 0; i < 30; i++) noteFailure(`192.0.2.${i}`);
    assert.equal(loginAllowed("198.51.100.90").ok, false);
    assert.equal(loginAllowed("203.0.113.200").ok, false);
  }

  it("lifts every sign-in block for the admin in their private chat", async () => {
    lockOut();
    await handleIncoming(dm(ADMIN, "/dashboard buka"), outbox);
    assert.equal(loginAllowed("198.51.100.90").ok, true);
    assert.equal(loginAllowed("203.0.113.200").ok, true);
    assert.equal(claude.requests.length, 0);
    assert.equal(toAdmin().length, 1);
    assert.match(toAdmin()[0], /Blokir masuk dashboard dibuka \(1 IP dan jeda untuk semua IP baru\)/);

    sent = [];
    await handleIncoming(dm(ADMIN, "/dashboard buka"), outbox);
    assert.match(toAdmin()[0], /Tidak ada blokir/);
  });

  it("does nothing in a group, and only explains to the admin privately", async () => {
    lockOut();
    await handleIncoming(inGroup(ADMIN, "/dashboard buka"), outbox);
    assert.equal(loginAllowed("198.51.100.90").ok, false);
    assert.equal(loginAllowed("203.0.113.200").ok, false);
    assert.deepEqual(sent.map((s) => s.chatId), [`${ADMIN.number}@s.whatsapp.net`], "nothing in the group");
    assert.match(sent[0].text, /chat pribadi/);
  });

  it("is just text to Claude from anyone else", async () => {
    lockOut();
    claude.replies.push({ content: [{ type: "text", text: "Maksudnya dashboard apa?" }], stop_reason: "end_turn" });
    await handleIncoming(dm(WIFE, "/dashboard buka"), outbox);
    assert.equal(loginAllowed("198.51.100.90").ok, false);
    assert.equal(loginAllowed("203.0.113.200").ok, false);
    assert.equal(claude.requests.length, 1);
    assert.deepEqual(sent, [{ chatId: `${WIFE.number}@s.whatsapp.net`, text: "Maksudnya dashboard apa?" }]);
  });
});
