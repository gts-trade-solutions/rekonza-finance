import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Importing masters and vouchers from a spreadsheet.
//
// Every row is checked and written inside one transaction, each row (or each
// document, for the kinds that group rows) behind its own savepoint, so a row
// that fails leaves nothing behind and the rows after it are checked as if it
// had never been there. Every failure is reported with its row number, the
// field and the reason ("Row 7, GSTIN: … fails the GSTIN check digit"), and a
// duplicate (of a record already in the books, or of an earlier row of the
// same file) is reported as one. The caller then keeps everything or nothing
// (mode 'all'), or keeps the rows that passed and skips the rest
// ('valid_only'). A check run does the same work and throws it away, which is
// the only way to be sure the real run will succeed: the rules a voucher has
// to pass are the posting rules, and a master's are the form's own
// (lib/validation/masters.ts).
//
// Rows use the column keys in lib/imports/templates.ts.
// ─────────────────────────────────────────────────────────────────────────────

import type { Trx } from '../db';
import type { Paise } from '../../types';
import { toSqlFromPaise } from '../money-sql';
import { postEntry, type DraftLine } from '../ledger/posting';
import { CODE } from '../ledger/chart-of-accounts';
import { GST_RATES, GST_STATES, stateFromAlpha } from '../../tax/gst';
import { TEMPLATES, type ImportKind } from '../../imports/templates';
import { createInvoice } from '../services/sales';
import { createBill, createExpense } from '../services/purchases';
import { createCreditNote, createEstimate, createSalesOrder } from '../services/sales-documents';
import { createPurchaseOrder } from '../services/purchase-documents';
import { applyPayment, makePayment, receivePayment, type PaymentMode } from '../services/payments';
import { toPaiseFromSql } from '../money-sql';
import { addOpeningDocument, setAccountOpenings } from '../services/opening-balances';
import { findBillDuplicates } from '../services/bill-duplicates';
import { sql } from 'kysely';
import { contactProblems, itemProblems, unitProblem, type FieldProblem } from '../../validation/masters';
import { checkHsnCode, type HsnDigits } from '../../tax/hsn';
import {
  findOrMakeExpenseAccount, findOrMakeItem, findOrMakeParty, findParty, loadMasterBook, MasterProblem, taxLedgerCode,
  type ItemFound, type MasterBook, type PartyFound,
} from './auto-masters';
import type { SupplierFigures } from '../services/purchases';
import { getPolicies } from '../services/org-settings';

export type Row = Record<string, unknown>;

/** One row's problem: its line in the file, the field and what was in it, and why. */
export interface ImportRowError {
  row: number;
  message: string;
  field?: string;
  value?: string;
  /** A duplicate of a record already in the books, or of an earlier row of this file. */
  duplicate?: boolean;
}

export interface ImportOutcome {
  kind: ImportKind;
  /** What the screen calls this part, when its kind alone would not tell it apart (bank accounts beside accounts). */
  label?: string;
  rows: number;
  created: number;
  skipped: number;
  errors: ImportRowError[];
  notes: string[];
  /** Rows (or documents) that passed every check. */
  valid?: number;
  /** Rows refused or skipped as duplicates. */
  duplicates?: number;
  /** Rows left out as already in the books ("Skip Duplicates"), with why. */
  skippedRows?: ImportRowError[];
  /** What the import made, by table: the masters an undo can take away again. */
  createdIds?: Record<string, number[]>;
}

export interface ImportContext {
  orgId: number;
  userId: number | null;
  branchId: number;
  /** A party, item or account already in the books: leave it, or count it as an error. */
  onDuplicate: 'skip' | 'error';
  /**
   * A file of opening balances a person uploads has to balance (or name
   * Opening Balance Adjustments). Tally's and QuickBooks' trial balances leave
   * the parties and banks to their own imports, so they are not held to it.
   */
  requireBalancedOpenings?: boolean;
}

/** A row's failure: the message, and, where known, the field and its value. */
class RowError extends Error {
  constructor(message: string, readonly field?: string, readonly value?: string, readonly duplicate = false, readonly more: FieldProblem[] = []) { super(message); }
  line?: number;
}
const fail = (m: string, field?: string, value?: unknown): never => {
  throw new RowError(m, field, value === undefined ? undefined : str(value));
};
/** The same record again: already in the books, or on an earlier row of the file. */
const duplicate = (m: string, field?: string, value?: unknown): never => {
  throw new RowError(m, field, value === undefined ? undefined : str(value), true);
};
/** All of a row's problems from the shared rules (lib/validation/masters.ts), first one as the message. */
const failAll = (problems: FieldProblem[]) => {
  if (!problems.length) return;
  const [first, ...rest] = problems;
  throw new RowError(first.message, first.field, first.value ?? undefined, false, rest);
};

// ── Reading cells ────────────────────────────────────────────────────────────

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());
const opt = (v: unknown) => str(v) || null;
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function num(v: unknown, label: string): number | null {
  // Zoho and Excel write ₹1,200.00, Rs. 1200, INR 1200 or 18%.
  const s = str(v).replace(/^(?:rs\.?|inr)\s*/i, '').replace(/[₹,\s%]/g, '').replace(/(?:cr|dr)\.?$/i, '');
  if (!s) return null;
  // (1,000) and 1000- are how some exports write a negative.
  const n = Number(s.replace(/^\((.*)\)$/, '-$1').replace(/^([\d.]+)-$/, '-$1'));
  if (!Number.isFinite(n)) fail(`"${str(v)}" is not a number.`, label, v);
  return n;
}
const paise = (v: unknown, label: string) => {
  const n = num(v, label);
  return n === null ? null : Math.round(n * 100);
};

const MONTH_NO: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** yyyy-mm-dd, yyyy/mm/dd, dd-mm-yyyy, dd/mm/yyyy, dd.mm.yyyy, and Zoho's "15 Nov 2026" or "Nov 15, 2026". */
function date(v: unknown, label: string): string {
  // A spreadsheet date read as a timestamp ("2026-11-15T00:00:00.000Z") is its day.
  const s = str(v).replace(/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?$/, '');
  if (!s) fail(`${label} is missing.`, label, '');
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  let y: number, mo: number, d: number;
  if (m) [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/.exec(s))) [d, mo, y] = [Number(m[1]), Number(m[2]), m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])];
  else if ((m = /^(\d{1,2})[\s\-/.]([A-Za-z]{3})[A-Za-z]*[\s\-/.,]+(\d{4}|\d{2})$/.exec(s)) && MONTH_NO[m[2].toLowerCase()]) [d, mo, y] = [Number(m[1]), MONTH_NO[m[2].toLowerCase()], m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])];
  else if ((m = /^([A-Za-z]{3})[A-Za-z]*\s+(\d{1,2}),?\s+(\d{4})$/.exec(s)) && MONTH_NO[m[1].toLowerCase()]) [d, mo, y] = [Number(m[2]), MONTH_NO[m[1].toLowerCase()], Number(m[3])];
  else return fail(`"${s}" is not a date. Use yyyy-mm-dd, dd-mm-yyyy or 15 Nov 2026.`, label, s);
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const back = new Date(`${iso}T00:00:00Z`);
  if (back.getUTCMonth() + 1 !== mo || back.getUTCDate() !== d) fail(`"${s}" is not a real date.`, label, s);
  return iso;
}

function yes(v: unknown): boolean | null {
  const s = str(v).toLowerCase();
  if (!s) return null;
  if (['yes', 'y', 'true', '1'].includes(s)) return true;
  if (['no', 'n', 'false', '0'].includes(s)) return false;
  return fail(`"${str(v)}" should be yes or no.`);
}

const STATE_BY_NAME = new Map(Object.entries(GST_STATES).map(([code, name]) => [name.toLowerCase().replace(/[^a-z]/g, ''), code]));
function state(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  if (/^\d{1,2}$/.test(s)) {
    const code = s.padStart(2, '0');
    if (!GST_STATES[code]) fail(`State code ${s} is not a GST state.`, 'State', s);
    return code;
  }
  // Zoho's place of supply: the state's two letters (TN), or "[TN] - Tamil Nadu".
  const bracket = /^\[?([A-Za-z]{2})\]?(\s*-\s*.*)?$/.exec(s);
  if (bracket) {
    const code = stateFromAlpha(bracket[1]);
    if (code) return code;
  }
  return STATE_BY_NAME.get(s.toLowerCase().replace(/[^a-z]/g, '').replace(/^the/, '')) ?? fail(`"${s}" is not a state name GST uses.`, 'State', s);
}

function gstRate(v: unknown): number | null {
  const n = num(v, 'GST rate');
  if (n === null) return null;
  if (!(GST_RATES as readonly number[]).includes(n)) fail(`${n}% is not a GST rate (${GST_RATES.join(', ')}).`, 'GST rate', v);
  return n;
}

// ── Lookups shared by the handlers ───────────────────────────────────────────

