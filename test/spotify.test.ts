import { ADMIN, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { db } from "../src/db.js";
import { decrypt } from "../src/google.js";
import { buildSystemPrompt } from "../src/prompt.js";
import { loadSession, saveSession } from "../src/session.js";
import { spotifyAccount, spotifyTools } from "../src/spotify.js";
import { runTool } from "../src/tools.js";
import type { ChatContext, Outbox } from "../src/types.js";
import { handleWeb } from "../src/web.js";
import { followLink, startPath } from "./links.js";

type Sent = { chatId: string; text: string };
type Call = { url: string; method: string; auth: string | null; body: string };
let sent = [] as Sent[];
let calls = [] as Call[];
let registered = true;
let limits = [] as number[]; // Retry-After seconds for the next searches, then searches succeed
let inFlight = 0;
let maxInFlight = 0;
const uri = (n: number) => `spotify:track:${String(n).padStart(22, "a")}`;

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
const track = (name: string, n: number) => ({ uri: uri(n), name, artists: [{ name: "Artis" }], album: { name: "Album", release_date: "2020-01-01" } });

// Spotify itself, faked. Every access token names the refresh token behind it, so a test can see whose account was used.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!/spotify\.com/.test(url)) return realFetch(input, init);
  const body = init?.body === undefined ? "" : String(init.body);
  const auth = new Headers(init?.headers).get("Authorization");
  calls.push({ url, method: init?.method ?? "GET", auth, body });
  if (url.endsWith("/api/token")) {
    const params = new URLSearchParams(body);
    if (params.get("grant_type") === "authorization_code") return json({ access_token: `access-${params.get("code")}`, expires_in: 3600, refresh_token: `refresh-${params.get("code")}` });
    return json({ access_token: `access-of-${params.get("refresh_token")}`, expires_in: 3600 });
  }
  if (url.endsWith("/v1/me")) return registered ? json({ id: `id-${auth}`, display_name: auth?.replace("Bearer access-", "") }) : json({ error: { message: "user may not be registered" } }, 403);
  if (url.includes("/me/top/artists")) return json({ items: [{ name: `Top artist of ${auth}` }] });
  if (url.includes("/me/top/tracks")) return json({ items: [track(`Top track of ${auth}`, 1)] });
  if (url.includes("/search")) {
    const wait = limits.shift();
    if (wait !== undefined) return new Response("{}", { status: 429, headers: { "Retry-After": String(wait) } });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    return json({ tracks: { items: [track(new URL(url).searchParams.get("q")!, 2)] } });
  }
  if (url.endsWith("/me/playlists") && init?.method === "POST") return json({ id: "p".repeat(22), external_urls: { spotify: "https://open.spotify.com/playlist/xyz" } }, 201);
  if (url.includes("/items")) return json({ snapshot_id: "s" }, 201);
  return json({});
}) as typeof fetch;

const chatOf = (who: { name: string; number: string }): ChatContext => ({ chatId: `${who.number}@s.whatsapp.net`, isGroup: false, chatName: who.name, sender: { ...who, isContact: true } });
const groupOf = (who: { name: string; number: string }): ChatContext => ({ chatId: "1203@g.us", isGroup: true, chatName: "Kongkow", sender: { ...who, isContact: true } });
const say = (chat: ChatContext, text: string): Promise<void> => handleIncoming({ chat, text, addressed: true } satisfies Incoming, outbox);
const tool = (chat: ChatContext, name: string, input: unknown) => runTool(name, input, { chat, outbox });

async function connect(who: { name: string; number: string }, code: string) {
  await say(chatOf(who), "/spotify");
  const link = await followLink(sent.at(-1)!.text, "spotify", outbox);
  return { link, page: await handleWeb("GET", `/oauth/spotify/callback?state=${link.searchParams.get("state")}&code=${code}`, outbox) };
}

beforeEach(() => {
  for (const table of ["spotify_accounts", "spotify_links", "spotify_shares"]) db.prepare(`DELETE FROM ${table}`).run();
  sent = [] as Sent[];
  calls = [] as Call[];
  registered = true;
  limits = [];
  maxInFlight = 0;
});

