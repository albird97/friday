import { Worker } from "node:worker_threads";
import { inflateRawSync } from "node:zlib";
import ExcelJS from "exceljs";
import { clip } from "../format.js";

// Extracts readable text from Office attachments people send on WhatsApp (.xlsx and .docx), bounded so a huge
// workbook or document never blows up the Claude context window, and so a crafted one never stalls or kills Friday:
// anyone who can address Friday can send one.

/** The most characters of an attachment Claude gets; text files are clipped to the same. */
export const MAX_ATTACHMENT_CHARS = 40_000;
const MAX_SHEETS = 10;
const MAX_ROWS_PER_SHEET = 200;
/** A Word document's text (word/document.xml) is a few MB even for a long report; more is a ZIP bomb. */
const MAX_DOCX_XML_BYTES = 16 * 1024 * 1024;
/**
 * All of a workbook's files together, unpacked (about 20,000 rows of 10 columns). ExcelJS holds the whole workbook in
 * memory at roughly ten times this (11 MB unpacked took 106 MB of heap), so this also keeps an honest but huge workbook
 * within what the server's memory limit leaves for the reader.
 */
const MAX_XLSX_UNPACKED_BYTES = 12 * 1024 * 1024;
/** How long the extraction worker may take; then it's ended, and Friday says the file couldn't be read. */
const WORKER_TIMEOUT_MS = 30_000;

/** Clips extracted text to what Claude gets, saying so when it was cut. */
export function clipAttachment(text: string): string {
  return text.length > MAX_ATTACHMENT_CHARS ? `${clip(text, MAX_ATTACHMENT_CHARS)}\n... (truncated)` : text;
}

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
export function readXlsx(data: Buffer): Promise<string | undefined> {
  // Refused here already when the central directory gives it away, without starting a worker.
  if (unpackedSize(data) === undefined) return Promise.resolve(undefined);
  return extractElsewhere("xlsx", data);
}

/** Reads a Word (.docx) document into plain paragraphs and tab-separated table rows. */
export function readDocx(data: Buffer): Promise<string | undefined> {
  return extractElsewhere("docx", data);
}

/** readXlsx's work, run in the extraction worker. */
export async function extractXlsx(data: Buffer): Promise<string | undefined> {
  try {
    // ExcelJS (JSZip) trusts the sizes a ZIP declares and only checks them after unpacking everything, so each file is
    // unpacked here first with its declared size as the limit.
    if (!unpacksWithin(data, MAX_XLSX_UNPACKED_BYTES)) return undefined;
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
      if (total + block.length > MAX_ATTACHMENT_CHARS) {
        parts.push(`${clip(block, Math.max(0, MAX_ATTACHMENT_CHARS - total))}\n... (truncated)`);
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

/** readDocx's work, run in the extraction worker. */
export function extractDocx(data: Buffer): string | undefined {
  try {
    const entry = zipEntries(data)?.find((e) => e.name === "word/document.xml");
    const xml = entry && unpack(data, entry, MAX_DOCX_XML_BYTES);
    if (!xml) return undefined;
    const joined = wordText(xml.toString("utf8")).trim();
    return joined ? clipAttachment(joined) : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The extraction worker: ExcelJS can take a hundred MB and seconds on a big workbook, so both readers run in a worker
// thread, with its own heap (as big as the main one: --max-old-space-size applies to each) and a time limit. Running
// out of either ends the worker, not Friday.

type Kind = "xlsx" | "docx";

/** Reads in this thread, when the worker can't even start (e.g. run without tsx); the size caps still hold. */
function readHere(kind: Kind, data: Buffer, err: unknown): Promise<string | undefined> {
  console.warn(`Couldn't start the attachment reader; reading this ${kind} file in the main thread instead.`, err);
  return kind === "xlsx" ? extractXlsx(data) : Promise.resolve(extractDocx(data));
}

function extractElsewhere(kind: Kind, data: Buffer): Promise<string | undefined> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./read-worker.ts", import.meta.url));
    } catch (err) {
      void readHere(kind, data, err).then(resolve);
      return;
    }
    let ready = false;
    let settled = false;
    const settle = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      return true;
    };
    const finish = (text: string | undefined) => settle() && resolve(text);
    const timer = setTimeout(() => {
      console.warn(`Gave up reading a ${kind} attachment after ${WORKER_TIMEOUT_MS / 1000} s.`);
      finish(undefined);
    }, WORKER_TIMEOUT_MS);
    worker.on("message", (msg: { ready?: true; text?: string }) => {
      if (msg.ready) {
        ready = true;
        worker.postMessage({ kind, data });
      } else finish(msg.text);
    });
    worker.on("error", (err: Error) => {
      // An error before it's ready is the worker failing to load, not the file.
      if (!ready) return settle() && void readHere(kind, data, err).then(resolve);
      console.warn(`Couldn't read a ${kind} attachment: ${(err as NodeJS.ErrnoException).code ?? err.message}`);
      finish(undefined);
    });
    worker.on("exit", () => finish(undefined));
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// ZIP, read with Node's built-in zlib. Every size in a ZIP is the sender's claim, so each is checked before use and the
// unpacking itself stops at the declared size.

type ZipEntry = { name: string; method: number; compressedSize: number; size: number; dataStart: number };

/** The files a ZIP's central directory lists, or undefined if it isn't a plain ZIP (ZIP64 is never needed here). */
function zipEntries(zip: Buffer): ZipEntry[] | undefined {
  // The End of Central Directory record (signature 0x06054b50) sits within the last 64 KiB + 22 bytes.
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
  if (entryCount === 0xffff || offset === 0xffffffff) return undefined;
  const entries: ZipEntry[] = [];
  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) return undefined;
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLen = zip.readUInt16LE(offset + 28);
    const extraLen = zip.readUInt16LE(offset + 30);
    const commentLen = zip.readUInt16LE(offset + 32);
    const localHeaderOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    offset += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > zip.length || zip.readUInt32LE(localHeaderOffset) !== 0x04034b50) return undefined;
    const dataStart = localHeaderOffset + 30 + zip.readUInt16LE(localHeaderOffset + 26) + zip.readUInt16LE(localHeaderOffset + 28);
    if (dataStart + compressedSize > zip.length) return undefined;
    entries.push({ name, method, compressedSize, size, dataStart });
  }
  return entries;
}

