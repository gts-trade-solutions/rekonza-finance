import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The proforma assistant: one answer in, the next question out.
//
// The client asked for a chatbot that makes a proforma invoice by asking, in
// this order: the company's name, its GST number, the address the GSTIN
// gives, goods or a service, the product (from the list or a new one), for
// goods the stock on hand, the quantity, the discount, and whether to send it
// by email or WhatsApp. This file is that conversation. Each turn reads the
// answer — a button pressed or something typed (lib/ai/proforma-parse.ts) —
// moves the state on (lib/ai/proforma-bot.ts) and asks the next question,
// with buttons for the likely answers.
//
// It reads and writes the books only through a ProformaPort: the company's
// own database (proforma-live.ts) or, on the online demo, the recorded sample
// company (proforma-demo.ts). Nothing is saved until the last answer, and the
// totals shown before it are the totals the saved proforma will carry: the
// preview is the real save, made and undone.
//
// When the customer is ready to buy, the same conversation turns a proforma
// into the tax invoice — right after making it, or later from the list of
// open proformas, or asked for in so many words ("convert PI/26-27/0003 to
// invoice"): which proforma, the invoice as it will be, email or WhatsApp.
// The invoice is raised the way the sales order's Ready for delivery button
// raises it, so it is the invoice the screens would have made.
// ─────────────────────────────────────────────────────────────────────────────

import { randomBytes } from 'node:crypto';
import { formatINR } from '../../money';
import { GST_RATES, stateName } from '../../tax/gst';
import { checkHsnCode, type HsnDigits } from '../../tax/hsn';
import { toUqc } from '../../tax/uqc';
import {
  ambiguousDiscount, asksForInvoice, asksForProforma, asksToMakeProforma, clearWinner, companyFromRequest, discountPct, findEmail, findGstin, findPhone,
  findStateCode, isDocNumber, isRestart, looksLikeAddress, proformaQuery, looksLikeGstin, rankByName, readDiscount, readQuantity, readRupeesPaise, readYesNo, sameDocNumber, saysUnregistered,
  scoreName, splitProductLine, type Discount,
} from '../../ai/proforma-parse';
import {
  BotLineSchema, BotStateSchema, isFinalStep, isInvoiceStep, type BotAnswer, type BotCustomer, type BotDraft, type BotInputKind, type BotLine,
  type BotLink, type BotMessage, type BotOption, type BotPreview, type BotProforma, type BotState, type BotTurn,
} from '../../ai/proforma-bot';

// ── What the assistant reads and writes through ──────────────────────────────

export interface PortCustomer {
  id: string;
  name: string;
  legalName: string | null;
  tradeName: string | null;
  gstin: string | null;
  city: string | null;
  stateCode: string | null;
}

export interface PortItem {
  id: string;
  kind: 'goods' | 'service';
  name: string;
  sku: string | null;
  hsnSac: string | null;
  uqc: string;
  ratePaise: number;
  gstRatePct: number;
}

export interface PortHsn {
  code: string;
  description: string;
  ratePct: number | null;
  uqc: string | null;
}

/** A GSTIN's details: the GST system's record, or what the number alone says (integrations/party-lookup.ts). */
export interface PortLookup {
  legalName: string | null;
  tradeName: string | null;
  status: string | null;
  taxpayerType: string | null;
  constitution: string | null;
  registeredOn: string | null;
  address: { line: string | null; city: string | null; district: string | null; stateCode: string; pincode: string | null } | null;
  source: 'gst-system' | 'lookup-service' | 'number';
  notice?: string;
}

export interface CustomerPrices {
  /** Item id → rate in paise, for the items the list prices. */
  prices: Record<string, number>;
  discounts: { itemId: string | null; minQty: number; discountPct: number }[];
}

export interface PortCreated {
  salesOrderId: string;
  salesOrderNumber: string;
  proformaNumber: string;
  totalPaise: number;
  addedCustomer: boolean;
  addedItems: string[];
}

export interface PortSent {
  /** What was done, one line each: "Emailed to …", "WhatsApp is ready …". */
  done: string[];
  /** What could not be done, and why. */
  problems: string[];
  links: BotLink[];
}

/** The tax invoice made from a proforma, with the challan that goes with its goods. */
export interface PortInvoiced {
  invoiceId: string;
  invoiceNumber: string;
  totalPaise: number;
  /** Saved for an admin's approval (an approval rule caught it): not posted, not sent. */
  heldForApproval: boolean;
  challanId: string | null;
  challanNumber: string | null;
}

export interface ProformaPort {
  demo: boolean;
  today: string;
  orgName: string;
  branchStateCode: string;
  hsnDigits: HsnDigits;
  /** Email can go from the app itself (SMTP is set up). */
  mailReady: boolean;
  customers(): Promise<PortCustomer[]>;
  recentCustomers(): Promise<PortCustomer[]>;
  customer(id: string): Promise<BotCustomer | null>;
  customerByGstin(gstin: string): Promise<PortCustomer | null>;
  lookupGstin(gstin: string): Promise<PortLookup>;
  items(kind: 'goods' | 'service'): Promise<PortItem[]>;
  /** The products this company sells most, for the buttons. */
  popularItems(kind: 'goods' | 'service'): Promise<PortItem[]>;
  item(id: string): Promise<PortItem | null>;
  /** A customer's price list: each item's rate for them, and the discounts it gives by quantity; null when they have none. */
  customerPrices(customerId: string): Promise<CustomerPrices | null>;
  /** On hand today, and already promised on open sales orders; null when the item is not stocked goods. */
  stock(itemId: string): Promise<{ onHand: number; onOrders: number } | null>;
  hsn(query: string, kind: 'goods' | 'service'): Promise<PortHsn[]>;
  /** The proforma exactly as it would be saved, without saving it. Throws an ApiError a person can act on. */
  preview(state: BotState): Promise<BotPreview>;
  /** Save it: the customer and products if new, the sales order and its proforma invoice. */
  create(state: BotState): Promise<PortCreated>;
  send(state: BotState, created: PortCreated): Promise<PortSent>;

  // ── A proforma turned into the tax invoice ──
  /** May raise the invoice: the right to edit sales, which the order's Ready for delivery button needs. */
  canInvoice: boolean;
  /** Proformas still to invoice (and that this person may see), newest first. */
  openProformas(): Promise<BotProforma[]>;
  /** One of them; on the demo with its lines, which the invoice is worked out from. */
  proforma(salesOrderId: string): Promise<(BotProforma & { lines?: BotLine[] }) | null>;
  /** The invoice exactly as it would be made, without making it. Throws an ApiError a person can act on. */
  invoicePreview(state: BotState): Promise<BotPreview>;
  /** Make it: the order marked Ready for delivery, its invoice and the challan for its goods. */
  makeInvoice(state: BotState): Promise<PortInvoiced>;
  sendInvoice(state: BotState, made: PortInvoiced): Promise<PortSent>;
}

// ── Small helpers ────────────────────────────────────────────────────────────

const inr = (paise: number) => formatINR(paise);
const qtyText = (n: number) => (Number.isInteger(n) ? n.toLocaleString('en-IN') : n.toLocaleString('en-IN', { maximumFractionDigits: 3 }));
const bold = (s: string) => `**${s.replace(/\*/g, '')}**`;
const said = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 200);
/** A person-facing problem (an ApiError's 4xx), as opposed to a fault to report. */
const personProblem = (err: unknown): string | null => {
  const e = err as { status?: number; message?: string; name?: string; issues?: { path: (string | number)[]; message: string }[] };
  if (e && e.name === 'ZodError' && Array.isArray(e.issues) && e.issues.length) {
    const i = e.issues[0];
    return `${i.path.length ? `${i.path.join(' ')}: ` : ''}${i.message}`;
  }
  return e && typeof e.status === 'number' && e.status >= 400 && e.status < 500 && e.message ? e.message : null;
};
/** Text from outside (a GST record) cut to what the state holds. */
const fit = (v: string | null | undefined, max: number) => (v ? v.replace(/\s+/g, ' ').trim().slice(0, max) || null : null);

export function freshState(): BotState {
  return {
    v: 1, key: randomBytes(12).toString('base64url'), step: 'company', customer: null, lines: [], draft: null,
    typed: null, editing: null, sendBy: null, email: null, phone: null, result: null, source: null, invoice: null,
  };
}

const dmy = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');

/** Said when someone who may make proformas may not raise the invoice. */
const NO_INVOICE_RIGHT = "Turning a proforma into the tax invoice needs the right to edit sales, the same right the sales order's Ready for delivery button needs. Ask your admin for it; you can still make proformas.";

function newCustomer(name: string): BotCustomer {
  return {
    id: null, name: said(name), gstin: null, legalName: null, tradeName: null, address: null, city: null, pincode: null,
    stateCode: null, treatment: 'unregistered', email: null, phone: null, gstStatus: null, constitution: null,
    registeredOn: null, source: 'typed',
  };
}

const customerHint = (c: PortCustomer) => [c.gstin, c.city ?? (c.stateCode ? stateName(c.stateCode) : null)].filter(Boolean).join(' · ') || undefined;

const itemHint = (i: PortItem) => `${inr(i.ratePaise)} / ${i.uqc} · GST ${i.gstRatePct}%`;

