import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleAccessRequest } from "./access.js";
import { clearSignInBlocks } from "./admin/auth.js";
import { respond } from "./agent.js";
import { announce, announcementNotes } from "./announce.js";
import { config } from "./config.js";
import sharp from "sharp";
import { syncCatalog } from "./catalog.js";
import { addContact, allContacts, contactByNumber, isAdmin, isDisabled, removeContact, takeDailyQuota } from "./contacts.js";
import { db } from "./db.js";
import { clipAttachment, readDocx, readXlsx } from "./docs/read.js";
import { clip } from "./format.js";
import { imagesEnabled, MAX_IMAGE_PIXELS, saveImage } from "./images.js";
import { chatModel, currentModel, FAMILIES, isFamily, latestModel, personOf, setChatModel, setModel } from "./model.js";
import { errandFor, errandIncoming, errandNotes } from "./errands.js";
import { connectMessage, disconnect, googleAccount, googleAllowed, googleEnabled, youtubeMessage } from "./google.js";
import { cancelLink, connectMessage as shopeeConnectMessage, disconnectShopee, shopeeAllowed, shopeeEnabled, shopeeShops } from "./shopee.js";
import { connectMessage as spotifyConnectMessage, disconnectSpotify, share, sharesOf, spotifyAccount, spotifyAllowed, spotifyEnabled, unshare } from "./spotify.js";
import { connectHevy, connectMessage as hevyConnectMessage, disconnectHevy, hevyAccount, hevyAllowed, hevyEnabled, HevyError, hevyKeyIn, GROUP_KEY_WARNING, isKeyShaped, KEY_PAGE } from "./hevy.js";
import { confirmationNotes, confirmPending } from "./confirm.js";
import { contextOn, groupContextNote, isOnlyKey, MAX_KEPT, rememberGroupMessage, setContext } from "./groupcontext.js";
import { answerGroupInvite, groupWorkoutNote } from "./groupworkout.js";
import { recordTool } from "./monitor.js";
import { EVERYWHERE, isPaused, parseDuration, pause, resume } from "./pause.js";
import { purgeContact } from "./purge.js";
import type { Reminder } from "./reminders.js";
import { deleteSession, expireChatSessions, expireSession } from "./session.js";
import { statusReport } from "./status.js";
import { isStyle, setStyle, STYLES, styleOf } from "./styles.js";
import { MAX_VOICE_BYTES, transcribe, transcriptionEnabled } from "./transcribe.js";
import { usageReport } from "./usage.js";
import { formatDateTime, localDay, nowStamp } from "./time.js";
import { newTurn } from "./turn.js";
import type { ChatContext, Outbox } from "./types.js";
import { sendWelcome } from "./welcome.js";

export type Media = {
  kind: "image" | "document" | "audio" | "video" | "sticker";
  mimetype: string;
  fileName?: string;
  /** The size the message declares: the sender's claim, so only good for refusing early. */
  size?: number;
  /** The file, or undefined once it turns out bigger than `maxBytes`. Throws when it can't be downloaded. */
  download: (maxBytes: number) => Promise<Buffer | undefined>;
};

/** A message from any channel (WhatsApp or the terminal), already identified and normalised. */
export type Incoming = {
  chat: ChatContext;
  text: string;
  /** Text of the message being replied to, if any. */
  quoted?: string;
  media?: Media;
  /** Private chats: always. Groups: the bot was mentioned, replied to, or called by name. */
  addressed: boolean;
  /** True when triggered by a due scheduled task (tighter budget guard, if configured). */
  isScheduledTask?: boolean;
  /** Called once the message is going to Claude: not when it's dropped first (paused, switched off, over the limit). */
  onTurn?: () => void;
};

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const TEXT_FILE = /\.(txt|md|csv|tsv|json|xml|html?|log|ya?ml|ics|vcf)$/i;
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const queues = new Map<string, Promise<void>>();

/** Resolves once no chat has a message in progress (used to finish replies before shutting down). */
export async function idle(): Promise<void> {
  while (queues.size > 0) await Promise.allSettled([...queues.values()]);
}

/**
 * How long one message may hold up its chat. Well past a turn's own time limit (a fallback provider may get a second
 * one), so it only ever catches a handler that is stuck for good: without it the chat would stay silent until restart.
 */
const STUCK_MS = 3 * config.FRIDAY_AI_TIMEOUT_SECONDS * 1000;

/** Waits for `handling`, or gives up after `stuckAfterMs`: logs it and tells the person, so the chat can move on. */
async function watchdog(handling: Promise<void>, msg: Incoming, outbox: Outbox, stuckAfterMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const stuck = new Promise<"stuck">((resolve) => (timer = setTimeout(() => resolve("stuck"), stuckAfterMs)));
  try {
    if ((await Promise.race([handling, stuck])) !== "stuck") return;
  } finally {
    clearTimeout(timer);
  }
  // Whatever it was doing may still finish later; it just no longer holds up the chat.
  handling.catch((err) => console.error(`[${msg.chat.chatName}] a message given up on failed afterwards`, err));
  console.error(`[${msg.chat.chatName}] handling a message took over ${Math.round(stuckAfterMs / 60_000)} min; moving on to the chat's next message.`);
  if (msg.addressed && !msg.isScheduledTask) {
    await outbox.sendText(msg.chat.chatId, "⚠️ Maaf, ada yang macet waktu memproses pesanmu tadi. Coba kirim lagi ya.", msg.chat.replyTo).catch(() => {});
  }
}