/** One file of a ZIP, unpacked: undefined if it claims more than `max` bytes or unpacks to more than it claims. */
function unpack(zip: Buffer, entry: ZipEntry, max: number): Buffer | undefined {
  if (entry.size > max) return undefined;
  const packed = zip.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
  if (entry.method === 0) return packed.length === entry.size ? packed : undefined;
  if (entry.method !== 8) return undefined;
  try {
    const data = inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.size) });
    return data.length === entry.size ? data : undefined;
  } catch {
    return undefined; // more than declared (RangeError), or not deflate data
  }
}

/** The declared unpacked size of all of a ZIP's files, or undefined when it isn't a ZIP or is over the xlsx limit. */
function unpackedSize(zip: Buffer): number | undefined {
  const entries = zipEntries(zip);
  const total = entries?.reduce((sum, e) => sum + e.size, 0);
  return total !== undefined && total <= MAX_XLSX_UNPACKED_BYTES ? total : undefined;
}

/** Whether every file of a ZIP unpacks to what it declares, and all of them together stay within `max` bytes. */
function unpacksWithin(zip: Buffer, max: number): boolean {
  const entries = zipEntries(zip);
  if (!entries || entries.reduce((sum, e) => sum + e.size, 0) > max) return false;
  return entries.every((e) => unpack(zip, e, max) !== undefined);
}

// ---------------------------------------------------------------------------------------------------------------------
// Word XML, walked once from start to end: each tag is found with indexOf from where the last one ended, so the time is
// linear in the document whatever its tags look like (regexes over unclosed tags took quadratic time).

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g, (m, ent: string) => {
    if (!ent.startsWith("#")) return ENTITY[ent];
    const code = ent[1] === "x" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

/** The visible text of word/document.xml: one line per paragraph, one tab-separated line per table row. */
function wordText(xml: string): string {
  const lines: string[] = [];
  let length = 0;
  let paragraphDepth = 0; // text boxes nest paragraphs inside paragraphs; their text joins the outer one
  let runDepth = 0;
  let inText = false;
  let paragraph: string[] = [];
  let tableDepth = 0; // a nested table's text goes into the outer table's cell
  let row: string[] | undefined;
  let cell: string[] | undefined;

  const addLine = (line: string) => {
    lines.push(line);
    length += line.length + 1;
  };
  const endParagraph = () => {
    const text = decodeXml(paragraph.join("")).trim();
    paragraph = [];
    if (!text) return;
    if (cell) cell.push(text);
    else if (!tableDepth) addLine(text);
  };

  let at = 0;
  // Stops once there's more than Claude would get anyway.
  while (at < xml.length && length <= MAX_ATTACHMENT_CHARS) {
    const open = xml.indexOf("<", at);
    if (open < 0) break;
    if (inText && paragraphDepth > 0 && open > at) paragraph.push(xml.slice(at, open));
    if (xml.startsWith("<!--", open)) {
      const end = xml.indexOf("-->", open + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    const close = xml.indexOf(">", open + 1);
    if (close < 0) break;
    at = close + 1;
    const tag = xml.slice(open + 1, close);
    if (tag.startsWith("?") || tag.startsWith("!")) continue;
    const closing = tag.startsWith("/");
    const selfClosing = tag.endsWith("/");
    const name = /^\/?([^\s/>]+)/.exec(tag)?.[1] ?? "";

    switch (name) {
      case "w:p":
        if (selfClosing) break;
        if (closing) {
          if (paragraphDepth > 0 && --paragraphDepth === 0) endParagraph();
        } else paragraphDepth++;
        break;
      case "w:r":
        if (!selfClosing) runDepth = Math.max(0, runDepth + (closing ? -1 : 1));
        break;
      case "w:t":
        inText = !closing && !selfClosing;
        break;
      case "w:tab":
        if (runDepth > 0 && paragraphDepth > 0) paragraph.push("\t"); // outside a run it's a tab stop, not a tab
        break;
      case "w:br":
      case "w:cr":
        if (runDepth > 0 && paragraphDepth > 0) paragraph.push("\n");
        break;
      case "w:tbl":
        if (!selfClosing) tableDepth = Math.max(0, tableDepth + (closing ? -1 : 1));
        break;
      case "w:tr":
        if (tableDepth !== 1 || selfClosing) break;
        if (!closing) row = [];
        else if (row) {
          if (row.some(Boolean)) addLine(row.join("\t"));
          row = undefined;
        }
        break;
      case "w:tc":
        if (tableDepth !== 1 || selfClosing) break;
        if (!closing) cell = [];
        else if (cell) {
          row?.push(cell.join(" ").replace(/[\t\r\n]+/g, " "));
          cell = undefined;
        }
        break;
    }
  }
  return lines.join("\n");
}
