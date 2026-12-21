import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Moving a company across from Tally.
//
// Two sources give the same thing: the XML files TallyPrime writes (Export →
// Masters, and Export → Transactions for the vouchers), or a company the
// connector has already mirrored. Either way the ledgers, groups and stock
// items become this book's masters and openings:
//
//   Sundry Debtors / Creditors   customers and vendors, with their unpaid
//                                bills (bill by bill when Tally kept them so)
//   Bank Accounts, Cash-in-Hand  bank and cash accounts, with their balances
//   Duties & Taxes               the GST and TDS ledgers this book already has
//   everything else              ledger accounts, with their balances
//   stock items                  items, with opening quantity and value
//
// Tally writes a debit as a negative number. Here, as everywhere in this app,
// a debit is positive.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { CODE } from '../ledger/chart-of-accounts';
import { postEntry } from '../ledger/posting';
import { createBankAccount } from '../services/banking';
import { booksStartDate } from '../services/opening-balances';
import { getPolicies } from '../services/org-settings';
import { checkHsnCode, type HsnDigits } from '../../tax/hsn';
import { runImport, type ImportContext, type ImportOutcome, type Row } from './run';
import {
  docEnv, documentOutcomes, keptLedgerGst, DOCUMENT_TYPES, prepareMasters, voucherAsDocument,
  type DocEnv, type DocPart, type DocVoucher, type LedgerGroup, type Resolved, type Resolver,
} from './tally-documents';

import {
  chainSays, ledgerGstChain, parseTallyMastersXml, NON_ACCOUNTING_TYPES, postsToBooks,
  type TallyMasters, type TallyFileVoucher,
} from '../../tally/xml';

export type { TallyLedger, TallyStockItem, TallyMasters } from '../../tally/xml';
export { parseTallyMastersXml };

/** A company the connector has mirrored, at the end of the period it last read. */
export async function connectedCompanyMasters(ex: Executor, orgId: number, companyId: number): Promise<TallyMasters> {
  const company = await ex.selectFrom('tally_companies').select(['id'])
    .where('id', '=', companyId).where('org_id', '=', orgId).executeTakeFirst();
  if (!company) throw new Error('That Tally company is not connected to this book.');
  const [groups, ledgers, items] = await Promise.all([
    ex.selectFrom('tally_groups').select(['name', 'parent']).where('company_id', '=', companyId).execute(),
    ex.selectFrom('tally_ledgers').select(['name', 'parent', 'closing_paise', 'gstin', 'state_name']).where('company_id', '=', companyId).execute(),
    ex.selectFrom('tally_stock_items').select(['name', 'unit', 'hsn', 'closing_qty', 'closing_value_paise']).where('company_id', '=', companyId).execute(),
  ]);
  return {
    groups: new Map(groups.map((g) => [g.name, g.parent ?? ''])),
    ledgers: ledgers.map((l) => ({
      name: l.name, parent: l.parent, balancePaise: Number(l.closing_paise), gstin: l.gstin, pan: null,
      stateName: l.state_name, email: null, phone: null, address: null, pincode: null, creditDays: null, bills: [],
    })),
    stockItems: items.map((s) => ({
      name: s.name, unit: s.unit, hsn: s.hsn, gstRatePct: null,
      qty: Math.abs(Number(s.closing_qty)), valuePaise: Math.abs(Number(s.closing_value_paise)),
    })),
    voucherTypes: new Map(),
  };
}

// ── Mapping Tally's groups onto this book ────────────────────────────────────

type Kind = 'debtor' | 'creditor' | 'bank' | 'cash' | 'tax' | 'stock' | 'pl' | 'account';
const RESERVED: Record<string, { kind: Kind; type: 'asset' | 'liability' | 'equity' | 'income' | 'expense'; subtype?: string }> = {
  'sundry debtors': { kind: 'debtor', type: 'asset' },
  'sundry creditors': { kind: 'creditor', type: 'liability' },
  'bank accounts': { kind: 'bank', type: 'asset' },
  'cash-in-hand': { kind: 'cash', type: 'asset' },
  'duties & taxes': { kind: 'tax', type: 'liability', subtype: 'tax' },
  'stock-in-hand': { kind: 'stock', type: 'asset' },
  'bank od a/c': { kind: 'account', type: 'liability', subtype: 'bank_od' },
  'capital account': { kind: 'account', type: 'equity' },
  'reserves & surplus': { kind: 'account', type: 'equity' },
  'loans (liability)': { kind: 'account', type: 'liability', subtype: 'loan' },
  'secured loans': { kind: 'account', type: 'liability', subtype: 'loan' },
  'unsecured loans': { kind: 'account', type: 'liability', subtype: 'loan' },
  'current liabilities': { kind: 'account', type: 'liability' },
  'provisions': { kind: 'account', type: 'liability', subtype: 'provision' },
  'suspense a/c': { kind: 'account', type: 'liability', subtype: 'suspense' },
  'branch / divisions': { kind: 'account', type: 'liability', subtype: 'branch' },
  'current assets': { kind: 'account', type: 'asset' },
  'deposits (asset)': { kind: 'account', type: 'asset', subtype: 'deposit' },
  'loans & advances (asset)': { kind: 'account', type: 'asset', subtype: 'advance' },
  'fixed assets': { kind: 'account', type: 'asset', subtype: 'fixed_asset' },
  'investments': { kind: 'account', type: 'asset', subtype: 'investment' },
  'misc. expenses (asset)': { kind: 'account', type: 'asset', subtype: 'misc_expense' },
  'sales accounts': { kind: 'account', type: 'income' },
  'direct incomes': { kind: 'account', type: 'income' },
  'indirect incomes': { kind: 'account', type: 'income' },
  'purchase accounts': { kind: 'account', type: 'expense' },
  'direct expenses': { kind: 'account', type: 'expense' },
  'indirect expenses': { kind: 'account', type: 'expense' },
};

