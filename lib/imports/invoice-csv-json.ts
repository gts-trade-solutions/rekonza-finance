// ─────────────────────────────────────────────────────────────────────────────
// Invoices → ⋯ → Convert CSV to JSON.
//
// A business that bills from another program (a shop counter, an ERP, a
// spreadsheet) still has to put its invoices in front of the GST portal and,
// over the e-invoice limit, the IRP. Both take JSON, and the government's own
// offline tools that make it are Windows programs fed one Excel sheet per
// table. This does the same from one CSV of invoice lines, in the browser:
// nothing is posted, nothing is saved, and it works on the online demo too.
//
// One row per line; rows with the same invoice number make one invoice (a row
// with no number carries on the invoice above it, as Tally and many billing
// programs write them). Headings are matched by name, so Rekonza's own invoice
// template, Zoho Books' invoice export and the GST offline tool's B2B sheet
// are all read without renaming anything.
//
// Three files come out of the same reading:
//
//   gstr1     the GST portal's GSTR-1 file for one month (Returns → GSTR-1 →
//             Prepare offline → Upload): B2B, B2CL, B2CS, exports, nil-rated,
//             credit and debit notes, the HSN summary and the documents issued.
//             Placed by the same rules as the books' own file
//             (lib/server/gst/gstr1-json.ts), which reads the database instead.
//   einvoice  the IRP's bulk-upload file: a list of INV-01 documents, built by
//             the same code that registers the books' own invoices
//             (lib/tax/einvoice-payload.ts). Only B2B, SEZ and export
//             documents are e-invoiced (Rule 48(4)); sales to consumers are left out.
//   plain     the invoices with their lines nested, keyed as Settings → Import
//             reads them, so the same file can be brought into the books later.
//
// Not read from a CSV: e-commerce operator supplies (GSTR-1 tables 14 and 15),
// advances (11A/11B), amendments of filed returns (9A/9C/10) and e-way bill
// transport details. Those stay with the books' own GSTR-1 and e-invoice screens.
// ─────────────────────────────────────────────────────────────────────────────

import type { Paise, SupplyType } from '../types';
import { mulQty, pctOf, toPaise } from '../money';
import { GST_STATES, isValidGstin, stateFromAlpha } from '../tax/gst';
import { toUqc } from '../tax/uqc';
import { detectDayOrder, parseDate } from '../analytics/dates';
import { findHeader } from './header';
import { buildEinvoicePayload, type EinvoicePayload, type EinvoiceSource } from '../tax/einvoice-payload';

// ── The columns ──────────────────────────────────────────────────────────────

export type CsvJsonKey =
  | 'invoice_no' | 'doc_type' | 'date' | 'due_date' | 'status' | 'customer' | 'gstin' | 'place_of_supply'
  | 'supply_type' | 'export_igst' | 'reverse_charge' | 'against_invoice'
  | 'customer_address' | 'customer_city' | 'customer_pincode' | 'customer_state'
  | 'item' | 'description' | 'hsn_sac' | 'uqc' | 'qty' | 'rate' | 'discount_pct' | 'discount_amount'
  | 'taxable' | 'gst_rate' | 'tax_pref' | 'igst' | 'cgst' | 'sgst' | 'cess_rate' | 'cess' | 'invoice_value'
  | 'shipping_bill_no' | 'shipping_bill_date' | 'port_code' | 'currency' | 'country_code';

export interface CsvJsonColumn {
  key: CsvJsonKey;
  label: string;
  /** Other headings that mean the same: Zoho's export, the GST offline tool, common billing programs. */
  aliases: string[];
  required?: boolean;
  hint?: string;
}

export const CSV_JSON_COLUMNS: CsvJsonColumn[] = [
  { key: 'invoice_no', label: 'Invoice number', required: true, aliases: ['Invoice Number', 'Invoice No', 'Invoice#', 'Inv No', 'Bill No', 'Voucher No', 'Voucher Number', 'Document Number', 'Doc No', 'Note Number', 'Note No', 'Credit Note Number', 'Credit Note#', 'Debit Note Number', 'Number'] },
  { key: 'doc_type', label: 'Document type', hint: 'invoice, credit note or debit note; blank is an invoice', aliases: ['Doc Type', 'Note Type', 'Voucher Type', 'Document Type'] },
  { key: 'date', label: 'Date', required: true, hint: 'yyyy-mm-dd, dd-mm-yyyy or 03-Apr-2026', aliases: ['Invoice Date', 'Inv Date', 'Bill Date', 'Voucher Date', 'Document Date', 'Note Date', 'Credit Note Date', 'Debit Note Date'] },
  { key: 'due_date', label: 'Due date', aliases: ['Due Date', 'Payment Due Date'] },
  { key: 'status', label: 'Status', hint: 'cancelled or void: counted in the documents issued and left out of the tables', aliases: ['Invoice Status', 'Document Status'] },
  { key: 'customer', label: 'Customer', aliases: ['Customer Name', 'Party Name', 'Buyer Name', 'Receiver Name', 'Name of Recipient', 'Recipient Name', 'Display Name', 'Party', 'Billed To', 'Customer Legal Name', 'Legal Name'] },
  { key: 'gstin', label: 'Customer GSTIN', hint: 'blank for a consumer (unregistered)', aliases: ['GSTIN', 'GSTIN/UIN of Recipient', 'GSTIN/UIN', 'GSTIN of Recipient', 'Buyer GSTIN', 'Party GSTIN', 'Receiver GSTIN', 'Customer GST', 'Customer GST No', 'GST No', 'GST Number', 'Recipient GSTIN', 'Customer GSTIN/UIN', 'GST Identification Number (GSTIN)'] },
  { key: 'place_of_supply', label: 'Place of supply', hint: 'state code (33), letters (TN) or name; from the GSTIN when blank, else your own state; 96 for an export', aliases: ['POS', 'Place Of Supply', 'Place of Supply (State)', 'State of Supply', 'Supply State', 'Place of Supply(POS)'] },
  { key: 'supply_type', label: 'Supply type', hint: 'regular, export with IGST, export under LUT, SEZ with IGST, SEZ without IGST or deemed export; blank is regular', aliases: ['Invoice Type', 'Export Type', 'Supply Type', 'GST Treatment', 'Type of Supply'] },
  { key: 'export_igst', label: 'Export IGST', hint: 'an export only: nil (under LUT) or paid; blank is nil', aliases: ['Export IGST', 'IGST on Export'] },
  { key: 'reverse_charge', label: 'Reverse charge', hint: 'Y when the buyer pays the GST', aliases: ['Reverse Charge', 'RCM', 'Reverse Charge (Y/N)', 'Is Reverse Charge', 'Reverse Charge Applicable'] },
  { key: 'against_invoice', label: 'Against invoice', hint: 'a note only: the invoice it changes', aliases: ['Original Invoice Number', 'Associated Invoice Number', 'Reference Invoice', 'Invoice/Advance Receipt Number', 'Against Invoice No', 'Original Invoice No', 'Reference Invoice Number'] },
  { key: 'customer_address', label: 'Customer address', hint: 'for the e-invoice', aliases: ['Billing Address', 'Billing Street', 'Buyer Address', 'Customer Address', 'Address'] },
  { key: 'customer_city', label: 'Customer city', aliases: ['Billing City', 'Buyer City', 'City', 'Location'] },
  { key: 'customer_pincode', label: 'Customer PIN code', aliases: ['Billing Code', 'Billing Pincode', 'Billing Zip', 'Billing PIN', 'Pincode', 'PIN', 'PIN Code', 'Zip', 'Zip Code', 'Postal Code', 'Buyer PIN'] },
  { key: 'customer_state', label: 'Customer state', hint: 'the billing state; from the GSTIN when blank', aliases: ['Billing State', 'Buyer State', 'State', 'Customer State Code'] },
  { key: 'item', label: 'Item', aliases: ['Item Name', 'Product', 'Product Name', 'Item Code', 'Particulars', 'Name of Item', 'Stock Item', 'Service'] },
  { key: 'description', label: 'Description', aliases: ['Item Desc', 'Item Description', 'Line Description', 'Product Description', 'Description of Goods', 'Description of Goods/Services'] },
  { key: 'hsn_sac', label: 'HSN/SAC', aliases: ['HSN', 'SAC', 'HSN Code', 'SAC Code', 'HSN/SAC Code', 'HSN SAC', 'HSN or SAC'] },
  { key: 'uqc', label: 'Unit', hint: 'GST unit code: NOS, PCS, KGS, LTR, BOX…', aliases: ['UQC', 'UOM', 'Usage Unit', 'Units', 'Unit of Measure', 'Unit Quantity Code'] },
  { key: 'qty', label: 'Quantity', aliases: ['Qty', 'Item Quantity', 'Total Quantity', 'Quantity Sold'] },
  { key: 'rate', label: 'Rate', hint: 'price of one unit, before discount and GST', aliases: ['Item Price', 'Price', 'Unit Price', 'Item Rate', 'Selling Price', 'Rate per Unit', 'Price per Unit'] },
  { key: 'discount_pct', label: 'Discount %', aliases: ['Discount', 'Discount(%)', 'Discount Percent', 'Discount Percentage', 'Item Discount %', 'Disc %'] },
  { key: 'discount_amount', label: 'Discount amount', aliases: ['Discount Amount', 'Item Discount Amount', 'Discount (Rs)', 'Disc Amount'] },
  { key: 'taxable', label: 'Taxable value', hint: 'quantity × rate less discount, when the file has it', aliases: ['Taxable Value', 'Taxable Amount', 'Assessable Value', 'Item Total', 'Taxable Value (Rs)', 'Net Amount'] },
  { key: 'gst_rate', label: 'GST rate', required: true, hint: 'the whole GST: 18, not 9 + 9', aliases: ['GST %', 'GST', 'Tax %', 'Tax Rate', 'Tax Percentage', 'Item Tax %', 'Item Tax', 'Rate of Tax', 'Applicable Tax Rate', 'GST Rate (%)', 'GST Rate', 'IGST Rate', 'Integrated Tax Rate', 'Item Tax Percentage', 'Tax Rate (%)'] },
  { key: 'tax_pref', label: 'Tax preference', hint: 'taxable, nil, exempt or non-GST; blank is taxable', aliases: ['Tax Preference', 'Nil/Exempt', 'Exemption Type', 'Tax Exemption', 'Taxability'] },
  { key: 'igst', label: 'IGST', hint: 'amounts are worked out from the rate when blank', aliases: ['IGST Amount', 'Integrated Tax', 'Integrated Tax Amount', 'Integrated Tax (Rs)'] },
  { key: 'cgst', label: 'CGST', aliases: ['CGST Amount', 'Central Tax', 'Central Tax Amount', 'Central Tax (Rs)'] },
  { key: 'sgst', label: 'SGST', aliases: ['SGST Amount', 'SGST/UTGST', 'SGST/UTGST Amount', 'UTGST', 'UTGST Amount', 'State/UT Tax', 'State/UT Tax Amount', 'State Tax', 'State/UT Tax (Rs)'] },
  { key: 'cess_rate', label: 'Cess %', aliases: ['Cess Rate', 'Cess Rate (%)', 'Cess Percentage'] },
  { key: 'cess', label: 'Cess amount', aliases: ['Cess Amount', 'Cess', 'Cess (Rs)', 'Cess Amount (Rs)'] },
  { key: 'invoice_value', label: 'Invoice value', hint: 'the invoice’s total, repeated on each of its rows; worked out from the lines when blank', aliases: ['Invoice Value', 'Invoice Total', 'Invoice Amount', 'Total', 'Total Amount', 'Grand Total', 'Note Value', 'Note Value (Rs)', 'Invoice Value (Rs)', 'Bill Amount'] },
  { key: 'shipping_bill_no', label: 'Shipping bill number', hint: 'an export only', aliases: ['Shipping Bill Number', 'Shipping Bill No', 'Shipping Bill/ Bill of Export Number', 'Shipping Bill No.', 'SB No'] },
  { key: 'shipping_bill_date', label: 'Shipping bill date', aliases: ['Shipping Bill Date', 'Shipping Bill/ Bill of Export Date', 'SB Date'] },
  { key: 'port_code', label: 'Port code', aliases: ['Port Code', 'Port'] },
  { key: 'currency', label: 'Currency', hint: 'an export only; the amounts stay in rupees', aliases: ['Currency Code', 'Foreign Currency'] },
  { key: 'country_code', label: 'Country code', hint: 'an export only: US, AE, GB…', aliases: ['Country Code', 'Country'] },
];

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const BY_NAME = new Map<string, CsvJsonKey>();
for (const c of CSV_JSON_COLUMNS) {
  for (const n of [c.key, c.label, ...c.aliases]) if (!BY_NAME.has(squash(n))) BY_NAME.set(squash(n), c.key);
}

