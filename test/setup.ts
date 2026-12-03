/**
 * Imported first by every test: points Friday at a temp data dir and a fake Claude API, before any
 * src module reads its configuration.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const ADMIN = { name: "Albert", number: "6281111111111" };
export const WIFE = { name: "Sarah", number: "6282222222222" };
/** The dashboard's sign-in (/admin). */
export const DASHBOARD = { username: "admin", password: "uji-dashboard-2026" };

process.env.DOTENV_CONFIG_PATH = path.join(os.tmpdir(), "friday-no-dotenv"); // never read the real .env
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "friday-test-"));
process.env.ALLOWED_CONTACTS = `${ADMIN.name}=${ADMIN.number},${WIFE.name}=${WIFE.number}`;
process.env.ANTHROPIC_API_KEY = "test-key";
delete process.env.ANTHROPIC_AUTH_TOKEN;
process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9"; // replaced below once the fake API is listening; never the real API
process.env.DAILY_MESSAGE_LIMIT = "3";
// Learning memories when a conversation starts over is one more Claude call; the tests about it turn it on.
process.env.FRIDAY_AUTO_MEMORY = "off";
// Keep-alive child processes would hold the test runner open after a test finishes; warm-worker tests turn it on.
process.env.CLAUDE_AGENT_IDLE_SECONDS = "0";
process.env.SWITCH_USERS = `${WIFE.number},6286666666666`;
process.env.IMAGE_PROVIDER = "cloudflare";
process.env.GOOGLE_CLIENT_ID = "test-client";
process.env.GOOGLE_CLIENT_SECRET = "test-secret";
process.env.GOOGLE_TOKEN_KEY = "0".repeat(64);
process.env.SPOTIFY_CLIENT_ID = "spotify-client";
process.env.SPOTIFY_CLIENT_SECRET = "spotify-secret";
process.env.SHOPEE_PARTNER_ID = "2001234";
process.env.SHOPEE_PARTNER_KEY = "shopee-key";
process.env.PUBLIC_URL = "https://friday.test/";
process.env.CLOUDFLARE_ACCOUNT_ID = "test-account";
process.env.CLOUDFLARE_API_TOKEN = "test-token";
process.env.ADMIN_USER = DASHBOARD.username;
// DASHBOARD.password through hashPassword (src/admin/password.ts), made once: hashing is slow on purpose.
process.env.ADMIN_PASSWORD_HASH = "scrypt:16384:8:1:g__vaVTSBBlWTt0mDqRtKA:rz3DuxVLybfPppwdF4bX7B9cFh8UB-G1_o-vZABUj50";
process.env.BACKUP_DIR = path.join(process.env.DATA_DIR, "backups"); // never the server's real /opt/friday/backups

type Block = Record<string, unknown> & { type: string };
export type ScriptedReply = { content: Block[]; stop_reason: string; status?: number };
export type Recorded = { headers: http.IncomingHttpHeaders; body: any };

/** A stand-in for the Messages API that replays scripted replies as SSE streams. */
export const claude = {
  replies: [] as ScriptedReply[],
  requests: [] as Recorded[],
  reset() {
    this.replies = [];
    this.requests = [];
  },
};

let replyCount = 0;
function sse(reply: ScriptedReply): string {
  const events: [string, unknown][] = [];
  const usage = { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  events.push([
    "message_start",
    { type: "message_start", message: { id: `msg_test_${++replyCount}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage } },
  ]);
  reply.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }]);
    } else if (block.type === "tool_use") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { ...block, input: {} } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }]);
    } else if (block.type === "thinking") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "sig-" + index } }]);
    } else {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: block }]);
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason: reply.stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
    const data = ["claude-opus-4-5-20251101", "claude-opus-5", "claude-opus-5-5", "claude-sonnet-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5", "claude-fable-5-1"].map((id) => ({
      id,
      type: "model",
      display_name: id,
      created_at: "2026-01-01T00:00:00Z",
    }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data, has_more: false, first_id: data[0].id, last_id: data.at(-1)!.id }));
    return;
  }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    claude.requests.push({ headers: req.headers, body: JSON.parse(raw || "{}") });
    const reply = claude.replies.shift();
    if (!reply) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "no scripted reply" } }));
      return;
    }
    if (reply.status && reply.status >= 400) {
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "scripted failure" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse(reply));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
server.unref();
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