function primaryOf(groups: Map<string, string>, parent: string) {
  let g = parent;
  for (let i = 0; i < 30 && g; i++) {
    const hit = RESERVED[g.toLowerCase()];
    if (hit) return hit;
    g = groups.get(g) ?? '';
  }
  return null;
}

/** GST and TDS ledgers go to the ones this book already posts to. */
function taxCode(name: string, balancePaise: Paise): string | null {
  const n = name.toLowerCase();
  const input = /input|itc|credit|receivable/.test(n) || balancePaise > 0;
  if (/\bcess\b/.test(n)) return input ? CODE.ITC_CESS : CODE.GST_CESS;
  if (/cgst|central/.test(n)) return input ? CODE.ITC_CGST : CODE.GST_CGST;
  if (/sgst|utgst|state/.test(n)) return input ? CODE.ITC_SGST : CODE.GST_SGST;
  if (/igst|integrated/.test(n)) return input ? CODE.ITC_IGST : CODE.GST_IGST;
  if (/tcs/.test(n)) return balancePaise > 0 ? CODE.TCS_RECEIVABLE : CODE.TCS_PAYABLE;
  if (/tds/.test(n)) return balancePaise > 0 ? CODE.TDS_RECEIVABLE : CODE.TDS_PAYABLE;
  return null;
}

const UNITS: Record<string, string> = {
  nos: 'NOS', no: 'NOS', pcs: 'PCS', pc: 'PCS', kgs: 'KGS', kg: 'KGS', ltr: 'LTR', ltrs: 'LTR', mtr: 'MTR', mtrs: 'MTR',
  box: 'BOX', set: 'SET', sets: 'SET', pair: 'PRS', prs: 'PRS', bag: 'BAG', btl: 'BTL', dozen: 'DOZ', doz: 'DOZ',
  gms: 'GMS', gm: 'GMS', tonne: 'TON', ton: 'TON', sqm: 'SQM', sqft: 'SQF', roll: 'ROL', unit: 'UNT', units: 'UNT',
};

const dayBefore = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * Bring a Tally company in: masters first, then openings, in one transaction
 * of the caller's. Returns one outcome per part.
 */
