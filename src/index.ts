import { pruneAccessRequests } from "./access.js";
import { aiHealth, stopAi } from "./agent.js";
import { claudeAgentProvider } from "./ai/claude-agent.js";
import { handleIncoming, idle, runScheduledTask } from "./bot.js";
import { config } from "./config.js";
import { closeDatabase } from "./db.js";
import { errandsIdle } from "./errands.js";
import { pruneGroupLog } from "./groupcontext.js";
import { sweepIdleGroupWorkouts } from "./groupworkout.js";
import { imageProvider, pruneImages } from "./images.js";
import { hideSignalSessionDumps, keepRecentProblems, keepRunningOnErrors } from "./logging.js";
import { chatModels, currentModel, familyOf, latestModel, setChatModel, setModel, type Family } from "./model.js";
import { pruneMonitor } from "./monitor.js";
import { onehubNoticesEnabled } from "./onehub.js";
import { startReminderLoop } from "./reminders.js";
import { startWeb } from "./web.js";
import { expireChatSessions, expireSession } from "./session.js";
import { onUsageAlert } from "./usage.js";
import { startWhatsApp, stopReceiving } from "./whatsapp.js";

keepRecentProblems();
hideSignalSessionDumps();

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("ANTHROPIC_API_KEY is missing. Copy .env.example to .env and paste your Claude API key into it.");
  process.exit(1);
}
if (config.contacts.length === 0) {
  console.warn("ALLOWED_CONTACTS is empty, so nobody can message Friday privately. Add your number to .env.");
}

console.log(
  `Starting ${config.BOT_NAME} (${currentModel()}, effort ${config.FRIDAY_EFFORT}, timezone ${config.TIMEZONE}, images: ${imageProvider ?? "off"})`,
);
const ai = aiHealth();
console.log(`Claude provider: ${ai.provider}${ai.fallback ? `, falling back to ${ai.fallback}` : ""}`);
// Logged, not fatal: with a fallback Friday still answers, and the dashboard shows each failed turn.
for (const problem of ai.problems) console.error(`Claude provider problem: ${problem}`);
// Housekeeping, at startup and every hour: what Friday keeps only for a while (as the privacy page promises) is
// dropped once its time is up, even in a chat where nobody writes anymore. Each step runs on its own.
const HOUSEKEEPING: [what: string, step: () => unknown][] = [
  ["group context older than 24 hours", () => pruneGroupLog()],
  ["photos older than 30 days", () => pruneImages()],
  ["access requests older than 30 days", () => pruneAccessRequests()],
  ["dashboard records past their time", () => pruneMonitor()],
  ["old Claude Agent SDK conversations", () => claudeAgentProvider.prune()],
];
function housekeeping(): void {
  for (const [what, step] of HOUSEKEEPING) {
    try {
      step();
    } catch (err) {
      console.warn(`Couldn't prune ${what}:`, err instanceof Error ? err.message : err);
    }
  }
}
housekeeping();
setInterval(housekeeping, 3600_000).unref();
const outbox = await startWhatsApp((msg, out) => void handleIncoming(msg, out));
const reminderLoop = startReminderLoop(outbox, undefined, (task) => runScheduledTask(task, outbox));
// Group workouts left idle are ended and saved to each member's Hevy; hourly is often enough for an 8-hour limit.
const endIdleWorkouts = () => void sweepIdleGroupWorkouts(outbox).catch((err) => console.warn("Couldn't end idle group workouts:", err instanceof Error ? err.message : err));
endIdleWorkouts();
setInterval(endIdleWorkouts, 3600_000).unref();
// The web port also takes onehub's notices, so it runs for those even without public pages.
if (config.PUBLIC_URL || onehubNoticesEnabled) startWeb(outbox);
onUsageAlert(async (text) => {
  const admin = config.contacts[0];
  if (admin) await outbox.sendText(outbox.chatIdFor(admin.number), text);
});

/** Moves every chosen model family to its newer version as soon as one comes out, and tells the admin about the default. */
async function followNewestModel(): Promise<void> {
  const lookups = new Map<Family, Promise<string | undefined>>();
  const newestFor = async (model: string) => {
    const family = familyOf(model);
    if (!family) return undefined;
    if (!lookups.has(family)) {
      const lookup = latestModel(family).catch((err) => {
        console.warn(`Couldn't look up the newest ${family} model:`, err instanceof Error ? err.message : err);
        return undefined;
      });
      lookups.set(family, lookup);
    }
    return lookups.get(family);
  };

  for (const own of chatModels()) {
    const newest = await newestFor(own.model);
    if (!newest || newest === own.model) continue;
    setChatModel(own.chatId, newest);
    expireSession(own.chatId);
  }

  const model = currentModel();
  const newest = await newestFor(model);
  if (!newest || newest === model) return;
  setModel(newest);
  expireChatSessions();
  console.log(`Model updated: ${model} -> ${newest}`);
  const admin = config.contacts[0];
  if (admin) await outbox.sendText(outbox.chatIdFor(admin.number), `🧠 Model diperbarui ke versi terbaru: *${newest}* (sebelumnya ${model}).`).catch(() => {});
}
void followNewestModel();
setInterval(() => void followNewestModel(), 24 * 3600_000).unref();

// A restart (deploy, update) waits for replies in progress instead of cutting them off mid-answer. systemd allows 90 s.
// New messages aren't taken in meanwhile: WhatsApp keeps them and delivers them again once Friday is back.
function shutDown(): void {
  console.log("Stopping: finishing replies in progress…");
  stopReceiving();
  clearInterval(reminderLoop); // what's due then is sent after the restart
  // Whatever is still running then is stopped, so no Claude Code process outlives Friday.
  void Promise.race([idle().then(errandsIdle), new Promise((resolve) => setTimeout(resolve, 80_000))])
    .then(() => stopAi())
    .finally(() => {
      try {
        closeDatabase();
      } catch (err) {
        console.error("Couldn't close the database cleanly", err);
      }
      process.exit(0);
    });
}
process.once("SIGTERM", shutDown);
process.once("SIGINT", shutDown); // Ctrl+C in a terminal; a second one stops at once

// Last: until here a failure still stops Friday (systemd then restarts it, and the log says why) instead of leaving it
// running half started.
keepRunningOnErrors();
