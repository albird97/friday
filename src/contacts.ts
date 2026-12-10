import { config, type Contact } from "./config.js";
import { db } from "./db.js";
import { localDay } from "./time.js";

/** Contacts from ALLOWED_CONTACTS plus those the admin added over WhatsApp. */
export function allContacts(): Contact[] {
  const added = db.prepare("SELECT name, number FROM contacts ORDER BY added_at").all() as Contact[];
  const seen = new Set(config.contacts.map((c) => c.number));
  return [...config.contacts, ...added.filter((c) => !seen.has(c.number))];
}

export function contactByNumber(number: string): Contact | undefined {
  return allContacts().find((c) => c.number === number);
}

/** Look a contact up by name (case-insensitive) or phone number. */
export function findContact(nameOrNumber: string): Contact | undefined {
  const query = nameOrNumber.trim().toLowerCase();
  const digits = query.replace(/\D/g, "");
  return allContacts().find(
    (c) => c.name.toLowerCase() === query || (digits.length >= 8 && c.number === digits),
  );
}

export function isAdmin(number: string): boolean {
  return config.contacts[0]?.number === number;
}

export function addContact(name: string, number: string): Contact {
  const digits = number.replace(/\D/g, "");
  if (digits.length < 8) throw new Error(`"${number}" doesn't look like a phone number (use country code, e.g. 6281234567890).`);
  // WhatsApp knows numbers only with their country code: "0812…" would be a contact who can never write.
  if (digits.startsWith("0")) {
    throw new Error(`Nomor "${number}" belum pakai kode negara. Tulis dengan kode negara di depan, tanpa 0, misalnya untuk Indonesia: /add ${name.trim()} 62${digits.slice(1)}`);
  }
  db.prepare("INSERT OR REPLACE INTO contacts (number, name, added_at) VALUES (?, ?, ?)").run(digits, name.trim(), Date.now());
  // Asked on the website and now let in: the request is settled.
  db.prepare("DELETE FROM access_requests WHERE number = ?").run(digits);
  return { name: name.trim(), number: digits };
}

/** Removes a contact added over WhatsApp. Contacts from .env must be removed there. */
export function removeContact(nameOrNumber: string): { removed?: Contact; error?: string } {
  const contact = findContact(nameOrNumber);
  if (!contact) return { error: `No contact called "${nameOrNumber}".` };
  if (config.contacts.some((c) => c.number === contact.number)) {
    return { error: `${contact.name} is set in ALLOWED_CONTACTS in .env; remove them there and restart.` };
  }
  db.prepare("DELETE FROM contacts WHERE number = ?").run(contact.number);
  db.prepare("DELETE FROM disabled_contacts WHERE number = ?").run(contact.number);
  return { removed: contact };
}

// The admin can switch a contact off in the dashboard: Friday then ignores them in private chats and groups, but they
// stay a contact and keep their memories, schedules and linked accounts, so switching them on again restores everything.

/** Whether Friday ignores this person. The admin can't be switched off. */
export function isDisabled(number: string): boolean {
  return !isAdmin(number) && db.prepare("SELECT 1 FROM disabled_contacts WHERE number = ?").get(number) !== undefined;
}

/** Returns whether that changed anything. */
export function setDisabled(number: string, disabled: boolean): boolean {
  if (isAdmin(number)) return false;
  const result = disabled
    ? db.prepare("INSERT OR IGNORE INTO disabled_contacts (number, at) VALUES (?, ?)").run(number, Date.now())
    : db.prepare("DELETE FROM disabled_contacts WHERE number = ?").run(number);
  return result.changes > 0;
}

export function disabledNumbers(): Set<string> {
  return new Set((db.prepare("SELECT number FROM disabled_contacts").all() as { number: string }[]).map((r) => r.number));
}

/** Counts one message against today's limit. Returns false once the person is over it. */
export function takeDailyQuota(number: string, today = localDay()): boolean {
  if (config.DAILY_MESSAGE_LIMIT === 0 || isAdmin(number)) return true;
  const row = db
    .prepare(
      `INSERT INTO usage (number, day, count) VALUES (?, ?, 1)
       ON CONFLICT (number, day) DO UPDATE SET count = count + 1 RETURNING count`,
    )
    .get(number, today) as { count: number };
  return row.count <= config.DAILY_MESSAGE_LIMIT;
}
