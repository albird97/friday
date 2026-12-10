import { claude, ADMIN } from "./setup.js";
import { dm, lastUserTurn, outbox, reply } from "./attachments-env.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import sharp from "sharp";
import { handleIncoming, type Media } from "../src/bot.js";
import { db } from "../src/db.js";
import { loadSession, MAX_STORED_MESSAGES_BYTES, saveSession } from "../src/session.js";

describe("stored conversations", () => {
  const chatId = "6289999999999@s.whatsapp.net";
  const photoBlock = { type: "image" as const, source: { type: "base64" as const, media_type: "image/jpeg" as const, data: "A".repeat(100_000) } };
  const pdfBlock = { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data: "B".repeat(100_000) }, title: "nota.pdf" };
  const textDoc = { type: "document" as const, source: { type: "text" as const, media_type: "text/plain" as const, data: "isi" }, title: "a.txt" };

  it("keep photos and PDFs only in the latest message from the person", () => {
    saveSession(chatId, {
      system: "s",
      tokens: 0,
      updatedAt: Date.now(),
      messages: [
        { role: "user", content: [photoBlock, { type: "text", text: "[The photo above is image #7.]" }] },
        { role: "assistant", content: [{ type: "text", text: "Bunga mawar." }] },
        { role: "user", content: [pdfBlock, textDoc, { type: "text", text: "ini notanya" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "x", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        { role: "assistant", content: [{ type: "text", text: "Total 50rb." }] },
      ],
    });
    let messages = loadSession(chatId)!.messages as any[];
    assert.match(messages[0].content[0].text, /An image they sent earlier, no longer attached/);
    assert.equal(messages[0].content[1].text, "[The photo above is image #7.]");
    assert.equal(messages[2].content[0].source.data.length, 100_000, "the latest message keeps its PDF, tool results after it or not");
    assert.deepEqual(messages[2].content[1], textDoc, "extracted text isn't base64 and stays");

    messages.push({ role: "user", content: [{ type: "text", text: "makasih" }] }, { role: "assistant", content: [{ type: "text", text: "Sama-sama" }] });
    saveSession(chatId, { system: "s", tokens: 0, updatedAt: Date.now(), messages });
    messages = loadSession(chatId)!.messages as any[];
    assert.match(messages[2].content[0].text, /A PDF "nota\.pdf" they sent earlier/);
    assert.doesNotMatch(db.prepare("SELECT messages FROM sessions WHERE chat_id = ?").pluck().get(chatId) as string, /AAAA|BBBB/);
  });

  it("show the current turn its own photo, a follow-up too, and keep no photo after that", async () => {
    const photo = await sharp({ create: { width: 64, height: 64, channels: 3, background: "red" } }).jpeg().toBuffer();
    claude.replies.push(reply("Merah semua."), reply("Ya, merah."), reply("Siap."));
    const media: Media = { kind: "image", mimetype: "image/jpeg", size: photo.length, download: async () => photo };
    const hasImage = (i: number) => JSON.stringify(claude.requests[i].body.messages).includes('"type":"image"');
    await handleIncoming(dm(ADMIN, "apa ini?", media), outbox);
    assert.equal(lastUserTurn(0)[0].type, "image");
    await handleIncoming(dm(ADMIN, "warnanya apa?"), outbox);
    assert.ok(hasImage(1), "a follow-up still sees the photo");
    await handleIncoming(dm(ADMIN, "oke"), outbox);
    assert.ok(!hasImage(2));
    assert.match(JSON.stringify(claude.requests[2].body.messages), /An image they sent earlier/);
  });

  it("too big to load safely are started over, keeping their summary", () => {
    db.prepare("INSERT INTO sessions (chat_id, system, messages, tokens, updated_at, summary) VALUES (?, ?, ?, ?, ?, ?)").run(
      chatId,
      "s",
      `[{"role":"user","content":"${"x".repeat(MAX_STORED_MESSAGES_BYTES + 1)}"}]`,
      900_000,
      Date.now(),
      "Mereka membahas nota.",
    );
    const session = loadSession(chatId)!;
    assert.deepEqual(session.messages, []);
    assert.equal(session.summary, "Mereka membahas nota.");
    assert.equal(session.updatedAt, 0, "stale, so the next message starts a new session from the summary");
  });
});
