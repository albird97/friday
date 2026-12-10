import "./dashboard-env.js";
import "./setup.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startSession } from "../src/admin/auth.js";
import { cachedSnapshot, forgetSnapshots } from "../src/admin/data.js";

// Each open dashboard tab asks for fresh figures every 30 seconds, on the thread that also answers chats.

describe("the dashboard's figures", () => {
  it("are made once per 20 seconds and range, for every tab and browser", async () => {
    forgetSnapshots();
    const t0 = Date.now();
    const first = await cachedSnapshot({ range: 7, now: t0, currentSession: "sesi-a" });
    assert.equal(await cachedSnapshot({ range: 7, now: t0 + 19_999, currentSession: "sesi-a" }), first, "the same object");

    const other = await cachedSnapshot({ range: 7, now: t0 + 5_000, currentSession: "sesi-b" });
    assert.notEqual(other, first, "each browser marks its own session");
    assert.equal(other.daily, first.daily, "but the figures are the same ones");
    assert.equal(other.generatedAt, t0);

    const thirty = await cachedSnapshot({ range: 30, now: t0 + 1_000, currentSession: "sesi-a" });
    assert.equal(thirty.range, 30, "each range has its own");

    const later = await cachedSnapshot({ range: 7, now: t0 + 20_000, currentSession: "sesi-a" });
    assert.notEqual(later, first);
    assert.equal(later.generatedAt, t0 + 20_000);

    forgetSnapshots();
    const afterAction = await cachedSnapshot({ range: 7, now: t0 + 21_000, currentSession: "sesi-a" });
    assert.equal(afterAction.generatedAt, t0 + 21_000, "an action from the dashboard shows at once");
  });

  it("mark the asking browser's session as the current one", async () => {
    forgetSnapshots();
    const { id } = startSession("192.0.2.150", "tab");
    const mine = await cachedSnapshot({ range: 7, currentSession: id });
    const someoneElses = await cachedSnapshot({ range: 7, currentSession: "lain" });
    const current = (s: typeof mine) => s.security.sessions.filter((session) => session.current).map((session) => session.ip);
    assert.deepEqual(current(mine), ["192.0.2.150"]);
    assert.deepEqual(current(someoneElses), []);
  });
});