/** What a line comes to before GST, for the summary as the line is added. */
function lineTaxable(l: { ratePaise: number; qty: number; discountPct: number }) {
  const gross = Math.round(l.ratePaise * l.qty);
  return gross - Math.round((gross * l.discountPct) / 100);
}

// ── One turn ─────────────────────────────────────────────────────────────────

/**
 * The next turn. With no state, the conversation starts; an opening request
 * that names the company ("a proforma for Ravi Motors") answers the first
 * question at once.
 */
export async function proformaTurn(port: ProformaPort, prior: BotState | null, answer: BotAnswer | null): Promise<BotTurn> {
  const say: BotMessage[] = [];
  const text = answer?.text?.trim() ?? '';
  let st: BotState;

  const wantsInvoice = text ? asksForInvoice(text) : null;
  const inInvoicing = !!prior && isInvoiceStep(prior.step);
  // "Convert it to the tax invoice", "make the invoice from it now", typed once
  // a proforma is made: that proforma, as the button under it does.
  const invoiceIt = prior?.step === 'done' && !!prior.result && !!text && (wantsInvoice
    ? !wantsInvoice.query
    : /\binvoic/i.test(text) && /\b(it|this|that|same)\b/i.test(text) && /\b(convert|turn|change|make|raise|create|generate|move|do)\b/i.test(text));
  // "Convert PI/26-27/0003 to invoice", typed to start, at the first question,
  // after one is finished, or naming another proforma part way through one; or
  // the button that turns to invoicing; or "invoice for Kumar Steels" once an
  // invoice is made.
  const startInvoice = !invoiceIt && (answer?.choice === 'mode:invoice'
    || (!!wantsInvoice && (!prior || isFinalStep(prior.step) || prior.step === 'company' || prior.step === 'company-pick' || (inInvoicing && !!wantsInvoice.query)))
    || (prior?.step === 'inv-done' && !!text && !isRestart(text) && !asksForProforma(text) && !!companyFromRequest(text)));
  // A new proforma: asked for once one is finished ("a proforma for Kumar Steels"),
  // or in so many words part way through an invoice ("make a proforma for …").
  // Part way through an invoice, "the proforma for Kumar Steels" names the one to invoice.
  const restart = !invoiceIt && !startInvoice && (!prior || answer?.choice === 'restart' || (!!text && isRestart(text))
    || (!!text && !wantsInvoice && (
      (prior.step === 'done' && (asksForProforma(text) || !!companyFromRequest(text)))
      || (prior.step === 'inv-done' && asksForProforma(text))
      || (inInvoicing && asksToMakeProforma(text)))));
  if (startInvoice) {
    st = freshState();
    if (!port.canInvoice) {
      say.push({ text: NO_INVOICE_RIGHT, tone: 'warn' }, { text: greeting(port, !!prior) });
    } else {
      st.step = 'inv-pick';
      say.push({ text: invoiceGreeting(port) });
      const query = wantsInvoice ? wantsInvoice.query : text ? proformaQuery(text) : '';
      if (query) say.push(...(await handle(port, st, { text: query })));
    }
  } else if (restart) {
    st = freshState();
    say.push({ text: greeting(port, !!prior), options: port.canInvoice ? [{ id: 'mode:invoice', label: 'Or turn a proforma into the tax invoice' }] : undefined });
    // "Make a proforma for Ravi Motors": question 1 is answered already.
    const seed = text && !isRestart(text) ? companyFromRequest(text) ?? (asksForProforma(text) ? null : text) : null;
    if (seed) say.push(...(await handle(port, st, { text: seed })));
  } else {
    // Neither a start nor a restart: there is a conversation to carry on.
    const was = prior!;
    st = structuredClone(was);
    try {
      say.push(...(await handle(port, st, invoiceIt ? { choice: 'inv:this' } : answer ?? {})));
    } catch (err) {
      // Refused by a rule a person can act on (a GSTIN on a vendor, a code the
      // business's HSN setting does not take): say so, and ask the same again.
      const problem = personProblem(err);
      if (!problem) throw err;
      st = structuredClone(was);
      say.push({ text: problem, tone: 'warn' });
    }
  }

  // The state goes back to the browser and returns with the next answer: it
  // must still be one the schema takes, or every later turn would be refused.
  if (!BotStateSchema.safeParse(st).success) {
    st = prior ? structuredClone(prior) : freshState();
    say.push({ text: "I couldn't use that answer. Try it another way, or tap Start over.", tone: 'warn' });
  }
  const asked = await ask(port, st);
  say.push(...asked.messages);
  return { state: st, messages: say, input: asked.input, demo: port.demo };
}

function greeting(port: ProformaPort, again: boolean) {
  const lead = again
    ? 'A new proforma, then.'
    : `I'll make the proforma invoice with you: nine quick questions, and nothing is saved until you say so at the end.`;
  return port.demo
    ? `${lead} This is the online demo, so I use the sample company's customers and items, and nothing is saved or sent.`
    : lead;
}

function invoiceGreeting(port: ProformaPort) {
  const lead = "I'll turn a proforma into the tax invoice with you: pick the proforma, check the invoice, then send it. Nothing is made until you say so.";
  return port.demo ? `${lead} This is the online demo, so nothing is saved or sent.` : lead;
}

// ── Reading an answer ────────────────────────────────────────────────────────

async function handle(port: ProformaPort, st: BotState, a: BotAnswer): Promise<BotMessage[]> {
  const text = a.text?.trim() ?? '';
  const choice = a.choice ?? '';
  if (!text && !choice) return [];
  switch (st.step) {
    case 'company':
    case 'company-pick':
      return answerCompany(port, st, choice, text);
    case 'gstin':
      return answerGstin(port, st, choice, text);
    case 'address':
      return answerAddress(st, choice, text);
    case 'address-text':
      return answerAddressText(st, choice, text);
    case 'state':
      return answerState(port, st, choice, text);
    case 'kind':
      return answerKind(port, st, choice, text);
    case 'product':
    case 'product-pick':
      return answerProduct(port, st, choice, text);
    case 'new-hsn':
      return answerHsn(port, st, choice, text);
    case 'new-gst':
      return answerGst(st, choice, text);
    case 'new-unit':
      return answerUnit(st, choice, text);
    case 'new-rate':
      return answerRate(st, text);
    case 'qty':
      return answerQty(st, text);
    case 'discount':
      return answerDiscount(st, choice, text);
    case 'more':
      return answerMore(port, st, choice, text);
    case 'review':
      return answerReview(st, choice, text);
    case 'change':
      return answerChange(st, choice, text);
    case 'send':
    case 'inv-send':
      return answerSend(port, st, choice, text);
    case 'email':
    case 'inv-email':
      return answerEmail(port, st, text);
    case 'phone':
    case 'inv-phone':
      return answerPhone(port, st, text);
    case 'done':
      if (choice === 'inv:this') return invoiceThisOne(port, st);
      return [{ text: `${st.result?.proformaNumber ?? 'The proforma'} is made. Tap **Make another proforma** to start a new one.` }];
    case 'inv-pick':
      return answerInvoicePick(port, st, choice, text);
    case 'inv-review':
      return answerInvoiceReview(port, st, choice, text);
    case 'inv-done':
      return [{ text: `${st.invoice?.invoiceNumber ?? 'The invoice'} is made. Tap **Invoice another proforma**, or **Make a new proforma**.` }];
  }
}

// 1. Company name ─────────────────────────────────────────────────────────────

async function pickCustomer(port: ProformaPort, st: BotState, id: string, lead?: string): Promise<BotMessage[]> {
  const c = await port.customer(id);
  if (!c) {
    st.step = 'company';
    return [{ text: 'That customer is not in the book any more. Type the company name again.', tone: 'warn' }];
  }
  st.customer = c;
  st.typed = null;
  st.step = afterCustomer(st);
  const note = c.gstin
    ? 'Their GST number and address are already on file, so questions 2 and 3 are answered.'
    : 'No GST number on file: the proforma goes as to an unregistered buyer.';
  return [{
    text: `${lead ? `${lead} ` : ''}${bold(c.name)} it is.`,
    card: { type: 'customer', customer: c, stateName: c.stateCode ? stateName(c.stateCode) : '—', note },
  }];
}

