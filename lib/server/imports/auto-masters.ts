import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Masters made on the way, while vouchers come in.
//
// A purchase register exported from another program (or Tally's vouchers)
// names its suppliers, stock items and expense heads, and most of them are
// not yet in this book. Making the person import vendors, items and accounts
// first, then the bills, is the step the client asked us to remove ("One
// file, vendors auto-made"). These functions find a master the way a person
// would recognise it (a party by its GSTIN first, then by name; an item by
// its name or SKU; an account by its name) and make it only when it is truly
// missing, with the same rules the master's own form applies
// (lib/validation/masters.ts), so a master made here is no weaker than one
// typed in.
//
// They run inside the caller's transaction, usually behind one savepoint per
// document (imports/run.ts). A document that fails rolls back the masters it
// made, so the in-memory index below is checked against the table on every
// hit: a row a rolled-back savepoint took away is forgotten and made again by
// the next document that needs it, never handed out as a dangling id.
//
// Problems are thrown as MasterProblem with the form's FieldProblem list; the
// caller turns them into its own row error.
// ─────────────────────────────────────────────────────────────────────────────

import type { Trx } from '../db';
import type { Paise } from '../../types';
import { toSqlFromPaise } from '../money-sql';
import { CODE } from '../ledger/chart-of-accounts';
import { GST_RATES } from '../../tax/gst';
import { contactProblems, itemProblems, unitProblem, type FieldProblem } from '../../validation/masters';
import { checkHsnCode, type HsnDigits } from '../../tax/hsn';
import { getPolicies } from '../services/org-settings';

/** One or more of the form's problems with a master that had to be made. */
export class MasterProblem extends Error {
  constructor(readonly problems: FieldProblem[]) {
    super(problems[0]?.message ?? 'This master could not be made.');
  }
}
const problem = (field: string, value: string, message: string): never => {
  throw new MasterProblem([{ field, value, message }]);
};

/** Names as people match them: case and runs of spaces do not count. */
export const masterKey = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const tidy = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

type PartyKind = 'customer' | 'vendor' | 'both';
interface PartyRow { id: number; name: string; kind: PartyKind; gstin: string | null; stateCode: string | null }
interface ItemRow { id: number; name: string; sku: string | null; kind: 'goods' | 'service' }

/** What the finders need to know about the book, read once per import. */
export interface MasterBook {
  orgId: number;
  /** The head office's state: where a party with no GSTIN and no state given is taken to be. */
  homeState: string | null;
  /** The HSN digits the book prints (Settings → Items), as the item form checks them. */
  hsnDigits: HsnDigits;
  /** GST units the book already uses (upper case). Shared with the caller, so both see a unit added. */
  units: Set<string>;
  /** HSN / SAC codes on the book's approved list. Shared with the caller in the same way. */
  hsn: Set<string>;
  /** Filled on first use. */
  cache: {
    parties?: { byName: Map<string, PartyRow>; byGstin: Map<string, PartyRow> };
    items?: Map<string, ItemRow>;
    accounts?: Map<string, { id: number; code: string; name: string }>;
    /** Expense heads made by findOrMakeExpenseAccount, by name. */
    madeAccounts?: Map<string, { id: number; code: string; name: string }>;
    /** HSN / SAC codes ensureHsnCode added in this import (a rolled-back savepoint can take one away again). */
    madeHsn?: Set<string>;
  };
}

/** Read the book's settings for the finders. Pass `units` / `hsn` to share sets the caller already keeps. */
export async function loadMasterBook(trx: Trx, orgId: number, share: { units?: Set<string>; hsn?: Set<string>; homeState?: string | null; hsnDigits?: HsnDigits } = {}): Promise<MasterBook> {
  const [home, policies, units, hsn] = await Promise.all([
    share.homeState !== undefined ? Promise.resolve(null)
      : trx.selectFrom('branches').select('state_code').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirst(),
    share.hsnDigits ? Promise.resolve(null) : getPolicies(trx, orgId),
    share.units ? Promise.resolve(null) : trx.selectFrom('items').select('uqc').distinct().where('org_id', '=', orgId).execute(),
    share.hsn ? Promise.resolve(null) : trx.selectFrom('hsn_codes').select('code').where('org_id', '=', orgId).execute(),
  ]);
  return {
    orgId,
    homeState: share.homeState !== undefined ? share.homeState : home?.state_code ?? null,
    hsnDigits: share.hsnDigits ?? (policies!.hsn.digits as HsnDigits),
    units: share.units ?? new Set(units!.map((u) => String(u.uqc).toUpperCase())),
    hsn: share.hsn ?? new Set(hsn!.map((h) => h.code)),
    cache: {},
  };
}

