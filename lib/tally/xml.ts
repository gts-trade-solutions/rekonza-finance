// ─────────────────────────────────────────────────────────────────────────────
// Reading the XML files TallyPrime (and Tally.ERP 9) export.
//
// Two kinds of file, and one upload may hold either or both:
//
//   masters    Export → Masters: groups, ledgers (with their opening balances
//              and unpaid bills), stock items, voucher types
//   vouchers   Export → Transactions (Day Book, or a register): each voucher
//              with its date, type, number, narration and ledger entries
//
// Shared by the server, which imports what is read, and the browser, which
// shows what a file holds before anything is saved. So nothing here touches
// a database, and nothing here needs Node.
//
// Tally writes a debit as a negative amount. Here, as everywhere in this app,
// a debit is positive.
// ─────────────────────────────────────────────────────────────────────────────

import { readTextFile } from '../delimited';

export interface TallyLedger {
  name: string;
  parent: string;
  /** Debit positive, in paise. */
  balancePaise: number;
  gstin: string | null;
  pan: string | null;
  stateName: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  pincode: string | null;
  creditDays: number | null;
  /** Unpaid bills, when the ledger is kept bill by bill. Debit positive. */
  bills: { ref: string; date: string | null; amountPaise: number; creditDays: number | null }[];
  /** What the account is called where it came from ("QuickBooks: Other Current Assets"), for its description here. */
  note?: string;
  /**
   * Its own HSN/SAC and GST rate details (a sales or purchase ledger, for an
   * accounting invoice). Empty when Tally wrote the details and they name
   * nothing; absent when the file says nothing either way (a report).
   */
  gst?: TallyGstDetail[];
}

/**
 * A master's GST details from one date on: its HSN or SAC code and its GST
 * rate (the IGST rate; CGST and SGST are half each). A ledger, a ledger group,
 * a stock item or a stock group can each carry them, as a list by date.
 */
export interface TallyGstDetail {
  /** ISO date the details apply from; null when Tally gave none. */
  from: string | null;
  hsn: string | null;
  gstRatePct: number | null;
}

export interface TallyStockItem {
  name: string;
  unit: string | null;
  hsn: string | null;
  gstRatePct: number | null;
  qty: number;
  valuePaise: number;
  /** Tally's stock items are all goods; QuickBooks also lists services. */
  kind?: 'goods' | 'service';
  /** Its stock group, whose HSN and rate it takes when it names none of its own. */
  parent?: string | null;
  /** Its own GST details and its stock groups', nearest first (the first list its own, maybe empty), for a voucher's date. */
  gstChain?: TallyGstDetail[][];
  /** Its HSN is its stock group's, not its own. */
  hsnInherited?: boolean;
  salePricePaise?: number | null;
  purchasePricePaise?: number | null;
}

export interface TallyMasters {
  groups: Map<string, string>;
  ledgers: TallyLedger[];
  stockItems: TallyStockItem[];
  /** A company's own voucher types ("GST Sales") and the type each is based on ("Sales"). */
  voucherTypes?: Map<string, string>;
  /** Ledger groups that carry GST details ("Sales Accounts" with an HSN/SAC), for the ledgers under them. */
  groupGst?: Map<string, TallyGstDetail[]>;
  /** Stock groups: each one's parent and GST details, for the stock items under them. */
  stockGroups?: Map<string, { parent: string; gst: TallyGstDetail[] }>;
}

export interface TallyFileLine {
  ledger: string;
  debitPaise: number;
  creditPaise: number;
}

/** A stock line of an invoice-mode voucher: what was sold or bought, before tax. */
export interface TallyStockLine {
  item: string;
  /** Billed quantity, in the item's unit. */
  qty: number;
  unit: string | null;
  /** Per unit, in paise, as Tally priced it; null when the file gives none. */
  ratePaise: number | null;
  /** The taxable value of the line, positive, in paise. */
  amountPaise: number;
  discountPct: number | null;
  /** The sales or purchase ledger the line is allocated to. */
  ledger: string | null;
  hsn: string | null;
  /** The line's GST rate (the IGST rate: CGST and SGST are half each), when the voucher carries it. */
  gstRatePct: number | null;
}

/**
 * What a ledger entry itself names for GST: TallyPrime writes the HSN/SAC and
 * rate on each sales or purchase ledger line of an accounting invoice (one
 * with no stock lines), from the ledger, its group or the company.
 */
export interface TallyLedgerTax {
  ledger: string;
  hsn: string | null;
  gstRatePct: number | null;
  /** The entry's amount, debit positive, in paise. */
  amountPaise: number;
}