/**
 * Each heading's column, or null. "Rate" is the unit price in Rekonza's and
 * Zoho's files, but the tax rate in the GST offline tool's sheets, which give a
 * taxable value and no price: read that way when the file has a taxable value,
 * no quantity and no other GST rate column.
 */
export function mapHeadings(headings: string[]): (CsvJsonKey | null)[] {
  const keys = headings.map((h) => BY_NAME.get(squash(h)) ?? null);
  const has = (k: CsvJsonKey) => keys.includes(k);
  if (has('taxable') && !has('qty') && !has('gst_rate')) {
    const at = keys.indexOf('rate');
    if (at >= 0) keys[at] = 'gst_rate';
  }
  // A heading read twice (two "Total" columns) counts the first time only.
  return keys.map((k, i) => (k && keys.indexOf(k) === i ? k : null));
}

// ── What the reading gives ───────────────────────────────────────────────────

export type DocKind = 'INV' | 'CRN' | 'DBN';
/** The supply, as GSTR-1 and the IRP tell them apart. */
export type CsvSupply = 'regular' | 'export_with_tax' | 'export_lut' | 'sez_with_tax' | 'sez_without_tax' | 'deemed_export';
export type LineTaxPref = 'taxable' | 'nil' | 'exempt' | 'non_gst';

export interface ConvLine {
  /** The line of the file it came from, counted from 1. */
  row: number;
  item: string;
  description: string;
  hsnSac: string;
  uqc: string | null;
  qty: number;
  ratePaise: Paise;
  discountPaise: Paise;
  taxablePaise: Paise;
  gstRatePct: number;
  cessRatePct: number;
  taxPref: LineTaxPref;
  /** The supply's GST. Under reverse charge the buyer pays it, and the invoice charges none. */
  cgstPaise: Paise;
  sgstPaise: Paise;
  igstPaise: Paise;
  cessPaise: Paise;
  /** What the invoice charges for the line. */
  totalPaise: Paise;
}

export interface ConvDoc {
  kind: DocKind;
  number: string;
  date: string;
  dueDate: string | null;
  cancelled: boolean;
  customer: string;
  gstin: string | null;
  /** Place of supply, a state code; 96 for an export. */
  pos: string;
  /** Within the seller's own state: CGST and SGST. */
  intra: boolean;
  supply: CsvSupply;
  reverseCharge: boolean;
  againstInvoice: string | null;
  buyer: { address: string; city: string; pincode: string; stateCode: string };
  export: { shippingBillNo: string | null; shippingBillDate: string | null; portCode: string | null; currency: string | null; countryCode: string | null } | null;
  lines: ConvLine[];
  taxablePaise: Paise;
  cgstPaise: Paise;
  sgstPaise: Paise;
  igstPaise: Paise;
  cessPaise: Paise;
  /** The invoice value: the file's, or the lines' total when it gives none. */
  totalPaise: Paise;
  /** The file's value less the lines' total: the round-off. */
  roundOffPaise: Paise;
  rows: number[];
  /** Things the portals may refuse, which do not stop the conversion. */
  warnings: string[];
}

export interface ConvProblem {
  rows: number[];
  number: string | null;
  message: string;
}

export interface ConvResult {
  docs: ConvDoc[];
  /** Documents left out, and why. */
  problems: ConvProblem[];
  /** Each heading of the file and the column it was read as (null: not used). */
  headings: { heading: string; key: CsvJsonKey | null }[];
  rowCount: number;
  /** Customers whose GSTIN, state or address came from Rekonza's own customer list. */
  filledFromCustomers: number;
}

/** A customer in the books, to fill what the file leaves out. */
export interface CustomerHint {
  name: string;
  gstin: string | null;
  stateCode: string | null;
  address: string | null;
  city: string | null;
  pincode: string | null;
}

// ── Reading cells ────────────────────────────────────────────────────────────

