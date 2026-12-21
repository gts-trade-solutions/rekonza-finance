import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Tally vouchers as the documents they are (client list 2026-12-21, item 4).
//
// A Sales voucher comes in as a sales invoice, a Purchase as a bill, a Credit
// Note as a credit note, a Debit Note as a vendor credit (or, to a customer,
// as a debit note), a Receipt from a customer as a payment received and a
// Payment to a vendor as a payment made, set against the bills Tally named.
// So the invoice and bill lists, the party pages, stock and GSTR-1 / GSTR-3B
// carry them, as if they had been raised here. A cash sale (the party is the
// Cash or a bank ledger) is an invoice to "Cash Sales" paid in full there and
// then, as Zoho records one.
//
// Every document is checked against Tally's own figures before it is kept:
// what the party owes, and each tax head. A voucher that cannot be raised as
// a document, or whose document would not come to Tally's figures, is taken
// back (its savepoint) and posted as a journal entry instead, as before, with
// the reason in the outcome. Nothing is guessed at; nothing is left out.
//
// An invoice brought in this way is never sent to the IRP: Tally's IRN is
// kept when the file carries one, and otherwise the invoice is marked as not
// needing one here, since it was issued (and registered, if it had to be) in
// Tally.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Trx } from '../db';
import type { Paise, SupplyType } from '../../types';
import { CODE } from '../ledger/chart-of-accounts';
import { ApiError } from '../http';
import { toPaiseFromSql } from '../money-sql';
import { computeLineTax } from '../../tax/gst';
import { toUqc } from '../../tax/uqc';
import { checkHsnCode } from '../../tax/hsn';
import { PORTAL_GST_RATES, readStateCode } from '../../imports/invoice-csv-json';
import {
  chainSays, gstOnChain, ledgerGstChain, type TallyBillRef, type TallyGstDetail, type TallyLedgerTax, type TallyMasters, type TallyStockItem, type TallyStockLine,
} from '../../tally/xml';
import { createInvoice, type InvoiceLineInput } from '../services/sales';
import { createBill, type BillLineInput } from '../services/purchases';
import { createCreditNote } from '../services/sales-documents';
import { createVendorCredit, type VendorCreditLineInput } from '../services/purchase-documents';
import { makePayment, receivePayment, type AllocationInput } from '../services/payments';
import { ensureHsnCode, findOrMakeItem, findOrMakeParty, loadMasterBook, makeExpenseAccount, MasterProblem, type MasterBook } from './auto-masters';
import type { ImportContext, ImportOutcome } from './run';

/** One voucher, in the shape both sources give: lines debit-positive, in paise. */
export interface DocVoucher {
  guid: string; voucherType: string; baseType: string; number: string | null; date: string; narration: string | null;
  party?: string | null;
  reference?: string | null;
  partyGstin?: string | null;
  placeOfSupply?: string | null;
  stock?: TallyStockLine[];
  /** Ledger entries that name their own HSN/SAC or rate (an accounting invoice's lines, in TallyPrime). */
  ledgerTax?: TallyLedgerTax[];
  billRefs?: TallyBillRef[];
  irn?: { irn: string; ackNo: string | null; ackDate: string | null } | null;
  lines: { ledger: string; debitPaise: number; creditPaise: number }[];
}

/** Where a ledger's lines go here: an account, and the customer or vendor for a party. */
export type Resolved = { accountId: number; contactId: number | null };
export type Resolver = (ledger: string, v: DocVoucher, line: DocVoucher['lines'][number]) => Resolved | null;

/** The document kinds a voucher can become, each counted under its own heading. */
export type DocPart = 'invoices' | 'bills' | 'credit-notes' | 'vendor-credits' | 'debit-notes' | 'receipts' | 'payments';
const PART: Record<DocPart, { kind: ImportOutcome['kind']; label: string }> = {
  invoices: { kind: 'invoices', label: 'Sales invoices' },
  'debit-notes': { kind: 'invoices', label: 'Debit notes to customers' },
  bills: { kind: 'bills', label: 'Purchase bills' },
  'credit-notes': { kind: 'credit-notes', label: 'Credit notes' },
  'vendor-credits': { kind: 'bills', label: 'Vendor credits (debit notes)' },
  receipts: { kind: 'payments-received', label: 'Payments received' },
  payments: { kind: 'payments-made', label: 'Payments made' },
};

/** What becomes of one voucher. */
export type DocResult =
  | { made: DocPart; journalEntryId: number; number: string; note?: string }
  | { already: string }
  /** Quiet: a journal entry is what it is anyway (money moved with no party, as for rent paid), so not listed as a miss. */
  | { journal: string; quiet?: boolean };

/** Base types a document is tried for; everything else is a journal entry, as before. */
export const DOCUMENT_TYPES = new Set(['Sales', 'Purchase', 'Credit Note', 'Debit Note', 'Receipt', 'Payment']);

/** A voucher that turned out not to fit a document: posted as a journal entry instead, for this reason. */
class NotADocument extends Error {}
const notDoc = (why: string): never => { throw new NotADocument(why); };

const rupees = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const GST_NUMBER = /^[A-Za-z0-9/-]{1,16}$/;
/** A rate on the GST schedule within a hundredth of a percent, or null. */
const snapRate = (pct: number) => PORTAL_GST_RATES.find((r) => Math.abs(r - pct) < 0.06) ?? null;
/** "Sales @ 18%", "GST Purchase 12%" → the rate the ledger is named for. */
const rateInName = (name: string | null | undefined) => {
  const m = /(\d{1,2}(?:\.\d{1,2})?)\s*%/.exec(name ?? '');
  return m ? snapRate(Number(m[1])) : null;
};
/** "TDS on Contracts 194C" → 194C. */
const sectionInName = (name: string) => /\b(19\d[A-Z]{0,2}(?:\([a-z0-9]+\))?)\b/i.exec(name)?.[1]?.toUpperCase() ?? null;

type Role = 'party' | 'bank' | 'cgst' | 'sgst' | 'igst' | 'cess' | 'tds' | 'tcs' | 'round' | 'income' | 'expense' | 'asset' | 'liability' | 'equity' | 'unresolved';
interface Placed { ledger: string; net: number; role: Role; accountId: number | null; contactId: number | null; code: string | null }

const ROUND = /\bround(ed|ing)?[\s-]*(off|of)\b|\brounding\b/i;
const TAX_LIKE = /\b(c|s|ut|i)gst\b|\bcess\b|\btds\b|\btcs\b|integrated tax|central tax|state tax/i;

const TAX_ROLE: Record<string, Role> = {
  [CODE.GST_CGST]: 'cgst', [CODE.ITC_CGST]: 'cgst', [CODE.GST_SGST]: 'sgst', [CODE.ITC_SGST]: 'sgst',
  [CODE.GST_IGST]: 'igst', [CODE.ITC_IGST]: 'igst', [CODE.GST_CESS]: 'cess', [CODE.ITC_CESS]: 'cess',
  [CODE.TDS_PAYABLE]: 'tds', [CODE.TDS_RECEIVABLE]: 'tds', [CODE.TCS_PAYABLE]: 'tcs', [CODE.TCS_RECEIVABLE]: 'tcs',
};

/** What the converter needs to know about the book, read once per import. */
export interface DocEnv {
  ctx: ImportContext;
  book: MasterBook;
  branchState: string;
  accounts: Map<number, { code: string; type: string; name: string }>;
  accountByCode: Map<string, number>;
  /** Bank and cash accounts by their ledger account. */
  banks: Map<number, { id: number; kind: string; name: string }>;
  /** Stock items in the same upload, for their HSN code and rate. */
  fileItems: Map<string, TallyStockItem>;
  /**
   * The HSN/SAC and rate Tally gives a ledger on a date: its own, else its
   * group's, up the groups; from the upload's masters, else from those an
   * earlier masters file brought (tally_ledger_gst).
   */
  ledgerGst: (ledger: string, date: string) => { hsn: string | null; gstRatePct: number | null; rateInherited: boolean };
  /** The vouchers come from a Tally file, not the connector. */
  fromFile: boolean;
  /** What the voucher being raised had left off (a code this book cannot take), for its outcome. */
  lineNotes: string[];
  /** A party made on the way: the resolver learns it, so a journal entry finds it too. */
  learnParty: (ledger: string, contactId: number, receivable: boolean) => void;
  /** An account made on the way, likewise. */
  learnAccount: (ledger: string, accountId: number) => void;
  /** Invoices whose IRN Tally's file did not carry, though e-invoicing applied. */
  noIrn: string[];
  /** Masters made from the vouchers because the book had none of that name: listed, so they can be checked. */
  made: { customers: string[]; vendors: string[]; expense: string[]; income: string[] };
  /**
   * The bill-wise names this run's sales and purchases opened (Tally's New Ref,
   * and the voucher number), by party: a receipt or payment later in the same
   * file settles the document they became, even one given another number here.
   */
  refs: Map<string, { type: 'invoice' | 'bill'; id: number }>;
}