async function lookups(trx: Trx, orgId: number) {
  const [contacts, items, accounts, hsn, banks, home, policies] = await Promise.all([
    trx.selectFrom('contacts').select(['id', 'display_name', 'kind']).where('org_id', '=', orgId).execute(),
    trx.selectFrom('items').select(['id', 'name', 'sku']).where('org_id', '=', orgId).execute(),
    trx.selectFrom('accounts').select(['id', 'code', 'name']).where('org_id', '=', orgId).execute(),
    trx.selectFrom('hsn_codes').select(['code']).where('org_id', '=', orgId).execute(),
    trx.selectFrom('bank_accounts').select(['id', 'name', 'ledger_account_id']).where('org_id', '=', orgId).where('is_active', '=', 1).execute(),
    // The head office's state: where a party with no address on record is taken to be.
    trx.selectFrom('branches').select('state_code').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirst(),
    getPolicies(trx, orgId),
  ]);
  const key = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  return {
    contacts: new Map(contacts.map((c) => [key(c.display_name), c])),
    items: new Map(items.flatMap((i) => [[key(i.name), i] as const, ...(i.sku ? [[key(i.sku), i] as const] : [])])),
    accounts: new Map(accounts.map((a) => [a.code, a])),
    accountsByName: new Map(accounts.map((a) => [key(a.name), a])),
    banks: new Map(banks.map((b) => [key(b.name), b])),
    hsn: new Set(hsn.map((h) => h.code)),
    homeState: home?.state_code ?? null,
    key,
    /** The HSN digits the book prints (Settings → Items), as the item form checks them. */
    hsnDigits: policies.hsn.digits as HsnDigits,
    /** Units the book already uses: allowed, as the item form allows them. */
    units: new Set(items.length ? (await trx.selectFrom('items').select('uqc').distinct().where('org_id', '=', orgId).execute()).map((u) => String(u.uqc).toUpperCase()) : []),
    /** This file's own masters so far, for a name or code given twice: key → the row it was first on. */
    seen: new Map<string, number>(),
    /** The row being read, for the duplicate-in-file message. */
    row: 0,
    /** Why the row being read was left out as already in the books, for the preview. */
    skipReason: null as string | null,
    /** The field and value that matched the record already in the books, shown beside the reason. */
    skipField: null as string | null,
    skipValue: null as string | null,
    created: {} as Record<string, number[]>,
    /** The masters a document may make on the way (imports/auto-masters.ts), read on first use. */
    book: null as MasterBook | null,
    /** What documents that went in made or changed on the way, for the notes. */
    made: { vendors: [] as string[], items: [] as string[], accounts: [] as string[], widened: [] as string[], sameGstin: [] as string[] },
  };
}
type Lookups = Awaited<ReturnType<typeof lookups>>;

/** The finders' view of the book, sharing this import's HSN and unit sets. */
async function bookOf(trx: Trx, ctx: ImportContext, l: Lookups) {
  return l.book ??= await loadMasterBook(trx, ctx.orgId, { units: l.units, hsn: l.hsn, homeState: l.homeState, hsnDigits: l.hsnDigits });
}

/** A master made on the way that fails the form's rules fails its row, under the file's own column names. */
async function viaMasters<T>(fn: () => Promise<T>, fields: Record<string, string> = {}): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof MasterProblem) failAll(err.problems.map((p) => ({ ...p, field: fields[p.field] ?? p.field })));
    throw err;
  }
}

/** "A, B, C and 4 more", for a note. */
const listed = (names: string[], max = 8) => {
  const u = [...new Set(names)];
  return u.length <= max ? u.join(', ') : `${u.slice(0, max).join(', ')} and ${u.length - max} more`;
};
const rupees = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function party(l: Lookups, name: unknown, want: 'customer' | 'vendor', label: string) {
  const c = l.contacts.get(l.key(str(name)));
  if (!c) return fail(`"${str(name)}" is not one of your ${want}s. Add or import the ${want} first.`, label, name);
  if (c.kind !== want && c.kind !== 'both') fail(`"${c.display_name}" is set up as a ${c.kind}, not a ${want}.`, label, name);
  return c.id;
}

/** The same name or code on an earlier row of this file. */
function seenInFile(l: Lookups, what: string, key: string, field: string, value: string) {
  const first = l.seen.get(`${what}|${key}`);
  if (first !== undefined) duplicate(`"${value}" is already on row ${first} of this file.`, field, value);
  l.seen.set(`${what}|${key}`, l.row);
}
const track = (l: Lookups, table: string, id: number) => { (l.created[table] ??= []).push(id); };

/** An HSN or SAC code not yet on the approved list is added, so the line can use it. */
async function ensureHsn(trx: Trx, orgId: number, l: Lookups, code: string | null, rate: number | null, description: string, kind: 'goods' | 'service' | null = null) {
  if (!code) return;
  // As the item form checks it (lib/tax/hsn.ts): digits only, a length the
  // tariff uses, at least the digits the book prints, a SAC on a service.
  const check = checkHsnCode(code, { digits: l.hsnDigits, kind });
  if (!check.ok) fail(check.problem ?? `${code} is not an HSN or SAC code.`, 'HSN/SAC', code);
  if (l.hsn.has(code)) return;
  await trx.insertInto('hsn_codes').values({
    org_id: orgId, code, kind: code.startsWith('99') ? 'sac' : 'hsn',
    description: description.slice(0, 300) || code, gst_rate_pct: rate ?? 18, is_active: 1,
  }).execute();
  l.hsn.add(code);
}

// ── The handlers ─────────────────────────────────────────────────────────────

type Handler = (trx: Trx, ctx: ImportContext, l: Lookups, row: Row) => Promise<'created' | 'skipped'>;

const contacts: Handler = async (trx, ctx, l, r) => {
  const name = str(r.name) || fail('Name is missing.', 'Name', '');
  // Zoho writes Customer, Vendor; some lists say Supplier or Customer & Vendor.
  const raw = str(r.type).toLowerCase();
  const type = raw === 'supplier' ? 'vendor' : /customer.*(vendor|supplier)|both/.test(raw) ? 'both' : raw;
  if (!['customer', 'vendor', 'both'].includes(type)) fail(`"${str(r.type)}" should be customer, vendor or both.`, 'Type', r.type);
  seenInFile(l, 'contact', l.key(name), 'Name', name);
  if (l.contacts.has(l.key(name))) {
    l.skipReason = `"${name}" is already in your books: left as it is.`;
    l.skipField = 'Name'; l.skipValue = name;
    if (ctx.onDuplicate === 'skip') return 'skipped';
    duplicate(`"${name}" is already in your books.`, 'Name', name);
  }
  const gstin = opt(r.gstin)?.toUpperCase() ?? null;
  // No state and no GSTIN: an unregistered party with no address on record is in
  // the supplier's own state (IGST Act s.10(1)(d) and s.12(2)(b)), as Zoho assumes too.
  const st = state(r.state) ?? (gstin ? gstin.slice(0, 2) : null) ?? l.homeState ?? fail('Give the state, or a GSTIN.', 'State', '');
  const pan = opt(r.pan)?.toUpperCase() ?? (gstin && /^\d{2}[A-Z]{5}\d{4}[A-Z]/.test(gstin) ? gstin.slice(2, 12) : null);
  // Exactly the form's rules (app/api/contacts uses the same function): GSTIN
  // shape and check digit, its state against the state given, PAN, email,
  // phone and PIN code.
  failAll(contactProblems({
    gstin, pan, gstTreatment: gstin ? 'registered' : 'unregistered', stateCode: st, country: 'IN',
    email: opt(r.email), phone: opt(r.phone), pincode: opt(r.pincode),
  }));
  // The same GSTIN as a party already in the books is one party entered twice (the form refuses it too).
  if (gstin) {
    const twin = await trx.selectFrom('contacts').select('display_name').where('org_id', '=', ctx.orgId).where('gstin', '=', gstin).where('is_archived', '=', 0).executeTakeFirst();
    if (twin) duplicate(`${twin.display_name} already has GSTIN ${gstin}.`, 'GSTIN', gstin);
    seenInFile(l, 'gstin', gstin, 'GSTIN', gstin);
  }
  // Days, or Zoho's terms as written: "Net 30", "Due on Receipt".
  const terms = str(r.credit_days);
  const days = /due\s*on\s*receipt/i.test(terms) ? 0 : /net\s*(\d+)/i.test(terms) ? Number(/net\s*(\d+)/i.exec(terms)![1]) : num(r.credit_days, 'Credit days');
  const udyam = opt(r.msme_udyam_no)?.toUpperCase() ?? null;

  const id = Number((await trx.insertInto('contacts').values({
    org_id: ctx.orgId, kind: type as 'customer', display_name: name, legal_name: opt(r.legal_name),
    gstin, pan, state_code: st, gst_treatment: gstin ? 'registered' : 'unregistered',
    email: opt(r.email), phone: opt(r.phone), billing_address: opt(r.address), billing_city: opt(r.city),
    billing_pincode: opt(r.pincode), payment_terms: days === null ? null : days === 0 ? 'due_on_receipt' : `net_${days}`,
    is_msme: udyam ? 1 : 0, msme_udyam_no: udyam,
  }).executeTakeFirstOrThrow()).insertId);
  l.contacts.set(l.key(name), { id, display_name: name, kind: type as 'customer' });
  track(l, 'contacts', id);
  return 'created';
};