/** One bill a party's entry is set against: "New Ref" raises one, "Agst Ref" settles one. */
export interface TallyBillRef {
  name: string;
  /** New Ref, Agst Ref, Advance or On Account. */
  type: string;
  /** Positive, in paise. */
  amountPaise: number;
  creditDays: number | null;
}

export interface TallyFileVoucher {
  /** Tally's own id for the voucher, so a second import of the same file adds nothing. */
  guid: string;
  /** As named in the company: "GST Sales". */
  voucherType: string;
  /** The predefined type it is a kind of: "Sales". */
  baseType: string;
  number: string | null;
  /** ISO date. */
  date: string;
  narration: string | null;
  party: string | null;
  cancelled: boolean;
  optional: boolean;
  lines: TallyFileLine[];
  /** The supplier's own bill number on a purchase ("Supplier Invoice No."). */
  reference?: string | null;
  partyGstin?: string | null;
  /** The state Tally gave as the place of supply, by name or code. */
  placeOfSupply?: string | null;
  /** Invoice-mode stock lines, when the voucher has them. */
  stock?: TallyStockLine[];
  /** The ledger entries that name an HSN/SAC or a GST rate of their own. */
  ledgerTax?: TallyLedgerTax[];
  /** The party's bill-wise details. */
  billRefs?: TallyBillRef[];
  /** The e-invoice Tally registered for it, when it did. */
  irn?: { irn: string; ackNo: string | null; ackDate: string | null } | null;
}

export interface TallyFile {
  /** The company named in the file's header, when Tally wrote one. */
  company: string | null;
  masters: TallyMasters;
  vouchers: TallyFileVoucher[];
}

// ── The XML, read with patterns: Tally's files are regular, and large ───────

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export const unescapeXml = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ENT[e]).replace(/&#(\d+);/g, (_, n: string) => {
    const c = Number(n);
    return c < 32 && c !== 9 && c !== 10 && c !== 13 ? '' : String.fromCharCode(c);
  });

const esc = (name: string) => name.replace(/\./g, '\\.');
/** The text of the first <name> in a block, or null. */
export const tag = (block: string, name: string) => {
  const m = new RegExp(`<${esc(name)}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc(name)}>`).exec(block);
  const v = m ? unescapeXml(m[1]).trim() : '';
  return v || null;
};
/** Every <name>…</name> in a block, with its attributes. */
export const blocks = (xml: string, name: string) => {
  const re = new RegExp(`<${esc(name)}(\\s[^>]*)?>([\\s\\S]*?)</${esc(name)}>`, 'g');
  const out: { attrs: string; body: string }[] = [];
  for (let m = re.exec(xml); m; m = re.exec(xml)) out.push({ attrs: m[1] ?? '', body: m[2] });
  return out;
};
const attr = (attrs: string, name: string) => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? unescapeXml(m[1]).trim() : null;
};
const nameAttr = (attrs: string, body: string) => (attr(attrs, 'NAME') ?? tag(body, 'NAME') ?? '').trim();

/** Tally's signed rupees, debits negative, as paise with debits positive. "1,180.00 Dr" reads too. */
export function debitPaise(value: string | null): number {
  if (!value) return 0;
  const n = Number(value.replace(/[^0-9.-]/g, ''));
  if (!Number.isFinite(n)) return 0;
  const p = -Math.round(n * 100);
  // A balance written with its side ("1,180.00 Dr") carries no sign of its own.
  if (/\bDr\b/i.test(value)) return Math.abs(p);
  if (/\bCr\b/i.test(value)) return -Math.abs(p);
  return p === 0 ? 0 : p;
}
/** "30 Days" → 30. */
const days = (v: string | null) => {
  const n = v ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : null;
};
/** 20260331 → 2026-03-31. */
export const tallyDate = (v: string | null) => (v && /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : null);
const yes = (v: string | null) => /^yes$/i.test(v ?? '');

/** An HSN or SAC as Tally may hold it ("8708 30 00", "8708.30"), as its digits; null for anything that is not a code. */
export function hsnText(v: string | null | undefined): string | null {
  const s = (v ?? '').replace(/[\s.]/g, '');
  return /^\d{2,8}$/.test(s) ? s : null;
}

/**
 * A master's GST details by date: its HSN/SAC Details and GST Details lists
 * (TallyPrime 3 keeps the two apart; earlier releases and Tally.ERP 9 put the
 * HSN in the GST details), or a bare HSNCODE of its own.
 */