async function answerCompany(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  if (choice.startsWith('cust:')) return pickCustomer(port, st, choice.slice(5));
  if (choice === 'newco' && st.typed) {
    st.customer = newCustomer(st.typed);
    st.typed = null;
    st.step = 'gstin';
    return [{ text: `${bold(st.customer.name)} is new: I'll add them to your customers with the proforma.` }];
  }
  if (!text) return [];

  // A GSTIN pasted here, with or without the name: question 2 answered too.
  const g = findGstin(text);
  if (g) {
    if (!g.valid) return [{ text: `${g.gstin} has a last character that does not match the rest: check it for a typo.`, tone: 'warn' }];
    const on = await port.customerByGstin(g.gstin);
    if (on) return pickCustomer(port, st, on.id, `${g.gstin} is already your customer.`);
    st.customer = newCustomer(g.rest || g.gstin);
    return applyGstin(port, st, g.gstin, !g.rest);
  }
  if (looksLikeGstin(text)) return [{ text: 'That looks like a GST number but is not one: a GSTIN is 15 characters, like 33AABCR1234A1Z5.', tone: 'warn' }];

  // "for Ravi Motors", "customer: Ravi Motors" — but "Client Solutions" keeps its first word.
  const name = said(text.replace(/^(?:(?:for|to)\s+(?=\S)|(?:customer|company|client)\s*[:-]\s*)/i, ''));
  if (name.length < 2) return [{ text: 'Type the company name, as it should print on the proforma.', tone: 'warn' }];
  const ranked = rankByName(name, await port.customers(), (c) => [c.name, c.legalName, c.tradeName]);
  const winner = clearWinner(ranked, 0.97);
  if (winner) return pickCustomer(port, st, winner.id);
  if (ranked.length) {
    st.typed = name;
    st.step = 'company-pick';
    return [];
  }
  st.customer = newCustomer(name);
  st.typed = null;
  st.step = 'gstin';
  return [{ text: `${bold(name)} is not in your customers yet: I'll add them with the proforma.` }];
}

// 2. GST number ──────────────────────────────────────────────────────────────

async function applyGstin(port: ProformaPort, st: BotState, gstin: string, nameFromRecord: boolean): Promise<BotMessage[]> {
  const c = st.customer!;
  let d: PortLookup;
  try {
    d = await port.lookupGstin(gstin);
  } catch (err) {
    const problem = personProblem(err);
    if (problem && /check|typo|not a gstin|last character/i.test(problem)) return [{ text: problem, tone: 'warn' }];
    d = { legalName: null, tradeName: null, status: null, taxpayerType: null, constitution: null, registeredOn: null, address: null, source: 'number', notice: problem ?? undefined };
  }
  const type = d.taxpayerType ?? '';
  const state = d.address?.stateCode && /^\d\d$/.test(d.address.stateCode) ? d.address.stateCode : gstin.slice(0, 2);
  const pin = d.address?.pincode?.replace(/\s/g, '') ?? null;
  Object.assign(c, {
    gstin,
    stateCode: state,
    legalName: fit(d.legalName, 200),
    tradeName: fit(d.tradeName, 200),
    address: fit(d.address?.line, 500),
    city: fit(d.address?.city ?? d.address?.district, 100),
    pincode: pin && /^[1-9]\d{5}$/.test(pin) ? pin : null,
    gstStatus: fit(d.status, 30),
    constitution: fit(d.constitution, 60),
    registeredOn: d.registeredOn && /^\d{4}-\d{2}-\d{2}$/.test(d.registeredOn) ? d.registeredOn : null,
    treatment: /\bsez\b/i.test(type) ? (/developer/i.test(type) ? 'sez_developer' : 'sez')
      : /composition/i.test(type) ? 'registered_composition'
      : /tax deductor|\btds\b/i.test(type) ? 'tax_deductor'
      : /\buin\b|united nations|embassy|consulate/i.test(type) ? 'uin'
      : 'registered',
    source: d.source,
  } satisfies Partial<BotCustomer>);
  if (nameFromRecord) c.name = said(d.tradeName || d.legalName || gstin);
  st.typed = null;

  const out: BotMessage[] = [];
  if (d.status && !/^active$/i.test(d.status)) {
    out.push({ text: `The GST records show this registration as ${bold(d.status)}. Check with ${c.name} before you bill them on it.`, tone: 'warn' });
  }
  if (c.address) {
    st.step = 'address';
  } else {
    st.step = 'address-text';
    out.push({
      text: d.notice
        ? `I couldn't read the GST records just now (${d.notice.replace(/\.$/, '')}), so only the state, ${stateName(c.stateCode!)}, came from the number.`
        : `The GST records are not connected here, so only the state, ${stateName(c.stateCode!)}, and the PAN came from the number.`,
      tone: d.notice ? 'warn' : undefined,
    });
  }
  return out;
}

async function answerGstin(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  const c = st.customer!;
  if (choice === 'gst:none' || (text && saysUnregistered(text))) {
    Object.assign(c, { gstin: null, treatment: 'unregistered', legalName: null, tradeName: null, gstStatus: null, source: 'typed' } satisfies Partial<BotCustomer>);
    st.step = 'address-text';
    return [{ text: `${bold(c.name)} is not registered for GST: no GSTIN on the proforma.` }];
  }
  if (!text) return [];
  const g = findGstin(text);
  if (!g) {
    return [{
      text: looksLikeGstin(text)
        ? 'That is not a GSTIN: 15 characters, like 33AABCR1234A1Z5 (two digits, the PAN, then three more).'
        : `Type ${c.name}'s 15-character GSTIN, or tap ${bold('Not registered for GST')}.`,
      tone: 'warn',
    }];
  }
  if (!g.valid) return [{ text: `${g.gstin}'s last character does not match the rest: check it for a typo.`, tone: 'warn' }];
  const on = await port.customerByGstin(g.gstin);
  if (on) return pickCustomer(port, st, on.id, `${g.gstin} belongs to ${bold(on.name)}, already your customer, so I'll use them rather than add them twice.`);
  return applyGstin(port, st, g.gstin, false);
}

/** Where the conversation goes once the customer is settled: the items, or back to the proforma when it has some. */
const afterCustomer = (st: BotState) => (st.lines.length ? 'review' : 'kind');

// 3. Address ─────────────────────────────────────────────────────────────────

function answerAddress(st: BotState, choice: string, text: string): BotMessage[] {
  const yn = text ? readYesNo(text) : null;
  if (choice === 'addr:ok' || yn === true) {
    st.step = afterCustomer(st);
    return [];
  }
  if (choice === 'addr:edit' || yn === false) {
    st.step = 'address-text';
    return [];
  }
  // A different address typed straight away: only when it reads as one, so a
  // "yes please" or "use this one" is never saved as the address.
  if (text && looksLikeAddress(text)) return answerAddressText(st, '', text);
  if (text) return [{ text: `Tap ${bold('Use this address')}, or type the whole address: street, city and PIN code.`, tone: 'warn' }];
  return [];
}

function answerAddressText(st: BotState, choice: string, text: string): BotMessage[] {
  const c = st.customer!;
  if (choice === 'addr:skip') {
    st.step = c.stateCode ? afterCustomer(st) : 'state';
    return [];
  }
  if (!text) return [];
  if (text.length < 5 || readYesNo(text) !== null) return [{ text: `Type the street, city and PIN code, as it should print, or tap ${bold('Skip the address')}.`, tone: 'warn' }];
  c.address = text.slice(0, 500);
  c.pincode = text.match(/\b[1-9]\d{2}\s?\d{3}\b/)?.[0].replace(/\s/, '') ?? c.pincode;
  if (c.source === 'gst-system' || c.source === 'lookup-service') c.source = 'typed';
  // A GSTIN decides the state; without one, the address does, if it names one.
  if (!c.gstin) c.stateCode = findStateCode(text) ?? c.stateCode;
  st.step = c.stateCode ? afterCustomer(st) : 'state';
  return c.stateCode && !c.gstin ? [{ text: `Place of supply: ${bold(stateName(c.stateCode))}.` }] : [];
}

function answerState(port: ProformaPort, st: BotState, choice: string, text: string): BotMessage[] {
  const code = choice.startsWith('state:') ? choice.slice(6) : text ? findStateCode(text) : null;
  if (!code || !/^\d\d$/.test(code)) return text ? [{ text: `I don't know that state. Type its name, like ${stateName(port.branchStateCode)} or Karnataka.`, tone: 'warn' }] : [];
  st.customer!.stateCode = code;
  st.step = afterCustomer(st);
  return [{ text: `Place of supply: ${bold(stateName(code))}.` }];
}

// 4. Goods or service ────────────────────────────────────────────────────────

async function answerKind(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  let kind: 'goods' | 'service' | null = choice === 'kind:goods' ? 'goods' : choice === 'kind:service' ? 'service' : null;
  if (!kind && text) {
    const t = text.toLowerCase();
    if (/^(goods?|products?|materials?|items?|spares?|parts?|stock|g)$/.test(t)) kind = 'goods';
    else if (/^(services?|labou?r|work|repairs?|consulting|consultancy|installation|fees?|amc|jobs?|s)$/.test(t)) kind = 'service';
    else {
      // A product named straight away: take its kind from the list.
      const found = await findAnyItem(port, text);
      if (found) return found(st);
      return [{ text: 'Is it goods (something you deliver) or a service (work you do)? Tap one.', tone: 'warn' }];
    }
  }
  if (!kind) return [];
  st.draft = { kind };
  st.step = 'product';
  return [];
}

/** A product named where the question was something else: a clear match in either list, taken up as if picked. */
async function findAnyItem(port: ProformaPort, text: string): Promise<((st: BotState) => Promise<BotMessage[]>) | null> {
  const all = [...(await port.items('goods')), ...(await port.items('service'))];
  const whole = wholeName(text, all);
  if (whole) return (st) => pickItem(port, st, whole);
  const split = splitProductLine(text);
  if (split.name.length < 2) return null;
  const winner = clearWinner(rankByName(split.name, all, (i) => [i.name, i.sku]));
  return winner ? (st) => pickItem(port, st, winner, split) : null;
}