export async function importTally(trx: Trx, ctx: ImportContext, masters: TallyMasters, source = 'Tally'): Promise<ImportOutcome[]> {
  const start = (await booksStartDate(trx, ctx.orgId)).date;
  const lastDay = dayBefore(start);
  const notes: string[] = [];
  // Tally does not always hold a party's state. Without a GSTIN to read it
  // from, the company's own state is the safer guess: it is where most of a
  // business's parties are, and a wrong guess shows on the first invoice.
  const home = (await trx.selectFrom('branches').select('state_code')
    .where('org_id', '=', ctx.orgId).orderBy('is_primary', 'desc').executeTakeFirst())?.state_code ?? null;
  const guessed: string[] = [];

  const contacts: Row[] = [];
  const openingBills: Row[] = [];
  const accountRows: Row[] = [];
  const ledgerOpenings = new Map<string, Paise>();
  const banks: { name: string; kind: 'bank' | 'cash'; balancePaise: Paise }[] = [];

  const existing = await trx.selectFrom('accounts').select(['code', 'name']).where('org_id', '=', ctx.orgId).execute();
  const used = new Set(existing.map((a) => a.code));
  const byName = new Map(existing.map((a) => [a.name.toLowerCase(), a.code]));
  const nextCode: Record<string, number> = { asset: 1700, liability: 2700, equity: 3700, income: 4700, expense: 7000 };
  const freshCode = (type: string) => {
    while (used.has(String(nextCode[type]))) nextCode[type]++;
    const c = String(nextCode[type]++);
    used.add(c);
    return c;
  };
  let capitalTaken = false;

  for (const l of masters.ledgers) {
    if (l.name.toLowerCase() === 'profit & loss a/c') {
      if (l.balancePaise) ledgerOpenings.set(CODE.RETAINED, (ledgerOpenings.get(CODE.RETAINED) ?? 0) + l.balancePaise);
      continue;
    }
    const p = primaryOf(masters.groups, l.parent);
    if (!p) {
      notes.push(`${l.name}: its group "${l.parent}" does not lead to a Tally primary group, so it was left out.`);
      continue;
    }
    if (p.kind === 'debtor' || p.kind === 'creditor') {
      const want = p.kind === 'debtor' ? 'customer' : 'vendor';
      if (!l.stateName && !l.gstin && home) guessed.push(l.name);
      contacts.push({
        type: want, name: l.name, gstin: l.gstin, pan: l.pan, state: l.stateName ?? (l.gstin ? null : home),
        email: l.email, phone: l.phone,
        address: l.address, pincode: l.pincode, credit_days: l.creditDays,
      });
      // What they owe us is a debit; what we owe them, a credit.
      const sign = p.kind === 'debtor' ? 1 : -1;
      const bills = l.bills.length ? l.bills : l.balancePaise ? [{ ref: 'Opening balance', date: lastDay, amountPaise: l.balancePaise, creditDays: 0 }] : [];
      for (const b of bills) {
        const owed = sign * b.amountPaise;
        if (owed <= 0) {
          notes.push(`${l.name}, ${b.ref}: ${p.kind === 'debtor' ? 'a credit balance (an advance from the customer)' : 'a debit balance (an advance to the vendor)'} of ₹${(Math.abs(owed) / 100).toFixed(2)} was not brought in; enter it as an advance.`);
          continue;
        }
        const billDate = b.date && b.date < start ? b.date : lastDay;
        openingBills.push({
          type: p.kind === 'debtor' ? 'receivable' : 'payable', party: l.name, bill_no: b.ref,
          bill_date: billDate, due_date: addDays(billDate, b.creditDays ?? l.creditDays ?? 0), amount: (owed / 100).toFixed(2),
        });
      }
      continue;
    }
    if (p.kind === 'bank' || p.kind === 'cash') {
      banks.push({ name: l.name, kind: p.kind, balancePaise: l.balancePaise });
      continue;
    }
    if (p.kind === 'stock') {
      notes.push(`${l.name}: opening stock comes from the stock items, not this ledger.`);
      continue;
    }
    // A ledger this book already has, by its tax role or its name.
    let code = p.kind === 'tax' ? taxCode(l.name, l.balancePaise) : null;
    code ??= byName.get(l.name.toLowerCase()) ?? null;
    if (!code && p.type === 'equity' && !capitalTaken && /capital/i.test(l.parent + l.name)) {
      code = CODE.CAPITAL;
      capitalTaken = true;
    }
    if (!code) {
      code = freshCode(p.type);
      accountRows.push({ code, name: l.name, type: p.type, subtype: p.subtype ?? null, description: l.note ?? `From ${source}, under ${l.parent}` });
      byName.set(l.name.toLowerCase(), code);
    }
    if (l.balancePaise) ledgerOpenings.set(code, (ledgerOpenings.get(code) ?? 0) + l.balancePaise);
  }

  // A code a stock item takes from its stock group, that this book cannot print
  // (Settings → Items digits), is left off rather than stop the import: before
  // group codes were read, the item came in without one.
  const digits = (await getPolicies(trx, ctx.orgId)).hsn.digits as HsnDigits;
  const leftOff: string[] = [];
  const codeOf = (s: TallyMasters['stockItems'][number]) => {
    if (!s.hsn || !/^\d{4,8}$/.test(s.hsn)) return null;
    if (s.hsnInherited && !checkHsnCode(s.hsn, { digits }).ok) { leftOff.push(`${s.name} (${s.hsn})`); return null; }
    return s.hsn;
  };
  const items: Row[] = masters.stockItems.map((s) => ({
    name: s.name, kind: s.kind ?? 'goods', hsn_sac: codeOf(s),
    unit: s.unit ? (UNITS[s.unit.toLowerCase().replace(/[^a-z]/g, '')] ?? 'OTH') : 'NOS',
    gst_rate: s.gstRatePct, track_stock: s.kind === 'service' ? 'no' : 'yes',
    sale_price: s.salePricePaise ? (s.salePricePaise / 100).toFixed(2) : null,
    purchase_price: s.purchasePricePaise ? (s.purchasePricePaise / 100).toFixed(2) : null,
    opening_qty: s.kind === 'service' ? null : s.qty || null,
    opening_rate: s.kind !== 'service' && s.qty ? (s.valuePaise / s.qty / 100).toFixed(4) : null,
  }));

  const outcomes: ImportOutcome[] = [];
  outcomes.push(await runImport(trx, ctx, 'contacts', contacts));
  outcomes.push(await runImport(trx, ctx, 'accounts', accountRows));
  outcomes.push(await runImport(trx, ctx, 'items', items));

  // Bank and cash accounts carry their own opening, set on the account.
  const bankOut: ImportOutcome = { kind: 'accounts', label: 'Bank and cash accounts', rows: banks.length, created: 0, skipped: 0, errors: [], notes: [] };
  const known = new Set((await trx.selectFrom('bank_accounts').select('name').where('org_id', '=', ctx.orgId).execute()).map((b) => b.name.toLowerCase()));
  for (const b of banks) {
    if (known.has(b.name.toLowerCase())) { bankOut.skipped++; continue; }
    try {
      await createBankAccount(trx, ctx.orgId, ctx.userId, {
        kind: b.kind, name: b.name, openingBalancePaise: b.balancePaise, openingDate: start,
      });
      bankOut.created++;
    } catch (err) {
      bankOut.errors.push({ row: 0, message: `${b.name}: ${(err as Error).message}` });
    }
  }
  outcomes.push(bankOut);

  outcomes.push(await runImport(trx, ctx, 'opening-bills', openingBills));
  outcomes.push(await runImport(trx, ctx, 'opening-ledger', [...ledgerOpenings].map(([code, net]) => ({
    account_code: code, debit: net > 0 ? (net / 100).toFixed(2) : '', credit: net < 0 ? (-net / 100).toFixed(2) : '',
  }))));
  if (guessed.length) {
    notes.unshift(`${guessed.length} part${guessed.length === 1 ? 'y has' : 'ies have'} no state or GSTIN in Tally and were placed in your own state: ${guessed.slice(0, 5).join(', ')}${guessed.length > 5 ? '…' : ''}. Check them before invoicing.`);
  }
  if (leftOff.length) {
    notes.push(`${leftOff.length} stock item${leftOff.length === 1 ? '' : 's'} came in without the HSN ${leftOff.length === 1 ? 'its' : 'their'} stock group gives in Tally, as this book cannot print that code (Settings → Items asks for ${digits} digits): ${listed(leftOff)}. Give ${leftOff.length === 1 ? 'it' : 'them'} the full code in Items.`);
  }
  const coded = await keepLedgerGst(trx, ctx.orgId, masters);
  if (coded) notes.push(`${coded} ledger${coded === 1 ? ' has' : 's have'} an HSN/SAC or GST rate in Tally (${coded === 1 ? 'its own or its' : 'their own or their'} group's): kept, so vouchers under ${coded === 1 ? 'it' : 'them'} with no stock line carry it, now or in a later import.`);
  outcomes[0].notes.push(...notes);
  return outcomes;
}