function gstDetailsOf(body: string): TallyGstDetail[] {
  const out: TallyGstDetail[] = [];
  for (const h of blocks(body, 'HSNDETAILS.LIST')) {
    const hsn = hsnText(tag(ownFields(h.body), 'HSNCODE'));
    if (hsn) out.push({ from: tallyDate(tag(h.body, 'APPLICABLEFROM')), hsn, gstRatePct: null });
  }
  for (const g of blocks(body, 'GSTDETAILS.LIST')) {
    const mine = ownFields(g.body);
    const hsn = hsnText(tag(mine, 'HSNCODE'));
    // Exempt, Nil Rated and Non-GST supplies carry no tax: a rate of 0, which
    // stops a group's rate being taken. A taxable rate of 0 is one not filled in.
    const untaxed = /exempt|nil|non[\s-]*gst/i.test(tag(mine, 'TAXABILITY') ?? '');
    const gstRatePct = untaxed ? 0 : gstRateIn(g.body) || null;
    if (hsn || gstRatePct !== null) out.push({ from: tallyDate(tag(g.body, 'APPLICABLEFROM')), hsn, gstRatePct });
  }
  const own = hsnText(tag(ownFields(body), 'HSNCODE'));
  if (own && !out.some((d) => d.hsn)) out.push({ from: null, hsn: own, gstRatePct: null });
  return out;
}

/**
 * The HSN and the rate a master's details give on a date, each from the latest
 * entry that applies by then (a rate can change while the code stays). With no
 * date, the latest of all. Before the first date, nothing when `strict`, else
 * the first.
 */
export function gstDetailOn(list: TallyGstDetail[] | undefined, date?: string | null, strict = false): { hsn: string | null; gstRatePct: number | null } {
  const sorted = [...(list ?? [])].sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''));
  const applies = date ? sorted.filter((d) => !d.from || d.from <= date) : sorted;
  const latest = <K extends 'hsn' | 'gstRatePct'>(k: K): TallyGstDetail[K] => {
    for (let i = applies.length - 1; i >= 0; i--) if (applies[i][k] !== null) return applies[i][k];
    return strict ? null : sorted.find((d) => d[k] !== null)?.[k] ?? null;
  };
  return { hsn: latest('hsn'), gstRatePct: latest('gstRatePct') };
}

/**
 * The GST details that apply to a ledger, nearest first: its own (the first
 * list, empty when it has none), then each group's up the tree that has any.
 * Tally takes a ledger's HSN/SAC and rate from the nearest level that names
 * one, each on its own.
 */
export function ledgerGstChain(masters: Pick<TallyMasters, 'groups' | 'groupGst'>, ledger: Pick<TallyLedger, 'parent' | 'gst'>): TallyGstDetail[][] {
  return [ledger.gst ?? [], ...groupsChain(masters.groups, masters.groupGst, ledger.parent)];
}
/** The groups' GST details above a master, nearest first, those with any. */
function groupsChain(parents: Map<string, string>, gst: Map<string, TallyGstDetail[]> | undefined, from: string | null | undefined): TallyGstDetail[][] {
  const out: TallyGstDetail[][] = [];
  let g = from ?? '';
  for (let i = 0; i < 30 && g; i++) {
    const d = gst?.get(g);
    if (d?.length) out.push(d);
    g = parents.get(g) ?? '';
  }
  return out;
}
/** Whether a chain names anything at all. */
export const chainSays = (chain: TallyGstDetail[][] | undefined) => !!chain?.some((l) => l.length);

/**
 * The HSN and rate a chain gives on a date: each from the nearest level whose
 * details apply by then; failing that, from the nearest that has any. Says
 * whether the rate is a group's rather than the master's own (the first list).
 */
export function gstOnChain(chain: TallyGstDetail[][], date?: string | null): { hsn: string | null; gstRatePct: number | null; rateInherited: boolean } {
  let hsn: string | null = null;
  let gstRatePct: number | null = null;
  let rateAt = -1;
  for (const strict of [true, false]) {
    chain.forEach((list, i) => {
      const d = gstDetailOn(list, date, strict);
      hsn ??= d.hsn;
      if (gstRatePct === null && d.gstRatePct !== null) { gstRatePct = d.gstRatePct; rateAt = i; }
    });
  }
  return { hsn, gstRatePct, rateInherited: rateAt > 0 };
}

/**
 * A stock item with no HSN or rate of its own takes its stock group's, up the
 * groups, as Tally does: its chain is completed, and its latest code and rate
 * (for the item made from it) read from that.
 */
