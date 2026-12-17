import pdfmake from "pdfmake";
import type { Content, TableCell, TDocumentDefinitions } from "pdfmake/interfaces.js";

/**
 * The endorsement invoice, always in one design (the owner's template of Nov/Dec 2026): a big INVOICE title, number and
 * date, From/To, the lines in a sage-green table with a total row, then how to pay. Helvetica, like the template; it is
 * a PDF standard font, so nothing is loaded from disk.
 */
export type InvoiceLine = { description: string; qty: number; price: number };
export type Invoice = {
  number: string;
  date: string; // YYYY-MM-DD
  platform: string; // "Instagram" → "Endorsement Instagram"
  from: { name: string; instagram?: string };
  to: { name: string; details?: string };
  lines: InvoiceLine[];
  note?: string; // under the table, e.g. "Total deliverables: …"
  paymentNote?: string; // replaces the opening sentence of the payment section
  bank: { bank: string; accountNumber: string; accountName: string };
};

const SAGE = "#7b9e7d";
const SAGE_LIGHT = "#eef2ee";
const RULE = "#d4d4d4";
const MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

/** 900000 → "900.000". */
export const rupiah = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
export const total = (lines: InvoiceLine[]) => lines.reduce((sum, l) => sum + l.qty * l.price, 0);

export function tanggal(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

// Helvetica covers Latin-1 (and the bullet, dashes and quotes); anything else, like emoji, would print as nothing.
const clean = (text: string) =>
  text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s*[\p{Extended_Pictographic}\u{FE0F}\u{200D}]+/gu, "")
    .trim();

const labelRows = (rows: [string, string][], labelWidth = 86): Content => ({
  table: { widths: [labelWidth, "*"], body: rows.map(([label, value]) => [{ text: label, bold: true }, { text: `: ${value}` }]) },
  layout: { hLineWidth: () => 0, vLineWidth: () => 0, paddingLeft: () => 0, paddingRight: () => 0, paddingTop: () => 2, paddingBottom: () => 2 },
});

pdfmake.setUrlAccessPolicy(() => false); // never fetch anything while rendering

export async function invoicePdf(inv: Invoice): Promise<Buffer> {
  pdfmake.addFonts({ Helvetica: { normal: "Helvetica", bold: "Helvetica-Bold", italics: "Helvetica-Oblique", bolditalics: "Helvetica-BoldOblique" } });
  const sum = total(inv.lines);
  const barter = sum === 0;

  const head = (text: string, alignment: "left" | "center" | "right" = "left"): TableCell => ({ text, alignment, bold: true, color: "#ffffff", fillColor: SAGE, verticalAlignment: "middle" });
  const body: TableCell[][] = [
    [head("No", "center"), head("Deskripsi"), head("Qty", "center"), head("Harga (Rp)", "right"), head("Jumlah (Rp)", "right")],
    ...inv.lines.map((l, i): TableCell[] => [
      { text: String(i + 1), alignment: "center", verticalAlignment: "middle" },
      { text: clean(l.description), lineHeight: 1.3 },
      { text: String(l.qty), alignment: "center", verticalAlignment: "middle" },
      { text: rupiah(l.price), alignment: "right", verticalAlignment: "middle" },
      { text: rupiah(l.qty * l.price), alignment: "right", verticalAlignment: "middle" },
    ]),
    [
      { text: "", fillColor: SAGE_LIGHT },
      { text: "Total", bold: true, fillColor: SAGE_LIGHT },
      { text: "", fillColor: SAGE_LIGHT },
      { text: "", fillColor: SAGE_LIGHT },
      { text: rupiah(sum), bold: true, alignment: "right", fillColor: SAGE_LIGHT },
    ],
  ];

  const payment: Content[] = barter
    ? [
        { text: clean(inv.paymentNote ?? "Kerja sama ini berupa barter (produk sebagai imbalan konten), tanpa biaya yang perlu dibayarkan."), margin: [0, 0, 0, 10] },
        { text: "Terima kasih atas kerja samanya!" },
      ]
    : [
        {
          text: inv.paymentNote
            ? clean(inv.paymentNote)
            : ["Pembayaran penuh sebesar ", { text: `Rp${rupiah(sum)}`, bold: true }, " dilakukan sebelum konten diposting, ke rekening:"],
          margin: [0, 0, 0, 8],
        },
        labelRows([
          ["Bank", inv.bank.bank],
          ["No. Rekening", inv.bank.accountNumber],
          ["Atas Nama", inv.bank.accountName],
        ]),
        { text: "Mohon kirimkan bukti transfer setelah pembayaran. Terima kasih atas kerja samanya!", margin: [0, 12, 0, 0] },
      ];

  const content: Content[] = [
    { text: "INVOICE", fontSize: 25, bold: true, lineHeight: 1 },
    { text: `Endorsement ${clean(inv.platform)}`, margin: [0, 1, 0, 12] },
    labelRows([
      ["No. Invoice", inv.number],
      ["Tanggal", tanggal(inv.date)],
    ]),
    {
      table: {
        widths: ["50%", "50%"],
        body: [
          [
            { text: "Dari", bold: true, fontSize: 9, color: SAGE },
            { text: "Kepada", bold: true, fontSize: 9, color: SAGE },
          ],
          [
            { lineHeight: 1.35, text: [clean(inv.from.name), ...(inv.from.instagram ? [`\nInstagram: ${clean(inv.from.instagram)}`] : [])] },
            { lineHeight: 1.35, text: [clean(inv.to.name), ...(inv.to.details ? [`\n${clean(inv.to.details)}`] : [])] },
          ],
        ],
      },
      layout: {
        hLineWidth: (i) => (i === 1 ? 0.75 : 0),
        hLineColor: () => "#c8d6c8",
        vLineWidth: () => 0,
        paddingLeft: () => 0,
        paddingRight: () => 0,
        paddingTop: (i) => (i === 1 ? 4 : 0),
        paddingBottom: () => 4,
      },
      margin: [0, 16, 0, 18],
    },
    { text: "Rincian", fontSize: 13, bold: true, margin: [0, 0, 0, 8] },
    {
      // Template's columns are 28 / 228 / 39 / 86 / 96 pt wide; pdfmake's widths leave out the 7 pt padding each side.
      table: { headerRows: 1, widths: [14, "*", 25, 72, 82], body },
      layout: {
        hLineWidth: () => 0.75,
        vLineWidth: () => 0.75,
        hLineColor: () => RULE,
        vLineColor: () => RULE,
        paddingLeft: () => 7,
        paddingRight: () => 7,
        paddingTop: () => 7,
        paddingBottom: () => 7,
      },
    },
    ...(inv.note ? [{ text: clean(inv.note), margin: [0, 8, 0, 0] } as Content] : []),
    { text: "Pembayaran", fontSize: 13, bold: true, margin: [0, 18, 0, 8] },
    ...payment,
  ];

  const doc: TDocumentDefinitions = {
    info: { title: `Invoice ${inv.number}`, creator: "Friday" },
    pageSize: "A4",
    pageMargins: [62, 66, 55, 50],
    content,
    defaultStyle: { font: "Helvetica", fontSize: 10, lineHeight: 1.2, color: "#000000" },
  };
  return Buffer.from(await pdfmake.createPdf(doc).getBuffer());
}