/**
 * What a masters file gives each ledger for GST, its own HSN/SAC and rate or
 * its group's, kept so vouchers brought in later find their codes (migration
 * 140), under the ledger's name in lower case. Each level is replaced only by
 * what the file says of it: the ledger's own details when Tally wrote them
 * (even empty), its groups' when the file has its group. So a file of a few
 * ledgers, or a report (which says nothing of GST), keeps what was known.
 * Returns how many ledgers the file leaves with details.
 */
async function keepLedgerGst(trx: Trx, orgId: number, masters: TallyMasters): Promise<number> {
  // Only Tally's own masters export says anything of GST: the connector's
  // mirror and a Trial Balance bring groups and ledgers but no GST details,
  // and change nothing kept.
  const saysGst = masters.ledgers.some((l) => l.gst !== undefined) || !!masters.groupGst?.size;
  if (!saysGst) return 0;
  const groupsInFile = (l: TallyMasters['ledgers'][number]) => !!l.parent && masters.groups.has(l.parent);
  const said = masters.ledgers.filter((l) => l.gst !== undefined || groupsInFile(l));
  const name = (l: { name: string }) => l.name.toLowerCase().slice(0, 200);
  const before = await keptLedgerGst(trx, orgId);
  const rows: { org_id: number; ledger_name: string; details: string }[] = [];
  const cleared: string[] = [];
  for (const l of said) {
    const kept = before.get(name(l)) ?? [];
    const chain = [l.gst ?? kept[0] ?? [], ...(groupsInFile(l) ? ledgerGstChain(masters, l).slice(1) : kept.slice(1))];
    if (chainSays(chain)) rows.push({ org_id: orgId, ledger_name: name(l), details: JSON.stringify(chain) });
    else if (before.has(name(l))) cleared.push(name(l));
  }
  try {
    for (let i = 0; i < rows.length; i += 200) {
      await trx.insertInto('tally_ledger_gst').values(rows.slice(i, i + 200))
        .onDuplicateKeyUpdate({ details: sql`VALUES(details)` }).execute();
    }
    for (let i = 0; i < cleared.length; i += 200) {
      await trx.deleteFrom('tally_ledger_gst').where('org_id', '=', orgId).where('ledger_name', 'in', cleared.slice(i, i + 200)).execute();
    }
  } catch (err) {
    // A database not yet migrated (MySQL 1146): the masters still come in.
    if ((err as { errno?: number } | null)?.errno === 1146) return 0;
    throw err;
  }
  return rows.length;
}

// ── Vouchers ─────────────────────────────────────────────────────────────────
//
// Once the masters are across, the company's day-to-day can follow: every
// voucher the connector has mirrored, from the day these books start, posted
// here as a journal entry with its Tally type, number and narration. Each
// ledger resolves the way the masters did — a party to Receivables or
// Payables against that customer or vendor, a bank or cash ledger to its
// account, a GST or TDS ledger to the one this book posts to, anything else
// to the account of the same name. A voucher with a ledger that resolves to
// nothing is left out and named, never guessed at.
//
// They are journal entries, not invoices: they reach every statement and the
// ledgers, but not the GST returns, which are filed from documents raised in
// this book. Bring vouchers across for periods whose returns Tally filed.

