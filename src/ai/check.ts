/**
 * Tries one real Claude turn through a provider, without WhatsApp: the check before switching FRIDAY_AI_PROVIDER, and
 * after. It spends a fraction of a cent of API credit.
 *
 *   npm run ai:check                     # the configured provider
 *   npm run ai:check -- claude-agent-sdk # a given one
 *
 * It runs in a throwaway folder of its own (removed afterwards), never Friday's data/: .env wins over variables set on
 * the command line, so a DATA_DIR given there wouldn't keep it off the live database. Exits 0 when Claude answered.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.js";

const wanted = process.argv[2];
if (wanted) {
  if (wanted !== "anthropic-api" && wanted !== "claude-agent-sdk") {
    console.error(`Unknown provider "${wanted}": use anthropic-api or claude-agent-sdk.`);
    process.exit(2);
  }
  config.FRIDAY_AI_PROVIDER = wanted;
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "friday-ai-check-"));
// Before anything opens the database or Claude Code's folder: those read these paths when they load.
Object.assign(config, {
  DATA_DIR: scratch,
  dbPath: path.join(scratch, "friday.db"),
  authDir: path.join(scratch, "whatsapp-auth"),
  outboxDir: path.join(scratch, "outbox"),
  agentDir: path.join(scratch, "claude-agent"),
});
const { aiHealth, converse, stopAi } = await import("../agent.js");

config.FRIDAY_AI_FALLBACK = ""; // the provider under test answers, or the check fails

const health = aiHealth();
console.log(`Provider: ${health.provider}`);
for (const problem of health.problems) console.error(`Problem: ${problem}`);

let answer = "";
let problem = "";
const started = Date.now();
await converse(
  {
    key: `ai-check:${Date.now()}`,
    label: "ai-check",
    usageBy: { number: "0", name: "ai-check" },
    system: () => "You are a health check. Answer with exactly the word the user asks for, nothing else.",
    tools: [],
    runTool: async (name) => ({ content: `No tool ${name} here.`, isError: true }),
    say: async (text) => void (answer += text),
    typing: async () => {},
    problem: async (text) => void (problem = text),
  },
  [{ type: "text", text: "Reply with exactly: OK" }],
);
await stopAi();
fs.rmSync(scratch, { recursive: true, force: true });

if (answer.trim()) {
  console.log(`Claude answered "${answer.trim()}" in ${Date.now() - started} ms.`);
  process.exit(0);
}
console.error(`No answer${problem ? `: ${problem}` : ""} (see the log above for details).`);
process.exit(1);