// ── Parties ──────────────────────────────────────────────────────────────────

async function partyIndex(trx: Trx, book: MasterBook) {
  if (!book.cache.parties) {
    const rows = await trx.selectFrom('contacts').select(['id', 'display_name', 'kind', 'gstin', 'state_code', 'is_archived'])
      .where('org_id', '=', book.orgId).orderBy('is_archived').orderBy('id').execute();
    const byName = new Map<string, PartyRow>();
    const byGstin = new Map<string, PartyRow>();
    for (const r of rows) {
      const p: PartyRow = { id: r.id, name: r.display_name, kind: r.kind as PartyKind, gstin: r.gstin?.toUpperCase() ?? null, stateCode: r.state_code };
      if (!byName.has(masterKey(p.name))) byName.set(masterKey(p.name), p);
      // A GSTIN names one live party; an archived one with it may be made again (the form allows it).
      if (p.gstin && !r.is_archived && !byGstin.has(p.gstin)) byGstin.set(p.gstin, p);
    }
    book.cache.parties = { byName, byGstin };
  }
  return book.cache.parties;
}

/** The cached party as the table has it now, or null if a rolled-back savepoint took it away. */
async function liveParty(trx: Trx, book: MasterBook, p: PartyRow | undefined): Promise<PartyRow | null> {
  if (!p) return null;
  const now = await trx.selectFrom('contacts').select(['kind']).where('id', '=', p.id).where('org_id', '=', book.orgId).executeTakeFirst();
  const idx = book.cache.parties!;
  if (!now) {
    if (idx.byName.get(masterKey(p.name))?.id === p.id) idx.byName.delete(masterKey(p.name));
    if (p.gstin && idx.byGstin.get(p.gstin)?.id === p.id) idx.byGstin.delete(p.gstin);
    return null;
  }
  p.kind = now.kind as PartyKind;
  return p;
}

export interface PartyWanted {
  name: string;
  gstin?: string | null;
  /** The two-digit GST state, for a party without a GSTIN (a GSTIN's first two digits win). */
  stateCode?: string | null;
  address?: string | null;
  city?: string | null;
  pincode?: string | null;
  email?: string | null;
  phone?: string | null;
}
export interface PartyFound {
  id: number;
  name: string;
  kind: PartyKind;
  gstin: string | null;
  /** Made now, by this call. */
  made: boolean;
  /** Was a customer only (or a vendor only) and is now both. */
  widened: boolean;
}

/**
 * The party a name (and GSTIN) means, as findOrMakeParty finds it, without
 * making or widening anything: null when it is not in the books.
 */
export async function findParty(trx: Trx, book: MasterBook, name: string, gstin?: string | null): Promise<Omit<PartyFound, 'made' | 'widened'> | null> {
  const idx = await partyIndex(trx, book);
  const g = tidy(gstin).toUpperCase().replace(/\s/g, '') || null;
  const hit = (g ? await liveParty(trx, book, idx.byGstin.get(g)) : null) ?? await liveParty(trx, book, idx.byName.get(masterKey(tidy(name))));
  return hit ? { id: hit.id, name: hit.name, kind: hit.kind, gstin: hit.gstin } : null;
}

/**
 * The party a document names: by GSTIN first (the same registration under
 * another name is the same supplier: "ABC Traders" and "ABC Traders Pvt Ltd"),
 * then by name, and made when it is in neither. A customer named as a vendor
 * (or the other way) becomes both, as the PDF import does, since one business
 * often buys from and sells to the same party.
 */