/** One voucher, in the shape both sources give: lines debit-positive, in paise. */
type PostableVoucher = DocVoucher;

/**
 * Vouchers as documents (tally-documents.ts): the book's state for raising
 * them, and which Tally group a ledger is under, when the masters say.
 */
interface AsDocuments {
  env: DocEnv;
  partyGroup: (ledger: string) => LedgerGroup;
}

/** Whether vouchers come in as invoices, bills, notes and payments, or all as journal entries. */
export interface VoucherImportOptions { asDocuments?: boolean }

/** A file is not a connected company: its vouchers are kept apart from any connector's under this id. */
export const FILE_COMPANY_ID = 0;
/** QuickBooks files: their transactions are kept apart from Tally's under this id (the table predates QuickBooks). */
export const QUICKBOOKS_COMPANY_ID = -1;

const SALES_SIDE = /^(Sales|Credit Note|Receipt)$/;
const PURCHASE_SIDE = /^(Purchase|Debit Note|Payment)$/;

/** What this book already holds, to name a Tally ledger's account from. */
async function bookIndex(trx: Trx, orgId: number) {
  const [accounts, contacts, banks] = await Promise.all([
    trx.selectFrom('accounts').select(['id', 'code', 'name']).where('org_id', '=', orgId).execute(),
    trx.selectFrom('contacts').select(['id', 'display_name', 'kind']).where('org_id', '=', orgId).execute(),
    trx.selectFrom('bank_accounts').select(['name', 'kind', 'ledger_account_id']).where('org_id', '=', orgId).execute(),
  ]);
  return {
    byCode: new Map(accounts.map((a) => [a.code, a.id])),
    byName: new Map(accounts.map((a) => [a.name.toLowerCase(), a.id])),
    contactBy: new Map(contacts.map((c) => [c.display_name.toLowerCase(), { id: c.id, kind: c.kind }])),
    bankBy: withTallyCash(banks),
  };
}

/**
 * Bank and cash accounts by name, and Tally's own "Cash" ledger: every Tally
 * company starts with one, under Cash-in-Hand, and a book here calls its till
 * "Cash in Hand". With one cash account and none named Cash, that is the one
 * Tally means, as the masters import takes it.
 */
function withTallyCash(banks: { name: string; kind: string; ledger_account_id: number }[]) {
  const by = new Map(banks.map((b) => [b.name.toLowerCase(), b.ledger_account_id]));
  const tills = banks.filter((b) => b.kind === 'cash');
  if (!by.has('cash') && tills.length === 1) by.set('cash', tills[0].ledger_account_id);
  return by;
}

/**
 * Post vouchers, each once: as the document it is where it can be one (and
 * `docs` is given), else as a journal entry. A voucher with a ledger that
 * names no account here is left out and named, never guessed at; one dated
 * before the books start is in the opening balances already.
 */