const cell = (v: unknown) => (v === null || v === undefined ? '' : String(v instanceof Date ? v.toISOString().slice(0, 10) : v)).replace(/^﻿/, '').trim();

/** A number as people type one: ₹1,20,000.50, (500), 18%, Rs. 40. NaN when it is not one; null when blank. */
export function readNumber(raw: string): number | null {
  let s = raw.trim();
  if (!s || s === '-') return null;
  const negative = /^\(.*\)$/.test(s) || /^-/.test(s);
  s = s.replace(/[(),\s₹%]/g, '').replace(/^(rs\.?|inr)/i, '').replace(/^-/, '');
  if (!/^\d*\.?\d+$/.test(s)) return NaN;
  const n = Number(s);
  return negative ? -n : n;
}

/** Every rate the GST portal and the IRP take, old ones included (a note against a 2024 invoice carries its rate). */
export const PORTAL_GST_RATES = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40] as const;

/** "18", "18%", "GST 18", "IGST @ 18%" → 18. NaN when there is no number; null when blank. */
function readRate(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const m = /(\d+(?:\.\d+)?)/.exec(s.replace(/,/g, ''));
  return m ? Number(m[1]) : NaN;
}

const STATE_BY_NAME = new Map<string, string>(Object.entries(GST_STATES).map(([code, name]) => [squash(name), code]));
for (const [n, code] of [
  ['othercountry', '96'], ['othercountries', '96'], ['foreign', '96'], ['overseas', '96'], ['outsideindia', '96'], ['export', '96'],
  ['otherterritory', '97'], ['orissa', '21'], ['pondicherry', '34'], ['jammuandkashmir', '01'], ['andamanandnicobarislands', '35'],
  ['dadraandnagarhaveli', '26'], ['damananddiu', '26'], ['dadranagarhavelianddamananddiu', '26'], ['uttaranchal', '05'], ['delhincr', '07'], ['newdelhi', '07'],
] as const) STATE_BY_NAME.set(n, code);

/** A state code from "33", "33-Tamil Nadu", "TN", "[TN] - Tamil Nadu" or "Tamil Nadu". */
export function readStateCode(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const digits = /^(\d{1,2})(?:\D|$)/.exec(s);
  if (digits) {
    const code = digits[1].padStart(2, '0');
    return GST_STATES[code] || code === '97' ? code : null;
  }
  const bracket = /^\[([A-Za-z]{2})\]/.exec(s);
  if (bracket) return stateFromAlpha(bracket[1]);
  if (/^[A-Za-z]{2}$/.test(s)) return stateFromAlpha(s);
  return STATE_BY_NAME.get(squash(s.replace(/^.*?-\s*/, ''))) ?? STATE_BY_NAME.get(squash(s)) ?? null;
}

function readKind(raw: string, fallback: DocKind): DocKind | null {
  const s = squash(raw);
  if (!s) return fallback;
  if (['inv', 'invoice', 'taxinvoice', 'salesinvoice', 'sales', 'sale', 'billofsupply', 'i', 'b2b', 'b2c', 'regular', 'r'].includes(s)) return 'INV';
  if (['c', 'cr', 'crn', 'cn', 'credit', 'creditnote', 'creditnotes', 'salesreturn', 'return', 'returns'].includes(s)) return 'CRN';
  if (['d', 'dr', 'dbn', 'dn', 'debit', 'debitnote', 'debitnotes'].includes(s)) return 'DBN';
  return null;
}

/** The supply named in the file, or null when it is left to the place of supply. 'unknown' when it cannot be read. */
function readSupply(raw: string, exportIgst: string): CsvSupply | null | 'unknown' {
  const s = squash(raw);
  if (!s) return null;
  const without = /(without|wopay|wop$|sewop|expwop|lut|nil|zerorated)/.test(s);
  const withTax = /(withpay|wpay|withtax|withigst|igstpaid|paid|sewp|expwp|payment)/.test(s);
  if (s.includes('sez') || s.startsWith('sew')) return without ? 'sez_without_tax' : withTax ? 'sez_with_tax' : 'sez_without_tax';
  if (s.includes('deemed') || s === 'de' || s === 'dexp') return 'deemed_export';
  if (s.includes('exp') || s === 'wpay' || s === 'wopay' || s.includes('lut') || s.includes('overseas')) {
    if (without) return 'export_lut';
    if (withTax) return 'export_with_tax';
    return /paid|yes|y/.test(squash(exportIgst)) ? 'export_with_tax' : 'export_lut';
  }
  if (['r', 'b2b', 'b2c', 'b2cs', 'b2cl', 'taxable', 'domestic', 'intra', 'inter', 'intrastate', 'interstate'].includes(s)) return 'regular';
  // Zoho Books' GST treatments: business_gst, business_none, consumer, tax_deductor, composition…
  if (/(regular|business|consumer|registered|composition|deductor|collector|normal)/.test(s)) return 'regular';
  return 'unknown';
}

function readTaxPref(raw: string): LineTaxPref | null {
  const s = squash(raw);
  if (!s || s === 'taxable' || s === 'gst' || s === 'regular') return 'taxable';
  if (s.startsWith('nil')) return 'nil';
  if (s.startsWith('exempt') || s === 'taxexempt' || s === 'nontaxable') return 'exempt';
  if (s.includes('nongst') || s.includes('outofscope')) return 'non_gst';
  return null;
}

const yes = (raw: string) => /^(y|yes|true|1|rcm|applicable)$/i.test(raw.trim());

/** The GST portal's B2CL limit: an inter-state invoice to a consumer above it is reported invoice by invoice. */
export function b2clLimit(date: string): Paise {
  return date < '2024-08-01' ? 2_50_000_00 : 1_00_000_00;
}

// ── The reading ──────────────────────────────────────────────────────────────

interface RowCells { row: number; get: (k: CsvJsonKey) => string }

/**
 * The file's grid (headings first, as lib/imports/read-file gives it) read
 * into documents. `sellerState` decides CGST + SGST against IGST where the
 * file gives no tax amounts; `customers` fills a GSTIN, state or address the
 * file leaves out, when the customer is in the books under the same name.
 */
