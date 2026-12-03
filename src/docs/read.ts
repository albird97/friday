import { inflateRawSync } from "node:zlib";
import ExcelJS from "exceljs";
import { clip } from "../format.js";

// Extracts readable text from Office attachments people send on WhatsApp (.xlsx and .docx),
// bounded so a huge workbook or document never blows up the Claude context window.

const MAX_CHARS = 40_000;
const MAX_SHEETS = 10;
const MAX_ROWS_PER_SHEET = 200;

function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace("T", " ");
  if (typeof value === "object") {
    if ("result" in value && value.result !== undefined) return cellText(value.result as ExcelJS.CellValue);
    if ("richText" in value && Array.isArray(value.richText)) return value.richText.map((r) => r.text).join("");
    if ("text" in value && typeof value.text === "string") return value.text;
    if ("hyperlink" in value && typeof value.hyperlink === "string") return value.hyperlink;
    return "";
  }
  return String(value);
}

/** Reads an Excel (.xlsx) workbook into compact tab-separated sheets Claude can analyse. */
export async function readXlsx(data: Buffer): Promise<string | undefined> {
  try {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(data as unknown as Parameters<typeof wb.xlsx.load>[0]);
    const parts: string[] = [];
    let total = 0;
    const sheets = wb.worksheets.slice(0, MAX_SHEETS);

    for (const sheet of sheets) {
      const lines: string[] = [`# Sheet: ${sheet.name}`];
      let rowsRead = 0;
      let truncatedRows = 0;
      sheet.eachRow({ includeEmpty: false }, (row) => {
        if (rowsRead >= MAX_ROWS_PER_SHEET) {
          truncatedRows++;
          return;
        }
        const raw = Array.isArray(row.values) ? row.values.slice(1) : [];
        const cells = raw.map((v) => cellText(v as ExcelJS.CellValue).replace(/[\t\r\n]+/g, " ").trim());
        while (cells.length && !cells.at(-1)) cells.pop();
        if (!cells.length) return;
        lines.push(cells.join("\t"));
        rowsRead++;
      });
      if (truncatedRows > 0) lines.push(`... (${truncatedRows} more rows omitted)`);
      const block = lines.join("\n");
      if (total + block.length > MAX_CHARS) {
        parts.push(`${clip(block, Math.max(0, MAX_CHARS - total))}\n... (truncated)`);
        break;
      }
      parts.push(block);
      total += block.length + 2;
    }

    if (wb.worksheets.length > MAX_SHEETS) {
      parts.push(`... (${wb.worksheets.length - MAX_SHEETS} more sheets omitted)`);
    }
    return parts.length ? parts.join("\n\n") : undefined;
  } catch {
    return undefined;
  }
}

/** Extracts a single named entry from a ZIP buffer (stored or deflate), using Node's built-in zlib. */
function readZipEntry(zip: Buffer, targetName: string): Buffer | undefined {
  // Locate End of Central Directory (signature 0x06054b50) within the last 64 KiB + 22 bytes.
  const minOffset = Math.max(0, zip.length - 65_557);
  let eocd = -1;
  for (let i = zip.length - 22; i >= minOffset; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return undefined;

  const entryCount = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < entryCount && offset + 46 <= zip.length; i++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) break;
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLen = zip.readUInt16LE(offset + 28);
    const extraLen = zip.readUInt16LE(offset + 30);
    const commentLen = zip.readUInt16LE(offset + 32);
    const localHeaderOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    offset += 46 + nameLen + extraLen + commentLen;

    if (name !== targetName) continue;
    if (localHeaderOffset + 30 > zip.length || zip.readUInt32LE(localHeaderOffset) !== 0x04034b50) return undefined;
    const localNameLen = zip.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zip.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > zip.length) return undefined;
    const slice = zip.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) return slice;
    if (method === 8) return inflateRawSync(slice);
    return undefined;
  }
  return undefined;
}

function decodeXml(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (_m, ent: string) => {
    if (ent === "amp") return "&";
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    if (ent.startsWith("#x") || ent.startsWith("#X")) return String.fromCodePoint(parseInt(ent.slice(2), 16));
    if (ent.startsWith("#")) return String.fromCodePoint(parseInt(ent.slice(1), 10));
    return _m;
  });
}

function extractWordRuns(xml: string): string {
  return decodeXml(
    xml
      .replace(/<w:tab\b[^>]*\/>/g, "\t")
      .replace(/<w:br\b[^>]*\/>/g, "\n")
      .replace(/<[^>]+>/g, ""),
  );
}

/** Reads a Word (.docx) document into plain paragraphs and tab-separated table rows. */
export function readDocx(data: Buffer): string | undefined {
  try {
    const xmlBuf = readZipEntry(data, "word/document.xml");
    if (!xmlBuf) return undefined;
    const xml = xmlBuf.toString("utf8");
    const lines: string[] = [];

    // Walk tables and top-level paragraphs in document order.
    const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(xml);
    const body = bodyMatch ? bodyMatch[1] : xml;
    const blockRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
    for (const match of body.matchAll(blockRe)) {
      const chunk = match[0];
      if (chunk.startsWith("<w:tbl")) {
        for (const rowMatch of chunk.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
          const cells: string[] = [];
          for (const cellMatch of rowMatch[1].matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
            const text = [...cellMatch[1].matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)]
              .map((p) => extractWordRuns(p[1]).trim())
              .filter(Boolean)
              .join(" ");
            cells.push(text.replace(/[\t\r\n]+/g, " "));
          }
          if (cells.some(Boolean)) lines.push(cells.join("\t"));
        }
      } else {
        const text = extractWordRuns(chunk).trim();
        if (text) lines.push(text);
      }
    }

    const joined = lines.join("\n").trim();
    if (!joined) return undefined;
    return joined.length > MAX_CHARS ? `${clip(joined, MAX_CHARS)}\n... (truncated)` : joined;
  } catch {
    return undefined;
  }
}