describe("linking Spotify", () => {
  it("says what it reads before linking, and stores the token encrypted", async () => {
    const { link, page } = await connect(WIFE, "sarah");
    assert.match(sent[0].text, /dikirim ke Claude \(Anthropic\)/);
    assert.match(sent[0].text, /5 orang/);
    assert.equal(link.searchParams.get("redirect_uri"), "https://friday.test/oauth/spotify/callback");
    assert.equal(page.status, 200);
    assert.equal(spotifyAccount(WIFE.number)?.name, "sarah");
    const row = db.prepare("SELECT refresh_token FROM spotify_accounts WHERE number = ?").get(WIFE.number) as { refresh_token: string };
    assert.equal(decrypt(row.refresh_token), "refresh-sarah");
    const again = await handleWeb("GET", `/oauth/spotify/callback?state=${link.searchParams.get("state")}&code=attacker`, outbox);
    assert.equal(again.status, 400);
    assert.equal(spotifyAccount(WIFE.number)?.name, "sarah");
  });

  it("tells the person and the admin when the account isn't on the app's list yet", async () => {
    registered = false;
    const { page } = await connect(WIFE, "sarah");
    assert.equal(page.status, 400);
    assert.equal(spotifyAccount(WIFE.number), undefined);
    assert.ok(sent.some((s) => s.chatId === chatOf(WIFE).chatId && /belum didaftarkan/.test(s.text)));
    assert.ok(sent.some((s) => s.chatId === chatOf(ADMIN).chatId && /User Management/.test(s.text)));
  });

  it("stays out of groups", async () => {
    await connect(WIFE, "sarah");
    assert.deepEqual(spotifyTools(groupOf(WIFE)), []);
    await say(groupOf(WIFE), "/spotify");
    assert.match(sent.at(-1)!.text, /chat pribadi/);
    assert.equal((await tool(groupOf(WIFE), "spotify_my_taste", {})).isError, true);
  });
});

