import { ADMIN, WIFE } from "./setup.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { handleAdmin } from "../src/admin/server.js";
import { config } from "../src/config.js";
import type { Outbox } from "../src/types.js";
import { dayTokens, recordUsage } from "../src/usage.js";

// The owner's dashboard panel reads today's token use from /admin/api/usage with a Bearer token, no session.

const outbox: Outbox = {
  async sendText() {},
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

const get = (token?: string) =>
  fetch(`http://127.0.0.1:${port}/admin/api/usage`, { headers: token === undefined ? {} : { Authorization: `Bearer ${token}` } });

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
    config.DASHBOARD_API_TOKEN = "rahasia-panel";
    t.after(() => (config.DASHBOARD_API_TOKEN = ""));
    for (const token of [undefined, "", "salah", "rahasia-panel-"]) {
      const res = await get(token);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("www-authenticate"), "Bearer");
      assert.deepEqual(await res.json(), { error: "unauthorized" });
    }
  });

  it("adds up today's tokens for everyone and every model, and nothing from other days", async (t) => {
    config.DASHBOARD_API_TOKEN = "rahasia-panel";
    t.after(() => (config.DASHBOARD_API_TOKEN = ""));
    const now = new Date();
    const before = dayTokens(now);
    recordUsage(ADMIN, "claude-opus-5-5", usage({ input: 10, cacheRead: 1_000, cacheWrite5m: 200, cacheWrite1h: 300, output: 100_000 }), now); // $2
    recordUsage(WIFE, "claude-sonnet-5-5", usage({ input: 5, output: 20 }), now);
    recordUsage(ADMIN, "claude-opus-5-5", usage({ output: 9_999 }), new Date(now.getTime() - 3 * 24 * 3600 * 1000));

    const res = await get("rahasia-panel");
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
});