export async function findOrMakeParty(trx: Trx, book: MasterBook, want: 'customer' | 'vendor', p: PartyWanted): Promise<PartyFound> {
  const name = tidy(p.name) || problem('Name', '', `The ${want}'s name is missing.`);
  const gstin = tidy(p.gstin).toUpperCase().replace(/\s/g, '') || null;
  if (gstin) {
    // Shape and check digit, as the contact form checks them: a mistyped
    // GSTIN would make a second supplier and send the credit to nobody in GSTR-2B.
    const bad = contactProblems({ gstin, gstTreatment: 'registered' }).filter((x) => x.field === 'GSTIN');
    if (bad.length) throw new MasterProblem(bad);
  }
  const idx = await partyIndex(trx, book);
  let hit = gstin ? await liveParty(trx, book, idx.byGstin.get(gstin)) : null;
  if (!hit) {
    const named = await liveParty(trx, book, idx.byName.get(masterKey(name)));
    if (named && gstin && named.gstin && named.gstin !== gstin) {
      problem('GSTIN', gstin, `${named.name} is in your books with GSTIN ${named.gstin}, not ${gstin}. Correct the GSTIN, or give this supplier's registration its own name.`);
    }
    hit = named;
  }
  if (hit) {
    let widened = false;
    if (hit.kind !== want && hit.kind !== 'both') {
      await trx.updateTable('contacts').set({ kind: 'both' }).where('id', '=', hit.id).where('org_id', '=', book.orgId).execute();
      hit.kind = 'both';
      widened = true;
    }
    return { id: hit.id, name: hit.name, kind: hit.kind, gstin: hit.gstin, made: false, widened };
  }

  // No GSTIN and no state: an unregistered party with no address on record is
  // in the buyer's own state (IGST Act s.10(1)(d) and s.12(2)(b)), as Zoho
  // assumes too; its first bill shows CGST and SGST, so a wrong guess shows.
  const stateCode = gstin ? gstin.slice(0, 2) : tidy(p.stateCode) || book.homeState
    || problem('State', '', `Give ${name}'s GSTIN or state, so its bills charge the right tax.`);
  const pan = gstin && /^\d{2}[A-Z]{5}\d{4}[A-Z]/.test(gstin) ? gstin.slice(2, 12) : null;
  const probs = contactProblems({
    gstin, pan, gstTreatment: gstin ? 'registered' : 'unregistered', stateCode, country: 'IN',
    email: tidy(p.email) || null, phone: tidy(p.phone) || null, pincode: tidy(p.pincode) || null,
  });
  if (probs.length) throw new MasterProblem(probs);
  const id = Number((await trx.insertInto('contacts').values({
    org_id: book.orgId, kind: want, display_name: name.slice(0, 200), gstin, pan, state_code: stateCode,
    // A GSTIN alone does not say composition or SEZ; regular is what most
    // registrations are, and what Zoho picks too. The vendor's page can change it.
    gst_treatment: gstin ? 'registered' : 'unregistered',
    email: tidy(p.email) || null, phone: tidy(p.phone) || null,
    billing_address: tidy(p.address) || null, billing_city: tidy(p.city) || null, billing_pincode: tidy(p.pincode) || null,
  }).executeTakeFirstOrThrow()).insertId);
  const row: PartyRow = { id, name, kind: want, gstin, stateCode };
  idx.byName.set(masterKey(name), row);
  if (gstin) idx.byGstin.set(gstin, row);
  return { id, name, kind: want, gstin, made: true, widened: false };
}

// ── HSN codes and items ──────────────────────────────────────────────────────

/** An HSN or SAC code not yet on the approved list is checked as the item form checks it, and added. */
export async function ensureHsnCode(trx: Trx, book: MasterBook, code: string | null, gstRatePct: number | null, description: string, kind: 'goods' | 'service' | null = null) {
  if (!code) return;
  // lib/tax/hsn.ts: digits only, a length the tariff uses, at least the digits
  // the book prints (Rule 46 and notification 78/2020), a SAC on a service.
  const check = checkHsnCode(code, { digits: book.hsnDigits, kind });
  if (!check.ok) problem('HSN/SAC', code, check.problem ?? `${code} is not an HSN or SAC code.`);
  const made = (book.cache.madeHsn ??= new Set());
  if (book.hsn.has(code)) {
    // On the list before this import, or added by an earlier document of it whose savepoint stood.
    if (!made.has(code)) return;
    if (await trx.selectFrom('hsn_codes').select('id').where('org_id', '=', book.orgId).where('code', '=', code).executeTakeFirst()) return;
    book.hsn.delete(code);
    made.delete(code);
  }
  await trx.insertInto('hsn_codes').values({
    org_id: book.orgId, code, kind: code.startsWith('99') ? 'sac' : 'hsn',
    description: description.slice(0, 300) || code, gst_rate_pct: gstRatePct ?? 18, is_active: 1,
  }).execute();
  book.hsn.add(code);
  made.add(code);
}

