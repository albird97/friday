// What one turn (one incoming message and everything Claude does to answer it) has been told, and by whom. Tools that
// act outside the chat use it to tell an action the person asked for from one that text written by someone else may
// have put Claude up to: an email, a web page, a buyer's chat, a forwarded message. In the normal case they run at
// once; otherwise they ask for a code the person types (src/confirm.ts).

export type TurnInfo = {
  /** Only what the person typed in this message: not attachments, quoted messages, notes or group context. */
  personText: string;
  /** True once text written by someone other than the person is part of the turn. */
  readOutside: boolean;
};

export function newTurn(personText: string, readOutside = false): TurnInfo {
  return { personText, readOutside };
}

const squash = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

/**
 * Whether the person typed `value` in this message themselves, ignoring case and spacing. A whole word or number must
 * match, so "Budi" isn't found in "Budiman". A value of only digits, "+", spaces and dashes (a phone number, a
 * quantity) is compared by its digits, so "+62 812-3456-7890" matches "6281234567890".
 */
export function typedByPerson(turn: TurnInfo, value: string): boolean {
  if (/^[\d+\s-]+$/.test(value)) return typedNumber(turn.personText, value.replace(/\D/g, ""));
  const wanted = squash(value);
  if (!wanted) return false;
  const text = squash(turn.personText);
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    const clearBefore = !isWordChar(wanted[0]) || !isWordChar(text[at - 1]);
    const clearAfter = !isWordChar(wanted.at(-1)) || !isWordChar(text[at + wanted.length]);
    if (clearBefore && clearAfter) return true;
  }
  return false;
}

/**
 * Whether `digits` is made of whole groups of digits the person wrote one after another, however they separated them
 * ("+62 812-3456-7890"), also when another number follows ("0812-3456-7890 5 orang"). Never part of a group.
 */
function typedNumber(text: string, digits: string): boolean {
  if (!digits) return false;
  for (const run of text.match(/(?<![\p{L}\p{N}])\+?\d[\d\s+-]*/gu) ?? []) {
    const groups = run.match(/\d+/g) ?? [];
    for (let i = 0; i < groups.length; i++) {
      let joined = "";
      for (let j = i; j < groups.length && joined.length < digits.length; j++) {
        joined += groups[j];
        if (joined === digits) return true;
      }
    }
  }
  return false;
}

/**
 * Tools whose results carry text written by outsiders (senders of email, web pages, form respondents, buyers), as
 * Friday's tool names and Claude Code's names for its own web tools. Not the person's own data such as Hevy, Spotify,
 * Smart Life, markets, reminders or memories.
 *
 * onehub_query returns rows from anywhere in the business's database, buyers' notes included, so it counts. The panel's
 * own pages and the one record being worked on (onehub_panel_pages, onehub_panel_inspect) don't: they are the normal
 * first steps of every panel change, and counting them would put a code on all of them.
 */
export const OUTSIDE_READERS: ReadonlySet<string> = new Set([
  "web_search",
  "web_fetch",
  "WebSearch",
  "WebFetch",
  "google_gmail_read",
  "google_gmail_search",
  "google_drive_read",
  "google_drive_search",
  "google_calendar_events",
  "google_forms_responses",
  "google_sheets_read",
  "onehub_query",
]);

/** Whether a tool's result can carry outsiders' text; every Shopee tool reads buyers' orders and returns. */
export function readsOutside(toolName: string): boolean {
  return OUTSIDE_READERS.has(toolName) || toolName.startsWith("shopee_");
}
