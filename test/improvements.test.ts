import { ADMIN, claude } from "./setup.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { handleIncoming, type Incoming } from "../src/bot.js";
import { readCgroupMemory } from "../src/cgroup.js";
import { config } from "../src/config.js";
import { db } from "../src/db.js";
import { markdownToDocx } from "../src/docs/docx.js";
import { readDocx, readXlsx } from "../src/docs/read.js";
import { sheetsToXlsx } from "../src/docs/sheets.js";
import type { Outbox } from "../src/types.js";

describe("cgroup memory accounting", () => {
  it("reads memory.current, memory.peak and memory.max from a cgroup v2 folder", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "friday-cgroup-"));
    try {
      fs.writeFileSync(path.join(dir, "memory.current"), "268435456\n");
      fs.writeFileSync(path.join(dir, "memory.peak"), "423624704\n");
      fs.writeFileSync(path.join(dir, "memory.max"), "943718400\n");
      assert.deepEqual(readCgroupMemory(dir), { current: 268435456, peak: 423624704, limit: 943718400 });

      fs.writeFileSync(path.join(dir, "memory.max"), "max\n");
      assert.equal(readCgroupMemory(dir).limit, null, '"max" means uncapped');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Office attachment reading (.xlsx and .docx)", () => {
  beforeEach(() => {
    claude.reset();
    db.prepare("DELETE FROM sessions").run();
    db.prepare("DELETE FROM usage").run();
  });

  it("reads an Excel (.xlsx) buffer back into tab-separated sheets", async () => {
    const xlsx = await sheetsToXlsx([
      {
        name: "Penjualan",
        rows: [
          ["Produk", "Qty", "Harga"],
          ["Filter Oli", 12, 45000],
          ["Kampas Rem", 5, 120000],
        ],
      },
    ]);
    const text = await readXlsx(xlsx);
    assert.ok(text);
    assert.match(text, /# Sheet: Penjualan/);
    assert.match(text, /Produk\tQty\tHarga/);
    assert.match(text, /Filter Oli\t12\t45000/);
  });

  it("reads a Word (.docx) buffer back into paragraphs and table rows", async () => {
    const docx = await markdownToDocx("Laporan Bulanan", "Ringkasan bulan ini & target.\n\n| Item | Nilai |\n|---|---|\n| Omzet | 150jt |");
    const text = readDocx(docx);
    assert.ok(text);
    assert.match(text, /Laporan Bulanan/);
    assert.match(text, /Ringkasan bulan ini & target\./);
    assert.match(text, /Omzet\t150jt/);
  });

  it("delivers incoming .xlsx and .docx WhatsApp attachments to Claude as readable text documents", async () => {
    const xlsx = await sheetsToXlsx([{ name: "Stok", rows: [["SKU", "Sisa"], ["A-01", 9]] }]);
    const sent: string[] = [];
    const outbox: Outbox = {
      async sendText(_chatId, text) {
        sent.push(text);
      },
      async sendFile() {},
      async sendImage() {},
      async typing() {},
      chatIdFor: (n) => `${n}@s.whatsapp.net`,
    };
    claude.replies.push({ content: [{ type: "text", text: "Stok A-01 ada 9." }], stop_reason: "end_turn" });

    const msg: Incoming = {
      chat: { chatId: `${ADMIN.number}@s.whatsapp.net`, isGroup: false, chatName: ADMIN.name, sender: { ...ADMIN, isContact: true } },
      text: "berapa stok A-01?",
      media: {
        kind: "document",
        mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        fileName: "stok.xlsx",
        size: xlsx.length,
        download: async () => xlsx,
      },
      addressed: true,
    };
    await handleIncoming(msg, outbox);
    assert.deepEqual(sent, ["Stok A-01 ada 9."]);
    assert.match(JSON.stringify(claude.requests[0].body.messages), /# Sheet: Stok[\s\S]*A-01\\t9/);
  });
});

describe("live progress updates on slow tool turns", () => {
  beforeEach(() => {
    claude.reset();
    db.prepare("DELETE FROM sessions").run();
    db.prepare("DELETE FROM usage").run();
  });

  it("sends a progress note when a tool runs past the threshold and edits it into the final reply", async () => {
    const prevDelay = config.FRIDAY_PROGRESS_AFTER_SECONDS;
    config.FRIDAY_PROGRESS_AFTER_SECONDS = 1;
    try {
      const progressEvents: string[] = [];
      const plainSent: string[] = [];
      const outbox: Outbox = {
        async sendText(_chatId, text) {
          plainSent.push(text);
        },
        async sendProgress(_chatId, text) {
          progressEvents.push(`start:${text}`);
          return {
            async update(next) {
              progressEvents.push(`update:${next}`);
            },
            async replace(finalText) {
              progressEvents.push(`replace:${finalText}`);
              return true;
            },
          };
        },
        async sendFile() {},
        async sendImage() {},
        async typing() {},
        chatIdFor: (n) => `${n}@s.whatsapp.net`,
      };

      // Tool call followed by a delayed final reply (> 1s) so the progress timer fires.
      claude.replies.push(
        { content: [{ type: "tool_use", id: "toolu_1", name: "list_reminders", input: {} }], stop_reason: "tool_use" },
        { content: [{ type: "text", text: "Tidak ada pengingat." }], stop_reason: "end_turn" },
      );

      // Delay the second API reply slightly past 1 second by wrapping fetch? Instead, hold the tool via remember/list or setTimeout:
      // Actually use a second tool call with a slow fake typing? Even cleaner: test directly through respond() with a slow tool via converse()!
      const { respond } = await import("../src/agent.js");
      // Make typing() wait 1100ms on the second call so the 1s timer triggers while the tool turn is active.
      let typingCalls = 0;
      outbox.typing = async () => {
        typingCalls++;
        if (typingCalls === 2) await new Promise((r) => setTimeout(r, 1150));
      };
      await respond(
        { chatId: `${ADMIN.number}@s.whatsapp.net`, isGroup: false, chatName: ADMIN.name, sender: { ...ADMIN, isContact: true } },
        [{ type: "text", text: "cek pengingat" }],
        outbox,
      );
      assert.equal(progressEvents.length, 2, "started progress and replaced it with the reply");
      assert.match(progressEvents[0], /^start:⏳/);
      assert.equal(progressEvents[1], "replace:Tidak ada pengingat.");
      assert.deepEqual(plainSent, [], "final reply replaced the progress bubble cleanly without duplicating");
    } finally {
      config.FRIDAY_PROGRESS_AFTER_SECONDS = prevDelay;
    }
  });
});