/** The item whose whole name (or code) is what was typed, numbers and all: "Cement 50 kg bag" is that item, not 50 of "Cement bag". */
function wholeName(text: string, list: PortItem[]): PortItem | null {
  const t = text.trim().toLowerCase();
  const exact = list.filter((i) => i.name.toLowerCase() === t || (i.sku && i.sku.toLowerCase() === t));
  if (exact.length === 1) return exact[0];
  const close = list.filter((i) => scoreName(text, i.name) >= 0.99);
  return close.length === 1 ? close[0] : null;
}

type Extra = { qty: number | null; discount: Discount | null; ratePaise?: number | null };
const NONE: Extra = { qty: null, discount: null, ratePaise: null };

// 5. Product ─────────────────────────────────────────────────────────────────

async function pickItem(port: ProformaPort, st: BotState, item: PortItem, extra: Extra = NONE): Promise<BotMessage[]> {
  const stock = item.kind === 'goods' ? await port.stock(item.id) : null;
  // The customer's own price list prices it, as the sales order form does.
  const terms = st.customer?.id ? await port.customerPrices(st.customer.id) : null;
  const listed = terms?.prices[item.id];
  const rate = listed ?? item.ratePaise;
  st.draft = {
    kind: item.kind, itemId: item.id, name: item.name, hsnSac: item.hsnSac, uqc: item.uqc,
    // No price on file (₹0): asked, not quoted free.
    ratePaise: rate > 0 ? rate : undefined, gstRatePct: item.gstRatePct, inStock: stock?.onHand ?? null,
  };
  st.typed = null;
  const out: BotMessage[] = [];
  const priced = listed !== undefined && listed !== item.ratePaise ? ` ${inr(listed)} / ${item.uqc} from ${st.customer!.name}'s price list.` : '';
  // 6. For goods, the stock on hand.
  if (stock) {
    out.push({
      text: `${bold(item.name)}: here is the stock.${priced}`,
      card: { type: 'stock', name: item.name, uqc: item.uqc, onHand: stock.onHand, onOrders: stock.onOrders, ratePaise: rate },
    });
  } else {
    out.push({ text: `${bold(item.name)} · ${itemHint({ ...item, ratePaise: rate })}${item.kind === 'goods' ? ' · stock is not kept for it' : ''}.${priced}` });
  }
  if (!(rate > 0) && !extra.ratePaise) out.push({ text: `${bold(item.name)} has no selling price on file.` });
  return [...out, ...(await carryOn(st, extra))];
}

/** After a product: the quantity and discount said with it are taken, and only what is missing asked. */
async function carryOn(st: BotState, extra: Extra): Promise<BotMessage[]> {
  const d = st.draft!;
  if (extra.ratePaise) d.ratePaise = extra.ratePaise;
  if (extra.qty) d.qty = extra.qty;
  if (extra.discount) d.discountLabel = discountWords(extra.discount);
  if (d.ratePaise === undefined || d.gstRatePct === undefined || !d.uqc) {
    st.step = d.hsnSac === undefined ? 'new-hsn' : d.gstRatePct === undefined ? 'new-gst' : !d.uqc ? 'new-unit' : 'new-rate';
    return [];
  }
  if (!d.qty) {
    st.step = 'qty';
    return stockWarning(d);
  }
  if (d.discountLabel === undefined) {
    st.step = 'discount';
    return stockWarning(d);
  }
  return [...stockWarning(d), ...finishLine(st)];
}

const discountWords = (d: Discount) =>
  d.kind === 'none' ? 'No discount' : d.kind === 'pct' ? `${d.pct}%` : `${inr(d.paise)} off`;

function stockWarning(d: BotDraft): BotMessage[] {
  if (!d.qty || d.inStock === null || d.inStock === undefined || d.qty <= d.inStock) return [];
  return [{
    text: `Only ${qtyText(Math.max(0, d.inStock))} ${d.uqc} in stock against ${qtyText(d.qty)}. A proforma does not move stock, so you can still quote it; the goods are needed before delivery.`,
    tone: 'warn',
  }];
}

async function answerProduct(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  const d = st.draft ?? (st.draft = { kind: 'goods' });
  if (choice.startsWith('item:')) {
    const item = await port.item(choice.slice(5));
    if (!item) return [{ text: 'That product is not in the list any more. Type its name.', tone: 'warn' }];
    const extra = st.typed ? splitProductLine(st.typed) : NONE;
    return pickItem(port, st, item, extra);
  }
  if (choice === 'newitem' && st.typed) return newProduct(st, splitProductLine(st.typed));
  if (!text) return [];

  const list = await port.items(d.kind);
  const whole = wholeName(text, list);
  if (whole) return pickItem(port, st, whole);
  const split = splitProductLine(text);
  const name = split.name || text;
  if (name.length < 2) return [{ text: 'Type the product name, as it should print on the proforma.', tone: 'warn' }];
  const byCode = list.find((i) => i.sku && i.sku.toLowerCase() === name.toLowerCase());
  if (byCode) return pickItem(port, st, byCode, split);
  const ranked = rankByName(name, list, (i) => [i.name, i.sku]);
  const winner = clearWinner(ranked);
  if (winner) return pickItem(port, st, winner, split);
  if (ranked.length) {
    st.typed = said(text);
    st.step = 'product-pick';
    return [];
  }
  // Perhaps it is on the other list: a service asked for under goods.
  const other = d.kind === 'goods' ? 'service' : 'goods';
  const there = clearWinner(rankByName(name, await port.items(other), (i) => [i.name, i.sku]));
  if (there) {
    const out = await pickItem(port, st, there, split);
    return [{ text: `${bold(there.name)} is on your list as ${other === 'goods' ? 'goods' : 'a service'}, so I've taken it as one.` }, ...out];
  }
  return newProduct(st, split);
}

function newProduct(st: BotState, split: { name: string; qty: number | null; discount: Discount | null; ratePaise?: number | null }): BotMessage[] {
  const kind = st.draft?.kind ?? 'goods';
  const name = said(split.name);
  st.draft = { kind, itemId: null, name, inStock: null, uqc: kind === 'service' ? 'OTH' : undefined };
  if (split.ratePaise) st.draft.ratePaise = split.ratePaise;
  if (split.qty) st.draft.qty = split.qty;
  if (split.discount) st.draft.discountLabel = discountWords(split.discount);
  st.typed = null;
  st.step = 'new-hsn';
  return [{ text: `${bold(name)} is a new product: I'll add it to your Items with the proforma. A few details first.` }];
}

