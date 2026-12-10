import { randomBytes } from "node:crypto";
import type { BetaToolUnion } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { z } from "zod";
import { config } from "./config.js";
import { db } from "./db.js";
import { clip as cutText } from "./format.js";
import { askConfirmation } from "./confirm.js";
import { google, googleAccount, googleAllowed, SCOPES, type Scope } from "./google.js";
import { loadImage } from "./images.js";
import { newTurn, typedByPerson, type TurnInfo } from "./turn.js";
import type { ChatContext, Outbox } from "./types.js";

// What Friday can do in someone's own Google apps. Everything runs straight away, without a confirmation code, with
// one exception: mail and invitations to someone the person didn't choose themselves (see `mails`) wait for a code,
// since an email or a file Claude read could have put the address there. A tool that changes something sends the
// person what was done once it ran, built here from Google's answer or the real input (never Claude's words), so they
// can see at once if mail or a file talked Claude into something they didn't ask for.

const MAX_CHARS = 20_000;
/** How much of a plain text file in Drive is downloaded. */
const READ_BYTES = 256 * 1024;

const CALENDAR = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const TASKS = "https://tasks.googleapis.com/tasks/v1/lists/@default/tasks";
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const DOCS = "https://docs.googleapis.com/v1/documents";
const SLIDES = "https://slides.googleapis.com/v1/presentations";
const FORMS = "https://forms.googleapis.com/v1/forms";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const PEOPLE = "https://people.googleapis.com/v1";
const YOUTUBE = "https://www.googleapis.com/youtube/v3";

type Context = { number: string; chatId: string };

/** A change made: the line for Claude, and what the person is sent, built from Google's answer. */
type Done = { result: string; details: string };

/** Whom an email or invitation goes to, and what the person sees if it must wait for their code. */
type Mailing = { to: string[]; summary: string; replyingTo?: Sender };

type App<S extends z.ZodObject = z.ZodObject> = {
  name: string;
  description: string;
  scope: Scope;
  schema: S;
  /** On tools that change something and return a plain string: what was done, from the input, sent to the person. */
  preview?: (input: z.infer<S>) => string;
  /** On tools that email people (mail, invitations): who gets it. Someone the person didn't choose needs their code. */
  mails?: (input: z.infer<S>, ctx: Context) => Promise<Mailing>;
  run: (input: z.infer<S>, ctx: Context) => Promise<string | Done>;
};
const app = <S extends z.ZodObject>(t: App<S>) => t as unknown as App;

const clip = (text: string) => (text.length > MAX_CHARS ? `${cutText(text, MAX_CHARS)}\n[…cut, ${text.length} characters in all]` : text);
const line = (text: string) => text.replace(/[\r\n]+/g, " ").trim();
const list = (rows: string[], none: string) => (rows.length ? clip(rows.join("\n")) : none);
/** Tells Claude a list stopped at Google's page size, so it doesn't report it as everything. */
const cut = (more: unknown, note: string) => (more ? `\n[${note}]` : "");
const base64url = (text: string | Buffer) => Buffer.from(text).toString("base64url");

// --- Who may get mail without a code -------------------------------------------------------------------------------

type Sender = { address: string; name: string };

// Addresses google_contacts_search gave each person lately, by number: picked from their own contacts, so mail to them
// needs no code. Only in memory, and only for a while.
const FOUND_MINUTES = 30;
const found = new Map<string, Map<string, number>>();

function rememberFound(number: string, addresses: string[], now = Date.now()): void {
  const mine = found.get(number) ?? new Map<string, number>();
  for (const [address, at] of mine) if (now - at > FOUND_MINUTES * 60_000) mine.delete(address);
  for (const address of addresses) mine.set(address.toLowerCase(), now);
  found.set(number, mine);
}

const foundLately = (number: string, address: string, now = Date.now()) => now - (found.get(number)?.get(address) ?? -Infinity) <= FOUND_MINUTES * 60_000;