describe("playlists", () => {
  it("reads only the sender's own taste, and the prompt says it's theirs", async () => {
    await connect(WIFE, "sarah");
    assert.ok(spotifyTools(chatOf(WIFE)).some((t) => "name" in t && t.name === "spotify_create_playlist"));
    assert.deepEqual(spotifyTools(chatOf(ADMIN)), []);
    const result = await tool(chatOf(WIFE), "spotify_my_taste", { time_range: "short_term" });
    assert.match(result.content, /access-of-refresh-sarah/);
    assert.match(buildSystemPrompt(chatOf(WIFE), [], ""), /# Spotify \(this person's own account, sarah\)/);
    assert.match(buildSystemPrompt(chatOf(ADMIN), [], ""), /send \/spotify/);
  });

  it("makes a private playlist from searched tracks, 100 at a time, and refuses made-up URIs", async () => {
    await connect(WIFE, "sarah");
    const search = await tool(chatOf(WIFE), "spotify_search", { songs: ["Fix You Coldplay"] });
    assert.match(search.content, /spotify:track:/);
    const uris = Array.from({ length: 150 }, (_, i) => uri(i));
    const made = await tool(chatOf(WIFE), "spotify_create_playlist", { name: "Nyetir malam", track_uris: uris });
    assert.equal(made.isError, false);
    assert.match(made.content, /open\.spotify\.com/);
    const create = calls.find((c) => c.url.endsWith("/me/playlists") && c.method === "POST")!;
    assert.equal(JSON.parse(create.body).public, false);
    assert.deepEqual(calls.filter((c) => c.url.includes("/items")).map((c) => JSON.parse(c.body).uris.length), [100, 50]);
    const bad = await tool(chatOf(WIFE), "spotify_create_playlist", { name: "x", track_uris: ["https://evil.example"] });
    assert.equal(bad.isError, true);
  });
});

describe("Spotify's rate limit", () => {
  it("sends one request at a time, even from tool calls running together", async () => {
    await connect(WIFE, "sarah");
    const [a, b] = await Promise.all([tool(chatOf(WIFE), "spotify_search", { songs: ["A", "B", "C"] }), tool(chatOf(WIFE), "spotify_search", { songs: ["D", "E"] })]);
    assert.equal(a.isError || b.isError, false);
    assert.equal(maxInFlight, 1);
  });

  it("waits out a short limit, and keeps what it found when the limit is long", async () => {
    await connect(WIFE, "sarah");
    limits = [1];
    const waited = await tool(chatOf(WIFE), "spotify_search", { songs: ["Fix You Coldplay"] });
    assert.equal(waited.isError, false);
    assert.match(waited.content, /spotify:track:/);

    const songs = ["Satu", "Dua", "Tiga"];
    const search = tool(chatOf(WIFE), "spotify_search", { songs });
    await new Promise((resolve) => setTimeout(resolve, 300)); // after the first song went through
    limits = [600];
    const partial = await search;
    assert.equal(partial.isError, false);
    assert.match(partial.content, /"Satu":/);
    assert.match(partial.content, /about 10 minute/);
    assert.match(partial.content, /Not searched: (Dua; Tiga|Tiga)/);

    limits = [600];
    const none = await tool(chatOf(WIFE), "spotify_search", { songs: ["Empat"] });
    assert.equal(none.isError, true);
  });
});

describe("joint playlists", () => {
  it("need the other person's permission, which they can take back", async () => {
    await connect(WIFE, "sarah");
    await connect(ADMIN, "albert");
    const before = await tool(chatOf(ADMIN), "spotify_partner_taste", { partner: "Sarah" });
    assert.equal(before.isError, true);
    assert.match(before.content, /\/spotify bareng Albert/);

    await say(chatOf(WIFE), "/spotify bareng Albert");
    assert.match(sent.at(-1)!.text, /Albert \(\+6281•+111\) sekarang bisa/, "with a masked number, so a namesake can't be mistaken for them");
    assert.ok(sent.some((s) => s.chatId === chatOf(ADMIN).chatId && /Sarah mengizinkan/.test(s.text)));
    const allowed = await tool(chatOf(ADMIN), "spotify_partner_taste", { partner: "sarah" });
    assert.match(allowed.content, /access-of-refresh-sarah/);
    // One way only: Sarah allowing Albert doesn't let Sarah read Albert's.
    assert.equal((await tool(chatOf(WIFE), "spotify_partner_taste", { partner: "Albert" })).isError, true);

    await say(chatOf(WIFE), "/spotify stop Albert");
    assert.equal((await tool(chatOf(ADMIN), "spotify_partner_taste", { partner: "Sarah" })).isError, true);
  });

  it("disconnecting forgets the account and every permission given", async () => {
    await connect(WIFE, "sarah");
    await say(chatOf(WIFE), "/spotify bareng Albert");
    await say(chatOf(WIFE), "/spotify putus");
    assert.equal(spotifyAccount(WIFE.number), undefined);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM spotify_shares").get() as { n: number }).n, 0);
    assert.deepEqual(spotifyTools(chatOf(WIFE)), []);
  });

  it("refuses a name two contacts share and asks for the number, showing only masked numbers", async () => {
    const twins = [
      { name: "Budi", number: "6287700000001" },
      { name: "Budi", number: "6287700000002" },
    ];
    for (const [i, c] of twins.entries()) db.prepare("INSERT OR REPLACE INTO contacts (number, name, added_at) VALUES (?, ?, ?)").run(c.number, c.name, Date.now() + i);
    try {
      await connect(WIFE, "sarah");
      await say(chatOf(WIFE), "/spotify bareng budi");
      assert.match(sent.at(-1)!.text, /Ada 2 kontak bernama "budi": Budi \(\+6287•+001\), Budi \(\+6287•+002\)/);
      assert.ok(!sent.at(-1)!.text.includes("6287700000001"), "numbers stay masked");
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM spotify_shares").get() as { n: number }).n, 0, "nobody was allowed");

      await say(chatOf(WIFE), `/spotify bareng ${twins[1].number}`);
      assert.deepEqual(db.prepare("SELECT partner FROM spotify_shares").all(), [{ partner: twins[1].number }]);
      await say(chatOf(WIFE), "/spotify bareng");
      assert.match(sent.at(-1)!.text, /Seleramu boleh dipakai: Budi \(\+6287•+002\)/);

      // Only one Budi is allowed, so "stop Budi" can only mean him.
      await say(chatOf(WIFE), "/spotify stop Budi");
      assert.match(sent.at(-1)!.text, /Budi \(\+6287•+002\) tidak bisa lagi/);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM spotify_shares").get() as { n: number }).n, 0);
    } finally {
      for (const c of twins) db.prepare("DELETE FROM contacts WHERE number = ?").run(c.number);
    }
  });

  it("reads the taste of the contact who allowed it, not another with the same name", async () => {
    const other = { name: "Sarah", number: "6287700000003" };
    db.prepare("INSERT OR REPLACE INTO contacts (number, name, added_at) VALUES (?, ?, ?)").run(other.number, other.name, Date.now());
    try {
      // The second Sarah allows Albert; the first one in the contact list never did.
      await connect(other, "sarahdua");
      await connect(ADMIN, "albert");
      await say(chatOf(other), "/spotify bareng Albert");
      const taste = await tool(chatOf(ADMIN), "spotify_partner_taste", { partner: "Sarah" });
      assert.equal(taste.isError, false, taste.content);
      assert.match(taste.content, /access-of-refresh-sarahdua/);
    } finally {
      db.prepare("DELETE FROM contacts WHERE number = ?").run(other.number);
    }
  });
});

describe("Spotify's start page", () => {
  it("shows whose number Spotify will be linked to before going to Spotify", async () => {
    await say(chatOf(WIFE), "/spotify");
    const page = await handleWeb("GET", startPath(sent.at(-1)!.text, "spotify"), outbox);
    assert.equal(page.status, 200);
    assert.equal(page.location, undefined);
    assert.match(page.html, /Hubungkan Spotify/);
    assert.match(page.html, /\+6282•+222/);
    assert.match(page.html, /Lanjut ke Spotify/);
  });

  it("starts over every private chat with them on linking, and forgets them on unlinking", async () => {
    const lid = "209999999999998@lid";
    db.prepare("INSERT INTO turns (at, day, chat_id, chat_name, number, name, ms, outcome) VALUES (?, '2026-12-10', ?, 'x', ?, 'x', 1, 'ok')").run(Date.now(), lid, WIFE.number);
    try {
      saveSession(lid, { system: "s", messages: [{ role: "user", content: "hi" }], tokens: 1, updatedAt: Date.now() });
      await connect(WIFE, "sarah");
      assert.equal(loadSession(lid)?.updatedAt, 0);
      await say(chatOf(WIFE), "/spotify putus");
      assert.equal(loadSession(lid), undefined);
    } finally {
      db.prepare("DELETE FROM turns WHERE chat_id = ?").run(lid);
      db.prepare("DELETE FROM sessions WHERE chat_id = ?").run(lid);
    }
  });
});