async function itemIndex(trx: Trx, book: MasterBook) {
  if (!book.cache.items) {
    const rows = await trx.selectFrom('items').select(['id', 'name', 'sku', 'kind']).where('org_id', '=', book.orgId).orderBy('is_archived').orderBy('id').execute();
    const m = new Map<string, ItemRow>();
    for (const r of rows) {
      const it: ItemRow = { id: r.id, name: r.name, sku: r.sku, kind: r.kind as 'goods' | 'service' };
      if (!m.has(masterKey(r.name))) m.set(masterKey(r.name), it);
      if (r.sku && !m.has(masterKey(r.sku))) m.set(masterKey(r.sku), it);
    }
    book.cache.items = m;
  }
  return book.cache.items;
}

async function headId(trx: Trx, book: MasterBook, code: string) {
  if (!book.cache.accounts) {
    const rows = await trx.selectFrom('accounts').select(['id', 'code', 'name']).where('org_id', '=', book.orgId).execute();
    book.cache.accounts = new Map(rows.map((a) => [a.code, a]));
  }
  return book.cache.accounts.get(code)?.id ?? null;
}

export interface ItemWanted {
  name: string;
  sku?: string | null;
  /** Left out: a SAC (HSN starting 99) makes a service, anything else goods. */
  kind?: 'goods' | 'service' | null;
  hsnSac?: string | null;
  unit?: string | null;
  gstRatePct?: number | null;
  purchasePricePaise?: Paise | null;
  salePricePaise?: Paise | null;
  description?: string | null;
  /** Left out: goods track stock, services do not (as the item import does). */
  trackStock?: boolean | null;
}
export interface ItemFound { id: number; name: string; kind: 'goods' | 'service'; made: boolean }

/** The item a line names, by name or SKU; made, with the item form's rules, when it is in neither. */
export async function findOrMakeItem(trx: Trx, book: MasterBook, it: ItemWanted): Promise<ItemFound> {
  const name = tidy(it.name) || problem('Item', '', 'The item name is missing.');
  const idx = await itemIndex(trx, book);
  for (const k of [masterKey(name), ...(tidy(it.sku) ? [masterKey(tidy(it.sku))] : [])]) {
    const hit = idx.get(k);
    if (!hit) continue;
    const alive = await trx.selectFrom('items').select('id').where('id', '=', hit.id).where('org_id', '=', book.orgId).executeTakeFirst();
    if (alive) return { id: hit.id, name: hit.name, kind: hit.kind, made: false };
    idx.delete(k);
  }

  const hsn = tidy(it.hsnSac).replace(/\s/g, '') || null;
  // Chapter 99 of the tariff is services (the SAC list): a code there makes a service.
  const kind = it.kind ?? (hsn?.startsWith('99') ? 'service' : 'goods');
  const rate = it.gstRatePct ?? 18;
  const probs = itemProblems(
    { kind, hsnSac: hsn, gstRatePct: rate, unit: tidy(it.unit) || null, salePricePaise: it.salePricePaise ?? null, purchasePricePaise: it.purchasePricePaise ?? null },
    { hsnDigits: book.hsnDigits, knownUnits: book.units, gstRates: GST_RATES },
  );
  if (probs.length) throw new MasterProblem(probs);
  await ensureHsnCode(trx, book, hsn, rate, name, kind);
  const unit = unitProblem(tidy(it.unit) || null, book.units).unit ?? (kind === 'service' ? 'OTH' : 'NOS');
  const sku = tidy(it.sku) || null;
  const id = Number((await trx.insertInto('items').values({
    org_id: book.orgId, kind, name: name.slice(0, 200), sku, hsn_sac: hsn, uqc: unit,
    sale_price: toSqlFromPaise(it.salePricePaise ?? 0), purchase_price: toSqlFromPaise(it.purchasePricePaise ?? 0),
    gst_rate_pct: rate, track_inventory: (it.trackStock ?? kind === 'goods') ? 1 : 0,
    description: tidy(it.description) || null,
    // The heads an item made by hand gets: Sales (Service Income for a
    // service) and Purchases.
    sale_account_id: await headId(trx, book, kind === 'service' ? CODE.SERVICE_INCOME : CODE.SALES),
    purchase_account_id: await headId(trx, book, CODE.PURCHASES),
    created_source: 'import',
  }).executeTakeFirstOrThrow()).insertId);
  const row: ItemRow = { id, name, sku, kind };
  idx.set(masterKey(name), row);
  if (sku) idx.set(masterKey(sku), row);
  book.units.add(unit);
  return { id, name, kind, made: true };
}

