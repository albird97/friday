import "./setup.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";

// A database as an older Friday left it, made before Friday opens it (src/db.ts opens it on import).
const file = path.join(process.env.DATA_DIR!, "friday.db");
const old = new Database(file);
old.exec(`
  CREATE TABLE pending_actions (id INTEGER PRIMARY KEY, payload TEXT);
  CREATE TABLE google_pending (id INTEGER PRIMARY KEY, payload TEXT);
  CREATE TABLE hevy_pending (id INTEGER PRIMARY KEY, payload TEXT);
  CREATE TABLE announcement_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
  INSERT INTO announcement_notes (chat_id, text, created_at) VALUES ('6282222222222@s.whatsapp.net', 'Fitur baru', 0);
`);
old.close();

const { closeDatabase, db } = await import("../src/db.js");
const { announcementNotes } = await import("../src/announce.js");

describe("an older database", () => {
  it("loses the tables of features that are gone", () => {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    for (const gone of ["pending_actions", "google_pending", "hevy_pending"]) assert.ok(!tables.includes(gone), gone);
  });

  it("keeps its announcement notes, now found by the person's number", () => {
    const chat = { chatId: "209999999999999@lid", isGroup: false, chatName: "Sarah", sender: { name: "Sarah", number: "6282222222222", isContact: true } };
    assert.match(announcementNotes(chat) ?? "", /Fitur baru/);
  });
});

describe("shutting down", () => {
  it("folds the write-ahead log into friday.db and closes it, so no -wal file outlives a stop", () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('shutdown-test', '1')").run();
    assert.ok(fs.existsSync(`${file}-wal`), "WAL mode writes to the -wal file first");
    closeDatabase();
    assert.equal(db.open, false);
    assert.equal(fs.existsSync(`${file}-wal`), false);
    closeDatabase(); // a second call is harmless

    const reopened = new Database(file, { readonly: true });
    assert.equal((reopened.prepare("SELECT value FROM settings WHERE key = 'shutdown-test'").get() as { value: string }).value, "1");
    reopened.close();
  });
});