export function readInvoiceCsv(
  grid: unknown[][],
  opts: { sellerState: string; customers?: CustomerHint[] },
): ConvResult {
  const found = findHeader(grid, (cells) => mapHeadings(cells).filter(Boolean).length, 2);
  const empty: ConvResult = { docs: [], problems: [], headings: [], rowCount: 0, filledFromCustomers: 0 };
  if (!found) return { ...empty, problems: [{ rows: [], number: null, message: 'The file has no row of headings.' }] };
  const keys = mapHeadings(found.headings);
  const headings = found.headings.map((heading, i) => ({ heading, key: keys[i] }));
  const col = new Map<CsvJsonKey, number>();
  keys.forEach((k, i) => { if (k) col.set(k, i); });

  const missing: string[] = [];
  if (!col.has('invoice_no')) missing.push('Invoice number');
  if (!col.has('date')) missing.push('Date');
  if (!col.has('rate') && !col.has('taxable')) missing.push('Rate or Taxable value');
  if (!col.has('gst_rate') && !col.has('igst') && !col.has('cgst')) missing.push('GST rate');
  if (missing.length) {
    return { ...empty, headings, problems: [{ rows: [found.headerAt + 1], number: null, message: `The file has no ${missing.join(', ')} column. Headings found: ${found.headings.filter(Boolean).join(', ')}.` }] };
  }

  // A file whose number column is headed "Credit Note Number" holds credit notes.
  const numberHeading = squash(found.headings[col.get('invoice_no')!]);
  const defaultKind: DocKind = numberHeading.includes('credit') ? 'CRN' : numberHeading.includes('debit') ? 'DBN' : 'INV';

  // Rows, grouped into documents in the order they first appear.
  const groups = new Map<string, RowCells[]>();
  const problems: ConvProblem[] = [];
  let rowCount = 0;
  let current: string | null = null;
  for (let i = found.bodyFrom; i < grid.length; i++) {
    const raw = (grid[i] ?? []).map(cell);
    if (!raw.some(Boolean)) continue;
    rowCount++;
    const r: RowCells = { row: i + 1, get: (k) => (col.has(k) ? raw[col.get(k)!] ?? '' : '') };
    const number = r.get('invoice_no');
    if (!number) {
      // A row with no number carries on the document above it.
      if (current) { groups.get(current)!.push(r); continue; }
      problems.push({ rows: [r.row], number: null, message: 'No invoice number, and no invoice above it to belong to.' });
      continue;
    }
    const kind = readKind(r.get('doc_type'), defaultKind);
    if (!kind) {
      problems.push({ rows: [r.row], number, message: `Document type "${r.get('doc_type')}": give invoice, credit note or debit note.` });
      current = null;
      continue;
    }
    current = `${kind}|${number}`;
    groups.set(current, [...(groups.get(current) ?? []), r]);
  }

  // 04/05/2026 is the 4th of May in an Indian file; one date in the column with a 13 or more settles it either way.
  const dayOrder = detectDayOrder([...groups.values()].flat().map((r) => r.get('date')).filter(Boolean)).order;
  const customers = new Map((opts.customers ?? []).map((c) => [squash(c.name), c]));
  const docs: ConvDoc[] = [];
  let filled = 0;

  for (const [key, rows] of groups) {
    const [kind, number] = [key.slice(0, 3) as DocKind, key.slice(4)];
    const fail = (message: string, at = rows) => problems.push({ rows: at.map((r) => r.row), number, message });
    const warnings: string[] = [];
    // The document's own fields: the first row that has each, and every row must agree.
    const head = (k: CsvJsonKey) => rows.map((r) => r.get(k)).find(Boolean) ?? '';
    const disagree = (k: CsvJsonKey) => new Set(rows.map((r) => r.get(k)).filter(Boolean).map(squash)).size > 1;

    const status = squash(head('status'));
    if (status === 'draft') { fail('A draft: not issued, so not converted.'); continue; }
    const cancelled = /^(cancel|void|deleted)/.test(status);

    const date = parseDate(head('date'), dayOrder);
    if (!date) { fail(head('date') ? `Date "${head('date')}" is not a date.` : 'No date.'); continue; }
    if (disagree('date')) { fail('Its rows give different dates.'); continue; }
    if (disagree('customer')) { fail('Its rows give different customers.'); continue; }
    if (disagree('gstin')) { fail('Its rows give different customer GSTINs.'); continue; }

    let customer = head('customer');
    const known = customers.get(squash(customer));
    let fromBooks = false;
    let gstin: string | null = head('gstin').toUpperCase().replace(/\s/g, '') || null;
    if (gstin === 'URP' || gstin === 'NA' || gstin === 'UNREGISTERED') gstin = null;
    // No GSTIN column at all: the customer's own, when the books know them.
    if (!col.has('gstin') && known?.gstin) { gstin = known.gstin; fromBooks = true; }
    if (gstin && !isValidGstin(gstin)) { fail(`Customer GSTIN ${gstin} is not a valid GSTIN (the check digit or the pattern is wrong).`); continue; }
    if (!customer) customer = gstin ?? 'Consumer';

    const exportIgst = head('export_igst');
    const supplyRead = readSupply(head('supply_type'), exportIgst);
    if (supplyRead === 'unknown') { fail(`Supply type "${head('supply_type')}" is not one this reads: regular, export with IGST, export under LUT, SEZ with IGST, SEZ without IGST or deemed export.`); continue; }

    const posRaw = head('place_of_supply');
    let pos = posRaw ? readStateCode(posRaw) : null;
    if (posRaw && !pos) { fail(`Place of supply "${posRaw}" is not a state this knows.`); continue; }
    let supply: CsvSupply = supplyRead ?? 'regular';
    if (!supplyRead && pos === '96') supply = /paid|yes|^y$/i.test(exportIgst.trim()) ? 'export_with_tax' : 'export_lut';
    const isExport = supply === 'export_with_tax' || supply === 'export_lut';
    if (isExport) pos = '96';
    pos ??= gstin ? gstin.slice(0, 2) : known?.stateCode || opts.sellerState;
    if (!isExport && pos === '96') { fail('Place of supply 96 (outside India) on a supply that is not an export: name the supply type as an export.'); continue; }
    if ((supply === 'sez_with_tax' || supply === 'sez_without_tax' || supply === 'deemed_export') && !gstin) {
      fail('An SEZ supply or a deemed export is to a registered buyer: give the customer’s GSTIN.'); continue;
    }
    // Zero-rated supplies (exports, SEZ) and SEZ with IGST are always IGST; a deemed export follows the place of supply.
    const intra = !isExport && !supply.startsWith('sez') && pos === opts.sellerState;

    const reverseCharge = yes(head('reverse_charge'));
    if (reverseCharge && !gstin) { fail('Reverse charge applies only to a registered buyer: give the customer’s GSTIN, or take the Y off.'); continue; }
    if (reverseCharge && supply !== 'regular') { fail('Reverse charge does not apply to an export, an SEZ supply or a deemed export.'); continue; }

    // ── Lines ──
    const lines: ConvLine[] = [];
    let bad = false;
    let noHsn = 0;
    // Many programs write a note's amounts as negative figures; a note carries them as they are, its type says which way.
    const note = kind !== 'INV';
    const amount = (r: RowCells, k: CsvJsonKey) => { const v = readNumber(r.get(k)); return note && v !== null ? Math.abs(v) : v; };
    for (const r of rows) {
      const num = (k: CsvJsonKey) => amount(r, k);
      const lineFail = (m: string) => { fail(m, [r]); bad = true; };
      const qtyRaw = num('qty');
      const rateRaw = num('rate');
      const taxableRaw = num('taxable');
      const given = { igst: num('igst'), cgst: num('cgst'), sgst: num('sgst'), cess: num('cess') };
      const item = r.get('item');
      const description = r.get('description');
      // A row with nothing billed on it (a heading repeated, a blank tail of a group) is passed over.
      if (rateRaw === null && taxableRaw === null && !item && !description) continue;
      const discountAmount = num('discount_amount');
      const discountPct = readNumber(r.get('discount_pct'));
      for (const [label, v] of [['Quantity', qtyRaw], ['Rate', rateRaw], ['Taxable value', taxableRaw], ['IGST', given.igst], ['CGST', given.cgst], ['SGST', given.sgst], ['Cess amount', given.cess], ['Discount amount', discountAmount], ['Discount %', discountPct]] as const) {
        if (Number.isNaN(v)) lineFail(`${label} on line ${r.row} is not a number.`);
      }
      if (bad) break;
      if (rateRaw === null && taxableRaw === null) { lineFail(`Line ${r.row} has no rate and no taxable value.`); break; }
      if ((qtyRaw ?? 0) < 0 || (rateRaw ?? 0) < 0 || (taxableRaw ?? 0) < 0) { lineFail(`Line ${r.row} has a negative amount: a return is a credit note, with the amounts as they are.`); break; }

      const taxPref = readTaxPref(r.get('tax_pref'));
      if (!taxPref) { lineFail(`Tax preference "${r.get('tax_pref')}" on line ${r.row}: give taxable, nil, exempt or non-GST.`); break; }

      const qty = qtyRaw ?? 1;
      if (qty === 0 && taxableRaw === null) { lineFail(`Line ${r.row} has a quantity of 0 and no taxable value.`); break; }
      let ratePaise = rateRaw !== null ? toPaise(rateRaw) : Math.round(toPaise(taxableRaw!) / (qty || 1));
      const gross = mulQty(ratePaise, qty);
      let discountPaise = discountAmount !== null ? toPaise(discountAmount) : discountPct !== null ? pctOf(gross, discountPct) : 0;
      if (discountPaise > gross) { lineFail(`The discount on line ${r.row} is more than the line.`); break; }
      let taxablePaise = gross - discountPaise;
      if (taxableRaw !== null) {
        // The file's taxable value is the figure; the discount is what lies between it and quantity × rate.
        taxablePaise = toPaise(taxableRaw);
        discountPaise = Math.max(0, gross - taxablePaise);
        if (gross < taxablePaise) { ratePaise = Math.round(taxablePaise / (qty || 1)); discountPaise = Math.max(0, mulQty(ratePaise, qty) - taxablePaise); }
      }

      const taxedLine = taxPref === 'taxable' && supply !== 'export_lut' && supply !== 'sez_without_tax';
      const givenTax = [given.igst, given.cgst, given.sgst].some((v) => v !== null);
      let gstRatePct = readRate(r.get('gst_rate'));
      if (Number.isNaN(gstRatePct)) { lineFail(`GST rate "${r.get('gst_rate')}" on line ${r.row} is not a number.`); break; }
      if (gstRatePct === null) {
        // No rate: read it off the tax amounts, when the file gives them.
        const t = toPaise((given.igst ?? 0) + (given.cgst ?? 0) + (given.sgst ?? 0));
        const pct = taxablePaise > 0 ? (t * 100) / taxablePaise : 0;
        gstRatePct = givenTax ? PORTAL_GST_RATES.find((x) => Math.abs(x - pct) < 0.06) ?? null : taxPref === 'taxable' ? null : 0;
        if (gstRatePct === null) { lineFail(`Line ${r.row} has no GST rate${givenTax ? `, and its tax (${pct.toFixed(2)}% of the taxable value) is no GST rate` : ''}.`); break; }
      }
      if (!(PORTAL_GST_RATES as readonly number[]).includes(gstRatePct)) {
        lineFail(`GST rate ${gstRatePct}% on line ${r.row} is not a GST rate (${PORTAL_GST_RATES.join(', ')}). Give the whole rate: 18, not 9 for CGST.`); break;
      }
      if (taxPref !== 'taxable' && gstRatePct !== 0) { lineFail(`Line ${r.row} is ${taxPref === 'non_gst' ? 'non-GST' : taxPref} but carries a ${gstRatePct}% rate.`); break; }
      const cessRatePct = readRate(r.get('cess_rate')) ?? 0;
      if (Number.isNaN(cessRatePct)) { lineFail(`Cess % on line ${r.row} is not a number.`); break; }

      // The file's own tax amounts are the figures, when it gives them. Otherwise they are worked out
      // as Rekonza's own invoices are (lib/tax/gst.ts computeLineTax): the odd paisa goes to CGST.
      // Under reverse charge the invoice charged none, so a file's zeros say nothing: the tax the
      // buyer owes is worked out from the rate.
      let cgst = 0, sgst = 0, igst = 0, cess = 0;
      const useGiven = givenTax && !(reverseCharge && (given.igst ?? 0) + (given.cgst ?? 0) + (given.sgst ?? 0) === 0);
      if (useGiven) {
        igst = toPaise(given.igst ?? 0); cgst = toPaise(given.cgst ?? 0); sgst = toPaise(given.sgst ?? 0);
      } else if (taxedLine) {
        if (intra) { const t = pctOf(taxablePaise, gstRatePct); sgst = Math.floor(t / 2); cgst = t - sgst; } else igst = pctOf(taxablePaise, gstRatePct);
      }
      cess = given.cess !== null && !(reverseCharge && given.cess === 0) ? toPaise(given.cess) : taxedLine ? pctOf(taxablePaise, cessRatePct) : 0;
      if (!taxedLine && cgst + sgst + igst > 0) {
        warnings.push(`Line ${r.row} charges GST on a supply that carries none (${taxPref !== 'taxable' ? taxPref : supply === 'export_lut' ? 'export under LUT' : 'SEZ without IGST'}).`);
      }
      if (intra && igst > 0) warnings.push(`Line ${r.row} charges IGST, but the place of supply is your own state (${pos}): CGST and SGST are expected.`);
      if (!intra && cgst + sgst > 0) warnings.push(`Line ${r.row} charges CGST and SGST, but the place of supply (${pos}) is another state: IGST is expected.`);
      if (useGiven && taxedLine) {
        const expected = pctOf(taxablePaise, gstRatePct);
        if (Math.abs(cgst + sgst + igst - expected) > 100) warnings.push(`Line ${r.row}: the tax given (₹${((cgst + sgst + igst) / 100).toFixed(2)}) is not ${gstRatePct}% of ₹${(taxablePaise / 100).toFixed(2)}.`);
      }

      const hsnSac = r.get('hsn_sac').replace(/\s/g, '');
      const uqcRaw = r.get('uqc');
      const uqc = toUqc(uqcRaw);
      if (uqcRaw && !uqc) warnings.push(`Unit "${uqcRaw}" on line ${r.row} is no GST unit code; read as OTH.`);
      if (!hsnSac) noHsn++;
      else if (!/^\d{4}(\d{2}){0,2}$/.test(hsnSac)) warnings.push(`HSN/SAC ${hsnSac} on line ${r.row} should be 4, 6 or 8 digits.`);

      const taxCharged = reverseCharge ? 0 : cgst + sgst + igst + cess;
      lines.push({
        row: r.row, item, description: description || item, hsnSac, uqc: uqc ?? (uqcRaw ? 'OTH' : null), qty, ratePaise, discountPaise, taxablePaise,
        gstRatePct, cessRatePct, taxPref, cgstPaise: cgst, sgstPaise: sgst, igstPaise: igst, cessPaise: cess,
        totalPaise: taxablePaise + taxCharged,
      });
    }
    if (bad) continue;
    if (!lines.length) { fail('No lines with an amount.'); continue; }
    if (noHsn) warnings.push(`${noHsn === lines.length ? (noHsn === 1 ? 'Its line has' : `All ${noHsn} lines have`) : `${noHsn} of its ${lines.length} lines have`} no HSN/SAC: GSTR-1's HSN table and the e-invoice need one.`);

    const sum = (pick: (l: ConvLine) => number) => lines.reduce((t, l) => t + pick(l), 0);
    const linesTotal = sum((l) => l.totalPaise);
    let totalPaise = linesTotal;
    const valueCells = rows.map((r) => readNumber(r.get('invoice_value'))).filter((v): v is number => v !== null).map((v) => (note ? Math.abs(v) : v));
    if (valueCells.some(Number.isNaN)) { fail('Its invoice value is not a number.'); continue; }
    if (valueCells.length && new Set(valueCells).size === 1) totalPaise = toPaise(valueCells[0]);
    else if (valueCells.length) warnings.push('Its rows give different invoice values, so the lines’ total is used.');
    const roundOffPaise = totalPaise - linesTotal;
    if (Math.abs(roundOffPaise) >= 100_00) warnings.push(`The invoice value (₹${(totalPaise / 100).toFixed(2)}) is ₹${(Math.abs(roundOffPaise) / 100).toFixed(2)} ${roundOffPaise > 0 ? 'more' : 'less'} than its lines: the IRP takes a round-off of up to ₹99.99.`);

    const stateRaw = head('customer_state');
    let buyerState = (stateRaw && readStateCode(stateRaw)) || (gstin ? gstin.slice(0, 2) : '') || known?.stateCode || pos;
    if (isExport) buyerState = '96';
    let address = head('customer_address');
    let city = head('customer_city');
    let pincode = head('customer_pincode').replace(/\s/g, '');
    if (known && ((!address && known.address) || (!city && known.city) || (!pincode && known.pincode))) {
      address ||= known.address ?? '';
      city ||= known.city ?? '';
      pincode ||= known.pincode ?? '';
      fromBooks = true;
    }
    if (fromBooks) filled++;

    const sb = head('shipping_bill_date');
    docs.push({
      kind, number, date, dueDate: parseDate(head('due_date'), dayOrder), cancelled, customer, gstin, pos, intra, supply,
      reverseCharge, againstInvoice: head('against_invoice') || null,
      buyer: { address, city, pincode, stateCode: buyerState },
      export: isExport
        ? { shippingBillNo: head('shipping_bill_no') || null, shippingBillDate: sb ? parseDate(sb, dayOrder) : null, portCode: head('port_code') || null, currency: head('currency').toUpperCase() || null, countryCode: head('country_code').toUpperCase().slice(0, 2) || null }
        : null,
      lines,
      taxablePaise: sum((l) => l.taxablePaise), cgstPaise: sum((l) => l.cgstPaise), sgstPaise: sum((l) => l.sgstPaise),
      igstPaise: sum((l) => l.igstPaise), cessPaise: sum((l) => l.cessPaise),
      totalPaise, roundOffPaise, rows: rows.map((r) => r.row), warnings: [...new Set(warnings)],
    });
  }

  return { docs, problems, headings, rowCount, filledFromCustomers: filled };
}