function fromStockGroups(items: TallyStockItem[], stockGroups: Map<string, { parent: string; gst: TallyGstDetail[] }>) {
  if (!stockGroups.size) return;
  const parents = new Map([...stockGroups].map(([k, v]) => [k, v.parent]));
  const gst = new Map([...stockGroups].map(([k, v]) => [k, v.gst]));
  for (const s of items) {
    const own = s.gstChain?.[0] ?? [];
    const chain = [own, ...groupsChain(parents, gst, s.parent)];
    if (!chainSays(chain)) continue;
    s.gstChain = chain;
    const ownHsn = gstDetailOn(own).hsn;
    const latest = gstOnChain(chain);
    s.hsn = latest.hsn;
    s.gstRatePct = latest.gstRatePct;
    s.hsnInherited = !ownHsn && !!latest.hsn;
  }
}

// ── Masters ──────────────────────────────────────────────────────────────────

export function parseTallyMastersXml(xml: string): TallyMasters {
  const groups = new Map<string, string>();
  const groupGst = new Map<string, TallyGstDetail[]>();
  for (const g of blocks(xml, 'GROUP')) {
    const name = nameAttr(g.attrs, g.body);
    groups.set(name, tag(ownFields(g.body), 'PARENT') ?? tag(g.body, 'PARENT') ?? '');
    const gst = gstDetailsOf(g.body);
    if (name && gst.length) groupGst.set(name, gst);
  }
  const stockGroups = new Map<string, { parent: string; gst: TallyGstDetail[] }>();
  for (const g of blocks(xml, 'STOCKGROUP')) {
    const name = nameAttr(g.attrs, g.body);
    if (name) stockGroups.set(name, { parent: tag(ownFields(g.body), 'PARENT') ?? '', gst: gstDetailsOf(g.body) });
  }

  const voucherTypes = new Map<string, string>();
  for (const t of blocks(xml, 'VOUCHERTYPE')) {
    const name = nameAttr(t.attrs, t.body);
    if (name) voucherTypes.set(name, tag(t.body, 'PARENT') ?? name);
  }

  const ledgers: TallyLedger[] = blocks(xml, 'LEDGER').map((l) => {
    const gstReg = blocks(l.body, 'LEDGSTREGDETAILS.LIST')[0]?.body ?? '';
    const mailing = blocks(l.body, 'LEDMAILINGDETAILS.LIST')[0]?.body ?? '';
    // Its own opening balance, not one of its bills': each bill carries an OPENINGBALANCE too.
    const mine = ownFields(l.body);
    const gst = gstDetailsOf(l.body);
    const saysGst = /<(GSTDETAILS|HSNDETAILS)\.LIST[\s>]/.test(l.body);
    const address = blocks(mailing || l.body, 'ADDRESS.LIST')
      .flatMap((a) => blocks(a.body, 'ADDRESS').map((x) => unescapeXml(x.body).trim()))
      .filter(Boolean).join(', ');
    return {
      name: nameAttr(l.attrs, l.body),
      parent: tag(mine, 'PARENT') ?? tag(l.body, 'PARENT') ?? '',
      balancePaise: debitPaise(tag(mine, 'OPENINGBALANCE')),
      gstin: (tag(gstReg, 'GSTIN') ?? tag(l.body, 'PARTYGSTIN'))?.toUpperCase() ?? null,
      pan: tag(l.body, 'INCOMETAXNUMBER')?.toUpperCase() ?? null,
      stateName: tag(mailing, 'STATE') ?? tag(l.body, 'LEDSTATENAME') ?? tag(gstReg, 'STATE'),
      email: tag(l.body, 'EMAIL'),
      phone: tag(l.body, 'LEDGERMOBILE') ?? tag(l.body, 'LEDGERPHONE'),
      address: address || null,
      pincode: tag(mailing, 'PINCODE') ?? tag(l.body, 'PINCODE'),
      creditDays: days(tag(l.body, 'BILLCREDITPERIOD')),
      bills: blocks(l.body, 'BILLALLOCATIONS.LIST').map((b) => ({
        ref: tag(b.body, 'NAME') ?? 'Opening',
        date: tallyDate(tag(b.body, 'BILLDATE')),
        amountPaise: debitPaise(tag(b.body, 'OPENINGBALANCE')),
        creditDays: days(tag(b.body, 'BILLCREDITPERIOD')),
      })).filter((b) => b.amountPaise !== 0),
      ...(gst.length || saysGst ? { gst } : {}),
    };
  }).filter((l) => l.name);

  const stockItems: TallyStockItem[] = blocks(xml, 'STOCKITEM').map((s) => {
    // Its latest HSN and rate; Tally.ERP 9 keeps both in GST details, TallyPrime 3 apart.
    const own = gstDetailsOf(s.body);
    const gst = gstDetailOn(own);
    const qty = Number((tag(s.body, 'OPENINGBALANCE') ?? '').replace(/[^0-9.-]/g, '')) || 0;
    const parent = tag(ownFields(s.body), 'PARENT');
    return {
      name: nameAttr(s.attrs, s.body),
      unit: tag(s.body, 'BASEUNITS'),
      hsn: gst.hsn,
      gstRatePct: gst.gstRatePct,
      ...(parent ? { parent } : {}),
      ...(own.length ? { gstChain: [own] } : {}),
      qty: Math.abs(qty),
      // Stock is an asset: Tally writes its value as a debit, negative.
      valuePaise: Math.abs(debitPaise(tag(s.body, 'OPENINGVALUE'))),
    };
  }).filter((s) => s.name);
  fromStockGroups(stockItems, stockGroups);

  return {
    groups, ledgers, stockItems, voucherTypes,
    ...(groupGst.size ? { groupGst } : {}),
    ...(stockGroups.size ? { stockGroups } : {}),
  };
}

