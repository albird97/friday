import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

// .env wins over variables already in the shell, so the bot always runs with the settings in its own file.
dotenv.config({ path: process.env.DOTENV_CONFIG_PATH ?? ".env", override: true, quiet: true });

const Env = z.object({
  // Image creation/editing. "cloudflare" is free (Workers AI free plan); "gemini" is paid per image.
  IMAGE_PROVIDER: z.enum(["cloudflare", "gemini"]).default("cloudflare"),
  CLOUDFLARE_ACCOUNT_ID: z.string().default(""),
  CLOUDFLARE_API_TOKEN: z.string().default(""),
  CLOUDFLARE_IMAGE_MODEL: z.string().default("@cf/black-forest-labs/flux-2-klein-4b"),
  // Voice notes are transcribed with this Workers AI model (same Cloudflare account and free allowance).
  CLOUDFLARE_STT_MODEL: z.string().default("@cf/openai/whisper-large-v3-turbo"),
  GEMINI_API_KEY: z.string().default(""),
  GEMINI_IMAGE_MODEL: z.string().default("gemini-nano-banana-2.1"),
  FRIDAY_MODEL: z.string().default("claude-opus-5-5"),
  FRIDAY_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  // Who runs Claude's turns (src/ai/). "anthropic-api" calls the Messages API directly (the original, still the
  // default); "claude-agent-sdk" runs each turn through the Claude Agent SDK (Claude Code as a library). Both bill the
  // ANTHROPIC_API_KEY: Anthropic doesn't allow a Pro/Max subscription to answer other people, and Friday answers many.
  FRIDAY_AI_PROVIDER: z.enum(["anthropic-api", "claude-agent-sdk"]).default("anthropic-api"),
  // Tried when the provider above fails before saying anything or running a tool (so nothing is sent or done twice).
  // Empty = no fallback.
  FRIDAY_AI_FALLBACK: z.enum(["", "anthropic-api", "claude-agent-sdk"]).default(""),
  // One turn may take this long. For anthropic-api it is each request's timeout, as before (the SDK's 10 minutes).
  FRIDAY_AI_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(600),
  // claude-agent-sdk only. Each running turn is a Claude Code process of a few hundred MB, and Friday's service is
  // capped at MemoryMax=480M (scripts/linux-service.sh): more than one at a time needs a higher cap first.
  CLAUDE_AGENT_MAX_CONCURRENT: z.coerce.number().int().positive().default(1),
  // Keep a finished Claude Code process warm for this many seconds so quick back-and-forth messages in the same chat
  // skip the process cold-start. Evicted immediately when another chat needs the slot or the session resets. 0 = off.
  CLAUDE_AGENT_IDLE_SECONDS: z.coerce.number().int().min(0).default(90),
  // Defer large MCP tool lists behind Claude Code's tool search to cut per-chat cache writes ("auto" enables it when a
  // chat has >= 25 Friday tools, "on" always, "off" never).
  CLAUDE_AGENT_TOOL_SEARCH: z.enum(["auto", "on", "off"]).default("auto"),
  // Optional per-turn cost guard (USD) for claude-agent-sdk so one runaway multi-step turn can't burn credit. 0 = off.
  FRIDAY_MAX_TURN_USD: z.coerce.number().min(0).default(0),
  // Tighter per-turn cost guard (USD) for scheduled tasks and non-contact guests in groups. 0 = use FRIDAY_MAX_TURN_USD.
  FRIDAY_MAX_TASK_USD: z.coerce.number().min(0).default(0),
  // Show a live progress note in WhatsApp when tools take longer than this many seconds before any reply text. 0 = off.
  FRIDAY_PROGRESS_AFTER_SECONDS: z.coerce.number().int().min(0).default(12),
  // Where Claude Code keeps its settings and conversations; empty = DATA_DIR/claude-agent (the only writable place
  // under systemd). Never the server user's own ~/.claude, so no stored claude.ai sign-in can be picked up.
  CLAUDE_AGENT_DIR: z.string().default(""),
  // Optional: a Claude Code executable to use instead of the one bundled with the SDK.
  CLAUDE_AGENT_EXECUTABLE: z.string().default(""),
  BOT_NAME: z.string().default("Friday"),
  TIMEZONE: z.string().default("Asia/Jakarta"),
  // "Albert=6281234567890, Sarah=6289876543210" — who may talk to the bot in private chats.
  // The first entry is the admin, who can add/remove people from WhatsApp with /add and /remove.
  ALLOWED_CONTACTS: z.string().default(""),
  // In groups: "everyone" lets any member talk to the bot (by mention/reply), "contacts" only known contacts.
  GROUP_ACCESS: z.enum(["everyone", "contacts"]).default("everyone"),
  // Messages per person per day (the admin is exempt). 0 = unlimited.
  DAILY_MESSAGE_LIMIT: z.coerce.number().int().min(0).default(50),
  // Optional: link with an 8-character pairing code instead of a QR code (bot's own number, digits only).
  PAIRING_NUMBER: z.string().default(""),
  DATA_DIR: z.string().default("./data"),
  // A chat's conversation starts fresh after this much silence, or once it grows past this many tokens.
  SESSION_IDLE_HOURS: z.coerce.number().positive().default(1),
  SESSION_MAX_TOKENS: z.coerce.number().positive().default(40_000),
  // When it starts fresh, this model writes a short summary of everything before, so a long conversation keeps its
  // context without re-sending all of it every message (src/ai/summary.ts). Empty = only the last messages carry over.
  FRIDAY_SUMMARY_MODEL: z.string().default("claude-haiku-5-5"),
  // Long-term memory: in that same call, lasting facts about the people (preferences, family, birthdays…) are saved as
  // the chat's own memories, as if they had said "remember this". "off" = only what `remember` saves.
  FRIDAY_AUTO_MEMORY: z.enum(["on", "off"]).default("on").transform((v) => v === "on"),
  LOG_LEVEL: z.string().default("info"),
  // onehub (the business back office). Numbers that may use it, in private chats only: "6281234567890,6289876543210".
  ONEHUB_USERS: z.string().default(""),
  // Groups (WhatsApp ids, "…@g.us") where those people may also ask for an order's shipping label with onehub_resi.
  // Nothing else of onehub works there, and everyone in the group sees the label.
  ONEHUB_RESI_GROUPS: z.string().default(""),
  // Groups (WhatsApp ids, "…@g.us") onehub may post its notices into, e.g. the warehouse group that gets each courier
  // handover sheet. onehub names the group by this id; a group that isn't listed here never gets one.
  ONEHUB_NOTICE_GROUPS: z.string().default(""),
  // Read access: a PostgreSQL URL for a role that can only SELECT, e.g. postgres://friday_ro:…@127.0.0.1:5432/onehub
  ONEHUB_DATABASE_URL: z.string().default(""),
  // Actions: onehub's internal Friday API (…/internal/friday) and its token.
  ONEHUB_API_URL: z.string().default(""),
  ONEHUB_API_TOKEN: z.string().default(""),
  // Errands: numbers that may have Friday message people outside the contacts (restaurants, shops…), private chats only.
  ERRAND_USERS: z.string().default(""),
  // Numbers that may pick the Claude model of their own private chat with /switch. The admin always can, groups too.
  SWITCH_USERS: z.string().default(""),
  // New errands per day across everyone — messaging strangers a lot gets a number flagged as spam.
  ERRAND_DAILY_LIMIT: z.coerce.number().int().min(0).default(10),
  // Access requests from the website answered per day. Each one is a reply to a stranger who wrote first.
  ACCESS_REQUEST_DAILY_LIMIT: z.coerce.number().int().min(0).default(20),
  // Google: each contact links their own account with /google. Client id and secret come from the Google Cloud project;
  // GOOGLE_TOKEN_KEY (64 hex characters, `openssl rand -hex 32`) encrypts their tokens. All empty = Google is off.
  // The same key encrypts Hevy API keys: with it set, anyone can link their Hevy with /hevy (no other setting needed).
  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  GOOGLE_TOKEN_KEY: z.string().default(""),
  // Spotify: each contact links their own account with /spotify. From the app at developer.spotify.com; its tokens are
  // encrypted with GOOGLE_TOKEN_KEY too. Empty = Spotify is off.
  SPOTIFY_CLIENT_ID: z.string().default(""),
  SPOTIFY_CLIENT_SECRET: z.string().default(""),
  // Smart Life (Tuya): the cloud project at platform.tuya.com that the Smart Life app account is linked to. Its Access
  // ID and Secret, the linked account's UID (Devices → Link App Account), and the project's data center. Empty = off.
  TUYA_ACCESS_ID: z.string().default(""),
  TUYA_ACCESS_SECRET: z.string().default(""),
  TUYA_UID: z.string().default(""),
  TUYA_REGION: z.enum(["", "cn", "us", "us-e", "eu", "eu-w", "in", "sg"]).default(""),
  // Numbers that may control those devices from their private chat. The admin always can.
  TUYA_USERS: z.string().default(""),
  // Shopee: each contact links their own shop with /shopee, read-only. Partner ID and Key of Friday's own app at
  // open.shopee.com (not onehub's); tokens are encrypted with GOOGLE_TOKEN_KEY. The sandbox is
  // https://openplatform.sandbox.test-stable.shopee.sg. Empty = Shopee is off.
  SHOPEE_PARTNER_ID: z.string().default(""),
  SHOPEE_PARTNER_KEY: z.string().default(""),
  SHOPEE_API_URL: z.string().default("https://partner.shopeemobile.com").transform((url) => url.replace(/\/+$/, "")),
  // Endorsement invoices (src/invoices.ts): PDFs in one fixed design, from one sender to one bank account. The account
  // is printed on every invoice, so it lives here rather than in the code. Empty INVOICE_ACCOUNT_NUMBER = off.
  // INVOICE_USERS: numbers that may make them in their private chat; empty = the ONEHUB_USERS.
  INVOICE_USERS: z.string().default(""),
  INVOICE_PREFIX: z.string().default("INV"), // e.g. INV/CHLOE → INV/CHLOE/2026/12/001
  INVOICE_FROM_NAME: z.string().default(""),
  INVOICE_FROM_INSTAGRAM: z.string().default(""),
  INVOICE_BANK: z.string().default(""),
  INVOICE_ACCOUNT_NUMBER: z.string().default(""),
  INVOICE_ACCOUNT_NAME: z.string().default(""),
  // Friday's public address, e.g. https://fridayai.my.id. Its pages (privacy policy, Google's redirect) listen on WEB_PORT.
  PUBLIC_URL: z.string().default("").transform((url) => url.replace(/\/+$/, "")),
  WEB_PORT: z.coerce.number().int().positive().default(3210),
  // Tell the admin (never block anyone) when Claude spending today passes these estimated dollar amounts. 0 = off.
  USAGE_ALERT_DAILY_TOTAL: z.coerce.number().min(0).default(20),
  USAGE_ALERT_DAILY_PERSON: z.coerce.number().min(0).default(5),
  // The dashboard's token meters: tokens (input, cache and output together, everyone) Friday may use in any 5 hours and
  // any 7 days, shown as a percentage. Friday's own budget, never enforced: the API key has no such windows (those
  // are claude.ai subscription limits, which don't apply to it). 0 = show the totals without a percentage.
  USAGE_LIMIT_5H_TOKENS: z.coerce.number().int().min(0).default(0),
  USAGE_LIMIT_WEEK_TOKENS: z.coerce.number().int().min(0).default(0),
  // Only for showing dollar estimates in rupiah (/status).
  USD_TO_IDR: z.coerce.number().positive().default(16_500),
  // The dashboard at PUBLIC_URL/admin: the username, and the password as a scrypt hash (never the password itself).
  // `sudo scripts/linux-service.sh admin` sets both. Either one empty = the dashboard is off.
  ADMIN_USER: z.string().default(""),
  ADMIN_PASSWORD_HASH: z.string().default(""),
  // The owner's own dashboard panel (outside Friday) reads today's token use from PUBLIC_URL/admin/api/usage with this
  // as a Bearer token. Empty = off: the address answers 404.
  DASHBOARD_API_TOKEN: z.string().default(""),
  // Where the nightly backups go (scripts/backup.sh), so the dashboard can tell when the last one ran.
  BACKUP_DIR: z.string().default("/opt/friday/backups"),
});