const items: Handler = async (trx, ctx, l, r) => {
  const name = str(r.name) || fail('Name is missing.', 'Name', '');
  seenInFile(l, 'item', l.key(name), 'Name', name);
  if (str(r.sku)) seenInFile(l, 'sku', l.key(str(r.sku)), 'SKU', str(r.sku));
  if (l.items.has(l.key(name))) {
    l.skipReason = `"${name}" is already in your items: left as it is.`;
    l.skipField = 'Name'; l.skipValue = name;
    if (ctx.onDuplicate === 'skip') return 'skipped';
    duplicate(`"${name}" is already in your items.`, 'Name', name);
  }
  if (str(r.sku) && l.items.has(l.key(str(r.sku)))) duplicate(`SKU ${str(r.sku)} is already on ${l.items.get(l.key(str(r.sku)))!.name}.`, 'SKU', r.sku);
  // Zoho's Product Type is goods or service; "services" and "Service" mean the same.
  const kind = (str(r.kind).toLowerCase().replace(/^services$/, 'service') || 'goods') as 'goods' | 'service';
  if (!['goods', 'service'].includes(kind)) fail(`"${str(r.kind)}" should be goods or service.`, 'Kind', r.kind);
  const rate = gstRate(r.gst_rate) ?? 18;
  const hsn = opt(r.hsn_sac);
  const purchase = paise(r.purchase_price, 'Purchase price') ?? 0;
  const sale = paise(r.sale_price, 'Sale price') ?? 0;
  const openingQty = num(r.opening_qty, 'Opening quantity');
  const openingRate = paise(r.opening_rate, 'Opening rate');
  // Exactly the item form's rules (lib/validation/masters.ts): the HSN as the
  // book's setting asks, a GST rate, a GST unit, no negative stock or price.
  failAll(itemProblems({ kind, hsnSac: hsn, unit: opt(r.unit), openingQty, salePricePaise: sale, purchasePricePaise: purchase },
    { hsnDigits: l.hsnDigits, knownUnits: l.units, gstRates: GST_RATES }));
  if (openingRate !== null && openingRate < 0) fail('An opening rate cannot be negative.', 'Opening rate', r.opening_rate);
  await ensureHsn(trx, ctx.orgId, l, hsn, rate, name, kind);
  const tracking = yes(r.track_stock) ?? kind === 'goods';
  if (openingQty && !tracking) fail('An item with opening stock has to track stock.', 'Track stock', r.track_stock);
  const unit = unitProblem(opt(r.unit), l.units).unit ?? (kind === 'service' ? 'OTH' : 'NOS');

  const sku = opt(r.sku);
  // Zoho's columns: the preferred vendor by name, the product codes, the purchase description.
  const vendor = str(r.preferred_vendor) ? party(l, r.preferred_vendor, 'vendor', 'Preferred vendor') : null;
  const codeOf = (v: unknown, max: number, label: string) => {
    const c = opt(v)?.toUpperCase() ?? null;
    if (c && c.length > max) fail(`${label} "${c}" is longer than ${max} characters.`);
    return c;
  };
  // The income and expense heads an item made by hand gets: Sales (Service
  // Income for a service) and Purchases.
  const head = (code: string) => l.accounts.get(code)?.id ?? null;
  const id = Number((await trx.insertInto('items').values({
    org_id: ctx.orgId, kind, name, sku, hsn_sac: hsn, uqc: unit,
    sale_price: toSqlFromPaise(sale), purchase_price: toSqlFromPaise(purchase),
    gst_rate_pct: rate, track_inventory: tracking ? 1 : 0,
    opening_stock_qty: openingQty ? String(openingQty) : null,
    opening_stock_rate: openingQty ? toSqlFromPaise(openingRate ?? purchase) : null,
    description: opt(r.description), purchase_description: opt(r.purchase_description),
    upc: codeOf(r.upc, 20, 'UPC'), ean: codeOf(r.ean, 20, 'EAN'), isbn: codeOf(r.isbn, 20, 'ISBN'), mpn: codeOf(r.mpn, 40, 'MPN'),
    preferred_vendor_id: vendor,
    sale_account_id: head(kind === 'service' ? CODE.SERVICE_INCOME : CODE.SALES), purchase_account_id: head(CODE.PURCHASES),
    created_source: 'import',
  }).executeTakeFirstOrThrow()).insertId);
  l.items.set(l.key(name), { id, name, sku });
  if (sku) l.items.set(l.key(sku), { id, name, sku });
  l.units.add(unit);
  track(l, 'items', id);
  return 'created';
};

const TYPES = ['asset', 'liability', 'equity', 'income', 'expense'] as const;
const accounts: Handler = async (trx, ctx, l, r) => {
  const code = str(r.code) || fail('Code is missing.', 'Code', '');
  if (!/^[0-9A-Za-z-]{1,20}$/.test(code)) fail(`"${code}" should be letters and digits only.`, 'Code', code);
  const name = str(r.name) || fail('Name is missing.', 'Name', '');
  seenInFile(l, 'account', code, 'Code', code);
  if (l.accounts.has(code)) {
    if (ctx.onDuplicate === 'skip') return 'skipped';
    duplicate(`Account ${code} already exists (${l.accounts.get(code)!.name}).`, 'Code', code);
  }
  if (l.accountsByName.has(l.key(name))) duplicate(`An account called "${name}" already exists (${l.accountsByName.get(l.key(name))!.code}).`, 'Name', name);
  const type = str(r.type).toLowerCase() as (typeof TYPES)[number];
  if (!TYPES.includes(type)) fail(`"${str(r.type)}" should be one of ${TYPES.join(', ')}.`, 'Type', r.type);
  const id = Number((await trx.insertInto('accounts').values({
    org_id: ctx.orgId, code, name, type, subtype: opt(r.subtype), description: opt(r.description),
  }).executeTakeFirstOrThrow()).insertId);
  l.accounts.set(code, { id, code, name });
  l.accountsByName.set(l.key(name), { id, code, name });
  track(l, 'accounts', id);
  return 'created';
};

const openingBills: Handler = async (trx, ctx, l, r) => {
  const type = str(r.type).toLowerCase();
  if (type !== 'receivable' && type !== 'payable') fail(`Type "${str(r.type)}" should be receivable or payable.`);
  const contactId = party(l, r.party, type === 'receivable' ? 'customer' : 'vendor', 'Party');
  const amount = paise(r.amount, 'Amount') ?? fail('Amount is missing.');
  const refNo = str(r.bill_no) || fail('Bill number is missing.');
  // A party's bill number is entered once (withdrawn ones included): the same
  // file brought in again, or a later Tally export, finds it already there.
  const there = await trx.selectFrom('opening_documents').select('status')
    .where('org_id', '=', ctx.orgId).where('contact_id', '=', contactId)
    .where('kind', '=', type as 'receivable').where('ref_no', '=', refNo.trim()).executeTakeFirst();
  if (there) {
    if (ctx.onDuplicate === 'skip') return 'skipped';
    fail(there.status === 'void'
      ? `${refNo} was entered for ${str(r.party)} before and withdrawn. Give it another bill number to enter it again.`
      : `${refNo} is already an opening bill for ${str(r.party)}.`);
  }
  await addOpeningDocument(trx, ctx.orgId, ctx.userId, {
    branchId: ctx.branchId, contactId, kind: type as 'receivable', refNo,
    docDate: date(r.bill_date, 'Bill date'), dueDate: date(r.due_date, 'Due date'), amountPaise: amount,
  });
  return 'created';
};

const bankOf = (l: Lookups, name: unknown, label: string) =>
  l.banks.get(l.key(str(name))) ?? fail(`"${str(name)}" is not one of your bank or cash accounts (Banking).`, label, name);

const expenses: Handler = async (trx, ctx, l, r) => {
  const ref = str(r.account_code);
  const acct = l.accounts.get(ref) ?? l.accountsByName.get(l.key(ref)) ?? fail(`Account ${ref} is not in your chart.`);
  const itc = (str(r.itc).toLowerCase() || 'eligible') as 'eligible' | 'ineligible' | 'capital_goods';
  if (!['eligible', 'ineligible', 'capital_goods'].includes(itc)) fail(`Input credit "${str(r.itc)}" should be eligible, ineligible or capital_goods.`);
  const customerId = str(r.customer) ? party(l, r.customer, 'customer', 'Billable to customer') : null;
  await createExpense(trx, ctx.orgId, ctx.userId, {
    branchId: ctx.branchId, date: date(r.date, 'Date'), accountId: acct.id, paidThroughBankAccountId: bankOf(l, r.paid_through, 'Paid through').id,
    amountPaise: paise(r.total, 'Amount paid') ?? fail('Amount paid is missing.'), gstRatePct: gstRate(r.gst_rate) ?? 0,
    vendorId: str(r.vendor) ? party(l, r.vendor, 'vendor', 'Vendor') : null, itcEligibility: itc,
    isBillable: !!customerId, billableCustomerId: customerId, reference: opt(r.reference), notes: opt(r.notes),
  });
  return 'created';
};