// ── Vouchers ─────────────────────────────────────────────────────────────────

/** The voucher types every Tally company starts with, in the order a name is matched against them. */
const BASE_TYPES: [RegExp, string][] = [
  [/credit\s*note/i, 'Credit Note'],
  [/debit\s*note/i, 'Debit Note'],
  [/sales?\s*order/i, 'Sales Order'],
  [/purchase\s*order/i, 'Purchase Order'],
  [/delivery\s*note/i, 'Delivery Note'],
  [/receipt\s*note/i, 'Receipt Note'],
  [/rejections?\s*in/i, 'Rejections In'],
  [/rejections?\s*out/i, 'Rejections Out'],
  [/stock\s*journal/i, 'Stock Journal'],
  [/physical\s*stock/i, 'Physical Stock'],
  [/memorandum/i, 'Memorandum'],
  [/reversing/i, 'Reversing Journal'],
  [/payroll/i, 'Payroll'],
  [/attendance/i, 'Attendance'],
  [/sales?|invoice/i, 'Sales'],
  [/purchase/i, 'Purchase'],
  [/receipt/i, 'Receipt'],
  [/payment/i, 'Payment'],
  [/contra/i, 'Contra'],
  [/journal/i, 'Journal'],
];

/** The predefined type a company's own type is based on: followed through the masters, else read from its name. */
export function baseTypeOf(name: string, voucherTypes?: Map<string, string>): string {
  let t = name;
  for (let i = 0; i < 10 && voucherTypes?.has(t) && voucherTypes.get(t) !== t; i++) t = voucherTypes.get(t)!;
  return BASE_TYPES.find(([re]) => re.test(t))?.[1] ?? t;
}

/** Types that move no money in the books: orders, notes of goods, stock and memo vouchers. */
export const NON_ACCOUNTING_TYPES = new Set([
  'Sales Order', 'Purchase Order', 'Delivery Note', 'Receipt Note', 'Rejections In', 'Rejections Out',
  'Stock Journal', 'Physical Stock', 'Memorandum', 'Reversing Journal', 'Attendance',
]);

/** A block without the .LIST blocks nested in it. */
function ownFields(body: string): string {
  let s = body;
  for (let prev = ''; prev !== s;) {
    prev = s;
    s = s.replace(/<([A-Z0-9.]+\.LIST)(\s[^>]*)?>[\s\S]*?<\/\1>/g, '');
  }
  return s;
}

const INVENTORY = ['ALLINVENTORYENTRIES.LIST', 'INVENTORYENTRIES.LIST', 'INVENTORYENTRIESIN.LIST', 'INVENTORYENTRIESOUT.LIST'];
/** A voucher without its stock lines (their accounting allocations are ledger entries too). */
function withoutInventory(body: string, names = INVENTORY): string {
  let rest = body;
  for (const name of names) rest = rest.replace(new RegExp(`<${esc(name)}(\\s[^>]*)?>[\\s\\S]*?</${esc(name)}>`, 'g'), '');
  return rest;
}

/**
 * The ledger entries of a voucher: those on the voucher itself and, in an
 * invoice-mode voucher, the sales or purchase ledger each stock line is
 * allocated to — which Tally writes inside the inventory entry, not beside the
 * party's line.
 */