/** What a ledger's group in Tally's masters makes it, or null when no master in the upload names it. */
export type LedgerGroup = 'debtor' | 'creditor' | 'bank' | 'income' | 'expense' | 'other' | null;
/**
 * How Tally's cash and bank ledgers are named. With no master to say what a
 * ledger is, one named so is never taken for a customer or supplier, nor made
 * into an expense or income head: a cash sale on such a ledger would otherwise
 * be an unpaid invoice to a customer called "Cash".
 */
const MONEY_NAME = /\b(cash|bank|petty)\b/i;
const refKey = (contactId: number, name: string) => `${contactId}|${name.trim().toLowerCase()}`;

/** What Tally gives a ledger for GST: the upload's masters first, else what an earlier masters file left in tally_ledger_gst. */
function ledgerGstFrom(masters: Pick<TallyMasters, 'ledgers' | 'groups' | 'groupGst'> | undefined, kept: Map<string, TallyGstDetail[][]>): DocEnv['ledgerGst'] {
  const chains = new Map<string, TallyGstDetail[][]>();
  for (const l of masters?.ledgers ?? []) chains.set(l.name.toLowerCase(), ledgerGstChain(masters!, l));
  return (ledger, date) => {
    const key = ledger.toLowerCase();
    const chain = chains.get(key);
    return gstOnChain(chainSays(chain) ? chain! : kept.get(key) ?? [], date);
  };
}

/** A table a database not yet migrated lacks (MySQL 1146): the import goes on without what it holds. */
const noTable = (err: unknown) => (err as { errno?: number } | null)?.errno === 1146;

/** The GST details earlier Tally masters files gave each ledger, by name in lower case (as they are kept). */
export async function keptLedgerGst(trx: Trx, orgId: number): Promise<Map<string, TallyGstDetail[][]>> {
  try {
    const rows = await trx.selectFrom('tally_ledger_gst').select(['ledger_name', 'details']).where('org_id', '=', orgId).execute();
    return new Map(rows.map((r) => [r.ledger_name.toLowerCase(), (typeof r.details === 'string' ? JSON.parse(r.details) : r.details) as unknown as TallyGstDetail[][]]));
  } catch (err) {
    if (noTable(err)) return new Map();
    throw err;
  }
}

export async function docEnv(
  trx: Trx, ctx: ImportContext, fileItems: TallyStockItem[],
  learnParty: DocEnv['learnParty'], learnAccount: DocEnv['learnAccount'],
  /** A file's masters, when the upload has them; fromFile also reads what earlier masters files left (never for the connector, whose company may be another). */
  opts: { masters?: Pick<TallyMasters, 'ledgers' | 'groups' | 'groupGst'>; fromFile?: boolean } = {},
): Promise<DocEnv> {
  const [branch, accounts, banks, kept] = await Promise.all([
    trx.selectFrom('branches').select('state_code').where('id', '=', ctx.branchId).where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow(),
    trx.selectFrom('accounts').select(['id', 'code', 'type', 'name']).where('org_id', '=', ctx.orgId).execute(),
    trx.selectFrom('bank_accounts').select(['id', 'kind', 'name', 'ledger_account_id']).where('org_id', '=', ctx.orgId).execute(),
    opts.fromFile ? keptLedgerGst(trx, ctx.orgId) : Promise.resolve(new Map<string, TallyGstDetail[][]>()),
  ]);
  return {
    ctx,
    book: await loadMasterBook(trx, ctx.orgId),
    branchState: branch.state_code,
    accounts: new Map(accounts.map((a) => [a.id, { code: a.code, type: a.type, name: a.name }])),
    accountByCode: new Map(accounts.map((a) => [a.code, a.id])),
    banks: new Map(banks.map((b) => [b.ledger_account_id, { id: b.id, kind: b.kind, name: b.name }])),
    fileItems: new Map(fileItems.map((s) => [s.name.toLowerCase(), s])),
    ledgerGst: ledgerGstFrom(opts.masters, kept),
    fromFile: !!opts.fromFile,
    lineNotes: [],
    learnParty, learnAccount,
    noIrn: [],
    made: { customers: [], vendors: [], expense: [], income: [] },
    refs: new Map(),
  };
}

/** Each line of a voucher, with what it is here. */
function place(env: DocEnv, v: DocVoucher, resolve: Resolver): Placed[] {
  return v.lines.map((l) => {
    const r = resolve(l.ledger, v, l);
    const net = l.debitPaise - l.creditPaise;
    if (!r) return { ledger: l.ledger, net, role: (ROUND.test(l.ledger) ? 'round' : 'unresolved') as Role, accountId: null, contactId: null, code: null };
    const a = env.accounts.get(r.accountId);
    const code = a?.code ?? null;
    let role: Role;
    if (r.contactId) role = 'party';
    else if (env.banks.has(r.accountId)) role = 'bank';
    else if (code && TAX_ROLE[code]) role = TAX_ROLE[code];
    else if (code === CODE.ROUNDING || ROUND.test(l.ledger)) role = 'round';
    else role = (a?.type ?? 'unresolved') as Role;
    return { ledger: l.ledger, net, role, accountId: r.accountId, contactId: r.contactId, code };
  });
}

/**
 * Before the document is tried: the party a sale or purchase names, made when
 * the book does not have it yet, and an expense head a purchase debits that the
 * chart lacks. Outside the document's savepoint, so a voucher that falls back
 * to a journal entry still finds them.
 */
export async function prepareMasters(trx: Trx, env: DocEnv, v: DocVoucher, resolve: Resolver, partyGroup: (ledger: string) => LedgerGroup) {
  const trade = v.baseType === 'Sales' || v.baseType === 'Purchase' || v.baseType === 'Credit Note' || v.baseType === 'Debit Note';
  if (!trade) return;
  const party = v.party?.trim();
  if (party) {
    const line = v.lines.find((l) => l.ledger.toLowerCase() === party.toLowerCase());
    const group = partyGroup(party);
    // A ledger the masters place elsewhere (Cash, a bank, an expense) is not a
    // party; nor, when no master says, is one named like a cash or bank ledger.
    const partyLike = group === 'debtor' || group === 'creditor' || (group === null && !MONEY_NAME.test(party));
    if (line && !resolve(party, v, line) && partyLike) {
      const want = group === 'debtor' ? 'customer' : group === 'creditor' ? 'vendor'
        : v.baseType === 'Sales' || v.baseType === 'Credit Note' ? 'customer' : 'vendor';
      try {
        const p = await findOrMakeParty(trx, env.book, want, {
          name: party, gstin: v.partyGstin, stateCode: v.placeOfSupply ? readStateCode(v.placeOfSupply) : null,
        });
        env.learnParty(party, p.id, want === 'customer');
        if (p.made) env.made[want === 'customer' ? 'customers' : 'vendors'].push(p.name);
      } catch (err) {
        if (!(err instanceof MasterProblem)) throw err;
        // Left as it is: the journal entry names what is missing.
      }
    }
  }
  // A sale's income and a purchase's cost, under ledgers the chart lacks: made, as the masters import makes them.
  const head = v.baseType === 'Sales' || v.baseType === 'Credit Note' ? 'income' : v.baseType === 'Purchase' ? 'expense' : null;
  if (!head) return;
  for (const l of v.lines) {
    // A sale credits its income; a credit note debits it back, and a purchase debits its cost.
    const valueSide = v.baseType === 'Sales' ? l.creditPaise > 0 : l.debitPaise > 0;
    if (!valueSide || l.ledger.toLowerCase() === party?.toLowerCase() || resolve(l.ledger, v, l)) continue;
    // Made only where the masters say it is that kind of head, or say nothing:
    // a ledger Tally keeps under Fixed Assets, a loan or a party is never made
    // into a cost or an income, and is left for the journal entry to name.
    const group = partyGroup(l.ledger);
    if (group !== null && group !== head) continue;
    if (TAX_LIKE.test(l.ledger) || ROUND.test(l.ledger) || MONEY_NAME.test(l.ledger)) continue;
    const a = head === 'expense'
      ? await makeExpenseAccount(trx, env.book, l.ledger, `From Tally, on ${v.voucherType} ${v.number ?? ''}`.trim())
      : { ...await makeIncomeAccount(trx, env, l.ledger, `From Tally, on ${v.voucherType} ${v.number ?? ''}`.trim()), made: true };
    if (a.made) env.made[head].push(a.name);
    env.accounts.set(a.id, { code: a.code, type: head, name: a.name });
    env.accountByCode.set(a.code, a.id);
    env.learnAccount(l.ledger, a.id);
  }
}

