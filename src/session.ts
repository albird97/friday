import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { removeAgentTranscript } from "./ai/transcripts.js";
import { config } from "./config.js";
import { db } from "./db.js";
import { clip, wellFormed } from "./format.js";

/**
 * One conversation with Claude. The history is append-only while the session lives (Claude's thinking
 * blocks are only valid against an unchanged history), so instead of trimming old turns we start a
 * fresh session — with a short text recap of the last one — after a quiet spell or once it gets big.
 */
export type Session = {
  system: string;
  messages: BetaMessageParam[];
  tokens: number; // context size of the last request
  updatedAt: number;
  /**
   * With the claude-agent-sdk provider: the Agent SDK session that holds this conversation's full history (tool calls
   * included), resumed on the next turn. `messages` then keeps the visible text, for recaps and the other provider.
   * It belongs to this chat alone and goes when the session does (/reset, going stale).
   */
  agentSession?: string;
  /** A summary of the conversations before this one in the chat (already part of `system`), to fold into the next. */
  summary?: string;
};

type Row = { system: string; messages: string; tokens: number; updated_at: number; agent_session: string | null; summary: string | null };

export function loadSession(chatId: string): Session | undefined {
  const row = db.prepare("SELECT system, messages, tokens, updated_at, agent_session, summary FROM sessions WHERE chat_id = ?").get(chatId) as Row | undefined;
  if (!row) return undefined;
  // Mends text cut mid-emoji, which would otherwise fail every turn in this chat until /reset.
  const messages = JSON.parse(row.messages, (_key, value) => (typeof value === "string" ? wellFormed(value) : value));
  return {
    system: wellFormed(row.system),
    messages,
    tokens: row.tokens,
    updatedAt: row.updated_at,
    ...(row.agent_session && { agentSession: row.agent_session }),
    ...(row.summary && { summary: row.summary }),
  };
}

export function saveSession(chatId: string, s: Session): void {
  db.prepare(
    `INSERT INTO sessions (chat_id, system, messages, tokens, updated_at, agent_session, summary) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (chat_id) DO UPDATE SET system = excluded.system, messages = excluded.messages,
       tokens = excluded.tokens, updated_at = excluded.updated_at, agent_session = excluded.agent_session,
       summary = excluded.summary`,
  ).run(chatId, s.system, JSON.stringify(s.messages), s.tokens, s.updatedAt, s.agentSession ?? null, s.summary ?? null);
}

/** Forgets a chat's conversation: Friday's own copy and, with claude-agent-sdk, Claude Code's. */
export function deleteSession(chatId: string): void {
  const row = db.prepare("SELECT agent_session FROM sessions WHERE chat_id = ?").get(chatId) as { agent_session: string | null } | undefined;
  db.prepare("DELETE FROM sessions WHERE chat_id = ?").run(chatId);
  if (row?.agent_session) removeAgentTranscript(row.agent_session);
}

/** Makes the next message start a new session (with a recap of this one), e.g. so a changed system prompt applies. */
export function expireSession(chatId: string): void {
  db.prepare("UPDATE sessions SET updated_at = 0 WHERE chat_id = ?").run(chatId);
}

/** The same for every chat, after a model change: another model can't reuse the cache and replays history poorly. */
export function expireChatSessions(): void {
  db.prepare("UPDATE sessions SET updated_at = 0 WHERE chat_id NOT LIKE 'errand:%'").run();
}

export function isStale(s: Session, now = Date.now()): boolean {
  return now - s.updatedAt > config.SESSION_IDLE_HOURS * 3_600_000 || s.tokens > config.SESSION_MAX_TOKENS;
}

/** The visible text of the last few exchanges, for carrying context into a new session. */
export function recapOf(messages: BetaMessageParam[], maxEntries = 12, maxChars = 500): string {
  const lines: string[] = [];
  for (const m of messages) {
    const blocks = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : (m.content ?? []);
    const text = blocks
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("")
      .trim();
    if (!text) continue;
    const clipped = text.length > maxChars ? `${clip(text, maxChars)}…` : text;
    lines.push(m.role === "user" ? clipped : `${config.BOT_NAME}: ${clipped}`);
  }
  return lines.slice(-maxEntries).join("\n");
}
