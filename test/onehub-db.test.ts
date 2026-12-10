import "./onehub-env.js";
import { fakePg } from "./onehub-fakepg.js";
import { ADMIN } from "./setup.js";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Outbox } from "../src/types.js";

// Imported once the fake server is listening: a static import could run before onehub-fakepg.ts sets the URL.
const { runTool } = await import("../src/tools.js");

const outbox: Outbox = {
  async sendText() {},
  async sendFile() {},
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
};
const chat = { chatId: `${ADMIN.number}@s.whatsapp.net`, isGroup: false, chatName: ADMIN.name, sender: { ...ADMIN, isContact: true } };
const query = (sql: string) => runTool("onehub_query", { sql }, { chat, outbox });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
};

beforeEach(() => {
  fakePg.queries.length = 0;
  fakePg.dropOn = undefined;
});

describe("onehub queries on the connection", () => {
  it("sends the query with a LIMIT inside a read-only transaction, then clears the session", async () => {
    const result = await query("select * from orders");
    assert.equal(result.content, "No rows.");
    assert.deepEqual(fakePg.queries, [
      "BEGIN READ ONLY",
      "SELECT set_config('statement_timeout', '8s', true), set_config('timezone', $1, true)",
      "SELECT * FROM (\nselect * from orders\n) AS friday_rows LIMIT 201",
      "ROLLBACK",
      "DISCARD ALL",
    ]);
  });

  it("survives the database dropping an idle connection, and one in the middle of a query", async () => {
    await query("select 1");
    assert.ok(fakePg.sockets.size > 0, "a connection is idle in the pool");
    for (const socket of fakePg.sockets) socket.destroy();
    await until(() => fakePg.sockets.size === 0);
    await new Promise((resolve) => setTimeout(resolve, 50)); // the pool hears of it

    fakePg.dropOn = /friday_rows/;
    const broken = await query("select 2");
    assert.equal(broken.isError, true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    fakePg.dropOn = undefined;
    fakePg.queries.length = 0;
    const after = await query("select 3");
    assert.equal(after.content, "No rows.", "the next query gets a fresh connection");
    assert.equal(fakePg.queries[0], "BEGIN READ ONLY");
  });
});
