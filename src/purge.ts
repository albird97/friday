import { db } from "./db.js";
import { disconnect } from "./google.js";
import { leaveGroupWorkouts } from "./groupworkout.js";
import { disconnectHevy } from "./hevy.js";
import { setChatModel, setPersonModel } from "./model.js";
import { deletePrivateSessions, deleteSession, privateChatIds } from "./session.js";
import { disconnectShopee } from "./shopee.js";
import { disconnectSpotify } from "./spotify.js";
import { setStyle } from "./styles.js";
import type { Outbox } from "./types.js";

// What goes when the admin removes someone (/remove): everything Friday keeps about them or does for them, so nothing
// keeps firing in their name or sits in backups. Their token use and turn statistics stay: that's the admin's own
// accounting of what Friday cost, and it is pruned on its usual schedule.

export type Purged = {
  /** Reminders, scheduled messages and tasks they set up, or that were going to their private chat. */
  schedules: number;
  memories: number;
  errands: number;
  /** Integrations whose disconnect failed (each is tried on its own); their data may be left. */
  failed: string[];
};

/** Removes a person's data and stops their schedules. Call after removing them as a contact. */
export async function purgeContact(number: string, outbox: Outbox): Promise<Purged> {
  // Their chats are found from the turn statistics, which stay, so this works before or after the sessions go.
  const chats = privateChatIds(number, outbox);
  const inChats = chats.map(() => "?").join(", ");

  const schedules = db
    .prepare(`UPDATE reminders SET active = 0 WHERE active = 1 AND (created_by = ? OR chat_id IN (${inChats}))`)
    .run(number, ...chats).changes;
  const memories = db.prepare("DELETE FROM memories WHERE owner = ?").run(number).changes;

  // Errands they started: the other side's replies are ignored from now on, and each errand's own conversation goes.
  const errands = db.prepare("DELETE FROM errands WHERE requester_number = ? RETURNING id").all(number) as { id: number }[];
  for (const { id } of errands) deleteSession(`errand:${id}`);
  db.prepare(`DELETE FROM errand_notes WHERE requester_chat IN (${inChats})`).run(...chats);

  deletePrivateSessions(number, outbox);
  for (const chatId of chats) {
    setChatModel(chatId, undefined);
    setStyle(chatId, "", undefined);
  }
  setPersonModel(number, undefined);
  db.prepare("DELETE FROM announcement_notes WHERE number = ?").run(number);
  db.prepare("DELETE FROM spotify_shares WHERE owner = ? OR partner = ?").run(number, number);
  db.prepare("DELETE FROM access_requests WHERE number = ?").run(number);
  // A sign-in link they haven't finished yet would otherwise still connect an account to their number.
  for (const table of ["google_links", "spotify_links", "shopee_links"]) db.prepare(`DELETE FROM ${table} WHERE number = ?`).run(number);

  // Each on its own: one failing (Google unreachable to revoke a token…) mustn't leave the others connected.
  const chatId = outbox.chatIdFor(number);
  const failed: string[] = [];
  const integrations: [string, () => unknown][] = [
    ["Google", () => disconnect(number, outbox)],
    ["Hevy", () => disconnectHevy(number, chatId)],
    ["latihan bareng", () => leaveGroupWorkouts(number)],
    ["Spotify", () => disconnectSpotify(number, outbox)],
    ["Shopee", () => disconnectShopee(number, outbox)],
  ];
  for (const [name, run] of integrations) {
    try {
      await run();
    } catch (err) {
      console.error(`Couldn't disconnect ${name} of +${number} while removing them`, err);
      failed.push(name);
    }
  }
  return { schedules, memories, errands: errands.length, failed };
}