function voucherLines(body: string): TallyFileLine[] {
  const raw: { ledger: string; paise: number }[] = [];
  const take = (b: string) => {
    // The entry's own fields only: its bill, bank and cost-centre allocations carry amounts of their own.
    const mine = ownFields(b);
    const ledger = tag(mine, 'LEDGERNAME');
    const paise = debitPaise(tag(mine, 'AMOUNT'));
    if (ledger && paise) raw.push({ ledger, paise });
  };
  // Inventory first, and cut out, so its accounting allocations are not read twice.
  let rest = body;
  for (const name of INVENTORY) {
    for (const inv of blocks(rest, name)) for (const a of blocks(inv.body, 'ACCOUNTINGALLOCATIONS.LIST')) take(a.body);
    rest = withoutInventory(rest, [name]);
  }
  for (const name of ['ALLLEDGERENTRIES.LIST', 'LEDGERENTRIES.LIST']) for (const e of blocks(rest, name)) take(e.body);
  // One line per ledger and side, as the journal keeps it.
  const merged = new Map<string, number>();
  for (const r of raw) merged.set(r.ledger, (merged.get(r.ledger) ?? 0) + r.paise);
  return [...merged].filter(([, p]) => p !== 0).map(([ledger, p]) => ({
    ledger, debitPaise: p > 0 ? p : 0, creditPaise: p < 0 ? -p : 0,
  }));
}

/** " 10 Nos" or "2.500 Kgs" → the number and its unit. */
function quantity(v: string | null): { qty: number; unit: string | null } {
  const m = /(-?[\d,]*\.?\d+)\s*([A-Za-z][A-Za-z.]*)?/.exec(v ?? '');
  return m ? { qty: Math.abs(Number(m[1].replace(/,/g, ''))) || 0, unit: m[2] ?? null } : { qty: 0, unit: null };
}

/** The IGST-equivalent rate in a block's GST rate details: IGST as given, or CGST and SGST added up. */
function gstRateIn(body: string): number | null {
  const rates = blocks(body, 'RATEDETAILS.LIST').map((r) => ({ head: tag(r.body, 'GSTRATEDUTYHEAD') ?? '', rate: Number(tag(r.body, 'GSTRATE') ?? NaN) }))
    .filter((r) => Number.isFinite(r.rate));
  const igst = rates.find((r) => /igst|integrated/i.test(r.head));
  if (igst) return igst.rate;
  const halves = rates.filter((r) => /cgst|sgst|utgst|central|state/i.test(r.head));
  return halves.length === 2 ? halves[0].rate + halves[1].rate : null;
}

/** The stock lines of an invoice-mode voucher. */
function stockLines(body: string): TallyStockLine[] {
  const out: TallyStockLine[] = [];
  for (const name of ['ALLINVENTORYENTRIES.LIST', 'INVENTORYENTRIES.LIST']) {
    for (const inv of blocks(body, name)) {
      const mine = ownFields(inv.body);
      const item = tag(mine, 'STOCKITEMNAME');
      if (!item) continue;
      const billed = quantity(tag(mine, 'BILLEDQTY') ?? tag(mine, 'ACTUALQTY'));
      const rateText = tag(mine, 'RATE');
      const rate = rateText ? Number(rateText.split('/')[0].replace(/[^0-9.-]/g, '')) : NaN;
      const alloc = blocks(inv.body, 'ACCOUNTINGALLOCATIONS.LIST')[0]?.body ?? '';
      const discount = Number((tag(mine, 'DISCOUNT') ?? '').replace(/[^0-9.]/g, ''));
      out.push({
        item,
        qty: billed.qty,
        unit: billed.unit ?? (rateText?.split('/')[1]?.trim() || null),
        ratePaise: Number.isFinite(rate) && rate > 0 ? Math.round(rate * 100) : null,
        amountPaise: Math.abs(debitPaise(tag(mine, 'AMOUNT'))),
        discountPct: discount > 0 && discount < 100 ? discount : null,
        ledger: alloc ? tag(ownFields(alloc), 'LEDGERNAME') : null,
        hsn: hsnText(tag(mine, 'GSTHSNNAME')) ?? hsnText(tag(mine, 'HSNCODE')),
        gstRatePct: gstRateIn(inv.body),
      });
    }
    if (out.length) break;
  }
  return out;
}

/**
 * The ledger entries that name their own HSN/SAC or GST rate. TallyPrime
 * writes them on the sales or purchase ledger's line of an accounting invoice
 * (GSTHSNNAME, as on a stock line, and the rate details); a stock line's own
 * are read with the stock line.
 */
