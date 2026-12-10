import { ADMIN, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { loginAllowed } from "../src/admin/auth.js";
import { handleAdmin } from "../src/admin/server.js";
import { config } from "../src/config.js";
import type { Outbox } from "../src/types.js";
import { dayTokens, recordUsage } from "../src/usage.js";

// The owner's dashboard panel reads today's token use from /admin/api/usage with a Bearer token, no session.

const sent: { chatId: string; text: string }[] = [];
const outbox: Outbox = {
  async sendText(chatId, text) {
    sent.push({ chatId, text });
  },
  async sendFile() {},
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
};

const server = http.createServer((req, res) => void handleAdmin(req, res, outbox));
server.listen(0, "127.0.0.1");
await once(server, "listening");
server.unref();
after(() => server.close());
const { port } = server.address() as AddressInfo;

/** 32 characters or more, or the API stays off. */
const TOKEN = "rahasia-panel-yang-cukup-panjang-2026";

/** ip: the visitor's address, as nginx passes it in X-Real-IP. */
const get = (token?: string, ip?: string) =>
  fetch(`http://127.0.0.1:${port}/admin/api/usage`, {
    headers: { ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }), ...(ip ? { "X-Real-IP": ip } : {}) },
  });

const usage = (u: Partial<{ input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; output: number }>) => ({
  input: 0,
  cacheRead: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  output: 0,
  webSearches: 0,
  ...u,
});

describe("dashboard usage API", () => {
  it("is off (404) while DASHBOARD_API_TOKEN is empty", async () => {
    config.DASHBOARD_API_TOKEN = "";
    assert.equal((await get("anything")).status, 404);
  });

  it("refuses a missing or wrong token without telling which", async (t) => {
    config.DASHBOARD_API_TOKEN = TOKEN;
    t.after(() => (config.DASHBOARD_API_TOKEN = ""));
    for (const token of [undefined, "", "salah", TOKEN + "-"]) {
      const res = await get(token);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("www-authenticate"), "Bearer");
      assert.deepEqual(await res.json(), { error: "unauthorized" });
    }
  });

  it("adds up today's tokens for everyone and every model, and nothing from other days", async (t) => {
    config.DASHBOARD_API_TOKEN = TOKEN;
    t.after(() => (config.DASHBOARD_API_TOKEN = ""));
    const now = new Date();
    const before = dayTokens(now);
    recordUsage(ADMIN, "claude-opus-5-5", usage({ input: 10, cacheRead: 1_000, cacheWrite5m: 200, cacheWrite1h: 300, output: 100_000 }), now); // $2
    recordUsage(WIFE, "claude-sonnet-5-5", usage({ input: 5, output: 20 }), now);
    recordUsage(ADMIN, "claude-opus-5-5", usage({ output: 9_999 }), new Date(now.getTime() - 3 * 24 * 3600 * 1000));

    const res = await get(TOKEN);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await res.json()) as Record<string, number | string>;
    assert.equal(body.tanggal, before.day);
    assert.equal(body.input_tokens, before.input + 15);
    assert.equal(body.output_tokens, before.output + 100_020);
    assert.equal(body.cache_read_tokens, before.cacheRead + 1_000);
    assert.equal(body.cache_write_tokens, before.cacheWrite + 500);
    assert.equal(body.token_total, before.total + 101_535);
    assert.ok(typeof body.dollars === "number" && body.dollars >= Math.round(before.dollars * 100) / 100 + 2);
  });

  it("blocks an address after 5 wrong tokens, from the API and from signing in, and tells the admin", async (t) => {
    config.DASHBOARD_API_TOKEN = TOKEN;
    t.after(() => (config.DASHBOARD_API_TOKEN = ""));
    const ip = "198.51.100.40";
    for (let i = 1; i <= 5; i++) assert.equal((await get(`tebakan-${i}`, ip)).status, 401, `try ${i}`);
    const blocked = await get(TOKEN, ip);
    assert.equal(blocked.status, 429, "even the right token waits");
    const retryAfter = Number(blocked.headers.get("retry-after"));
    assert.ok(retryAfter > 14 * 60 && retryAfter <= 15 * 60, String(retryAfter));
    assert.equal(loginAllowed(ip).ok, false, "the same limiter as the sign-in");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent.filter((s) => s.chatId === `${ADMIN.number}@s.whatsapp.net` && s.text.includes(ip)).length, 1);

    assert.equal((await get(TOKEN, "198.51.100.41")).status, 200, "other addresses carry on");
  });

  it("doesn't count requests without a token, and never pauses everyone's sign-ins", async (t) => {
    config.DASHBOARD_API_TOKEN = TOKEN;
    t.after(() => (config.DASHBOARD_API_TOKEN = ""));
    const ip = "198.51.100.50";
    for (let i = 0; i < 8; i++) assert.equal((await get(undefined, ip)).status, 401);
    assert.equal((await get(TOKEN, ip)).status, 200);

    // One wrong token each from 40 addresses: 30 wrong passwords would pause sign-ins from new addresses.
    for (let i = 0; i < 40; i++) assert.equal((await get("tebakan", `203.0.113.${i}`)).status, 401);
    assert.equal(loginAllowed("192.0.2.200").ok, true);
  });

  it("stays off with a token under 32 characters, and logs why once", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    config.DASHBOARD_API_TOKEN = "pendek-sekali";
    t.after(() => (config.DASHBOARD_API_TOKEN = ""));
    assert.equal((await get("pendek-sekali")).status, 404);
    assert.equal((await get("pendek-sekali")).status, 404);
    assert.equal(warnings.mock.callCount(), 1);
    assert.match(String(warnings.mock.calls[0].arguments[0]), /DASHBOARD_API_TOKEN.*32 characters/);
    assert.doesNotMatch(String(warnings.mock.calls[0].arguments[0]), /pendek-sekali/, "the token itself stays out of the log");

    config.DASHBOARD_API_TOKEN = "x".repeat(32);
    assert.equal((await get("x".repeat(32))).status, 200);
  });
});
