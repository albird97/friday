import { config } from "./config.js";
import { db } from "./db.js";
import { FAMILIES, familyOf, type Family } from "./model.js";
import { localDay } from "./time.js";

// Claude token use per person, for the admin's /usage report. Group turns count for whoever spoke; errand turns
// count for the person who started the errand.

export type Person = { number: string; name: string };
export type Usage = { input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; output: number; webSearches: number };

// List prices in USD per million tokens (Claude API docs), by family: Friday follows each family's newest version as
// soon as it comes out, so a version-by-version table would price it as something else until edited. Cache writes cost
// 1.25× input for the 5-minute TTL and 2× for the 1-hour one; web search is $10 per 1,000 searches. Models of no known
// family (e.g. a safety fallback) use Opus, and are logged once.
const PRICES: Record<Family, [input: number, output: number, cacheRead: number]> = {
  opus: [4, 20, 0.2],
  sonnet: [2, 10, 0.2],
  haiku: [0.1, 0.5, 0.01],
  fable: [10, 50, 0.25],
};
const WEB_SEARCH = 10 / 1000;
const unpriced = new Set<string>();

/** The family a model id belongs to, also with a suffix familyOf doesn't know (e.g. "claude-opus-5-5[1m]"). */
function priceFamily(model: string): Family | undefined {
  return familyOf(model) ?? FAMILIES.find((family) => model.startsWith(`claude-${family}-`));
}

export function costOf(model: string, u: Usage): number {
  const family = priceFamily(model);
  if (!family && !unpriced.has(model)) {
    unpriced.add(model);
    console.warn(`No price known for the model "${model}"; estimating its cost at Opus prices.`);
  }
  const [input, output, cacheRead] = PRICES[family ?? "opus"];
  const perToken = (u.input * input + u.output * output + u.cacheRead * cacheRead + u.cacheWrite5m * input * 1.25 + u.cacheWrite1h * input * 2) / 1e6;
  return perToken + u.webSearches * WEB_SEARCH;
}

let alertSink: ((text: string) => Promise<void>) | undefined;

/** Where spending alerts go (the admin's chat). Alerts only inform; nobody is ever blocked. */
export function onUsageAlert(send: (text: string) => Promise<void>): void {
  alertSink = send;
}

/** Sends each alert at most once a day: today's total past USAGE_ALERT_DAILY_TOTAL, a person past USAGE_ALERT_DAILY_PERSON. */
function checkAlerts(by: Person, day: string): void {
  if (!alertSink) return;
  const send = alertSink;
  const fire = (key: string, text: string) => {
    if (db.prepare("INSERT OR IGNORE INTO usage_alerts (day, key) VALUES (?, ?)").run(day, key).changes) void send(text).catch(() => {});
  };
  const rows = totals(day, day);
  const total = rows.reduce((a, r) => a + r.dollars, 0);
  const note = "Ini hanya pemberitahuan; tidak ada yang dibatasi. Kirim /usage untuk rinciannya.";
  if (config.USAGE_ALERT_DAILY_TOTAL > 0 && total >= config.USAGE_ALERT_DAILY_TOTAL) {
    fire("total", `⚠️ Pemakaian Claude hari ini sudah *${usd(total)}*, lewat ${usd(config.USAGE_ALERT_DAILY_TOTAL)}. ${note}`);
  }
  const person = rows.find((r) => r.number === by.number);
  if (person && config.USAGE_ALERT_DAILY_PERSON > 0 && person.dollars >= config.USAGE_ALERT_DAILY_PERSON) {
    fire(
      `person:${by.number}`,
      `⚠️ ${person.name} (+${person.number}) sudah memakai *${usd(person.dollars)}* hari ini, lewat ${usd(config.USAGE_ALERT_DAILY_PERSON)}. ${note}`,
    );
  }
}