/** The months the documents fall in, newest first, with how many each holds. */
export function monthsOf(docs: ConvDoc[]): { month: string; count: number }[] {
  const m = new Map<string, number>();
  for (const d of docs) m.set(d.date.slice(0, 7), (m.get(d.date.slice(0, 7)) ?? 0) + 1);
  return [...m].sort((a, b) => b[0].localeCompare(a[0])).map(([month, count]) => ({ month, count }));
}

// ── GSTR-1 ───────────────────────────────────────────────────────────────────

/** Rupees with two decimals, as a JSON number. */
const r2 = (paise: Paise) => Math.round(paise) / 100;
/** 2026-07-14 → 14-07-2026, as the GST portal writes dates. */
const dmy = (iso: string) => `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}`;
/** From the May 2025 period the HSN table has a B2B part and a B2C part. */
const HSN_SPLIT_FROM = '2025-05';

type Money = { taxable: Paise; cgst: Paise; sgst: Paise; igst: Paise; cess: Paise };
interface RateRow extends Money { rate: number; taxPref: LineTaxPref }

/** A document's lines summed rate by rate, as every GSTR-1 table wants them. */
function byRate(d: ConvDoc): RateRow[] {
  const m = new Map<string, RateRow>();
  for (const l of d.lines) {
    const k = `${l.gstRatePct}|${l.taxPref}`;
    const prev = m.get(k) ?? { rate: l.gstRatePct, taxPref: l.taxPref, taxable: 0, cgst: 0, sgst: 0, igst: 0, cess: 0 };
    m.set(k, { ...prev, taxable: prev.taxable + l.taxablePaise, cgst: prev.cgst + l.cgstPaise, sgst: prev.sgst + l.sgstPaise, igst: prev.igst + l.igstPaise, cess: prev.cess + l.cessPaise });
  }
  return [...m.values()].sort((a, b) => a.rate - b.rate);
}

