import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import makeWASocket, {
  Browsers,
  DEF_MEDIA_HOST,
  DEFAULT_ORIGIN,
  decryptPollVote,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  getMediaKeys,
  getUrlFromDirectPath,
  isJidGroup,
  isLidUser,
  isPnUser,
  jidDecode,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  sha256,
  useMultiFileAuthState,
  type MediaType,
  type WAMessage,
  type WAMessageContent,
  type WASocket,
} from "baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import type { Incoming, Media } from "./bot.js";
import type { CatalogItem, Product as CatalogProduct } from "./catalog.js";
import { config } from "./config.js";
import { contactByNumber, isAdmin } from "./contacts.js";
import { noteWhatsApp } from "./monitor.js";
import { pollByMessage, recordVote, type Poll } from "./polls.js";
import { loadSession } from "./session.js";
import type { Outbox } from "./types.js";

const logger = pino({ level: "warn" });
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NAME_TRIGGER = new RegExp(
  `^\\s*(?:(?:hey|hi|hai|halo|hello|ok|oke)\\s+${escape(config.BOT_NAME)}\\b|${escape(config.BOT_NAME)}\\s*[,:!?])`,
  "i",
);

function textOf(content: WAMessageContent | undefined): string {
  return (
    content?.conversation ??
    content?.extendedTextMessage?.text ??
    content?.imageMessage?.caption ??
    content?.videoMessage?.caption ??
    content?.documentMessage?.caption ??
    ""
  );
}

/**
 * The options someone chose in one of our polls, or undefined if the vote can't be read. A vote is encrypted for the
 * poll's and the voter's ids, and WhatsApp may use either a phone-number id or a LID for each, so every pair is tried.
 */
export function readVote(
  vote: { encPayload?: Uint8Array | null; encIv?: Uint8Array | null },
  poll: Poll,
  creatorIds: string[],
  voterIds: string[],
): string[] | undefined {
  if (!vote.encPayload || !vote.encIv) return undefined;
  for (const pollCreatorJid of creatorIds) {
    for (const voterJid of voterIds) {
      try {
        const { selectedOptions } = decryptPollVote(
          { encPayload: vote.encPayload, encIv: vote.encIv },
          { pollCreatorJid, pollMsgId: poll.msg_id, pollEncKey: poll.secret, voterJid },
        );
        const chosen = (selectedOptions ?? []).map((hash) => Buffer.from(hash));
        return poll.options.filter((option) => chosen.some((hash) => hash.equals(sha256(Buffer.from(option)))));
      } catch {
        // wrong pair of ids: the decryption check fails, try the next
      }
    }
  }
  return undefined;
}

/** How long one attachment may take to arrive, a re-upload request included; then the chat's turn goes on without it. */
const MEDIA_TIMEOUT_MS = 90_000;
const MEDIA_KINDS = ["image", "document", "audio", "video", "sticker"] as const;
type MediaFields = { url?: string | null; directPath?: string | null; mediaKey?: Uint8Array | null };

/** The attachment in a message, if any: its kind and the fields that say where it is and how it's encrypted. */
function mediaIn(content: WAMessageContent | undefined) {
  for (const kind of MEDIA_KINDS) {
    const m = content?.[`${kind}Message`];
    if (m) return { kind, m };
  }
  return undefined;
}

const isWhatsAppHost = (hostname: string) => hostname.endsWith(".whatsapp.net");

/**
 * Where an attachment is fetched from: WhatsApp's own media servers only. The sender's client writes `url` and
 * `directPath` into the message, and a modified one can point them anywhere (a service on Friday's own server, say), so
 * the path must be a path and the host, when the message names one, WhatsApp's.
 */
export function mediaUrl(media: MediaFields): string | undefined {
  const { directPath, url } = media;
  if (!directPath?.startsWith("/") || directPath.startsWith("//")) return undefined;
  let host = DEF_MEDIA_HOST;
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    if (parsed.protocol !== "https:" || !isWhatsAppHost(parsed.hostname)) return undefined;
    host = parsed.hostname;
  }
  const target = new URL(getUrlFromDirectPath(directPath, host));
  return isWhatsAppHost(target.hostname) && !target.port ? target.href : undefined;
}

