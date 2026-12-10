import "./setup.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { groupNameCache, inChatOrder } from "../src/whatsapp.js";

describe("incoming WhatsApp messages", () => {
  it("leave each chat in the order they arrived, even when an earlier one waits on a lookup", async () => {
    const read = inChatOrder<string>();
    const delivered: string[] = [];
    // As whatsapp.ts does: whoever asks hands the result on as soon as it's there.
    const ask = (chatId: string, work: () => Promise<string>) => {
      const result = read(chatId, work);
      void result.then((v) => delivered.push(v));
      return result;
    };
    const slow = ask("a", () => new Promise((r) => setTimeout(() => r("a1"), 50)));
    const fast = ask("a", async () => "a2");
    const other = ask("b", async () => "b1");
    await Promise.all([slow, fast, other]);
    assert.deepEqual(delivered, ["b1", "a1", "a2"]);

    await assert.rejects(read("c", () => Promise.reject(new Error("lookup failed"))));
    assert.equal(await read("c", async () => "c2"), "c2", "a failed read doesn't hold up the chat");
  });

  it("look a group's name up again when the last lookup failed", async () => {
    let calls = 0;
    const names = groupNameCache(async () => (++calls === 1 ? Promise.reject(new Error("timeout")) : "Keluarga"));
    assert.equal(await names.get("g"), "group");
    assert.equal(await names.get("g"), "Keluarga");
    assert.equal(await names.get("g"), "Keluarga");
    assert.equal(calls, 2);
    names.set("g", "Keluarga Besar"); // groups.update
    assert.equal(await names.get("g"), "Keluarga Besar");
  });
});