/** Table 8 takes nil-rated, exempt and non-GST lines, and a 0% line that is not zero-rated. */
const isNil = (d: ConvDoc, l: RateRow) => l.taxPref !== 'taxable' || (l.rate === 0 && d.supply === 'regular');

const itemDet = (l: RateRow, heads: 'all' | 'igst') => heads === 'all'
  ? { rt: l.rate, txval: r2(l.taxable), iamt: r2(l.igst), camt: r2(l.cgst), samt: r2(l.sgst), csamt: r2(l.cess) }
  : { rt: l.rate, txval: r2(l.taxable), iamt: r2(l.igst), csamt: r2(l.cess) };
const wrapped = (lines: RateRow[], heads: 'all' | 'igst') => lines.map((l, i) => ({ num: i + 1, itm_det: itemDet(l, heads) }));

/** Serial ranges for table 13, one per series: INV/26-27/0041 is series "INV/26-27/". */
function seriesRanges(docs: { number: string; cancelled: boolean }[]) {
  const bySeries = new Map<string, { number: string; cancelled: boolean; n: number }[]>();
  for (const d of docs) {
    const m = /^(.*?)(\d+)$/.exec(d.number);
    const key = m ? m[1] : d.number;
    bySeries.set(key, [...(bySeries.get(key) ?? []), { ...d, n: m ? Number(m[2]) : 0 }]);
  }
  return [...bySeries.values()].map((list, i) => {
    list.sort((a, b) => a.n - b.n || a.number.localeCompare(b.number));
    const cancel = list.filter((d) => d.cancelled).length;
    return { num: i + 1, from: list[0].number, to: list[list.length - 1].number, totnum: list.length, cancel, net_issue: list.length - cancel };
  });
}

/**
 * The GST portal's GSTR-1 file for `month` (yyyy-mm), from the documents
 * dated in it. Where each goes:
 *
 *   export (LUT or with IGST)           exp,  WOPAY / WPAY
 *   SEZ                                 b2b,  inv_typ SEWOP / SEWP
 *   deemed export                       b2b,  inv_typ DE
 *   buyer with a GSTIN                  b2b,  inv_typ R, grouped by buyer
 *   inter-state, no GSTIN, over limit   b2cl, grouped by state
 *   any other consumer sale             b2cs, summed by state and rate
 *   nil-rated, exempt or non-GST        nil (table 8)
 *
 * A note to a GSTIN goes in cdnr; a note against an export, or against a B2CL
 * invoice in the same file, in cdnur; any other note to a consumer changes the
 * B2CS figures. Under reverse charge the invoice charged no GST, and the return
 * reports the tax the buyer owes, rchrg Y.
 */