const MODES: PaymentMode[] = ['cash', 'cheque', 'neft', 'rtgs', 'imps', 'upi', 'card', 'netbanking', 'other'];
/** Zoho's and the banks' words for a mode: "Bank Transfer", "Net Banking", "Credit Card", "Check". */
const MODE_WORDS: Record<string, PaymentMode> = {
  banktransfer: 'neft', bank: 'neft', transfer: 'neft', netbanking: 'netbanking', internetbanking: 'netbanking', creditcard: 'card',
  debitcard: 'card', check: 'cheque', chq: 'cheque', dd: 'cheque', demanddraft: 'cheque', gpay: 'upi', phonepe: 'upi', paytm: 'upi', others: 'other',
};
const payment = (side: 'received' | 'made'): Handler => async (trx, ctx, l, r) => {
  const who = side === 'received' ? 'Customer' : 'Vendor';
  const contactId = party(l, side === 'received' ? r.customer : r.vendor, side === 'received' ? 'customer' : 'vendor', who);
  const word = str(r.mode).toLowerCase().replace(/[^a-z]/g, '');
  const mode = (word ? (MODES as string[]).includes(word) ? word : MODE_WORDS[word] : 'neft') as PaymentMode | undefined;
  if (!mode) fail(`"${str(r.mode)}" should be one of ${MODES.join(', ')}.`, 'Mode', r.mode);
  const amount = paise(r.amount, 'Amount') ?? fail('Amount is missing.', 'Amount', '');
  if (amount <= 0) fail('A payment is for more than zero.', 'Amount', r.amount);
  const tds = paise(r.tds, 'TDS') ?? 0;
  if (tds < 0) fail('TDS cannot be negative.', 'TDS', r.tds);
  const bank = bankOf(l, r.account, side === 'received' ? 'Deposited to' : 'Paid from');
  const day = date(r.date, 'Date');
  const ref = opt(r.reference);
  // The same payment already in the books (same party, day, amount and
  // reference): this file, or an earlier one, imported twice: left alone.
  const twin = await trx.selectFrom('payments').select(['id', 'number'])
    .where('org_id', '=', ctx.orgId).where('contact_id', '=', contactId).where('kind', '=', side)
    .where('payment_date', '=', day).where('amount', '=', toSqlFromPaise(amount as Paise))
    .$if(!!ref, (q) => q.where('reference', '=', ref!))
    .where('status', '!=', 'void')
    .executeTakeFirst();
  if (twin) {
    l.skipReason = `This ${side === 'received' ? 'receipt' : 'payment'} (${day}, ₹${(amount / 100).toLocaleString('en-IN')}${ref ? `, ${ref}` : ''}) is already in your books as ${twin.number}: left out, not entered twice.`;
    l.skipField = 'Reference'; l.skipValue = ref ?? '';
    if (ctx.onDuplicate === 'skip') return 'skipped';
    duplicate(`This ${side === 'received' ? 'receipt' : 'payment'} (${day}, ₹${(amount / 100).toLocaleString('en-IN')}${ref ? `, ${ref}` : ''}) is already in your books as ${twin.number}.`, 'Reference', ref ?? '');
  }
  // A bank reference (UTR, cheque number) is used once: the same one on
  // another payment of this party, or on an earlier row, is a duplicate.
  if (ref) {
    seenInFile(l, `payref-${side}`, `${contactId}|${ref.toUpperCase()}`, 'Reference', ref);
    const same = await trx.selectFrom('payments').select(['number', 'payment_date', 'amount'])
      .where('org_id', '=', ctx.orgId).where('contact_id', '=', contactId).where('kind', '=', side)
      .where('reference', '=', ref).where('status', '!=', 'void').executeTakeFirst();
    if (same) duplicate(`Reference ${ref} is already on ${same.number} of ${String(same.payment_date).slice(0, 10)} for ₹${(toPaiseFromSql(same.amount) / 100).toLocaleString('en-IN')}.`, 'Reference', ref);
  }
  // The invoices (or bills) it pays: one, or several separated by commas or
  // semicolons, settled in the order given. A bill is found by the supplier's
  // number or by ours.
  const allocations: { targetType: 'invoice' | 'bill'; targetId: number; amountPaise: number }[] = [];
  const docField = side === 'received' ? 'Invoice' : 'Bill';
  const docs = str(side === 'received' ? r.invoice : r.bill).split(/[;,]/).map((x) => x.trim()).filter(Boolean);
  let left = amount + tds;
  let owed = 0;
  for (const doc of docs) {
    const d = side === 'received'
      ? await trx.selectFrom('invoices').select(['id', 'number', 'total', 'amount_paid', 'status']).where('org_id', '=', ctx.orgId).where('customer_id', '=', contactId).where('number', '=', doc).executeTakeFirst()
      : await trx.selectFrom('bills').select(['id', 'internal_no as number', 'total', 'amount_paid', 'status']).where('org_id', '=', ctx.orgId).where('vendor_id', '=', contactId)
          .where((eb) => eb.or([eb('vendor_invoice_no', '=', doc), eb('internal_no', '=', doc)])).where('status', '!=', 'void').executeTakeFirst();
    if (!d) fail(`${docField} ${doc} is not one of ${str(side === 'received' ? r.customer : r.vendor)}'s.`, docField, doc);
    if (d!.status === 'void' || d!.status === 'draft') fail(`${docField} ${doc} is ${d!.status}: nothing can be paid on it.`, docField, doc);
    const open = toPaiseFromSql(d!.total) - toPaiseFromSql(d!.amount_paid);
    if (open <= 0) fail(`${docField} ${doc} is paid already.`, docField, doc);
    owed += open;
    const take = Math.min(open, left);
    if (take > 0) allocations.push({ targetType: side === 'received' ? 'invoice' : 'bill', targetId: d!.id, amountPaise: take });
    left -= take;
  }
  // More than the documents named still owe: refused, not quietly kept as an
  // advance, so the person sees the difference; leave the document blank for
  // money paid in advance.
  if (docs.length && left > 0) {
    fail(`₹${((amount + tds) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })} is more than the ₹${(owed / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })} still owed on ${docs.join(', ')}. ` +
      `Correct the amount, add the other ${side === 'received' ? 'invoices' : 'bills'}, or put the extra on its own row with no ${docField.toLowerCase()} (an advance).`, 'Amount', r.amount);
  }
  const input = {
    branchId: ctx.branchId, contactId, date: day, mode: mode!, amountPaise: amount,
    bankAccountId: bank.id, reference: ref,
    tdsPaise: tds, bankChargesPaise: paise(r.bank_charges, 'Bank charges') ?? 0, allocations, notes: opt(r.notes),
  };
  const made = await (side === 'received' ? receivePayment(trx, ctx.orgId, ctx.userId, input) : makePayment(trx, ctx.orgId, ctx.userId, input));
  track(l, 'payments', Number((made as { id: number }).id));
  return 'created';
};

/** A payment against a retainer invoice: received, posted, and applied to the retainer the row names. */
const retainerPayment: Handler = async (trx, ctx, l, r) => {
  const contactId = party(l, r.customer, 'customer', 'Customer');
  const number = str(r.retainer) || fail('Retainer invoice number is missing.');
  const ret = await trx.selectFrom('retainer_invoices').select(['id', 'status', 'amount', 'amount_paid'])
    .where('org_id', '=', ctx.orgId).where('customer_id', '=', contactId).where('number', '=', number).executeTakeFirst();
  if (!ret || ret.status === 'void') fail(`Retainer invoice ${number} is not one of theirs.`);
  const open = toPaiseFromSql(ret!.amount) - toPaiseFromSql(ret!.amount_paid);
  if (open <= 0) fail(`Retainer invoice ${number} is paid already.`);
  const amount = paise(r.amount, 'Amount') ?? fail('Amount is missing.');
  if (amount > open) fail(`Only ₹${(open / 100).toLocaleString('en-IN')} is still owed on ${number}.`);
  const word = str(r.mode).toLowerCase().replace(/[^a-z]/g, '');
  const mode = (word ? (MODES as string[]).includes(word) ? word : MODE_WORDS[word] : 'neft') as PaymentMode | undefined;
  if (!mode) fail(`Mode "${str(r.mode)}" should be one of ${MODES.join(', ')}.`);
  const day = date(r.date, 'Date');
  const ref = opt(r.reference);
  const twin = await trx.selectFrom('payment_allocations as a').innerJoin('payments as p', 'p.id', 'a.payment_id')
    .select('p.id').where('p.org_id', '=', ctx.orgId).where('a.target_type', '=', 'retainer').where('a.target_id', '=', ret!.id)
    .where('p.payment_date', '=', day).where('p.amount', '=', toSqlFromPaise(amount as Paise)).where('p.status', '!=', 'void').executeTakeFirst();
  if (twin) {
    if (ctx.onDuplicate === 'skip') return 'skipped';
    fail(`This payment on ${number} (${day}, ₹${(amount / 100).toLocaleString('en-IN')}) is already in your books.`);
  }
  await receivePayment(trx, ctx.orgId, ctx.userId, {
    branchId: ctx.branchId, contactId, date: day, mode: mode!, amountPaise: amount, bankAccountId: bankOf(l, r.account, 'Deposited to').id,
    reference: ref, allocations: [{ targetType: 'retainer', targetId: ret!.id, amountPaise: amount }], notes: opt(r.notes),
  });
  return 'created';
};

/** Money already received and left unused, set against an invoice: nothing new is posted for the money itself. */
const appliedExcess: Handler = async (trx, ctx, l, r) => {
  const contactId = party(l, r.customer, 'customer', 'Customer');
  const payNo = str(r.payment) || fail('Payment number is missing.');
  const invNo = str(r.invoice) || fail('Invoice number is missing.');
  const pay = await trx.selectFrom('payments').select(['id', 'status', 'unapplied_amount'])
    .where('org_id', '=', ctx.orgId).where('kind', '=', 'received').where('contact_id', '=', contactId).where('number', '=', payNo).executeTakeFirst();
  if (!pay || pay.status === 'void') fail(`Payment ${payNo} is not one of theirs.`);
  const inv = await trx.selectFrom('invoices').select(['id', 'status', 'total', 'amount_paid'])
    .where('org_id', '=', ctx.orgId).where('customer_id', '=', contactId).where('number', '=', invNo).executeTakeFirst();
  if (!inv || inv.status === 'void' || inv.status === 'draft') fail(`Invoice ${invNo} is not an open one of theirs.`);
  const amount = paise(r.amount, 'Amount applied') ?? fail('Amount applied is missing.');
  const unused = toPaiseFromSql(pay!.unapplied_amount);
  if (unused <= 0) {
    if (ctx.onDuplicate === 'skip') return 'skipped';
    fail(`Nothing of ${payNo} is left unused.`);
  }
  if (amount > unused) fail(`Only ₹${(unused / 100).toLocaleString('en-IN')} of ${payNo} is unused.`);
  const owing = toPaiseFromSql(inv!.total) - toPaiseFromSql(inv!.amount_paid);
  if (amount > owing) fail(`Only ₹${(owing / 100).toLocaleString('en-IN')} is still owed on ${invNo}.`);
  await applyPayment(trx, ctx.orgId, ctx.userId, pay!.id, { date: date(r.date, 'Date applied'), allocations: [{ targetType: 'invoice', targetId: inv!.id, amountPaise: amount }] });
  return 'created';
};

const HANDLERS: Partial<Record<ImportKind, Handler>> = {
  contacts, items, accounts, 'opening-bills': openingBills, expenses, 'payments-received': payment('received'), 'payments-made': payment('made'),
  'retainer-payments': retainerPayment, 'applied-excess-payments': appliedExcess,
};