/** An income head for a ledger a sale credits that the chart does not have: from 4700 up, where the Tally masters import puts them. */
async function makeIncomeAccount(trx: Trx, env: DocEnv, name: string, description: string) {
  const n = name.replace(/\s+/g, ' ').trim().slice(0, 150);
  const used = new Set((await trx.selectFrom('accounts').select('code').where('org_id', '=', env.ctx.orgId).execute()).map((a) => a.code));
  let c = 4700;
  while (used.has(String(c))) c++;
  const code = String(c);
  const id = Number((await trx.insertInto('accounts').values({ org_id: env.ctx.orgId, code, name: n, type: 'income', subtype: null, description }).executeTakeFirstOrThrow()).insertId);
  return { id, code, name: n };
}

// ── Lines and their tax ──────────────────────────────────────────────────────

interface Line {
  itemId: number | null;
  accountId: number | null;
  description: string;
  hsn: string | null;
  qty: number;
  uqc: string | null;
  ratePaise: number;
  discountPct: number;
  /** The taxable value Tally gave the line. */
  amount: number;
  /** A rate the line itself or its master names; null when only the voucher's totals can say. */
  rate: number | null;
  /** The rate is only a group's (Tally's stock or ledger group): a first guess, set aside when the tax says otherwise. */
  weak?: boolean;
  /** A tracked stock item: a bill takes its own stock account, not the purchase ledger. */
  tracked: boolean;
}

/** Price a line so its taxable value is Tally's: its own rate and discount, else the amount over the quantity. */
function priced(qty: number, ratePaise: number | null, discountPct: number | null, amount: number): { qty: number; ratePaise: number; discountPct: number } {
  const tries: { qty: number; ratePaise: number; discountPct: number }[] = [];
  if (qty > 0 && ratePaise) tries.push({ qty, ratePaise, discountPct: discountPct ?? 0 });
  if (qty > 0 && ratePaise && !discountPct && ratePaise * qty > amount) {
    tries.push({ qty, ratePaise, discountPct: Math.round((1 - amount / (ratePaise * qty)) * 1_000_000) / 10_000 });
  }
  if (qty > 0) tries.push({ qty, ratePaise: Math.round(amount / qty), discountPct: 0 });
  for (const t of tries) {
    if (computeLineTax({ ...t, gstRatePct: 0, supplyType: 'nil_or_exempt' }).taxable === amount) return t;
  }
  return qty > 0 ? tries[tries.length - 1] : { qty: 1, ratePaise: amount, discountPct: 0 };
}

/** A line's quantity and rate with no discount, its taxable value still Tally's: one lot of it, where the quantity cannot divide it to the paisa (a stock line keeps its quantity). */
function undiscounted(l: Line): { qty: number; ratePaise: number } {
  const p = priced(l.qty, null, null, l.amount);
  const exact = computeLineTax({ ...p, gstRatePct: 0, supplyType: 'nil_or_exempt' }).taxable === l.amount;
  return exact || l.tracked ? p : { qty: 1, ratePaise: l.amount };
}

interface Fitted { rates: number[]; cessPct: number; taxable: number; cgst: number; sgst: number; igst: number; cess: number }

/**
 * The rate of each line, so the tax comes to Tally's: the rate the line or its
 * master names, the rest from what is left over, or one rate for the whole
 * voucher. Null when nothing fits within a rupee a head.
 */
function fitRates(lines: Line[], supply: SupplyType, want: { cgst: number; sgst: number; igst: number; cess: number }, keepRates: boolean): Fitted | null {
  const tol = 100 + lines.length;
  const taxOn = (rates: number[], cessPct: number) => {
    const out: Fitted = { rates, cessPct, taxable: 0, cgst: 0, sgst: 0, igst: 0, cess: 0 };
    lines.forEach((l, i) => {
      const t = computeLineTax({ ratePaise: l.ratePaise, qty: l.qty, discountPct: l.discountPct, gstRatePct: rates[i], cessRatePct: cessPct, supplyType: supply });
      out.taxable += t.taxable; out.cgst += t.tax.cgstPaise; out.sgst += t.tax.sgstPaise; out.igst += t.tax.igstPaise; out.cess += t.tax.cessPaise;
    });
    return out;
  };
  const fits = (f: Fitted) => Math.abs(f.cgst - want.cgst) <= tol && Math.abs(f.sgst - want.sgst) <= tol && Math.abs(f.igst - want.igst) <= tol && Math.abs(f.cess - want.cess) <= tol;
  const gst = want.cgst + want.sgst + want.igst;
  const base = lines.reduce((t, l) => t + l.amount, 0);
  const cessPct = want.cess && base ? Math.round((want.cess / base) * 10_000) / 100 : 0;

  // No GST at all: exempt, nil-rated, or an export or SEZ supply under a LUT (whose rate is still printed).
  if (!gst) {
    const f = taxOn(lines.map((l) => (keepRates ? l.rate ?? 0 : 0)), cessPct);
    return fits(f) ? f : null;
  }
  const candidates: number[][] = [];
  /** The rates given, and one rate for the lines without, from the tax left over. */
  const withRest = (known: (number | null)[]) => {
    const knownTax = lines.reduce((t, l, i) => t + (known[i] !== null ? Math.round((l.amount * known[i]!) / 100) : 0), 0);
    const rest = lines.filter((_, i) => known[i] === null).reduce((t, l) => t + l.amount, 0);
    const r = rest ? snapRate(((gst - knownTax) / rest) * 100) : null;
    return r !== null ? known.map((k) => k ?? r) : null;
  };
  const known = lines.map((l) => l.rate);
  if (known.every((r) => r !== null)) candidates.push(known as number[]);
  if (known.some((r) => r === null)) {
    const c = withRest(known);
    if (c) candidates.push(c);
  }
  // A group's rate is a guess: without it, the rest from what is left over.
  if (lines.some((l) => l.weak && l.rate !== null)) {
    const c = withRest(lines.map((l) => (l.weak ? null : l.rate)));
    if (c) candidates.push(c);
  }
  const one = base ? snapRate((gst / base) * 100) : null;
  if (one !== null) candidates.push(lines.map(() => one));
  for (const c of candidates) {
    const f = taxOn(c, cessPct);
    if (fits(f)) return f;
  }
  return null;
}

/** The GST state a voucher's place of supply names, when it does. */
const posOf = (v: DocVoucher) => (v.placeOfSupply ? readStateCode(v.placeOfSupply) : null);

/** The tax heads of a voucher, by the side its document sits on (+1: credited on a sale, debited on a purchase). */
function heads(placed: Placed[], side: 1 | -1) {
  const sum = (role: Role) => placed.filter((p) => p.role === role).reduce((t, p) => t + p.net * -side, 0);
  return { cgst: sum('cgst'), sgst: sum('sgst'), igst: sum('igst'), cess: sum('cess') };
}

/** Each tax head and the party's figure as the document's entry posted them, to set against Tally's. */
async function entryFigures(trx: Trx, orgId: number, entryId: number, contactId: number) {
  const { rows } = await sql<{ code: string; contact_id: number | null; net: string }>`
    SELECT a.code, l.contact_id, SUM(l.debit - l.credit) AS net FROM journal_lines l JOIN accounts a ON a.id = l.account_id
     WHERE l.entry_id = ${entryId} AND l.org_id = ${orgId} GROUP BY a.code, l.contact_id`.execute(trx);
  const net = (codes: string[]) => rows.filter((r) => codes.includes(r.code)).reduce((t, r) => t + toPaiseFromSql(r.net), 0);
  return {
    cgst: Math.abs(net([CODE.GST_CGST, CODE.ITC_CGST])), sgst: Math.abs(net([CODE.GST_SGST, CODE.ITC_SGST])),
    igst: Math.abs(net([CODE.GST_IGST, CODE.ITC_IGST])), cess: Math.abs(net([CODE.GST_CESS, CODE.ITC_CESS])),
    party: Math.abs(rows.filter((r) => (r.code === CODE.AR || r.code === CODE.AP) && r.contact_id === contactId).reduce((t, r) => t + toPaiseFromSql(r.net), 0)),
  };
}

/** The document's entry against Tally's figures: the party's to the paisa (or within `slack`), each tax head within a rupee. */
async function checkAgainstTally(trx: Trx, env: DocEnv, entryId: number | null, contactId: number, want: { party: number; cgst: number; sgst: number; igst: number; cess: number }, slack = 0) {
  if (!entryId) notDoc('the document did not post');
  const got = await entryFigures(trx, env.ctx.orgId, entryId!, contactId);
  if (Math.abs(got.party - want.party) > slack) notDoc(`it would come to ${rupees(got.party)} for the party, not Tally's ${rupees(want.party)}`);
  for (const h of ['cgst', 'sgst', 'igst', 'cess'] as const) {
    if (Math.abs(got[h] - want[h]) > 100) {
      notDoc(`its ${h.toUpperCase()} would be ${rupees(got[h])}, not Tally's ${rupees(want[h])}` +
        (h === 'igst' || want.igst ? ' (check the party\'s state, or the place of supply)' : ''));
    }
  }
}