export function toGstr1(docs: ConvDoc[], opts: { gstin: string; month: string }): Record<string, unknown> {
  const inMonth = docs.filter((d) => d.date.startsWith(opts.month));
  const invoicesByNumber = new Map(docs.filter((d) => d.kind === 'INV').map((d) => [d.number, d]));

  const b2b = new Map<string, unknown[]>();
  const b2cl = new Map<string, unknown[]>();
  const b2cs = new Map<string, Money & { sply_ty: string; pos: string; rt: number }>();
  const exp = { WPAY: [] as unknown[], WOPAY: [] as unknown[] };
  const nil = new Map<string, { nil: Paise; expt: Paise; ngsup: Paise }>();
  const cdnr = new Map<string, unknown[]>();
  const cdnur: unknown[] = [];
  const hsn = new Map<string, { registered: boolean; code: string; desc: string; uqc: string; rate: number; qty: number } & Money>();

  const nilKey = (d: ConvDoc) => (d.gstin ? (d.intra ? 'INTRAB2B' : 'INTRB2B') : (d.intra ? 'INTRAB2C' : 'INTRB2C'));
  const addNil = (d: ConvDoc, l: RateRow, sign: number) => {
    const row = nil.get(nilKey(d)) ?? { nil: 0, expt: 0, ngsup: 0 };
    row[l.taxPref === 'exempt' ? 'expt' : l.taxPref === 'non_gst' ? 'ngsup' : 'nil'] += sign * l.taxable;
    nil.set(nilKey(d), row);
  };
  const addB2cs = (d: ConvDoc, l: RateRow, sign: number) => {
    const sply_ty = d.intra ? 'INTRA' : 'INTER';
    const key = `${sply_ty}|${d.pos}|${l.rate}`;
    const prev = b2cs.get(key) ?? { taxable: 0, cgst: 0, sgst: 0, igst: 0, cess: 0, sply_ty, pos: d.pos, rt: l.rate };
    b2cs.set(key, { ...prev, taxable: prev.taxable + sign * l.taxable, cgst: prev.cgst + sign * l.cgst, sgst: prev.sgst + sign * l.sgst, igst: prev.igst + sign * l.igst, cess: prev.cess + sign * l.cess });
  };
  const addHsn = (d: ConvDoc, sign: number) => {
    for (const l of d.lines) {
      const code = l.hsnSac;
      const service = code.startsWith('99');
      const uqc = service ? 'NA' : l.uqc ?? 'NOS';
      const key = `${d.gstin ? 1 : 0}|${code}|${uqc}|${l.gstRatePct}`;
      const prev = hsn.get(key) ?? { registered: !!d.gstin, code, desc: (l.description || l.item).trim().slice(0, 30), uqc, rate: l.gstRatePct, qty: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, cess: 0 };
      hsn.set(key, {
        ...prev, qty: prev.qty + (service ? 0 : sign * l.qty), taxable: prev.taxable + sign * l.taxablePaise,
        cgst: prev.cgst + sign * l.cgstPaise, sgst: prev.sgst + sign * l.sgstPaise, igst: prev.igst + sign * l.igstPaise, cess: prev.cess + sign * l.cessPaise,
      });
    }
  };

  for (const d of inMonth.filter((x) => x.kind === 'INV' && !x.cancelled)) {
    const lines = byRate(d);
    for (const l of lines) if (isNil(d, l)) addNil(d, l, 1);
    addHsn(d, 1);
    const taxed = lines.filter((l) => !isNil(d, l));
    if (!taxed.length) continue;
    const base = { inum: d.number, idt: dmy(d.date), val: r2(d.totalPaise) };
    if (d.supply === 'export_with_tax' || d.supply === 'export_lut') {
      (d.supply === 'export_with_tax' ? exp.WPAY : exp.WOPAY).push({
        ...base,
        ...(d.export?.portCode ? { sbpcode: d.export.portCode } : {}),
        ...(d.export?.shippingBillNo ? { sbnum: d.export.shippingBillNo } : {}),
        ...(d.export?.shippingBillDate ? { sbdt: dmy(d.export.shippingBillDate) } : {}),
        itms: taxed.map((l) => ({ txval: r2(l.taxable), rt: l.rate, iamt: r2(l.igst), csamt: r2(l.cess) })),
      });
    } else if (d.gstin) {
      const inv_typ = d.supply === 'sez_with_tax' ? 'SEWP' : d.supply === 'sez_without_tax' ? 'SEWOP' : d.supply === 'deemed_export' ? 'DE' : 'R';
      b2b.set(d.gstin, [...(b2b.get(d.gstin) ?? []), { ...base, pos: d.pos, rchrg: d.reverseCharge ? 'Y' : 'N', inv_typ, itms: wrapped(taxed, 'all') }]);
    } else if (!d.intra && d.totalPaise > b2clLimit(d.date)) {
      b2cl.set(d.pos, [...(b2cl.get(d.pos) ?? []), { ...base, itms: wrapped(taxed, 'igst') }]);
    } else {
      for (const l of taxed) addB2cs(d, l, 1);
    }
  }

  // Credit notes take value off (-1), debit notes add it (+1); both go where the invoice they follow went.
  for (const d of inMonth.filter((x) => x.kind !== 'INV' && !x.cancelled)) {
    const sign = d.kind === 'CRN' ? -1 : 1;
    const ntty = d.kind === 'CRN' ? 'C' : 'D';
    const lines = byRate(d);
    addHsn(d, sign);
    const base = { ntty, nt_num: d.number, nt_dt: dmy(d.date), val: r2(d.totalPaise) };
    if (d.gstin) {
      // A note to a registered buyer goes in whole: the buyer reverses the credit, nil lines included.
      const inv_typ = d.supply === 'sez_with_tax' ? 'SEWP' : d.supply === 'sez_without_tax' ? 'SEWOP' : d.supply === 'deemed_export' ? 'DE' : 'R';
      cdnr.set(d.gstin, [...(cdnr.get(d.gstin) ?? []), { ...base, pos: d.pos, rchrg: d.reverseCharge ? 'Y' : 'N', inv_typ, itms: wrapped(lines, 'all') }]);
      continue;
    }
    for (const l of lines) if (isNil(d, l)) addNil(d, l, sign);
    const taxed = lines.filter((l) => !isNil(d, l));
    if (!taxed.length) continue;
    const original = d.againstInvoice ? invoicesByNumber.get(d.againstInvoice) : undefined;
    const supply = original?.supply ?? d.supply;
    if (supply === 'export_with_tax' || supply === 'export_lut') {
      cdnur.push({ typ: supply === 'export_with_tax' ? 'EXPWP' : 'EXPWOP', ...base, itms: wrapped(taxed, 'igst') });
    } else if (original && !original.gstin && !original.intra && original.totalPaise > b2clLimit(original.date)) {
      cdnur.push({ typ: 'B2CL', ...base, pos: d.pos, itms: wrapped(taxed, 'igst') });
    } else {
      for (const l of taxed) addB2cs(d, l, sign);
    }
  }

  const file: Record<string, unknown> = { gstin: opts.gstin, fp: opts.month.slice(5, 7) + opts.month.slice(0, 4) };
  const put = (key: string, rows: unknown[]) => { if (rows.length) file[key] = rows; };
  put('b2b', [...b2b].map(([ctin, inv]) => ({ ctin, inv })));
  put('cdnr', [...cdnr].map(([ctin, nt]) => ({ ctin, nt })));
  put('b2cl', [...b2cl].map(([pos, inv]) => ({ pos, inv })));
  put('b2cs', [...b2cs.values()].filter((r) => r.taxable !== 0 || r.igst + r.cgst + r.sgst + r.cess !== 0).map((r) => ({
    sply_ty: r.sply_ty, pos: r.pos, typ: 'OE', rt: r.rt, txval: r2(r.taxable), iamt: r2(r.igst), camt: r2(r.cgst), samt: r2(r.sgst), csamt: r2(r.cess),
  })));
  put('exp', [...(exp.WPAY.length ? [{ exp_typ: 'WPAY', inv: exp.WPAY }] : []), ...(exp.WOPAY.length ? [{ exp_typ: 'WOPAY', inv: exp.WOPAY }] : [])]);
  if (nil.size) {
    file.nil = {
      inv: ['INTRB2B', 'INTRAB2B', 'INTRB2C', 'INTRAB2C'].filter((k) => nil.has(k))
        .map((k) => ({ sply_ty: k, nil_amt: r2(nil.get(k)!.nil), expt_amt: r2(nil.get(k)!.expt), ngsup_amt: r2(nil.get(k)!.ngsup) })),
    };
  }
  put('cdnur', cdnur);

  // Table 12. A negative quantity (more returned than sold this month) makes the portal refuse the upload, so it stops at 0.
  const hsnRows = [...hsn.values()].filter((r) => r.taxable !== 0 || r.qty !== 0)
    .sort((a, b) => Number(b.registered) - Number(a.registered) || a.code.localeCompare(b.code) || a.rate - b.rate);
  const hsnEntry = (r: (typeof hsnRows)[number], num: number) => ({
    num, hsn_sc: r.code, desc: r.desc, uqc: r.uqc, qty: Math.max(0, Math.round(r.qty * 100) / 100), rt: r.rate,
    txval: r2(r.taxable), iamt: r2(r.igst), camt: r2(r.cgst), samt: r2(r.sgst), csamt: r2(r.cess),
  });
  if (hsnRows.length) {
    file.hsn = opts.month >= HSN_SPLIT_FROM
      ? {
          hsn_b2b: hsnRows.filter((r) => r.registered).map((r, i) => hsnEntry(r, i + 1)),
          hsn_b2c: hsnRows.filter((r) => !r.registered).map((r, i) => hsnEntry(r, i + 1)),
        }
      : { data: hsnRows.map((r, i) => hsnEntry(r, i + 1)) };
  }

  // Table 13: every number issued, the cancelled ones counted as such.
  const docDet = [
    { doc_num: 1, docs: seriesRanges(inMonth.filter((d) => d.kind === 'INV')) },
    { doc_num: 4, docs: seriesRanges(inMonth.filter((d) => d.kind === 'DBN')) },
    { doc_num: 5, docs: seriesRanges(inMonth.filter((d) => d.kind === 'CRN')) },
  ].filter((x) => x.docs.length);
  if (docDet.length) file.doc_issue = { doc_det: docDet };
  return file;
}

// ── E-invoice ────────────────────────────────────────────────────────────────

export interface Seller {
  gstin: string;
  legalName: string;
  address: string;
  city: string;
  pincode: string;
  stateCode: string;
  phone?: string | null;
  email?: string | null;
}

/** Only these are e-invoiced: a buyer with a GSTIN (B2B, SEZ, deemed export) or an export. */
export const isEinvoiceable = (d: ConvDoc) => !d.cancelled && (!!d.gstin || d.supply === 'export_with_tax' || d.supply === 'export_lut');

const IRP_SUPPLY: Record<CsvSupply, SupplyType> = {
  regular: 'intra', deemed_export: 'intra', export_with_tax: 'export_with_tax', export_lut: 'export_lut', sez_with_tax: 'sez', sez_without_tax: 'sez',
};

/** One INV-01 document, as the IRP's bulk upload takes it. */
export function toEinvoice(d: ConvDoc, seller: Seller): EinvoicePayload {
  const src: EinvoiceSource = {
    docType: d.kind,
    number: d.number,
    date: d.date,
    supplyType: d.supply === 'regular' || d.supply === 'deemed_export' ? (d.intra ? 'intra' : 'inter') : IRP_SUPPLY[d.supply],
    supplyKind: d.lines.every((l) => l.hsnSac.startsWith('99')) ? 'service' : d.lines.some((l) => l.hsnSac.startsWith('99')) ? 'both' : 'goods',
    placeOfSupply: d.pos,
    reverseCharge: d.reverseCharge,
    seller: { gstin: seller.gstin || null, legalName: seller.legalName, address1: seller.address, city: seller.city, pincode: seller.pincode, stateCode: seller.stateCode, phone: seller.phone, email: seller.email },
    buyer: { gstin: d.gstin, legalName: d.customer, address1: d.buyer.address, city: d.buyer.city, pincode: d.buyer.pincode, stateCode: d.buyer.stateCode },
    lines: d.lines.map((l, i) => {
      // Under reverse charge the invoice charges no GST: the IRP is told RegRev Y and the tax is the buyer's.
      const charged = !d.reverseCharge;
      return {
        lineNo: i + 1, description: l.description || l.item || 'Supply', hsnSac: l.hsnSac || null, qty: l.qty, uqc: l.uqc ?? 'NOS',
        ratePaise: l.ratePaise, discountPaise: l.discountPaise, taxablePaise: l.taxablePaise, gstRatePct: l.gstRatePct, cessRatePct: l.cessRatePct,
        cgstPaise: charged ? l.cgstPaise : 0, sgstPaise: charged ? l.sgstPaise : 0, igstPaise: charged ? l.igstPaise : 0, cessPaise: charged ? l.cessPaise : 0,
        lineTotalPaise: l.totalPaise,
      };
    }),
    docDiscountPaise: 0,
    shippingChargePaise: 0,
    adjustmentPaise: 0,
    roundOffPaise: d.roundOffPaise,
    totalPaise: d.totalPaise,
    export: d.export ? { ...d.export, claimRefund: d.supply === 'export_with_tax' } : null,
  };
  const payload = buildEinvoicePayload(src);
  // The books' builder treats every SEZ supply as without payment and has no
  // deemed export; a file names them, so the IRP is told what the file says.
  if (d.supply === 'sez_with_tax') payload.TranDtls.SupTyp = 'SEZWP';
  if (d.supply === 'deemed_export') payload.TranDtls.SupTyp = 'DEXP';
  return payload;
}