// ── Grouped kinds: one document from several rows ────────────────────────────

type GroupHandler = (trx: Trx, ctx: ImportContext, l: Lookups, rows: Row[]) => Promise<void | 'skipped'>;

const journals: GroupHandler = async (trx, ctx, l, rows) => {
  const when = date(rows[0].date, 'Date');
  if (rows.some((r) => str(r.date) && date(r.date, 'Date') !== when)) fail('Every line of a voucher needs the same date.');
  const control = new Set([CODE.AR, CODE.AP] as string[]);
  const lines: DraftLine[] = rows.map((r) => {
    const code = str(r.account_code) || fail('Account code is missing.');
    // A code, or the account's name as Zoho's exports give it.
    const acct = l.accounts.get(code) ?? l.accountsByName.get(l.key(code)) ?? fail(`Account ${code} is not in your chart.`);
    const dr = paise(r.debit, 'Debit') ?? 0;
    const cr = paise(r.credit, 'Credit') ?? 0;
    if ((dr > 0) === (cr > 0)) fail(`Account ${code}: give a debit or a credit, not both or neither.`);
    let contactId: number | null = null;
    if (str(r.party)) {
      const c = l.contacts.get(l.key(str(r.party))) ?? fail(`Party "${str(r.party)}" is not in your books.`);
      contactId = c.id;
    } else if (control.has(code)) {
      fail(`Account ${code} is a receivable or payable: name the party on the line.`);
    }
    return { accountId: acct.id, debit: dr, credit: cr, contactId, description: opt(r.narration) };
  });
  await postEntry(trx, {
    orgId: ctx.orgId, branchId: ctx.branchId, date: when,
    memo: str(rows[0].narration) || `Imported voucher ${str(rows[0].voucher_no)}`,
    sourceType: 'manual', userId: ctx.userId, module: 'accountant', lines,
  });
};

const lineOf = async (trx: Trx, ctx: ImportContext, l: Lookups, r: Row, found?: { id: number; name: string } | null) => {
  try {
    const item = found ?? (str(r.item) ? (l.items.get(l.key(str(r.item))) ?? fail(`"${str(r.item)}" is not in your items. Add or import the item first.`, 'Item', r.item)) : null);
    const description = opt(r.description);
    if (!item && !description) fail('Give an item or a description.', 'Item', '');
    const rate = gstRate(r.gst_rate);
    const hsn = opt(r.hsn_sac);
    await ensureHsn(trx, ctx.orgId, l, hsn, rate, description ?? item?.name ?? '');
    const qty = num(r.qty, 'Quantity') ?? fail('Quantity is missing.', 'Quantity', '');
    if (qty <= 0) fail(`${qty} is not a quantity: it has to be more than zero (a return goes on a credit note).`, 'Quantity', r.qty);
    const ratePaise = paise(r.rate, 'Rate') ?? fail('Rate is missing.', 'Rate', '');
    if (ratePaise < 0) fail('A rate cannot be negative.', 'Rate', r.rate);
    const discountPct = num(r.discount_pct, 'Discount %') ?? undefined;
    if (discountPct !== undefined && (discountPct < 0 || discountPct > 100)) fail(`${discountPct}% is not a discount: give 0 to 100.`, 'Discount %', r.discount_pct);
    return { itemId: item?.id ?? null, description, hsnSac: hsn, qty, ratePaise, discountPct, gstRatePct: rate ?? undefined };
  } catch (err) {
    // A document's line names its own row, not the document's first one.
    if (err instanceof RowError && err.line === undefined) err.line = Number(r.__line) || undefined;
    throw err;
  }
};

const invoices: GroupHandler = async (trx, ctx, l, rows) => {
  const when = date(rows[0].date, 'Date');
  const lines = [];
  for (const r of rows) lines.push(await lineOf(trx, ctx, l, r));
  await createInvoice(trx, ctx.orgId, ctx.userId, {
    branchId: ctx.branchId, customerId: party(l, rows[0].customer, 'customer', 'Customer'),
    number: str(rows[0].invoice_no), date: when, dueDate: str(rows[0].due_date) ? date(rows[0].due_date, 'Due date') : when,
    status: 'approved', lines,
    // An export comes in as it was billed: IGST paid when the sheet says so, nil otherwise.
    exportAsBilled: /^(paid|igst|with)/i.test(str(rows[0].export_igst)),
  });
};

// ── Purchase bills, in one file with their new vendors and items ────────────
//
// The client's purchase entry is one upload (client list 2026-12-21, item 5):
// a register of bills, from Excel or another program, whose suppliers and
// items need not be in the books yet. A vendor is found by its GSTIN first
// (the same registration under a slightly different name is the same
// supplier), then by name, and made from the name and GSTIN otherwise; an
// item likewise by name or SKU (imports/auto-masters.ts). Masters made for a
// bill that then fails go with its savepoint, so a check run, or a bill
// refused, leaves no vendor behind.
//
// The supplier's own tax amounts are not typed into the bill: the tax is the
// rate on the taxable value (CGST Act s.15) and createBill works it out, as
// every other bill in the book. The file's IGST, CGST, SGST and cess are
// checked against it instead (createBill's supplierFigures), and a bill that
// differs by more than ₹1 is refused with what differs, because the credit
// claimed has to be the tax the supplier charged (s.16(2)(c)) and GSTR-2B
// shows it. Paise between the supplier's invoice value and ours become the
// bill's round-off, so the payable is what the supplier asks for.

const VENDOR_FIELDS: Record<string, string> = { GSTIN: 'Vendor GSTIN', Name: 'Vendor', State: 'Vendor state', 'PIN code': 'Vendor PIN code', PAN: 'Vendor GSTIN' };
const TAX_HEADS = [['igst', 'IGST amount'], ['cgst', 'CGST amount'], ['sgst', 'SGST amount'], ['cess', 'Cess amount']] as const;

/** One line of a bill: quantity × rate, or a register's taxable value; its item found or made. */
async function billLineOf(trx: Trx, ctx: ImportContext, l: Lookups, book: MasterBook, r: Row) {
  try {
    let row: Row = r;
    const taxable = paise(r.taxable_value, 'Taxable value');
    const qtyBlank = !str(r.qty), rateBlank = !str(r.rate);
    if (taxable !== null && taxable < 0) fail('A taxable value cannot be negative (a return goes on a vendor credit).', 'Taxable value', r.taxable_value);
    if (qtyBlank && rateBlank) {
      // A purchase register has one value per line and no quantity: one of it at that value.
      if (taxable === null) fail('Give the quantity and the rate, or the taxable value.', 'Quantity', '');
      row = { ...row, qty: '1', rate: (taxable! / 100).toFixed(2) };
    } else if (qtyBlank) fail('Quantity is missing: give it with the rate, or leave both blank and give the taxable value.', 'Quantity', '');
    else if (rateBlank) fail('Rate is missing: give it with the quantity, or leave both blank and give the taxable value.', 'Rate', '');

    // No GST rate: the one the line's own tax amounts show, when they show one
    // of the GST rates to within ₹1 (a register often gives amounts, not rates).
    if (!str(r.gst_rate)) {
      const amounts = TAX_HEADS.slice(0, 3).map(([k, label]) => paise(r[k], label));
      if (amounts.some((a) => a !== null)) {
        const tax = amounts.reduce<number>((t, a) => t + (a ?? 0), 0);
        const q = num(row.qty, 'Quantity') ?? 0;
        const base = taxable ?? Math.round(q * (paise(row.rate, 'Rate') ?? 0) * (1 - (num(r.discount_pct, 'Discount %') ?? 0) / 100));
        if (base > 0) {
          const near = [...GST_RATES].sort((a, b) => Math.abs(base * a / 100 - tax) - Math.abs(base * b / 100 - tax))[0];
          if (Math.abs(base * near / 100 - tax) <= 100) row = { ...row, gst_rate: String(near) };
        }
      }
    }

    let found: ItemFound | null = null;
    if (str(r.item)) {
      found = await viaMasters(() => findOrMakeItem(trx, book, {
        name: str(r.item), hsnSac: opt(r.hsn_sac), unit: opt(r.unit), gstRatePct: gstRate(row.gst_rate),
        purchasePricePaise: paise(row.rate, 'Rate'), description: opt(r.description),
      }), { Item: 'Item' });
    }
    const line = await lineOf(trx, ctx, l, row, found);
    if (taxable !== null && !(qtyBlank && rateBlank)) {
      const calc = Math.round(line.qty * line.ratePaise * (1 - (line.discountPct ?? 0) / 100));
      if (Math.abs(calc - taxable) > 100) fail(`The taxable value ${rupees(taxable)} does not agree with quantity × rate less discount, ${rupees(calc)}.`, 'Taxable value', r.taxable_value);
    }
    // The supplier's unit for the line, as its bill gives it.
    const u = unitProblem(opt(r.unit), l.units);
    if (u.problem) failAll([u.problem]);
    return { line: { ...line, ...(u.unit ? { uqc: u.unit } : {}) }, item: found };
  } catch (err) {
    if (err instanceof RowError && err.line === undefined) err.line = Number(r.__line) || undefined;
    throw err;
  }
}

/**
 * The supplier's figures for a bill, read three ways: each line's own amounts
 * (summed; a bill-level figure on its first line alone reads the same); when
 * every row repeats the same amounts, the bill's figures written on each of
 * its lines (as many exports do), taken once; and, as GSTR-2B and most
 * purchase registers lay a bill on two GST rates out, each line's tax with the
 * bill's invoice value repeated on every row, that value taken once.
 */