/** The lines of a sale or purchase: stock lines first, then the ledgers that carry the value. */
async function tradeLines(
  trx: Trx, env: DocEnv, v: DocVoucher, placed: Placed[], valueRoles: Role[], side: 1 | -1, head: 'income' | 'expense',
): Promise<{ lines: Line[]; discount: number }> {
  // What each value ledger carries, signed so a sale's income and a purchase's cost are positive.
  const carry = new Map<string, { p: Placed; left: number }>();
  let discount = 0;
  for (const p of placed) {
    if (!valueRoles.includes(p.role)) continue;
    const amount = p.net * -side;
    if (amount < 0) { discount += -amount; continue; }
    const c = carry.get(p.ledger.toLowerCase()) ?? { p, left: 0 };
    c.left += amount;
    carry.set(p.ledger.toLowerCase(), c);
  }
  const lines: Line[] = [];
  for (const s of v.stock ?? []) {
    const master = env.fileItems.get(s.item.toLowerCase());
    // The item's code and rate on the voucher's date: its own, else its stock group's.
    const tally = master?.gstChain ? gstOnChain(master.gstChain, v.date)
      : { hsn: master?.hsn ?? null, gstRatePct: master?.gstRatePct ?? null, rateInherited: false };
    const lineCode = usable(env, s.hsn, `the ${s.item} line`);
    const masterCode = usable(env, tally.hsn, `the stock item ${s.item}`);
    let item;
    try {
      item = await findOrMakeItem(trx, env.book, {
        name: s.item, kind: 'goods', hsnSac: lineCode ?? masterCode, unit: toUqc(s.unit ?? master?.unit) ?? null,
        gstRatePct: s.gstRatePct ?? tally.gstRatePct ?? rateInName(s.ledger) ?? null,
      });
    } catch (err) {
      if (err instanceof MasterProblem) notDoc(`the stock item ${s.item} could not be added: ${err.message}`);
      throw err;
    }
    const row = await trx.selectFrom('items').select(['gst_rate_pct', 'hsn_sac', 'track_inventory', 'uqc']).where('id', '=', item.id).executeTakeFirstOrThrow();
    // The code on the line: Tally's on the line, else the item's here, else Tally's master's.
    let hsn = lineCode ?? row.hsn_sac ?? masterCode;
    if (hsn && hsn !== row.hsn_sac) hsn = await listHsn(trx, env, hsn, s.gstRatePct ?? tally.gstRatePct, s.item, `the stock item ${s.item}`) ?? row.hsn_sac;
    // The stock line's value comes out of the ledger it is allocated to (or the only one there is).
    const key = s.ledger?.toLowerCase();
    const from = (key && carry.get(key)) || (carry.size === 1 ? [...carry.values()][0] : null);
    if (from) from.left -= s.amountPaise;
    const account = from?.p.accountId && env.accounts.get(from.p.accountId)?.type === head ? from.p.accountId : null;
    const p = priced(s.qty, s.ratePaise, s.discountPct, s.amountPaise);
    lines.push({
      itemId: item.id, accountId: account, description: item.name, hsn,
      qty: p.qty, uqc: toUqc(s.unit) ?? row.uqc, ratePaise: p.ratePaise, discountPct: p.discountPct, amount: s.amountPaise,
      rate: s.gstRatePct ?? tally.gstRatePct ?? (item.made ? null : Number(row.gst_rate_pct)) ?? rateInName(s.ledger),
      weak: s.gstRatePct === null && tally.gstRatePct !== null && tally.rateInherited,
      tracked: Number(row.track_inventory) === 1,
    });
  }
  for (const { p, left } of carry.values()) {
    if (left < 0) notDoc(`its stock lines come to more than the ${p.ledger} ledger carries`);
    if (left === 0) continue;
    for (const part of ledgerParts(env, v, p.ledger, left, side)) {
      const code = usable(env, part.hsn, `the ${p.ledger} ledger`);
      lines.push({
        itemId: null, accountId: p.accountId, description: p.ledger, hsn: code && await listHsn(trx, env, code, part.rate, p.ledger, `the ${p.ledger} ledger`),
        qty: 1, uqc: null, ratePaise: part.amount, discountPct: 0, amount: part.amount,
        rate: part.rate ?? rateInName(p.ledger), weak: part.weak, tracked: false,
      });
    }
  }
  if (!lines.length) notDoc('it has no line of value to raise a document for');
  return { lines, discount };
}

/**
 * A value ledger's share of a voucher, with the HSN/SAC and rate Tally gives
 * it: on the entry itself (TallyPrime writes them on an accounting invoice's
 * lines), else on the ledger's master, else on its group's. The same ledger
 * entered twice under two codes or rates stays two lines, so the GSTR-1 HSN
 * summary has each.
 */
type LedgerPart = { amount: number; hsn: string | null; rate: number | null; weak: boolean };
function ledgerParts(env: DocEnv, v: DocVoucher, ledger: string, left: number, side: 1 | -1): LedgerPart[] {
  const master = env.ledgerGst(ledger, v.date);
  const masterWeak = master.gstRatePct !== null && master.rateInherited;
  const key = ledger.toLowerCase();
  const byCode = new Map<string, LedgerPart>();
  for (const t of v.ledgerTax ?? []) {
    const amount = t.amountPaise * -side;
    if (t.ledger.toLowerCase() !== key || amount <= 0) continue;
    const hsn = t.hsn ?? master.hsn;
    const rate = t.gstRatePct ?? master.gstRatePct;
    const weak = t.gstRatePct === null && masterWeak;
    const at = byCode.get(`${hsn}|${rate}|${weak}`);
    if (at) at.amount += amount;
    else byCode.set(`${hsn}|${rate}|${weak}`, { amount, hsn, rate, weak });
  }
  const parts = [...byCode.values()];
  if (parts.length > 1 && parts.reduce((t, x) => t + x.amount, 0) === left) return parts;
  return [parts[0] ? { ...parts[0], amount: left } : { amount: left, hsn: master.hsn, rate: master.gstRatePct, weak: masterWeak }];
}

/** Something left off the document, said in its outcome (once). */
const lineNote = (env: DocEnv, text: string) => { if (!env.lineNotes.includes(text)) env.lineNotes.push(text); };

/**
 * A code from Tally this book can print, as the item form checks it (Settings
 * → Items digits). One it cannot is left off the line and said, as before
 * codes were read: the document still comes in. A credit note in a book that
 * needs a code on every line is then refused, and posts as a journal entry
 * that says both.
 */
function usable(env: DocEnv, code: string | null | undefined, whose: string): string | null {
  if (!code) return null;
  const check = checkHsnCode(code, { digits: env.book.hsnDigits });
  if (check.ok) return code;
  lineNote(env, `the HSN/SAC ${code} Tally gives ${whose} was left off (${(check.problem ?? 'not a code').replace(/\.$/, '')})`);
  return null;
}

/** An HSN/SAC from Tally put on the book's list, as one typed into an item would be; the code, or null when the list will not take it (said). */
async function listHsn(trx: Trx, env: DocEnv, code: string, rate: number | null, description: string, whose: string): Promise<string | null> {
  try {
    await ensureHsnCode(trx, env.book, code, rate, description);
    return code;
  } catch (err) {
    if (!(err instanceof MasterProblem)) throw err;
    lineNote(env, `the HSN/SAC ${code} Tally gives ${whose} was left off (${err.message.replace(/\.$/, '')})`);
    return null;
  }
}

/** A trade discount on the voucher, spread over its lines the way Tally's GST reads it, when that is what its tax says. */
function spreadDiscount(lines: Line[], discount: number): Line[] {
  const base = lines.reduce((t, l) => t + l.amount, 0);
  let left = discount;
  return lines.map((l, i) => {
    const off = i === lines.length - 1 ? left : Math.round((discount * l.amount) / base);
    left -= off;
    const amount = l.amount - off;
    const p = priced(l.qty, l.ratePaise, null, amount);
    return { ...l, ...p, amount };
  });
}

/** The supply the tax heads say: intra for CGST and SGST, inter for IGST, none for neither. */
function supplyOf(t: { cgst: number; sgst: number; igst: number }): SupplyType {
  if (t.igst && (t.cgst || t.sgst)) notDoc('it charges IGST and CGST/SGST together');
  return t.igst ? 'inter' : t.cgst || t.sgst ? 'intra' : 'nil_or_exempt';
}

/** The lines and their rates that come to Tally's tax: the discount within GST first, then outside it. */
function fitTrade(lines: Line[], discount: number, want: ReturnType<typeof heads>, keepRates: boolean, allowOutside: boolean) {
  const supply = supplyOf(want);
  if (discount) {
    const within = spreadDiscount(lines, discount);
    const f = fitRates(within, supply, want, keepRates);
    if (f) return { lines: within, fitted: f, outside: 0 };
    if (!allowOutside) notDoc(`its discount of ${rupees(discount)} does not reduce the taxable value the way its tax does`);
  }
  const f = fitRates(lines, supply, want, keepRates);
  if (!f) {
    notDoc(`its tax (${rupees(want.cgst + want.sgst + want.igst)}${want.cess ? ` and ${rupees(want.cess)} cess` : ''}) does not match a GST rate on its lines`);
  }
  return { lines, fitted: f!, outside: discount };
}