export function recordUsage(by: Person, model: string, u: Usage, at = new Date()): void {
  db.prepare(
    `INSERT INTO token_usage (day, at, number, name, model, input, cache_read, cache_write, cache_write_1h, output, web_searches)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(localDay(at), at.getTime(), by.number, by.name, model, u.input, u.cacheRead, u.cacheWrite5m, u.cacheWrite1h, u.output, u.webSearches);
  checkAlerts(by, localDay(at));
}

type Row = { number: string; name: string; model: string; input: number; cache_read: number; cache_write: number; cache_write_1h: number; output: number; web_searches: number };
type Total = { number: string; name: string; fresh: number; cached: number; output: number; dollars: number };

function totals(fromDay: string, toDay: string): Total[] {
  const rows = db
    .prepare(
      `SELECT number, MAX(name) AS name, model, SUM(input) AS input, SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
              SUM(cache_write_1h) AS cache_write_1h, SUM(output) AS output, SUM(web_searches) AS web_searches
         FROM token_usage WHERE day BETWEEN ? AND ? GROUP BY number, model`,
    )
    .all(fromDay, toDay) as Row[];
  const people = new Map<string, Total>();
  for (const r of rows) {
    const t = people.get(r.number) ?? { number: r.number, name: r.name, fresh: 0, cached: 0, output: 0, dollars: 0 };
    t.fresh += r.input + r.cache_write + r.cache_write_1h;
    t.cached += r.cache_read;
    t.output += r.output;
    t.dollars += costOf(r.model, {
      input: r.input,
      cacheRead: r.cache_read,
      cacheWrite5m: r.cache_write,
      cacheWrite1h: r.cache_write_1h,
      output: r.output,
      webSearches: r.web_searches,
    });
    people.set(r.number, t);
  }
  return [...people.values()].sort((a, b) => b.dollars - a.dollars);
}

/** Estimated dollars spent from one day to another (inclusive), and by how many people. */
export function spending(fromDay: string, toDay: string): { dollars: number; people: number } {
  const rows = totals(fromDay, toDay);
  return { dollars: rows.reduce((a, r) => a + r.dollars, 0), people: rows.length };
}

export type DayTokens = { day: string; input: number; cacheRead: number; cacheWrite: number; output: number; total: number; dollars: number };

/** Everyone's token use on one local day, added up (cache writes of both lifetimes together), and its estimated dollars. */
export function dayTokens(at = new Date()): DayTokens {
  const day = localDay(at);
  const rows = db
    .prepare(
      `SELECT model, SUM(input) AS input, SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
              SUM(cache_write_1h) AS cache_write_1h, SUM(output) AS output, SUM(web_searches) AS web_searches
         FROM token_usage WHERE day = ? GROUP BY model`,
    )
    .all(day) as Omit<Row, "number" | "name">[];
  const sum = { day, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, dollars: 0 };
  for (const r of rows) {
    sum.input += r.input;
    sum.cacheRead += r.cache_read;
    sum.cacheWrite += r.cache_write + r.cache_write_1h;
    sum.output += r.output;
    sum.dollars += costOf(r.model, {
      input: r.input,
      cacheRead: r.cache_read,
      cacheWrite5m: r.cache_write,
      cacheWrite1h: r.cache_write_1h,
      output: r.output,
      webSearches: r.web_searches,
    });
  }
  sum.total = sum.input + sum.cacheRead + sum.cacheWrite + sum.output;
  return sum;
}

/** 1234 → "1rb", 2_500_000 → "2,5jt". */
export function short(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(".", ",")}jt`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}rb`;
  return String(n);
}

/** 1.234 → "$1,23"; amounts under a cent → "<$0,01". */
export function usd(amount: number): string {
  return amount > 0 && amount < 0.005 ? "<$0,01" : `$${amount.toFixed(2).replace(".", ",")}`;
}

function section(title: string, rows: Total[]): string {
  if (rows.length === 0) return `*${title}*\nBelum ada pemakaian.`;
  const lines = rows.map(
    (r) => `- ${r.name} (+${r.number}): *${usd(r.dollars)}* — baru ${short(r.fresh)} · cache ${short(r.cached)} · balasan ${short(r.output)}`,
  );
  return `*${title}*\n${lines.join("\n")}\nTotal: *${usd(rows.reduce((a, r) => a + r.dollars, 0))}*`;
}

/** The admin's /usage report: today and this month, per person, in estimated dollars and tokens. */
export function usageReport(now = new Date()): string {
  const today = localDay(now);
  const month = today.slice(0, 7);
  return [
    "📊 *Pemakaian Claude per orang*",
    section(`Hari ini (${today})`, totals(today, today)),
    section(`Bulan ini (${month})`, totals(`${month}-01`, `${month}-31`)),
    "_Dolar = perkiraan dari harga resmi per token (termasuk pencarian web), bukan tagihan; angka pasti ada di console.anthropic.com. " +
      "Token: baru = dibaca penuh · cache = dibaca ulang dari cache (jauh lebih murah) · balasan = ditulis Claude._",
  ].join("\n\n");
}