function supplierFiguresOf(rows: Row[]): { perLine: SupplierFigures | null; repeated: SupplierFigures | null; valueOnce: SupplierFigures | null } {
  const cols = [...TAX_HEADS, ['invoice_value', 'Invoice value'] as const];
  const cells = cols.map(([k, label]) => rows.map((r) => paise(r[k], label)));
  if (cells.every((c) => c.every((v) => v === null))) return { perLine: null, repeated: null, valueOnce: null };
  const sum = (c: (number | null)[]) => (c.every((v) => v === null) ? null : c.reduce<number>((t, v) => t + (v ?? 0), 0));
  const fig = (pick: (c: (number | null)[], i: number) => number | null): SupplierFigures => ({
    igstPaise: pick(cells[0], 0), cgstPaise: pick(cells[1], 1), sgstPaise: pick(cells[2], 2), cessPaise: pick(cells[3], 3), invoiceValuePaise: pick(cells[4], 4),
  });
  const repeats = (c: (number | null)[]) => rows.length > 1 && c.every((v) => v === c[0]);
  const same = cells.every(repeats);
  const value = cells[4];
  const valueOnce = rows.length > 1 && value[0] !== null && repeats(value) ? fig((c, i) => (i === 4 ? c[0] : sum(c))) : null;
  return { perLine: fig(sum), repeated: same ? fig((c) => c[0]) : null, valueOnce };
}

const bills: GroupHandler = async (trx, ctx, l, rows) => {
  const when = date(rows[0].date, 'Date');
  const billNo = str(rows[0].bill_no);
  const book = await bookOf(trx, ctx, l);
  // One bill has one supplier: the GSTIN on any of its rows, the same on all.
  const gstins = [...new Set(rows.map((r) => opt(r.vendor_gstin)?.toUpperCase().replace(/\s/g, '')).filter((g): g is string => !!g))];
  if (gstins.length > 1) fail(`The rows of bill ${billNo} give different GSTINs (${gstins.join(', ')}): one bill has one supplier.`, 'Vendor GSTIN', gstins[1]);
  const vendor: PartyFound = await viaMasters(() => findOrMakeParty(trx, book, 'vendor', {
    name: str(rows[0].vendor), gstin: gstins[0] ?? null, stateCode: state(rows[0].vendor_state),
    address: opt(rows[0].vendor_address), city: opt(rows[0].vendor_city), pincode: opt(rows[0].vendor_pincode),
  }), VENDOR_FIELDS);
  const vendorId = vendor.id;
  // The supplier's bill already in the books: left alone ("Skip Duplicates"), or named.
  const twin = (await findBillDuplicates(trx, ctx.orgId, { vendorId, vendorInvoiceNo: billNo })).exact;
  if (twin) {
    l.skipReason = `${billNo} from ${str(rows[0].vendor)} is already in your books as ${twin.internalNo}, dated ${twin.date} (${twin.why}): left out, not entered twice.`;
    l.skipField = "Supplier's bill number"; l.skipValue = billNo;
    if (ctx.onDuplicate === 'skip') return 'skipped';
    duplicate(`already in your books as ${twin.internalNo}, dated ${twin.date} (${twin.why}).`, "Supplier's bill number", rows[0].bill_no);
  }
  const lines = [];
  const itemsMade: ItemFound[] = [];
  for (const r of rows) {
    const { line, item } = await billLineOf(trx, ctx, l, book, r);
    lines.push(line);
    if (item?.made) itemsMade.push(item);
  }
  const input = {
    branchId: ctx.branchId, vendorId,
    vendorInvoiceNo: billNo, date: when,
    dueDate: str(rows[0].due_date) ? date(rows[0].due_date, 'Due date') : when, status: 'open' as const, lines,
    // A look-alike of another bill is imported only with the file's reason (services/bill-duplicates.ts).
    duplicateReason: opt(rows[0].duplicate_reason),
  };
  const { perLine, repeated, valueOnce } = supplierFiguresOf(rows);
  // Figures repeated on every row are most likely the bill's own, written on
  // each line: tried first; then each line's tax with the invoice value once;
  // then everything as each line's. The supplier-figures check runs before
  // createBill writes anything, so a reading it refuses leaves nothing to undo.
  const readings = [repeated, valueOnce, perLine].filter((f): f is SupplierFigures => !!f);
  let done: Awaited<ReturnType<typeof createBill>> | null = null;
  let firstErr: unknown = null;
  for (const supplierFigures of readings.length ? readings : [null]) {
    try {
      done = await createBill(trx, ctx.orgId, ctx.userId, { ...input, supplierFigures });
      break;
    } catch (err) {
      if ((err as { code?: string })?.code !== 'supplier_figures') throw err;
      firstErr ??= err;
    }
  }
  if (!done) fail((firstErr as Error).message, (firstErr as Error).message.startsWith("The supplier's invoice value") ? 'Invoice value' : 'IGST / CGST / SGST');
  track(l, 'bills', done!.id);
  if (vendor.made) { track(l, 'contacts', vendorId); l.made.vendors.push(vendor.gstin ? `${vendor.name} (${vendor.gstin})` : vendor.name); }
  if (vendor.widened) l.made.widened.push(vendor.name);
  if (!vendor.made && l.key(vendor.name) !== l.key(str(rows[0].vendor))) l.made.sameGstin.push(`${str(rows[0].vendor)} → ${vendor.name}`);
  for (const it of itemsMade) { track(l, 'items', it.id); l.made.items.push(it.name); }
};

// ── Expense vouchers, posted as journals ─────────────────────────────────────
//
// An expense voucher as Tally and most accountants keep it (client list
// 2026-12-21, item 6): several lines, debiting the expense heads and any
// input GST, crediting the bank or cash it was paid from, the supplier it is
// owed to, and the TDS withheld. Each is posted as one journal entry. Its
// accounts are found as a person reading a Tally voucher would find them: by
// code or name, a bank by its name, Tally's tax ledgers by what their names
// say, and a party's own name as what is owed to (or by) them. An expense
// head debited that the chart lacks is made, since that is what such a line
// can only be; a credit to an unknown name is refused, since it could be a
// bank, a loan or a supplier and a wrong guess would misstate a balance.
//
// Input GST a journal posts is not claimed by GSTR-3B: table 4(A) is built
// from bills, expenses and bills of entry (gst/gstr3b-form.ts), and the
// GSTR-3B check lists such journal postings as a difference to explain. The
// template says so; a supplier's tax invoice belongs in Bills.

const AP_WORDS = /^(sundry\s+creditors?|creditors?|trade\s+payables?|accounts?\s+payables?)$/i;
const AR_WORDS = /^(sundry\s+debtors?|debtors?|trade\s+receivables?|accounts?\s+receivables?)$/i;
const CASH_WORDS = /^(cash|cash\s*-?\s*in\s*-?\s*hand|petty\s+cash|cash\s+account)$/i;
/** Tally's voucher types that are not expenses: brought in by their own imports instead. */
const NOT_EXPENSE_VOUCHER = /\b(sales?|purchases?|receipts?|credit\s+notes?|debit\s+notes?|stock|delivery|receipt\s+note|orders?|physical|memorandum|reversing)\b/i;

/** A voucher's lines by day, when each day's lines are a voucher that balances on its own; else all of them, as one. */
function byDay(rows: Row[]): Row[][] {
  const days = new Map<string, Row[]>();
  for (const r of rows) days.set(dayOf(r.date), [...(days.get(dayOf(r.date)) ?? []), r]);
  if (days.size < 2 || days.has('')) return [rows];
  try {
    const balanced = [...days.values()].every((part) => part.length >= 2 &&
      part.reduce((t, r) => t + (paise(r.debit, 'Debit') ?? 0) - (paise(r.credit, 'Credit') ?? 0), 0) === 0);
    return balanced ? [...days.values()] : [rows];
  } catch {
    return [rows];
  }
}

/** A Contra moves money between bank and cash accounts, and nothing else. */
const CONTRA = /\bcontra\b/i;
/** A row's date as the import reads it, for telling vouchers apart; as written when it does not read (the voucher then names the problem). */
const dayOf = (v: unknown) => { try { return str(v) ? date(v, 'Date') : ''; } catch { return str(v); } };

