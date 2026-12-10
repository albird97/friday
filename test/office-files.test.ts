import { claude, ADMIN } from "./setup.js";
import { dm, lastUserText, outbox, reply, sent } from "./attachments-env.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { handleIncoming } from "../src/bot.js";
import { extractDocx, readDocx, readXlsx } from "../src/docs/read.js";
import { sheetsToXlsx } from "../src/docs/sheets.js";

// A minimal ZIP writer, so a test can declare whatever sizes it likes.
type Entry = { name: string; data: Buffer; declaredSize?: number };
function zip(entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const packed = deflateRawSync(e.data);
    const size = e.declaredSize ?? e.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(e.data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(e.data), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, packed);
    centrals.push(central, name);
    offset += 30 + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const docxWith = (xml: string, declaredSize?: number) => zip([{ name: "word/document.xml", data: Buffer.from(xml), declaredSize }]);

describe("Word and Excel attachments can't stall or exhaust Friday", () => {
  it("reads a document with 20,000 unclosed tags in linear time", async () => {
    const xml = `<w:document><w:body>${"<w:p><w:r><w:t>a".repeat(20_000)}`;
    const started = performance.now();
    extractDocx(docxWith(xml));
    assert.ok(performance.now() - started < 500, `took ${Math.round(performance.now() - started)} ms`);

    const bigger = `<w:document><w:body>${"<w:tbl><w:tr><w:tc><w:p>".repeat(200_000)}`;
    const t2 = performance.now();
    assert.equal(await readDocx(docxWith(bigger)), undefined);
    assert.ok(performance.now() - t2 < 5_000, "a 5 MB pile of unclosed tags is still quick");
  });

  it("keeps paragraphs, tables, tabs and entities, and not tab stops or deleted text", () => {
    const xml =
      `<?xml version="1.0"?><w:document><w:body>` +
      `<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Halo</w:t></w:r><w:r><w:tab/><w:t xml:space="preserve">dunia &amp; &#x1F600; &#99999999;</w:t></w:r></w:p>` +
      `<w:p><w:r><w:delText>dihapus</w:delText></w:r></w:p>` +
      `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Omzet</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>150jt</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
      `</w:body></w:document>`;
    assert.equal(extractDocx(docxWith(xml)), "Halo\tdunia & 😀 &#99999999;\nOmzet\t150jt");
  });

  it("refuses a Word file that declares, or unpacks to, more than it may", async () => {
    const huge = Buffer.alloc(64 * 1024 * 1024, "<w:p>");
    // Declares 64 MB: refused before unpacking.
    assert.equal(await readDocx(zip([{ name: "word/document.xml", data: huge }])), undefined);
    // Declares 1 KB but holds 64 MB: unpacking stops at the declared size.
    const started = performance.now();
    assert.equal(extractDocx(zip([{ name: "word/document.xml", data: huge, declaredSize: 1024 }])), undefined);
    assert.ok(performance.now() - started < 1_000);
  });

  it("refuses an Excel workbook that declares, or unpacks to, more than it may, and still reads an honest one", async () => {
    const honest = await sheetsToXlsx([{ name: "Stok", rows: [["SKU", "Sisa"], ["A-01", 9]] }]);
    assert.match((await readXlsx(honest)) ?? "", /A-01\t9/);

    const huge = Buffer.alloc(64 * 1024 * 1024, "<row/>");
    const declared = zip([{ name: "[Content_Types].xml", data: Buffer.from("<Types/>") }, { name: "xl/worksheets/sheet1.xml", data: huge }]);
    assert.equal(await readXlsx(declared), undefined);
    const lying = zip([{ name: "[Content_Types].xml", data: Buffer.from("<Types/>") }, { name: "xl/worksheets/sheet1.xml", data: huge, declaredSize: 2048 }]);
    const before = process.memoryUsage().rss;
    assert.equal(await readXlsx(lying), undefined);
    assert.ok(process.memoryUsage().rss - before < 48 * 1024 * 1024, "the 64 MB sheet was never unpacked");
  });

  it("tells Claude a refused Word file couldn't be read", async () => {
    const bomb = docxWith("<w:p>".repeat(10), 64 * 1024 * 1024);
    claude.replies.push(reply("Coba kirim PDF-nya ya."));
    await handleIncoming(dm(ADMIN, "baca ini", { kind: "document", mimetype: "application/octet-stream", fileName: "a.docx", size: bomb.length, download: async () => bomb }), outbox);
    assert.match(lastUserText(), /Word file "a\.docx" that couldn't be read/);
    assert.deepEqual(sent.map((s) => s.text), ["Coba kirim PDF-nya ya."]);
  });
});