const docLine = (l: Line, rate: number, cessPct: number): InvoiceLineInput => ({
  itemId: l.itemId, accountId: l.accountId, description: l.description, hsnSac: l.hsn, qty: l.qty, uqc: l.uqc,
  ratePaise: l.ratePaise, discountPct: l.discountPct || undefined, gstRatePct: rate, cessRatePct: cessPct,
});

/** LIKE's own characters in a value, escaped. */
const likeText = (x: string) => x.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * The document a bill-wise name is, for this party: its number here; a sale
 * or purchase earlier in the same upload that opened that name; or one given
 * another number here, whose notes end with Tally's ("Tally Sales 42").
 */
async function namedDoc(trx: Trx, env: DocEnv, kind: 'received' | 'made', contactId: number, name: string) {
  const { orgId } = env.ctx;
  const seen = env.refs.get(refKey(contactId, name));
  const byNotes = `%Tally % ${likeText(name)}`;
  if (kind === 'received') {
    const q = trx.selectFrom('invoices').select(['id', 'total', 'amount_paid']).where('org_id', '=', orgId).where('customer_id', '=', contactId)
      .where('status', 'not in', ['draft', 'void']).where('doc_kind', '=', 'invoice');
    return (seen?.type === 'invoice' ? await q.where('id', '=', seen.id).executeTakeFirst() : undefined)
      ?? await q.where('number', '=', name).executeTakeFirst()
      ?? await q.where('notes', 'like', byNotes).orderBy('id').executeTakeFirst();
  }
  const q = trx.selectFrom('bills').select(['id', 'total', 'amount_paid']).where('org_id', '=', orgId).where('vendor_id', '=', contactId)
    .where('status', 'not in', ['draft', 'void']);
  return (seen?.type === 'bill' ? await q.where('id', '=', seen.id).executeTakeFirst() : undefined)
    ?? await q.where((eb) => eb.or([eb('vendor_invoice_no', '=', name), eb('internal_no', '=', name)])).executeTakeFirst()
    ?? await q.where('notes', 'like', byNotes).orderBy('id').executeTakeFirst();
}

/** The open document a bill-wise reference names, for a receipt or a payment to settle. */
async function settles(trx: Trx, env: DocEnv, kind: 'received' | 'made', contactId: number, refs: TallyBillRef[], cap: number): Promise<AllocationInput[]> {
  const { orgId } = env.ctx;
  // No bill-wise details at all (the connector, or a party Tally keeps on account):
  // what it pays settles the oldest it owes, openings first, as Tally's balance reads.
  if (!refs.length) return oldestFirst(trx, orgId, kind, contactId, cap);
  const out: AllocationInput[] = [];
  let left = cap;
  // What an "Agst Ref" settles that names nothing here (a bill from before the
  // books, kept as one opening balance): the oldest the party owes, as Tally's
  // balance has it. "On Account" and "Advance" stay unapplied, as in Tally.
  let unnamed = 0;
  for (const r of refs.filter((x) => /agst/i.test(x.type) && x.name)) {
    if (left <= 0) break;
    const doc = await namedDoc(trx, env, kind, contactId, r.name);
    const opening = doc ? null : await trx.selectFrom('opening_documents').select(['id', 'amount as total', 'amount_paid'])
      .where('org_id', '=', orgId).where('contact_id', '=', contactId).where('kind', '=', kind === 'received' ? 'receivable' : 'payable')
      .where('ref_no', '=', r.name).executeTakeFirst();
    const hit = doc ?? opening;
    if (!hit) { unnamed += r.amountPaise; continue; }
    const type = doc ? (kind === 'received' ? 'invoice' : 'bill') : 'opening';
    const open = toPaiseFromSql(hit.total) - toPaiseFromSql(hit.amount_paid) - taken(out, type, hit.id);
    const take = Math.min(open, r.amountPaise, left);
    if (take < r.amountPaise) unnamed += r.amountPaise - Math.max(take, 0);
    if (take <= 0) continue;
    out.push({ targetType: type, targetId: hit.id, amountPaise: take });
    left -= take;
  }
  if (unnamed > 0 && left > 0) out.push(...await oldestFirst(trx, orgId, kind, contactId, Math.min(unnamed, left), out));
  return out;
}

/** What earlier allocations of this payment already take from a document. */
const taken = (out: AllocationInput[], type: AllocationInput['targetType'], id: number) =>
  out.filter((a) => a.targetType === type && a.targetId === id).reduce((t, a) => t + a.amountPaise, 0);

async function oldestFirst(trx: Trx, orgId: number, kind: 'received' | 'made', contactId: number, cap: number, already: AllocationInput[] = []): Promise<AllocationInput[]> {
  const openings = await trx.selectFrom('opening_documents').select(['id', 'amount', 'amount_paid'])
    .where('org_id', '=', orgId).where('contact_id', '=', contactId).where('kind', '=', kind === 'received' ? 'receivable' : 'payable')
    .orderBy('due_date').orderBy('id').execute();
  const docs = kind === 'received'
    ? await trx.selectFrom('invoices').select(['id', 'total as amount', 'amount_paid']).where('org_id', '=', orgId).where('customer_id', '=', contactId)
      .where('currency', '=', 'INR').where('status', 'in', ['approved', 'sent', 'overdue', 'partially_paid']).orderBy('due_date').orderBy('invoice_date').orderBy('id').execute()
    : await trx.selectFrom('bills').select(['id', 'total as amount', 'amount_paid']).where('org_id', '=', orgId).where('vendor_id', '=', contactId)
      .where('currency', '=', 'INR').where('status', 'in', ['open', 'overdue', 'partially_paid']).orderBy('due_date').orderBy('bill_date').orderBy('id').execute();
  const out: AllocationInput[] = [];
  let left = cap;
  const take = (type: AllocationInput['targetType'], rows: { id: number; amount: unknown; amount_paid: unknown }[]) => {
    for (const d of rows) {
      if (left <= 0) return;
      const open = toPaiseFromSql(d.amount as string) - toPaiseFromSql(d.amount_paid as string) - taken(already, type, d.id);
      const n = Math.min(open, left);
      if (n <= 0) continue;
      out.push({ targetType: type, targetId: d.id, amountPaise: n });
      left -= n;
    }
  };
  take('opening', openings);
  take(kind === 'received' ? 'invoice' : 'bill', docs);
  return out;
}

const dueOf = (v: DocVoucher) => {
  const d = v.billRefs?.find((b) => b.creditDays)?.creditDays;
  return d && d > 0 && d < 3650 ? addDays(v.date, d) : v.date;
};

/** The one party a trade voucher is with, or the cash or bank ledger it was settled through there and then. */
function partyOf(placed: Placed[], side: 1 | -1): { party: Placed | null; cash: Placed | null } {
  const parties = placed.filter((p) => p.role === 'party');
  if (parties.length > 1) notDoc('it names more than one party');
  if (parties.length === 1) {
    if (parties[0].net * side <= 0) notDoc(`${parties[0].ledger} is on the wrong side for a ${side === 1 ? 'sale' : 'purchase'}`);
    return { party: parties[0], cash: null };
  }
  const cash = placed.filter((p) => p.role === 'bank' && p.net * side > 0);
  if (cash.length !== 1) notDoc('it names no customer or supplier');
  return { party: null, cash: cash[0] };
}

/** "Cash Sales" or "Cash Purchases": the party a cash voucher is raised to. */
async function cashParty(trx: Trx, env: DocEnv, want: 'customer' | 'vendor') {
  const p = await findOrMakeParty(trx, env.book, want, { name: want === 'customer' ? 'Cash Sales' : 'Cash Purchases', stateCode: env.branchState });
  return p.id;
}

/** Only what a document carries, so nothing in the voucher is lost by raising one. */
function onlyRoles(placed: Placed[], allowed: Role[]) {
  const odd = placed.filter((p) => !allowed.includes(p.role));
  if (odd.length) {
    const u = odd.find((p) => p.role === 'unresolved');
    notDoc(u ? `${u.ledger} is not in your books` : `it has a ${odd[0].ledger} line (${odd[0].role}) that the document does not carry`);
  }
}

// ── Each kind ────────────────────────────────────────────────────────────────