function ledgerTaxOf(body: string): TallyLedgerTax[] {
  const out: TallyLedgerTax[] = [];
  for (const name of ['ALLLEDGERENTRIES.LIST', 'LEDGERENTRIES.LIST']) {
    for (const e of blocks(withoutInventory(body), name)) {
      const mine = ownFields(e.body);
      const ledger = tag(mine, 'LEDGERNAME');
      const amountPaise = debitPaise(tag(mine, 'AMOUNT'));
      if (!ledger || !amountPaise) continue;
      const hsn = hsnText(tag(mine, 'GSTHSNNAME')) ?? hsnText(tag(mine, 'HSNCODE')) ?? hsnText(tag(mine, 'GSTHSNCODE'));
      const gstRatePct = gstRateIn(e.body);
      if (hsn || gstRatePct !== null) out.push({ ledger, hsn, gstRatePct, amountPaise });
    }
  }
  return out;
}

/** The party's bill-wise details: on its own entry, or on whichever entry carries any. */
function billRefsOf(body: string, party: string | null): TallyBillRef[] {
  const entries = ['ALLLEDGERENTRIES.LIST', 'LEDGERENTRIES.LIST'].flatMap((n) => blocks(body, n));
  const mine = entries.find((e) => party && tag(ownFields(e.body), 'LEDGERNAME')?.toLowerCase() === party.toLowerCase());
  const from = mine ?? entries.find((e) => blocks(e.body, 'BILLALLOCATIONS.LIST').length);
  if (!from) return [];
  return blocks(from.body, 'BILLALLOCATIONS.LIST').map((b) => ({
    name: tag(b.body, 'NAME') ?? '',
    type: tag(b.body, 'BILLTYPE') ?? 'New Ref',
    amountPaise: Math.abs(debitPaise(tag(b.body, 'AMOUNT'))),
    creditDays: days(tag(b.body, 'BILLCREDITPERIOD')),
  })).filter((b) => b.amountPaise > 0);
}

export function parseTallyVouchersXml(xml: string, voucherTypes?: Map<string, string>): TallyFileVoucher[] {
  const out: TallyFileVoucher[] = [];
  for (const v of blocks(xml, 'VOUCHER')) {
    const date = tallyDate(tag(v.body, 'DATE')) ?? tallyDate(tag(v.body, 'EFFECTIVEDATE'));
    if (!date) continue;
    const voucherType = tag(v.body, 'VOUCHERTYPENAME') ?? attr(v.attrs, 'VCHTYPE') ?? 'Journal';
    const number = tag(v.body, 'VOUCHERNUMBER');
    const guid = tag(v.body, 'GUID') ?? attr(v.attrs, 'REMOTEID') ?? attr(v.attrs, 'VCHKEY')
      ?? `${date}|${voucherType}|${number ?? ''}|${tag(v.body, 'MASTERID') ?? out.length}`;
    const party = tag(v.body, 'PARTYLEDGERNAME') ?? tag(v.body, 'PARTYNAME');
    // The voucher's own fields, not those of its entries' allocations.
    const own = ownFields(v.body);
    const irn = tag(own, 'IRN') ?? tag(own, 'IRNNUMBER') ?? tag(own, 'EINVOICEIRN');
    const ledgerTax = ledgerTaxOf(v.body);
    out.push({
      guid: guid.slice(0, 100),
      voucherType: voucherType.slice(0, 100),
      baseType: baseTypeOf(voucherType, voucherTypes),
      number: number?.slice(0, 100) ?? null,
      date,
      narration: tag(v.body, 'NARRATION'),
      party,
      cancelled: yes(tag(v.body, 'ISCANCELLED')) || yes(tag(v.body, 'ISDELETED')),
      optional: yes(tag(v.body, 'ISOPTIONAL')),
      lines: voucherLines(v.body),
      reference: own && tag(own, 'REFERENCE')?.slice(0, 100) || null,
      partyGstin: (own && (tag(own, 'PARTYGSTIN') ?? tag(own, 'CONSIGNEEGSTIN')))?.toUpperCase() || null,
      placeOfSupply: own && (tag(own, 'PLACEOFSUPPLY') ?? tag(own, 'STATENAME')) || null,
      stock: stockLines(v.body),
      ...(ledgerTax.length ? { ledgerTax } : {}),
      billRefs: billRefsOf(v.body, party),
      irn: irn ? { irn: irn.slice(0, 64), ackNo: own && (tag(own, 'IRNACKNO') ?? tag(own, 'ACKNO')) || null, ackDate: tallyDate(own && tag(own, 'IRNACKDATE')) } : null,
    });
  }
  return out;
}