// ── Accounts ─────────────────────────────────────────────────────────────────

/**
 * An expense head by name, made when the chart does not have it, for a
 * ledger a voucher debits ("Staff Welfare", "Printing & Stationery"). An
 * account already in the chart with that name (case and spaces aside) is
 * used as it is, whatever its type. A new one takes the first free code from
 * 7000 up, the block the Tally import also uses for ledgers it brings in, so
 * heads made from other programs sit together, after the standard 5xxx–6xxx
 * expenses and clear of the codes the posting rules use.
 */
export async function findOrMakeExpenseAccount(trx: Trx, book: MasterBook, name: string, description?: string | null): Promise<{ id: number; code: string; name: string; made: boolean }> {
  const n = tidy(name) || problem('Account', '', 'The account name is missing.');
  if (n.length > 150) problem('Account', n, `"${n.slice(0, 40)}…" is too long for an account name (150 characters at most).`);
  const made = (book.cache.madeAccounts ??= new Map());
  const k = masterKey(n);
  const earlier = made.get(k);
  if (earlier) {
    // Made by an earlier document of this import, unless its savepoint was rolled back.
    if (await trx.selectFrom('accounts').select('id').where('id', '=', earlier.id).where('org_id', '=', book.orgId).executeTakeFirst()) return { ...earlier, made: false };
    made.delete(k);
  }
  const there = (await trx.selectFrom('accounts').select(['id', 'code', 'name']).where('org_id', '=', book.orgId).execute())
    .find((a) => masterKey(a.name) === k);
  if (there) return { ...there, made: false };
  const used = new Set((await trx.selectFrom('accounts').select('code').where('org_id', '=', book.orgId).execute()).map((a) => a.code));
  let c = 7000;
  while (used.has(String(c))) c++;
  const code = String(c);
  const id = Number((await trx.insertInto('accounts').values({
    org_id: book.orgId, code, name: n, type: 'expense', subtype: null, description: description ?? null,
  }).executeTakeFirstOrThrow()).insertId);
  book.cache.accounts?.set(code, { id, code, name: n });
  made.set(k, { id, code, name: n });
  return { id, code, name: n, made: true };
}
/** The first name this had: the same finder (a head of that name already there is used, not made twice). */
export const makeExpenseAccount = findOrMakeExpenseAccount;

/**
 * The GST or TDS ledger a Tally-style name means ("Input CGST", "CGST Input
 * 9%", "IGST @18%", "TDS Payable", "TDS on Contract 194C"), or null for any
 * other name. Input tax is named so ("input", "ITC", "credit", "receivable")
 * or, in a voucher, is the side that is debited; output tax the side
 * credited. TDS a voucher credits is tax this business withheld and owes the
 * government (TDS Payable); TDS it debits was withheld from its own receipts
 * (TDS Receivable). The same reading as the Tally ledger import.
 */
export function taxLedgerCode(name: string, side: 'debit' | 'credit'): string | null {
  const n = name.toLowerCase();
  const looks = /\b(c|s|ut|i)gst\b|\bcess\b|\btds\b|\btcs\b|integrated tax|central tax|state tax|union territory tax/.test(n);
  if (!looks) return null;
  const input = /input|\bitc\b|credit|receivable/.test(n) || (!/output|payable/.test(n) && side === 'debit');
  if (/\btds\b/.test(n)) return /receivable/.test(n) || (!/payable/.test(n) && side === 'debit') ? CODE.TDS_RECEIVABLE : CODE.TDS_PAYABLE;
  if (/\btcs\b/.test(n)) return /receivable/.test(n) || (!/payable/.test(n) && side === 'debit') ? CODE.TCS_RECEIVABLE : CODE.TCS_PAYABLE;
  // A whole word: "Computer Accessories" or "Processing Charges" is not cess.
  if (/\bcess\b/.test(n)) return input ? CODE.ITC_CESS : CODE.GST_CESS;
  if (/\bcgst\b|central tax/.test(n)) return input ? CODE.ITC_CGST : CODE.GST_CGST;
  if (/\b(s|ut)gst\b|state tax|union territory tax/.test(n)) return input ? CODE.ITC_SGST : CODE.GST_SGST;
  if (/\bigst\b|integrated tax/.test(n)) return input ? CODE.ITC_IGST : CODE.GST_IGST;
  return null;
}