const expenseVouchers: GroupHandler = async (trx, ctx, l, rows) => {
  const vno = str(rows[0].voucher_no);
  const when = date(rows[0].date, 'Date');
  const other = rows.find((r) => str(r.date) && date(r.date, 'Date') !== when);
  if (other) fail(`Every line of a voucher has one date: this one has ${when} and ${date(other.date, 'Date')}.`, 'Date', other.date);
  const vtype = rows.map((r) => str(r.voucher_type)).find(Boolean) ?? '';
  if (vtype && NOT_EXPENSE_VOUCHER.test(vtype)) {
    fail(`A ${vtype} voucher is not an expense voucher: import sales as invoices, purchases as bills and receipts as payments received (or bring them from Tally's vouchers).`, 'Voucher type', vtype);
  }
  if (rows.length < 2) fail('A voucher needs at least two lines: what was spent, and where the money came from or who is owed it.', 'Account', rows[0].account);
  // A Payment 1 and a Journal 1 of one day are two vouchers: the type is in the memo, but for a journal, what an expense voucher is.
  const memoBase = `Expense voucher ${vtype && !/^journal$/i.test(vtype) ? `${vtype} ` : ''}${vno}`.slice(0, 120);
  // The same voucher already posted (this file, or an earlier one, imported
  // twice): found by its number and date, unless it was reversed since.
  const twin = await sql<{ entry_no: number }>`
    SELECT e.entry_no FROM journal_entries e
     WHERE e.org_id = ${ctx.orgId} AND e.source_type = 'manual' AND e.entry_date = ${when}
       AND (e.memo = ${memoBase} OR e.memo LIKE ${`${memoBase.replace(/[\\%_]/g, (c) => `\\${c}`)} — %`})
       AND e.reversal_of_entry_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.org_id = e.org_id AND r.reversal_of_entry_id = e.id)
     LIMIT 1`.execute(trx);
  if (twin.rows[0]) {
    l.skipReason = `Voucher ${vno} of ${when} is already in your books as journal ${twin.rows[0].entry_no}: left out, not posted twice.`;
    l.skipField = 'Voucher number'; l.skipValue = vno;
    if (ctx.onDuplicate === 'skip') return 'skipped';
    duplicate(`Voucher ${vno} of ${when} is already in your books as journal ${twin.rows[0].entry_no}.`, 'Voucher number', vno);
  }

  const book = await bookOf(trx, ctx, l);
  const made = { vendors: [] as PartyFound[], accounts: [] as { id: number; name: string }[] };
  const acctOf = (code: string) => l.accounts.get(code) ?? fail(`Account ${code} is missing from your chart.`);
  // A party on a line: found, or made as a vendor (a customer is never guessed).
  const partyFor = async (name: string, want: 'vendor' | 'customer' | null) => {
    if (want === 'customer') {
      const c = await findParty(trx, book, name);
      if (!c) fail(`"${name}" is not one of your customers. Add the customer first: only a supplier is made from a voucher.`, 'Party', name);
      return c!;
    }
    const existing = want === null ? await findParty(trx, book, name) : null;
    if (existing) return existing;
    const p = await viaMasters(() => findOrMakeParty(trx, book, 'vendor', { name }), { Name: 'Party', State: 'Party' });
    if (p.made) made.vendors.push(p);
    if (p.widened) l.made.widened.push(p.name);
    return p;
  };

  const lines: DraftLine[] = [];
  let dr = 0, cr = 0;
  for (const r of rows) {
    try {
      const d = paise(r.debit, 'Debit') ?? 0;
      const c = paise(r.credit, 'Credit') ?? 0;
      if (d < 0 || c < 0) fail('Give a debit or a credit, not a negative amount.', d < 0 ? 'Debit' : 'Credit', d < 0 ? r.debit : r.credit);
      if ((d > 0) === (c > 0)) fail('Give each line a debit or a credit, not both or neither.', 'Debit', r.debit);
      const side = d > 0 ? 'debit' : 'credit';
      const name = str(r.account);
      const partyName = str(r.party);
      let accountId: number;
      let contactId: number | null = null;
      // What is owed to (or by) a party: a blank account with a party, the
      // payables or receivables by any of their names, or the party's own
      // name as Tally's party ledger.
      const owed = async (who: string, want: 'vendor' | 'customer' | null) => {
        const p = await partyFor(who, want);
        // A customer alone is what they owe us; anyone we buy from, what we owe them.
        const toAr = want === 'customer' || (want === null && p.kind === 'customer');
        accountId = acctOf(toAr ? CODE.AR : CODE.AP).id;
        contactId = p.id;
      };
      const byCode = l.accounts.get(name) ?? l.accountsByName.get(l.key(name));
      const bank = l.banks.get(l.key(name));
      const tax = name ? taxLedgerCode(name, side) : null;
      if (!name) {
        if (!partyName) fail('Give the account, or the party for what is owed to them.', 'Account', '');
        await owed(partyName, null);
      } else if (byCode?.code === CODE.AP || AP_WORDS.test(name)) {
        if (!partyName) fail(`${name} is what you owe suppliers: name the party on the line.`, 'Party', '');
        await owed(partyName, 'vendor');
      } else if (byCode?.code === CODE.AR || AR_WORDS.test(name)) {
        if (!partyName) fail(`${name} is what customers owe you: name the party on the line.`, 'Party', '');
        await owed(partyName, 'customer');
      } else if (byCode) {
        accountId = byCode.id;
      } else if (bank) {
        accountId = bank.ledger_account_id;
      } else if (tax) {
        accountId = acctOf(tax).id;
      } else if (CASH_WORDS.test(name)) {
        accountId = acctOf(CODE.CASH).id;
      } else if (await findParty(trx, book, name)) {
        await owed(name, null);
      } else if (CONTRA.test(vtype)) {
        fail(`"${name}" is not one of your bank or cash accounts. A Contra voucher only moves money between them, so nothing is made from it: add the bank account first (Banking), with this name.`, 'Account', name);
      } else if (side === 'debit') {
        const a = await viaMasters(() => findOrMakeExpenseAccount(trx, book, name, `Made by the expense vouchers import (voucher ${vno})`), { Account: 'Account' });
        if (a.made) made.accounts.push(a);
        accountId = a.id;
      } else {
        fail(`"${name}" is not in your chart of accounts, nor a bank or cash account. A credit has to name where the money came from or who is owed it, which cannot be guessed: add the account first (Chart of Accounts), or give the party.`, 'Account', name);
      }
      // A party named beside an expense or tax line is kept on it, as the journals import keeps it.
      if (contactId === null && partyName) contactId = (await partyFor(partyName, null)).id;
      lines.push({ accountId: accountId!, debit: d, credit: c, contactId, description: opt(r.narration) });
      dr += d; cr += c;
    } catch (err) {
      if (err instanceof RowError && err.line === undefined) err.line = Number(r.__line) || undefined;
      throw err;
    }
  }
  if (dr !== cr) {
    fail(`Voucher ${vno} does not balance: debits ${rupees(dr)}, credits ${rupees(cr)}, a difference of ${rupees(Math.abs(dr - cr))}. Every voucher's debits and credits have to agree.`, 'Debit / Credit');
  }
  const narration = rows.map((r) => str(r.narration)).find(Boolean);
  const entry = await postEntry(trx, {
    orgId: ctx.orgId, branchId: ctx.branchId, date: when,
    memo: (narration ? `${memoBase} — ${narration}` : memoBase).slice(0, 500),
    sourceType: 'manual', userId: ctx.userId, module: 'accountant', lines,
  });
  track(l, 'journal_entries', entry.id);
  for (const v of made.vendors) { track(l, 'contacts', v.id); l.made.vendors.push(v.name); }
  for (const a of made.accounts) { track(l, 'accounts', a.id); l.made.accounts.push(a.name); }
};

const linesOf = async (trx: Trx, ctx: ImportContext, l: Lookups, rows: Row[]) => {
  const lines = [];
  for (const r of rows) lines.push(await lineOf(trx, ctx, l, r));
  return lines;
};

const estimates: GroupHandler = async (trx, ctx, l, rows) => {
  const when = date(rows[0].date, 'Date');
  const until = str(rows[0].expiry_date) ? date(rows[0].expiry_date, 'Valid until') : addDays(when, 30);
  if (until < when) fail('A quote is valid until a date after its own.');
  await createEstimate(trx, ctx.orgId, ctx.userId, {
    branchId: ctx.branchId, customerId: party(l, rows[0].customer, 'customer', 'Customer'),
    number: str(rows[0].number), date: when, expiryDate: until, status: 'sent', lines: await linesOf(trx, ctx, l, rows),
  });
};

const salesOrders: GroupHandler = async (trx, ctx, l, rows) => {
  await createSalesOrder(trx, ctx.orgId, ctx.userId, {
    branchId: ctx.branchId, customerId: party(l, rows[0].customer, 'customer', 'Customer'), number: str(rows[0].number),
    date: date(rows[0].date, 'Date'), expectedShipDate: str(rows[0].expected_ship_date) ? date(rows[0].expected_ship_date, 'Expected shipment') : null,
    lines: await linesOf(trx, ctx, l, rows),
  });
};

const creditNotes: GroupHandler = async (trx, ctx, l, rows) => {
  const customerId = party(l, rows[0].customer, 'customer', 'Customer');
  let againstInvoiceId: number | null = null;
  if (str(rows[0].against_invoice)) {
    const inv = await trx.selectFrom('invoices').select(['id', 'customer_id']).where('org_id', '=', ctx.orgId).where('number', '=', str(rows[0].against_invoice)).executeTakeFirst();
    if (!inv) fail(`Invoice ${str(rows[0].against_invoice)} is not in your books.`);
    if (inv!.customer_id !== customerId) fail(`Invoice ${str(rows[0].against_invoice)} is another customer's.`);
    againstInvoiceId = inv!.id;
  }
  await createCreditNote(trx, ctx.orgId, ctx.userId, {
    branchId: ctx.branchId, customerId, number: str(rows[0].number), date: date(rows[0].date, 'Date'),
    reason: str(rows[0].reason) || fail('Reason is missing.'), againstInvoiceId, lines: await linesOf(trx, ctx, l, rows),
  });
};

const purchaseOrders: GroupHandler = async (trx, ctx, l, rows) => {
  await createPurchaseOrder(trx, ctx.orgId, ctx.userId, {
    branchId: ctx.branchId, vendorId: party(l, rows[0].vendor, 'vendor', 'Vendor'), number: str(rows[0].number),
    date: date(rows[0].date, 'Date'), expectedDate: str(rows[0].expected_date) ? date(rows[0].expected_date, 'Expected') : null,
    status: 'open', lines: await linesOf(trx, ctx, l, rows),
  });
};

const GROUPED: Partial<Record<ImportKind, GroupHandler>> = {
  journals, invoices, bills, estimates, 'sales-orders': salesOrders, 'credit-notes': creditNotes, 'purchase-orders': purchaseOrders,
  'expense-vouchers': expenseVouchers,
};

/** A failure as the rows the screen lists: the row's own problem, and any more the shared rules found. */
function errorsOf(err: unknown, row: number): ImportRowError[] {
  if (err instanceof RowError) {
    const at = err.line ?? row;
    return [
      { row: at, message: err.message, ...(err.field ? { field: err.field } : {}), ...(err.value !== undefined ? { value: err.value } : {}), ...(err.duplicate ? { duplicate: true } : {}) },
      ...err.more.map((p) => ({ row: at, message: p.message, field: p.field, ...(p.value ? { value: p.value } : {}) })),
    ];
  }
  const code = (err as { code?: string })?.code;
  if (code === 'duplicate_bill' || code === 'possible_duplicate') {
    return [{ row, message: messageOf(err), field: "Supplier's bill number", duplicate: true }];
  }
  return [{ row, message: messageOf(err) }];
}