async function postVouchers(
  trx: Trx, ctx: ImportContext, companyId: number, start: string, vouchers: PostableVoucher[],
  resolve: Resolver, source = 'Tally', docs: AsDocuments | null = null,
): Promise<ImportOutcome[]> {
  const out: ImportOutcome = { kind: 'journals', ...(docs ? { label: `Journal entries from ${source}` } : {}), rows: 0, created: 0, skipped: 0, errors: [], notes: [] };
  const done = await trx.selectFrom('tally_voucher_imports').select('guid')
    .where('org_id', '=', ctx.orgId).where('company_id', '=', companyId).execute();
  const imported = new Set(done.map((d) => d.guid));
  const unresolved = new Set<string>();
  const made = new Map<DocPart, { created: number; numbers: string[]; notes: string[] }>();
  const asJournal: string[] = [];
  const already: string[] = [];
  let docSkipped = 0;
  for (const [i, v] of vouchers.entries()) {
    const label = `${v.voucherType}${v.number ? ` ${v.number}` : ''} of ${v.date}`;
    if (imported.has(v.guid)) {
      if (docs && DOCUMENT_TYPES.has(v.baseType)) docSkipped++;
      else { out.rows++; out.skipped++; }
      continue;
    }
    if (docs && DOCUMENT_TYPES.has(v.baseType)) {
      await prepareMasters(trx, docs.env, v, resolve, docs.partyGroup);
      const r = await voucherAsDocument(trx, docs.env, v, resolve, i + 1);
      if ('made' in r) {
        await trx.insertInto('tally_voucher_imports').values({ org_id: ctx.orgId, company_id: companyId, guid: v.guid, journal_entry_id: r.journalEntryId }).execute();
        imported.add(v.guid);
        const m = made.get(r.made) ?? { created: 0, numbers: [], notes: [] };
        m.created++;
        m.numbers.push(r.number);
        if (r.note) m.notes.push(`${label}: ${r.note}`);
        made.set(r.made, m);
        continue;
      }
      if ('already' in r) {
        already.push(`${label} (${r.already})`);
        docSkipped++;
        continue;
      }
      if (!r.quiet) asJournal.push(`${label}: ${r.journal}`);
    }
    out.rows++;
    const placed = v.lines.map((l) => ({ l, r: resolve(l.ledger, v, l) }));
    const missing = [...new Set(placed.filter((p) => !p.r).map((p) => p.l.ledger))];
    if (missing.length) {
      missing.forEach((m) => unresolved.add(m));
      out.errors.push({ row: i + 1, message: `${label}: no account for ${missing.join(', ')}.` });
      continue;
    }
    try {
      const entry = await postEntry(trx, {
        orgId: ctx.orgId, branchId: ctx.branchId, date: v.date, module: 'accountant',
        sourceType: 'tally_import', userId: ctx.userId,
        memo: `${source} ${v.voucherType}${v.number ? ` ${v.number}` : ''}${v.narration ? ` — ${v.narration}` : ''}`.slice(0, 500),
        lines: placed.map(({ l, r }) => ({
          accountId: r!.accountId, contactId: r!.contactId, description: l.ledger,
          debit: l.debitPaise, credit: l.creditPaise,
        })),
      });
      await trx.insertInto('tally_voucher_imports').values({ org_id: ctx.orgId, company_id: companyId, guid: v.guid, journal_entry_id: entry.id }).execute();
      imported.add(v.guid);
      out.created++;
    } catch (err) {
      out.errors.push({ row: i + 1, message: `${label}: ${(err as Error).message}` });
    }
  }
  if (unresolved.size) {
    out.notes.push(
      `${unresolved.size} ${source} ${source === 'Tally' ? 'ledger' : 'account'}(s) have no account here yet: ${[...unresolved].slice(0, 8).join(', ')}${unresolved.size > 8 ? '…' : ''}. ` +
        (source === 'Tally'
          ? 'Bring the masters across first (Export → Masters in TallyPrime), or add them to the chart of accounts with the same name.'
          : 'Bring the chart of accounts, customer and vendor lists along, or add them here with the same names.'),
    );
  }
  if (!docs) {
    out.notes.push(
      `Vouchers from ${start}; anything earlier is in the opening balances. ` +
        'They post as journal entries and are not part of the GST returns, which are filed from documents raised here.',
    );
    return [out];
  }

  const parts = documentOutcomes(made, source);
  if (asJournal.length) {
    out.notes.push(`${asJournal.length} sale, purchase, note, receipt or payment voucher(s) could not be raised as the document they are, so they posted as journal entries (in the books and the ledgers, but not in the GST returns):`);
    out.notes.push(...asJournal.slice(0, 25).map((x) => `• ${x}.`));
    if (asJournal.length > 25) out.notes.push(`…and ${asJournal.length - 25} more.`);
  }
  const m = docs.env.made;
  const madeText = [
    m.customers.length && `customers ${listed(m.customers)}`, m.vendors.length && `suppliers ${listed(m.vendors)}`,
    m.expense.length && `expense heads ${listed(m.expense)}`, m.income.length && `income heads ${listed(m.income)}`,
  ].filter(Boolean);
  if (madeText.length) {
    out.notes.push(`Not in your books, so made from the vouchers: ${madeText.join('; ')}. Check them in Customers, Vendors and the Chart of Accounts: with no masters in the upload, each was made from its name alone.`);
  }
  if (already.length) {
    out.notes.push(`${already.length} voucher(s) are already in your books as documents raised here, so they were left out: ${already.slice(0, 8).join('; ')}${already.length > 8 ? '…' : ''}.`);
  }
  if (docs.env.noIrn.length) {
    const inv = parts.find((p) => p.kind === 'invoices') ?? out;
    inv.notes.push(
      `${docs.env.noIrn.length} invoice(s) fall under e-invoicing but Tally's file carries no IRN for them: ${docs.env.noIrn.slice(0, 8).join(', ')}${docs.env.noIrn.length > 8 ? '…' : ''}. ` +
        'They are not sent to the IRP from here. They were issued in Tally, and registered there if they had to be.',
    );
  }
  out.rows += docSkipped;
  out.skipped += docSkipped;
  out.notes.push(
    `Vouchers from ${start}; anything earlier is in the opening balances. Sales, purchases, credit and debit notes, receipts and payments came in as ` +
      'invoices, bills, notes and payments, so the invoice and bill lists, the party pages, stock and the GST returns include them. ' +
      'Contras, journals and anything that did not fit a document posted as journal entries.',
  );
  return [...parts, out];
}