/** Handles messages one at a time per chat, so a conversation never runs two turns at once. */
export function handleIncoming(msg: Incoming, outbox: Outbox, stuckAfterMs = STUCK_MS): Promise<void> {
  const chatId = msg.chat.chatId;
  const next = (queues.get(chatId) ?? Promise.resolve())
    .then(() => watchdog(processMessage(msg, outbox), msg, outbox, stuckAfterMs))
    .catch((err) => console.error(`[${msg.chat.chatName}] failed to handle message`, err));
  queues.set(chatId, next);
  void next.finally(() => queues.get(chatId) === next && queues.delete(chatId));
  return next;
}

/**
 * A scheduled task comes due: Friday gets it as a message from the person who set it up, in the chat it runs in, so it
 * goes through the same pause, limits and permissions as if they had typed it then. It never starts with "/", so it
 * can't run a command. A task whose owner is no longer a contact stops.
 */
export async function runScheduledTask(task: Reminder, outbox: Outbox): Promise<void> {
  const owner = contactByNumber(task.created_by);
  if (!owner) {
    db.prepare("UPDATE reminders SET active = 0 WHERE id = ?").run(task.id);
    return;
  }
  const isGroup = task.chat_id.endsWith("@g.us");
  const last =
    task.last_said === null ? "" : task.last_said ? ` Your message the last time it ran: "${clip(task.last_said, 1500)}"` : " The last time it ran you sent nothing.";
  // What Friday sends this time is kept, so the next run can tell what's new and stay quiet otherwise. No "⏳" progress
  // note: nobody is waiting, it would be edited into the answer behind this record's back, and a run with nothing to
  // say would leave it in the chat.
  const said: string[] = [];
  let ran = false;
  const { sendProgress: _noProgress, ...quiet } = outbox;
  const watching: Outbox = {
    ...quiet,
    sendText: (chatId, text, replyTo) => {
      if (chatId === task.chat_id) said.push(text);
      return outbox.sendText(chatId, text, replyTo);
    },
  };
  await handleIncoming(
    {
      chat: { chatId: task.chat_id, isGroup, chatName: task.chat_name ?? owner.name, sender: { ...owner, isContact: true } },
      text: `[Scheduled task #${task.id} that ${owner.name} set up, due now: ${task.text}]${last}`,
      addressed: true,
      isScheduledTask: true,
      onTurn: () => (ran = true),
    },
    watching,
  );
  // A run that was dropped (Friday paused, the owner over the day's limit) says nothing about what there was to say, so
  // the last run that did happen stays the one the next is compared with.
  if (ran) db.prepare("UPDATE reminders SET last_said = ? WHERE id = ?").run(said.join("\n"), task.id);
}

async function processMessage(msg: Incoming, outbox: Outbox): Promise<void> {
  const { chat } = msg;
  if (!msg.addressed) {
    // Someone switched off in the dashboard is ignored here too: what they write isn't kept for Claude either.
    if (isDisabled(chat.sender.number)) return;
    // A Hevy key posted in a group without calling Friday is never kept, but its owner is warned all the same.
    const [command, key] = msg.text.trim().split(/\s+/);
    const postsKey = command?.toLowerCase() === "/hevy" ? !!key && isKeyShaped(key) : isOnlyKey(msg.text) || !!hevyKeyIn(msg.text);
    if (chat.isGroup && postsKey) {
      if (hevyEnabled && !isPaused(chat.chatId)) await outbox.sendText(chat.chatId, GROUP_KEY_WARNING);
      return;
    }
    rememberGroupMessage(chat, msg.text, msg.media?.kind);
    return;
  }

  // While paused (/diam, /stop) Friday stays quiet; only the admin's commands get through, so they can resume it.
  // Anything else from the admin, a slash or not, gets no answer from Claude either.
  const admin = isAdmin(chat.sender.number);
  if (isPaused(chat.chatId)) {
    if (admin && msg.text.startsWith("/") && (await runCommand(msg, outbox))) return;
    if (admin && !chat.isGroup) await outbox.sendText(chat.chatId, "⏸️ Friday sedang dihentikan (/stop). Kirim /lanjut untuk menyalakannya lagi.");
    return;
  }

  // Someone the admin switched off in the dashboard is ignored everywhere, without a word, until switched on again.
  if (isDisabled(chat.sender.number)) {
    console.log(`Ignored a message from ${chat.sender.name} (+${chat.sender.number}), who is switched off in the dashboard.`);
    return;
  }

  if (!chat.isGroup && !chat.sender.isContact) {
    // Strangers are ignored — unless Friday wrote to them first on someone's behalf (an errand).
    // An errand of someone switched off waits too: answering the other side would spend on their behalf.
    const open = errandFor(chat.sender.number);
    const errand = open && !isDisabled(open.requester_number) ? open : undefined;
    const content = errand && (await toContent(msg));
    if (errand && content) {
      await errandIncoming(errand, chat, msg.text || `[${msg.media?.kind ?? "message"}]`, content, outbox);
      return;
    }
    if (await handleAccessRequest(chat, msg.text, outbox)) return;
    console.log(`Ignored a private message from ${chat.sender.name} (+${chat.sender.number}), who isn't a contact. To allow them, send Friday: /add <name> ${chat.sender.number}`);
    return;
  }
  if (chat.isGroup && config.GROUP_ACCESS === "contacts" && !chat.sender.isContact) return;

  if (msg.text.startsWith("/") && (await runCommand(msg, outbox))) return;
  // A Hevy key anywhere in a message never reaches Claude: in a private chat it's taken as `/hevy <key>`, and in a group,
  // where everyone has read it, they're told to replace it.
  const hevyKey = hevyKeyIn(msg.text);
  if (hevyKey && chat.isGroup) return outbox.sendText(chat.chatId, GROUP_KEY_WARNING);
  if (hevyKey && hevyAllowed(chat)) return linkHevy(chat, hevyKey, (text) => outbox.sendText(chat.chatId, text, chat.replyTo), msg.text.trim() !== hevyKey);
  if (await answerGroupInvite(chat, msg.text, outbox)) return;
  // "YA 1234" for an action held for a code is checked by code, never by Claude.
  if (await confirmPending(chat, msg.text, outbox)) return;

  // Nothing to answer (a pin, a location, a contact card) costs nothing from the day's quota.
  if (!msg.text && !msg.media) return;
  if (!takeDailyQuota(chat.sender.number)) {
    // A scheduled task's chat may be a group: the owner's limit is no news to post there.
    if (msg.isScheduledTask) console.log(`[${chat.chatName}] skipped a scheduled task: ${chat.sender.name} reached today's message limit.`);
    else await outbox.sendText(chat.chatId, `You've reached today's limit of ${config.DAILY_MESSAGE_LIMIT} messages. Talk tomorrow! 👋`, chat.replyTo);
    return;
  }

  msg.onTurn?.();
  const content = await toContent(msg);
  if (!content) return;
  const errands = errandNotes(chat);
  const groupContext = groupContextNote(chat);
  for (const notes of [confirmationNotes(chat), errands, announcementNotes(chat), groupWorkoutNote(chat), groupContext]) if (notes) content.unshift({ type: "text", text: notes });
  // What the person typed, and whether others' words are in the turn from the start: a file or a quoted message (anyone
  // may have written it), an errand's other side, or group members who didn't call Friday. A voice note is the person
  // speaking, so it doesn't count as others' words, but it isn't typed text either. A scheduled task's text was written
  // earlier, not typed now.
  const othersWords = Boolean((msg.media && msg.media.kind !== "audio") || msg.quoted || errands || groupContext);
  const turn = newTurn(msg.isScheduledTask ? "" : msg.text, othersWords);
  const maxBudgetUsd = msg.isScheduledTask && config.FRIDAY_MAX_TASK_USD > 0 ? config.FRIDAY_MAX_TASK_USD : undefined;
  await respond(chat, content, outbox, { ...(maxBudgetUsd && { maxBudgetUsd }), turn });
}