const env = Env.parse(process.env);

export type Contact = { name: string; number: string };

export function parseContacts(raw: string): Contact[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [name, number] = entry.includes("=") ? entry.split("=", 2) : ["", entry];
      const digits = number.replace(/\D/g, "");
      if (digits.length < 8) throw new Error(`ALLOWED_CONTACTS: "${entry}" is not a valid phone number`);
      return { name: name.trim() || digits, number: digits };
    });
}

export const config = {
  ...env,
  contacts: parseContacts(env.ALLOWED_CONTACTS),
  pairingNumber: env.PAIRING_NUMBER.replace(/\D/g, ""),
  onehubUsers: env.ONEHUB_USERS.split(",").map((n) => n.replace(/\D/g, "")).filter(Boolean),
  onehubResiGroups: env.ONEHUB_RESI_GROUPS.split(",").map((g) => g.trim()).filter(Boolean),
  onehubNoticeGroups: env.ONEHUB_NOTICE_GROUPS.split(",").map((g) => g.trim()).filter(Boolean),
  errandUsers: env.ERRAND_USERS.split(",").map((n) => n.replace(/\D/g, "")).filter(Boolean),
  tuyaUsers: env.TUYA_USERS.split(",").map((n) => n.replace(/\D/g, "")).filter(Boolean),
  invoiceUsers: (env.INVOICE_USERS || env.ONEHUB_USERS).split(",").map((n) => n.replace(/\D/g, "")).filter(Boolean),
  switchUsers: env.SWITCH_USERS.split(",").map((n) => n.replace(/\D/g, "")).filter(Boolean),
  authDir: path.join(env.DATA_DIR, "whatsapp-auth"),
  dbPath: path.join(env.DATA_DIR, "friday.db"),
  outboxDir: path.join(env.DATA_DIR, "outbox"),
  agentDir: path.resolve(env.CLAUDE_AGENT_DIR || path.join(env.DATA_DIR, "claude-agent")),
};
