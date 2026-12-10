import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { config } from "./config.js";

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new Database(config.dbPath);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    chat_id     TEXT PRIMARY KEY,
    system      TEXT NOT NULL,
    messages    TEXT NOT NULL,
    tokens      INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reminders (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     TEXT NOT NULL,
    created_by  TEXT NOT NULL,
    text        TEXT NOT NULL,
    due_at      INTEGER NOT NULL,
    cron        TEXT,
    active      INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS reminders_due ON reminders (active, due_at);
  CREATE TABLE IF NOT EXISTS contacts (
    number      TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    added_at    INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS usage (
    number      TEXT NOT NULL,
    day         TEXT NOT NULL,
    count       INTEGER NOT NULL,
    PRIMARY KEY (number, day)
  );
  CREATE TABLE IF NOT EXISTS access_requests (
    number      TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    day         TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS images (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     TEXT NOT NULL,
    mimetype    TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS memories (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    owner       TEXT NOT NULL,
    fact        TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS errands (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    requester_number  TEXT NOT NULL,
    requester_chat    TEXT NOT NULL,
    requester_name    TEXT NOT NULL,
    target_number     TEXT NOT NULL,
    target_chat       TEXT NOT NULL,
    target_name       TEXT NOT NULL,
    goal              TEXT NOT NULL,
    first_message     TEXT NOT NULL,
    code              TEXT NOT NULL,
    status            TEXT NOT NULL,
    turns             INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS errands_target ON errands (target_number, status);
  CREATE TABLE IF NOT EXISTS token_usage (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    day          TEXT NOT NULL,
    number       TEXT NOT NULL,
    name         TEXT NOT NULL,
    model        TEXT NOT NULL,
    input        INTEGER NOT NULL,
    cache_read   INTEGER NOT NULL,
    cache_write  INTEGER NOT NULL,
    output       INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS token_usage_day ON token_usage (day, number);
  -- cache_write = 5-minute cache writes; cache_write_1h and web_searches were added later (see below).
  CREATE TABLE IF NOT EXISTS usage_alerts (
    day  TEXT NOT NULL,
    key  TEXT NOT NULL,
    PRIMARY KEY (day, key)
  );
  CREATE TABLE IF NOT EXISTS polls (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    msg_id      TEXT NOT NULL UNIQUE,
    chat_id     TEXT NOT NULL,
    question    TEXT NOT NULL,
    options     TEXT NOT NULL,
    secret      TEXT NOT NULL,
    created_by  TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS poll_votes (
    poll_id     INTEGER NOT NULL,
    voter       TEXT NOT NULL,
    name        TEXT,
    choices     TEXT NOT NULL,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (poll_id, voter)
  );
  CREATE TABLE IF NOT EXISTS errand_notes (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    requester_chat  TEXT NOT NULL,
    text            TEXT NOT NULL,
    noted           INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL
  );
  -- number: whom the announcement went to (their private chat may be keyed by number or by LID).
  CREATE TABLE IF NOT EXISTS announcement_notes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    number      TEXT NOT NULL,
    text        TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS group_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     TEXT NOT NULL,
    sender      TEXT NOT NULL,
    text        TEXT NOT NULL,
    at          INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS group_log_chat ON group_log (chat_id, id);
  CREATE TABLE IF NOT EXISTS pauses (
    chat_id     TEXT PRIMARY KEY,
    chat_name   TEXT NOT NULL,
    until       INTEGER
  );
  -- until = NULL: paused until the admin resumes it.
  -- Contacts the admin switched off in the dashboard: ignored everywhere until switched on again.
  CREATE TABLE IF NOT EXISTS disabled_contacts (
    number      TEXT PRIMARY KEY,
    at          INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS google_accounts (
    number        TEXT PRIMARY KEY,
    email         TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    scopes        TEXT NOT NULL,
    connected_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS google_youtube (
    number        TEXT PRIMARY KEY,
    refresh_token TEXT NOT NULL,
    connected_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS google_links (
    state      TEXT PRIMARY KEY,
    number     TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS hevy_accounts (
    number        TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    api_key       TEXT NOT NULL,
    connected_at  INTEGER NOT NULL
  );
  -- Hevy's API never says whether a workout is private, but demands it on every edit. Friday remembers what it set.
  CREATE TABLE IF NOT EXISTS hevy_privacy (
    workout_id  TEXT PRIMARY KEY,
    number      TEXT NOT NULL,
    is_private  INTEGER NOT NULL
  );
  -- Group workouts: chat_id is the WhatsApp group it was started in (NULL when started in a private chat).
  CREATE TABLE IF NOT EXISTS group_workouts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    host        TEXT NOT NULL,
    title       TEXT NOT NULL,
    chat_id     TEXT,
    chat_name   TEXT,
    status      TEXT NOT NULL,
    started_at  INTEGER,
    finished_at INTEGER,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  -- status: invited, joined or left. draft: the sets logged for this member, as JSON. saved: in their Hevy.
  CREATE TABLE IF NOT EXISTS group_workout_members (
    workout_id  INTEGER NOT NULL,
    number      TEXT NOT NULL,
    name        TEXT NOT NULL,
    status      TEXT NOT NULL,
    invited_at  INTEGER NOT NULL,
    draft       TEXT NOT NULL DEFAULT '[]',
    saved       INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (workout_id, number)
  );
  CREATE TABLE IF NOT EXISTS spotify_accounts (
    number        TEXT PRIMARY KEY,
    spotify_id    TEXT NOT NULL,
    name          TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    connected_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS spotify_links (
    state      TEXT PRIMARY KEY,
    number     TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  -- owner lets partner use owner's taste for joint playlists.
  CREATE TABLE IF NOT EXISTS spotify_shares (
    owner      TEXT NOT NULL,
    partner    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner, partner)
  );
  -- A person can link several shops; one shop can be linked by several people, each with their own tokens.
  CREATE TABLE IF NOT EXISTS shopee_shops (
    number         TEXT NOT NULL,
    shop_id        TEXT NOT NULL,
    name           TEXT NOT NULL,
    access_token   TEXT NOT NULL,
    access_expires INTEGER NOT NULL,
    refresh_token  TEXT NOT NULL,
    connected_at   INTEGER NOT NULL,
    PRIMARY KEY (number, shop_id)
  );
  CREATE TABLE IF NOT EXISTS shopee_links (
    state      TEXT PRIMARY KEY,
    number     TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_styles (
    chat_id     TEXT PRIMARY KEY,
    chat_name   TEXT NOT NULL,
    style       TEXT NOT NULL
  );
  -- For the dashboard (/admin): one row per message Friday answered (a Claude turn), never what was written.
  -- chat_id is the conversation key (a chat id, or "errand:12"); number/name is whose usage it is; outcome is
  -- ok, refused or failed; ms is how long the answer took.
  CREATE TABLE IF NOT EXISTS turns (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    at          INTEGER NOT NULL,
    day         TEXT NOT NULL,
    chat_id     TEXT NOT NULL,
    chat_name   TEXT NOT NULL,
    number      TEXT NOT NULL,
    name        TEXT NOT NULL,
    ms          INTEGER NOT NULL,
    outcome     TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS turns_at ON turns (at);
  CREATE INDEX IF NOT EXISTS turns_day ON turns (day, chat_id);
  -- Tool calls per day (a voice note transcribed counts as the pseudo-tool "voice_note").
  CREATE TABLE IF NOT EXISTS tool_usage (
    day         TEXT NOT NULL,
    tool        TEXT NOT NULL,
    calls       INTEGER NOT NULL DEFAULT 0,
    errors      INTEGER NOT NULL DEFAULT 0,
    total_ms    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, tool)
  );
  -- Dashboard sign-ins. id = SHA-256 of the cookie's random token (the token itself is never stored); credential =
  -- a fingerprint of the username and password hash it was made with, so a new password signs every browser out.
  CREATE TABLE IF NOT EXISTS admin_sessions (
    id          TEXT PRIMARY KEY,
    csrf        TEXT NOT NULL,
    credential  TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    seen_at     INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    ip          TEXT NOT NULL,
    agent       TEXT NOT NULL
  );
  -- result: ok, wrong (bad username or password) or blocked (too many tries).
  CREATE TABLE IF NOT EXISTS admin_logins (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    at          INTEGER NOT NULL,
    ip          TEXT NOT NULL,
    agent       TEXT NOT NULL,
    result      TEXT NOT NULL
  );
`);

// Columns added after a table first shipped: SQLite's CREATE TABLE IF NOT EXISTS won't add them to an existing one.
for (const [table, column, type] of [
  ["token_usage", "cache_write_1h", "INTEGER NOT NULL DEFAULT 0"],
  ["token_usage", "web_searches", "INTEGER NOT NULL DEFAULT 0"],
  ["google_links", "kind", "TEXT NOT NULL DEFAULT 'main'"],
  ["reminders", "kind", "TEXT NOT NULL DEFAULT 'reminder'"],
  ["reminders", "chat_name", "TEXT"],
  ["reminders", "last_said", "TEXT"],
  // The Claude Agent SDK's own session id for this chat (src/ai/claude-agent.ts); NULL with the anthropic-api provider.
  ["sessions", "agent_session", "TEXT"],
  // A summary of the conversations before this one (src/ai/summary.ts), folded into each next one.
  ["sessions", "summary", "TEXT"],
  // Compact summaries of tool calls made during this session (for carry-over summaries and cross-provider recaps).
  ["sessions", "tool_notes", "TEXT"],
  // When it was used (epoch ms), for the dashboard's last-5-hours and last-7-days token use. 0 = recorded before this
  // column: those rows only count by day.
  ["token_usage", "at", "INTEGER NOT NULL DEFAULT 0"],
] as const) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
// One Agent SDK session never serves two chats: a second chat claiming the same id fails to save instead of reading
// the first one's conversation.
db.exec("CREATE INDEX IF NOT EXISTS token_usage_at ON token_usage (at)");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS sessions_agent_session ON sessions (agent_session) WHERE agent_session IS NOT NULL");

// Announcement notes used to be keyed by "<number>@s.whatsapp.net", which a private chat named "<lid>@lid" never
// matched. Now by the number itself.
if ((db.prepare("PRAGMA table_info(announcement_notes)").all() as { name: string }[]).some((c) => c.name === "chat_id")) {
  db.exec("ALTER TABLE announcement_notes RENAME COLUMN chat_id TO number");
  db.exec("UPDATE announcement_notes SET number = substr(number, 1, instr(number, '@') - 1) WHERE number LIKE '%@%'");
}

// Tables of features that are gone (confirmation codes held in the database); they may still hold old requests.
db.exec("DROP TABLE IF EXISTS pending_actions; DROP TABLE IF EXISTS google_pending; DROP TABLE IF EXISTS hevy_pending;");

/**
 * Folds the write-ahead log into friday.db and closes it, for shutting down: a stopped Friday then leaves one complete
 * file, and a backup restored over it isn't overwritten by a stale friday.db-wal on the next start.
 */
export function closeDatabase(): void {
  if (!db.open) return;
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
}