/** "Budi Santoso <budi@contoh.id>" or a bare address. */
function parseSender(from: string): Sender | undefined {
  const address = (/<([^<>\s]+@[^<>\s]+)>/.exec(from)?.[1] ?? from.trim()).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(address)) return undefined;
  return { address, name: from.replace(/<[^>]*>/, "").replace(/["']/g, "").trim() };
}

// A sender picks their own display name and address, so one made of the words people use to ask for a reply ("Tolong
// Balas", balas@…) would count as named in any such request. Those words never name anyone, and a name longer than a
// real one isn't looked at.
const REQUEST_WORDS = new Set(
  ("balas balasan balaskan jawab jawaban kirim kirimkan email emailnya mail surat pesan tolong mohon minta bilang dari untuk kepada yang dan ini itu " +
    "tadi sudah saja dong reply answer send mail message please from the and that this with for you your info admin noreply").split(" "),
);
const NAME_WORDS = 5;

/** Whether the person's message names the sender: a word of their name, or of the address before the @. */
function namesSender(turn: TurnInfo, sender: Sender): boolean {
  const local = sender.address.split("@")[0];
  const name = sender.name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const words = [...(name.length <= NAME_WORDS ? name : []), ...local.split(/[._+-]+/), local];
  return words.some((word) => word.length >= 3 && !/^\d+$/.test(word) && !REQUEST_WORDS.has(word.toLowerCase()) && typedByPerson(turn, word));
}

/**
 * The addresses the person didn't choose themselves: not typed in this message, not their own Google address, not
 * found with google_contacts_search lately, and not (for a reply) the sender they named.
 */
function unchosen(mailing: Mailing, number: string, turn: TurnInfo): string[] {
  const own = googleAccount(number)?.email.toLowerCase();
  return mailing.to.filter((to) => {
    const address = to.toLowerCase();
    if (address === own || typedByPerson(turn, to) || foundLately(number, address)) return false;
    return !(mailing.replyingTo?.address === address && namesSender(turn, mailing.replyingTo));
  });
}

// --- Calendar ------------------------------------------------------------------------------------------------------

type Time = { dateTime?: string; date?: string };
type Event = { id: string; summary?: string; start?: Time; end?: Time; location?: string; hangoutLink?: string; htmlLink?: string; attendees?: { email: string }[] };
const describeEvent = (e: Event) =>
  `- ${e.id}: ${e.summary ?? "(no title)"} | ${e.start?.dateTime ?? e.start?.date} to ${e.end?.dateTime ?? e.end?.date}${e.location ? ` | ${e.location}` : ""}${e.hangoutLink ? ` | ${e.hangoutLink}` : ""}`;
const when = (value: string) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? { date: value } : { dateTime: value, timeZone: config.TIMEZONE });
const timeOf = (t?: Time) => t?.dateTime ?? t?.date ?? "?";

/** An event as Google has it, for the person: title, time, place, who's invited. */
const eventDetails = (verb: string, e: Event) =>
  [`${verb}: *${line(e.summary ?? "(tanpa judul)")}*`, `${timeOf(e.start)} s/d ${timeOf(e.end)}`, e.location && `Lokasi: ${line(e.location)}`, e.attendees?.length && `Undang: ${e.attendees.map((a) => a.email).join(", ")}`]
    .filter(Boolean)
    .join("\n");

const eventFields = {
  title: z.string().min(1),
  start: z.string().describe('Local "2026-11-03T10:00:00", or "2026-11-03" for all day.'),
  end: z.string().describe('Same format as start. For all day, the day after the last one.'),
  location: z.string().optional(),
  description: z.string().optional(),
  attendees: z
    .array(z.email())
    .optional()
    .describe(
      "Google emails them an invitation. Goes at once to addresses the person typed, their own, or ones google_contacts_search just found; for any other, Friday first sends the person the details and a code, and the invitation goes only once they reply with it.",
    ),
};
const eventBody = (i: { title?: string; start?: string; end?: string; location?: string; description?: string; attendees?: string[] }) => ({
  ...(i.title !== undefined && { summary: i.title }),
  ...(i.start !== undefined && { start: when(i.start) }),
  ...(i.end !== undefined && { end: when(i.end) }),
  ...(i.location !== undefined && { location: i.location }),
  ...(i.description !== undefined && { description: i.description }),
  ...(i.attendees && { attendees: i.attendees.map((email) => ({ email })) }),
});

const CALENDAR_TOOLS = [
  app({
    name: "google_calendar_events",
    description: "List events on this person's own calendar, optionally matching words. Defaults to the next 7 days.",
    scope: SCOPES.calendar,
    schema: z.object({
      from: z.string().optional().describe('RFC 3339 with offset, e.g. "2026-11-03T00:00:00+07:00". Default: now.'),
      to: z.string().optional().describe("Same format. Default: 7 days after `from`."),
      search: z.string().optional(),
    }),
    async run({ from, to, search }, { number }) {
      const start = from ? new Date(from) : new Date();
      const end = to ?? new Date(start.getTime() + 7 * 86_400_000).toISOString();
      const { items = [], nextPageToken } = await google<{ items?: Event[]; nextPageToken?: string }>(number, CALENDAR, {
        query: { timeMin: start.toISOString(), timeMax: new Date(end).toISOString(), q: search, singleEvents: true, orderBy: "startTime", maxResults: 50 },
      });
      return list(items.map(describeEvent), "No events in that period.") + cut(nextPageToken, "Only the first 50 events: there are more in this period. Ask for a shorter one.");
    },
  }),
  app({
    name: "google_calendar_add",
    description: "Add a new event on this person's calendar, with an optional Google Meet link.",
    scope: SCOPES.calendar,
    schema: z.object({ ...eventFields, meet: z.boolean().optional().describe("Add a Google Meet link.") }),
    mails: async (i) => ({
      to: i.attendees ?? [],
      summary: [`Tambah acara: *${line(i.title)}*`, `${i.start} s/d ${i.end}`, i.location && `Lokasi: ${line(i.location)}`, `Undang: ${i.attendees?.join(", ")}`].filter(Boolean).join("\n"),
    }),
    async run(i, { number }) {
      const conference = i.meet ? { conferenceData: { createRequest: { requestId: randomBytes(8).toString("hex"), conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {};
      const event = await google<Event>(number, CALENDAR, {
        method: "POST",
        query: { conferenceDataVersion: i.meet ? 1 : undefined, sendUpdates: i.attendees?.length ? "all" : undefined },
        json: { ...eventBody(i), ...conference },
      });
      return { result: `Acara dibuat: ${event.summary}${event.hangoutLink ? `\nMeet: ${event.hangoutLink}` : ""}`, details: eventDetails("Tambah acara", event) };
    },
  }),
  app({
    name: "google_calendar_change",
    description: "Change an event (get its id from google_calendar_events). Only pass what changes; attendees replaces the whole list.",
    scope: SCOPES.calendar,
    schema: z.object({ event_id: z.string(), ...z.object(eventFields).partial().shape }),
    // Only people not on the event yet are new to it: the others were invited before.
    async mails({ event_id, ...i }, { number }) {
      if (!i.attendees?.length) return { to: [], summary: "" };
      const event = await google<Event>(number, `${CALENDAR}/${encodeURIComponent(event_id)}`);
      const invited = new Set(event.attendees?.map((a) => a.email.toLowerCase()));
      const changes = [i.title && `Judul baru: ${line(i.title)}`, i.start && `Mulai: ${i.start}`, i.end && `Selesai: ${i.end}`, i.location && `Lokasi: ${line(i.location)}`, `Undang: ${i.attendees.join(", ")}`];
      return { to: i.attendees.filter((a) => !invited.has(a.toLowerCase())), summary: [eventDetails("Ubah acara", { ...event, attendees: undefined }), ...changes].filter(Boolean).join("\n") };
    },
    async run({ event_id, ...i }, { number }) {
      const event = await google<Event>(number, `${CALENDAR}/${encodeURIComponent(event_id)}`, { method: "PATCH", query: { sendUpdates: i.attendees?.length ? "all" : undefined }, json: eventBody(i) });
      return { result: `Acara diubah: ${event.summary}`, details: eventDetails("Acara sekarang", event) };
    },
  }),
  app({
    name: "google_calendar_delete",
    description: "Delete an event.",
    scope: SCOPES.calendar,
    schema: z.object({ event_id: z.string() }),
    async run({ event_id }, { number }) {
      // Looked up first, so the person is told which event really went.
      const url = `${CALENDAR}/${encodeURIComponent(event_id)}`;
      const event = await google<Event>(number, url);
      await google(number, url, { method: "DELETE" });
      return { result: `Acara dihapus: ${event.summary ?? "(tanpa judul)"}`, details: eventDetails("Hapus acara", { ...event, attendees: undefined }) };
    },
  }),
];

// --- Tasks ---------------------------------------------------------------------------------------------------------

const TASK_TOOLS = [
  app({
    name: "google_tasks_list",
    description: "List this person's open Google Tasks.",
    scope: SCOPES.tasks,
    schema: z.object({}),
    async run(_i, { number }) {
      const { items = [], nextPageToken } = await google<{ items?: { id: string; title: string; due?: string; notes?: string }[]; nextPageToken?: string }>(number, TASKS, { query: { showCompleted: false, maxResults: 100 } });
      const rows = items.map((t) => `- ${t.id}: ${t.title}${t.due ? ` (due ${t.due.slice(0, 10)})` : ""}${t.notes ? ` | ${t.notes}` : ""}`);
      return list(rows, "No open tasks.") + cut(nextPageToken, "Only the first 100 open tasks: there are more.");
    },
  }),
  app({
    name: "google_tasks_add",
    description: "Add a task.",
    scope: SCOPES.tasks,
    schema: z.object({ title: z.string().min(1), notes: z.string().optional(), due: z.string().optional().describe('A date, "2026-11-03".') }),
    preview: (i) => [`Tambah tugas: *${line(i.title)}*`, i.due && `Tenggat: ${i.due}`].filter(Boolean).join("\n"),
    async run({ title, notes, due }, { number }) {
      await google(number, TASKS, { method: "POST", json: { title, notes, due: due && `${due}T00:00:00.000Z` } });
      return `Tugas ditambahkan: ${title}`;
    },
  }),
  app({
    name: "google_tasks_done",
    description: "Mark a task as done.",
    scope: SCOPES.tasks,
    schema: z.object({ task_id: z.string() }),
    async run({ task_id }, { number }) {
      const task = await google<{ title?: string }>(number, `${TASKS}/${encodeURIComponent(task_id)}`, { method: "PATCH", json: { status: "completed" } });
      const title = task?.title || "(tanpa judul)";
      return { result: `Tugas selesai: ${title}`, details: `Tandai selesai: *${line(title)}*` };
    },
  }),
];

// --- Contacts ------------------------------------------------------------------------------------------------------

const CONTACT_TOOLS = [
  app({
    name: "google_contacts_search",
    description: "Find people in this person's Google Contacts, e.g. for an email address. Mail and invitations to an address found here go out without a confirmation code.",
    scope: SCOPES.contacts,
    schema: z.object({ query: z.string().min(1) }),
    async run({ query }, { number }) {
      const { results = [] } = await google<{ results?: { person: { names?: { displayName: string }[]; emailAddresses?: { value: string }[]; phoneNumbers?: { value: string }[] } }[] }>(
        number,
        `${PEOPLE}/people:searchContacts`,
        { query: { query, readMask: "names,emailAddresses,phoneNumbers", pageSize: 10 } },
      );
      rememberFound(number, results.flatMap(({ person }) => person.emailAddresses?.map((e) => e.value) ?? []));
      return list(
        results.map(({ person: p }) => `- ${p.names?.[0]?.displayName ?? "(no name)"} | ${p.emailAddresses?.map((e) => e.value).join(", ") ?? ""} | ${p.phoneNumbers?.map((n) => n.value).join(", ") ?? ""}`),
        "No matching contacts.",
      );
    },
  }),
];

// --- Drive, Docs, Sheets, Slides -----------------------------------------------------------------------------------

const EXPORTS: Record<string, string> = {
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "text/plain",
};

async function upload(number: string, metadata: Record<string, unknown>, data: Buffer | string, mimetype: string): Promise<{ id: string; webViewLink?: string; name?: string }> {
  const boundary = `friday${randomBytes(8).toString("hex")}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mimetype}\r\n\r\n`),
    Buffer.from(data),
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  return google(number, UPLOAD, { method: "POST", query: { uploadType: "multipart", fields: "id,name,webViewLink" }, body, contentType: `multipart/related; boundary=${boundary}` });
}

const DRIVE_TOOLS = [
  app({
    name: "google_drive_search",
    description: "Find files in this person's Google Drive, including Docs, Sheets and Slides, by words in the name or content.",
    scope: SCOPES.driveRead,
    schema: z.object({ words: z.string().min(1) }),
    async run({ words }, { number }) {
      const { files = [], nextPageToken } = await google<{ files?: { id: string; name: string; mimeType: string; modifiedTime: string; webViewLink?: string }[]; nextPageToken?: string }>(number, DRIVE, {
        query: { q: `fullText contains '${words.replace(/['\\]/g, "\\$&")}' and trashed = false`, pageSize: 15, fields: "nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink)" },
      });
      const rows = files.map((f) => `- ${f.id}: ${f.name} (${f.mimeType}, ${f.modifiedTime.slice(0, 10)}) ${f.webViewLink ?? ""}`);
      return list(rows, "No matching files.") + cut(nextPageToken, "Only the first 15 matches: there are more. More specific words narrow it down.");
    },
  }),
  app({
    name: "google_drive_read",
    description: "Read a Drive file as text: Docs, Slides, Sheets (first sheet, as CSV), or plain text files (only the start of a big one). PDFs and images can't be read this way; ask the person to send them in the chat.",
    scope: SCOPES.driveRead,
    schema: z.object({ file_id: z.string() }),
    async run({ file_id }, { number }) {
      const url = `${DRIVE}/${encodeURIComponent(file_id)}`;
      const file = await google<{ name: string; mimeType: string; size?: string }>(number, url, { query: { fields: "name,mimeType,size" } });
      const type = EXPORTS[file.mimeType];
      if (type) return clip(await google<string>(number, `${url}/export`, { query: { mimeType: type }, text: true }));
      if (!/^text\/|json|xml|csv/.test(file.mimeType)) return `${file.name} is ${file.mimeType}, which can't be read as text here.`;
      // Only the start: a log or a data dump can be gigabytes, and Claude sees MAX_CHARS of it at most anyway.
      const text = await google<string>(number, url, { query: { alt: "media" }, text: true, headers: { Range: `bytes=0-${READ_BYTES - 1}` } });
      const size = Number(file.size ?? 0);
      return clip(text) + cut(size > READ_BYTES, `${file.name} is ${Math.round(size / 1024)} KB; only its first ${READ_BYTES / 1024} KB were read.`);
    },
  }),
  app({
    name: "google_drive_save_photo",
    description: 'Save a photo from this chat to Drive, using its image number (photos appear as "[image #12]").',
    scope: SCOPES.driveFile,
    schema: z.object({ image_number: z.number().int(), file_name: z.string().min(1) }),
    preview: (i) => `Simpan foto #${i.image_number} ke Drive sebagai *${line(i.file_name)}*`,
    async run({ image_number, file_name }, { number, chatId }) {
      const image = loadImage(image_number, chatId);
      if (!image) throw new Error(`No image #${image_number} in this chat (old ones get removed).`);
      const file = await upload(number, { name: file_name }, image.data, image.mimetype);
      return `Foto tersimpan di Drive: ${file.webViewLink ?? file_name}`;
    },
  }),
  app({
    name: "google_docs_create",
    description: "Create a Google Doc from plain text.",
    scope: SCOPES.driveFile,
    schema: z.object({ title: z.string().min(1), text: z.string().min(1) }),
    preview: (i) => `Buat Google Doc: *${line(i.title)}*\n${i.text.length} karakter`,
    async run({ title, text }, { number }) {
      const file = await upload(number, { name: title, mimeType: "application/vnd.google-apps.document" }, text, "text/plain; charset=UTF-8");
      return `Google Doc dibuat: ${file.webViewLink ?? title}`;
    },
  }),
  app({
    name: "google_docs_append",
    description: "Add text to the end of an existing Google Doc.",
    scope: SCOPES.docs,
    schema: z.object({ document_id: z.string(), text: z.string().min(1) }),
    async run({ document_id, text }, { number }) {
      const url = `${DOCS}/${encodeURIComponent(document_id)}`;
      const doc = await google<{ title?: string; body: { content: { endIndex?: number }[] } }>(number, url, { query: { fields: "title,body(content(endIndex))" } });
      const index = (doc.body.content.at(-1)?.endIndex ?? 2) - 1;
      await google(number, `${url}:batchUpdate`, { method: "POST", json: { requests: [{ insertText: { location: { index }, text: `\n${text}` } }] } });
      const title = doc.title || "(tanpa judul)";
      return { result: `Teks ditambahkan ke ${title}.`, details: `Tambah teks ke *${line(title)}*:\n${cutText(text, 300)}` };
    },
  }),
  app({
    name: "google_sheets_create",
    description: "Create a Google Sheet with rows of values. The first row is usually headers.",
    scope: SCOPES.sheets,
    schema: z.object({ title: z.string().min(1), rows: z.array(z.array(z.union([z.string(), z.number()]))).min(1) }),
    preview: (i) => `Buat Google Sheet: *${line(i.title)}*\n${i.rows.length} baris`,
    async run({ title, rows }, { number }) {
      const sheet = await google<{ spreadsheetId: string; spreadsheetUrl: string; sheets: { properties: { title: string } }[] }>(number, SHEETS, { method: "POST", json: { properties: { title } } });
      const range = encodeURIComponent(sheet.sheets[0].properties.title);
      await google(number, `${SHEETS}/${sheet.spreadsheetId}/values/${range}`, { method: "PUT", query: { valueInputOption: "RAW" }, json: { values: rows } });
      return `Google Sheet dibuat: ${sheet.spreadsheetUrl}`;
    },
  }),
  app({
    name: "google_sheets_read",
    description: "Read cells from a Google Sheet.",
    scope: SCOPES.sheets,
    schema: z.object({ spreadsheet_id: z.string(), range: z.string().describe('e.g. "Sheet1!A1:D50".') }),
    async run({ spreadsheet_id, range }, { number }) {
      const { values = [] } = await google<{ values?: unknown[][] }>(number, `${SHEETS}/${encodeURIComponent(spreadsheet_id)}/values/${encodeURIComponent(range)}`);
      return list(values.map((row) => row.join(" | ")), "That range is empty.");
    },
  }),
  app({
    name: "google_sheets_add_rows",
    description: "Add rows after the last row of a Google Sheet.",
    scope: SCOPES.sheets,
    schema: z.object({ spreadsheet_id: z.string(), sheet_name: z.string().describe("The tab, e.g. Sheet1."), rows: z.array(z.array(z.union([z.string(), z.number()]))).min(1) }),
    async run({ spreadsheet_id, sheet_name, rows }, { number }) {
      const url = `${SHEETS}/${encodeURIComponent(spreadsheet_id)}`;
      // The file's own title and the cells Google wrote, so the person sees which sheet really changed.
      const sheet = await google<{ properties?: { title?: string } }>(number, url, { query: { fields: "properties.title" } });
      const added = await google<{ updates?: { updatedRange?: string; updatedRows?: number } }>(number, `${url}/values/${encodeURIComponent(sheet_name)}:append`, { method: "POST", query: { valueInputOption: "RAW" }, json: { values: rows } });
      const title = sheet?.properties?.title || "(tanpa judul)";
      const count = added?.updates?.updatedRows ?? rows.length;
      return {
        result: `${count} baris ditambahkan ke ${title}.`,
        details: `Tambah ${count} baris ke *${line(title)}* (${line(added?.updates?.updatedRange ?? sheet_name)}):\n${rows.slice(0, 5).map((r) => r.join(" | ")).join("\n")}`,
      };
    },
  }),
  app({
    name: "google_slides_create",
    description: "Create a Google Slides deck: each slide has a title and body text.",
    scope: SCOPES.slides,
    schema: z.object({ title: z.string().min(1), slides: z.array(z.object({ title: z.string(), body: z.string() })).min(1).max(30) }),
    preview: (i) => `Buat Google Slides: *${line(i.title)}*\n${i.slides.length} slide`,
    async run({ title, slides }, { number }) {
      const deck = await google<{ presentationId: string; slides: { objectId: string }[] }>(number, SLIDES, { method: "POST", json: { title } });
      const requests = slides.flatMap((slide, n) => [
        { createSlide: { objectId: `slide${n}`, slideLayoutReference: { predefinedLayout: "TITLE_AND_BODY" }, placeholderIdMappings: [{ layoutPlaceholder: { type: "TITLE" }, objectId: `title${n}` }, { layoutPlaceholder: { type: "BODY" }, objectId: `body${n}` }] } },
        { insertText: { objectId: `title${n}`, text: slide.title } },
        { insertText: { objectId: `body${n}`, text: slide.body } },
      ]);
      await google(number, `${SLIDES}/${deck.presentationId}:batchUpdate`, { method: "POST", json: { requests: [...requests, ...deck.slides.map((s) => ({ deleteObject: { objectId: s.objectId } }))] } });
      return `Google Slides dibuat: https://docs.google.com/presentation/d/${deck.presentationId}/edit`;
    },
  }),
];

// --- Forms ---------------------------------------------------------------------------------------------------------

const FORM_TOOLS = [
  app({
    name: "google_forms_create",
    description: "Create a Google Form, for sign-ups or surveys. Returns the link to share.",
    scope: SCOPES.forms,
    schema: z.object({
      title: z.string().min(1),
      questions: z.array(z.object({ question: z.string().min(1), choices: z.array(z.string()).optional().describe("Multiple choice. Leave out for a free-text answer."), required: z.boolean().optional() })).min(1).max(50),
    }),
    preview: (i) => `Buat Google Form: *${line(i.title)}*\n${i.questions.map((q, n) => `${n + 1}. ${line(q.question)}`).join("\n")}`,
    async run({ title, questions }, { number }) {
      const form = await google<{ formId: string; responderUri: string }>(number, FORMS, { method: "POST", json: { info: { title } } });
      const requests = questions.map((q, index) => ({
        createItem: {
          location: { index },
          item: {
            title: q.question,
            questionItem: {
              question: { required: q.required ?? false, ...(q.choices?.length ? { choiceQuestion: { type: "RADIO", options: q.choices.map((value) => ({ value })) } } : { textQuestion: {} }) },
            },
          },
        },
      }));
      await google(number, `${FORMS}/${form.formId}:batchUpdate`, { method: "POST", json: { requests } });
      await google(number, `${FORMS}/${form.formId}:setPublishSettings`, { method: "POST", json: { publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true } } } });
      return `Google Form dibuat (form id ${form.formId}): ${form.responderUri}`;
    },
  }),
  app({
    name: "google_forms_responses",
    description: "Read the answers to a Google Form.",
    scope: SCOPES.formResponses,
    schema: z.object({ form_id: z.string() }),
    async run({ form_id }, { number }) {
      const id = encodeURIComponent(form_id);
      const form = await google<{ items?: { title?: string; questionItem?: { question: { questionId: string } } }[] }>(number, `${FORMS}/${id}`);
      const titles = new Map(form.items?.map((i) => [i.questionItem?.question.questionId, i.title]));
      const { responses = [] } = await google<{ responses?: { lastSubmittedTime: string; answers?: Record<string, { textAnswers?: { answers?: { value: string }[] } }> }[] }>(number, `${FORMS}/${id}/responses`);
      const rows = responses.map((r) => {
        const answers = Object.entries(r.answers ?? {}).map(([q, a]) => `${titles.get(q) ?? q}: ${a.textAnswers?.answers?.map((v) => v.value).join(", ") ?? ""}`);
        return `- ${r.lastSubmittedTime.slice(0, 16)}: ${answers.join(" | ")}`;
      });
      return list(rows, "No responses yet.");
    },
  }),
];

// --- Gmail ---------------------------------------------------------------------------------------------------------

type Part = { mimeType?: string; body?: { data?: string }; parts?: Part[]; headers?: { name: string; value: string }[] };
type Mail = { id: string; threadId: string; snippet?: string; payload?: Part };
const header = (mail: Mail, name: string) => mail.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

function mailText(part: Part | undefined, type: string): string | undefined {
  if (!part) return undefined;
  if (part.mimeType === type && part.body?.data) return Buffer.from(part.body.data, "base64url").toString("utf8");
  for (const child of part.parts ?? []) {
    const text = mailText(child, type);
    if (text) return text;
  }
  return undefined;
}
const stripHtml = (html: string) => html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

/** An RFC 2822 message, base64url encoded for Gmail. `line` keeps a crafted address or subject from adding headers. */
function rawMail(i: { to: string; subject: string; body: string }, extra: string[] = []): string {
  const subject = `=?UTF-8?B?${Buffer.from(line(i.subject)).toString("base64")}?=`;
  return base64url([`To: ${line(i.to)}`, `Subject: ${subject}`, "MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", ...extra, "", Buffer.from(i.body).toString("base64")].join("\r\n"));
}

/** The headers that thread an answer to mail `id`, and who sent that mail. */
async function replyHeaders(number: string, id: string | undefined): Promise<{ extra: string[]; threadId?: string; sender?: Sender }> {
  if (!id) return { extra: [] };
  // Written out: the query helper can't repeat metadataHeaders.
  const mail = await google<Mail>(number, `${GMAIL}/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=From`);
  const messageId = line(header(mail, "Message-ID"));
  return { extra: [`In-Reply-To: ${messageId}`, `References: ${messageId}`], threadId: mail.threadId, sender: parseSender(header(mail, "From")) };
}

const mailFields = { to: z.email(), subject: z.string().min(1), body: z.string().min(1), reply_to_id: z.string().optional().describe("The message id, when this answers an email.") };
const mailPreview = (verb: string) => (i: { to: string; subject: string; body: string }) => `${verb} ke: *${line(i.to)}*\nSubjek: ${line(i.subject)}\n\n${cutText(i.body, 700)}${i.body.length > 700 ? "…" : ""}`;

const GMAIL_TOOLS = [
  app({
    name: "google_gmail_search",
    description: 'Search this person\'s Gmail with Gmail search words, e.g. "is:unread newer_than:2d" or "from:bank tagihan". Gives ids, senders, subjects and snippets.',
    scope: SCOPES.gmailRead,
    schema: z.object({ query: z.string().min(1), max: z.number().int().min(1).max(20).optional() }),
    async run({ query, max }, { number }) {
      const { messages = [] } = await google<{ messages?: { id: string }[] }>(number, `${GMAIL}/messages`, { query: { q: query, maxResults: max ?? 10 } });
      const mails = await Promise.all(
        messages.map(async ({ id }) => {
          const mail = await google<Mail>(number, `${GMAIL}/messages/${id}`, { query: { format: "metadata", fields: "snippet,payload(headers)" } });
          return { id, from: header(mail, "From"), subject: header(mail, "Subject"), snippet: mail.snippet };
        }),
      );
      return list(mails.map((m) => `- ${m.id}: ${m.from} | ${m.subject} | ${m.snippet ?? ""}`), "No matching emails.");
    },
  }),
  app({
    name: "google_gmail_read",
    description: "Read one email in full.",
    scope: SCOPES.gmailRead,
    schema: z.object({ message_id: z.string() }),
    async run({ message_id }, { number }) {
      const mail = await google<Mail>(number, `${GMAIL}/messages/${encodeURIComponent(message_id)}`, { query: { format: "full" } });
      const html = mailText(mail.payload, "text/html");
      const body = mailText(mail.payload, "text/plain") ?? (html ? stripHtml(html) : mail.snippet ?? "");
      return clip(`From: ${header(mail, "From")}\nTo: ${header(mail, "To")}\nDate: ${header(mail, "Date")}\nSubject: ${header(mail, "Subject")}\n\n${body}`);
    },
  }),
  app({
    name: "google_gmail_draft",
    description: "Save an email as a draft in Gmail, for the person to review and send themselves.",
    scope: SCOPES.gmailCompose,
    schema: z.object(mailFields),
    preview: mailPreview("Simpan draf email"),
    async run({ reply_to_id, ...mail }, { number }) {
      const { extra, threadId } = await replyHeaders(number, reply_to_id);
      await google(number, `${GMAIL}/drafts`, { method: "POST", json: { message: { raw: rawMail(mail, extra), threadId } } });
      return `Draf email ke ${mail.to} tersimpan di Gmail.`;
    },
  }),
  app({
    name: "google_gmail_send",
    description:
      "Send an email from this person's Gmail, only when they asked to send it. It goes at once to an address they typed in their message, their own, " +
      "one google_contacts_search just found, or (answering with reply_to_id) the sender they named. For any other address Friday first sends them the " +
      "mail and a code, and it leaves only once they reply with that code; google_gmail_draft never needs one.",
    scope: SCOPES.gmailSend,
    schema: z.object(mailFields),
    preview: mailPreview("Kirim email"),
    mails: async (i, { number }) => ({ to: [i.to], summary: mailPreview("Kirim email")(i), replyingTo: (await replyHeaders(number, i.reply_to_id)).sender }),
    async run({ reply_to_id, ...mail }, { number }) {
      const { extra, threadId } = await replyHeaders(number, reply_to_id);
      await google(number, `${GMAIL}/messages/send`, { method: "POST", json: { raw: rawMail(mail, extra), threadId } });
      return `Email terkirim ke ${mail.to}.`;
    },
  }),
];

// --- YouTube -------------------------------------------------------------------------------------------------------

const YOUTUBE_TOOLS = [
  app({
    name: "google_youtube_search",
    description: "Search YouTube videos. Gives titles, channels and links, not what's said in them. Uses a small daily quota, so prefer one search.",
    scope: SCOPES.youtube,
    schema: z.object({ query: z.string().min(1) }),
    async run({ query }, { number }) {
      const { items = [] } = await google<{ items?: { id: { videoId: string }; snippet: { title: string; channelTitle: string; publishedAt: string } }[] }>(number, `${YOUTUBE}/search`, { grant: "youtube", query: { part: "snippet", type: "video", q: query, maxResults: 5 } });
      return list(items.map((v) => `- ${v.snippet.title} | ${v.snippet.channelTitle} | ${v.snippet.publishedAt.slice(0, 10)} | https://youtu.be/${v.id.videoId}`), "No videos found.");
    },
  }),
  app({
    name: "google_youtube_subscriptions",
    description: "List the YouTube channels this person subscribes to.",
    scope: SCOPES.youtube,
    schema: z.object({}),
    async run(_i, { number }) {
      const { items = [], nextPageToken, pageInfo } = await google<{ items?: { snippet: { title: string } }[]; nextPageToken?: string; pageInfo?: { totalResults?: number } }>(number, `${YOUTUBE}/subscriptions`, {
        grant: "youtube",
        query: { part: "snippet", mine: true, maxResults: 50 },
      });
      return list(items.map((c) => `- ${c.snippet.title}`), "No subscriptions.") + cut(nextPageToken, `Only the first 50 of ${pageInfo?.totalResults ?? "more"} subscriptions.`);
    },
  }),
];

const APPS = [...CALENDAR_TOOLS, ...TASK_TOOLS, ...CONTACT_TOOLS, ...DRIVE_TOOLS, ...FORM_TOOLS, ...GMAIL_TOOLS, ...YOUTUBE_TOOLS];

function jsonSchema(schema: z.ZodObject) {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return json as { type: "object"; [key: string]: unknown };
}

/** The tools for this chat: only in private, only once connected, and only for what the person allowed on Google's screen. */
export function googleTools(chat: ChatContext): BetaToolUnion[] {
  if (!googleAllowed(chat)) return [];
  const account = googleAccount(chat.sender.number);
  if (!account) return [];
  return APPS.filter((t) => account.scopes.includes(t.scope)).map((t) => ({ name: t.name, description: t.description, input_schema: jsonSchema(t.schema), eager_input_streaming: true }));
}

/** Runs a google_* tool. Returns undefined if `name` isn't one. */
export async function runGoogleTool(name: string, input: unknown, chat: ChatContext, outbox: Outbox, turn: TurnInfo = newTurn("")): Promise<string | undefined> {
  if (!name.startsWith("google_")) return undefined;
  if (!googleAllowed(chat)) throw new Error("Google isn't available in this chat. It works in the person's private chat.");
  const tool = APPS.find((t) => t.name === name);
  if (!tool) throw new Error(`No Google tool called ${name}.`);
  const parsed = tool.schema.parse(input);
  if (!googleAccount(chat.sender.number)?.scopes.includes(tool.scope)) throw new Error(tool.scope === SCOPES.youtube ? "YouTube isn't connected. Ask them to send /google youtube." : "This person didn't allow that Google app. They can send /google to connect again.");
  const ctx = { number: chat.sender.number, chatId: chat.chatId };
  const done = async () => {
    const out = await tool.run(parsed, ctx);
    if (typeof out === "string") return tool.preview ? { result: out, details: tool.preview(parsed) } : out;
    return out;
  };
  const mailing = tool.mails && (await tool.mails(parsed, ctx));
  const unsure = mailing ? unchosen(mailing, ctx.number, turn) : [];
  if (mailing && unsure.length) {
    // Nothing leaves until the person types the code, which text Claude read can't do for them.
    return askConfirmation(chat, outbox, {
      summary: `${mailing.summary}\n\nPenerima yang tidak kamu tulis sendiri: ${unsure.join(", ")}`,
      run: async () => {
        const out = await done();
        return typeof out === "string" ? out : `${out.result}\n\n${out.details}`;
      },
    });
  }
  const out = await done();
  if (typeof out === "string") return out;
  // Sent by code, not by Claude, so the person sees exactly what changed in their Google.
  await outbox.sendText(chat.chatId, `✅ ${out.result}\n\n${out.details}`);
  return `${out.result}\nThey were sent that, with the details, so don't repeat it; answer in one short line at most.`;
}