/** `promise`, or a rejection once `signal` aborts (for waits that can't be cancelled themselves). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** An attachment's encrypted bytes, "gone" when WhatsApp no longer has them, or undefined past what `maxBytes` allows. */
async function fetchEncrypted(media: MediaFields, maxBytes: number, signal: AbortSignal): Promise<Buffer | "gone" | undefined> {
  const url = mediaUrl(media);
  if (!url) throw new Error("Refused to download an attachment from outside WhatsApp's media servers.");
  const res = await fetch(url, { headers: { Origin: DEFAULT_ORIGIN }, signal });
  if (res.status === 404 || res.status === 410) {
    await res.body?.cancel();
    return "gone";
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new Error(`WhatsApp's media server answered ${res.status}.`);
  }
  // On top of the file: AES padding (up to 16 bytes) and a 10-byte MAC. Leaving the loop early cancels the download.
  const limit = maxBytes + 26;
  const chunks: Uint8Array[] = [];
  let received = 0;
  for await (const chunk of res.body) {
    received += chunk.byteLength;
    if (received > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Downloads and decrypts an attachment as Baileys' downloadMediaMessage does, but only from WhatsApp's servers
 * (mediaUrl), never more than `maxBytes` whatever size the message declares (undefined once it's over), and within one
 * time limit that includes asking the sender's phone to upload expired media again (`reupload`), which Baileys would
 * wait for forever.
 */
export async function downloadMedia(
  media: MediaFields,
  type: MediaType,
  maxBytes: number,
  reupload?: () => Promise<MediaFields>,
  timeoutMs = MEDIA_TIMEOUT_MS,
): Promise<Buffer | undefined> {
  // A timer of our own rather than AbortSignal.timeout, whose timer doesn't keep Node running while it waits.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error(`The attachment took longer than ${timeoutMs / 1000} s.`)), timeoutMs);
  const { signal } = timeout;
  let encrypted: Buffer | "gone" | undefined;
  try {
    encrypted = await fetchEncrypted(media, maxBytes, signal);
    if (encrypted === "gone" && reupload) {
      media = await abortable(reupload(), signal);
      encrypted = await fetchEncrypted(media, maxBytes, signal);
    }
  } finally {
    clearTimeout(timer);
  }
  if (encrypted === "gone") throw new Error("The attachment is no longer on WhatsApp's media servers.");
  if (!encrypted) return undefined;
  const { cipherKey, iv } = await getMediaKeys(media.mediaKey, type);
  // Only whole AES blocks are decrypted; what's left after them is the MAC (Baileys doesn't check it either).
  const blocks = encrypted.subarray(0, encrypted.length - (encrypted.length % 16));
  const decipher = createDecipheriv("aes-256-cbc", cipherKey, iv);
  const data = Buffer.concat([decipher.update(blocks), decipher.final()]);
  return data.length <= maxBytes ? data : undefined;
}

/**
 * Runs each chat's `read`s one after another, in the order they were asked for: the next starts once the one before has
 * settled, and after whoever asked for that one has seen its result. Reading a message can wait on a lookup (a sender's
 * number, a group's name), and a later message of the chat must not overtake it on its way to the chat's queue.
 */
export function inChatOrder<T>(): (chatId: string, read: () => Promise<T>) => Promise<T> {
  const last = new Map<string, Promise<T>>();
  return (chatId, read) => {
    const next = (last.get(chatId) ?? Promise.resolve()).then(read, read);
    last.set(chatId, next);
    const forget = () => void (last.get(chatId) === next && last.delete(chatId));
    next.then(forget, forget);
    return next;
  };
}

/** Group names by id, looked up once. A lookup that fails isn't kept, so the next message tries again. */
export function groupNameCache(lookup: (jid: string) => Promise<string | undefined>) {
  const names = new Map<string, string>();
  return {
    async get(jid: string): Promise<string> {
      const known = names.get(jid);
      if (known) return known;
      const subject = await lookup(jid).catch(() => undefined);
      if (subject) names.set(jid, subject);
      return subject ?? "group";
    },
    /** A group's new name, from WhatsApp's own update. */
    set(jid: string, subject: string) {
      names.set(jid, subject);
    },
  };
}

// Catalog items list features, not goods: no price (WhatsApp then shows none) and no country of origin.
const toProduct = (item: CatalogItem, image: { url: string }) =>
  ({ name: item.name, description: item.description, retailerId: item.id, images: [image] }) as unknown as Parameters<WASocket["productUpdate"]>[1];
// Baileys returns nothing when WhatsApp doesn't answer within a minute, then fails reading the missing reply.
const unanswered = <T>(request: Promise<T>) =>
  request.catch((err: unknown) => {
    throw err instanceof TypeError ? new Error("WhatsApp tidak menjawab dalam 1 menit") : err;
  });
const fromProduct = (p: Awaited<ReturnType<WASocket["productCreate"]>>): CatalogProduct => ({
  id: p.id,
  retailerId: p.retailerId,
  name: p.name,
  description: p.description,
  status: p.reviewStatus?.whatsapp,
});

/**
 * The WhatsApp Web version to connect as. WhatsApp refuses old ones with a 405 (since 1 Dec 2026 the one Baileys
 * publishes, which is only bumped by hand), so ask WhatsApp itself. Neither lookup throws: each answers with the
 * version bundled in Baileys when it fails, and isLatest says which it was.
 */
async function webVersion() {
  const live = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) });
  if (live.isLatest) return live.version;
  console.warn("Couldn't look up the live WhatsApp Web version, using the one Baileys publishes.", live.error);
  return (await fetchLatestBaileysVersion()).version;
}

// Reconnecting: quickly at first, then less and less often, so a long outage doesn't hammer WhatsApp. "Replaced" (440:
// another copy of Friday, or WhatsApp Web, took over the login) and "forbidden" (403: WhatsApp refused this number)
// won't fix themselves in seconds, and two copies retrying fast would keep kicking each other off, so those start slow.
const FIRST_DELAY_MS = 3000;
const MAX_DELAY_MS = 5 * 60_000;
const SLOW_FIRST_DELAY_MS = 5 * 60_000;
const SLOW_MAX_DELAY_MS = 30 * 60_000;

/** What a closed connection means for the dashboard, from its disconnect status code. */
export function closedState(status: number | undefined): "loggedOut" | "replaced" | "forbidden" | "closed" {
  if (status === DisconnectReason.loggedOut) return "loggedOut";
  if (status === DisconnectReason.connectionReplaced) return "replaced";
  if (status === DisconnectReason.forbidden) return "forbidden";
  return "closed";
}

/**
 * How long to wait before reconnecting after the `attempt`-th close in a row (0 = the first since the connection was
 * last open). Doubles each time up to a cap, with ±20% jitter so retries don't line up. A restart WhatsApp asks for
 * happens at once, and a log-out waits 3 s for the new QR code, as before.
 */
export function reconnectDelay(attempt: number, status: number | undefined, random = Math.random): number {
  if (status === DisconnectReason.restartRequired) return 0;
  if (status === DisconnectReason.loggedOut) return FIRST_DELAY_MS;
  const slow = status === DisconnectReason.connectionReplaced || status === DisconnectReason.forbidden;
  const [first, max] = slow ? [SLOW_FIRST_DELAY_MS, SLOW_MAX_DELAY_MS] : [FIRST_DELAY_MS, MAX_DELAY_MS];
  const base = Math.min(max, first * 2 ** Math.min(attempt, 20));
  return Math.round(base * (0.8 + 0.4 * random()));
}

let stopReceivingNow: (() => void) | undefined;

/**
 * For shutting down: WhatsApp stops handing Friday new messages, while replies in progress can still be sent. New
 * messages aren't acknowledged, so WhatsApp delivers them again once Friday is back, and a connection that closes
 * isn't reopened. The login is kept.
 */
export function stopReceiving(): void {
  stopReceivingNow?.();
}

/** Connects to WhatsApp as a linked device and feeds incoming messages to `onMessage`. */
export async function startWhatsApp(onMessage: (msg: Incoming, outbox: Outbox) => void): Promise<Outbox> {
  let sock: WASocket;
  const groupNames = groupNameCache((jid) => sock.groupMetadata(jid).then((meta) => meta.subject));
  const readInOrder = inChatOrder<Incoming | undefined>();
  let closesInARow = 0;
  let stopping = false;
  stopReceivingNow = () => {
    stopping = true;
    // Baileys acknowledges a message as it reads it; without its listener it reads none, so none is acknowledged.
    sock?.ws.removeAllListeners("CB:message");
  };

  const outbox: Outbox = {
    async sendText(chatId, text, quote) {
      await sock.sendMessage(chatId, { text, linkPreview: null }, quote ? { quoted: quote as WAMessage } : undefined);
    },
    async sendProgress(chatId, text, quote) {
      const sent = await sock.sendMessage(chatId, { text, linkPreview: null }, quote ? { quoted: quote as WAMessage } : undefined).catch(() => undefined);
      if (!sent?.key) return undefined;
      return {
        async update(next) {
          await sock.sendMessage(chatId, { text: next, linkPreview: null, edit: sent.key }).catch(() => {});
        },
        async replace(finalText) {
          try {
            await sock.sendMessage(chatId, { text: finalText, linkPreview: null, edit: sent.key });
            return true;
          } catch {
            return false;
          }
        },
      };
    },
    async sendFile(chatId, file) {
      await sock.sendMessage(chatId, { document: file.data, mimetype: file.mimetype, fileName: file.fileName, caption: file.caption });
    },
    async sendImage(chatId, image) {
      await sock.sendMessage(chatId, { image: image.data, mimetype: image.mimetype, caption: image.caption });
    },
    async typing(chatId) {
      await sock.sendPresenceUpdate("composing", chatId).catch(() => {});
    },
    chatIdFor: (number) => `${number}@s.whatsapp.net`,
    async isOnWhatsApp(number) {
      const [result] = (await sock.onWhatsApp(number).catch(() => undefined)) ?? [];
      return result?.exists;
    },
    async setProfilePicture(image) {
      await sock.updateProfilePicture(jidNormalizedUser(sock.user!.id), image);
    },
    async sendPoll(chatId, poll) {
      const secret = randomBytes(32);
      const sent = await sock.sendMessage(chatId, {
        poll: { name: poll.question, values: poll.options, selectableCount: poll.multiple ? 0 : 1, messageSecret: secret },
      });
      if (!sent?.key.id) throw new Error("WhatsApp didn't accept the poll.");
      return { messageId: sent.key.id, secret };
    },
    async groups() {
      const groups = await sock.groupFetchAllParticipating();
      return Object.values(groups).map((g) => ({ id: g.id, name: g.subject, size: Math.max(0, g.participants.length - 1) }));
    },
    async groupSize(chatId) {
      const meta = await sock.groupMetadata(chatId).catch(() => undefined);
      return meta ? meta.participants.length - 1 : undefined;
    },
    catalog: {
      async list() {
        const { products } = await sock.getCatalog({ limit: 100 });
        return products.map(fromProduct);
      },
      async create(item, image) {
        const picture = await uploadCatalogImage(image);
        console.log(`catalog: ${item.id} picture uploaded, creating the item`);
        return fromProduct(await unanswered(sock.productCreate({ ...toProduct(item, picture), originCountryCode: undefined })));
      },
      async update(productId, item, image) {
        return fromProduct(await unanswered(sock.productUpdate(productId, toProduct(item, await uploadCatalogImage(image)))));
      },
    },
  };

  /**
   * Uploads a catalog picture ourselves: Baileys' own product upload sends its temp file before writing it out, so
   * WhatsApp gets an empty file. A finished .whatsapp.net URL makes Baileys skip its upload.
   */
  async function uploadCatalogImage(image: Buffer): Promise<{ url: string }> {
    const file = path.join(os.tmpdir(), `friday-catalog-${randomBytes(8).toString("hex")}`);
    fs.writeFileSync(file, image);
    try {
      console.log(`catalog: uploading a ${Math.round(image.length / 1024)} KB picture`);
      const { directPath } = await sock.waUploadToServer(file, {
        mediaType: "product-catalog-image",
        fileEncSha256B64: createHash("sha256").update(image).digest("base64"),
        timeoutMs: 30_000,
      });
      return { url: getUrlFromDirectPath(directPath) };
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  /** Phone number (digits) behind a sender id; WhatsApp sometimes hides it behind a "LID". */
  async function phoneNumberOf(jid: string, alt: string | undefined): Promise<string> {
    if (alt && isPnUser(alt)) return jidDecode(alt)!.user;
    if (isLidUser(jid)) {
      const pn = await sock.signalRepository.lidMapping.getPNForLID(jid).catch(() => null);
      if (pn) return jidDecode(pn)!.user;
    }
    return jidDecode(jid)?.user ?? jid;
  }

  const groupName = (jid: string) => groupNames.get(jid);

  function mediaOf(message: WAMessage, content: WAMessageContent | undefined): Media | undefined {
    const found = mediaIn(content);
    if (!found) return undefined;
    const { kind, m } = found;
    // Media gone from WhatsApp's servers (an old photo replied to) is asked of the sender's phone again; the new address
    // it answers with is checked like the first.
    const reupload = async () => mediaIn(normalizeMessageContent((await sock.updateMediaMessage(message)).message))?.m ?? m;
    return {
      kind,
      mimetype: m.mimetype ?? "application/octet-stream",
      fileName: "fileName" in m ? (m.fileName ?? undefined) : undefined,
      size: m.fileLength ? Number(m.fileLength) : undefined,
      download: (maxBytes) => downloadMedia(m, kind, maxBytes, reupload),
    };
  }

  /** A vote in one of our polls: stored without involving Claude (or answering it). */
  async function saveVote(m: WAMessage, update: NonNullable<WAMessageContent["pollUpdateMessage"]>): Promise<void> {
    const poll = update.pollCreationMessageKey?.id ? pollByMessage(update.pollCreationMessageKey.id) : undefined;
    const chatId = m.key.remoteJid;
    if (!poll || !update.vote || !chatId || poll.chat_id !== chatId) return;
    const isGroup = !!isJidGroup(chatId);
    const ids = (jids: (string | null | undefined)[]) => [...new Set(jids.filter((j): j is string => !!j).map((j) => jidNormalizedUser(j)))];
    const choices = readVote(
      update.vote,
      poll,
      ids([sock.user?.id, sock.user?.lid]),
      ids(isGroup ? [m.key.participant, m.key.participantAlt] : [m.key.remoteJid, m.key.remoteJidAlt]),
    );
    if (!choices) {
      console.error(`Couldn't read a vote in poll #${poll.id}`);
      return;
    }
    const number = await phoneNumberOf(isGroup ? (m.key.participant ?? "") : chatId, isGroup ? m.key.participantAlt : m.key.remoteJidAlt);
    recordVote(poll.id, number, m.pushName ?? undefined, choices);
  }

  /** Reads a message for bot.ts; each chat's messages come out in the order they arrived (inChatOrder). */
  function toIncoming(m: WAMessage): Promise<Incoming | undefined> {
    return readInOrder(m.key.remoteJid ?? "", () => readIncoming(m));
  }

  async function readIncoming(m: WAMessage): Promise<Incoming | undefined> {
    const chatId = m.key.remoteJid;
    if (!m.message || m.key.fromMe || !chatId || chatId.endsWith("@broadcast") || chatId.endsWith("@newsletter")) return;
    const content = normalizeMessageContent(m.message);
    if (!content || content.protocolMessage || content.reactionMessage) return;

    const isGroup = !!isJidGroup(chatId);
    const number = await phoneNumberOf(isGroup ? (m.key.participant ?? "") : chatId, isGroup ? m.key.participantAlt : m.key.remoteJidAlt);
    const contact = contactByNumber(number);
    const sender = { number, name: contact?.name ?? m.pushName ?? `+${number}`, isContact: !!contact };

    const info =
      content.extendedTextMessage?.contextInfo ??
      content.imageMessage?.contextInfo ??
      content.documentMessage?.contextInfo ??
      content.videoMessage?.contextInfo ??
      content.audioMessage?.contextInfo ??
      undefined;
    const me = [sock.user?.id, sock.user?.lid].filter((j): j is string => !!j).map((j) => jidNormalizedUser(j));
    const mentioned = !!info?.mentionedJid?.some((j) => me.includes(jidNormalizedUser(j)));
    const repliedToMe = !!info?.participant && me.includes(jidNormalizedUser(info.participant));

    let text = textOf(content);
    for (const jid of me) text = text.replace(new RegExp(`@${jidDecode(jid)!.user}\\b`, "g"), "");
    text = text.trim();
    const addressed = !isGroup || mentioned || repliedToMe || NAME_TRIGGER.test(text);

    // A question about a quoted photo/file ("@Friday what's this?") uses the quoted attachment.
    const quoted = normalizeMessageContent(info?.quotedMessage ?? undefined);
    let media = mediaOf(m, content);
    if (!media && quoted && info?.stanzaId) {
      media = mediaOf({ key: { remoteJid: chatId, id: info.stanzaId, participant: info.participant }, message: quoted }, quoted);
    }

    if (addressed && (isGroup || sender.isContact)) void sock.readMessages([m.key]).catch(() => {});

    return {
      chat: {
        chatId,
        isGroup,
        chatName: isGroup ? await groupName(chatId) : sender.name,
        sender,
        replyTo: isGroup ? m : undefined,
      },
      text,
      quoted: textOf(quoted) || undefined,
      media,
      addressed,
    };
  }

  /** A reconnect that fails before a connection even starts is retried later, instead of leaving Friday offline. */
  function reconnectIn(delay: number): void {
    setTimeout(() => {
      if (stopping) return;
      connect().catch((err) => {
        console.error("Couldn't reconnect to WhatsApp", err);
        reconnectIn(reconnectDelay(closesInARow++, undefined));
      });
    }, delay);
  }

  async function connect(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
    const version = await webVersion();
    sock = makeWASocket({
      version,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
      logger,
      browser: Browsers.macOS("Chrome"), // a web-browser identity; linking by pairing code fails for "Desktop"
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    const current = sock;
    if (stopping) stopReceivingNow?.(); // shutdown began while this connection was being set up
    let pairingRequested = false;

    current.ev.on("creds.update", saveCreds);
    noteWhatsApp("connecting");
    current.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
      if (qr) noteWhatsApp("waitingForScan");
      if (qr && config.pairingNumber && !pairingRequested) {
        pairingRequested = true;
        const code = await current.requestPairingCode(config.pairingNumber);
        console.log(`\n🔗 Pairing code: ${code}\nOn the bot's phone: WhatsApp → Settings → Linked devices → Link a device → "Link with phone number instead".\n`);
      } else if (qr && !config.pairingNumber) {
        console.log("\n🔗 Scan this QR code with the bot's WhatsApp: Settings → Linked devices → Link a device\n");
        qrcode.generate(qr, { small: true });
      }
      if (connection === "open") {
        closesInARow = 0;
        const number = jidDecode(current.user!.id)?.user;
        noteWhatsApp("open", number);
        console.log(`✅ Connected to WhatsApp as +${number}`);
      }
      if (connection === "close") {
        const status = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        const state = closedState(status);
        noteWhatsApp(state, String(status ?? "unknown"));
        if (stopping) return; // shutting down: stay closed
        const delay = reconnectDelay(closesInARow++, status);
        const wait = delay >= 60_000 ? `${Math.round(delay / 60_000)} min` : `${Math.round(delay / 1000)} s`;
        if (state === "loggedOut") {
          closesInARow = 0;
          console.log("WhatsApp logged this device out. Clearing the old login; scan the new QR code to link again.");
          fs.rmSync(config.authDir, { recursive: true, force: true });
        } else if (state === "replaced") {
          console.error(`WhatsApp connection replaced (440): another copy of Friday or WhatsApp Web took over this login. Retrying in ${wait}.`);
        } else if (state === "forbidden") {
          console.error(`WhatsApp refused this number (403). Retrying in ${wait}; check the bot's phone.`);
        } else {
          console.log(`WhatsApp connection closed (${status ?? "unknown reason"}), reconnecting in ${wait}…`);
        }
        reconnectIn(delay);
      }
    });
    // Only the admin may add Friday to groups: anyone else's group is left at once (every message there costs Claude
    // credit). Both events can report the same add, so each group is handled once.
    const isMe = (jid: string | undefined) =>
      !!jid && [current.user?.id, current.user?.lid].some((me) => me && jidNormalizedUser(me) === jidNormalizedUser(jid));
    const guarded = new Set<string>();
    async function guardGroup(groupId: string, author: string | undefined, authorPn: string | undefined) {
      if (!author || guarded.has(groupId)) return; // unknown adder (e.g. a resync of an old group): leave it alone
      guarded.add(groupId);
      const adder = await phoneNumberOf(author, authorPn);
      if (isAdmin(adder)) return;
      const name = await groupName(groupId);
      console.log(`+${adder} added me to the group "${name}"; leaving, since only the admin may add me to groups.`);
      await current.sendMessage(groupId, { text: `Maaf, saya hanya bisa ditambahkan ke grup oleh pemilik saya. Saya keluar dulu ya. 👋` }).catch(() => {});
      await current.groupLeave(groupId).catch((err) => console.error(`Couldn't leave "${name}"`, err));
      const admin = config.contacts[0];
      if (admin) {
        const who = contactByNumber(adder)?.name ?? `+${adder}`;
        await outbox.sendText(outbox.chatIdFor(admin.number), `⚠️ ${who} menambahkan saya ke grup "${name}". Saya sudah keluar. Kalau grup itu memang boleh, tambahkan saya sendiri.`).catch(() => {});
      }
    }
    current.ev.on("group-participants.update", ({ id, author, authorPn, participants, action }) => {
      if (action === "add" && participants.some((p) => isMe(p.id) || isMe(p.phoneNumber) || isMe(p.lid))) void guardGroup(id, author, authorPn);
    });
    current.ev.on("groups.upsert", (groups) => {
      // This also fires when WhatsApp resends info about groups Friday is already in; never leave one it has talked in.
      for (const g of groups) if (!loadSession(g.id)) void guardGroup(g.id, g.author, g.authorPn);
    });
    current.ev.on("groups.update", (updates) => {
      for (const g of updates) if (g.id && g.subject) groupNames.set(g.id, g.subject);
    });

    current.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify") return;
      for (const m of messages) {
        const vote = m.key.fromMe ? undefined : normalizeMessageContent(m.message)?.pollUpdateMessage;
        if (vote) {
          saveVote(m, vote).catch((err) => console.error("Couldn't save a poll vote", err));
          continue;
        }
        toIncoming(m)
          .then((incoming) => incoming && onMessage(incoming, outbox))
          .catch((err) => console.error("Couldn't read an incoming message", err));
      }
    });
  }

  await connect();
  return outbox;
}
