import type { BetaToolUnion } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { z } from "zod";
import { config } from "./config.js";
import { db } from "./db.js";
import { localDay } from "./time.js";
import type { ChatContext, Outbox } from "./types.js";

/**
 * Endorsement invoices: always the same design, sender and bank account (all from .env), numbered per month
 * (PREFIX/YYYY/MM/001). The people in INVOICE_USERS give the details in their private chat; Friday sends the PDF back
 * there, for them to forward to the brand.
 */
export function invoicesAllowed(chat: ChatContext): boolean {
  return Boolean(config.INVOICE_ACCOUNT_NUMBER) && !chat.isGroup && config.invoiceUsers.includes(chat.sender.number);
}

const Line = z.object({
  description: z
    .string()
    .min(1)
    .describe('What is delivered, as the brand agreed. Put a package\'s parts on their own lines starting with "• ", e.g. "Paket Endorse Instagram:\\n• 1x Reels + Collab Post\\n• 1x Story".'),
  qty: z.number().int().min(1).default(1),
  price: z.number().int().min(0).describe("Price per unit in rupiah, a whole number (900000, not 900.000). 0 for barter or an included extra."),
});

const CreateInput = z.object({
  client: z.string().min(1).describe("The brand being invoiced, as they write their name."),
  client_details: z.string().optional().describe('Optional second line under the brand, e.g. "Instagram: @brand" or a company name. Only if given.'),
  lines: z.array(Line).min(1).max(15),
  platform: z.string().default("Instagram").describe('Printed as "Endorsement <platform>". Defaults to Instagram.'),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Invoice date, YYYY-MM-DD. Defaults to today."),
  note: z.string().optional().describe('Optional line under the table, e.g. "Total deliverables: 4x Instagram Reels + 8x Instagram Story".'),
  payment_note: z
    .string()
    .optional()
    .describe(
      "Only when they ask for different payment terms (e.g. DP 50%). Replaces the sentence before the bank details; the account itself never changes. " +
        "For a barter it replaces the no-fee sentence.",
    ),
  number: z
    .string()
    .optional()
    .describe("Only to remake an invoice already made (a correction): its number, so it keeps it. Omit for a new invoice: Friday numbers it."),
});

const TOOLS = [
  {
    name: "create_invoice",
    description:
      "Make an endorsement invoice (PDF, always the same design, sender and bank account) and send it here. For brand endorsements of Chloe " +
      `(Instagram ${config.INVOICE_FROM_INSTAGRAM || "account"}). Paid deals: each deliverable with its price. Barter (product in exchange, no fee): price 0, ` +
      "and the invoice says so instead of asking for payment. Use exactly the details they gave; if the brand or what is delivered and for how much (or that it is barter) " +
      "is missing, ask first. Don't list the bank account in your reply: it's in the PDF.",
    schema: CreateInput,
  },
  {
    name: "list_invoices",
    description: "The endorsement invoices made most recently: number, date, brand, total. For finding one to correct or answer about.",
    schema: z.object({ client: z.string().optional().describe("Only this brand (part of its name).") }),
  },
] as const;

function jsonSchema(schema: z.ZodObject) {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return json as { type: "object"; [key: string]: unknown };
}

export function invoiceTools(chat: ChatContext): BetaToolUnion[] {
  if (!invoicesAllowed(chat)) return [];
  return TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: jsonSchema(t.schema) }));
}

type Row = { number: string; year: number; month: number; seq: number; date: string; client: string; total: number };

/** The next number for that month: one past the highest made so far. */
export function nextInvoiceNumber(date: string): { number: string; year: number; month: number; seq: number } {
  const [year, month] = date.split("-").map(Number);
  const { last } = db.prepare("SELECT MAX(seq) AS last FROM invoices WHERE year = ? AND month = ?").get(year, month) as { last: number | null };
  const seq = (last ?? 0) + 1;
  return { number: `${config.INVOICE_PREFIX}/${year}/${String(month).padStart(2, "0")}/${String(seq).padStart(3, "0")}`, year, month, seq };
}

export async function runInvoiceTool(name: string, input: unknown, chat: ChatContext, outbox: Outbox): Promise<string | undefined> {
  if (!TOOLS.some((t) => t.name === name)) return undefined;
  if (!invoicesAllowed(chat)) throw new Error("Invoices aren't available in this chat.");
  const { invoicePdf, rupiah, total } = await import("./docs/invoice.js");

  if (name === "list_invoices") {
    const { client } = TOOLS[1].schema.parse(input);
    const rows = db
      .prepare("SELECT * FROM invoices WHERE client LIKE ? ORDER BY made_at DESC LIMIT 15")
      .all(`%${client ?? ""}%`) as Row[];
    return rows.map((r) => `${r.number} · ${r.date} · ${r.client} · ${r.total ? `Rp${rupiah(r.total)}` : "barter"}`).join("\n") || "No invoices yet.";
  }

  const inv = CreateInput.parse(input);
  const date = inv.date ?? localDay();
  let numbering: { number: string; year: number; month: number; seq: number };
  if (inv.number) {
    const old = db.prepare("SELECT * FROM invoices WHERE number = ?").get(inv.number) as Row | undefined;
    if (!old) throw new Error(`There's no invoice ${inv.number} to remake. Omit number for a new invoice.`);
    numbering = old;
  } else {
    numbering = nextInvoiceNumber(date);
  }

  const lines = inv.lines.map((l) => ({ description: l.description, qty: l.qty, price: l.price }));
  const sum = total(lines);
  const data = await invoicePdf({
    number: numbering.number,
    date,
    platform: inv.platform,
    from: { name: config.INVOICE_FROM_NAME, instagram: config.INVOICE_FROM_INSTAGRAM || undefined },
    to: { name: inv.client, details: inv.client_details },
    lines,
    note: inv.note,
    paymentNote: inv.payment_note,
    bank: { bank: config.INVOICE_BANK, accountNumber: config.INVOICE_ACCOUNT_NUMBER, accountName: config.INVOICE_ACCOUNT_NAME },
  });
  const safeClient = inv.client.replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "Brand";
  await outbox.sendFile(chat.chatId, {
    data,
    fileName: `Invoice_Endorsement_${safeClient}.pdf`,
    mimetype: "application/pdf",
    caption: `${numbering.number} · ${inv.client} · ${sum ? `Rp${rupiah(sum)}` : "barter"}`,
  });
  db.prepare(
    `INSERT INTO invoices (number, year, month, seq, date, client, total, items, made_by, made_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (number) DO UPDATE SET date = excluded.date, client = excluded.client, total = excluded.total, items = excluded.items,
       made_by = excluded.made_by, made_at = excluded.made_at`,
  ).run(numbering.number, numbering.year, numbering.month, numbering.seq, date, inv.client, sum, JSON.stringify(lines), chat.sender.number, Date.now());
  return (
    `Sent invoice ${numbering.number} for ${inv.client} (${sum ? `total Rp${rupiah(sum)}` : "barter, no fee"}) as a PDF. ` +
    "Reply in one short line at most; to fix anything, make it again with number set to this one."
  );
}
