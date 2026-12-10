import { createHash } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import net from "node:net";
import path from "node:path";
import { config } from "../config.js";
import { contactByNumber, isAdmin, setDisabled } from "../contacts.js";
import { chatModel, currentModel, isFamily, latestModel, personModel, setChatModel, setModel, setPersonModel } from "../model.js";
import { activePauses, EVERYWHERE, pause, resume } from "../pause.js";
import { expireChatSessions, expireSession } from "../session.js";
import { formatDateTime } from "../time.js";
import type { Outbox } from "../types.js";
import { dayTokens } from "../usage.js";
import {
  dashboardConfigured,
  endOtherSessions,
  endSession,
  loginAllowed,
  noteFailure,
  sameSecret,
  SESSION_MAX_MS,
  sessionFor,
  signIn,
  type Block,
  type Session,
} from "./auth.js";
import { cachedSnapshot, chatNameOf, forgetSnapshots, privateChatsOf } from "./data.js";
import { ACTIONS, DEFAULT_MODEL, FLASHES, RANGES, type AdminAction, type Flash, type LoginView, type RangeDays, type Section, type ViewContext } from "./types.js";
import { renderDashboard, renderLogin, renderMain, renderMessage } from "./view.js";

// The dashboard's requests (PUBLIC_URL/admin, through nginx): sign-in, sessions, the few emergency actions and the
// dashboard's own files. Friday sends every security header itself; nginx adds only Cross-Origin-Resource-Policy.

export const isAdminPath = (pathname: string) => pathname === "/admin" || pathname.startsWith("/admin/");

// ── Files ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const ASSETS_DIR = path.join(import.meta.dirname, "assets");
const ASSET_NAME = /^[a-z0-9-]+\.(css|js|woff2|txt|svg)$/;
const ASSET_TYPES: Record<string, string> = {
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  woff2: "font/woff2",
  txt: "text/plain; charset=utf-8",
  svg: "image/svg+xml",
};

type Asset = { body: Buffer; type: string; version: string };

// Read once at startup. A file's version is a hash of its content, so browsers can keep it until it changes.
function loadAssets(): Map<string, Asset> {
  const assets = new Map<string, Asset>();
  try {
    for (const entry of fs.readdirSync(ASSETS_DIR, { withFileTypes: true })) {
      const extension = ASSET_NAME.exec(entry.name)?.[1];
      if (!extension || !entry.isFile()) continue;
      const body = fs.readFileSync(path.join(ASSETS_DIR, entry.name));
      assets.set(entry.name, { body, type: ASSET_TYPES[extension], version: createHash("sha256").update(body).digest("hex").slice(0, 10) });
    }
  } catch (err) {
    // A dashboard without its styles is better than Friday not starting.
    console.warn("Couldn't read the dashboard's files:", err instanceof Error ? err.message : err);
  }
  return assets;
}

const assets = loadAssets();

/** asset("dashboard.css") → "/admin/assets/dashboard.css?v=<hash>": cached for good, refetched when it changes. */
export function asset(file: string): string {
  const version = assets.get(file)?.version;
  return `/admin/assets/${file}${version ? `?v=${version}` : ""}`;
}

// ── Replies ───────────────────────────────────────────────────────────────────────────────────────────────────────

type Reply = { status: number; headers?: Record<string, string>; body?: string | Buffer };

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  // Once seen over HTTPS, the browser never asks for this site over plain http again, so the sign-in can't be
  // intercepted on a hostile Wi-Fi by stripping HTTPS. Browsers ignore it over http (local runs).
  "Strict-Transport-Security": "max-age=31536000",
};

const NO_STORE = { "Cache-Control": "no-store" };

const html = (status: number, body: string, headers: Record<string, string> = {}): Reply => ({
  status,
  headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE, ...headers },
  body,
});
const message = (status: number, title: string, text: string, headers?: Record<string, string>) => html(status, renderMessage(title, text, asset), headers);
const login = (status: number, view: Omit<LoginView, "asset"> = {}, headers?: Record<string, string>) => html(status, renderLogin({ ...view, asset }), headers);
const redirect = (location: string, headers: Record<string, string> = {}): Reply => ({ status: 303, headers: { Location: location, ...NO_STORE, ...headers } });

