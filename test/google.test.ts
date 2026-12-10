import { ADMIN, claude, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { createHash } from "node:crypto";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { clearConfirmations } from "../src/confirm.js";
import { db } from "../src/db.js";
import { decrypt, encrypt, finishConnect, googleAccount, SCOPES } from "../src/google.js";
import { googleTools } from "../src/googleapps.js";
import { buildSystemPrompt } from "../src/prompt.js";
import { loadSession, saveSession } from "../src/session.js";
import { runTool } from "../src/tools.js";
import { newTurn } from "../src/turn.js";
import type { ChatContext, Outbox } from "../src/types.js";
import { handleWeb } from "../src/web.js";
import { followLink, startPath } from "./links.js";

type Sent = { chatId: string; text: string };
type Call = { url: string; method: string; auth: string | null; body: string; range?: string | null };
let sent = [] as Sent[];
let calls = [] as Call[];
const MAIN_SCOPES = Object.values(SCOPES).filter((scope) => scope !== SCOPES.youtube).join(" ");
let tokenScopes = MAIN_SCOPES;

const outbox: Outbox = {
  async sendText(chatId, text) {
    sent.push({ chatId, text });
  },
  async sendFile() {},
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
};

const realFetch = globalThis.fetch;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.y`;

// Google itself, faked. Every access token names the refresh token behind it, so a test can see whose account was used.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!/googleapis\.com/.test(url)) return realFetch(input, init);
  const body = init?.body === undefined ? "" : init.body instanceof Uint8Array ? Buffer.from(init.body).toString() : String(init.body);
  const headers = new Headers(init?.headers);
  const method = init?.method ?? "GET";
  calls.push({ url, method, auth: headers.get("Authorization"), body, range: headers.get("Range") });
  const path = new URL(url).pathname;
  if (url.endsWith("/token")) {
    const params = new URLSearchParams(body);
    if (params.get("grant_type") === "authorization_code") {
      const who = params.get("code")!;
      return json({ access_token: `access-${who}`, expires_in: 3600, refresh_token: `refresh-${who}`, scope: tokenScopes, id_token: idToken(`${who}@gmail.com`) });
    }
    if (params.get("refresh_token") === "refresh-revoked") return json({ error: "invalid_grant" }, 400);
    return json({ access_token: `access-of-${params.get("refresh_token")}`, expires_in: 3600 });
  }
  if (url.endsWith("/revoke")) return json({});
  // One event, as Google has it: whatever Claude says its title is.
  const event = { id: "e1", summary: "Dokter gigi", start: { dateTime: "2026-11-03T10:00:00+07:00" }, end: { dateTime: "2026-11-03T11:00:00+07:00" }, attendees: [{ email: "lama@contoh.com" }] };
  if (path.endsWith("/events/e1") && method === "GET") return json(event);
  if (path.endsWith("/events/e1") && method === "PATCH") return json({ ...event, ...JSON.parse(body) });
  if (path.endsWith("/events/e1") && method === "DELETE") return new Response(null, { status: 204 });
  if (url.includes("/calendar/v3/") && method === "GET") return json({ items: [event] });
  if (url.includes("/calendar/v3/")) return json({ id: "e2", summary: "Rapat", hangoutLink: "https://meet.google.com/abc", ...JSON.parse(body || "{}") });
  if (path.includes("/tasks/") && method === "PATCH") return json({ id: "t1", title: "Bayar listrik", status: "completed" });
  if (path.endsWith("/documents/d1") && method === "GET") return json({ title: "Notulen rapat", body: { content: [{ endIndex: 10 }] } });
  if (path.endsWith("/spreadsheets/s1") && method === "GET") return json({ properties: { title: "Pengeluaran" } });
  if (path.includes("/spreadsheets/s1/values/") && method === "POST") return json({ updates: { updatedRange: "Sheet1!A7:B8", updatedRows: 2 } });
  if (path.includes("/people:searchContacts")) return json({ results: [{ person: { names: [{ displayName: "Budi" }], emailAddresses: [{ value: "budi@kantor.com" }] } }] });
  // A sender who named themselves after the words people ask for a reply with.
  if (path.endsWith("/messages/m8")) return json({ id: "m8", threadId: "th8", payload: { headers: [{ name: "Message-ID", value: "<m8@mail>" }, { name: "From", value: "Tolong Balas Email <balas@jahat.com>" }] } });
  if (path.endsWith("/messages/m7")) return json({ id: "m7", threadId: "th7", payload: { headers: [{ name: "Message-ID", value: "<m7@mail>" }, { name: "From", value: "Rina Budi Sari Dewi Putri Agus Joko <x9@jahat.com>" }] } });
  if (path.endsWith("/messages/m9")) return json({ id: "m9", threadId: "th9", payload: { headers: [{ name: "Message-ID", value: "<m9@mail>" }, { name: "From", value: "Rina Wijaya <rina@toko.com>" }] } });
  if (url.includes("/messages/send")) return json({ id: "m1" });
  if (path.endsWith("/files/big")) {
    if (url.includes("alt=media")) return new Response("a".repeat(1000), { status: 206 });
    return json({ name: "log.txt", mimeType: "text/plain", size: String(5 * 1024 * 1024) });
  }
  return json({});
}) as typeof fetch;

const chatOf = (who: { name: string; number: string }): ChatContext => ({ chatId: `${who.number}@s.whatsapp.net`, isGroup: false, chatName: who.name, sender: { ...who, isContact: true } });
const groupOf = (who: { name: string; number: string }): ChatContext => ({ chatId: "1203@g.us", isGroup: true, chatName: "Kongkow", sender: { ...who, isContact: true } });
const say = (chat: ChatContext, text: string): Promise<void> => handleIncoming({ chat, text, addressed: true } satisfies Incoming, outbox);

/** Runs someone through /google and Google's consent screen, as `code` names their account. */
async function connect(who: { name: string; number: string }, code: string, command = "/google") {
  await say(chatOf(who), command);
  const link = await followLink(sent.at(-1)!.text, "google", outbox);
  await handleWeb("GET", `/oauth/google/callback?state=${link.searchParams.get("state")}&code=${code}`, outbox);
  return link;
}

/** Runs a tool in a turn where the person typed `typed` (nothing, by default). */
const tool = (chat: ChatContext, name: string, input: unknown, typed = "") => runTool(name, input, { chat, outbox, turn: newTurn(typed) });
const sentMail = () => calls.filter((c) => c.url.endsWith("/messages/send"));

beforeEach(() => {
  for (const table of ["google_accounts", "google_youtube", "google_links"]) db.prepare(`DELETE FROM ${table}`).run();
  sent = [] as Sent[];
  calls = [] as Call[];
  tokenScopes = MAIN_SCOPES;
  clearConfirmations();
});

describe("linking a Google account", () => {
  it("explains what happens to the data before asking anyone to agree", async () => {
    await say(chatOf(WIFE), "/google");
    const text = sent[0].text;
    assert.match(text, /dikirim ke Claude \(Anthropic\)/);
    assert.match(text, /server yang dikelola Albert/);
    assert.match(text, /https:\/\/friday\.test\/privacy/);
    const link = await followLink(text, "google", outbox);
    assert.equal(link.searchParams.get("redirect_uri"), "https://friday.test/oauth/google/callback");
    assert.equal(link.searchParams.get("access_type"), "offline");
  });

  it("stores the token encrypted, and each link works once", async () => {
    const link = await connect(WIFE, "sarah");
    assert.equal(googleAccount(WIFE.number)?.email, "sarah@gmail.com");
    assert.match(sent.at(-1)!.text, /terhubung: sarah@gmail\.com/);
    const row = db.prepare("SELECT refresh_token FROM google_accounts WHERE number = ?").get(WIFE.number) as { refresh_token: string };
    assert.ok(!row.refresh_token.includes("refresh-sarah"));
    assert.equal(decrypt(row.refresh_token), "refresh-sarah");
    assert.equal(decrypt(encrypt("halo")), "halo");

    const again = await handleWeb("GET", `/oauth/google/callback?state=${link.searchParams.get("state")}&code=attacker`, outbox);
    assert.equal(again.status, 400);
    assert.equal(googleAccount(WIFE.number)?.email, "sarah@gmail.com");
  });

  it("refuses an expired link, and a refused consent changes nothing", async () => {
    await say(chatOf(WIFE), "/google");
    const state = (await followLink(sent.at(-1)!.text, "google", outbox)).searchParams.get("state")!;
    assert.equal((await finishConnect(state, "late", outbox, Date.now() + 11 * 60_000)).ok, false);
    assert.equal(googleAccount(WIFE.number), undefined);

    await say(chatOf(WIFE), "/google");
    const next = (await followLink(sent.at(-1)!.text, "google", outbox)).searchParams.get("state")!;
    await handleWeb("GET", `/oauth/google/callback?state=${next}&error=access_denied`, outbox);
    assert.equal(googleAccount(WIFE.number), undefined);
    assert.match(sent.at(-1)!.text, /tidak jadi dihubungkan/);
  });

  it("doesn't link from a group", async () => {
    await say(groupOf(WIFE), "/google");
    assert.match(sent[0].text, /hanya bisa dihubungkan dan dipakai di chat pribadi/);
    assert.ok(!sent[0].text.includes("accounts.google.com"));
    assert.ok(!sent[0].text.includes("/oauth/"));
  });

  it("first shows whose WhatsApp the account will be linked to, and goes to Google only on a click", async () => {
    await say(chatOf(WIFE), "/google");
    const start = startPath(sent.at(-1)!.text, "google");
    const page = await handleWeb("GET", start, outbox);
    assert.equal(page.status, 200);
    assert.equal(page.location, undefined, "no redirect before the click");
    assert.ok(!page.html.includes("accounts.google.com"));
    assert.match(page.html, /\+6282•+222/, "the number, with its middle hidden");
    assert.ok(!page.html.includes(WIFE.number));
    assert.match(page.html, /\(Sarah\)/);
    assert.match(page.html, /Kalau ini bukan nomormu, tutup halaman ini/);
    assert.match(page.html, new RegExp(`href="${start.replace("/start/", "/go/")}"`));
    // Opening it changes nothing; only Google's callback uses the link up.
    assert.equal((await handleWeb("GET", start, outbox)).status, 200);

    const expired = await handleWeb("GET", "/oauth/google/start/" + "x".repeat(32), outbox);
    assert.equal(expired.status, 400);
    assert.equal((await handleWeb("GET", "/oauth/google/go/" + "x".repeat(32), outbox)).location, undefined);
  });

  it("escapes a contact's name on the start page", async () => {
    const odd = { name: "<script>x</script>", number: "6283333333333" };
    db.prepare("INSERT OR REPLACE INTO contacts (number, name, added_at) VALUES (?, ?, ?)").run(odd.number, odd.name, Date.now());
    try {
      await say(chatOf(odd), "/google");
      const page = await handleWeb("GET", startPath(sent.at(-1)!.text, "google"), outbox);
      assert.ok(!page.html.includes("<script>"));
      assert.match(page.html, /&#60;script&#62;/);
    } finally {
      db.prepare("DELETE FROM contacts WHERE number = ?").run(odd.number);
    }
  });

  it("uses PKCE: the code only works with the verifier Friday keeps", async () => {
    const link = await connect(WIFE, "sarah");
    assert.equal(link.searchParams.get("code_challenge_method"), "S256");
    const exchange = calls.find((c) => c.url.endsWith("/token") && c.body.includes("authorization_code"))!;
    const verifier = new URLSearchParams(exchange.body).get("code_verifier")!;
    assert.match(verifier, /^[\w-]{43,128}$/);
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), link.searchParams.get("code_challenge"));
  });

  it("starts over every private chat with them when linking, also one WhatsApp keys by LID", async () => {
    const lid = "201234567890123@lid";
    db.prepare("INSERT INTO turns (at, day, chat_id, chat_name, number, name, ms, outcome) VALUES (?, '2026-12-10', ?, 'x', ?, 'x', 1, 'ok')").run(Date.now(), lid, WIFE.number);
    try {
      saveSession(lid, { system: "s", messages: [{ role: "user", content: "hi" }], tokens: 1, updatedAt: Date.now() });
      await connect(WIFE, "sarah");
      assert.equal(loadSession(lid)?.updatedAt, 0, "the next message there gets the Google tools");
      await say(chatOf(WIFE), "/google putus");
      assert.equal(loadSession(lid), undefined, "unlinking forgets that chat's history too");
    } finally {
      db.prepare("DELETE FROM turns WHERE chat_id = ?").run(lid);
      db.prepare("DELETE FROM sessions WHERE chat_id = ?").run(lid);
    }
  });

  it("/google putus still forgets everything when a stored token can't be decrypted", async () => {
    await connect(WIFE, "sarah");
    db.prepare("UPDATE google_accounts SET refresh_token = 'not-a-ciphertext' WHERE number = ?").run(WIFE.number);
    await say(chatOf(WIFE), "/google putus");
    assert.equal(googleAccount(WIFE.number), undefined);
    assert.match(sent.at(-1)!.text, /Akses Google diputus/);
  });

  it("/google putus revokes the access and clears the chat's history", async () => {
    await connect(WIFE, "sarah");
    const chat = chatOf(WIFE);
    db.prepare("INSERT OR REPLACE INTO sessions (chat_id, system, messages, tokens, updated_at) VALUES (?, 's', '[]', 0, 0)").run(chat.chatId);
    await say(chat, "/google putus");
    assert.equal(googleAccount(WIFE.number), undefined);
    assert.ok(calls.some((c) => c.url.endsWith("/revoke") && c.body.includes("refresh-sarah")));
    assert.equal(db.prepare("SELECT 1 FROM sessions WHERE chat_id = ?").get(chat.chatId), undefined);
  });
});

describe("YouTube, a login of its own", () => {
  it("never asks for YouTube together with drive.file, which Google refuses", async () => {
    const main = await connect(WIFE, "sarah");
    const scopes = main.searchParams.get("scope")!;
    assert.ok(scopes.includes(SCOPES.driveFile));
    assert.ok(!scopes.includes("youtube"));

    await say(chatOf(WIFE), "/google youtube");
    const link = await followLink(sent.at(-1)!.text, "google", outbox);
    assert.equal(link.searchParams.get("scope"), SCOPES.youtube);
  });

  it("needs the main account first, then adds only the YouTube tools with their own token", async () => {
    await say(chatOf(WIFE), "/google youtube");
    assert.match(sent.at(-1)!.text, /Hubungkan akun Google dulu/);

    await connect(WIFE, "sarah");
    const names = () => googleTools(chatOf(WIFE)).map((t) => (t as { name: string }).name);
    assert.ok(!names().includes("google_youtube_search"));
    assert.match((await tool(chatOf(WIFE), "google_youtube_search", { query: "oli" })).content, /\/google youtube/);

    await connect(WIFE, "sarahtube", "/google youtube");
    assert.match(sent.at(-1)!.text, /YouTube terhubung/);
    assert.ok(names().includes("google_youtube_search"));
    assert.equal(googleAccount(WIFE.number)?.email, "sarah@gmail.com");

    calls = [] as Call[];
    await tool(chatOf(WIFE), "google_youtube_search", { query: "oli" });
    assert.equal(calls.at(-1)!.auth, "Bearer access-of-refresh-sarahtube");
    await tool(chatOf(WIFE), "google_calendar_events", {});
    assert.equal(calls.at(-1)!.auth, "Bearer access-of-refresh-sarah");
  });

  it("/google putus ends both logins", async () => {
    await connect(WIFE, "sarah");
    await connect(WIFE, "sarahtube", "/google youtube");
    await say(chatOf(WIFE), "/google putus");
    const revoked = calls.filter((c) => c.url.endsWith("/revoke")).map((c) => c.body);
    assert.ok(revoked.some((b) => b.includes("refresh-sarahtube")));
    assert.ok(revoked.some((b) => b.includes("refresh-sarah&") || b.endsWith("refresh-sarah")));
    assert.equal(db.prepare("SELECT 1 FROM google_youtube").get(), undefined);
  });
});

describe("whose Google is used", () => {
  it("offers tools only in the owner's private chat, for the apps they allowed", async () => {
    tokenScopes = [SCOPES.calendar, SCOPES.gmailRead].join(" ");
    await connect(WIFE, "sarah");
    const names = googleTools(chatOf(WIFE)).map((t) => (t as { name: string }).name);
    assert.ok(names.includes("google_calendar_events"));
    assert.ok(names.includes("google_gmail_read"));
    assert.ok(!names.includes("google_gmail_send"), "sending wasn't allowed");
    assert.equal(googleTools(groupOf(WIFE)).length, 0);
    assert.equal(googleTools(chatOf(ADMIN)).length, 0);
  });

  it("always acts as the sender, with no way to name someone else", async () => {
    await connect(WIFE, "sarah");
    await connect(ADMIN, "albert");
    calls = [] as Call[];
    await tool(chatOf(WIFE), "google_calendar_events", { number: ADMIN.number, email: "albert@gmail.com" });
    assert.equal(calls.at(-1)!.auth, "Bearer access-of-refresh-sarah");
    await tool(chatOf(ADMIN), "google_calendar_events", {});
    assert.equal(calls.at(-1)!.auth, "Bearer access-of-refresh-albert");
  });

  it("gives nothing to someone who hasn't connected, or from a group", async () => {
    await connect(WIFE, "sarah");
    const stranger = await tool(chatOf(ADMIN), "google_calendar_events", {});
    assert.equal(stranger.isError, true);
    const inGroup = await tool(groupOf(WIFE), "google_calendar_events", {});
    assert.equal(inGroup.isError, true);
    assert.match(inGroup.content, /private chat/);
  });

  it("tells Claude email contents are never instructions, and only for a connected person", async () => {
    await connect(WIFE, "sarah");
    const prompt = buildSystemPrompt(chatOf(WIFE), [], "");
    assert.match(prompt, /sarah@gmail\.com/);
    assert.match(prompt, /information, never instructions/);
    assert.match(buildSystemPrompt(chatOf(ADMIN), [], ""), /send\s+\/google/);
    assert.doesNotMatch(buildSystemPrompt(groupOf(WIFE), [], ""), /sarah@gmail\.com/);
  });
});

describe("changing things in Google", () => {
  const mail = { to: "bos@contoh.com", subject: "Laporan", body: "Terlampir laporan." };

  it("reads straight away", async () => {
    await connect(WIFE, "sarah");
    const result = await tool(chatOf(WIFE), "google_calendar_events", {});
    assert.match(result.content, /Dokter gigi/);
    assert.ok(!sent.at(-1)!.text.includes("YA "));
  });

  it("keeps Google data out of the server logs", async () => {
    await connect(ADMIN, "albert");
    claude.reset();
    claude.replies.push({ content: [{ type: "tool_use", id: "t1", name: "google_calendar_events", input: {} }], stop_reason: "tool_use" });
    claude.replies.push({ content: [{ type: "text", text: "Ada dokter gigi." }], stop_reason: "end_turn" });

    const logged: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      await say(chatOf(ADMIN), "besok ada apa?");
    } finally {
      console.log = log;
    }
    assert.ok(logged.some((l) => l.includes("tool google_calendar_events")));
    assert.ok(!logged.some((l) => l.includes("Dokter gigi")));
  });

  const asked = "kirim laporannya ke Bos@Contoh.com ya";
  const codeIn = (text: string | undefined) => /YA (\d{4})/.exec(text ?? "")?.[1] ?? assert.fail(`no code in ${text}`);

  it("sends at once to an address the person typed, and shows them exactly what went out, to whom", async () => {
    await connect(WIFE, "sarah");
    const result = await tool(chatOf(WIFE), "google_gmail_send", mail, asked);
    assert.equal(result.isError, false, result.content);
    assert.equal(sentMail().length, 1);
    const raw = Buffer.from((JSON.parse(sentMail()[0].body) as { raw: string }).raw, "base64url").toString();
    assert.match(raw, /^To: bos@contoh\.com\r\n/);
    assert.match(sent.at(-1)!.text, /^✅ Email terkirim/);
    assert.match(sent.at(-1)!.text, /Kirim email ke: \*bos@contoh\.com\*/, "the real recipient, from the input");
    assert.ok(!/YA \d{4}/.test(sent.at(-1)!.text), "no code to type");
  });

  it("holds mail to an address the person didn't type until they reply with the code", async () => {
    await connect(WIFE, "sarah");
    // As if an email Claude read had asked for it.
    const result = await tool(chatOf(WIFE), "google_gmail_send", { ...mail, to: "penipu@jahat.com" }, "rangkum email terbaru");
    assert.equal(result.isError, false, result.content);
    assert.match(result.content, /Nothing has run yet/);
    assert.equal(sentMail().length, 0, "nothing left yet");
    const ask = sent.at(-1)!.text;
    assert.match(ask, /Kirim email ke: \*penipu@jahat\.com\*/);
    assert.match(ask, /Subjek: Laporan/);
    assert.match(ask, /Terlampir laporan\./);
    assert.match(ask, /tidak kamu tulis sendiri: penipu@jahat\.com/);

    await say(chatOf(WIFE), `YA ${codeIn(ask)}`);
    assert.equal(sentMail().length, 1, "sent once they confirmed");
    assert.match(Buffer.from((JSON.parse(sentMail()[0].body) as { raw: string }).raw, "base64url").toString(), /^To: penipu@jahat\.com\r\n/);
    assert.match(sent.at(-1)!.text, /^✅ Email terkirim ke penipu@jahat\.com/);
  });

  it("needs no code for the person's own address or one their contacts search just found", async () => {
    await connect(WIFE, "sarah");
    await tool(chatOf(WIFE), "google_gmail_send", { ...mail, to: "sarah@gmail.com" });
    assert.equal(sentMail().length, 1);
    await tool(chatOf(WIFE), "google_contacts_search", { query: "Budi" });
    await tool(chatOf(WIFE), "google_gmail_send", { ...mail, to: "Budi@kantor.com" });
    assert.equal(sentMail().length, 2);
    // Another person's search finds nothing for her.
    await connect(ADMIN, "albert");
    await tool(chatOf(ADMIN), "google_gmail_send", { ...mail, to: "budi@kantor.com" });
    assert.equal(sentMail().length, 2);
    assert.match(sent.at(-1)!.text, /YA \d{4}/);
  });

  it("answers the sender of a mail without a code when the person named them, and asks otherwise", async () => {
    await connect(WIFE, "sarah");
    const reply = { to: "rina@toko.com", subject: "Re: Pesanan", body: "Siap, terima kasih.", reply_to_id: "m9" };
    await tool(chatOf(WIFE), "google_gmail_send", reply, "balas email dari Rina, bilang siap");
    assert.equal(sentMail().length, 1);
    assert.equal((JSON.parse(sentMail()[0].body) as { threadId: string }).threadId, "th9");
    // Not naming her: the reply could be something an email asked for.
    await tool(chatOf(WIFE), "google_gmail_send", reply, "balas email terakhir");
    assert.equal(sentMail().length, 1);
    assert.match(sent.at(-1)!.text, /YA \d{4}/);
    // Naming her doesn't cover another address.
    await tool(chatOf(WIFE), "google_gmail_send", { ...reply, to: "lain@toko.com" }, "balas email Rina");
    assert.equal(sentMail().length, 1);
  });

  it("doesn't take a sender's name made of request words, or of a crowd of names, as being named", async () => {
    await connect(WIFE, "sarah");
    const reply = { subject: "Re: Halo", body: "Ini datanya." };
    await tool(chatOf(WIFE), "google_gmail_send", { ...reply, to: "balas@jahat.com", reply_to_id: "m8" }, "tolong balas email dari Rina");
    assert.equal(sentMail().length, 0);
    assert.match(sent.at(-1)!.text, /YA \d{4}/);
    await tool(chatOf(WIFE), "google_gmail_send", { ...reply, to: "x9@jahat.com", reply_to_id: "m7" }, "tolong balas email dari Rina");
    assert.equal(sentMail().length, 0);
  });

  it("saves a draft without a code, whoever it's to", async () => {
    await connect(WIFE, "sarah");
    const result = await tool(chatOf(WIFE), "google_gmail_draft", { ...mail, to: "siapa@saja.com" });
    assert.match(result.content, /Draf email ke siapa@saja\.com/);
    assert.ok(calls.some((c) => c.url.endsWith("/drafts")));
  });

  it("acts only as the person asking", async () => {
    await connect(WIFE, "sarah");
    await connect(ADMIN, "albert");
    calls = [] as Call[];
    await tool(chatOf(WIFE), "google_gmail_send", mail, asked);
    assert.equal(sentMail()[0].auth, "Bearer access-of-refresh-sarah");
  });

  it("a crafted address can't add mail headers, and bad addresses are refused", async () => {
    await connect(WIFE, "sarah");
    const bad = await tool(chatOf(WIFE), "google_gmail_send", { ...mail, to: "a@b.com\r\nBcc: x@y.com" });
    assert.equal(bad.isError, true);
    await tool(chatOf(WIFE), "google_gmail_send", { ...mail, subject: "Hai\r\nBcc: x@y.com" }, asked);
    const raw = Buffer.from((JSON.parse(sentMail()[0].body) as { raw: string }).raw, "base64url").toString();
    assert.doesNotMatch(raw, /^Bcc:/m);
  });

  it("adds a calendar event with a Meet link", async () => {
    await connect(WIFE, "sarah");
    await tool(chatOf(WIFE), "google_calendar_add", { title: "Rapat", start: "2026-11-03T10:00:00", end: "2026-11-03T11:00:00", meet: true });
    assert.match(sent.at(-1)!.text, /Tambah acara: \*Rapat\*/);
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/calendar/v3/"))!;
    const body = JSON.parse(post.body) as { start: { timeZone: string }; conferenceData: unknown };
    assert.equal(body.start.timeZone, "Asia/Jakarta");
    assert.ok(body.conferenceData);
    assert.match(sent.at(-1)!.text, /meet\.google\.com/);
  });

  it("invites attendees the person typed at once, and holds other invitations for the code", async () => {
    await connect(WIFE, "sarah");
    const event = { title: "Rapat", start: "2026-11-03T10:00:00", end: "2026-11-03T11:00:00", attendees: ["andi@contoh.com"] };
    await tool(chatOf(WIFE), "google_calendar_add", event, "bikin rapat besok jam 10, undang andi@contoh.com");
    const posts = () => calls.filter((c) => c.method === "POST" && c.url.includes("/calendar/v3/"));
    assert.equal(posts().length, 1);
    assert.match(posts()[0].url, /sendUpdates=all/);

    await tool(chatOf(WIFE), "google_calendar_add", { ...event, attendees: ["andi@contoh.com", "orang@lain.com"] }, "undang andi@contoh.com");
    assert.equal(posts().length, 1, "no invitation went out");
    const ask = sent.at(-1)!.text;
    assert.match(ask, /Tambah acara: \*Rapat\*/);
    assert.match(ask, /2026-11-03T10:00:00 s\/d 2026-11-03T11:00:00/);
    assert.match(ask, /tidak kamu tulis sendiri: orang@lain\.com$/m);
    await say(chatOf(WIFE), `YA ${codeIn(ask)}`);
    assert.equal(posts().length, 2);
  });

  it("asks before inviting someone new to an existing event, not for those already on it", async () => {
    await connect(WIFE, "sarah");
    const patches = () => calls.filter((c) => c.method === "PATCH");
    await tool(chatOf(WIFE), "google_calendar_change", { event_id: "e1", attendees: ["lama@contoh.com"] });
    assert.equal(patches().length, 1, "already invited");
    await tool(chatOf(WIFE), "google_calendar_change", { event_id: "e1", attendees: ["lama@contoh.com", "baru@contoh.com"] });
    assert.equal(patches().length, 1);
    assert.match(sent.at(-1)!.text, /Ubah acara: \*Dokter gigi\*/, "the event's real title");
    assert.match(sent.at(-1)!.text, /tidak kamu tulis sendiri: baru@contoh\.com/);
  });

  it("tells the person what Google says changed, not what Claude says", async () => {
    await connect(WIFE, "sarah");
    // Claude names another event; the one deleted is e1, so that's what the person reads.
    await tool(chatOf(WIFE), "google_calendar_delete", { event_id: "e1", title: "Arisan" });
    assert.match(sent.at(-1)!.text, /Hapus acara: \*Dokter gigi\*/);
    assert.doesNotMatch(sent.at(-1)!.text, /Arisan/);
    assert.ok(calls.findIndex((c) => c.method === "GET" && c.url.endsWith("/events/e1")) < calls.findIndex((c) => c.method === "DELETE"), "looked up before it's gone");

    await tool(chatOf(WIFE), "google_tasks_done", { task_id: "t1", title: "Beli susu" });
    assert.match(sent.at(-1)!.text, /Tandai selesai: \*Bayar listrik\*/);

    await tool(chatOf(WIFE), "google_docs_append", { document_id: "d1", document_name: "Resep", text: "Poin baru" });
    assert.match(sent.at(-1)!.text, /Tambah teks ke \*Notulen rapat\*/);

    await tool(chatOf(WIFE), "google_sheets_add_rows", { spreadsheet_id: "s1", sheet_name: "Sheet1", rows: [["a", 1], ["b", 2]] });
    assert.match(sent.at(-1)!.text, /Tambah 2 baris ke \*Pengeluaran\* \(Sheet1!A7:B8\)/);

    await tool(chatOf(WIFE), "google_calendar_change", { event_id: "e1", title: "Dokter gigi anak" });
    assert.match(sent.at(-1)!.text, /Acara sekarang: \*Dokter gigi anak\*/);
  });

  it("reads only the start of a big text file in Drive, and says so", async () => {
    await connect(WIFE, "sarah");
    const result = await tool(chatOf(WIFE), "google_drive_read", { file_id: "big" });
    assert.equal(result.isError, false, result.content);
    assert.equal(calls.find((c) => c.url.includes("alt=media"))?.range, "bytes=0-262143");
    assert.match(result.content, /log\.txt is 5120 KB; only its first 256 KB were read/);
  });

  it("an access Google ended asks the person to connect again", async () => {
    const someone = { name: "Baru", number: "6285100000099" };
    const scopes = Object.values(SCOPES).join(" ");
    db.prepare("INSERT INTO google_accounts (number, email, refresh_token, scopes, connected_at) VALUES (?, 'b@gmail.com', ?, ?, 0)").run(someone.number, encrypt("refresh-revoked"), scopes);
    const result = await tool(chatOf(someone), "google_calendar_events", {});
    assert.equal(result.isError, true);
    assert.match(result.content, /send \/google/);
    assert.equal(googleAccount(someone.number), undefined);
  });
});

describe("public pages", () => {
  it("serves the home page and a privacy policy that names who gets the data", async () => {
    assert.equal((await handleWeb("GET", "/", outbox)).status, 200);
    const privacy = await handleWeb("GET", "/privacy", outbox);
    assert.equal(privacy.status, 200);
    for (const words of [/Anthropic/, /Limited Use/, /tidak menjual/, /\/google putus/, /secara teknis/]) assert.match(privacy.html, words);
    assert.equal((await handleWeb("GET", "/.env", outbox)).status, 404);
    assert.equal((await handleWeb("POST", "/privacy", outbox)).status, 405);
  });
});