export const ADMIN_HELP = [
  `_Admin (balasan selalu ke chat pribadi ini; di grup awali dengan @${config.BOT_NAME}):_`,
  "/usage — biaya Claude per orang",
  "/contacts — siapa saja yang boleh memakai Friday",
  "/add <nama> <nomor> — izinkan orang baru (dia dapat pesan sambutan)",
  "/remove <nama> — cabut izinnya",
  "/katalog — perbarui katalog WhatsApp Business",
  "/umumkan <teks> — kirim teks ini apa adanya ke semua kontak, tanpa nama pengirim (dari chat pribadi)",
  "/context on | off — di grup: Friday ikut membaca pesan yang tidak menyebutnya, agar paham konteks (diumumkan di grup)",
  "",
  "_Rahasia (tidak terlihat orang lain):_",
  "/status — kesehatan, versi, biaya hari ini & bulan ini",
  "/style chill | formal | funny | ngeyel | normal — gaya bicara di chat itu (/gaya juga bisa)",
  "/diam 30m | 2j | 1h — di grup: Friday diam sementara (h = hari)",
  "/bangun — di grup: akhiri /diam",
  "/switch opus | sonnet | haiku | fable | default — ganti model di chat itu saja (selalu versi terbaru; fable ±2,5× harga opus)",
  "/switch semua opus | sonnet | haiku | fable — ganti model semua chat yang tidak memilih sendiri",
  "/stop — darurat: Friday diam di semua chat",
  "/lanjut — nyalakan lagi setelah /stop",
  "/backup — kirim cadangan database",
  "/dashboard buka — buka blokir masuk dashboard setelah terlalu banyak salah password (dari chat pribadi)",
];