const notFound = () => message(404, "Halaman tidak ditemukan", "Alamat ini tidak ada di dashboard.");
const notAllowed = (allow: string) => message(405, "Tidak didukung", "Halaman ini tidak bisa dibuka dengan cara itu.", { Allow: allow });
const forbidden = () => message(403, "Tidak diizinkan", "Sesinya sudah habis, atau halamannya sudah lama terbuka. Muat ulang dashboard, lalu coba lagi.");

/** Thrown to answer at once with a reply that isn't an error worth logging (a body that's too big, say). */
class Answer extends Error {
  constructor(readonly reply: Reply) {
    super(`HTTP ${reply.status}`);
  }
}

function failure(err: unknown): Reply {
  console.error("Dashboard request failed:", err instanceof Error ? err.message : "unknown error");
  try {
    return message(500, "Terjadi kesalahan", "Coba muat ulang halaman ini sebentar lagi.");
  } catch {
    return { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE }, body: "Terjadi kesalahan." };
  }
}

function write(req: http.IncomingMessage, res: http.ServerResponse, reply: Reply): void {
  const body = reply.body ?? "";
  const length = reply.status === 304 ? {} : { "Content-Length": String(Buffer.byteLength(body)) };
  res.writeHead(reply.status, { ...SECURITY_HEADERS, ...length, ...reply.headers });
  res.end(req.method === "HEAD" || reply.status === 304 ? undefined : body);
}

// ── Who is asking ─────────────────────────────────────────────────────────────────────────────────────────────────

/** nginx passes the visitor's address in X-Real-IP; anyone connecting directly is who the socket says. */
function clientIp(req: http.IncomingMessage): string {
  const socket = (req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, "");
  const forwarded = String(req.headers["x-real-ip"] ?? "").trim();
  const viaNginx = socket === "::1" || socket.startsWith("127.");
  return viaNginx && net.isIP(forwarded) ? forwarded : socket;
}

/** A form must come from the dashboard's own pages: a second guard against CSRF, besides SameSite=Strict cookies. */
function sameOrigin(req: http.IncomingMessage): boolean {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || "http";
  const host = req.headers.host;
  return host !== undefined && req.headers.origin === `${proto}://${host}`;
}

const COOKIE = "__Host-friday_admin";
const sessionCookie = (token: string) => `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_MAX_MS / 1000}`;
const CLEAR_COOKIE = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

function cookieToken(req: http.IncomingMessage): string | undefined {
  for (const pair of (req.headers.cookie ?? "").split(";")) {
    const [name, value] = pair.trim().split("=", 2);
    if (name === COOKIE && value) return value;
  }
  return undefined;
}

const signedIn = (req: http.IncomingMessage) => sessionFor(cookieToken(req));

const MAX_BODY = 8 * 1024;