export async function importTallyVouchers(
  trx: Trx, ctx: ImportContext, companyId: number, range: { from?: string | null; to?: string | null } = {},
  opts: VoucherImportOptions = {},
): Promise<ImportOutcome[]> {
  const company = await trx.selectFrom('tally_companies').select(['id', 'name'])
    .where('id', '=', companyId).where('org_id', '=', ctx.orgId).executeTakeFirst();
  if (!company) throw new Error('That Tally company is not connected to this book.');

  const start = (await booksStartDate(trx, ctx.orgId)).date;
  const from = range.from && range.from > start ? range.from : start;

  const [groups, ledgers, book] = await Promise.all([
    trx.selectFrom('tally_groups').select(['name', 'parent']).where('company_id', '=', companyId).execute(),
    trx.selectFrom('tally_ledgers').select(['name', 'parent', 'closing_paise']).where('company_id', '=', companyId).execute(),
    bookIndex(trx, ctx.orgId),
  ]);
  const groupMap = new Map(groups.map((g) => [g.name, g.parent ?? '']));

  // Each Tally ledger, resolved once, through its group.
  const resolved = new Map<string, Resolved | null>();
  for (const l of ledgers) {
    const key = l.name.toLowerCase();
    const p = primaryOf(groupMap, l.parent);
    let r: Resolved | null = null;
    if (p?.kind === 'debtor' || p?.kind === 'creditor') {
      const contactId = book.contactBy.get(key)?.id ?? null;
      const accountId = book.byCode.get(p.kind === 'debtor' ? CODE.AR : CODE.AP) ?? null;
      r = contactId && accountId ? { accountId, contactId } : null;
    } else if (p?.kind === 'bank' || p?.kind === 'cash') {
      const accountId = book.bankBy.get(key) ?? null;
      r = accountId ? { accountId, contactId: null } : null;
    } else if (p?.kind === 'tax') {
      const code = taxCode(l.name, Number(l.closing_paise));
      const accountId = (code && book.byCode.get(code)) || book.byName.get(key) || null;
      r = accountId ? { accountId, contactId: null } : null;
    } else {
      const accountId = book.byName.get(key) ?? (key === 'profit & loss a/c' ? book.byCode.get(CODE.RETAINED) ?? null : null);
      r = accountId ? { accountId, contactId: null } : null;
    }
    resolved.set(key, r);
  }

  const rows = await trx.selectFrom('tally_vouchers')
    .select(['id', 'guid', 'voucher_type', 'base_type', 'number', 'date', 'narration', 'party', 'reference'])
    .where('company_id', '=', companyId).where('is_cancelled', '=', 0).where('is_optional', '=', 0)
    .where('amount_paise', '>', 0).where('date', '>=', from)
    .$if(!!range.to, (q) => q.where('date', '<=', range.to!))
    .orderBy('date').orderBy('id').execute();
  const entries = rows.length
    ? await trx.selectFrom('tally_voucher_entries').select(['voucher_id', 'line_no', 'ledger', 'debit_paise', 'credit_paise'])
      .where('voucher_id', 'in', rows.map((v) => v.id)).orderBy('voucher_id').orderBy('line_no').execute()
    : [];
  const linesOf = new Map<number, typeof entries>();
  for (const e of entries) linesOf.set(e.voucher_id, [...(linesOf.get(e.voucher_id) ?? []), e]);

  const vouchers: PostableVoucher[] = rows.map((v) => ({
    guid: v.guid, voucherType: v.voucher_type, baseType: v.base_type, number: v.number,
    date: String(v.date).slice(0, 10), narration: v.narration, party: v.party, reference: v.reference,
    lines: (linesOf.get(v.id) ?? []).map((l) => ({ ledger: l.ledger, debitPaise: Number(l.debit_paise), creditPaise: Number(l.credit_paise) })),
  }));
  // The connector mirrors ledger entries, not stock lines: its sales and purchases come in line by ledger.
  const parentOf = new Map(ledgers.map((l) => [l.name.toLowerCase(), l.parent]));
  const docs: AsDocuments | null = opts.asDocuments === false ? null : {
    env: await docEnv(trx, ctx, [],
      (ledger, contactId, receivable) => {
        const accountId = book.byCode.get(receivable ? CODE.AR : CODE.AP);
        if (accountId) resolved.set(ledger.toLowerCase(), { accountId, contactId });
      },
      (ledger, accountId) => resolved.set(ledger.toLowerCase(), { accountId, contactId: null })),
    partyGroup: (ledger) => groupOf(groupMap, parentOf.get(ledger.toLowerCase())),
  };
  const out = await postVouchers(trx, ctx, companyId, from, vouchers, (ledger) => resolved.get(ledger.toLowerCase()) ?? null, 'Tally', docs);
  const last = out[out.length - 1];
  if (range.to) last.notes[last.notes.length - 1] = last.notes[last.notes.length - 1].replace(`Vouchers from ${from};`, `Vouchers from ${from} to ${range.to};`);
  return out;
}

/** Which kind of Tally group a ledger is under: a party's, another, or null when no master says. */
function groupOf(groups: Map<string, string>, parent: string | undefined): LedgerGroup {
  if (parent === undefined) return null;
  const p = primaryOf(groups, parent);
  if (p?.kind === 'debtor' || p?.kind === 'creditor') return p.kind;
  if (p?.kind === 'bank' || p?.kind === 'cash') return 'bank';
  if (p?.kind === 'account' && (p.type === 'income' || p.type === 'expense')) return p.type;
  return 'other';
}