async function asSale(trx: Trx, env: DocEnv, v: DocVoucher, placed: Placed[], debitNote: boolean): Promise<DocResult> {
  const { orgId, userId, branchId } = env.ctx;
  onlyRoles(placed, ['party', 'bank', 'cgst', 'sgst', 'igst', 'cess', 'tcs', 'round', 'income', 'expense']);
  const { party, cash } = partyOf(placed, 1);
  const total = (party ?? cash)!.net;
  const want = heads(placed, 1);
  const round = placed.filter((p) => p.role === 'round').reduce((t, p) => t - p.net, 0);
  const tcs = placed.filter((p) => p.role === 'tcs').reduce((t, p) => t - p.net, 0);
  if (placed.some((p) => p.role === 'bank' && p !== cash)) notDoc('it moves money through a bank as well');
  const customerId = party?.contactId ?? await cashParty(trx, env, 'customer');
  const customer = await trx.selectFrom('contacts').select(['state_code', 'gst_treatment', 'display_name']).where('id', '=', customerId).executeTakeFirstOrThrow();

  const raw = await tradeLines(trx, env, v, placed, ['income', 'expense'], 1, 'income');
  const abroad = ['overseas', 'sez', 'sez_developer', 'deemed_export'].includes(customer.gst_treatment);
  const fit = fitTrade(raw.lines, raw.discount, want, abroad, true);
  const ours = fit.fitted.taxable + fit.fitted.cgst + fit.fitted.sgst + fit.fitted.igst + fit.fitted.cess;
  const adjustment = total - tcs - ours;
  if (Math.abs(adjustment - round + fit.outside) > 100 + fit.lines.length) notDoc('its lines and tax do not add up to its total');

  // The place of supply the tax heads say, where the party's own state would say otherwise.
  const supply = supplyOf(want);
  let placeOfSupply: string | undefined;
  const pos = posOf(v);
  if (supply === 'intra') placeOfSupply = env.branchState;
  else if (supply === 'inter') {
    const there = pos && pos !== env.branchState ? pos : customer.state_code !== env.branchState ? customer.state_code : null;
    if (!there) notDoc(`it charges IGST, but ${customer.display_name} is in your own state and Tally gave no other place of supply`);
    placeOfSupply = there!;
  } else if (pos) placeOfSupply = pos;

  // Tally's number, where it is a GST one and free; else the next here, with Tally's in the notes.
  let number = v.number && GST_NUMBER.test(v.number) ? v.number : undefined;
  let note: string | undefined;
  if (number) {
    const taken = await trx.selectFrom('invoices').select(['id', 'customer_id', 'invoice_date', 'total']).where('org_id', '=', orgId)
      .where('branch_id', '=', branchId).where('number', '=', number).executeTakeFirst();
    if (taken) {
      if (taken.customer_id === customerId && String(taken.invoice_date).slice(0, 10) === v.date && toPaiseFromSql(taken.total) === total) {
        return { already: `${number} of ${v.date} is already in your books` };
      }
      note = `Tally's number ${number} is already used here, so it was given the next number in the series, with ${number} in its notes.`;
      number = undefined;
    }
  } else if (v.number) {
    note = `Tally's number ${v.number} is not a GST invoice number (16 characters at most: letters, digits, / and -), so it was given the next number in the series, with ${v.number} in its notes.`;
  }
  const made = await createInvoice(trx, orgId, userId, {
    branchId, customerId, date: v.date, dueDate: dueOf(v),
    lines: fit.lines.map((l, i) => docLine(l, fit.fitted.rates[i], fit.fitted.cessPct)),
    placeOfSupply, status: 'approved', number,
    adjustmentPaise: adjustment || undefined, adjustmentLabel: adjustment ? (fit.outside ? 'Discount and round off' : 'Round off') : null,
    roundTotal: false, tcsPaise: tcs || undefined,
    // An export keeps the IGST it was billed with in Tally: paid, or nil under the LUT.
    exportAsBilled: want.igst > 0,
    overrideLimits: true,
    docKind: debitNote ? 'debit_note' : 'invoice',
    noteReason: debitNote ? (v.narration || `Tally ${v.voucherType}`).slice(0, 255) : null,
    notes: [v.narration, number ? null : v.number ? `Tally ${v.voucherType} ${v.number}` : null].filter(Boolean).join('\n') || null,
  });
  await checkAgainstTally(trx, env, made.journalEntryId, customerId, { party: total, ...want });

  // The IRN Tally registered, kept; none is ever asked for again from here.
  const e = await trx.selectFrom('einvoices').select(['id', 'status']).where('invoice_id', '=', made.id).executeTakeFirst();
  if (e && v.irn) {
    await trx.updateTable('einvoices').set({
      status: 'submitted', irn: v.irn.irn, ack_no: v.irn.ackNo, ack_date: v.irn.ackDate ? new Date(`${v.irn.ackDate}T00:00:00Z`) : null, provider: 'tally',
    }).where('id', '=', e.id).execute();
  } else if (e?.status === 'pending') {
    await trx.updateTable('einvoices').set({ status: 'not_applicable' }).where('id', '=', e.id).execute();
  }
  const irnMissing = !v.irn && e?.status === 'pending';

  // Sold for cash: received there and then.
  if (cash) {
    const bank = env.banks.get(cash.accountId!)!;
    await receivePayment(trx, orgId, userId, {
      branchId, contactId: customerId, date: v.date, mode: bank.kind === 'cash' ? 'cash' : 'other', amountPaise: made.totalPaise,
      bankAccountId: bank.id, reference: v.number, allocations: [{ targetType: 'invoice', targetId: made.id, amountPaise: made.totalPaise }], fromImport: true,
      notes: `Tally ${v.voucherType}${v.number ? ` ${v.number}` : ''}, sold for cash`,
    });
  }
  // Named only now that all of it stands: a cash receipt refused above takes the invoice back too.
  if (irnMissing) env.noIrn.push(made.number);
  if (!debitNote) remember(env, v, customerId, 'invoice', made.id);
  return { made: debitNote ? 'debit-notes' : 'invoices', journalEntryId: made.journalEntryId!, number: made.number, note };
}

async function asPurchase(trx: Trx, env: DocEnv, v: DocVoucher, placed: Placed[]): Promise<DocResult> {
  const { orgId, userId, branchId } = env.ctx;
  onlyRoles(placed, ['party', 'bank', 'cgst', 'sgst', 'igst', 'cess', 'tds', 'round', 'income', 'expense', 'asset']);
  const { party, cash } = partyOf(placed, -1);
  const total = -(party ?? cash)!.net;
  if (placed.some((p) => p.role === 'bank' && p !== cash)) notDoc('it moves money through a bank as well');

  // Reverse charge: Tally debits the input tax and credits the tax payable, both in the voucher.
  const taxRoles = ['cgst', 'sgst', 'igst', 'cess'] as const;
  const both = taxRoles.filter((r) => placed.some((p) => p.role === r && p.net > 0) && placed.some((p) => p.role === r && p.net < 0));
  const rcm = both.length > 0;
  const want = rcm
    ? Object.fromEntries(taxRoles.map((r) => [r, placed.filter((p) => p.role === r && p.net > 0).reduce((t, p) => t + p.net, 0)])) as ReturnType<typeof heads>
    : heads(placed, -1);
  if (rcm) {
    for (const r of taxRoles) {
      const owed = placed.filter((p) => p.role === r && p.net < 0).reduce((t, p) => t - p.net, 0);
      if (owed !== want[r]) notDoc('its reverse-charge tax is not the same on both sides');
    }
  }
  const tdsLine = placed.filter((p) => p.role === 'tds');
  const tds = tdsLine.reduce((t, p) => t - p.net, 0);
  const round = placed.filter((p) => p.role === 'round').reduce((t, p) => t + p.net, 0);
  const vendorId = party?.contactId ?? await cashParty(trx, env, 'vendor');

  const raw = await tradeLines(trx, env, v, placed, ['expense', 'asset', 'income'], -1, 'expense');
  const fit = fitTrade(raw.lines, raw.discount, want, false, false);
  const taxTotal = fit.fitted.cgst + fit.fitted.sgst + fit.fitted.igst + fit.fitted.cess;
  const roundOffPaise = total + tds - fit.fitted.taxable - (rcm ? 0 : taxTotal);
  if (Math.abs(roundOffPaise - round) > 100 + fit.lines.length) notDoc('its lines and tax do not add up to its total');

  // The supplier's number; else Tally's; else one of the voucher's own, so two unnumbered cash purchases on one day are two bills.
  const vendorInvoiceNo = (v.reference || v.number || `Tally ${v.date} ${v.guid.slice(-8)}`).slice(0, 50);
  let section: string | null = null;
  if (tds) {
    section = sectionInName(tdsLine[0].ledger)
      ?? (await trx.selectFrom('contacts').select('tds_section').where('id', '=', vendorId).executeTakeFirstOrThrow()).tds_section?.split(/[,\s]+/)[0] ?? null;
    if (!section) notDoc(`it deducts TDS of ${rupees(tds)} under no section this book can read from ${tdsLine[0].ledger}`);
  }
  let made;
  try {
    made = await createBill(trx, orgId, userId, {
      branchId, vendorId, vendorInvoiceNo, date: v.date, dueDate: dueOf(v),
      lines: fit.lines.map((l, i): BillLineInput => ({
        itemId: l.itemId, accountId: l.tracked ? undefined : l.accountId, description: l.description, hsnSac: l.hsn,
        qty: l.qty, uqc: l.uqc, ratePaise: l.ratePaise, discountPct: l.discountPct || undefined,
        gstRatePct: fit.fitted.rates[i], cessRatePct: fit.fitted.cessPct,
      })),
      isRcm: rcm, tdsSectionOverride: section ?? '', roundOffPaise,
      notes: [v.narration, `Tally ${v.voucherType}${v.number ? ` ${v.number}` : ''}`].filter(Boolean).join('\n'),
      duplicateReason: `Brought in from Tally: ${v.voucherType}${v.number ? ` ${v.number}` : ''} of ${v.date}`,
    });
  } catch (err) {
    if (err instanceof ApiError && err.code === 'duplicate_bill') {
      // The same bill (its date and total too) is already here: left out. A
      // supplier who uses the number again (a new year's series) is a bill of
      // its own in Tally, which this book takes once per number: a journal
      // entry keeps it, and says why.
      const twinId = Number((err.details as { twinId?: number | string } | undefined)?.twinId);
      const twin = twinId ? await trx.selectFrom('bills').select(['bill_date', 'total', 'internal_no']).where('id', '=', twinId).where('org_id', '=', orgId).executeTakeFirst() : undefined;
      if (twin && String(twin.bill_date).slice(0, 10) === v.date && toPaiseFromSql(twin.total) === total) {
        return { already: `bill ${vendorInvoiceNo} is already in your books as ${twin.internal_no}` };
      }
      notDoc(`the supplier's bill number ${vendorInvoiceNo} is already on another of their bills here${twin ? ` (${twin.internal_no} of ${String(twin.bill_date).slice(0, 10)})` : ''}, and a bill number is entered once`);
    }
    throw err;
  }
  const bill = await trx.selectFrom('bills').select(['tds_amount']).where('id', '=', made.id).executeTakeFirstOrThrow();
  if (toPaiseFromSql(bill.tds_amount) !== tds) {
    notDoc(`its TDS would be ${rupees(toPaiseFromSql(bill.tds_amount))} under ${section ?? 'no section'}, not Tally's ${rupees(tds)}`);
  }
  // Under reverse charge the entry carries both sides of the tax: only the input side is set against Tally's.
  if (!rcm) await checkAgainstTally(trx, env, made.journalEntryId, vendorId, { party: total, ...want });
  else {
    const got = await entryFigures(trx, orgId, made.journalEntryId!, vendorId);
    if (got.party !== total) notDoc(`it would come to ${rupees(got.party)} for the supplier, not Tally's ${rupees(total)}`);
  }

  if (cash) {
    const bank = env.banks.get(cash.accountId!)!;
    await makePayment(trx, orgId, userId, {
      branchId, contactId: vendorId, date: v.date, mode: bank.kind === 'cash' ? 'cash' : 'other', amountPaise: made.totalPaise,
      bankAccountId: bank.id, reference: v.number, allocations: [{ targetType: 'bill', targetId: made.id, amountPaise: made.totalPaise }], fromImport: true,
      notes: `Tally ${v.voucherType}${v.number ? ` ${v.number}` : ''}, bought for cash`,
    });
  }
  remember(env, v, vendorId, 'bill', made.id);
  return { made: 'bills', journalEntryId: made.journalEntryId!, number: made.internalNo };
}