async function answerHsn(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  const d = st.draft!;
  let code: string | null | undefined;
  if (choice === 'hsn:skip' || (text && /^(skip|no|none|don'?t know|dont know|na|n\/a|not sure)$/i.test(text))) code = null;
  else if (choice.startsWith('hsn:')) code = choice.slice(4);
  else if (text && /^\d[\d\s]*$/.test(text)) code = text.replace(/\s/g, '');
  else if (text) {
    // Words: search the HSN list with them instead of the product's name.
    st.typed = said(text);
    return [];
  }
  if (code === undefined) return [];

  if (code) {
    const check = checkHsnCode(code, { digits: port.hsnDigits, kind: d.kind });
    if (!check.ok) return [{ text: check.problem ?? `${code} is not an HSN or SAC code.`, tone: 'warn' }];
    const hit = (await port.hsn(code, d.kind)).find((h) => h.code === code);
    if (hit?.ratePct !== null && hit?.ratePct !== undefined && d.gstRatePct === undefined) d.gstRatePct = hit.ratePct;
    if (hit?.uqc && d.kind === 'goods' && !d.uqc) d.uqc = toUqc(hit.uqc) ?? undefined;
  }
  d.hsnSac = code;
  st.typed = null;
  return carryOn(st, NONE);
}

function answerGst(st: BotState, choice: string, text: string): Promise<BotMessage[]> | BotMessage[] {
  const raw = choice.startsWith('rate:') ? Number(choice.slice(5)) : text ? Number((text.match(/\d+(\.\d+)?/) ?? [''])[0]) : NaN;
  if (!Number.isFinite(raw) || !(GST_RATES as readonly number[]).includes(raw)) {
    return text || choice ? [{ text: `GST rates are ${GST_RATES.join('%, ')}%. Tap one.`, tone: 'warn' }] : [];
  }
  st.draft!.gstRatePct = raw;
  return carryOn(st, NONE);
}

function answerUnit(st: BotState, choice: string, text: string): Promise<BotMessage[]> | BotMessage[] {
  const unit = choice.startsWith('unit:') ? choice.slice(5) : text ? toUqc(text) : null;
  if (!unit) return text ? [{ text: 'That is not a GST unit. Tap one, or type one like PCS, NOS, KGS or MTR.', tone: 'warn' }] : [];
  st.draft!.uqc = unit;
  return carryOn(st, NONE);
}

function answerRate(st: BotState, text: string): Promise<BotMessage[]> | BotMessage[] {
  if (!text) return [];
  const paise = readRupeesPaise(text);
  if (paise === null) return [{ text: 'Type the rate in rupees, like 450 or 1,250.50.', tone: 'warn' }];
  st.draft!.ratePaise = paise;
  const out = paise === 0 ? [{ text: 'A rate of ₹0: it goes on the proforma free of charge.', tone: 'warn' as const }] : [];
  return carryOn(st, NONE).then((m) => [...out, ...m]);
}

// 7. Quantity ────────────────────────────────────────────────────────────────

function answerQty(st: BotState, text: string): Promise<BotMessage[]> | BotMessage[] {
  if (!text) return [];
  // "10", "10 nos", "2 dozen", "1 lakh", or with the discount: "10 nos 5%".
  const split = splitProductLine(text);
  const qty = split.qty ?? readQuantity(split.name || text);
  if (!qty || qty > 1e9) return [{ text: `Type how many ${st.draft?.uqc ?? 'units'}, like 10.`, tone: 'warn' }];
  st.draft!.qty = qty;
  return carryOn(st, { qty: null, discount: split.discount, ratePaise: split.ratePaise });
}

// 8. Discount ────────────────────────────────────────────────────────────────

function answerDiscount(st: BotState, choice: string, text: string): BotMessage[] {
  const d = st.draft!;
  // "75" could be ₹75 or 75%: asked, not guessed.
  const unsure = text ? ambiguousDiscount(text) : null;
  if (unsure !== null) {
    return [{
      text: `${unsure}: is that ${unsure}% or ${inr(unsure * 100)} off?`,
      tone: 'warn',
      options: [{ id: `disc:${unsure}`, label: `${unsure}%` }, { id: `disc:amt:${Math.round(unsure * 100)}`, label: `${inr(unsure * 100)} off` }],
    }];
  }
  const disc: Discount | null = choice === 'disc:none' ? { kind: 'none' }
    : choice.startsWith('disc:amt:') ? { kind: 'amount', paise: Number(choice.slice(9)) }
    : choice.startsWith('disc:') ? { kind: 'pct', pct: Number(choice.slice(5)) }
    : text ? readDiscount(text) : null;
  if (disc && ((disc.kind === 'pct' && !(disc.pct >= 0 && disc.pct <= 100)) || (disc.kind === 'amount' && !(disc.paise >= 0)))) return [];
  if (!disc) return text ? [{ text: 'Type the discount as 10% or ₹500, or tap No discount.', tone: 'warn' }] : [];
  const gross = Math.round((d.ratePaise ?? 0) * (d.qty ?? 0));
  const pct = discountPct(disc, gross);
  if (pct === null) return [{ text: `That is more than the line is worth (${inr(gross)}).`, tone: 'warn' }];
  d.discountLabel = discountWords(disc);
  d.discountPct = pct;
  return finishLine(st);
}

/** The line put together, added (or put back where it was, after a change) and summed up. */
function finishLine(st: BotState): BotMessage[] {
  const d = st.draft!;
  if (d.discountPct === undefined) {
    const disc = d.discountLabel ? readDiscount(d.discountLabel.replace(/ off$/, '')) : null;
    const gross = Math.round((d.ratePaise ?? 0) * (d.qty ?? 0));
    const pct = disc ? discountPct(disc, gross) : 0;
    if (pct === null) {
      d.discountLabel = undefined;
      st.step = 'discount';
      return [{ text: `That discount is more than the line is worth (${inr(gross)}).`, tone: 'warn' }];
    }
    d.discountPct = pct;
  }
  const line = BotLineSchema.parse({
    hsnSac: null, inStock: null, ...d,
    discountLabel: d.discountLabel && d.discountLabel !== 'No discount' ? d.discountLabel : null,
  });
  if (st.editing !== null) {
    st.lines.splice(Math.min(st.editing, st.lines.length), 0, line);
    st.editing = null;
    st.step = 'review';
  } else {
    st.lines.push(line);
    st.step = 'more';
  }
  st.draft = null;
  const off = line.discountPct ? ` less ${line.discountLabel ?? `${line.discountPct}%`}` : '';
  return [{
    text: `Added ${bold(line.name)}: ${qtyText(line.qty)} ${line.uqc} × ${inr(line.ratePaise)}${off} = ${inr(lineTaxable(line))} + GST ${line.gstRatePct}%.`,
    tone: 'ok',
  }];
}

async function answerMore(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  const yn = choice === 'more:yes' ? true : choice === 'more:no' ? false : text ? readYesNo(text) : null;
  if (yn === true) {
    st.step = 'kind';
    return [];
  }
  if (yn === false) {
    st.step = 'review';
    return [];
  }
  if (!text) return [];
  // The next product named straight away.
  const found = await findAnyItem(port, text);
  if (found) return found(st);
  return [{ text: 'Tap Add another item, or No to see the proforma.', tone: 'warn' }];
}

// Review and changes ─────────────────────────────────────────────────────────

function answerReview(st: BotState, choice: string, text: string): BotMessage[] {
  const yn = choice === 'review:ok' ? true : choice === 'review:change' ? false : text ? readYesNo(text) : null;
  if (yn === true) st.step = 'send';
  else if (yn === false || /\b(change|edit|wrong|fix|remove|add|delete|different)\b/i.test(text)) st.step = 'change';
  else if (text) return [{ text: `Tap ${bold('Looks right')} to go on, or ${bold('Change something')}.`, tone: 'warn' }];
  return [];
}

function answerChange(st: BotState, choice: string, text: string): BotMessage[] {
  const at = (prefix: string) => (choice.startsWith(prefix) ? Number(choice.slice(prefix.length)) : -1);
  if (choice === 'chg:customer') {
    // The email and number were the old customer's: asked again for the new one.
    st.customer = null;
    st.email = null;
    st.phone = null;
    st.sendBy = null;
    st.step = 'company';
    return [];
  }
  if (choice === 'chg:add') {
    st.step = 'kind';
    return [];
  }
  if (choice === 'chg:back' || (text && readYesNo(text) === false)) {
    st.step = 'review';
    return [];
  }
  const edit = at('chg:line:');
  if (edit >= 0 && st.lines[edit]) {
    const l = st.lines.splice(edit, 1)[0];
    st.draft = { ...l, qty: undefined, discountPct: undefined, discountLabel: undefined };
    st.editing = edit;
    st.step = 'qty';
    return [{ text: `Changing ${bold(l.name)}: it was ${qtyText(l.qty)} ${l.uqc}${l.discountPct ? `, ${l.discountLabel ?? `${l.discountPct}%`} off` : ''}.` }];
  }
  const rate = at('chg:rate:');
  if (rate >= 0 && st.lines[rate]) {
    const l = st.lines.splice(rate, 1)[0];
    // The quantity and discount stay; a ₹ discount is worked out again on the new rate.
    st.draft = { ...l, ratePaise: undefined, discountPct: undefined, discountLabel: l.discountLabel ?? 'No discount' };
    st.editing = rate;
    st.step = 'new-rate';
    return [{ text: `Changing the rate of ${bold(l.name)}: it was ${inr(l.ratePaise)} / ${l.uqc}.` }];
  }
  const remove = at('chg:remove:');
  if (remove >= 0 && st.lines[remove]) {
    const [l] = st.lines.splice(remove, 1);
    st.step = st.lines.length ? 'review' : 'kind';
    return [{ text: `Removed ${bold(l.name)}.${st.lines.length ? '' : ' The proforma needs at least one item.'}` }];
  }
  return [];
}

// 9. Send ────────────────────────────────────────────────────────────────────

async function answerSend(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  let how = choice.startsWith('send:') ? (choice.slice(5) as BotState['sendBy']) : null;
  if (!how && text) {
    const t = text.toLowerCase();
    const email = findEmail(text);
    const phone = email ? null : findPhone(text);
    if (email) { st.email = email; how = /whats\s?app|\bwa\b/.test(t) ? 'both' : 'email'; }
    else if (phone) { st.phone = phone; how = /e-?mail|mail/.test(t) ? 'both' : 'whatsapp'; }
    else if (/\bboth\b|e-?mail.*whats|whats.*e-?mail/.test(t)) how = 'both';
    else if (/whats\s?app|\bwa\b|\bwhatsup\b/.test(t)) how = 'whatsapp';
    else if (/e-?mail|\bmail\b/.test(t)) how = 'email';
    else if (/^(no|none|don'?t send|do not send|just create|create( only)?|just make|make it( only)?$|later|not now|skip)\b/.test(t)) how = 'none';
  }
  if (!how || !['email', 'whatsapp', 'both', 'none'].includes(how)) {
    return text ? [{ text: `Tap Email, WhatsApp, both, or ${isInvoiceStep(st.step) ? 'make' : 'create'} it without sending.`, tone: 'warn' }] : [];
  }
  st.sendBy = how;
  return nextContactOrCreate(port, st);
}

async function nextContactOrCreate(port: ProformaPort, st: BotState): Promise<BotMessage[]> {
  const c = st.customer!;
  const invoicing = isInvoiceStep(st.step);
  if ((st.sendBy === 'email' || st.sendBy === 'both') && !(st.email ??= c.email)) {
    st.step = invoicing ? 'inv-email' : 'email';
    return [];
  }
  if ((st.sendBy === 'whatsapp' || st.sendBy === 'both') && !(st.phone ??= c.phone)) {
    st.step = invoicing ? 'inv-phone' : 'phone';
    return [];
  }
  return invoicing ? makeInvoice(port, st) : create(port, st);
}

async function answerEmail(port: ProformaPort, st: BotState, text: string): Promise<BotMessage[]> {
  if (!text) return [];
  const email = findEmail(text);
  if (!email) return [{ text: 'That email address does not look right. Type it like accounts@company.com.', tone: 'warn' }];
  st.email = email;
  return nextContactOrCreate(port, st);
}

async function answerPhone(port: ProformaPort, st: BotState, text: string): Promise<BotMessage[]> {
  if (!text) return [];
  const phone = findPhone(text);
  if (!phone) return [{ text: 'Type the 10-digit mobile number, like 98400 12345 (or with its country code).', tone: 'warn' }];
  st.phone = phone;
  return nextContactOrCreate(port, st);
}

async function create(port: ProformaPort, st: BotState): Promise<BotMessage[]> {
  let made: PortCreated;
  try {
    made = await port.create(st);
  } catch (err) {
    const problem = personProblem(err);
    if (!problem) throw err;
    st.step = 'review';
    return [{ text: `I couldn't create it: ${problem}`, tone: 'error' }];
  }
  st.result = { salesOrderId: made.salesOrderId, salesOrderNumber: made.salesOrderNumber, proformaNumber: made.proformaNumber, totalPaise: made.totalPaise };
  st.step = 'done';

  let sent: PortSent = { done: [], problems: [], links: [] };
  if (st.sendBy && st.sendBy !== 'none') {
    // The proforma is saved by now: a send that fails is told, never mistaken for the save failing.
    try {
      sent = await port.send(st, made);
    } catch (err) {
      sent.problems.push(`${made.proformaNumber} is made, but sending it failed (${personProblem(err) ?? 'the server could not send it'}). Open it below and send it from the sales order.`);
    }
  }

  const extras = [
    made.addedCustomer ? `${st.customer!.name} added to your customers` : null,
    made.addedItems.length ? `${made.addedItems.join(', ')} added to your Items` : null,
  ].filter(Boolean);
  const links: BotLink[] = [
    ...sent.links,
    ...(port.demo ? [] : [
      { label: 'Open the proforma', href: `/print/sales-order/${made.salesOrderId}?as=proforma`, primary: !sent.links.some((l) => l.primary) },
      { label: `Sales order ${made.salesOrderNumber}`, href: `/sales/sales-orders/${made.salesOrderId}` },
    ]),
  ];
  const out: BotMessage[] = [{
    text: port.demo
      ? `This is the online demo, so nothing was saved or sent. On your own company, the proforma below is made now, on a sales order at the stage Proforma sent.`
      : `Done. ${bold(made.proformaNumber)} is made, on sales order ${made.salesOrderNumber} at the stage Proforma sent.${extras.length ? ` ${extras.join('; ')}.` : ''}`,
    tone: 'ok',
    card: {
      type: 'done', proformaNumber: made.proformaNumber, salesOrderNumber: made.salesOrderNumber, customerName: st.customer!.name,
      totalPaise: made.totalPaise, sent: sent.done, demo: port.demo,
    },
    links,
  }];
  for (const p of sent.problems) out.push({ text: p, tone: 'warn' });
  return out;
}

// ── A proforma turned into the tax invoice ───────────────────────────────────

/** Back to choosing a proforma, nothing of the last one kept. */
function backToPick(st: BotState) {
  st.source = null;
  st.invoice = null;
  st.sendBy = null;
  st.typed = null;
  st.step = 'inv-pick';
}

/** The proforma this conversation has just made, invoiced now. */
async function invoiceThisOne(port: ProformaPort, st: BotState): Promise<BotMessage[]> {
  if (!port.canInvoice) return [{ text: NO_INVOICE_RIGHT, tone: 'warn' }];
  const r = st.result;
  if (!r) return [];
  if (port.demo) {
    // Nothing was saved on the demo: the invoice is worked out from this conversation's proforma.
    st.source = { salesOrderId: r.salesOrderId, salesOrderNumber: r.salesOrderNumber, proformaNumber: r.proformaNumber, customerName: st.customer!.name, totalPaise: r.totalPaise };
    st.invoice = null;
    st.sendBy = null;
    st.step = 'inv-review';
    return [];
  }
  return chooseProforma(port, st, r.salesOrderId);
}

async function chooseProforma(port: ProformaPort, st: BotState, salesOrderId: string): Promise<BotMessage[]> {
  const p = await port.proforma(salesOrderId);
  if (!p) {
    backToPick(st);
    return [{ text: 'That proforma is not open any more: it may be invoiced or cancelled already. Pick another.', tone: 'warn' }];
  }
  const before = st.customer?.id ?? null;
  // The customer as the book has them now: their email and number for sending.
  st.customer = (await port.customer(p.customerId)) ?? { ...newCustomer(p.customerName), id: p.customerId, source: 'book' };
  // Another customer's email and number are not this one's.
  if (before !== p.customerId) {
    st.email = null;
    st.phone = null;
  }
  if (p.lines) st.lines = p.lines;
  st.source = { salesOrderId: p.salesOrderId, salesOrderNumber: p.salesOrderNumber, proformaNumber: p.proformaNumber, customerName: p.customerName, totalPaise: p.totalPaise };
  st.invoice = null;
  st.sendBy = null;
  st.typed = null;
  st.step = 'inv-review';
  return [];
}

/** The open proformas a typed answer names: by PI or SO number, else by the customer's name. */
function findProformas(typed: string, list: BotProforma[]): BotProforma[] {
  const t = typed.trim();
  const byNumber = list.filter((p) => sameDocNumber(t, p.proformaNumber) || sameDocNumber(t, p.salesOrderNumber));
  // A number names one or none; "PI Industries" is a name.
  if (byNumber.length || isDocNumber(t)) return byNumber;
  const ranked = rankByName(t, list, (p) => [p.customerName], { limit: 50 });
  if (!ranked.length) return [];
  // Every proforma of the best-matching customer, not only the first.
  const best = ranked[0].score;
  return ranked.filter((r) => r.score >= best - 0.08).map((r) => r.row);
}

async function answerInvoicePick(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  if (choice === 'pi:all') {
    st.typed = null;
    return [];
  }
  if (choice.startsWith('pi:')) return chooseProforma(port, st, choice.slice(3));
  if (!text) return [];
  const list = await port.openProformas();
  // "Invoice for Kumar Steels", "PI for Kumar Steels", "convert PI/26-27/0004 to invoice": what names it.
  const found = findProformas(proformaQuery(text), list);
  if (found.length === 1) return chooseProforma(port, st, found[0].salesOrderId);
  if (!found.length) {
    st.typed = null;
    return [{
      text: list.length
        ? `No open proforma matches "${said(text)}". Tap one below, or type its PI number or the company's name.`
        : `There is no open proforma to invoice.`,
      tone: 'warn',
    }];
  }
  st.typed = said(text);
  return [];
}

async function answerInvoiceReview(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  if (choice === 'inv:other') {
    backToPick(st);
    return [];
  }
  const yn = choice === 'inv:ok' ? true : text ? readYesNo(text) : null;
  if (yn === true) st.step = 'inv-send';
  else if (yn === false) backToPick(st);
  else if (text) {
    // Another proforma named instead ("PI for Kumar Steels", "PI 4"): that one.
    const found = findProformas(proformaQuery(text), await port.openProformas());
    if (found.length && !found.some((p) => p.salesOrderId === st.source?.salesOrderId)) {
      backToPick(st);
      return answerInvoicePick(port, st, '', text);
    }
    return [{ text: `Tap ${bold('Make the tax invoice')} to go on, or ${bold('A different proforma')}.`, tone: 'warn' }];
  }
  return [];
}

async function makeInvoice(port: ProformaPort, st: BotState): Promise<BotMessage[]> {
  const src = st.source!;
  let made: PortInvoiced;
  try {
    made = await port.makeInvoice(st);
  } catch (err) {
    const problem = personProblem(err);
    if (!problem) throw err;
    st.step = 'inv-review';
    return [{ text: `I couldn't make the invoice: ${problem}`, tone: 'error' }];
  }
  st.invoice = {
    invoiceId: made.invoiceId, invoiceNumber: made.invoiceNumber, totalPaise: made.totalPaise, heldForApproval: made.heldForApproval,
    challanId: made.challanId, challanNumber: made.challanNumber,
  };
  st.step = 'inv-done';

  let sent: PortSent = { done: [], problems: [], links: [] };
  const wantsSent = !!st.sendBy && st.sendBy !== 'none';
  if (made.heldForApproval) {
    // Not an invoice yet until an admin approves it: nothing goes to the customer.
    if (wantsSent) sent.problems.push(`${made.invoiceNumber} waits for an admin's approval, so it was not sent. Send it from the invoice once it is approved.`);
  } else if (wantsSent) {
    // The invoice is made by now: a send that fails is told, never mistaken for the invoice failing.
    try {
      sent = await port.sendInvoice(st, made);
    } catch (err) {
      sent.problems.push(`${made.invoiceNumber} is made, but sending it failed (${personProblem(err) ?? 'the server could not send it'}). Open it below and send it from the invoice.`);
    }
  }

  const links: BotLink[] = [
    ...sent.links,
    ...(port.demo ? [] : [
      { label: 'Open the invoice', href: `/sales/invoices/${made.invoiceId}/print`, primary: !sent.links.some((l) => l.primary) },
      { label: `Invoice ${made.invoiceNumber}`, href: `/sales/invoices/${made.invoiceId}` },
      ...(made.challanId ? [{ label: `Delivery challan ${made.challanNumber}`, href: `/sales/challans/${made.challanId}` }] : []),
    ]),
  ];
  const what = made.heldForApproval
    ? `${bold(made.invoiceNumber)} is made from ${src.proformaNumber} and waits for an admin's approval before it posts to your books.`
    : `${bold(made.invoiceNumber)} is made from ${src.proformaNumber} and posted to your books.`;
  const out: BotMessage[] = [{
    text: port.demo
      ? `This is the online demo, so nothing was saved or sent. On your own company, the tax invoice below is made now and posted to your books, and sales order ${src.salesOrderNumber} is marked Ready for delivery.`
      : `Done. ${what} Sales order ${src.salesOrderNumber} is now Ready for delivery${made.challanNumber ? `, and delivery challan ${made.challanNumber} goes with the goods` : ''}.`,
    tone: 'ok',
    card: {
      type: 'invoiced', invoiceNumber: made.invoiceNumber, proformaNumber: src.proformaNumber, salesOrderNumber: src.salesOrderNumber,
      challanNumber: made.challanNumber, customerName: st.customer?.name ?? src.customerName, totalPaise: made.totalPaise,
      heldForApproval: made.heldForApproval, sent: sent.done, demo: port.demo,
    },
    links,
  }];
  for (const p of sent.problems) out.push({ text: p, tone: 'warn' });
  return out;
}

// ── Asking the next question ─────────────────────────────────────────────────

interface Asked {
  messages: BotMessage[];
  input: { kind: BotInputKind; placeholder: string };
}

const q = (n: number | string, title: string, body: string) => `${bold(`${n}. ${title}`)}  \n${body}`;

async function ask(port: ProformaPort, st: BotState): Promise<Asked> {
  const c = st.customer;
  const name = c?.name ?? 'the customer';
  const d = st.draft;
  switch (st.step) {
    case 'company': {
      const recent = await port.recentCustomers();
      return {
        messages: [{
          text: q(1, 'Company name', 'Which company is this proforma for? Type the name, or paste their GST number.'),
          options: recent.map((r) => ({ id: `cust:${r.id}`, label: r.name, hint: customerHint(r) })),
        }],
        input: { kind: 'text', placeholder: 'Company name or GSTIN' },
      };
    }
    case 'company-pick': {
      const ranked = rankByName(st.typed ?? '', await port.customers(), (r) => [r.name, r.legalName, r.tradeName]);
      return {
        messages: [{
          text: `These are close to "${st.typed}" in your customers. Is it one of them?`,
          options: [
            ...ranked.map(({ row }) => ({ id: `cust:${row.id}`, label: row.name, hint: customerHint(row) })),
            { id: 'newco', label: `No, add "${st.typed}" as a new company` },
          ],
        }],
        input: { kind: 'text', placeholder: 'Or type the name again' },
      };
    }
    case 'gstin':
      return {
        messages: [{
          text: q(2, 'GST number', `What is ${bold(name)}'s GSTIN? I'll fill in their address from it.`),
          options: [{ id: 'gst:none', label: 'Not registered for GST' }],
        }],
        input: { kind: 'gstin', placeholder: '15 characters, like 33AABCR1234A1Z5' },
      };
    case 'address':
      return {
        messages: [{
          text: q(3, 'Address', `From the GST records for ${c!.gstin}. Use this address?`),
          card: { type: 'customer', customer: c!, stateName: stateName(c!.stateCode ?? ''), note: lookupNote(c!) },
          options: [{ id: 'addr:ok', label: 'Use this address', primary: true }, { id: 'addr:edit', label: 'Type a different address' }],
        }],
        input: { kind: 'text', placeholder: 'Or type the address' },
      };
    case 'address-text':
      return {
        messages: [{
          text: q(3, 'Address', `Type ${bold(name)}'s billing address: street, city and PIN code${c?.gstin ? '' : ', and the state'}.`),
          options: [{ id: 'addr:skip', label: 'Skip the address' }],
        }],
        input: { kind: 'text', placeholder: 'Street, city, PIN code' },
      };
    case 'state':
      return {
        messages: [{
          text: `Which state is ${bold(name)} in? It decides CGST and SGST, or IGST.`,
          options: [{ id: `state:${port.branchStateCode}`, label: `Same as yours: ${stateName(port.branchStateCode)}` }],
        }],
        input: { kind: 'text', placeholder: 'State name' },
      };
    case 'kind':
      return {
        messages: [{
          text: q(4, 'Goods or service', `Is the ${st.lines.length ? 'next' : 'first'} item goods or a service?`),
          options: [{ id: 'kind:goods', label: 'Goods' }, { id: 'kind:service', label: 'Service' }],
        }],
        input: { kind: 'text', placeholder: 'Or type the product name' },
      };
    case 'product': {
      const kind = d?.kind ?? 'goods';
      const popular = await port.popularItems(kind);
      return {
        messages: [{
          text: q(5, 'Product', `Which ${kind === 'goods' ? 'goods' : 'service'}? Pick from your list, or type its name. Something new? Type it and I'll add it to your Items.`),
          options: popular.map((i) => ({ id: `item:${i.id}`, label: i.name, hint: itemHint(i) })),
        }],
        input: { kind: 'text', placeholder: 'Product name (you can add "10 nos 5%")' },
      };
    }
    case 'product-pick': {
      const split = splitProductLine(st.typed ?? '');
      const ranked = rankByName(split.name || st.typed || '', await port.items(d?.kind ?? 'goods'), (i) => [i.name, i.sku]);
      return {
        messages: [{
          text: `These are close to "${split.name || st.typed}" in your list. Which one?`,
          options: [
            ...ranked.map(({ row }) => ({ id: `item:${row.id}`, label: row.name, hint: itemHint(row) })),
            { id: 'newitem', label: `None: add "${split.name || st.typed}" as a new product` },
          ],
        }],
        input: { kind: 'text', placeholder: 'Or type the name again' },
      };
    }
    case 'new-hsn': {
      const kind = d!.kind;
      const hits = await port.hsn(st.typed ?? d!.name ?? '', kind);
      const word = kind === 'goods' ? 'HSN' : 'SAC';
      return {
        messages: [{
          text: `What is ${bold(d!.name ?? 'it')}'s ${word} code?${hits.length ? ` These look close${st.typed ? ` to "${st.typed}"` : ''}:` : ' Type it, or words to search for it.'}`,
          options: [
            ...hits.slice(0, 5).map((h) => ({ id: `hsn:${h.code}`, label: `${h.code} · ${h.description.slice(0, 70)}${h.description.length > 70 ? '…' : ''}`, hint: h.ratePct === null ? undefined : `GST ${h.ratePct}%` })),
            { id: 'hsn:skip', label: `Skip the ${word} code` },
          ],
        }],
        input: { kind: 'text', placeholder: `${word} code, or words to search` },
      };
    }
    case 'new-gst':
      return {
        messages: [{
          text: `GST rate on ${bold(d!.name ?? 'it')}?`,
          options: [0, 5, 12, 18, 28, 40].map((r) => ({ id: `rate:${r}`, label: `${r}%`, primary: r === 18 })),
        }],
        input: { kind: 'number', placeholder: 'GST %' },
      };
    case 'new-unit':
      return {
        messages: [{
          text: `Which unit is ${bold(d!.name ?? 'it')} sold in?`,
          options: ['NOS', 'PCS', 'KGS', 'LTR', 'MTR', 'BOX', 'SET', 'PAC'].map((u) => ({ id: `unit:${u}`, label: u })),
        }],
        input: { kind: 'text', placeholder: 'Unit, like PCS' },
      };
    case 'new-rate':
      return {
        messages: [{ text: `Selling rate for ${bold(d!.name ?? 'it')}, per ${d!.uqc ?? 'unit'}, before GST?` }],
        input: { kind: 'number', placeholder: 'Rate in ₹, like 450' },
      };
    case 'qty': {
      const stocked = d?.kind === 'goods' && d.inStock !== null && d.inStock !== undefined;
      return {
        messages: [{
          text: q(stocked ? '6–7' : 7, stocked ? 'Stock and quantity' : 'Quantity',
            `How many ${d?.uqc ?? 'units'} of ${bold(d?.name ?? 'it')}?${stocked ? ` ${qtyText(d!.inStock!)} ${d!.uqc} in stock.` : ''}`),
        }],
        input: { kind: 'number', placeholder: `Quantity in ${d?.uqc ?? 'units'}` },
      };
    }
    case 'discount': {
      // A discount the customer's price list gives for this quantity comes first.
      const terms = c?.id && d?.itemId ? await port.customerPrices(c.id) : null;
      const earned = (terms?.discounts ?? [])
        .filter((r) => (r.itemId === null || r.itemId === d?.itemId) && (d?.qty ?? 0) >= r.minQty)
        .reduce((best, r) => Math.max(best, r.discountPct), 0);
      const options: BotOption[] = [
        ...(earned > 0 ? [{ id: `disc:${earned}`, label: `${earned}%`, hint: `${name}'s price list`, primary: true }] : []),
        { id: 'disc:none', label: 'No discount', primary: !(earned > 0) },
        ...[5, 10].filter((p) => p !== earned).map((p) => ({ id: `disc:${p}`, label: `${p}%` })),
      ];
      return {
        messages: [{ text: q(8, 'Discount', `Any discount on ${bold(d?.name ?? 'this line')}? Type it as 10% or ₹500.`), options }],
        input: { kind: 'text', placeholder: '10% or ₹500' },
      };
    }
    case 'more':
      return {
        messages: [{
          text: `${st.lines.length} item${st.lines.length === 1 ? '' : 's'} so far. Add another item?`,
          options: [{ id: 'more:yes', label: 'Add another item' }, { id: 'more:no', label: 'No, show me the proforma', primary: true }],
        }],
        input: { kind: 'text', placeholder: 'Or type the next product' },
      };
    case 'review':
      return askReview(port, st);
    case 'change':
      return {
        messages: [{
          text: 'What would you like to change?',
          options: [
            ...st.lines.flatMap((l, i) => [
              { id: `chg:line:${i}`, label: `Quantity or discount: ${l.name}` },
              { id: `chg:rate:${i}`, label: `Rate: ${l.name}`, hint: `${inr(l.ratePaise)} / ${l.uqc}` },
              { id: `chg:remove:${i}`, label: `Remove ${l.name}` },
            ]),
            { id: 'chg:add', label: 'Add another item' },
            { id: 'chg:customer', label: 'A different customer' },
            { id: 'chg:back', label: 'Nothing, back to the proforma', primary: true },
          ],
        }],
        input: { kind: 'none', placeholder: '' },
      };
    case 'send':
      return askSend(port, st);
    case 'email':
      return {
        messages: [{ text: `What is ${bold(name)}'s email address?` }],
        input: { kind: 'email', placeholder: 'accounts@company.com' },
      };
    case 'phone':
      return {
        messages: [{ text: `What is ${bold(name)}'s WhatsApp number?` }],
        input: { kind: 'phone', placeholder: '98400 12345' },
      };
    case 'done':
      return {
        messages: [{
          text: 'Anything else?',
          options: [
            { id: 'restart', label: 'Make another proforma', primary: true },
            ...(port.canInvoice ? [{ id: 'inv:this', label: 'Make the tax invoice from it now', hint: 'When the customer is ready to buy' }] : []),
          ],
        }],
        input: { kind: 'text', placeholder: 'Or "proforma for <company>"' },
      };
    case 'inv-pick':
      return askInvoicePick(port, st);
    case 'inv-review':
      return askInvoiceReview(port, st);
    case 'inv-send':
      return askSend(port, st);
    case 'inv-email':
      return {
        messages: [{ text: `What is ${bold(name)}'s email address?` }],
        input: { kind: 'email', placeholder: 'accounts@company.com' },
      };
    case 'inv-phone':
      return {
        messages: [{ text: `What is ${bold(name)}'s WhatsApp number?` }],
        input: { kind: 'phone', placeholder: '98400 12345' },
      };
    case 'inv-done':
      return {
        messages: [{
          text: 'Anything else?',
          options: [
            { id: 'mode:invoice', label: 'Invoice another proforma', primary: true },
            { id: 'restart', label: 'Make a new proforma' },
          ],
        }],
        input: { kind: 'text', placeholder: 'Or "proforma for <company>"' },
      };
  }
}

async function askInvoicePick(port: ProformaPort, st: BotState): Promise<Asked> {
  const list = await port.openProformas();
  if (!list.length) {
    return {
      messages: [{
        text: port.demo
          ? 'The sample company has no open proforma yet. Make one first: when it is made, tap **Make the tax invoice from it now**.'
          : 'There is no open proforma to invoice: every proforma is invoiced already, or none has been made yet. Make one first.',
        options: [{ id: 'restart', label: 'Make a proforma', primary: true }],
      }],
      input: { kind: 'text', placeholder: 'Or "proforma for <company>"' },
    };
  }
  const shown = st.typed ? findProformas(st.typed, list) : list;
  const options: BotOption[] = shown.slice(0, 8).map((p) => ({
    id: `pi:${p.salesOrderId}`,
    label: `${p.proformaNumber} · ${p.customerName}`,
    hint: `${inr(p.totalPaise)} · ${dmy(p.proformaDate)} · ${p.salesOrderNumber}${p.partlyInvoiced ? ' · part invoiced already' : ''}`,
  }));
  if (st.typed) options.push({ id: 'pi:all', label: `All open proformas (${list.length})` });
  const more = !st.typed && list.length > 8 ? ` The ${list.length - 8} older ones: type the PI number or the company's name.` : '';
  const moreTyped = st.typed && shown.length > 8 ? ` The latest 8 of ${shown.length} are below: type the PI number for another.` : '';
  return {
    messages: [{
      text: st.typed
        ? `These open proformas match "${st.typed}". Which one?${moreTyped}`
        : q(1, 'Which proforma', `Which proforma should become the tax invoice? Tap it, or type its PI number or the company's name.${more}`),
      options,
    }],
    input: { kind: 'text', placeholder: 'PI number or company name' },
  };
}

async function askInvoiceReview(port: ProformaPort, st: BotState): Promise<Asked> {
  const src = st.source!;
  const order: BotLink[] = port.demo ? [] : [{ label: `Change it on sales order ${src.salesOrderNumber}`, href: `/sales/sales-orders/${src.salesOrderId}` }];
  try {
    const preview = await port.invoicePreview(st);
    return {
      messages: [{
        text: q(2, 'The tax invoice', `Here is the tax invoice from ${bold(src.proformaNumber)}, at the proforma's prices and discounts. Make it?`),
        card: { type: 'preview', preview },
        options: [{ id: 'inv:ok', label: 'Make the tax invoice', primary: true }, { id: 'inv:other', label: 'A different proforma' }],
        links: order,
      }],
      input: { kind: 'text', placeholder: 'Or type yes' },
    };
  } catch (err) {
    const problem = personProblem(err);
    if (!problem) throw err;
    return {
      messages: [{
        text: `${src.proformaNumber} can't be invoiced as it is: ${problem}`,
        tone: 'error',
        options: [{ id: 'inv:other', label: 'A different proforma', primary: true }],
        links: order,
      }],
      input: { kind: 'none', placeholder: '' },
    };
  }
}

function lookupNote(c: BotCustomer): string | undefined {
  const bits = [
    c.legalName && c.tradeName && c.legalName !== c.tradeName ? `Legal name ${c.legalName}` : null,
    c.gstStatus ? `GST status ${c.gstStatus}` : null,
    c.constitution,
  ].filter(Boolean);
  return bits.length ? bits.join(' · ') : undefined;
}

async function askReview(port: ProformaPort, st: BotState): Promise<Asked> {
  try {
    const preview = await port.preview(st);
    return {
      messages: [{
        text: `Here is the proforma for ${bold(preview.customerName)}. Does it look right?`,
        card: { type: 'preview', preview },
        options: [{ id: 'review:ok', label: 'Looks right', primary: true }, { id: 'review:change', label: 'Change something' }],
      }],
      input: { kind: 'text', placeholder: 'Or type yes, or what to change' },
    };
  } catch (err) {
    const problem = personProblem(err);
    if (!problem) throw err;
    st.step = 'change';
    const asked = await ask(port, st);
    return { ...asked, messages: [{ text: `This can't be saved as it is: ${problem}`, tone: 'error' }, ...asked.messages] };
  }
}

function askSend(port: ProformaPort, st: BotState): Asked {
  const c = st.customer!;
  const email = st.email ?? c.email;
  const phone = st.phone ?? c.phone;
  const invoicing = isInvoiceStep(st.step);
  const verb = invoicing ? 'Make' : 'Create';
  const options: BotOption[] = [
    { id: 'send:whatsapp', label: `${verb} it and send on WhatsApp`, hint: phone ?? 'I will ask for the number', primary: true },
    { id: 'send:email', label: `${verb} it and email it`, hint: email ?? 'I will ask for the address' },
    { id: 'send:both', label: `${verb} it and send both ways` },
    { id: 'send:none', label: `${verb} it, don't send yet` },
  ];
  const notes = [
    port.mailReady || port.demo ? null : 'Email is not set up on this server yet, so for email I will open your own mail app with everything filled in.',
  ].filter(Boolean);
  const body = invoicing
    ? `How should the tax invoice go to ${bold(c.name)}? Making it posts it to your books and marks the order Ready for delivery.`
    : `How should it go to ${bold(c.name)}? Creating it saves the proforma.`;
  return {
    messages: [{
      text: q(invoicing ? 3 : 9, 'Send', `${body}${notes.length ? `  \n${notes.join(' ')}` : ''}`),
      options,
    }],
    input: { kind: 'text', placeholder: 'Or type an email or WhatsApp number' },
  };
}