/** Slash commands handled without Claude. Returns false for unknown commands, which go to Claude as text. */
async function runCommand(msg: Incoming, outbox: Outbox): Promise<boolean> {
  const { chat } = msg;
  const [command, ...args] = msg.text.trim().split(/\s+/);
  const reply = (text: string) => outbox.sendText(chat.chatId, text, chat.replyTo);
  const admin = isAdmin(chat.sender.number);
  // Who uses Friday (and how much) is for the admin's eyes only: admin answers always go to their private chat.
  const toAdmin = (text: string) => outbox.sendText(outbox.chatIdFor(chat.sender.number), text);

  switch (command.toLowerCase()) {
    case "/help":
      await reply(
        [
          `*${config.BOT_NAME}* — just talk to me normally${chat.isGroup ? ` (mention me, reply to me, or start with "${config.BOT_NAME},")` : ""}.`,
          `I can answer questions, search the web, set reminders, read photos, PDFs, Word and Excel files${transcriptionEnabled ? ", understand voice notes" : ""}, analyse stock, forex, gold and crypto charts, make PDF / Word / Excel / PowerPoint files${imagesEnabled ? ", and create or edit pictures" : ""}.`,
          "",
          "/reset — start a fresh conversation (keeps memories and reminders)",
          "/id — show this chat's id and your number",
          ...(googleEnabled ? ["/google — hubungkan akun Google milikmu (/google youtube untuk YouTube, /google putus untuk memutus)"] : []),
          ...(hevyEnabled ? ["/hevy — hubungkan Hevy untuk mencatat latihan gym (/hevy putus untuk memutus)"] : []),
          ...(spotifyEnabled ? ["/spotify — hubungkan Spotify milikmu untuk membuat playlist (/spotify bareng <nama> untuk playlist bareng)"] : []),
          ...(shopeeEnabled ? ["/shopee — hubungkan toko Shopee milikmu untuk menanyakan pesanan, pendapatan, stok, dan retur"] : []),
          ...(!admin && !chat.isGroup && config.switchUsers.includes(chat.sender.number) ? ["/switch opus | sonnet | haiku | fable | default — pilih model Claude untuk chat ini"] : []),
          // The admin sees every command, the unlisted ones too, but only in their private chat.
          ...(admin && !chat.isGroup ? ["", ...ADMIN_HELP] : []),
        ].join("\n"),
      );
      return true;
    case "/reset":
    case "/new":
      deleteSession(chat.chatId);
      await reply("Fresh start! 🧹 I've cleared this conversation. Memories and reminders are kept.");
      return true;
    case "/id": {
      // Asked in a group, the answer goes to their private chat: everyone in the group would see their number.
      const text = `Chat id: ${chat.chatId}\nYour number: +${chat.sender.number}`;
      await (chat.isGroup ? outbox.sendText(outbox.chatIdFor(chat.sender.number), text) : reply(text));
      return true;
    }
    case "/usage":
    case "/contacts": {
      if (!admin) return false;
      const answer =
        command.toLowerCase() === "/usage"
          ? usageReport()
          : allContacts().map((c, i) => `${i === 0 ? "👑" : "-"} ${c.name} (+${c.number})${isDisabled(c.number) ? " — nonaktif" : ""}`).join("\n") || "No contacts yet.";
      await toAdmin(answer);
      return true;
    }
    case "/katalog":
    case "/catalog": {
      if (!admin) return false;
      if (!outbox.catalog) {
        await toAdmin("The catalog can only be updated on WhatsApp.");
        return true;
      }
      await toAdmin("🛍️ Memperbarui katalog WhatsApp Business…");
      try {
        await toAdmin(await syncCatalog(outbox.catalog));
      } catch (err) {
        await toAdmin(`⚠️ Katalog gagal diperbarui: ${err instanceof Error ? err.message : String(err)}\nPastikan nomor ini akun WhatsApp Business.`);
      }
      return true;
    }
    case "/umumkan": {
      if (!admin) return false;
      // Cut from the raw text, not args: line breaks are part of the announcement.
      const text = msg.text.trim().slice(command.length).trim();
      if (chat.isGroup || !text || msg.media) {
        await toAdmin("Kirim dari chat pribadi ini: /umumkan <teks>\nHanya teks, baris baru boleh. Gambar dan file tidak ikut terkirim.");
        return true;
      }
      await toAdmin("📣 Mengirim pengumuman…");
      await toAdmin(await announce(text, outbox));
      return true;
    }
    // Not listed in /help.
    case "/google": {
      if (!googleEnabled) return false;
      if (!googleAllowed(chat)) {
        await reply("Akun Google hanya bisa dihubungkan dan dipakai di chat pribadi dengan saya.");
        return true;
      }
      const account = googleAccount(chat.sender.number);
      if (args[0]?.toLowerCase() === "putus") {
        const gone = await disconnect(chat.sender.number, outbox);
        await reply(gone ? "✅ Akses Google diputus, dan riwayat chat ini dihapus dari server." : "Belum ada akun Google yang terhubung.");
      } else if (args[0]?.toLowerCase() === "youtube") {
        await reply(account ? youtubeMessage(chat.sender.number) : "Hubungkan akun Google dulu dengan /google, lalu kirim /google youtube.");
      } else if (account) {
        await reply(`Akun Google terhubung: ${account.email}\nKirim /google youtube untuk menambah YouTube, atau /google putus untuk memutus semuanya.`);
      } else {
        await reply(connectMessage(chat.sender.number, allContacts()[0]?.name ?? "admin"));
      }
      return true;
    }
    case "/hevy": {
      // Always handled here, even when Hevy is off, so a key typed after /hevy never reaches Claude.
      const sub = args[0];
      if (!hevyEnabled) {
        await reply("Hevy belum diaktifkan di Friday ini.");
        return true;
      }
      if (!hevyAllowed(chat)) {
        // Not quoted: a quote would keep the key on screen after they delete their message.
        if (sub && isKeyShaped(sub)) {
          await outbox.sendText(chat.chatId, GROUP_KEY_WARNING);
        } else await reply("Hevy hanya bisa dihubungkan dan dipakai di chat pribadi dengan saya.");
        return true;
      }
      if (sub?.toLowerCase() === "putus") {
        await reply(
          disconnectHevy(chat.sender.number, chat.chatId)
            ? `✅ Hevy diputus: API key dan riwayat chat ini dihapus dari server. Buat ulang API key di ${KEY_PAGE} kalau mau key lama tidak berlaku lagi.`
            : "Belum ada akun Hevy yang terhubung.",
        );
      } else if (sub) {
        await linkHevy(chat, sub, reply);
      } else {
        const account = hevyAccount(chat.sender.number);
        await reply(account ? `Hevy terhubung: *${account.name}*\nKirim /hevy putus untuk memutus.` : hevyConnectMessage(allContacts()[0]?.name ?? "admin"));
      }
      return true;
    }
    case "/spotify": {
      if (!spotifyEnabled) return false;
      if (!spotifyAllowed(chat)) {
        await reply("Spotify hanya bisa dihubungkan dan dipakai di chat pribadi dengan saya.");
        return true;
      }
      const account = spotifyAccount(chat.sender.number);
      const action = args[0]?.toLowerCase();
      const who = args.slice(1).join(" ");
      if (action === "putus") {
        const gone = disconnectSpotify(chat.sender.number, outbox);
        await reply(gone ? "✅ Spotify diputus, izin playlist bareng dicabut, dan riwayat chat ini dihapus dari server. Untuk mencabut dari sisi Spotify juga: spotify.com/account/apps" : "Belum ada Spotify yang terhubung.");
      } else if (action === "bareng" && who) {
        await reply(await share(chat.sender, who, outbox));
      } else if (action === "stop" && who) {
        await reply(unshare(chat.sender.number, who));
      } else if (action === "bareng" || action === "stop") {
        const { given, received } = sharesOf(chat.sender.number);
        await reply(
          [
            `Seleramu boleh dipakai: ${given.join(", ") || "belum ada"}`,
            `Boleh kamu pakai: ${received.join(", ") || "belum ada"}`,
            "",
            "/spotify bareng <nama> — izinkan orang itu membuat playlist bareng dari seleramu",
            "/spotify stop <nama> — cabut izinnya",
          ].join("\n"),
        );
      } else if (account) {
        await reply(`Spotify terhubung: ${account.name}\nKirim /spotify bareng <nama> untuk playlist bareng, atau /spotify putus untuk memutus.`);
      } else {
        await reply(spotifyConnectMessage(chat.sender.number, allContacts()[0]?.name ?? "admin"));
      }
      return true;
    }
    case "/shopee": {
      if (!shopeeEnabled) return false;
      if (!shopeeAllowed(chat)) {
        await reply("Toko Shopee hanya bisa dihubungkan dan dipakai di chat pribadi dengan saya.");
        return true;
      }
      const shops = shopeeShops(chat.sender.number);
      const action = args[0]?.toLowerCase();
      if (action === "putus") {
        const gone = disconnectShopee(chat.sender.number, outbox);
        await reply(gone ? `✅ Toko Shopee diputus, dan riwayat chat ini dihapus dari server. Untuk mencabut izinnya dari sisi Shopee juga, buka link ini dan login dengan akun toko:\n${cancelLink()}` : "Belum ada toko Shopee yang terhubung.");
      } else if (action === "tambah" || !shops.length) {
        await reply(shopeeConnectMessage(chat.sender.number, allContacts()[0]?.name ?? "admin"));
      } else {
        await reply(`Toko Shopee terhubung: ${shops.map((s) => s.name).join(", ")}\nKirim /shopee tambah untuk menghubungkan toko lain, atau /shopee putus untuk memutus semuanya.`);
      }
      return true;
    }
    case "/status":
      if (!admin) return false;
      await toAdmin(statusReport());
      return true;
    case "/diam": {
      if (!admin) return false;
      if (!chat.isGroup) {
        await toAdmin("Kirim /diam di grup yang mau didiamkan, misalnya: @Friday /diam 2j\nUntuk menghentikan Friday di semua chat: /stop");
        return true;
      }
      const ms = parseDuration(args.join(" "));
      if (!ms) {
        await toAdmin("Format: /diam 30m, /diam 2j, atau /diam 1h (hari). Tanpa angka = 1 jam, paling lama 7 hari.");
        return true;
      }
      const until = Date.now() + ms;
      pause(chat.chatId, chat.chatName, until);
      await toAdmin(`🤫 Friday diam di *${chat.chatName}* sampai ${formatDateTime(new Date(until))}.\nUntuk mengaktifkannya lebih cepat, kirim @Friday /bangun di grup itu.`);
      return true;
    }
    case "/context": {
      if (!admin) return false;
      if (!chat.isGroup) {
        await toAdmin("Kirim /context on atau /context off di grupnya, misalnya: @Friday /context on");
        return true;
      }
      const choice = args[0]?.toLowerCase();
      if (choice !== "on" && choice !== "off") {
        await toAdmin(`👀 Konteks grup di *${chat.chatName}*: *${contextOn(chat.chatId) ? "on" : "off"}*\nFormat: /context on atau /context off`);
        return true;
      }
      const on = choice === "on";
      if (on === contextOn(chat.chatId)) {
        await toAdmin(`Konteks grup di *${chat.chatName}* sudah *${choice}*.`);
        return true;
      }
      setContext(chat.chatId, on);
      expireSession(chat.chatId); // the group's prompt says which messages Friday sees
      // Everyone in the group is told, since their messages are what Friday starts or stops reading.
      await reply(
        on
          ? `👀 Mulai sekarang ${config.BOT_NAME} ikut membaca semua pesan di grup ini, tidak hanya yang memanggil ${config.BOT_NAME}, supaya lebih paham obrolannya. ${config.BOT_NAME} tetap hanya membalas kalau dipanggil.\nPesan yang tidak memanggil ${config.BOT_NAME} disimpan paling lama 24 jam (${MAX_KEPT} pesan terakhir), lalu ikut dikirim ke Claude (Anthropic) saat ${config.BOT_NAME} dipanggil berikutnya.`
          : `🙈 ${config.BOT_NAME} kembali hanya membaca pesan yang memanggilnya di grup ini. Pesan yang belum terpakai sudah dihapus.`,
      );
      await toAdmin(`👀 Konteks grup di *${chat.chatName}* sekarang *${choice}*.`);
      return true;
    }
    case "/bangun": {
      if (!admin) return false;
      if (!chat.isGroup) {
        await toAdmin("Kirim /bangun di grup yang sedang didiamkan. Kalau Friday dihentikan di semua chat, kirim /lanjut.");
        return true;
      }
      await toAdmin(resume(chat.chatId) ? `🔊 Friday aktif lagi di *${chat.chatName}*.` : `Friday tidak sedang diam di *${chat.chatName}*.`);
      return true;
    }
    case "/style":
    case "/gaya": {
      if (!admin) return false;
      const choice = args[0]?.toLowerCase();
      const options = `Pilihan: ${[...Object.keys(STYLES), "normal"].join(", ")}`;
      const where = chat.isGroup ? `*${chat.chatName}*` : "chat ini";
      if (!choice) {
        await toAdmin(`🎭 Gaya Friday di ${where}: *${styleOf(chat.chatId) ?? "normal"}*\n${options}\nContoh: /style chill`);
        return true;
      }
      if (choice !== "normal" && !isStyle(choice)) {
        await toAdmin(`Gaya "${choice}" tidak ada. ${options}`);
        return true;
      }
      setStyle(chat.chatId, chat.chatName, choice === "normal" ? undefined : choice);
      expireSession(chat.chatId);
      await toAdmin(`🎭 Gaya Friday di ${where} sekarang *${choice}*, mulai pesan berikutnya.`);
      return true;
    }
    case "/switch": {
      // Applies to the chat it's sent in. The admin can use it anywhere, SWITCH_USERS only in their own private chat,
      // and "/switch semua …" (admin) sets the model of every chat that hasn't chosen its own.
      if (!(admin || (!chat.isGroup && config.switchUsers.includes(chat.sender.number)))) return false;
      const answer = chat.isGroup ? toAdmin : reply;
      const everywhere = admin && args[0]?.toLowerCase() === "semua";
      const family = args[everywhere ? 1 : 0]?.toLowerCase();
      const here = chat.isGroup ? `*${chat.chatName}*` : "chat ini";
      const Here = chat.isGroup ? here : "Chat ini";
      const options = `Pilihan: ${FAMILIES.join(", ")}${everywhere ? "" : ", default"}\nContoh: /switch ${everywhere ? "semua " : ""}sonnet`;
      // In a group the admin's details go to their private chat, but the group also sees that its model changed.
      // A private chat without its own choice follows the model the dashboard gave that person, if any.
      const modelHere = () => currentModel(chat.chatId, personOf(chat.chatId, chat.sender.number));
      const before = modelHere();
      const confirmInGroup = async () => {
        const now = modelHere();
        if (chat.isGroup && now !== before) await reply(`🧠 Friday di grup ini sekarang memakai *${now}*.`);
      };
      if (!family) {
        const own = chatModel(chat.chatId);
        const lines = [
          everywhere ? `🧠 Model semua chat: *${currentModel()}*` : `🧠 Model di ${here}: *${modelHere()}*${own ? "" : " (ikut default)"}`,
          ...(admin && !everywhere ? [`Default semua chat: *${currentModel()}* (/switch semua <model>)`] : []),
          options,
        ];
        await answer(lines.join("\n"));
        return true;
      }
      if (family === "default" && !everywhere) {
        setChatModel(chat.chatId, undefined);
        expireSession(chat.chatId);
        await answer(`🧠 ${Here} kembali ikut model default, *${modelHere()}*, mulai pesan berikutnya.`);
        await confirmInGroup();
        return true;
      }
      if (!isFamily(family)) {
        await answer(`Model "${family}" tidak ada.\n${options}`);
        return true;
      }
      try {
        const model = await latestModel(family);
        if (model === (everywhere ? currentModel() : chatModel(chat.chatId))) {
          await answer(`🧠 ${everywhere ? "Semua chat" : Here} sudah memakai *${model}*.`);
          return true;
        }
        if (everywhere) {
          setModel(model);
          expireChatSessions();
          await answer(`🧠 Semua chat sekarang memakai *${model}*, kecuali yang memilih modelnya sendiri, mulai pesan berikutnya. Tiap chat lanjut dari ringkasan singkat obrolan terakhir.`);
        } else {
          setChatModel(chat.chatId, model);
          expireSession(chat.chatId);
          await answer(`🧠 ${Here} sekarang memakai *${model}*, mulai pesan berikutnya. Obrolan lanjut dari ringkasan singkat. Kembali ke default dengan /switch default.`);
        }
        await confirmInGroup();
      } catch (err) {
        await answer(`⚠️ Model gagal diganti: ${err instanceof Error ? err.message : String(err)}`);
      }
      return true;
    }
    case "/stop":
      if (!admin) return false;
      pause(EVERYWHERE, "Semua chat", null);
      await toAdmin("⏸️ Friday berhenti membalas di semua chat (pribadi dan grup), termasuk balasan titip pesan dan tugas terjadwal. Pengingat dan pesan terjadwal tetap terkirim.\nKirim /lanjut untuk menyalakannya lagi.");
      return true;
    case "/lanjut":
      if (!admin) return false;
      await toAdmin(resume(EVERYWHERE) ? "▶️ Friday aktif lagi di semua chat." : "Friday tidak sedang dihentikan.");
      return true;
    case "/backup": {
      if (!admin) return false;
      const file = path.join(os.tmpdir(), `friday-backup-${process.pid}-${Date.now()}.db`);
      try {
        await db.backup(file);
        await outbox.sendFile(outbox.chatIdFor(chat.sender.number), {
          data: fs.readFileSync(file),
          fileName: `friday-backup-${localDay()}.db`,
          mimetype: "application/vnd.sqlite3",
          caption:
            "🗄️ Cadangan database Friday: kontak, ingatan, pengingat, polling, riwayat obrolan dan pemakaian. Login WhatsApp tidak termasuk.\n" +
            "Berisi data pribadi semua pengguna, jadi simpan baik-baik dan jangan diteruskan.",
        });
      } catch (err) {
        console.error("backup failed", err);
        await toAdmin(`⚠️ Cadangan gagal dibuat: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        fs.rmSync(file, { force: true });
      }
      return true;
    }
    case "/dashboard": {
      // The admin is signed in on WhatsApp already: a way back into a dashboard locked by someone guessing passwords,
      // without SSH or a restart. Only from their private chat, where nobody else sees it was needed.
      if (!admin) return false;
      if (chat.isGroup || args[0]?.toLowerCase() !== "buka") {
        await toAdmin("Kirim dari chat pribadi ini: /dashboard buka — membuka blokir masuk dashboard setelah terlalu banyak salah password.");
        return true;
      }
      const lifted = clearSignInBlocks();
      const what = [lifted.addresses > 0 && `${lifted.addresses} IP`, lifted.everyone && "jeda untuk semua IP baru"].filter(Boolean).join(" dan ");
      await toAdmin(
        what
          ? `🔓 Blokir masuk dashboard dibuka (${what}). Silakan masuk lagi sekarang. Kalau percobaan salah password berlanjut, blokirnya bisa muncul lagi; ganti password kalau curiga.`
          : "🔓 Tidak ada blokir masuk dashboard saat ini. Hitungan salah password sudah dikosongkan.",
      );
      return true;
    }
    case "/add": {
      if (!admin) return false;
      const number = args.at(-1) ?? "";
      const name = args.slice(0, -1).join(" ");
      if (!name || !/\d{8,}/.test(number.replace(/\D/g, ""))) {
        await toAdmin("Usage: /add <name> <number with country code>\nExample: /add Mom 6281234567890");
        return true;
      }
      try {
        // Renaming someone goes through /add too; only people new to Friday get the greeting.
        const known = contactByNumber(number.replace(/\D/g, ""));
        const contact = addContact(name, number);
        await toAdmin(`✅ ${contact.name} (+${contact.number}) sudah bisa chat dengan saya.${known ? "" : `\n${await sendWelcome(contact, outbox)}`}`);
      } catch (err) {
        await toAdmin(err instanceof Error ? err.message : String(err));
      }
      return true;
    }
    case "/remove": {
      if (!admin) return false;
      const result = removeContact(args.join(" "));
      if (!result.removed) {
        await toAdmin(result.error ?? "Couldn't remove that contact.");
        return true;
      }
      const { name } = result.removed;
      const purged = await purgeContact(result.removed.number, outbox);
      await toAdmin(
        [
          `✅ ${name} dihapus dari kontak.`,
          `- ${purged.schedules} pengingat, pesan terjadwal dan tugas dihentikan`,
          `- ${purged.memories} ingatan dan ${purged.errands} titip pesan dihapus`,
          "- riwayat obrolan, pengaturan model dan gaya chat pribadinya, berbagi Spotify dan permintaan aksesnya dihapus",
          purged.failed.length
            ? `- ⚠️ gagal diputus: ${purged.failed.join(", ")} (cek log); yang lain sudah diputus`
            : "- akun yang terhubung (Google, Hevy, Spotify, Shopee) diputus",
          "Catatan pemakaian token dan statistiknya tetap disimpan.",
        ].join("\n"),
      );
      return true;
    }
    default:
      return false;
  }
}

/**
 * Checks a Hevy key and links it, answering in the chat. The key goes to Hevy and the database, never to Claude.
 * `amidText` is a key found among other words, which may turn out not to be a key at all.
 */
async function linkHevy(chat: ChatContext, key: string, reply: (text: string) => Promise<void>, amidText = false): Promise<void> {
  if (!isKeyShaped(key)) {
    await reply(`Itu bukan API key Hevy. Salin dari ${KEY_PAGE} lalu kirim: /hevy <api key>`);
    return;
  }
  try {
    const name = await connectHevy(chat.sender.number, chat.chatId, key);
    await reply(
      `✅ Hevy terhubung: *${name}*\nDemi keamanan, hapus pesan berisi API key tadi dari chat ini.\n\nCoba kirim foto catatan latihanmu, atau tulis: "Catat ke Hevy: tadi pagi bench press 80 kg 3x8"`,
    );
  } catch (err) {
    const rejected = err instanceof HevyError && (err.status === 401 || err.status === 403);
    await reply(
      rejected && amidText
        ? `Pesanmu berisi kode yang bentuknya seperti API key Hevy, tapi Hevy menolaknya. Untuk berjaga-jaga pesan itu tidak saya proses. Kalau itu bukan API key, kirim lagi tanpa kode itu; kalau memang API key, salin yang aktif dari ${KEY_PAGE} lalu kirim: /hevy <api key>`
        : rejected
          ? `API key itu ditolak Hevy. Salin key yang aktif dari ${KEY_PAGE} (perlu Hevy Pro), lalu kirim lagi: /hevy <api key>`
          : "Hevy tidak bisa dihubungi sekarang, jadi belum terhubung. Coba lagi sebentar lagi.",
    );
  }
}

type ImageType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

/** Passes JPEG/PNG/GIF/WebP under 5 MB through; converts anything else (or bigger) to a JPEG Claude can read. */
async function readableImage(mimetype: string, data: Buffer): Promise<{ mimetype: ImageType; data: Buffer } | undefined> {
  if (IMAGE_TYPES.has(mimetype) && data.length <= MAX_IMAGE_BYTES) return { mimetype: mimetype as ImageType, data };
  try {
    const jpeg = await sharp(data, { limitInputPixels: MAX_IMAGE_PIXELS }).rotate().resize(2048, 2048, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    return { mimetype: "image/jpeg", data: jpeg };
  } catch {
    return undefined;
  }
}

/**
 * Downloads an attachment, at most `maxBytes` of it. A failure is only logged: what a failed download says can come from
 * whoever sent the message, so Claude only hears that it failed.
 */
async function fetchMedia(media: Media, maxBytes: number): Promise<Buffer | "too large" | "failed"> {
  try {
    const data = await media.download(maxBytes);
    return data && data.length <= maxBytes ? data : "too large";
  } catch (err) {
    console.warn(`Couldn't download an attachment (${media.kind}, ${media.mimetype}):`, err instanceof Error ? err.message : err);
    return "failed";
  }
}

const couldNotDownload = (what: string) => `[They sent ${what} that couldn't be downloaded; ask them to send it again.]`;

/** A voice note as a line Claude can read: its transcript, or why there isn't one. */
async function voiceNote(media: Media): Promise<string> {
  if (!transcriptionEnabled) return "[They sent a voice note, which you can't listen to (transcription isn't set up). Ask them to type it.]";
  const tooLong = "[They sent a voice note that's too long to transcribe. Ask them to send it in shorter parts or type it.]";
  if ((media.size ?? 0) > MAX_VOICE_BYTES) return tooLong;
  const started = Date.now();
  const audio = await fetchMedia(media, MAX_VOICE_BYTES);
  if (audio === "too large") return tooLong;
  if (audio === "failed") {
    recordTool("voice_note", false, Date.now() - started);
    return couldNotDownload("a voice note");
  }
  try {
    const text = await transcribe(audio);
    recordTool("voice_note", true, Date.now() - started);
    return text
      ? `[Voice note, transcribed automatically (may contain small mistakes): "${text}"]`
      : "[They sent a voice note with no recognisable speech.]";
  } catch (err) {
    recordTool("voice_note", false, Date.now() - started);
    // transcribe's own readable reasons (e.g. the day's allowance is used up); download errors never get here.
    return `[They sent a voice note that couldn't be transcribed: ${err instanceof Error ? err.message : err} Ask them to type it.]`;
  }
}

/** Which of Friday's readers opens an attachment that isn't a voice note or video, if any. */
function readerFor(media: Media): "image" | "pdf" | "xlsx" | "docx" | "text" | undefined {
  if (media.kind === "image" || media.kind === "sticker") return "image";
  if (media.mimetype === "application/pdf") return "pdf";
  if (media.mimetype === XLSX_MIME || /\.xlsx$/i.test(media.fileName ?? "")) return "xlsx";
  if (media.mimetype === DOCX_MIME || /\.docx$/i.test(media.fileName ?? "")) return "docx";
  if (media.mimetype.startsWith("text/") || TEXT_FILE.test(media.fileName ?? "")) return "text";
  return undefined;
}

/** Builds Claude's user turn: attachments first, then the stamped text. */
async function toContent(msg: Incoming): Promise<BetaContentBlockParam[] | undefined> {
  const blocks: BetaContentBlockParam[] = [];
  const notes: string[] = [];
  const media = msg.media;

  if (media) {
    const name = media.fileName ? ` "${media.fileName}"` : "";
    const reader = media.kind === "audio" || media.kind === "video" ? undefined : readerFor(media);
    const what = reader === "image" ? "an image" : `a file${name}`;
    const tooLarge = `[They sent ${what} that's too large for you to open (over 20 MB).]`;
    if (media.kind === "audio") notes.push(await voiceNote(media));
    else if (media.kind === "video") notes.push("[They sent a video, which you can't watch.]");
    else if (!reader) {
      notes.push(`[They sent a file${name} (${media.mimetype}) that you can't open. You can read PDFs, Word (.docx), Excel (.xlsx), images and text files; suggest sending one of those.]`);
    } else if ((media.size ?? 0) > MAX_FILE_BYTES) notes.push(tooLarge);
    else {
      // Images too: readableImage shrinks anything over MAX_IMAGE_BYTES.
      const data = await fetchMedia(media, MAX_FILE_BYTES);
      if (data === "too large") notes.push(tooLarge);
      else if (data === "failed") notes.push(couldNotDownload(what));
      else if (reader === "image") {
        const image = await readableImage(media.mimetype.split(";")[0], data);
        if (image) {
          blocks.push({ type: "image", source: { type: "base64", media_type: image.mimetype, data: image.data.toString("base64") } });
          if (imagesEnabled) notes.push(`[The photo above is image #${saveImage(msg.chat.chatId, image.mimetype, image.data)}.]`);
        } else notes.push("[They sent an image you can't open (unsupported format).]");
      } else if (reader === "pdf") {
        blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: data.toString("base64") }, title: media.fileName });
      } else if (reader === "xlsx") {
        const extracted = await readXlsx(data);
        if (extracted) blocks.push({ type: "document", source: { type: "text", media_type: "text/plain", data: extracted }, title: media.fileName });
        else notes.push(`[They sent an Excel file${name} that couldn't be read (may be corrupted, password-protected or too big). Ask them to send a CSV or PDF.]`);
      } else if (reader === "docx") {
        const extracted = await readDocx(data);
        if (extracted) blocks.push({ type: "document", source: { type: "text", media_type: "text/plain", data: extracted }, title: media.fileName });
        else notes.push(`[They sent a Word file${name} that couldn't be read (may be corrupted, password-protected or too big). Ask them to send a PDF.]`);
      } else {
        // Clipped like Word and Excel: a big CSV would otherwise cost hundreds of thousands of tokens on every step.
        blocks.push({ type: "document", source: { type: "text", media_type: "text/plain", data: clipAttachment(data.toString("utf8")) }, title: media.fileName });
      }
    }
  }

  if (!msg.text && blocks.length === 0 && notes.length === 0) return undefined;

  let text = `[${nowStamp()}] ${msg.chat.sender.name}: ${msg.text}`.trimEnd();
  if (msg.quoted) text += `\n(Replying to: "${msg.quoted.length > 1500 ? `${clip(msg.quoted, 1500)}…` : msg.quoted}")`;
  if (notes.length) text += `\n${notes.join("\n")}`;
  blocks.push({ type: "text", text });
  return blocks;
}