async function asCreditNote(trx: Trx, env: DocEnv, v: DocVoucher, placed: Placed[]): Promise<DocResult> {
  const { orgId, userId, branchId } = env.ctx;
  onlyRoles(placed, ['party', 'cgst', 'sgst', 'igst', 'cess', 'round', 'income', 'expense']);
  const { party } = partyOf(placed, -1);
  if (!party) notDoc('it names no customer');
  const total = -party!.net;
  const want = heads(placed, -1);
  const round = placed.filter((p) => p.role === 'round').reduce((t, p) => t + p.net, 0);
  const customerId = party!.contactId!;
  const customer = await trx.selectFrom('contacts').select(['state_code', 'gst_treatment', 'display_name']).where('id', '=', customerId).executeTakeFirstOrThrow();
  const raw = await tradeLines(trx, env, v, placed, ['income', 'expense'], -1, 'income');
  const fit = fitTrade(raw.lines, raw.discount, want, false, true);
  const adjustment = total - (fit.fitted.taxable + fit.fitted.cgst + fit.fitted.sgst + fit.fitted.igst + fit.fitted.cess);
  if (Math.abs(adjustment - round + fit.outside) > 100 + fit.lines.length) notDoc('its lines and tax do not add up to its total');

  const supply = supplyOf(want);
  const pos = posOf(v);
  const placeOfSupply = supply === 'intra' ? env.branchState
    : supply === 'inter' ? (pos && pos !== env.branchState ? pos : customer.state_code !== env.branchState ? customer.state_code : notDoc(`it takes back IGST, but ${customer.display_name} is in your own state`))
      : pos ?? undefined;
  const against = await againstInvoice(trx, env, customerId, v.billRefs ?? []);
  // Tally's number where it is a GST one and free (a second credit-note type, or
  // another year, numbers from 1 again); else the next here, with Tally's in the notes.
  let number = v.number && GST_NUMBER.test(v.number) ? v.number : undefined;
  let note: string | undefined;
  if (number) {
    const taken = await trx.selectFrom('credit_notes').select(['id', 'customer_id', 'note_date', 'total']).where('org_id', '=', orgId)
      .where('branch_id', '=', branchId).where('number', '=', number).executeTakeFirst();
    if (taken) {
      if (taken.customer_id === customerId && String(taken.note_date).slice(0, 10) === v.date && toPaiseFromSql(taken.total) === total) {
        return { already: `credit note ${number} of ${v.date} is already in your books` };
      }
      note = `Tally's number ${number} is already used here, so it was given the next number in the series, with ${number} in its notes.`;
      number = undefined;
    }
  }
  const made = await createCreditNote(trx, orgId, userId, {
    branchId, customerId, date: v.date, placeOfSupply: placeOfSupply ?? undefined, number, roundTotal: false, approvedElsewhere: true,
    lines: fit.lines.map((l, i) => docLine(l, fit.fitted.rates[i], fit.fitted.cessPct)),
    adjustmentPaise: adjustment || undefined, adjustmentLabel: adjustment ? 'Round off' : null,
    reason: (v.narration || `Tally ${v.voucherType}${v.number ? ` ${v.number}` : ''}`).slice(0, 255),
    againstInvoiceId: against, applyImmediately: !!against, status: 'open',
    notes: number ? null : v.number ? `Tally ${v.voucherType} ${v.number}` : null,
  });
  // Kept to the paisa, as Tally has it (roundTotal: false, its round-off in the adjustment).
  await checkAgainstTally(trx, env, made.journalEntryId, customerId, { party: total, ...want });
  return { made: 'credit-notes', journalEntryId: made.journalEntryId!, number: made.number, note };
}

/** The invoice a note names in its bill-wise details, when it is one of this book's. */
async function againstInvoice(trx: Trx, env: DocEnv, customerId: number, refs: TallyBillRef[]) {
  for (const r of refs.filter((x) => /agst/i.test(x.type) && x.name)) {
    const inv = await namedDoc(trx, env, 'received', customerId, r.name);
    if (inv) return inv.id;
  }
  return null;
}

/** The bill-wise names a sale or purchase opens (its New Refs, and its own number), for a receipt or payment later in the upload. */
function remember(env: DocEnv, v: DocVoucher, contactId: number, type: 'invoice' | 'bill', id: number) {
  const names = [...(v.billRefs ?? []).filter((r) => /new/i.test(r.type) && r.name).map((r) => r.name), v.number, v.reference];
  for (const n of names) if (n?.trim()) env.refs.set(refKey(contactId, n), { type, id });
}