/** What the IRP will refuse in a document, said in words that can be acted on. */
export function einvoiceGaps(d: ConvDoc, seller: Seller): string[] {
  const gaps: string[] = [];
  if (!seller.gstin) gaps.push('your GSTIN');
  if (!seller.address || !seller.city || !/^\d{6}$/.test(seller.pincode)) gaps.push('your address, city and PIN code');
  // An overseas buyer still needs an address and a city; the PIN and state are the IRP's 999999 and 96.
  if (!d.buyer.address) gaps.push('the customer’s address');
  if (!d.buyer.city) gaps.push('the customer’s city');
  if (d.supply !== 'export_with_tax' && d.supply !== 'export_lut' && !/^\d{6}$/.test(d.buyer.pincode)) gaps.push('the customer’s 6-digit PIN code');
  if (d.lines.some((l) => !l.hsnSac)) gaps.push('an HSN/SAC on every line');
  return gaps;
}

// ── Plain JSON ───────────────────────────────────────────────────────────────

const rupees = (p: Paise) => Math.round(p) / 100;

/**
 * The documents as plain JSON, every amount in rupees. Invoices sit under
 * "invoices" and credit notes under "credit_notes", with their lines nested
 * and the keys of the import templates, so Settings → Import takes the file
 * straight back (lib/imports/json.ts flattens the lines). Debit notes have no
 * import of their own and are kept under "debit_notes".
 */
export function toPlainJson(docs: ConvDoc[], meta: { source: string; seller: Pick<Seller, 'gstin' | 'legalName'> }) {
  const line = (l: ConvLine) => {
    const gross = mulQty(l.ratePaise, l.qty);
    return {
    item: l.item, description: l.description, hsn_sac: l.hsnSac, unit: l.uqc ?? '', qty: l.qty, rate: rupees(l.ratePaise),
    // The import takes a discount as a percentage; four places bring back the same paise.
    discount_pct: gross > 0 && l.discountPaise > 0 ? Math.round((l.discountPaise * 100 / gross) * 10000) / 10000 : 0,
    discount_amount: rupees(l.discountPaise), gst_rate: l.gstRatePct, tax_preference: l.taxPref,
    taxable_value: rupees(l.taxablePaise), cgst: rupees(l.cgstPaise), sgst: rupees(l.sgstPaise), igst: rupees(l.igstPaise), cess: rupees(l.cessPaise),
    total: rupees(l.totalPaise),
    };
  };
  const doc = (d: ConvDoc) => ({
    ...(d.kind === 'CRN' ? { number: d.number } : { invoice_no: d.number }),
    date: d.date,
    ...(d.dueDate ? { due_date: d.dueDate } : {}),
    customer: d.customer,
    gstin: d.gstin ?? '',
    place_of_supply: d.pos,
    place_of_supply_name: d.pos === '96' ? 'Outside India' : d.pos === '97' ? 'Other Territory' : GST_STATES[d.pos] ?? '',
    supply_type: d.supply,
    ...(d.supply === 'export_with_tax' || d.supply === 'export_lut' ? { export_igst: d.supply === 'export_with_tax' ? 'paid' : 'nil' } : {}),
    reverse_charge: d.reverseCharge,
    status: d.cancelled ? 'cancelled' : 'issued',
    ...(d.againstInvoice ? { against_invoice: d.againstInvoice } : {}),
    // Flat, as the CSV had them, so the file reads back as rows (lib/imports/json.ts) without objects in its cells.
    customer_address: d.buyer.address, customer_city: d.buyer.city, customer_pincode: d.buyer.pincode, customer_state: d.buyer.stateCode,
    ...(d.export ? {
      shipping_bill_no: d.export.shippingBillNo ?? '', shipping_bill_date: d.export.shippingBillDate ?? '', port_code: d.export.portCode ?? '',
      currency: d.export.currency ?? '', country_code: d.export.countryCode ?? '',
    } : {}),
    taxable_value: rupees(d.taxablePaise), cgst: rupees(d.cgstPaise), sgst: rupees(d.sgstPaise), igst: rupees(d.igstPaise), cess: rupees(d.cessPaise),
    round_off: rupees(d.roundOffPaise),
    total: rupees(d.totalPaise),
    lines: d.lines.map(line),
  });
  const of = (k: DocKind) => docs.filter((d) => d.kind === k).map(doc);
  const out: Record<string, unknown> = {
    format: 'rekonza-invoices',
    version: 1,
    source: meta.source,
    seller: { gstin: meta.seller.gstin, name: meta.seller.legalName },
    invoices: of('INV'),
  };
  if (docs.some((d) => d.kind === 'CRN')) out.credit_notes = of('CRN');
  if (docs.some((d) => d.kind === 'DBN')) out.debit_notes = of('DBN');
  return out;
}

// ── The template ─────────────────────────────────────────────────────────────

/** A CSV to fill in: the headings, and five example lines (a two-line B2B invoice, a consumer sale, an export, a credit note). */
export function csvJsonTemplateRows(sellerState = '33'): string[][] {
  const other = sellerState === '29' ? '27' : '29';
  const head = ['Invoice number', 'Document type', 'Date', 'Customer', 'Customer GSTIN', 'Place of supply', 'Supply type', 'Reverse charge', 'Against invoice',
    'Customer address', 'Customer city', 'Customer PIN code', 'Item', 'HSN/SAC', 'Unit', 'Quantity', 'Rate', 'Discount %', 'GST rate', 'Invoice value',
    'Shipping bill number', 'Shipping bill date', 'Port code', 'Country code'];
  const rows = [
    ['INV/26-27/0001', 'Invoice', '2026-12-03', 'Sri Murugan Motors', '33AABCS1234F1ZY', sellerState, 'Regular', 'N', '', '12 Anna Salai', 'Chennai', '600002', 'Brake pad set', '87083000', 'SET', '4', '850', '', '18', '', '', '', '', ''],
    ['INV/26-27/0001', 'Invoice', '2026-12-03', 'Sri Murugan Motors', '33AABCS1234F1ZY', sellerState, 'Regular', 'N', '', '12 Anna Salai', 'Chennai', '600002', 'Fitting charges', '998714', '', '1', '500', '', '18', '', '', '', '', ''],
    ['INV/26-27/0002', 'Invoice', '2026-12-05', 'Walk-in customer', '', other, 'Regular', 'N', '', '', '', '', 'Engine oil 1L', '27101980', 'LTR', '6', '420', '5', '18', '', '', '', '', ''],
    ['INV/26-27/0003', 'Invoice', '2026-12-09', 'Gulf Auto Trading LLC', '', '96', 'Export under LUT', 'N', '', 'PO Box 1234', 'Dubai', '', 'Clutch plate', '87089300', 'PCS', '50', '1200', '', '18', '', 'SB1234567', '2026-12-10', 'INMAA1', 'AE'],
    ['CN/26-27/0001', 'Credit note', '2026-12-12', 'Sri Murugan Motors', '33AABCS1234F1ZY', sellerState, 'Regular', 'N', 'INV/26-27/0001', '12 Anna Salai', 'Chennai', '600002', 'Brake pad set', '87083000', 'SET', '1', '850', '', '18', '', '', '', '', ''],
  ];
  return [head, ...rows];
}

/** The template as CSV text. */
export function csvJsonTemplate(sellerState = '33'): string {
  const c = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return csvJsonTemplateRows(sellerState).map((r) => r.map(c).join(',')).join('\n') + '\n';
}