/** Everything in one or more files: masters and vouchers together, whichever each holds. */
export function parseTallyFiles(xmls: string[]): TallyFile {
  const voucherTypes = new Map<string, string>();
  const groupGst = new Map<string, TallyGstDetail[]>();
  const stockGroups = new Map<string, { parent: string; gst: TallyGstDetail[] }>();
  const masters: TallyMasters = { groups: new Map(), ledgers: [], stockItems: [], voucherTypes, groupGst, stockGroups };
  const seenLedger = new Set<string>();
  const seenItem = new Set<string>();
  let company: string | null = null;
  const all = xmls.map((x) => ({ xml: x, m: parseTallyMastersXml(x) }));
  for (const { xml, m } of all) {
    company ??= tag(xml, 'SVCURRENTCOMPANY') ?? tag(xml, 'COMPANYNAME');
    for (const [k, v] of m.groups) masters.groups.set(k, v);
    for (const [k, v] of m.voucherTypes ?? []) voucherTypes.set(k, v);
    for (const [k, v] of m.groupGst ?? []) groupGst.set(k, v);
    for (const [k, v] of m.stockGroups ?? []) stockGroups.set(k, v);
    for (const l of m.ledgers) if (!seenLedger.has(l.name.toLowerCase())) { seenLedger.add(l.name.toLowerCase()); masters.ledgers.push(l); }
    for (const s of m.stockItems) if (!seenItem.has(s.name.toLowerCase())) { seenItem.add(s.name.toLowerCase()); masters.stockItems.push(s); }
  }
  // A stock group in one file and its items in another.
  fromStockGroups(masters.stockItems, stockGroups);
  const seenVoucher = new Set<string>();
  const vouchers: TallyFileVoucher[] = [];
  for (const { xml } of all) {
    for (const v of parseTallyVouchersXml(xml, voucherTypes)) {
      if (seenVoucher.has(v.guid)) continue;
      seenVoucher.add(v.guid);
      vouchers.push(v);
    }
  }
  vouchers.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { company, masters, vouchers };
}

// ── What a file holds, for the screen ───────────────────────────────────────

export interface TallyFileSummary {
  company: string | null;
  groups: number;
  ledgers: number;
  parties: number;
  stockItems: number;
  vouchers: number;
  /** Vouchers that post: not cancelled, not optional, not orders or memos, with entries that balance. */
  posting: number;
  cancelled: number;
  nonAccounting: number;
  unbalanced: number;
  from: string | null;
  to: string | null;
  byType: { type: string; count: number; amountPaise: number }[];
}

/** A voucher that posts to the books: what the importer will try to bring in. */
export function postsToBooks(v: TallyFileVoucher): boolean {
  if (v.cancelled || v.optional || NON_ACCOUNTING_TYPES.has(v.baseType) || !v.lines.length) return false;
  const dr = v.lines.reduce((t, l) => t + l.debitPaise, 0);
  const cr = v.lines.reduce((t, l) => t + l.creditPaise, 0);
  return dr > 0 && dr === cr;
}

export function summariseTallyFile(f: TallyFile): TallyFileSummary {
  const byType = new Map<string, { count: number; amountPaise: number }>();
  let cancelled = 0, nonAccounting = 0, unbalanced = 0, posting = 0;
  for (const v of f.vouchers) {
    if (v.cancelled || v.optional) { cancelled++; continue; }
    if (NON_ACCOUNTING_TYPES.has(v.baseType) || !v.lines.length) { nonAccounting++; continue; }
    if (!postsToBooks(v)) { unbalanced++; continue; }
    posting++;
    const at = byType.get(v.voucherType) ?? { count: 0, amountPaise: 0 };
    at.count++;
    at.amountPaise += v.lines.reduce((t, l) => t + l.debitPaise, 0);
    byType.set(v.voucherType, at);
  }
  const parties = f.masters.ledgers.filter((l) => {
    let g = l.parent;
    for (let i = 0; i < 30 && g; i++) {
      if (/^sundry (debtors|creditors)$/i.test(g)) return true;
      g = f.masters.groups.get(g) ?? '';
    }
    return false;
  }).length;
  return {
    company: f.company,
    groups: f.masters.groups.size,
    ledgers: f.masters.ledgers.length,
    parties,
    stockItems: f.masters.stockItems.length,
    vouchers: f.vouchers.length,
    posting, cancelled, nonAccounting, unbalanced,
    from: f.vouchers[0]?.date ?? null,
    to: f.vouchers.at(-1)?.date ?? null,
    byType: [...byType].map(([type, v]) => ({ type, ...v })).sort((a, b) => b.count - a.count),
  };
}

/** Tally writes its XML in UTF-16; a saved copy may be UTF-8. For the browser's file picker. */
export const readTallyFile = readTextFile;