async function asVendorCredit(trx: Trx, env: DocEnv, v: DocVoucher, placed: Placed[]): Promise<DocResult> {
  const { orgId, userId, branchId } = env.ctx;
  onlyRoles(placed, ['party', 'cgst', 'sgst', 'igst', 'cess', 'income', 'expense', 'asset']);
  const { party } = partyOf(placed, 1);
  if (!party) notDoc('it names no supplier');
  const total = party!.net;
  const want = heads(placed, 1);
  if (want.cess) notDoc('it takes back cess, which a vendor credit here does not carry');
  const vendorId = party!.contactId!;
  const raw = await tradeLines(trx, env, v, placed, ['expense', 'asset', 'income'], 1, 'expense');
  const fit = fitTrade(raw.lines, raw.discount, want, false, false);
  if (fit.fitted.taxable + fit.fitted.cgst + fit.fitted.sgst + fit.fitted.igst !== total) notDoc('its lines and tax do not add up to its total to the paisa');
  let againstBillId: number | null = null;
  for (const r of (v.billRefs ?? []).filter((x) => /agst/i.test(x.type))) {
    const b = await trx.selectFrom('bills').select('id').where('org_id', '=', orgId).where('vendor_id', '=', vendorId)
      .where((eb) => eb.or([eb('vendor_invoice_no', '=', r.name), eb('internal_no', '=', r.name)])).where('status', 'not in', ['draft', 'void']).executeTakeFirst();
    if (b) { againstBillId = b.id; break; }
  }
  // A vendor credit here takes the cost back out of Purchases (and stock, for
  // tracked goods): a debit note crediting a fixed asset or an income Tally's
  // way is a journal entry, so that ledger is the one that comes down.
  const notCost = placed.find((p) => p.net < 0 && (p.role === 'asset' || p.role === 'income'));
  if (notCost) notDoc(`it credits ${notCost.ledger} (${notCost.role}), and a vendor credit here can only take the cost back out of Purchases`);
  const others = [...new Set(placed.filter((p) => p.net < 0 && p.role === 'expense' && p.code !== CODE.PURCHASES).map((p) => p.ledger))];
  const note = others.length ? `Tally credited ${others.join(', ')}; the vendor credit takes it back out of Purchases.` : undefined;
  // Line by line, a ledger's as well as a stock item's, so each keeps its HSN/SAC
  // and rate (and costs at two rates come in as one credit). A vendor credit's
  // lines carry no discount: a line priced with one is priced again without it.
  const lines = fit.lines.map((l, i): VendorCreditLineInput => {
    const p = l.discountPct ? undiscounted(l) : l;
    return { itemId: l.itemId, description: l.description, hsnSac: l.hsn, qty: p.qty, ratePaise: p.ratePaise, gstRatePct: fit.fitted.rates[i] };
  });
  const made = await createVendorCredit(trx, orgId, userId, {
    branchId, vendorId, date: v.date, againstBillId, applyImmediately: !!againstBillId,
    reason: (v.narration || `Tally ${v.voucherType}${v.number ? ` ${v.number}` : ''}`).slice(0, 255),
    amountPaise: fit.fitted.taxable, lines, itcClaimed: true,
  });
  await checkAgainstTally(trx, env, made.journalEntryId, vendorId, { party: total, ...want });
  return { made: 'vendor-credits', journalEntryId: made.journalEntryId!, number: made.number, note };
}

async function asMoney(trx: Trx, env: DocEnv, v: DocVoucher, placed: Placed[], kind: 'received' | 'made'): Promise<DocResult> {
  const { orgId, userId, branchId } = env.ctx;
  const parties = placed.filter((p) => p.role === 'party');
  if (parties.length !== 1) notDoc(parties.length ? 'it names more than one party' : 'it names no customer or supplier');
  const party = parties[0];
  const owed = env.accounts.get(party.accountId!)?.code;
  if (kind === 'received' && (owed !== CODE.AR || party.net >= 0)) notDoc(`${party.ledger} is not a customer paying in`);
  if (kind === 'made' && (owed !== CODE.AP || party.net <= 0)) notDoc(`${party.ledger} is not a supplier being paid`);
  const banks = placed.filter((p) => p.role === 'bank');
  if (banks.length !== 1) notDoc(banks.length ? 'it moves money through more than one bank or cash account' : 'it moves no money through a bank or cash account');
  const bankLine = banks[0];
  const charges = placed.filter((p) => p.role === 'expense' && (p.code === CODE.BANK_CHARGES || /bank\s*charge/i.test(p.ledger)));
  const tdsLines = placed.filter((p) => p.role === 'tds');
  onlyRoles(placed.filter((p) => !charges.includes(p)), ['party', 'bank', 'tds']);
  const chargesPaise = charges.reduce((t, p) => t + p.net, 0);
  if (chargesPaise < 0) notDoc('its bank charges are on the wrong side');
  const tds = tdsLines.reduce((t, p) => t + (kind === 'received' ? p.net : -p.net), 0);
  if (tds < 0) notDoc('its TDS is on the wrong side');
  const bank = env.banks.get(bankLine.accountId!)!;
  // Received: the bank has what landed, the charges went on the way. Made: the bank paid out the amount and the charges.
  const amount = kind === 'received' ? bankLine.net + chargesPaise : -bankLine.net - chargesPaise;
  if (amount <= 0) notDoc('it moves no money');
  const allocations = await settles(trx, env, kind, party.contactId!, v.billRefs ?? [], amount + tds);
  const input = {
    branchId, contactId: party.contactId!, date: v.date, mode: (bank.kind === 'cash' ? 'cash' : 'other') as 'cash' | 'other',
    amountPaise: amount, bankAccountId: bank.id, reference: v.number, tdsPaise: tds || undefined,
    bankChargesPaise: chargesPaise || undefined, allocations, fromImport: true,
    notes: [v.narration, `Tally ${v.voucherType}${v.number ? ` ${v.number}` : ''}`].filter(Boolean).join('\n'),
  };
  const made = kind === 'received' ? await receivePayment(trx, orgId, userId, input) : await makePayment(trx, orgId, userId, input);
  const got = await entryFigures(trx, orgId, made.journalEntryId, party.contactId!);
  if (got.party !== Math.abs(party.net)) notDoc(`it would settle ${rupees(got.party)}, not Tally's ${rupees(Math.abs(party.net))}`);
  return { made: kind === 'received' ? 'receipts' : 'payments', journalEntryId: made.journalEntryId, number: made.number };
}

/**
 * Raise a voucher as its document, behind a savepoint of its own. Returns what
 * was made, that it is already in the books, or why it is a journal entry
 * after all (the savepoint then has taken back everything it made).
 */
export async function voucherAsDocument(trx: Trx, env: DocEnv, v: DocVoucher, resolve: Resolver, n: number): Promise<DocResult> {
  env.lineNotes = [];
  const placed = place(env, v, resolve);
  // Money paid or received with no customer or supplier in it (rent, a cash withdrawal) is a journal entry, as in Tally.
  if ((v.baseType === 'Receipt' || v.baseType === 'Payment') && !placed.some((p) => p.role === 'party')) {
    return { journal: 'no customer or supplier in it', quiet: true };
  }
  const sp = sql.raw(`tally_doc_${n}`);
  await sql`SAVEPOINT ${sp}`.execute(trx);
  try {
    const partyLine = placed.find((p) => p.role === 'party');
    const toCustomer = partyLine ? env.accounts.get(partyLine.accountId!)?.code === CODE.AR : null;
    let r: DocResult;
    switch (v.baseType) {
      case 'Sales': r = await asSale(trx, env, v, placed, false); break;
      case 'Purchase': r = await asPurchase(trx, env, v, placed); break;
      case 'Credit Note':
        if (toCustomer === false) notDoc('it is a credit note from a supplier');
        r = await asCreditNote(trx, env, v, placed); break;
      case 'Debit Note':
        r = toCustomer ? await asSale(trx, env, v, placed, true) : await asVendorCredit(trx, env, v, placed); break;
      case 'Receipt': r = await asMoney(trx, env, v, placed, 'received'); break;
      case 'Payment': r = await asMoney(trx, env, v, placed, 'made'); break;
      default: r = { journal: 'not a document type' };
    }
    if ('journal' in r || 'already' in r) await sql`ROLLBACK TO SAVEPOINT ${sp}`.execute(trx);
    else await sql`RELEASE SAVEPOINT ${sp}`.execute(trx);
    if ('made' in r && env.lineNotes.length) return { ...r, note: [r.note, ...env.lineNotes].filter(Boolean).join('; ') };
    if ('journal' in r && env.lineNotes.length) return { ...r, journal: [r.journal, ...env.lineNotes].join('; ') };
    return r;
  } catch (err) {
    await sql`ROLLBACK TO SAVEPOINT ${sp}`.execute(trx);
    const why = err instanceof NotADocument ? err.message
      : err instanceof MasterProblem ? err.message
        : err instanceof ApiError ? `this book refused it as a document: ${err.message}` +
          // Said where the code was looked for, so it can be set at the source.
          (/no HSN or SAC code/.test(err.message) && env.fromFile && !env.lineNotes.length
            ? ' Tally\'s file gives none for it: not on the voucher\'s line, nor on the ledger or its group in the masters.' : '')
          // A number or key the book holds once, met again (MySQL 1062): the
          // statement alone failed, so after the savepoint the import goes on.
          : (err as { errno?: number; code?: string } | null)?.errno === 1062 || (err as { code?: string } | null)?.code === 'ER_DUP_ENTRY'
            ? 'a number it carries is already used by another document here'
            : null;
    if (why === null) throw err;
    return { journal: [why, ...env.lineNotes].join('; ') };
  }
}

/** The outcomes for the documents made, one per kind that has any. */
export function documentOutcomes(made: Map<DocPart, { created: number; numbers: string[]; notes: string[] }>, source: string): ImportOutcome[] {
  const out: ImportOutcome[] = [];
  for (const part of Object.keys(PART) as DocPart[]) {
    const m = made.get(part);
    if (!m?.created) continue;
    out.push({
      kind: PART[part].kind, label: `${PART[part].label} from ${source}`, rows: m.created, created: m.created, skipped: 0, errors: [],
      notes: [...m.notes],
    });
  }
  return out;
}

export type { Paise };