/**
 * Vouchers read from Tally files (Export → Transactions). Each ledger is named
 * the way the masters were brought in: through its group, when the same upload
 * carried the masters; otherwise by what this book already has under that name
 * — a customer or vendor, a bank or cash account, a GST or TDS ledger, or an
 * account. Run the same file again and only what is new comes across.
 */
export async function importTallyFileVouchers(
  trx: Trx, ctx: ImportContext, fileVouchers: TallyFileVoucher[], masters?: TallyMasters,
  from: { companyId: number; source: string } = { companyId: FILE_COMPANY_ID, source: 'Tally' },
  // QuickBooks' journal report names no stock and no tax lines a document could be raised from.
  opts: VoucherImportOptions = { asDocuments: from.source === 'Tally' },
): Promise<ImportOutcome[]> {
  const start = (await booksStartDate(trx, ctx.orgId)).date;
  const book = await bookIndex(trx, ctx.orgId);
  const groups = masters?.groups ?? new Map<string, string>();
  const parentOf = new Map((masters?.ledgers ?? []).map((l) => [l.name.toLowerCase(), l.parent]));

  const posting = fileVouchers.filter(postsToBooks);
  const early = posting.filter((v) => v.date < start);
  const vouchers = posting.filter((v) => v.date >= start);

  const resolve: Resolver = (ledger, v, line) => {
    const key = ledger.toLowerCase();
    if (key === 'profit & loss a/c') return accountOnly(book.byCode.get(CODE.RETAINED));
    const parent = parentOf.get(key);
    const p = parent !== undefined ? primaryOf(groups, parent) : null;
    const contact = book.contactBy.get(key);
    // A party: by its group when the masters came along, else by the customer or vendor of that name.
    if (p?.kind === 'debtor' || p?.kind === 'creditor' || (!p && contact)) {
      if (!contact) return null;
      const receivable = p ? p.kind === 'debtor'
        : contact.kind === 'customer' ? true
          : contact.kind === 'vendor' ? false
            : !PURCHASE_SIDE.test(v.baseType);
      const accountId = book.byCode.get(receivable ? CODE.AR : CODE.AP);
      return accountId ? { accountId, contactId: contact.id } : null;
    }
    if (p?.kind === 'bank' || p?.kind === 'cash' || (!p && book.bankBy.has(key))) return accountOnly(book.bankBy.get(key));
    const looksTax = p?.kind === 'tax' || (!p && /\b(c|s|ut|i)gst\b|\bcess\b|\btds\b|\btcs\b|integrated tax|central tax|state tax/i.test(ledger));
    if (looksTax && /\btds\b|\btcs\b/i.test(ledger)) {
      // Tax deducted or collected: a debit is owed to us (receivable), a credit is ours to deposit (payable).
      const code = taxCode(ledger, line.debitPaise > 0 ? 1 : -1);
      return accountOnly((code && book.byCode.get(code)) || book.byName.get(key));
    }
    if (looksTax) {
      // A single "CGST" ledger in Tally serves both ways: which side of the books it is, the voucher says.
      const input = /input|itc/i.test(ledger) ? true : /output/i.test(ledger) ? false
        : PURCHASE_SIDE.test(v.baseType) && v.baseType !== 'Payment' ? true
          : SALES_SIDE.test(v.baseType) && v.baseType !== 'Receipt' ? false
            : line.debitPaise > 0;
      const code = taxCode(input ? `input ${ledger}` : ledger.replace(/input|itc/gi, ''), input ? 1 : -1);
      return accountOnly((code && book.byCode.get(code)) || book.byName.get(key));
    }
    return accountOnly(book.byName.get(key));
  };

  const docs: AsDocuments | null = opts.asDocuments === false ? null : {
    env: await docEnv(trx, ctx, masters?.stockItems ?? [],
      (ledger, contactId, receivable) => book.contactBy.set(ledger.toLowerCase(), { id: contactId, kind: receivable ? 'customer' : 'vendor' }),
      (ledger, accountId) => book.byName.set(ledger.toLowerCase(), accountId),
      { masters, fromFile: from.source === 'Tally' }),
    partyGroup: (ledger) => groupOf(groups, parentOf.get(ledger.toLowerCase())),
  };
  const outs = await postVouchers(trx, ctx, from.companyId, start, vouchers, resolve, from.source, docs);
  const out = outs[outs.length - 1];
  const left = fileVouchers.length - posting.length;
  if (early.length) out.notes.unshift(`${early.length} voucher(s) are dated before the books start (${start}): they are in the opening balances, so they were left out.`);
  if (left) out.notes.unshift(`${left} voucher(s) in the file post nothing to the books (cancelled, optional, orders, stock or memo vouchers, or entries that do not balance), so they were left out.`);
  out.rows += early.length;
  out.skipped += early.length;
  return outs;
}

const listed = (names: string[]) => `${names.slice(0, 8).join(', ')}${names.length > 8 ? ` and ${names.length - 8} more` : ''}`;

const accountOnly = (accountId: number | null | undefined): Resolved | null => (accountId ? { accountId, contactId: null } : null);

export { NON_ACCOUNTING_TYPES };
