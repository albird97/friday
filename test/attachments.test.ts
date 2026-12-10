import { claude, WIFE } from "./setup.js";
import { dm, lastUserText, lastUserTurn, outbox, reply, sent } from "./attachments-env.js";
import assert from "node:assert/strict";
import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import { describe, it } from "node:test";
import { getMediaKeys } from "baileys";
import { handleIncoming, type Media } from "../src/bot.js";
import { downloadMedia, mediaUrl } from "../src/whatsapp.js";

const mediaKey = randomBytes(32);

/** A file encrypted as WhatsApp stores it: AES-CBC with keys from the media key, then a 10-byte MAC. */
async function encrypted(plain: Buffer): Promise<Buffer> {
  const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, "image");
  const cipher = createCipheriv("aes-256-cbc", cipherKey, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const mac = createHmac("sha256", macKey!).update(iv).update(body).digest().subarray(0, 10);
  return Buffer.concat([body, mac]);
}

/** Replaces fetch for WhatsApp's media hosts while `run` runs; everything else (the fake Claude API) passes through. */
async function withMediaServer<T>(serve: (url: string, init?: RequestInit) => Promise<Response>, run: (fetched: string[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (!href.includes(".whatsapp.net")) return real(url, init);
    fetched.push(href);
    return serve(href, init);
  }) as typeof fetch;
  try {
    return await run(fetched);
  } finally {
    globalThis.fetch = real;
  }
}

const waitForAbort = (init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));

describe("attachments come only from WhatsApp's media servers, capped and on time", () => {
  it("accepts only a path on a whatsapp.net host", () => {
    const directPath = "/v/t62.7118-24/123.enc?ccb=11-4";
    assert.equal(mediaUrl({ directPath }), `https://mmg.whatsapp.net${directPath}`);
    assert.equal(mediaUrl({ directPath, url: "https://media-sin6-1.cdn.whatsapp.net/v/x.enc" }), `https://media-sin6-1.cdn.whatsapp.net${directPath}`);
    for (const url of ["http://127.0.0.1:8080/internal", "https://evil.example/x", "http://mmg.whatsapp.net/x", "https://whatsapp.net.evil.example/x", "not a url"]) {
      assert.equal(mediaUrl({ directPath, url }), undefined, url);
    }
    assert.equal(mediaUrl({ url: "https://mmg.whatsapp.net/v/x.enc" }), undefined, "no directPath");
    assert.equal(mediaUrl({ directPath: "//127.0.0.1/x" }), undefined);
    assert.equal(mediaUrl({ directPath: "@127.0.0.1/x" }), undefined);
    assert.equal(mediaUrl({ directPath, url: "https://mmg.whatsapp.net:8443/x" }), `https://mmg.whatsapp.net${directPath}`, "the port is dropped");
  });

  it("never sends a request to an address the sender chose", async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits++;
      res.end("x");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/internal/secret`;
      await assert.rejects(downloadMedia({ url, directPath: "/internal/secret", mediaKey }, "image", 1000));
      await assert.rejects(downloadMedia({ url, mediaKey }, "image", 1000));
      assert.equal(hits, 0);
    } finally {
      server.close();
    }
  });

  it("downloads and decrypts a file, asking the sender's phone again when it has expired", async () => {
    const photo = randomBytes(5000);
    const file = await encrypted(photo);
    const got = await withMediaServer(
      async (url) => (url.includes("/old") ? new Response("gone", { status: 410 }) : new Response(new Uint8Array(file))),
      async (fetched) => {
        const data = await downloadMedia({ directPath: "/old", mediaKey }, "image", 10_000, async () => ({ directPath: "/new", mediaKey }));
        assert.deepEqual(fetched, ["https://mmg.whatsapp.net/old", "https://mmg.whatsapp.net/new"]);
        return data;
      },
    );
    assert.ok(got?.equals(photo));
  });

  it("stops reading at the byte cap, whatever size the message declares", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const data = await withMediaServer(
      async () => new Response(endless),
      () => downloadMedia({ directPath: "/v/x.enc", mediaKey }, "image", 1024 * 1024),
    );
    assert.equal(data, undefined);
    assert.ok(pulled < 2 * 1024 * 1024, `read ${pulled} bytes`);
  });

  it("gives up after the time limit, a hanging re-upload request included", async () => {
    const started = Date.now();
    await withMediaServer(
      async (_url, init) => waitForAbort(init),
      () => assert.rejects(downloadMedia({ directPath: "/v/x.enc", mediaKey }, "image", 1000, undefined, 100)),
    );
    await withMediaServer(
      async () => new Response("gone", { status: 404 }),
      () => assert.rejects(downloadMedia({ directPath: "/v/x.enc", mediaKey }, "image", 1000, () => new Promise(() => {}), 100)),
    );
    assert.ok(Date.now() - started < 2_000);
  });
});

describe("a download that fails or times out", () => {
  it("becomes a note for Claude, without the error's text, and the chat goes on", async () => {
    const failing: Media = {
      kind: "document",
      mimetype: "application/pdf",
      fileName: "nota.pdf",
      size: 1000,
      download: () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:5432 secret-host")),
    };
    claude.replies.push(reply("Kirim ulang ya."), reply("Siap."));
    await handleIncoming(dm(WIFE, "cek nota ini", failing), outbox);
    assert.match(lastUserText(), /a file "nota\.pdf" that couldn't be downloaded; ask them to send it again/);
    assert.doesNotMatch(JSON.stringify(claude.requests[0].body), /ECONNREFUSED|secret-host/);

    await handleIncoming(dm(WIFE, "oke"), outbox);
    assert.deepEqual(sent.map((s) => s.text), ["Kirim ulang ya.", "Siap."]);
  });

  it("of a voice note is a note too, without the error's text", async () => {
    const voice: Media = { kind: "audio", mimetype: "audio/ogg", size: 5, download: () => Promise.reject(new Error("bad decrypt at 127.0.0.1")) };
    claude.replies.push(reply("Ketik saja ya."));
    await handleIncoming(dm(WIFE, "", voice), outbox);
    assert.match(lastUserText(), /a voice note that couldn't be downloaded/);
    assert.doesNotMatch(lastUserText(), /bad decrypt|127\.0\.0\.1/);
  });

  it("that turns out over the cap is a 'too large' note", async () => {
    const big: Media = { kind: "document", mimetype: "text/plain", fileName: "log.txt", size: 10, download: async () => undefined };
    claude.replies.push(reply("Terlalu besar."));
    await handleIncoming(dm(WIFE, "", big), outbox);
    assert.match(lastUserText(), /"log\.txt" that's too large for you to open/);
  });
});

describe("text attachments", () => {
  it("are clipped like Word and Excel files", async () => {
    const csv = Buffer.from("tanggal,jumlah\n" + "2026-12-01,15000\n".repeat(10_000));
    claude.replies.push(reply("Sudah kubaca."));
    await handleIncoming(dm(WIFE, "rangkum", { kind: "document", mimetype: "text/csv", fileName: "kas.csv", size: csv.length, download: async () => csv }), outbox);
    const doc = lastUserTurn().find((b: any) => b.type === "document");
    assert.ok(doc.source.data.length <= 40_000 + 20, `${doc.source.data.length} characters`);
    assert.match(doc.source.data, /\.\.\. \(truncated\)$/);
  });
});