function messageOf(err: unknown): string {
  if (err instanceof RowError) return err.message;
  const e = err as { message?: string; code?: string; issues?: { message: string }[] };
  if (e?.code === 'ER_DUP_ENTRY') return 'That number is already used.';
  if (e?.issues?.length) return e.issues.map((i) => i.message).join(' ');
  return e?.message ?? String(err);
}

/**
 * Import `rows` of one kind. Writes as it goes; the caller decides, from the
 * errors and whether this was a check, to keep the transaction or drop it.
 */
export async function runImport(trx: Trx, ctx: ImportContext, kind: ImportKind, rows: Row[]): Promise<ImportOutcome> {
  const out: ImportOutcome = { kind, rows: rows.length, created: 0, skipped: 0, errors: [], notes: [], valid: 0, duplicates: 0, skippedRows: [], createdIds: {} };
  const t = TEMPLATES[kind];
  // The file's own line number, as the import screen sends it (it skips blank
  // lines and any title rows above the headings); else the heading is row 1.
  const rowNo = (i: number) => {
    const line = Number(rows[i]?.__line);
    return Number.isInteger(line) && line > 0 ? line : i + 2;
  };

  // Tally's Day Book writes a voucher's number and date on its first line only:
  // a line with neither carries on the voucher above it. Its closing Total
  // line is a sum, not a voucher line.
  // A line that repeats the voucher's number but leaves its type or date blank
  // is the same voucher too.
  if (kind === 'expense-vouchers') {
    let last: Row | null = null;
    rows = rows.filter((r) => str(r.voucher_no) || !/^(grand\s+)?totals?$/i.test(str(r.account))).map((r) => {
      let row = r;
      if (!str(r.voucher_no) && !str(r.date) && last) row = { ...r, voucher_no: last.voucher_no, date: last.date, voucher_type: str(r.voucher_type) || last.voucher_type };
      else if (last && str(r.voucher_no) === str(last.voucher_no)) {
        row = { ...r, date: str(r.date) || last.date, voucher_type: str(r.voucher_type) || last.voucher_type };
      }
      last = row;
      return row;
    });
  }

  // A mandatory field left empty fails its row (and the document it is part of).
  const blank = new Set<number>();
  rows.forEach((r, i) => {
    for (const c of t.columns) {
      if (c.required && !str(r[c.key])) { out.errors.push({ row: rowNo(i), field: c.label, value: '', message: `${c.label} is missing: it is a mandatory field.` }); blank.add(i); }
    }
  });

  const l = await lookups(trx, ctx.orgId);
  // Each row (or document) behind its own savepoint: one that fails leaves
  // nothing, so the rows after it are checked against the books as they are.
  let n = 0;
  const attempt = async (row: number, fn: () => Promise<'created' | 'skipped' | void>, label?: string) => {
    const sp = sql.raw(`imp_${++n}`);
    await sql`SAVEPOINT ${sp}`.execute(trx);
    l.row = row;
    l.skipReason = null; l.skipField = null; l.skipValue = null;
    try {
      const r = await fn();
      await sql`RELEASE SAVEPOINT ${sp}`.execute(trx);
      if (r === 'skipped') {
        out.skipped++;
        out.duplicates!++;
        out.skippedRows!.push({ row, ...(l.skipField ? { field: l.skipField, value: l.skipValue ?? '' } : {}), message: l.skipReason ?? 'Already in your books: left out, not entered twice.', duplicate: true });
      } else { out.created++; out.valid!++; }
    } catch (err) {
      await sql`ROLLBACK TO SAVEPOINT ${sp}`.execute(trx);
      const errs = errorsOf(err, row).map((e) => (label ? { ...e, message: `${label}: ${e.message}` } : e));
      if (errs.some((e) => e.duplicate)) out.duplicates!++;
      out.errors.push(...errs);
    }
  };

  if (kind === 'opening-ledger') {
    const lines: { accountId: number; netPaise: Paise }[] = [];
    let dr = 0, cr = 0;
    let equityRow = false;
    rows.forEach((r, i) => {
      if (blank.has(i)) return;
      try {
        const code = str(r.account_code);
        // A code, or the account's name as Zoho's exports give it.
        const acct = l.accounts.get(code) ?? l.accountsByName.get(l.key(code)) ?? fail(`Account ${code} is not in your chart.`, 'Account code', code);
        const d = paise(r.debit, 'Debit') ?? 0;
        const c = paise(r.credit, 'Credit') ?? 0;
        if (d < 0 || c < 0) fail('Give a debit or a credit, not a negative.', d < 0 ? 'Debit' : 'Credit', d < 0 ? r.debit : r.credit);
        if (d && c) fail('Give a debit or a credit on a line, not both.', 'Debit', r.debit);
        seenInFile(l, 'opening', String(acct.id), 'Account code', code);
        dr += d; cr += c;
        // Opening Balance Adjustments takes whatever difference is left: named in
        // the file it says the difference is meant, and is not set directly.
        if (acct.code === CODE.OPENING_BALANCE_EQUITY) equityRow = true;
        else lines.push({ accountId: acct.id, netPaise: d - c });
        out.valid!++;
      } catch (err) {
        out.errors.push(...errorsOf(err, rowNo(i)));
      }
    });
    // Opening balances are a trial balance: its debits and credits agree. A
    // difference would be posted to Opening Balance Adjustments without anyone
    // deciding it should, so it is refused unless the file names that account.
    if (ctx.requireBalancedOpenings && !out.errors.length && dr !== cr && !equityRow) {
      const fmt = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
      out.errors.push({ row: rowNo(rows.length - 1), field: 'Debit / Credit', message:
        `The opening balances do not balance: debits ${fmt(dr)}, credits ${fmt(cr)}, a difference of ${fmt(Math.abs(dr - cr))}. ` +
        `Add the missing balance, or a row for account ${CODE.OPENING_BALANCE_EQUITY} (Opening Balance Adjustments) to take the difference.` });
    }
    // All or nothing: a part of a trial balance is not one.
    if (out.errors.length) { out.valid = 0; return out; }
    try {
      const res = await setAccountOpenings(trx, ctx.orgId, ctx.userId, { branchId: ctx.branchId, lines });
      out.created = res.changed;
      out.skipped = rows.length - res.changed;
    } catch (err) {
      out.errors.push(...errorsOf(err, 2));
      out.valid = 0;
    }
    return out;
  }

  const grouped = GROUPED[kind];
  if (grouped) {
    const by = t.groupBy!;
    const groups = new Map<string, { first: number; rows: Row[]; blank: boolean }>();
    rows.forEach((r, i) => {
      // A bill number is the supplier's, so two suppliers may share one. Tally
      // numbers each voucher type from 1: a Payment 1 and a Journal 1 are two vouchers.
      const key = kind === 'bills' ? `${str(r.vendor).toLowerCase()}|${str(r[by])}`
        : kind === 'expense-vouchers' ? `${str(r.voucher_type).toLowerCase()}|${str(r[by])}`
          : str(r[by]);
      const g = groups.get(key) ?? { first: i, rows: [], blank: false };
      g.rows.push(r);
      if (blank.has(i)) g.blank = true;
      groups.set(key, g);
    });
    for (const g of groups.values()) {
      if (g.blank) continue;
      // Tally numbers each year from 1 again: a Journal 1 of each year, each
      // balancing on its own day, is two vouchers. One whose lines balance only
      // together is one voucher with a date mistyped, and is named so.
      const parts = kind === 'expense-vouchers' ? byDay(g.rows) : [g.rows];
      for (const part of parts) {
        await attempt(rowNo(part === g.rows ? g.first : rows.indexOf(part[0])), () => grouped(trx, ctx, l, part), str(part[0][by]) || undefined);
      }
    }
    // What the documents made on the way, so the check shows it before anything is kept.
    if (l.made.vendors.length) out.notes.push(`Vendors not in your books, made from the file: ${listed(l.made.vendors)}.`);
    if (l.made.items.length) out.notes.push(`Items not in your books, made from the file: ${listed(l.made.items)}.`);
    if (l.made.accounts.length) out.notes.push(`Expense accounts not in your chart, made from the file: ${listed(l.made.accounts)}.`);
    if (l.made.widened.length) out.notes.push(`Now both a customer and a supplier: ${listed(l.made.widened)}.`);
    if (l.made.sameGstin.length) out.notes.push(`Found by GSTIN under the name in your books: ${listed(l.made.sameGstin)}.`);
    out.createdIds = l.created;
    return out;
  }

  const handler = HANDLERS[kind]!;
  for (let i = 0; i < rows.length; i++) {
    if (blank.has(i)) continue;
    await attempt(rowNo(i), () => handler(trx, ctx, l, rows[i]));
  }
  out.createdIds = l.created;
  return out;
}

/** Thrown to drop the transaction after a check run, or a run with errors. */
export class DiscardImport extends Error {
  constructor(readonly outcome: ImportOutcome | ImportOutcome[]) {
    super('import discarded');
  }
}

/** Run inside a transaction of the caller's; true when nothing failed. */
export const clean = (o: ImportOutcome | ImportOutcome[]) => (Array.isArray(o) ? o : [o]).every((x) => x.errors.length === 0);

/** Whether a run kept anything worth keeping: in 'valid_only', the rows that passed. */
export const keptAny = (o: ImportOutcome | ImportOutcome[]) => (Array.isArray(o) ? o : [o]).some((x) => x.created > 0 || x.skipped > 0);

