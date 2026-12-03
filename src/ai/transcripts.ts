import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";

// Claude Code keeps its own copy of each conversation it runs (claude-agent-sdk provider), as files named after the
// session id under CLAUDE_CONFIG_DIR/projects/<folder>/. Friday deletes a copy as soon as its own session goes, so the
// privacy page's promises ("…menghapus riwayat chat pribadimu di server") hold for it too.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const projectsDir = () => path.join(config.agentDir, "config", "projects");

const invalidators = new Set<(chatKey?: string) => void>();

/** Registers a callback invoked whenever a chat session is reset or expired (e.g. to close a warm worker). */
export function onSessionInvalidated(fn: (chatKey?: string) => void): () => void {
  invalidators.add(fn);
  return () => invalidators.delete(fn);
}

/** Notifies listeners that one chat's session (or all chats, when undefined) is no longer valid. */
export function notifySessionInvalidated(chatKey?: string): void {
  for (const fn of invalidators) {
    try {
      fn(chatKey);
    } catch {
      // invalidation is best-effort
    }
  }
}

/** Whether Claude Code still has its transcript file for `id` on disk. */
export function hasAgentTranscript(id: string): boolean {
  if (!UUID.test(id)) return false;
  try {
    const projects = projectsDir();
    if (!fs.existsSync(projects)) return false;
    for (const project of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      if (fs.existsSync(path.join(projects, project.name, `${id}.jsonl`))) return true;
    }
  } catch {
    // treat unreadable as missing
  }
  return false;
}

/** Deletes Claude Code's copy of one conversation. Never throws: forgetting must not cost anyone their reply. */
export function removeAgentTranscript(id: string): void {
  if (!UUID.test(id)) return; // only ever a file name of its own, never a path
  try {
    const projects = projectsDir();
    if (!fs.existsSync(projects)) return;
    for (const project of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      for (const name of [`${id}.jsonl`, id]) fs.rmSync(path.join(projects, project.name, name), { recursive: true, force: true });
    }
  } catch (err) {
    console.warn(`Couldn't delete Claude Code's copy of conversation ${id}:`, err instanceof Error ? err.message : err);
  }
}