async function readForm(req: http.IncomingMessage): Promise<URLSearchParams> {
  const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") throw new Answer(message(415, "Tidak didukung", "Kirim lewat formulir di dashboard."));
  const tooBig = () => new Answer(message(413, "Terlalu panjang", "Isian formulirnya terlalu panjang."));
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) throw tooBig();
  // Read to the end even past the limit: leaving the loop early destroys the request, and the answer with it.
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  if (size > MAX_BODY) throw tooBig();
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** The form of a signed-in post from the dashboard itself (same origin, the session's CSRF token), else undefined. */
async function trustedForm(req: http.IncomingMessage, session: Session): Promise<URLSearchParams | undefined> {
  if (!sameOrigin(req)) return undefined;
  const form = await readForm(req);
  return sameSecret(form.get("csrf") ?? "", session.csrf) ? form : undefined;
}

// ── Telling the admin ─────────────────────────────────────────────────────────────────────────────────────────────

/** Best-effort: no request waits on WhatsApp, or fails because it's down. */
function tellAdmin(outbox: Outbox, text: string): void {
  const admin = config.contacts[0];
  if (!admin) return;
  void Promise.resolve()
    .then(() => outbox.sendText(outbox.chatIdFor(admin.number), text))
    .catch((err: unknown) => console.warn("Couldn't tell the admin about the dashboard:", err instanceof Error ? err.message : err));
}

const BROWSERS: [RegExp, string][] = [
  [/Edg(A|iOS)?\//, "Edge"],
  [/OPR\/|OPT\//, "Opera"],
  [/SamsungBrowser\//, "Samsung Internet"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, "iPhone"],
  [/iPad/, "iPad"],
  [/Android/, "Android"],
  [/CrOS/, "ChromeOS"],
  [/Windows/, "Windows"],
  [/Macintosh|Mac OS X/, "macOS"],
  [/Linux/, "Linux"],
];
const firstMatch = (list: [RegExp, string][], agent: string) => list.find(([pattern]) => pattern.test(agent))?.[1];

/** "Chrome di macOS": enough to recognise one's own browser. */
export function describeAgent(agent: string): string {
  const browser = firstMatch(BROWSERS, agent) ?? "browser tak dikenal";
  const system = firstMatch(SYSTEMS, agent);
  return system ? `${browser} di ${system}` : browser;
}

const NEW_PASSWORD = "```sudo /opt/friday/app/scripts/linux-service.sh admin```";
const minutes = (ms: number) => Math.round(ms / 60_000);

function signedInText(ip: string, agent: string): string {
  return [
    `🔐 Ada yang masuk ke dashboard ${config.BOT_NAME}: ${formatDateTime(new Date())}, ${describeAgent(agent)}, IP ${ip}.`,
    `Kalau itu bukan kamu, ganti kata sandinya di server dengan ${NEW_PASSWORD}, yang sekaligus mengeluarkan semua browser.`,
  ].join("\n");
}

function blockedText(block: Block): string {
  const tries = `${block.tries} kali gagal masuk ke dashboard dalam ${minutes(block.withinMs)} menit`;
  return block.scope === "ip"
    ? `🚫 ${tries} dari IP ${block.ip}, jadi IP itu diblokir ${minutes(block.forMs)} menit.`
    : `🚫 ${tries} dari berbagai IP (terakhir ${block.ip}), jadi percobaan masuk dari IP baru dihentikan ${minutes(block.forMs)} menit. IP yang pernah berhasil masuk tetap bisa.`;
}

const ALERT_EVERY_MS = 60 * 60_000;

/**
 * Block notices: the first at once, then at most one an hour that sums up the rest, so a long guessing attack can't
 * flood the admin's WhatsApp (and train them to mute the sign-in notices that matter). The process keeps one (below);
 * tests make their own and call flush() instead of waiting an hour.
 */
export function blockNotices(send: (text: string) => void, every = ALERT_EVERY_MS) {
  let last = -Infinity;
  let held: Block[] = [];
  let timer: NodeJS.Timeout | undefined;

  function flush(now = Date.now()): void {
    clearTimeout(timer);
    timer = undefined;
    if (held.length === 0) return;
    const blocks = held;
    held = [];
    last = now;
    const addresses = new Set(blocks.map((b) => b.ip)).size;
    const everyone = blocks.some((b) => b.scope === "everyone") ? " Sempat juga semua IP baru dihentikan sementara." : "";
    send(
      `🚫 Dalam 1 jam terakhir ada ${blocks.length} blokir lagi karena salah password dashboard, dari ${addresses} IP (terakhir ${blocks.at(-1)!.ip}).${everyone} Semuanya otomatis; ganti password kalau curiga.`,
    );
  }

  function note(block: Block, now = Date.now()): void {
    if (now - last >= every) {
      last = now;
      send(blockedText(block));
      return;
    }
    held.push(block);
    timer ??= setTimeout(() => flush(), last + every - now);
    timer.unref();
  }

  return { note, flush };
}

const notices = new WeakMap<Outbox, ReturnType<typeof blockNotices>>();
function alertBlock(outbox: Outbox, block: Block): void {
  if (!notices.has(outbox)) notices.set(outbox, blockNotices((text) => tellAdmin(outbox, text)));
  notices.get(outbox)!.note(block);
}

// ── Pages and actions ─────────────────────────────────────────────────────────────────────────────────────────────

type Visit = { req: http.IncomingMessage; url: URL; outbox: Outbox; ip: string; agent: string };
type Handler = (visit: Visit) => Reply | Promise<Reply>;

const rangeOf = (value: string | null): RangeDays => RANGES.find((range) => String(range) === value) ?? 30;

async function dashboard({ req, url, outbox }: Visit): Promise<Reply> {
  const partial = url.searchParams.get("partial") === "1";
  const session = signedIn(req);
  if (!session) {
    // The 30-second refresh only needs to know; a stale cookie is cleared on the way to signing in again.
    if (partial) return { status: 401, headers: NO_STORE };
    return cookieToken(req) ? redirect("/admin/login?expired=1", { "Set-Cookie": CLEAR_COOKIE }) : redirect("/admin/login");
  }
  const range = rangeOf(url.searchParams.get("range"));
  const done = url.searchParams.get("done");
  const ctx: ViewContext = { csrf: session.csrf, range, flash: FLASHES.find((flash) => flash === done), asset };
  const s = await cachedSnapshot({ range, currentSession: session.id, outbox });
  return html(200, partial ? renderMain(s, ctx) : renderDashboard(s, ctx));
}

function loginPage({ req, url }: Visit): Reply {
  if (signedIn(req)) return redirect("/admin");
  if (!dashboardConfigured()) return login(200, { problem: "unconfigured" });
  return login(200, url.searchParams.get("expired") === "1" ? { problem: "expired" } : {});
}

async function signInForm({ req, outbox, ip, agent }: Visit): Promise<Reply> {
  if (!dashboardConfigured()) return login(503, { problem: "unconfigured" });
  if (!sameOrigin(req)) return login(403, { problem: "origin" });
  const form = await readForm(req);
  const username = (form.get("username") ?? "").slice(0, 100);
  const attempt = await signIn({ username, password: form.get("password") ?? "", ip, agent });
  if (attempt.result === "blocked") {
    const retryAfter = String(Math.ceil(attempt.retryAfterMs / 1000));
    return login(429, { problem: "blocked", retryAfterMs: attempt.retryAfterMs, username }, { "Retry-After": retryAfter });
  }
  if (attempt.result === "wrong") {
    if (attempt.block) alertBlock(outbox, attempt.block);
    return login(401, { problem: "wrong", username });
  }
  tellAdmin(outbox, signedInText(ip, agent));
  return redirect("/admin", { "Set-Cookie": sessionCookie(attempt.session.token) });
}

async function logout({ req }: Visit): Promise<Reply> {
  const session = signedIn(req);
  if (session) {
    if (!(await trustedForm(req, session))) return forbidden();
    endSession(session.id);
  }
  return redirect("/admin/login", { "Set-Cookie": CLEAR_COOKIE });
}

const AFTER: Record<AdminAction, { flash: Flash; anchor: Section }> = {
  stop: { flash: "stopped", anchor: "ringkasan" },
  resume: { flash: "resumed", anchor: "ringkasan" },
  wake: { flash: "woke", anchor: "grup" },
  signOutOthers: { flash: "signedOutOthers", anchor: "keamanan" },
  setModel: { flash: "modelSet", anchor: "orang" },
  disable: { flash: "disabled", anchor: "orang" },
  enable: { flash: "enabled", anchor: "orang" },
};

const GROUP_CHAT = /^[0-9-]{5,40}@g\.us$/;
const stale = (title: string) => message(400, title, "Muat ulang dashboard untuk melihat keadaannya sekarang, lalu coba lagi.");

/**
 * setModel: a contact's private chats (`number`), one group (`chat`) or, with neither, the default of every chat
 * without its own choice. The family's newest version is used, like /switch. Returns what to tell the admin (undefined
 * when nothing changed), or the reply for a request that can't be done.
 */
async function changeModel(form: URLSearchParams): Promise<{ told?: string; anchor: Section } | Reply> {
  const choice = form.get("model") ?? "";
  const number = form.get("number");
  const chat = form.get("chat");
  const contact = number === null ? undefined : contactByNumber(number);
  if (number !== null && !contact) return stale("Orang tidak ditemukan");
  if (chat !== null && !GROUP_CHAT.test(chat)) return stale("Grup tidak ditemukan");
  const everywhere = number === null && chat === null;
  if (!(isFamily(choice) || (choice === DEFAULT_MODEL && !everywhere))) return stale("Model tidak dikenal");

  let model: string | undefined;
  try {
    model = isFamily(choice) ? await latestModel(choice) : undefined;
  } catch (err) {
    console.warn("Dashboard: couldn't look up the newest model:", err instanceof Error ? err.message : err);
    return message(502, "Model gagal diganti", "Daftar model Claude tidak bisa dibaca sekarang. Coba lagi sebentar lagi.");
  }
  const named = model ? `*${model}*` : `model bawaan (*${currentModel()}*)`;

  if (contact) {
    // The person's model, and no private chat of theirs keeps an older choice of its own that would win over it.
    const chats = privateChatsOf(contact.number);
    if (personModel(contact.number) === model && chats.every((id) => chatModel(id) === undefined)) return { anchor: "orang" };
    setPersonModel(contact.number, model);
    for (const id of chats) {
      setChatModel(id, undefined);
      expireSession(id);
    }
    return { anchor: "orang", told: `🧠 Chat pribadi ${contact.name} sekarang memakai ${named} (diganti dari dashboard), mulai pesan berikutnya.` };
  }
  if (chat !== null) {
    if (chatModel(chat) === model) return { anchor: "grup" };
    setChatModel(chat, model);
    expireSession(chat);
    return { anchor: "grup", told: `🧠 Grup ${chatNameOf(chat) ?? "itu"} sekarang memakai ${named} (diganti dari dashboard), mulai pesan berikutnya.` };
  }
  if (currentModel() === model) return { anchor: "orang" };
  setModel(model!);
  expireChatSessions();
  return { anchor: "orang", told: `🧠 Model bawaan sekarang ${named} (diganti dari dashboard): dipakai semua chat yang tidak punya pilihan sendiri, mulai pesan berikutnya.` };
}

const stoppedEverywhere = () => activePauses().some((p) => p.chatId === EVERYWHERE);

async function action({ req, outbox }: Visit): Promise<Reply> {
  const session = signedIn(req);
  const form = session && (await trustedForm(req, session));
  if (!session || !form) return forbidden();
  const chosen = ACTIONS.find((name) => name === form.get("action"));
  if (!chosen) return message(400, "Aksi tidak dikenal", "Muat ulang dashboard, lalu coba lagi.");
  const bot = config.BOT_NAME;
  let anchor = AFTER[chosen].anchor;
  switch (chosen) {
    case "stop":
      if (stoppedEverywhere()) break;
      pause(EVERYWHERE, "Semua chat", null);
      tellAdmin(
        outbox,
        `⏸️ ${bot} dihentikan dari dashboard: berhenti membalas di semua chat (pribadi dan grup). Pengingat dan pesan terjadwal tetap terkirim.\nKirim /lanjut, atau nyalakan lagi dari dashboard.`,
      );
      break;
    case "resume":
      if (resume(EVERYWHERE)) tellAdmin(outbox, `▶️ ${bot} aktif lagi di semua chat (dinyalakan dari dashboard).`);
      break;
    case "wake": {
      const chat = form.get("chat") ?? "";
      if (chat === EVERYWHERE || !activePauses().some((p) => p.chatId === chat)) {
        return message(400, "Grup tidak ditemukan", "Grup itu sedang tidak didiamkan. Muat ulang dashboard untuk melihat keadaannya sekarang.");
      }
      resume(chat);
      break;
    }
    case "signOutOthers":
      endOtherSessions(session.id);
      break;
    case "setModel": {
      const changed = await changeModel(form);
      if ("status" in changed) return changed;
      if (changed.told) tellAdmin(outbox, changed.told);
      anchor = changed.anchor;
      break;
    }
    case "disable":
    case "enable": {
      const contact = contactByNumber(form.get("number") ?? "");
      if (!contact) return stale("Orang tidak ditemukan");
      if (isAdmin(contact.number)) return message(400, "Tidak bisa", "Admin tidak bisa dinonaktifkan.");
      if (!setDisabled(contact.number, chosen === "disable")) break;
      tellAdmin(
        outbox,
        chosen === "disable"
          ? `🚫 ${contact.name} dinonaktifkan dari dashboard: ${bot} tidak membalasnya di chat pribadi maupun grup sampai diaktifkan lagi. Kontak, ingatan dan jadwalnya tetap tersimpan.`
          : `✅ ${contact.name} aktif lagi (diaktifkan dari dashboard).`,
      );
      break;
    }
  }
  // The page this sends the admin back to shows what the action did, not the snapshot from before it.
  forgetSnapshots();
  return redirect(`/admin?range=${rangeOf(form.get("range"))}&done=${AFTER[chosen].flash}#${anchor}`);
}

function serveAsset({ req, url }: Visit): Reply {
  const name = url.pathname.slice("/admin/assets/".length);
  const file = ASSET_NAME.test(name) ? assets.get(name) : undefined;
  if (!file) return notFound();
  const etag = `"${file.version}"`;
  const cache = url.searchParams.get("v") === file.version ? "public, max-age=31536000, immutable" : "no-cache";
  if (req.headers["if-none-match"] === etag) return { status: 304, headers: { ETag: etag, "Cache-Control": cache } };
  return { status: 200, headers: { "Content-Type": file.type, ETag: etag, "Cache-Control": cache }, body: file.body };
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}): Reply => ({
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", ...NO_STORE, ...headers },
  body: JSON.stringify(data),
});

const MIN_API_TOKEN = 32;
let shortTokenLogged: string | undefined;

/** DASHBOARD_API_TOKEN, or "" (off) when it's unset or short enough to be guessed. */
function apiToken(): string {
  const token = config.DASHBOARD_API_TOKEN;
  if (!token || token.length >= MIN_API_TOKEN) return token;
  if (shortTokenLogged !== token) {
    shortTokenLogged = token;
    console.warn(
      `DASHBOARD_API_TOKEN has fewer than ${MIN_API_TOKEN} characters, so /admin/api/usage stays off. Make a longer one, e.g. with: openssl rand -base64 32`,
    );
  }
  return "";
}
apiToken(); // says so at startup, not only on the panel's first request

/**
 * Today's token use for the owner's own dashboard panel: no session, just DASHBOARD_API_TOKEN as a Bearer token. Wrong
 * tokens count against the sender's address like wrong passwords (blocking it from signing in too), but never toward
 * the everyone-block, which is about sign-ins.
 */
function usageApi({ req, outbox, ip }: Visit): Reply {
  const token = apiToken();
  if (!token) return notFound();
  const allowed = loginAllowed(ip, Date.now(), true); // its own address's block only, as above
  if (!allowed.ok) {
    return json(429, { error: "too many tries" }, { "Retry-After": String(Math.ceil(allowed.retryAfterMs / 1000)) });
  }
  const header = req.headers.authorization;
  const given = /^Bearer (.+)$/.exec(String(header ?? ""))?.[1] ?? "";
  if (!sameSecret(given, token)) {
    // A request without any token is a crawler or a panel not set up yet, not a guess.
    const block = header === undefined ? undefined : noteFailure(ip, Date.now(), false);
    if (block) alertBlock(outbox, block);
    return json(401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
  }
  const t = dayTokens();
  return json(200, {
    tanggal: t.day,
    token_total: t.total,
    input_tokens: t.input,
    output_tokens: t.output,
    cache_read_tokens: t.cacheRead,
    cache_write_tokens: t.cacheWrite,
    dollars: Math.round(t.dollars * 100) / 100,
  });
}

type Handlers = { GET?: Handler; POST?: Handler };

const ROUTES = new Map<string, Handlers>([
  ["/admin/api/usage", { GET: usageApi }],
  ["/admin", { GET: dashboard }],
  ["/admin/", { GET: dashboard }],
  ["/admin/login", { GET: loginPage, POST: signInForm }],
  ["/admin/logout", { POST: logout }],
  ["/admin/action", { POST: action }],
]);
const ASSET_ROUTE: Handlers = { GET: serveAsset };

async function route(req: http.IncomingMessage, outbox: Outbox): Promise<Reply> {
  const url = URL.parse(req.url ?? "/", "http://localhost");
  if (!url || !isAdminPath(url.pathname)) return notFound();
  const method = req.method === "HEAD" ? "GET" : req.method;
  if (method !== "GET" && method !== "POST") return notAllowed("GET, HEAD, POST");
  const handlers = url.pathname.startsWith("/admin/assets/") ? ASSET_ROUTE : ROUTES.get(url.pathname);
  if (!handlers) return notFound();
  const handler = handlers[method];
  if (!handler) return notAllowed(handlers.GET ? "GET, HEAD" : "POST");
  return handler({ req, url, outbox, ip: clientIp(req), agent: String(req.headers["user-agent"] ?? "") });
}

/** Answers a request for /admin or anything under it. Never throws. */
export async function handleAdmin(req: http.IncomingMessage, res: http.ServerResponse, outbox: Outbox): Promise<void> {
  const reply = await route(req, outbox).catch((err: unknown) => (err instanceof Answer ? err.reply : failure(err)));
  try {
    write(req, res, reply);
  } catch (err) {
    console.error("Dashboard response failed:", err instanceof Error ? err.message : "unknown error");
    try {
      if (res.headersSent) throw err;
      res.writeHead(500, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...NO_STORE });
      res.end(req.method === "HEAD" ? undefined : "Terjadi kesalahan.");
    } catch {
      res.destroy(); // half an answer, or none can be written: end the connection rather than leave it hanging
    }
  }
}
