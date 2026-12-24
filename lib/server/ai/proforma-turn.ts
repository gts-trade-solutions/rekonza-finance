import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The proforma assistant: one answer in, the next question out.
//
// The client asked for a chatbot that makes a proforma invoice by asking, in
// this order: the type of invoice (B2B, B2C, export, SEZ or bill of supply),
// the company's name, its GST number (for an export, its country), the
// address the GSTIN gives, goods or a service, the product (from the list or
// a new one), for goods the stock on hand, the quantity, the discount, and
// whether to send it by email or WhatsApp. This file is that conversation. Each turn reads the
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
//
// A proforma made already is changed here too: the one just made ("Edit this
// proforma"), or one picked from the list, or asked for ("edit PI/26-27/0003").
// It opens at its items, the same questions change them, and Save changes
// rewrites it in place as the sales order's Edit does: the same PI number,
// date and order, the change in the audit trail, then sent again if asked.
// ─────────────────────────────────────────────────────────────────────────────

import { randomBytes } from 'node:crypto';
import { formatINR } from '../../money';
import { countryName } from '../../countries';
import { GST_RATES, stateName, stateTaxLabel } from '../../tax/gst';
import { checkHsnCode, type HsnDigits } from '../../tax/hsn';
import { qtyWithUnit, toUqc, uqcWords } from '../../tax/uqc';
import { PAYMENT_TERMS, termsText } from '../../options';
import {
  ambiguousDiscount, asksForInvoice, asksForProforma, asksToEdit, asksToMakeProforma, clearWinner, companyFromRequest, customerChangeIn, discountPct, findEmail, findGstin, findPhone,
  findStateCode, invoiceTypeIn, isDocNumber, isRestart, looksLikeAddress, proformaQuery, looksLikeGstin, rankByName, readCountry, readDiscount, readExportTax,
  readQuantity, readRupeesPaise, readYesNo, sameDocNumber, saysOnlyInvoice, saysUnregistered, scoreName, splitProductLine, typeAnswer, typeLead, type Discount,
} from '../../ai/proforma-parse';
import {
  BotLineSchema, BotStateSchema, INVOICE_TYPES, INVOICE_TYPE_FULL, INVOICE_TYPE_HINT, INVOICE_TYPE_LABEL, TAX_PREF_LABEL, fitsType, isFinalStep, isInvoiceStep, typeOfTreatment,
  type BotAnswer, type BotCustomer, type BotDraft, type BotInputKind, type BotLine, type BotLink, type BotMessage, type BotOption, type BotPreview,
  type BotProforma, type BotState, type BotStep, type BotTreatment, type BotTurn, type InvoiceType, type TaxPref,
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
  /** Their GST treatment, which decides the type of invoice they take. */
  treatment: BotTreatment;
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
  /** Exempt, nil-rated or non-GST, as Items keeps it; taxable when left out. */
  taxPref?: TaxPref;
  /** Its description in Items, offered to print under its name. */
  description?: string | null;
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
  /** A change saved: the total it had before, as the book had it. */
  wasTotalPaise?: number;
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
  /**
   * A new customer is filled in on the New Customer form, in a tab of its own (the book);
   * the online demo, which saves nothing, asks their details here instead.
   */
  newCustomerForm: boolean;
  today: string;
  orgName: string;
  branchStateCode: string;
  hsnDigits: HsnDigits;
  /** Email can go from the app itself (SMTP is set up). */
  mailReady: boolean;
  /** Exports today: the LUT, why one can't be used (null when it can), and what an export takes when nobody chooses. */
  exports: { lutArn: string | null; lutGap: string | null; defaultWithTax: boolean };
  customers(): Promise<PortCustomer[]>;
  /** Those billed or quoted most recently, most recent first (up to a dozen). */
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
  proforma(salesOrderId: string): Promise<(BotProforma & { lines?: BotLine[] } & ProformaTax) | null>;
  /** The invoice exactly as it would be made, without making it. Throws an ApiError a person can act on. */
  invoicePreview(state: BotState): Promise<BotPreview>;
  /** Make it: the order marked Ready for delivery, its invoice and the challan for its goods. */
  makeInvoice(state: BotState): Promise<PortInvoiced>;
  sendInvoice(state: BotState, made: PortInvoiced): Promise<PortSent>;

  // ── A proforma made already, changed ──
  /** May change a proforma: the right to edit sales, which the sales order's Edit needs. */
  canEdit: boolean;
  /** The company keeps a reason for every change (Settings → Controls): asked before the change is saved. */
  changeReasons: boolean;
  /** Why no proforma can be changed at all (Sales Order Preferences keep confirmed orders as they are); null when they can. */
  editLocked: string | null;
  /** Proformas that can still be changed (nothing on them invoiced or delivered) and that this person may see, newest first. */
  editableProformas(): Promise<BotProforma[]>;
  /** One of them with its lines as the assistant holds them; null when it can't be changed any more. Throws an ApiError a person can act on. */
  proformaToEdit(salesOrderId: string): Promise<(BotProforma & { lines: BotLine[]; paymentTerms?: string | null } & ProformaTax) | null>;
  /**
   * Save the changes to the proforma in state.editOf over it, as the sales
   * order's Edit does: the same order, PI number and date. The preview of a
   * state with editOf is that edit, made and undone.
   */
  update(state: BotState): Promise<PortCreated>;
}

/** A proforma's own type, which its invoice keeps: a bill of supply; an export under the LUT (false) or with IGST (true). */
export interface ProformaTax { billOfSupply?: boolean; exportWithTax?: boolean | null }

// ── Small helpers ────────────────────────────────────────────────────────────

const inr = (paise: number) => formatINR(paise);
const bold = (s: string) => `**${s.replace(/\*/g, '')}**`;
/** A quantity and its unit in words, as said in a sentence: "4 numbers", "1 set", "2.5 metres" (the client reads no unit codes). */
const units = (n: number, uqc: string | null | undefined) => qtyWithUnit(n, uqc).toLowerCase();
/** One of a unit, for a rate: "set", "metre"; a count (NOS) or no unit: "unit". */
const perWord = (uqc: string | null | undefined) => {
  const w = uqcWords(uqc, 1);
  return !w || toUqc(uqc ?? '') === 'NOS' ? 'unit' : w.toLowerCase();
};
const ratePer = (paise: number, uqc: string | null | undefined) => `${inr(paise)} per ${perWord(uqc)}`;
/** ", in metres": the unit a quantity is asked in, in words; nothing for a unit with none. */
const unitIn = (uqc: string | null | undefined) => (uqcWords(uqc) ? `, in ${uqcWords(uqc).toLowerCase()}` : '');
/** Text from the books shown as a quote, each line its own, nothing in it read as formatting. */
const quoteLines = (text: string) => `\n\n${text.split('\n').map((l) => `> ${l.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&')}`).join('  \n')}\n\n`;
/** A description as typed or kept in Items: its lines kept, spaces tidied, cut to what the line holds. */
const descText = (v: string | null | undefined) =>
  (v ?? '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, 780) || null;
/** Payment terms said back: "Net 30 (pay within 30 days)", or the business's own words. */
const termsSaid = (t: string) => {
  const p = PAYMENT_TERMS.find((x) => x.value === t);
  return p ? `${p.label}${p.days > 0 ? ` (pay within ${p.days} days)` : ''}` : termsText(t);
};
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
    v: 1, key: randomBytes(12).toString('base64url'), step: 'type', invoiceType: null, exportWithTax: null, seed: null,
    customer: null, lines: [], draft: null,
    typed: null, editing: null, sendBy: null, email: null, phone: null, result: null, source: null, invoice: null,
    editOf: null, reason: null, revision: 0, custMode: null, paymentTerms: null, chat: [],
  };
}

const dmy = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');

/** How a proforma or its invoice is taxed, for the preview card. */
export function taxLabelOf(supplyType: string, placeOfSupply: string, billOfSupply: boolean): string {
  if (billOfSupply) return 'No GST (bill of supply)';
  switch (supplyType) {
    case 'intra': return `CGST + ${stateTaxLabel(placeOfSupply)}`;
    case 'inter': case 'export_with_tax': return 'IGST';
    case 'export_lut': return 'No IGST (export under LUT)';
    case 'sez': return 'No IGST (supply to an SEZ unit)';
    default: return 'No GST';
  }
}

/** Said when someone who may make proformas may not change one. */
const NO_EDIT_RIGHT = "Changing a proforma needs the right to edit sales, the same right the sales order's Edit needs. Ask your admin for it; you can still make proformas.";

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

const itemHint = (i: PortItem) => `${ratePer(i.ratePaise, i.uqc)} · ${i.gstRatePct > 0 || !i.taxPref || i.taxPref === 'taxable' ? `GST ${i.gstRatePct}%` : TAX_PREF_LABEL[i.taxPref]}`;

/** A B2B, an Export … invoice: the type as a sentence takes it. */
const typeWords = (t: InvoiceType) => `${t === 'export' || t === 'sez' ? 'an' : 'a'} ${t === 'bos' ? 'bill of supply' : `${INVOICE_TYPE_LABEL[t]} invoice`}`;

/** What a customer is for GST, as said when their type of invoice is not the one chosen. */
function treatmentWords(c: { treatment: BotTreatment; gstin: string | null }) {
  switch (c.treatment) {
    case 'unregistered': case 'consumer': return 'not registered for GST';
    case 'overseas': return 'outside India';
    case 'sez': return 'an SEZ unit';
    case 'sez_developer': return 'an SEZ developer';
    case 'registered_composition': return 'a composition dealer';
    case 'deemed_export': return 'a deemed-export buyer';
    case 'uin': return 'a UN body or embassy (UIN)';
    case 'tax_deductor': return 'a tax deductor';
    default: return c.gstin ? `a registered business (${c.gstin})` : 'a registered business';
  }
}

/** Whether a customer fits the type chosen; none chosen yet fits any. */
const fits = (st: BotState, c: { treatment: BotTreatment }) => !st.invoiceType || fitsType(st.invoiceType, c.treatment);

/**
 * A customer whose GST treatment takes another type of invoice than the one
 * chosen (a B2C picked, a registered business named): the type follows the
 * customer, as the books will file it, and the person is told.
 */
function followCustomer(st: BotState, c: { name: string; treatment: BotTreatment; gstin: string | null }): BotMessage[] {
  if (!st.invoiceType || fitsType(st.invoiceType, c.treatment)) return [];
  const was = st.invoiceType;
  st.invoiceType = typeOfTreatment(c.treatment);
  st.exportWithTax = null;
  // An SEZ developer, unlike an SEZ unit, is billed with GST (resolveSupplyType).
  const why = c.treatment === 'sez_developer' ? ' Rekonza bills an SEZ developer with GST, as a B2B customer.' : '';
  return [{
    text: `${bold(c.name)} is ${treatmentWords(c)}, so this is ${typeWords(st.invoiceType)} rather than ${typeWords(was)}.${why}`,
    tone: 'warn',
  }];
}

/** A bill of supply takes only what carries no GST. */
const zeroRated = (i: { gstRatePct: number }) => i.gstRatePct === 0;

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
  // Choosing a proforma to change, as choosing one to invoice: a request for something else is taken up.
  const choosing = inInvoicing || prior?.step === 'edit-pick';
  // "Convert it to the tax invoice", "make the invoice from it now", typed once
  // a proforma is made: that proforma, as the button under it does.
  const invoiceIt = prior?.step === 'done' && !!prior.result && !!text && (wantsInvoice
    ? !wantsInvoice.query
    : /\binvoic/i.test(text) && /\b(it|this|that|same)\b/i.test(text) && /\b(convert|turn|change|make|raise|create|generate|move|do)\b/i.test(text));
  // "Convert PI/26-27/0003 to invoice", typed to start, at the first question,
  // after one is finished, or naming another proforma part way through one; or
  // the button that turns to invoicing; or "invoice for Kumar Steels" once an
  // invoice is made.
  // At the first question, "tax invoice for an SEZ unit" answers it: an SEZ invoice, not one to invoice.
  // And there, asked which type of invoice, "GST invoice for Apex Motors" names the company: only a
  // proforma named ("convert PI/26-27/0003", "invoice from the proforma") turns to invoicing.
  const typeNamed = !!wantsInvoice && (
    ((!prior || prior.step === 'type') && !!wantsInvoice.query && !!typeAnswer(wantsInvoice.query))
    || (prior?.step === 'type' && !isDocNumber(wantsInvoice.query) && !/\b(proforma|convert|turn)\b/i.test(text)));
  // "Edit it", "change the quantity", typed once a proforma is made: that one, as
  // the button under it does, unless another is named ("edit PI/26-27/0002").
  let wantsEdit = !!text && !wantsInvoice && !invoiceIt ? asksToEdit(text) : null;
  const atDone = prior?.step === 'done' && !!prior.result;
  // Once one is made, and no proforma said: a customer on file named in full is a name, not a
  // request ("Alter Engineering"); another customer named ("edit Apex Motors") is theirs to pick.
  if (wantsEdit && atDone && !wantsEdit.named) {
    const customers = await port.customers();
    const nameOf = (r: PortCustomer) => [r.name, r.legalName, r.tradeName];
    if (clearWinner(rankByName(text, customers, nameOf), 0.97)) wantsEdit = null;
    else if (wantsEdit.rest) {
      const who = clearWinner(rankByName(wantsEdit.rest, customers, nameOf));
      if (who && who.id !== prior!.customer?.id) wantsEdit = { ...wantsEdit, query: who.name, named: true };
    }
  }
  const editIt = !!wantsEdit && atDone && !(wantsEdit.named && !namesThisOne(wantsEdit.query, prior!));
  // "Edit PI/26-27/0003", "change the proforma for Kumar Steels": typed to start,
  // at the first questions or once one is finished; or the button that turns to changing one.
  const startEdit = !invoiceIt && !editIt && (answer?.choice === 'mode:edit'
    || (!!wantsEdit && (wantsEdit.proforma || (atDone && wantsEdit.named))
      && (!prior || isFinalStep(prior.step) || prior.step === 'type' || prior.step === 'company' || prior.step === 'company-pick')));
  const startInvoice = !invoiceIt && !startEdit && (answer?.choice === 'mode:invoice'
    || (!!wantsInvoice && !typeNamed && (!prior || isFinalStep(prior.step) || prior.step === 'type' || prior.step === 'company' || prior.step === 'company-pick' || (choosing && !!wantsInvoice.query)))
    || (prior?.step === 'inv-done' && !!text && !wantsEdit && !isRestart(text) && !asksForProforma(text) && !!companyFromRequest(text)));
  // A new proforma: asked for once one is finished ("a proforma for Kumar Steels"),
  // or in so many words part way through an invoice ("make a proforma for …").
  // Part way through an invoice, "the proforma for Kumar Steels" names the one to invoice.
  const restart = !invoiceIt && !startInvoice && !editIt && !startEdit && (!prior || answer?.choice === 'restart' || (!!text && isRestart(text))
    || (!!text && !wantsInvoice && (
      (prior.step === 'done' && (asksForProforma(text) || !!companyFromRequest(text)))
      || (prior.step === 'inv-done' && asksForProforma(text))
      || (choosing && asksToMakeProforma(text)))));
  if (startInvoice) {
    // A new document; the AI's memory of the conversation carries on (proforma-agent.ts).
    st = { ...freshState(), chat: prior?.chat ?? [] };
    if (!port.canInvoice) {
      say.push({ text: NO_INVOICE_RIGHT, tone: 'warn' }, { text: greeting(port, !!prior) });
    } else {
      st.step = 'inv-pick';
      say.push({ text: invoiceGreeting(port) });
      const query = wantsInvoice ? wantsInvoice.query : text ? proformaQuery(text) : '';
      if (query) say.push(...(await handle(port, st, { text: query })));
    }
  } else if (startEdit) {
    // A new document; the AI's memory of the conversation carries on (proforma-agent.ts).
    st = { ...freshState(), chat: prior?.chat ?? [] };
    if (!port.canEdit || port.editLocked) {
      say.push({ text: port.canEdit ? port.editLocked! : NO_EDIT_RIGHT, tone: 'warn' }, { text: greeting(port, !!prior) });
    } else {
      st.step = 'edit-pick';
      say.push({ text: editGreeting(port) });
      if (wantsEdit?.named) say.push(...(await handle(port, st, { text: wantsEdit.query })));
    }
  } else if (restart) {
    // A new document; the AI's memory of the conversation carries on (proforma-agent.ts).
    st = { ...freshState(), chat: prior?.chat ?? [] };
    const modes: BotOption[] = [
      ...(port.canEdit && !port.editLocked ? [{ id: 'mode:edit', label: 'Or change a proforma made already' }] : []),
      ...(port.canInvoice ? [{ id: 'mode:invoice', label: 'Or turn a proforma into the tax invoice' }] : []),
    ];
    say.push({ text: greeting(port, !!prior), options: modes.length ? modes : undefined });
    if (text && !isRestart(text)) {
      // "An export proforma for Gulf Fleet": question 1 answered already, and
      // the company kept for question 2. "A proforma for Ravi Motors": the
      // type is asked first, then Ravi Motors taken up.
      const company = companyFromRequest(text);
      const named = invoiceTypeIn(text);
      if (named) say.push(...(await handle(port, st, { choice: `type:${named}` })));
      const seed = company ?? (named || asksForProforma(text) ? null : text);
      if (seed) say.push(...(await handle(port, st, { text: seed })));
    }
  } else {
    // Neither a start nor a restart: there is a conversation to carry on.
    const was = prior!;
    st = structuredClone(was);
    try {
      say.push(...(await handle(port, st, invoiceIt ? { choice: 'inv:this' } : editIt ? { choice: 'edit:this' } : answer ?? {})));
      // "Change the customer to Apex Motors": opened, and on to its customer, the name answered.
      const toCustomer = editIt && text ? customerChangeIn(text) : null;
      if (toCustomer && st.editOf && st.step === 'change') {
        say.push(...(await handle(port, st, { choice: 'chg:customer' })));
        if (toCustomer.name && (st.step as string) === 'company') say.push(...(await handle(port, st, { text: toCustomer.name })));
      }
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
    : `I'll make the proforma invoice with you: a few quick questions, and nothing is saved until you say so at the end.`;
  return port.demo
    ? `${lead} This is the online demo, so I use the sample company's customers and items, and nothing is saved or sent.`
    : lead;
}

function invoiceGreeting(port: ProformaPort) {
  const lead = "I'll turn a proforma into the tax invoice with you: pick the proforma, check the invoice, then send it. Nothing is made until you say so.";
  return port.demo ? `${lead} This is the online demo, so nothing is saved or sent.` : lead;
}

function editGreeting(port: ProformaPort) {
  const lead = "I'll change a proforma with you: pick it, change what you need, then save it. It keeps its PI number and date, and nothing is saved until you say so.";
  return port.demo ? `${lead} This is the online demo, so nothing is saved or sent.` : lead;
}

/** Whether what a typed edit names is the proforma this conversation has just made: its number, or its customer. */
function namesThisOne(query: string, st: BotState): boolean {
  const r = st.result;
  if (!r) return false;
  if (isDocNumber(query) || /^(PI|SO)\//i.test(query)) return sameDocNumber(query, r.proformaNumber) || sameDocNumber(query, r.salesOrderNumber);
  return !!st.customer && scoreName(query, st.customer.name) >= 0.75;
}

// ── Reading an answer ────────────────────────────────────────────────────────

async function handle(port: ProformaPort, st: BotState, a: BotAnswer): Promise<BotMessage[]> {
  const text = a.text?.trim() ?? '';
  const choice = a.choice ?? '';
  if (!text && !choice) return [];
  // Changing a proforma: "Cancel the edit" wherever it is offered, and typed in so many words.
  // A bare "cancel" or "keep it as it was" only where the whole change is in hand (what to
  // change, the review, the reason, the send): part way through a line it answers that line.
  const wholeChange = st.editing === null && (st.step === 'change' || st.step === 'review' || st.step === 'edit-reason' || st.step === 'send');
  if (st.editOf && (choice === 'edit:cancel' || (!choice && (CANCEL_THE_EDIT.test(text) || (wholeChange && CANCEL_EDIT.test(text)))))) return cancelEdit(st);
  // "Change the invoice type", offered wherever it may help: back to question 1.
  // (Not part way through changing a line, whose line is held in the draft.)
  // Typed, only in so many words: "change the invoice type", "change type", "wrong invoice type"
  // ("change the tyre type" or "Switch type horn relay" is an answer to the question asked).
  const toType = choice === 'chg:type' || (!choice && TO_TYPE.test(text));
  if (toType && st.editing === null && !isInvoiceStep(st.step) && !isFinalStep(st.step) && st.step !== 'type' && st.step !== 'edit-pick' && st.step !== 'edit-reason') {
    // A line part way through being added is not kept: said, so it is added again after.
    const aside = st.draft?.name ? [{ text: `${bold(st.draft.name)} was not added yet: add it again once the type is chosen.`, tone: 'warn' as const }] : [];
    st.draft = null;
    st.typed = null;
    st.step = 'type';
    return aside;
  }
  switch (st.step) {
    case 'type':
      return answerType(port, st, choice, text);
    case 'company':
    case 'company-pick':
      return answerCompany(port, st, choice, text);
    case 'gstin':
      return answerGstin(port, st, choice, text);
    case 'new-customer':
      return answerNewCustomer(port, st, choice, text);
    case 'country':
      return answerCountry(st, choice, text);
    case 'export-tax':
      return answerExportTax(port, st, choice, text);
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
      // A line being changed: its quantity as it was.
      if (st.draft?.was && (choice === 'qty:keep' || (!choice && KEEP_IT.test(text)))) {
        st.draft.qty = st.draft.was.qty;
        return carryOn(st, NONE);
      }
      return answerQty(st, text);
    case 'discount':
      if (st.draft?.was && (choice === 'disc:keep' || (!choice && KEEP_IT.test(text)))) {
        // Said again as it was ("10%", "₹500 off"), and worked out on the quantity now.
        const w = st.draft.was;
        st.draft.discountLabel = w.discountPct ? (w.discountLabel ?? `${w.discountPct}%`) : 'No discount';
        st.draft.discountPct = undefined;
        return finishLine(st);
      }
      return answerDiscount(st, choice, text);
    case 'desc':
      return answerDesc(port, st, choice, text);
    case 'more':
      return answerMore(port, st, choice, text);
    case 'terms':
      return answerTerms(st, choice, text);
    case 'review':
      return answerReview(port, st, choice, text);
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
      if (choice === 'edit:this') return editThisOne(port, st);
      return [{
        text: `${st.result?.proformaNumber ?? 'The proforma'} is ${st.revision ? 'saved' : 'made'}. Tap **Make another proforma** to start a new one${port.canEdit && !port.editLocked ? ', or **Edit this proforma** to change it' : ''}.`,
      }];
    case 'edit-pick':
      return answerEditPick(port, st, choice, text);
    case 'edit-reason':
      return answerReason(st, choice, text);
    case 'inv-pick':
      return answerInvoicePick(port, st, choice, text);
    case 'inv-review':
      return answerInvoiceReview(port, st, choice, text);
    case 'inv-done':
      return [{ text: `${st.invoice?.invoiceNumber ?? 'The invoice'} is made. Tap **Invoice another proforma**, or **Make a new proforma**.` }];
  }
}

// 1. Type of invoice ─────────────────────────────────────────────────────────

const TO_TYPE = /^\s*(please\s+)?((change|switch)\s+(the\s+)?(invoice\s+)?type(\s+of\s+(the\s+)?invoice)?|(wrong|different|another)\s+(invoice\s+type|type\s+of\s+invoice))\s*[.!]?\s*$/i;

/** A company being added has all its type needs: its address, and for one abroad its country. */
const settledNew = (c: BotCustomer) => !!c.address && !!c.stateCode && (c.treatment !== 'overseas' || !!c.country);

async function answerType(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  let type: InvoiceType | null = choice.startsWith('type:') && (INVOICE_TYPES as readonly string[]).includes(choice.slice(5)) ? (choice.slice(5) as InvoiceType) : null;
  if (!type && text) {
    const n = text.trim().match(/^([1-5])\.?$/);
    if (n) type = INVOICE_TYPES[Number(n[1]) - 1];
    else {
      // A customer on file named in full is a name, whatever words it has ("Exports International").
      const onFile = !st.customer && !!clearWinner(rankByName(text, await port.customers(), (r) => [r.name, r.legalName, r.tradeName]), 0.97);
      // "B2B invoice for Apex Motors", "B2B for Apex Motors", "export customer Gulf Fleet": the type,
      // and the company kept for question 2 ("export to Dubai" names a country, not a company).
      const company = onFile ? null : companyFromRequest(text);
      const before = company ? invoiceTypeIn(text) : null;
      const lead = onFile || before ? null : typeLead(text);
      const forWhom = before ? company : lead && !readCountry(lead.rest) ? lead.rest : null;
      // Otherwise a type only when nothing else is said: "Race Auto Exports Pvt Ltd" is a company.
      type = onFile ? null : before ?? typeAnswer(text) ?? lead?.type ?? null;
      if (type && forWhom && !typeAnswer(text) && !st.customer) st.seed = said(forWhom);
      if (!type) {
        if (saysOnlyInvoice(text)) {
          return [{ text: `Which kind of tax invoice? ${bold('B2B')} (business to business) to a buyer with a GST number, ${bold('B2C')} (business to consumer) to one without, ${bold('Export')}, or ${bold('SEZ')} (a unit in a Special Economic Zone); or a ${bold('Bill of Supply')} for exempt goods.`, tone: 'warn' }];
        }
        // A company named before the type ("Ravi Motors", a GSTIN): kept for
        // question 2, and the type asked for it.
        if (!st.customer && said(text).length >= 2 && readYesNo(text) === null) {
          st.seed = said(company ?? text);
          return [];
        }
        return [{ text: `Tap one of the five types, or type it: B2B, B2C, Export, SEZ or Bill of Supply.`, tone: 'warn' }];
      }
    }
  }
  if (!type) return [];
  const was = st.invoiceType;
  st.invoiceType = type;
  if (was !== type) st.exportWithTax = null;
  const c = st.customer;
  if (!c) {
    st.step = 'company';
    if (!st.seed) return [];
    const seed = st.seed;
    st.seed = null;
    return answerCompany(port, st, '', seed);
  }
  // Changed from the review: the customer stays if they take this type. A company
  // half added (its treatment so far only the default) is asked for what this type needs.
  if (fitsType(type, c.treatment) && (c.id || settledNew(c))) {
    st.step = afterCustomer(st);
    return was === type ? [] : [{ text: `${INVOICE_TYPE_LABEL[type]} it is: ${bold(c.name)} stays the customer.` }];
  }
  if (!c.id && port.newCustomerForm) {
    // On the book a new customer is made on the New Customer form: started again for this
    // type, the name typed and a GST number kept where this type has one.
    const gstin = c.gstin;
    startNew(port, st, c.name === NEW_ONE ? null : c.name);
    const lead = `${INVOICE_TYPE_LABEL[type]} it is: the new customer is made on the New Customer form.`;
    if (gstin && (type === 'b2b' || type === 'sez')) return [{ text: lead }, ...toForm(st, gstin)];
    return [{ text: lead }];
  }
  if (!c.id) {
    // A company being added: its details asked again, as the new type needs them.
    const fresh = startNewCustomer(st, c.name);
    return [{ text: `For ${typeWords(type)}, ${bold(c.name)}'s details are asked again.` }, ...fresh];
  }
  st.customer = null;
  st.custMode = null;
  st.email = null;
  st.phone = null;
  st.sendBy = null;
  st.step = 'company';
  return [{ text: `${bold(c.name)} is ${treatmentWords(c)}, so they can't take ${typeWords(type)}. Which customer is it for?`, tone: 'warn' }];
}

// 2. Company name ─────────────────────────────────────────────────────────────

async function pickCustomer(port: ProformaPort, st: BotState, id: string, lead?: string): Promise<BotMessage[]> {
  const c = await port.customer(id);
  if (!c) {
    st.step = 'company';
    return [{ text: 'That customer is not in the book any more. Type the company name again.', tone: 'warn' }];
  }
  st.customer = c;
  st.typed = null;
  const switched = followCustomer(st, c);
  st.step = afterCustomer(st);
  const note = c.treatment === 'overseas'
    ? 'Their country and address are already on file, so questions 3 and 4 are answered.'
    : c.gstin
      ? 'Their GST number and address are already on file, so questions 3 and 4 are answered.'
      : st.invoiceType === 'b2c' ? 'No GST number on file: the proforma goes as to a buyer with no GST number (B2C, business to consumer).'
        : st.invoiceType === 'bos' ? 'No GST number on file.'
          : 'No GST number on file: add it on the customer\'s page for it to show on the invoice.';
  return [{
    text: `${lead ? `${lead} ` : ''}${bold(c.name)} it is.`,
    card: { type: 'customer', customer: c, stateName: c.stateCode ? stateName(c.stateCode) : '—', note },
  }, ...switched];
}

/** A company not on file, to be added with the proforma: what the type of invoice needs asked next. */
function startNewCustomer(st: BotState, name: string): BotMessage[] {
  const c = (st.customer = newCustomer(name));
  st.typed = null;
  if (st.invoiceType === 'export') {
    // Outside India: no GSTIN, the place of supply Foreign Country (96), and the country asked.
    Object.assign(c, { treatment: 'overseas', stateCode: '96' } satisfies Partial<BotCustomer>);
    st.step = 'country';
  } else if (st.invoiceType === 'b2c') {
    // No GSTIN: the address, and from it the state.
    st.step = 'address-text';
  } else {
    st.step = 'gstin';
  }
  return [];
}

/** "Saved", "done", "I've saved it": the New Customer form is saved. */
const SAYS_SAVED = /^\s*(?:(?:i'?ve|i\s+have|have)\s+)?(?:saved|done|finished|it'?s\s+saved|saved\s+(?:it|them|the\s+customer))\s*[.!]?\s*$/i;

/** The new customer's name until the New Customer form saves them, when none was typed. */
const NEW_ONE = 'the new customer';

/** "New", "a new customer"; "existing", "old customer": question 2 answered in words. */
const SAYS_NEW = /^\s*(?:a\s+)?new(?:\s+(?:one|customer|company|client|buyer|party))?\s*[.!]?\s*$/i;
const SAYS_EXISTING = /^\s*(?:an?\s+)?(?:existing|old|current|regular)(?:\s+(?:one|customer|company|client|buyer|party))?\s*[.!]?\s*$/i;

/** Customers whose name (or legal or trade name, or any word of it) starts with the letters typed. */
function byLetters(letters: string, list: PortCustomer[]): PortCustomer[] {
  const l = letters.trim().toLowerCase().replace(/^m\/s\.?\s*/, '');
  const names = (c: PortCustomer) => [c.name, c.legalName, c.tradeName].filter((n): n is string => !!n).map((n) => n.toLowerCase().replace(/^m\/s\.?\s*/, ''));
  const first = list.filter((c) => names(c).some((n) => n.startsWith(l)));
  const word = list.filter((c) => !first.includes(c) && names(c).some((n) => n.split(/[\s.,&()-]+/).some((w) => w.startsWith(l))));
  return [...first, ...word];
}

/**
 * Question 2's "New customer": on the book, the GST number (for a buyer who has
 * one), then the New Customer form for everything else; on the demo, their name
 * and details here.
 */
function startNew(port: ProformaPort, st: BotState, name?: string | null): BotMessage[] {
  st.custMode = 'new';
  st.typed = null;
  st.customer = null;
  if (!port.newCustomerForm) {
    st.step = 'company';
    return [];
  }
  // A name typed already (not found among the customers) is filled in on the form.
  const c = (st.customer = newCustomer(name?.trim() || NEW_ONE));
  if (st.invoiceType === 'export') {
    Object.assign(c, { treatment: 'overseas', stateCode: '96' } satisfies Partial<BotCustomer>);
    st.step = 'new-customer';
  } else if (st.invoiceType === 'b2c') {
    c.treatment = 'consumer';
    st.step = 'new-customer';
  } else {
    st.step = 'gstin';
  }
  return [];
}

async function answerCompany(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  // On the book a new customer is made on the form, never by name here.
  if (st.custMode === 'new' && port.newCustomerForm) st.custMode = null;
  if (choice === 'cust:existing') {
    st.custMode = 'existing';
    st.customer = null;
    st.typed = null;
    st.step = 'company';
    return [];
  }
  // A whole name typed and not found: filled in on the form (not the letters of a search with matches).
  if (choice === 'cust:new') return startNew(port, st, st.step === 'company' ? st.typed : null);
  if (choice.startsWith('cust:')) return pickCustomer(port, st, choice.slice(5));
  if (choice === 'newco' && st.typed) {
    const name = st.typed;
    startNewCustomer(st, name);
    return [{ text: `${bold(st.customer!.name)} is new: I'll add them to your customers with the proforma.` }];
  }
  if (!text) return [];
  if (st.custMode === null && SAYS_NEW.test(text)) return startNew(port, st);
  if (st.custMode === null && SAYS_EXISTING.test(text)) return answerCompany(port, st, 'cust:existing', '');

  // A GSTIN pasted here, with or without the name: question 3 answered too.
  const g = findGstin(text);
  if (g) {
    if (!g.valid) return [{ text: `${g.gstin} has a last character that does not match the rest: check it for a typo.`, tone: 'warn' }];
    const on = await port.customerByGstin(g.gstin);
    if (on) return pickCustomer(port, st, on.id, `${g.gstin} is already your customer.`);
    if (port.newCustomerForm) {
      // Not on file: the New Customer form, with the number in it.
      startNew(port, st);
      return toForm(st, g.gstin);
    }
    st.customer = newCustomer(g.rest || g.gstin);
    return applyGstin(port, st, g.gstin, !g.rest);
  }
  if (looksLikeGstin(text)) return [{ text: 'That looks like a GST number but is not one: a GST number is 15 characters, like 33AABCR1234A1Z5.', tone: 'warn' }];

  // "for Ravi Motors", "customer: Ravi Motors" — but "Client Solutions" keeps its first word.
  const name = said(text.replace(/^(?:(?:for|to)\s+(?=\S)|(?:customer|company|client)\s*[:-]\s*)/i, ''));
  const customers = await port.customers();
  const nameOf = (c: PortCustomer) => [c.name, c.legalName, c.tradeName];
  if (st.custMode === 'new') {
    // The demo's new customer: the name, as it should print. One on file already is that one, not added twice.
    if (name.length < 2) return [{ text: 'Type the new customer\'s name, as it should print on the proforma.', tone: 'warn' }];
    const same = clearWinner(rankByName(name, customers, nameOf), 0.97);
    if (same) return pickCustomer(port, st, same.id, `${bold(same.name)} is already your customer.`);
    startNewCustomer(st, name);
    return [{ text: `${bold(st.customer!.name)} is new: I'll add them to your customers with the proforma.` }];
  }
  // The whole name, typed: that customer.
  const winner = clearWinner(rankByName(name, customers, nameOf), 0.97);
  if (winner) return pickCustomer(port, st, winner.id);
  const letters = name.replace(/[^\p{L}\p{N}]/gu, '');
  if (letters.length < 4) return [{ text: 'Type at least the first four letters of the customer\'s name.', tone: 'warn' }];
  const found = byLetters(name, customers);
  if (found.length) {
    st.custMode = 'existing';
    st.typed = name;
    st.step = 'company-pick';
    return [];
  }
  // Typed straight away, not found: the demo adds it as a new customer, as before; the book asks.
  if (st.custMode === null && !port.newCustomerForm) {
    const ranked = rankByName(name, customers, nameOf);
    if (ranked.length) {
      st.typed = name;
      st.step = 'company-pick';
      return [];
    }
    startNewCustomer(st, name);
    return [{ text: `${bold(st.customer!.name)} is not in your customers yet: I'll add them with the proforma.` }];
  }
  st.custMode = 'existing';
  // Kept: a new customer from here has this name filled in on the form.
  st.typed = name;
  return [{
    text: `No customer's name starts with "${name}". Check the letters, or tap ${bold('A new customer instead')}.`,
    tone: 'warn',
    options: [{ id: 'cust:new', label: 'A new customer instead' }],
  }];
}

/** A GST number for a new customer, not on file: the New Customer form, with it filled in. */
function toForm(st: BotState, gstin: string): BotMessage[] {
  const c = st.customer!;
  Object.assign(c, {
    gstin, stateCode: gstin.slice(0, 2),
    treatment: st.invoiceType === 'sez' ? 'sez' : 'registered',
  } satisfies Partial<BotCustomer>);
  st.step = 'new-customer';
  return followCustomer(st, c);
}

/**
 * The New Customer form for this conversation: the GST number and treatment filled in,
 * and the conversation's key, so the form tells this chat when it saves.
 */
function newCustomerHref(st: BotState): string {
  const c = st.customer;
  const p = new URLSearchParams({ from: 'proforma', ref: st.key });
  if (c?.gstin) p.set('gstin', c.gstin);
  else if (c && c.name !== NEW_ONE) p.set('name', c.name);
  const t = st.invoiceType;
  p.set('treatment', c?.treatment ?? (t === 'export' ? 'overseas' : t === 'b2c' ? 'consumer' : t === 'sez' ? 'sez' : 'registered'));
  return `/sales/customers/new?${p}`;
}

/** Waiting on the New Customer form: the customer it saved (sent from that tab), or found once saved. */
async function answerNewCustomer(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  if (choice === 'cust:existing' || choice === 'cust:new') return answerCompany(port, st, choice, '');
  if (choice.startsWith('cust:')) return pickCustomer(port, st, choice.slice(5), 'Saved on the New Customer form:');
  const gstin = st.customer?.gstin ?? null;
  const saved = choice === 'newcust:saved' || (!choice && (SAYS_SAVED.test(text) || readYesNo(text) === true));
  if (saved && gstin) {
    const on = await port.customerByGstin(gstin);
    if (on) return pickCustomer(port, st, on.id, 'Saved on the New Customer form:');
    return [{ text: `No customer has the GST number ${gstin} yet. Save the New Customer form first, then tap ${bold("I've saved the customer")}.`, tone: 'warn' }];
  }
  const customers = await port.customers();
  const nameOf = (r: PortCustomer) => [r.name, r.legalName, r.tradeName];
  const typedName = st.customer && st.customer.name !== NEW_ONE ? st.customer.name : null;
  if (saved && typedName) {
    // Saved under the name typed before the form opened.
    const same = clearWinner(rankByName(typedName, customers, nameOf), 0.97);
    if (same) return pickCustomer(port, st, same.id, 'Saved on the New Customer form:');
  }
  if (text && !saved) {
    // A name typed while the form is open: one already saved is picked; otherwise the form is still awaited.
    const name = said(text);
    if (!clearWinner(rankByName(name, customers, nameOf), 0.97) && !byLetters(name, customers).length) {
      return [{ text: `No customer's name starts with "${name}" yet. Save the New Customer form first: I'll carry on here as soon as it is saved.`, tone: 'warn' }];
    }
  }
  if (saved || text) {
    // Found by their name, as an existing customer now.
    st.custMode = 'existing';
    st.customer = null;
    st.step = 'company';
    if (text) return answerCompany(port, st, '', text);
    return [{ text: 'Type the first four letters of the new customer\'s name to pick them.' }];
  }
  return [];
}

// 3. GST number ──────────────────────────────────────────────────────────────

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
  // An SEZ invoice was asked for: the unit is an SEZ unit whatever the record's
  // wording. Otherwise a GSTIN means a business in India, and the type follows it.
  if (st.invoiceType === 'sez' && c.treatment !== 'sez' && c.treatment !== 'sez_developer') c.treatment = 'sez';
  out.push(...followCustomer(st, c));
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
  if (choice === 'cust:existing' || choice === 'cust:new') return answerCompany(port, st, choice, '');
  const c = st.customer!;
  if (choice === 'gst:none' || (text && saysUnregistered(text))) {
    if (st.invoiceType === 'sez') return [{ text: `A unit in a Special Economic Zone is registered for GST: type ${c.name}'s GST number.`, tone: 'warn' }];
    Object.assign(c, { gstin: null, treatment: 'unregistered', legalName: null, tradeName: null, gstStatus: null, source: 'typed' } satisfies Partial<BotCustomer>);
    // A new customer on the book: the New Customer form, for one with no GST number.
    const onForm = st.custMode === 'new' && port.newCustomerForm;
    st.step = onForm ? 'new-customer' : 'address-text';
    return [{ text: onForm ? 'Not registered for GST: no GST number on the proforma.' : `${bold(c.name)} is not registered for GST: no GST number on the proforma.` }, ...followCustomer(st, c)];
  }
  if (!text) return [];
  const g = findGstin(text);
  if (!g) {
    return [{
      text: looksLikeGstin(text)
        ? 'That is not a GST number: 15 characters, like 33AABCR1234A1Z5 (two digits, the PAN, then three more).'
        : `Type ${c.name}'s 15-character GST number, or tap ${bold('Not registered for GST')}.`,
      tone: 'warn',
    }];
  }
  if (!g.valid) return [{ text: `${g.gstin}'s last character does not match the rest: check it for a typo.`, tone: 'warn' }];
  const on = await port.customerByGstin(g.gstin);
  if (on) return pickCustomer(port, st, on.id, `${g.gstin} belongs to ${bold(on.name)}, already your customer, so I'll use them rather than add them twice.`);
  if (st.custMode === 'new' && port.newCustomerForm) return toForm(st, g.gstin);
  return applyGstin(port, st, g.gstin, false);
}

/**
 * Where the conversation goes once the customer is settled: for an export,
 * LUT or IGST; then the items, or back to the proforma when it has some.
 */
const afterCustomer = (st: BotState): BotStep =>
  st.invoiceType === 'export' && st.exportWithTax === null ? 'export-tax' : st.lines.length ? 'review' : 'kind';

/** For an export, the country in place of the GST number. */
function answerCountry(st: BotState, choice: string, text: string): BotMessage[] {
  const c = st.customer!;
  const code = choice.startsWith('country:') ? choice.slice(8) : text ? readCountry(text) : null;
  if (text && !code && /^\s*(india|in|bharat)\s*$/i.test(text)) {
    return [{ text: `An export goes to a customer outside India. For one in India, tap ${bold('Not abroad: change the invoice type')}.`, tone: 'warn' }];
  }
  if (!code || !/^[A-Z]{2}$/.test(code) || code === 'IN') {
    return text ? [{ text: `I don't know that country. Type its name, like United Arab Emirates, Sri Lanka or USA.`, tone: 'warn' }] : [];
  }
  Object.assign(c, { country: code, stateCode: '96', treatment: 'overseas', gstin: null } satisfies Partial<BotCustomer>);
  st.step = 'address-text';
  return [{ text: `${bold(countryName(code))}: the place of supply is outside India (96).` }];
}

/** An export: under the LUT, with no IGST, or with IGST paid (and claimed back). */
function answerExportTax(port: ProformaPort, st: BotState, choice: string, text: string): BotMessage[] {
  const pick = choice === 'tax:lut' ? false : choice === 'tax:igst' ? true : text ? readExportTax(text) : null;
  if (pick === null) return text ? [{ text: `Tap ${bold('Under the Letter of Undertaking, no IGST')} or ${bold('With IGST paid')}.`, tone: 'warn' }] : [];
  const gap = port.exports.lutGap;
  st.exportWithTax = pick || !!gap;
  st.step = st.lines.length ? 'review' : 'kind';
  if (!pick && gap) return [{ text: `${gap.replace(/\.$/, '')}, so this export pays IGST.`, tone: 'warn' }];
  return [{ text: st.exportWithTax ? 'With IGST paid: it is claimed back as a refund once the goods leave.' : `Under the LUT${port.exports.lutArn ? ` ${port.exports.lutArn}` : ''}: no IGST.` }];
}

// 4. Address ─────────────────────────────────────────────────────────────────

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
  const abroad = c.treatment === 'overseas';
  if (text.length < 5 || readYesNo(text) !== null) return [{ text: `Type the street, city and ${abroad ? 'postcode' : 'PIN code'}, as it should print, or tap ${bold('Skip the address')}.`, tone: 'warn' }];
  c.address = text.slice(0, 500);
  // An Indian PIN code, for a customer in India; abroad, the place of supply stays outside India.
  if (!abroad) c.pincode = text.match(/\b[1-9]\d{2}\s?\d{3}\b/)?.[0].replace(/\s/, '') ?? c.pincode;
  if (c.source === 'gst-system' || c.source === 'lookup-service') c.source = 'typed';
  // A GSTIN decides the state; without one, the address does, if it names one.
  if (!c.gstin && !abroad) c.stateCode = findStateCode(text) ?? c.stateCode;
  st.step = c.stateCode ? afterCustomer(st) : 'state';
  return c.stateCode && !c.gstin && !abroad ? [{ text: `Place of supply: ${bold(stateName(c.stateCode))}.` }] : [];
}

function answerState(port: ProformaPort, st: BotState, choice: string, text: string): BotMessage[] {
  const code = choice.startsWith('state:') ? choice.slice(6) : text ? findStateCode(text) : null;
  if (!code || !/^\d\d$/.test(code)) return text ? [{ text: `I don't know that state. Type its name, like ${stateName(port.branchStateCode)} or Karnataka.`, tone: 'warn' }] : [];
  st.customer!.stateCode = code;
  st.step = afterCustomer(st);
  return [{ text: `Place of supply: ${bold(stateName(code))}.` }];
}

// 5. Goods or service ────────────────────────────────────────────────────────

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

// 6. Product ─────────────────────────────────────────────────────────────────

async function pickItem(port: ProformaPort, st: BotState, item: PortItem, extra: Extra = NONE): Promise<BotMessage[]> {
  if (st.invoiceType === 'bos' && !zeroRated(item)) {
    // A bill of supply carries no GST: a taxed product goes on a tax invoice.
    st.draft = { kind: item.kind };
    st.typed = null;
    st.step = 'product';
    return [{
      text: `${bold(item.name)} carries GST ${item.gstRatePct}%, so it can't go on a bill of supply. Pick an exempt, nil-rated or non-GST product, or change the invoice type.`,
      tone: 'warn',
    }];
  }
  const stock = item.kind === 'goods' ? await port.stock(item.id) : null;
  // The customer's own price list prices it, as the sales order form does.
  const terms = st.customer?.id ? await port.customerPrices(st.customer.id) : null;
  const listed = terms?.prices[item.id];
  const rate = listed ?? item.ratePaise;
  st.draft = {
    kind: item.kind, itemId: item.id, name: item.name, hsnSac: item.hsnSac, uqc: item.uqc,
    // No price on file (₹0): asked, not quoted free.
    ratePaise: rate > 0 ? rate : undefined, gstRatePct: item.gstRatePct, inStock: stock?.onHand ?? null,
    ...(item.taxPref ? { taxPref: item.taxPref } : {}),
  };
  st.typed = null;
  const out: BotMessage[] = [];
  const priced = listed !== undefined && listed !== item.ratePaise ? ` ${ratePer(listed, item.uqc)} from ${st.customer!.name}'s price list.` : '';
  // 7. For goods, the stock on hand.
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
  // A new product on a bill of supply: exempt, nil-rated or non-GST, asked in place of its GST rate.
  // (Not a line typed on the order, which keeps its own rate.)
  const noRate = d.gstRatePct === undefined || (st.invoiceType === 'bos' && !d.itemId && !d.free && !d.taxPref);
  if (d.ratePaise === undefined || noRate || !d.uqc) {
    st.step = d.hsnSac === undefined ? 'new-hsn' : noRate ? 'new-gst' : !d.uqc ? 'new-unit' : 'new-rate';
    return [];
  }
  // 7. What prints under its name: the description from Items, or one typed.
  if (d.details === undefined) {
    st.step = 'desc';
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
    text: `Only ${units(Math.max(0, d.inStock), d.uqc)} in stock against ${units(d.qty, d.uqc)}. A proforma does not move stock, so you can still quote it; the goods are needed before delivery.`,
    tone: 'warn',
  }];
}

async function answerProduct(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  const d = st.draft ?? (st.draft = { kind: 'goods' });
  // "It is a service" / "It is goods", offered when there is nothing of the kind tapped to pick.
  if (choice === 'kind:goods' || choice === 'kind:service') return answerKind(port, st, choice, '');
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
    const listed = hit?.ratePct ?? null;
    if (hit?.uqc && d.kind === 'goods' && !d.uqc) d.uqc = toUqc(hit.uqc) ?? undefined;
    if (st.invoiceType === 'bos') {
      // On a bill of supply the rate is nil; asked as exempt, nil-rated or non-GST.
      d.hsnSac = code;
      st.typed = null;
      const warned = listed ? [{ text: `The HSN list gives ${code} GST at ${listed}%. A bill of supply is only for exempt, nil-rated or non-GST goods and services: check this one is.`, tone: 'warn' as const }] : [];
      return carryOn(st, NONE).then((m) => [...warned, ...m]);
    }
    if (listed !== null && d.gstRatePct === undefined) d.gstRatePct = listed;
  }
  d.hsnSac = code;
  st.typed = null;
  return carryOn(st, NONE);
}

function answerGst(st: BotState, choice: string, text: string): Promise<BotMessage[]> | BotMessage[] {
  if (st.invoiceType === 'bos') {
    const t = text.toLowerCase();
    const pref: TaxPref | null = choice.startsWith('pref:') && ['exempt', 'nil', 'non_gst'].includes(choice.slice(5)) ? (choice.slice(5) as TaxPref)
      : !text ? null
      : /non[\s-]?gst|outside gst|not under gst|no gst/.test(t) ? 'non_gst'
      : /\bnil\b|nil[\s-]?rated|\b0\s*%?$|zero/.test(t) ? 'nil'
      : /exempt/.test(t) ? 'exempt' : null;
    if (!pref) {
      return text || choice
        ? [{ text: `A bill of supply carries no GST: tap ${bold('Exempt')}, ${bold('Nil-rated')} or ${bold('Non-GST')}. For a taxed product, change the invoice type.`, tone: 'warn' }]
        : [];
    }
    st.draft!.gstRatePct = 0;
    st.draft!.taxPref = pref;
    return carryOn(st, NONE);
  }
  const raw = choice.startsWith('rate:') ? Number(choice.slice(5)) : text ? Number((text.match(/\d+(\.\d+)?/) ?? [''])[0]) : NaN;
  if (!Number.isFinite(raw) || !(GST_RATES as readonly number[]).includes(raw)) {
    return text || choice ? [{ text: `GST rates are ${GST_RATES.join('%, ')}%. Tap one.`, tone: 'warn' }] : [];
  }
  st.draft!.gstRatePct = raw;
  return carryOn(st, NONE);
}

function answerUnit(st: BotState, choice: string, text: string): Promise<BotMessage[]> | BotMessage[] {
  const unit = choice.startsWith('unit:') ? choice.slice(5) : text ? toUqc(text) : null;
  if (!unit) return text ? [{ text: 'That is not a unit GST knows. Tap one, or type one like pieces, numbers, kilograms or metres.', tone: 'warn' }] : [];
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

// 8. Quantity ────────────────────────────────────────────────────────────────

function answerQty(st: BotState, text: string): Promise<BotMessage[]> | BotMessage[] {
  if (!text) return [];
  // "10", "10 nos", "2 dozen", "1 lakh", or with the discount: "10 nos 5%".
  const split = splitProductLine(text);
  const qty = split.qty ?? readQuantity(split.name || text);
  if (!qty || qty > 1e9) return [{ text: `Type the quantity${uqcWords(st.draft?.uqc) ? `, in ${uqcWords(st.draft?.uqc).toLowerCase()}` : ''}, like 10.`, tone: 'warn' }];
  st.draft!.qty = qty;
  return carryOn(st, { qty: null, discount: split.discount, ratePaise: split.ratePaise });
}

// 9. Discount ────────────────────────────────────────────────────────────────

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
  const changed = st.editing !== null;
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
    text: `${changed ? 'Changed' : 'Added'} ${bold(line.name)}: ${units(line.qty, line.uqc)} × ${inr(line.ratePaise)}${off} = ${inr(lineTaxable(line))}${taxWords(st, line)}.`,
    tone: 'ok',
  }];
}

/** The tax on a line as it is added: GST at its rate, none on a bill of supply, none on an export under the LUT or to an SEZ unit. */
function taxWords(st: BotState, line: BotLine): string {
  if (st.invoiceType === 'bos' || line.gstRatePct === 0) {
    return line.taxPref && line.taxPref !== 'taxable' ? `, no GST (${TAX_PREF_LABEL[line.taxPref].toLowerCase()})` : line.gstRatePct === 0 ? ', no GST' : ` + GST ${line.gstRatePct}%`;
  }
  if ((st.invoiceType === 'export' && st.exportWithTax === false) || st.customer?.treatment === 'sez') return `, no IGST (GST ${line.gstRatePct}%, zero-rated)`;
  return ` + GST ${line.gstRatePct}%`;
}

async function answerMore(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  const yn = choice === 'more:yes' ? true : choice === 'more:no' ? false : text ? readYesNo(text) : null;
  if (yn === true) {
    st.step = 'kind';
    return [];
  }
  if (yn === false) {
    // 10. The payment terms, once, before the proforma is shown.
    st.step = st.paymentTerms === null ? 'terms' : 'review';
    return [];
  }
  if (!text) return [];
  // The next product named straight away.
  const found = await findAnyItem(port, text);
  if (found) return found(st);
  return [{ text: 'Tap Add another item, or No to see the proforma.', tone: 'warn' }];
}

// Review and changes ─────────────────────────────────────────────────────────

function answerReview(port: ProformaPort, st: BotState, choice: string, text: string): BotMessage[] {
  // Changing one: "save", "save the changes" is yes.
  const yn = choice === 'review:ok' || (!!st.editOf && !choice && SAVE_IT.test(text)) ? true
    : choice === 'review:change' ? false : text ? readYesNo(text) : null;
  // A company that keeps a reason for every change has it asked before the change is saved.
  if (yn === true) st.step = st.editOf && port.changeReasons && !st.reason ? 'edit-reason' : 'send';
  else if (yn === false || /\b(change|edit|wrong|fix|remove|add|delete|different)\b/i.test(text)) st.step = 'change';
  else if (text) return [{ text: `Tap ${bold(st.editOf ? 'Save changes' : 'Looks right')} to go on, or ${bold('Change something')}.`, tone: 'warn' }];
  return [];
}

// 7. Description ─────────────────────────────────────────────────────────────

/** Typed for "no description". */
const NO_DESC = /^\s*(?:no(?:ne)?|nope|nil|skip|-+|no description|none needed|not needed|leave it (?:out|blank)|nothing)\s*[.!]?\s*$/i;

async function answerDesc(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  const d = st.draft;
  if (!d) {
    st.step = st.lines.length ? 'review' : 'kind';
    return [];
  }
  const fromItems = async () => descText((d.itemId ? await port.item(d.itemId) : null)?.description);
  // "Keep it", "same", "yes", "use it": what is offered first — the description it has, or the one from Items.
  if (!choice && text && (KEEP_IT.test(text) || readYesNo(text) === true)) {
    if (d.was && d.was.details !== undefined && d.was.details !== null) choice = 'desc:same';
    else if (await fromItems()) choice = 'desc:items';
    else if (d.was && d.was.details === null) choice = 'desc:none';
    else return [{ text: `Type the description to print under ${bold(d.name ?? 'it')}, or tap ${bold('No description')}.`, tone: 'warn' }];
  }
  if (!choice && text && /^\s*(?:cancel|back|go back)\s*[.!]?\s*$/i.test(text)) {
    if (d.was) choice = 'desc:same';
    else return [{ text: `Type the description to print under ${bold(d.name ?? 'it')}, or tap ${bold('No description')}.`, tone: 'warn' }];
  }
  if (choice === 'desc:items') {
    d.details = await fromItems();
  } else if (choice === 'desc:same' && d.was) {
    d.details = d.was.details ?? null;
  } else if (choice === 'desc:none' || (!choice && NO_DESC.test(text))) {
    d.details = null;
  } else if (!choice && text) {
    d.details = descText(text);
  } else {
    return [];
  }
  return carryOn(st, NONE);
}

// 10. Payment terms ───────────────────────────────────────────────────────────

/** "Net 30", "30 days", "net30": a preset's code. */
function presetTerms(t: string): string | null {
  const s = t.trim().toLowerCase().replace(/\s+/g, ' ');
  const named = PAYMENT_TERMS.find((p) => p.value === s || p.label.toLowerCase() === s);
  if (named) return named.value;
  const net = /^(?:net ?(\d{1,3})|(\d{1,3}) days?(?: credit)?|within (\d{1,3}) days)$/.exec(s);
  const days = net ? Number(net[1] ?? net[2] ?? net[3]) : null;
  if (days !== null) return PAYMENT_TERMS.find((p) => p.days === days)?.value ?? null;
  if (/^(?:due on receipt|on receipt|immediate(?:ly)?|cash)$/.test(s)) return 'due_on_receipt';
  return null;
}

function answerTerms(st: BotState, choice: string, text: string): BotMessage[] {
  let terms: string | null = null;
  if (choice === 'terms:customer') terms = st.customer?.paymentTerms ?? null;
  else if (choice === 'terms:advance') terms = '100% advance';
  else if (choice === 'terms:none') terms = '';
  else if (choice === 'terms:same') terms = st.paymentTerms;
  else if (choice.startsWith('terms:')) terms = PAYMENT_TERMS.find((p) => p.value === choice.slice(6))?.value ?? null;
  else if (text) {
    const own = st.customer?.paymentTerms || null;
    const changing = st.paymentTerms !== null;
    const unsure = `Type the payment terms, or tap one${own ? `: ${bold(termsSaid(own))} are ${st.customer!.name}'s usual terms` : ''}, or ${bold('No payment terms')}.`;
    if (/^\s*(?:none|no(?:\s+payment)?\s+terms|skip|nil|-+|not needed|nothing|no|nope)\s*[.!]?\s*$/i.test(text)) terms = '';
    else if (KEEP_IT.test(text) || /^\s*(?:cancel|back|go back)\s*[.!]?\s*$/i.test(text)) {
      if (changing) terms = st.paymentTerms;
      else if (own && KEEP_IT.test(text)) terms = own;
      else return [{ text: unsure, tone: 'warn' }];
    } else if (readYesNo(text) === true) {
      if (changing) terms = st.paymentTerms;
      else if (own) terms = own;
      else return [{ text: unsure, tone: 'warn' }];
    } else {
      terms = presetTerms(text) ?? text.replace(/\s+/g, ' ').trim().slice(0, 300);
    }
  }
  if (terms === null) return [];
  st.paymentTerms = terms;
  st.step = 'review';
  return terms ? [{ text: `Payment terms: ${bold(termsSaid(terms))}.` }] : [{ text: 'No payment terms on this proforma.' }];
}

function answerChange(st: BotState, choice: string, text: string): BotMessage[] {
  const at = (prefix: string) => (choice.startsWith(prefix) ? Number(choice.slice(prefix.length)) : -1);
  if (choice === 'chg:customer') {
    // The email and number were the old customer's: asked again for the new one; existing or new too.
    st.customer = null;
    st.custMode = null;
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
  if (choice === 'chg:terms') {
    st.step = 'terms';
    return [];
  }
  if (choice === 'chg:back' || (text && readYesNo(text) === false)) {
    st.step = 'review';
    return [];
  }
  const edit = at('chg:line:');
  if (edit >= 0 && st.lines[edit]) {
    const l = st.lines.splice(edit, 1)[0];
    // Its description stays (one the line never had is not asked for now).
    st.draft = { ...l, details: l.details ?? null, qty: undefined, discountPct: undefined, discountLabel: undefined, was: { qty: l.qty, discountPct: l.discountPct, discountLabel: l.discountLabel } };
    st.editing = edit;
    st.step = 'qty';
    return [{ text: `Changing ${bold(l.name)}: it was ${units(l.qty, l.uqc)}${l.discountPct ? `, ${l.discountLabel ?? `${l.discountPct}%`} off` : ''}.` }];
  }
  const desc = at('chg:desc:');
  if (desc >= 0 && st.lines[desc]) {
    const l = st.lines.splice(desc, 1)[0];
    st.draft = { ...l, details: undefined, was: { qty: l.qty, discountPct: l.discountPct, discountLabel: l.discountLabel, details: l.details ?? null } };
    st.editing = desc;
    st.step = 'desc';
    return [];
  }
  const rate = at('chg:rate:');
  if (rate >= 0 && st.lines[rate]) {
    const l = st.lines.splice(rate, 1)[0];
    // The quantity and discount stay; a ₹ discount is worked out again on the new rate.
    st.draft = { ...l, details: l.details ?? null, ratePaise: undefined, discountPct: undefined, discountLabel: l.discountLabel ?? 'No discount' };
    st.editing = rate;
    st.step = 'new-rate';
    return [{ text: `Changing the rate of ${bold(l.name)}: it was ${ratePer(l.ratePaise, l.uqc)}.` }];
  }
  const remove = at('chg:remove:');
  if (remove >= 0 && st.lines[remove]) {
    const [l] = st.lines.splice(remove, 1);
    st.step = st.lines.length ? 'review' : 'kind';
    return [{ text: `Removed ${bold(l.name)}.${st.lines.length ? '' : ' The proforma needs at least one item.'}` }];
  }
  return [];
}

// 10. Send ───────────────────────────────────────────────────────────────────

async function answerSend(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  let how = choice.startsWith('send:') ? (choice.slice(5) as BotState['sendBy']) : null;
  if (!how && text) {
    const t = text.toLowerCase();
    const email = findEmail(text);
    const phone = email ? null : findPhone(text);
    // "Don't send it by email, just save it", "their WhatsApp isn't working": a way said not to use is not taken.
    const negated = /\b(?:no|not|never|don'?t|do not|without)\b|n't\b/.test(t);
    if (email) { st.email = email; how = !negated && /whats\s?app|\bwa\b/.test(t) ? 'both' : 'email'; }
    else if (phone) { st.phone = phone; how = !negated && /e-?mail|mail/.test(t) ? 'both' : 'whatsapp'; }
    else if (negated) {
      const channel = /whats\s?app|\bwa\b|e-?mail|\bmail\b/.test(t);
      how = /(?:don'?t|do not|not|never|no need to)\s+send|without sending|just (?:make|save|create)|\blater\b|not now|\bskip\b/.test(t)
        || (!channel && /^(?:no|none|nope)\b/.test(t.trim())) ? 'none' : null;
    }
    else if (/\bboth\b|e-?mail.*whats|whats.*e-?mail/.test(t)) how = 'both';
    else if (/whats\s?app|\bwa\b|\bwhatsup\b/.test(t)) how = 'whatsapp';
    else if (/e-?mail|\bmail\b/.test(t)) how = 'email';
    else if (/^(no|none|don'?t send|do not send|just create|create( only)?|just make|make it( only)?$|just save|save( it)?( only)?$|later|not now|skip)\b/.test(t)) how = 'none';
  }
  if (!how || !['email', 'whatsapp', 'both', 'none'].includes(how)) {
    return text ? [{ text: `Tap Email, WhatsApp, both, or ${isInvoiceStep(st.step) ? 'make' : st.editOf ? 'save' : 'create'} it without sending.`, tone: 'warn' }] : [];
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
  return invoicing ? makeInvoice(port, st) : st.editOf ? saveEdit(port, st) : create(port, st);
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
  return saved(port, st, made, port.demo
    ? `This is the online demo, so nothing was saved or sent. On your own company, the proforma below is made now, on a sales order at the stage Proforma sent.`
    : `Done. ${bold(made.proformaNumber)} is made, on sales order ${made.salesOrderNumber} at the stage Proforma sent.${addedWords(st, made)}`);
}

/** What a save added besides the proforma: a new customer, new products. */
function addedWords(st: BotState, made: PortCreated) {
  const extras = [
    made.addedCustomer ? `${st.customer!.name} added to your customers` : null,
    made.addedItems.length ? `${made.addedItems.join(', ')} added to your Items` : null,
  ].filter(Boolean);
  return extras.length ? ` ${extras.join('; ')}.` : '';
}

/** A proforma made or changed: sent if asked, then said, with the links to it. */
async function saved(port: ProformaPort, st: BotState, made: PortCreated, text: string, edited?: { wasTotalPaise: number }): Promise<BotMessage[]> {
  let sent: PortSent = { done: [], problems: [], links: [] };
  if (st.sendBy && st.sendBy !== 'none') {
    // The proforma is saved by now: a send that fails is told, never mistaken for the save failing.
    try {
      sent = await port.send(st, made);
    } catch (err) {
      sent.problems.push(`${made.proformaNumber} is ${edited ? 'saved' : 'made'}, but sending it failed (${personProblem(err) ?? 'the server could not send it'}). Open it below and send it from the sales order.`);
    }
  }
  const links: BotLink[] = [
    ...sent.links,
    ...(port.demo ? [] : [
      { label: 'Open the proforma', href: `/print/sales-order/${made.salesOrderId}?as=proforma`, primary: !sent.links.some((l) => l.primary) },
      { label: `Sales order ${made.salesOrderNumber}`, href: `/sales/sales-orders/${made.salesOrderId}` },
    ]),
  ];
  const out: BotMessage[] = [{
    text,
    tone: 'ok',
    card: {
      type: 'done', proformaNumber: made.proformaNumber, salesOrderNumber: made.salesOrderNumber, customerName: st.customer!.name,
      totalPaise: made.totalPaise, sent: sent.done, demo: port.demo,
      ...(edited ? { edited: true, wasTotalPaise: edited.wasTotalPaise } : {}),
    },
    links,
  }];
  for (const p of sent.problems) out.push({ text: p, tone: 'warn' });
  return out;
}

// ── A proforma made already, changed ─────────────────────────────────────────

/** "Cancel the edit", typed. */
const CANCEL_EDIT = /^\s*(please\s+)?(cancel|discard|undo)(\s+(the|my|this|these|all))?(\s+(edit|edits|change|changes|editing))?(\s+please)?\s*[.!]?\s*$|^\s*(keep it as it was|don'?t (save|change)( it)?|leave it( as it (was|is))?)\s*[.!]?\s*$/i;
/** "Cancel the edit", "discard my changes": the whole change, in so many words, wherever it is said. */
const CANCEL_THE_EDIT = /^\s*(please\s+)?(cancel|discard|undo|abandon|scrap)\s+(the\s+|my\s+|this\s+|these\s+|all\s+(the\s+|my\s+|these\s+)?)?(edit|edits|change|changes|editing)(\s+please)?\s*[.!]?\s*$/i;
/** "Keep it as it was", "same", "no change": a line being changed keeps its quantity or discount. */
const KEEP_IT = /^\s*(?:(?:ok(?:ay)?|no)[,\s]+)?(?:keep(?:\s+it)?(?:\s+the\s+same|\s+as\s+(?:it\s+)?(?:was|is|before))?|(?:the\s+)?same(?:\s+as\s+before)?|as\s+before|as\s+it\s+(?:was|is)|no\s+change|unchanged|leave\s+it(?:\s+as\s+it\s+(?:was|is))?|don'?t\s+change(?:\s+it)?)\s*[.!]?\s*$/i;
/** "Save", "save it", "save the changes": yes, at the review of a change. */
const SAVE_IT = /^\s*(ok(ay)?[,\s]+|yes[,\s]+)?(please\s+)?save(\s+(it|them|this|now|the changes|changes|my changes))?(\s+please)?\s*[.!]?\s*$/i;

const REASONS: Record<string, string> = {
  'why:customer': 'The customer asked for a change',
  'why:mistake': 'Correcting a mistake',
  'why:price': 'Prices or discount agreed again',
};

/** The proforma this conversation has just made (or just changed), opened to change. */
async function editThisOne(port: ProformaPort, st: BotState): Promise<BotMessage[]> {
  if (!port.canEdit) return [{ text: NO_EDIT_RIGHT, tone: 'warn' }];
  return st.result ? openEdit(port, st, st.result.salesOrderId) : [];
}

/**
 * A proforma opened to change: its customer, lines and type as the book has
 * them, shown as it stands (through the same edit the save makes, so one that
 * can't be changed is said now), then what to change. Nothing in the
 * conversation moves if it can't be opened.
 */
async function openEdit(port: ProformaPort, st: BotState, salesOrderId: string): Promise<BotMessage[]> {
  if (!port.canEdit) return [{ text: NO_EDIT_RIGHT, tone: 'warn' }];
  if (port.editLocked) return [{ text: port.editLocked, tone: 'warn' }];
  const next = structuredClone(st);
  const r = st.result;
  let of: { salesOrderId: string; salesOrderNumber: string; proformaNumber: string; totalPaise: number };
  if (port.demo && r && r.salesOrderId === salesOrderId) {
    // Nothing was saved on the demo: the proforma is this conversation's own.
    of = { ...r };
  } else {
    let p: Awaited<ReturnType<ProformaPort['proformaToEdit']>>;
    try {
      p = await port.proformaToEdit(salesOrderId);
    } catch (err) {
      const problem = personProblem(err);
      if (!problem) throw err;
      return [{ text: problem, tone: 'warn' }];
    }
    if (!p) return [{ text: "That proforma can't be changed any more: it may be invoiced, delivered, ready for delivery or cancelled already.", tone: 'warn' }];
    const c = await port.customer(p.customerId);
    if (!c) {
      return [{ text: `${p.customerName}, the customer on ${p.proformaNumber}, is not one of your active customers any more, so it can't be changed here. Change it on sales order ${p.salesOrderNumber}.`, tone: 'warn' }];
    }
    // Another customer's email and number are not this one's.
    if (c.id !== st.customer?.id) {
      next.email = null;
      next.phone = null;
    }
    next.customer = c;
    next.lines = p.lines;
    // Its own type: a bill of supply as saved, else what its customer takes; an export's IGST as saved.
    next.invoiceType = p.billOfSupply ? 'bos' : typeOfTreatment(c.treatment);
    next.exportWithTax = p.exportWithTax ?? null;
    // Its payment terms as saved ('' for none): not asked again, changed from the menu.
    next.paymentTerms = p.paymentTerms ?? '';
    of = { salesOrderId: p.salesOrderId, salesOrderNumber: p.salesOrderNumber, proformaNumber: p.proformaNumber, totalPaise: p.totalPaise };
  }
  if (!next.customer || !next.lines.length) return [];
  next.editOf = {
    ...of,
    fromDone: !!r,
    was: { customer: structuredClone(next.customer), lines: structuredClone(next.lines), invoiceType: next.invoiceType, exportWithTax: next.exportWithTax, paymentTerms: next.paymentTerms ?? '' },
  };
  next.result = null;
  next.source = null;
  next.invoice = null;
  next.draft = null;
  next.typed = null;
  next.seed = null;
  next.editing = null;
  next.reason = null;
  next.sendBy = null;
  next.step = 'change';
  let preview: BotPreview;
  try {
    preview = await port.preview(next);
  } catch (err) {
    const problem = personProblem(err);
    if (!problem) throw err;
    return [{ text: `${bold(of.proformaNumber)} can't be changed here: ${problem}`, tone: 'warn' }];
  }
  Object.assign(st, next);
  return [{
    text: `Changing ${bold(of.proformaNumber)}, on sales order ${of.salesOrderNumber}. It keeps its PI number and date. This is it as it stands:`,
    card: { type: 'preview', preview },
  }];
}

/** The change given up: the proforma as it was opened, and nothing saved. */
function cancelEdit(st: BotState): BotMessage[] {
  const e = st.editOf!;
  st.customer = e.was.customer;
  st.lines = e.was.lines;
  st.invoiceType = e.was.invoiceType;
  st.exportWithTax = e.was.exportWithTax;
  st.paymentTerms = e.was.paymentTerms ?? '';
  st.editOf = null;
  st.reason = null;
  st.draft = null;
  st.typed = null;
  st.editing = null;
  st.sendBy = null;
  // Back where it was opened from: the proforma just made, or the list.
  if (e.fromDone) {
    st.result = { salesOrderId: e.salesOrderId, salesOrderNumber: e.salesOrderNumber, proformaNumber: e.proformaNumber, totalPaise: e.totalPaise };
    st.step = 'done';
  } else {
    st.customer = null;
    st.lines = [];
    st.step = 'edit-pick';
  }
  return [{ text: `Nothing is changed: ${bold(e.proformaNumber)} stays as it was.` }];
}

async function answerEditPick(port: ProformaPort, st: BotState, choice: string, text: string): Promise<BotMessage[]> {
  if (choice === 'edit:all') {
    st.typed = null;
    return [];
  }
  if (choice === 'edit:this' || choice === 'edit:cancel') return [];
  if (choice.startsWith('edit:')) return openEdit(port, st, choice.slice(5));
  if (!text) return [];
  const list = await port.editableProformas();
  // "PI/26-27/0004", "the proforma for Kumar Steels", "Kumar Steels": what names it.
  const found = findProformas(proformaQuery(text), list);
  if (found.length === 1) return openEdit(port, st, found[0].salesOrderId);
  if (!found.length) {
    st.typed = null;
    return list.length ? [{ text: `No proforma you can change matches "${said(text)}". Tap one below, or type its PI number or the company's name.`, tone: 'warn' }] : [];
  }
  st.typed = said(text);
  return [];
}

function answerReason(st: BotState, choice: string, text: string): BotMessage[] {
  const why = REASONS[choice] ?? (text.replace(/\s+/g, ' ').trim().length >= 3 ? text.replace(/\s+/g, ' ').trim().slice(0, 500) : null);
  if (!why) return text ? [{ text: 'Type a few words on why it is being changed, or tap one of the reasons.', tone: 'warn' }] : [];
  st.reason = why;
  st.step = 'send';
  return [];
}

/** The changes saved over the proforma, then sent again if asked. */
async function saveEdit(port: ProformaPort, st: BotState): Promise<BotMessage[]> {
  const e = st.editOf!;
  let made: PortCreated;
  try {
    made = await port.update(st);
  } catch (err) {
    const problem = personProblem(err);
    if (!problem) throw err;
    st.step = 'review';
    return [{ text: `I couldn't save the changes: ${problem}`, tone: 'error' }];
  }
  st.result = { salesOrderId: made.salesOrderId, salesOrderNumber: made.salesOrderNumber, proformaNumber: made.proformaNumber, totalPaise: made.totalPaise };
  // A send after this save is its own, not the one after the last save.
  st.revision += 1;
  st.editOf = null;
  st.reason = null;
  st.step = 'done';
  const was = made.wasTotalPaise ?? e.totalPaise;
  const total = made.totalPaise === was ? `The total stays ${inr(made.totalPaise)}.` : `The total was ${inr(was)}; it is now ${inr(made.totalPaise)}.`;
  return saved(port, st, made, port.demo
    ? `This is the online demo, so nothing was saved or sent. On your own company, ${bold(made.proformaNumber)} is changed now, keeping its number and date. ${total}`
    : `Saved. ${bold(made.proformaNumber)} is changed, keeping its number and date, on sales order ${made.salesOrderNumber}. ${total}${addedWords(st, made)}`,
  { wasTotalPaise: was });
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
  // Another proforma than the one this conversation made: its type is its own, not the conversation's.
  if (p.salesOrderId !== st.result?.salesOrderId) {
    st.invoiceType = p.billOfSupply ? 'bos' : null;
    st.exportWithTax = p.exportWithTax ?? null;
  }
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
  // Close enough to be that customer: "Apex Motors" is not Ravi Motors because both are Motors (0.57).
  const ranked = rankByName(t, list, (p) => [p.customerName], { limit: 50, floor: 0.7 });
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

/** The question the conversation is at, asked again (the AI reads it before answering for the person). */
export function askNow(port: ProformaPort, st: BotState): Promise<Asked> {
  return ask(port, st);
}

const q = (n: number | string, title: string, body: string) => `${bold(`${n}. ${title}`)}  \n${body}`;

async function ask(port: ProformaPort, st: BotState): Promise<Asked> {
  const c = st.customer;
  const name = c?.name ?? 'the customer';
  const d = st.draft;
  switch (st.step) {
    case 'type': {
      // A company named at the start: the type it takes is the likely one.
      const seeded = st.seed ? clearWinner(rankByName(st.seed, await port.customers(), (r) => [r.name, r.legalName, r.tradeName]), 0.97) : null;
      const likely: InvoiceType | null = seeded ? typeOfTreatment(seeded.treatment) : null;
      return {
        messages: [{
          text: q(1, 'Invoice type', `Which type of invoice is this proforma for${st.seed ? ` ${bold(seeded?.name ?? st.seed)}` : ''}? The proforma is that type, and so is the tax invoice made from it.`),
          options: INVOICE_TYPES.map((t) => ({
            id: `type:${t}`, label: INVOICE_TYPE_FULL[t] ? `${INVOICE_TYPE_LABEL[t]} (${INVOICE_TYPE_FULL[t]})` : INVOICE_TYPE_LABEL[t], hint: INVOICE_TYPE_HINT[t], primary: t === likely,
          })),
        }],
        input: { kind: 'text', placeholder: 'B2B, B2C, Export, SEZ or Bill of Supply' },
      };
    }
    case 'company': {
      const t = st.invoiceType;
      const all = await port.customers();
      // 2. Existing or new, asked first.
      if (st.custMode === null || (st.custMode === 'new' && port.newCustomerForm)) {
        return {
          messages: [{
            text: q(2, 'Customer', `Is this proforma for an existing customer or a new one?${all.length ? '' : ' You have no customers yet, so it is a new one.'}`),
            options: [
              ...(all.length ? [{ id: 'cust:existing', label: 'Existing customer', hint: 'Find them by the first four letters of the name', primary: true }] : []),
              { id: 'cust:new', label: 'New customer', hint: port.newCustomerForm ? 'Fill in all their details on the New Customer form' : 'Their name and details, here', primary: !all.length },
            ],
          }],
          input: { kind: 'text', placeholder: 'Existing or new, or type the first four letters of the name' },
        };
      }
      // A new customer on the online demo: the name, then their details, here.
      if (st.custMode === 'new' && !port.newCustomerForm) {
        const who = t === 'b2c' ? 'buyer' : t === 'export' ? 'customer abroad' : t === 'sez' ? 'unit in the Special Economic Zone' : 'customer';
        return {
          messages: [{
            text: q(2, 'New customer', `What is the new ${who}'s name, as it should print on the proforma?${t === 'b2c' || t === 'export' ? '' : ' Or paste their GST number.'}`),
            options: [{ id: 'cust:existing', label: 'No, an existing customer' }],
          }],
          input: { kind: 'text', placeholder: t === 'b2c' || t === 'export' ? 'Customer name' : 'Company name or GST number' },
        };
      }
      if (!all.length) {
        return {
          messages: [{ text: q(2, 'Customer', 'You have no customers yet: add this one as a new customer.'), options: [{ id: 'cust:new', label: 'New customer', primary: true }] }],
          input: { kind: 'none', placeholder: '' },
        };
      }
      // An existing customer: found by the first four letters of the name. Those who take this
      // type of invoice, the latest billed first, to tap.
      const fitting = (await port.recentCustomers()).filter((r) => fits(st, r)).slice(0, 5);
      if (fitting.length < 5) {
        const shown = new Set(fitting.map((r) => r.id));
        fitting.push(...all.filter((r) => fits(st, r) && !shown.has(r.id)).slice(0, 5 - fitting.length));
      }
      const paste = t === 'b2c' || t === 'export' ? '' : ', or paste their GST number';
      return {
        messages: [{
          text: q(2, 'Existing customer', `Type the first four letters of the customer's name${paste}.${fitting.length ? ' Billed lately:' : ''}`),
          options: [
            ...fitting.map((r) => ({ id: `cust:${r.id}`, label: r.name, hint: customerHint(r) })),
            { id: 'cust:new', label: 'A new customer instead' },
          ],
        }],
        input: { kind: 'text', placeholder: 'First four letters of the name' },
      };
    }
    case 'company-pick': {
      const all = await port.customers();
      const typed = st.typed ?? '';
      // The names that start with the letters typed (those who take this type of invoice first),
      // or, for a whole name typed, the close ones.
      const starting = st.custMode === 'existing' ? byLetters(typed, all) : [];
      const rows = starting.length
        ? [...starting.filter((r) => fits(st, r)), ...starting.filter((r) => !fits(st, r))].slice(0, 8)
        : rankByName(typed, all, (r) => [r.name, r.legalName, r.tradeName]).map(({ row }) => row);
      const more = starting.length > 8 ? ` These are 8 of the ${starting.length}: type more of the name to narrow them.` : '';
      return {
        messages: [{
          text: starting.length
            ? `${starting.length === 1 ? 'This customer\'s name starts' : 'These customers\' names start'} with "${typed}". Which one?${more}`
            : `These are close to "${typed}" in your customers. Is it one of them?`,
          options: [
            ...rows.map((row) => ({ id: `cust:${row.id}`, label: row.name, hint: customerHint(row) })),
            st.custMode === 'existing' || port.newCustomerForm
              ? { id: 'cust:new', label: 'None of these: a new customer' }
              : { id: 'newco', label: `No, add "${typed}" as a new company` },
          ],
        }],
        input: { kind: 'text', placeholder: 'Or type more of the name' },
      };
    }
    case 'gstin': {
      const onForm = st.custMode === 'new' && port.newCustomerForm;
      return {
        messages: [{
          text: q(3, 'GST number', onForm
            ? 'What is the new customer\'s GST number? Their name and address are read from it on the New Customer form.'
            : `What is ${bold(name)}'s GST number? I'll fill in their address from it.`),
          // A unit in a Special Economic Zone always has one; a business-to-business buyer without one makes it B2C.
          options: [
            ...(st.invoiceType === 'sez'
              ? [{ id: 'chg:type', label: 'Not in a Special Economic Zone: change the invoice type' }]
              : [{ id: 'gst:none', label: st.invoiceType === 'b2b' ? 'Not registered for GST (make it B2C, to a consumer)' : 'Not registered for GST' }]),
            ...(onForm ? [{ id: 'cust:existing', label: 'No, an existing customer' }] : []),
          ],
        }],
        input: { kind: 'gstin', placeholder: '15 characters, like 33AABCR1234A1Z5' },
      };
    }
    case 'new-customer': {
      const g = c?.gstin ?? null;
      return {
        messages: [{
          text: q(3, 'New customer', `Fill in ${g ? `the customer with GST number ${g}` : c && c.name !== NEW_ONE ? `${bold(c.name)}'s details` : 'the new customer\'s details'} on the New Customer form: it opens in a new tab${g ? ', with their name and address read from the GST number' : ''}. Save it there, and I'll carry on here with that customer.`),
          options: [
            { id: 'newcust:open', label: 'Open the New Customer form', href: newCustomerHref(st), primary: true },
            { id: 'newcust:saved', label: 'I\'ve saved the customer' },
            { id: 'cust:existing', label: 'No, an existing customer' },
            ...(st.invoiceType === 'export' ? [{ id: 'chg:type', label: 'Not abroad: change the invoice type' }] : []),
          ],
        }],
        input: { kind: 'text', placeholder: 'Or type the first four letters of the saved customer\'s name' },
      };
    }
    case 'country':
      return {
        messages: [{
          text: q(3, 'Country', `Which country is ${bold(name)} in? An export has no GST number: the place of supply is outside India.`),
          options: [
            ...['AE', 'US', 'GB', 'SG', 'SA', 'LK'].map((code) => ({ id: `country:${code}`, label: countryName(code) })),
            { id: 'chg:type', label: 'Not abroad: change the invoice type' },
          ],
        }],
        input: { kind: 'text', placeholder: 'Country, like United Arab Emirates' },
      };
    case 'export-tax': {
      const x = port.exports;
      if (x.lutGap) {
        // No LUT in force today: an export pays IGST, and there is nothing to choose.
        st.exportWithTax = true;
        st.step = st.lines.length ? 'review' : 'kind';
        const next = await ask(port, st);
        return {
          ...next,
          messages: [{ text: `${x.lutGap.replace(/\.$/, '')}, so this export pays IGST (claimed back as a refund). To export under a LUT, add it in Settings → Organisation.`, tone: 'warn' }, ...next.messages],
        };
      }
      return {
        messages: [{
          text: `${bold('Under the Letter of Undertaking or with IGST?')}  \nAn export goes under your Letter of Undertaking (LUT) with no integrated GST (IGST), or pays IGST and claims it back.`,
          options: [
            { id: 'tax:lut', label: 'Under the Letter of Undertaking, no IGST', hint: x.lutArn ? `LUT ${x.lutArn}` : undefined, primary: !x.defaultWithTax },
            { id: 'tax:igst', label: 'With IGST paid', hint: 'Claimed back as a refund', primary: x.defaultWithTax },
          ],
        }],
        input: { kind: 'text', placeholder: 'Letter of Undertaking or IGST' },
      };
    }
    case 'address':
      return {
        messages: [{
          text: q(4, 'Address', `From the GST records for ${c!.gstin}. Use this address?`),
          card: { type: 'customer', customer: c!, stateName: stateName(c!.stateCode ?? ''), note: lookupNote(c!) },
          options: [{ id: 'addr:ok', label: 'Use this address', primary: true }, { id: 'addr:edit', label: 'Type a different address' }],
        }],
        input: { kind: 'text', placeholder: 'Or type the address' },
      };
    case 'address-text':
      return {
        messages: [{
          text: q(4, 'Address', c?.treatment === 'overseas'
            ? `Type ${bold(name)}'s billing address in ${countryName(c.country) || 'their country'}: street, city and postcode.`
            : `Type ${bold(name)}'s billing address: street, city and PIN code${c?.gstin ? '' : ', and the state'}.`),
          options: [{ id: 'addr:skip', label: 'Skip the address' }],
        }],
        input: { kind: 'text', placeholder: c?.treatment === 'overseas' ? 'Street, city, postcode' : 'Street, city, PIN code' },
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
          text: q(5, 'Goods or service', `Is the ${st.lines.length ? 'next' : 'first'} item goods or a service?`),
          options: [{ id: 'kind:goods', label: 'Goods' }, { id: 'kind:service', label: 'Service' }],
        }],
        input: { kind: 'text', placeholder: 'Or type the product name' },
      };
    case 'product': {
      const kind = d?.kind ?? 'goods';
      const what = kind === 'goods' ? 'goods' : 'service';
      // Named for what it is: a service is not a product, and has no "nos" to count.
      const title = kind === 'goods' ? 'Product' : 'Service';
      const placeholder = kind === 'goods' ? 'Product name (you can add "10 numbers 5%")' : 'Service name, like "Installation charges"';
      if (st.invoiceType === 'bos') {
        // A bill of supply: only what carries no GST, the most sold first.
        const popular = (await port.popularItems(kind)).filter(zeroRated);
        const shown = new Set(popular.map((i) => i.id));
        const list = [...popular, ...(await port.items(kind)).filter((i) => zeroRated(i) && !shown.has(i.id))].slice(0, 8);
        return {
          messages: [{
            text: q(6, title, list.length
              ? `Which exempt, nil-rated or non-GST ${what}? A bill of supply takes only those. Pick from your list, or type a new one and I'll add it to your Items.`
              : `None of your ${what === 'goods' ? 'goods' : 'services'} is exempt, nil-rated or non-GST yet. Type a new one and I'll add it to your Items as one.`),
            options: [...list.map((i) => ({ id: `item:${i.id}`, label: i.name, hint: itemHint(i) })), { id: 'chg:type', label: 'Change the invoice type' }],
          }],
          input: { kind: 'text', placeholder },
        };
      }
      const popular = await port.popularItems(kind);
      // None on file to pick: said, not "pick from your list" over no list. Items that are only
      // bought, or archived, are not offered for sale.
      const none = kind === 'goods'
        ? `You have no goods for sale in Items yet. Type the product's name and I'll add it to your Items.`
        : `You have no services for sale in Items yet. Type the service's name (like "Installation charges" or "Annual maintenance") and I'll add it to your Items.`;
      return {
        messages: [{
          text: q(6, title, popular.length
            ? `Which ${what}? Pick from your list, or type its name. Something new? Type it and I'll add it to your Items.`
            : `${none} An item kept for purchases only isn't offered here: mark it for sales in Items to see it.`),
          options: [
            ...popular.map((i) => ({ id: `item:${i.id}`, label: i.name, hint: itemHint(i) })),
            // Nothing to pick: goods instead, if a service was tapped by mistake (and the other way).
            ...(popular.length ? [] : [{ id: kind === 'goods' ? 'kind:service' : 'kind:goods', label: kind === 'goods' ? 'It is a service' : 'It is goods' }]),
          ],
        }],
        input: { kind: 'text', placeholder },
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
            { id: 'newitem', label: `None: add "${split.name || st.typed}" as a new ${d?.kind === 'service' ? 'service' : 'product'}` },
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
      if (st.invoiceType === 'bos') {
        return {
          messages: [{
            text: `Is ${bold(d!.name ?? 'it')} exempt, nil-rated or non-GST? A bill of supply carries no GST.`,
            options: [
              { id: 'pref:exempt', label: 'Exempt', primary: true },
              { id: 'pref:nil', label: 'Nil-rated' },
              { id: 'pref:non_gst', label: 'Non-GST', hint: 'Outside GST: petrol, alcohol for drinking' },
              { id: 'chg:type', label: 'It is taxed: change the invoice type' },
            ],
          }],
          input: { kind: 'text', placeholder: 'Exempt, nil-rated or non-GST' },
        };
      }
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
          options: ['NOS', 'PCS', 'KGS', 'LTR', 'MTR', 'BOX', 'SET', 'PAC'].map((u) => ({ id: `unit:${u}`, label: uqcWords(u) })),
        }],
        input: { kind: 'text', placeholder: 'Unit, like pieces or kilograms' },
      };
    case 'new-rate':
      return {
        messages: [{ text: `Selling rate for ${bold(d!.name ?? 'it')}, per ${perWord(d!.uqc)}, before GST?` }],
        input: { kind: 'number', placeholder: 'Rate in ₹, like 450' },
      };
    case 'qty': {
      const stocked = d?.kind === 'goods' && d.inStock !== null && d.inStock !== undefined;
      return {
        messages: [{
          text: q(8, stocked ? 'Stock and quantity' : 'Quantity',
            `What quantity of ${bold(d?.name ?? 'it')}${unitIn(d?.uqc)}?${stocked ? ` ${units(d!.inStock!, d!.uqc)} in stock.` : ''}`),
          // A line being changed: its quantity as it was, to keep.
          ...(d?.was ? { options: [{ id: 'qty:keep', label: `Keep ${units(d.was.qty, d.uqc)}`, hint: 'as it was' }] } : {}),
        }],
        input: { kind: 'number', placeholder: `Quantity${unitIn(d?.uqc)}` },
      };
    }
    case 'discount': {
      // A discount the customer's price list gives for this quantity comes first.
      const terms = c?.id && d?.itemId ? await port.customerPrices(c.id) : null;
      const earned = (terms?.discounts ?? [])
        .filter((r) => (r.itemId === null || r.itemId === d?.itemId) && (d?.qty ?? 0) >= r.minQty)
        .reduce((best, r) => Math.max(best, r.discountPct), 0);
      // A line being changed: its discount as it was comes first.
      const was = d?.was;
      const kept = was?.discountPct ? `${(was.discountLabel ?? `${was.discountPct}%`).replace(/\s*off$/i, '')} off` : null;
      const options: BotOption[] = [
        ...(kept ? [{ id: 'disc:keep', label: `Keep ${kept}`, hint: 'as it was', primary: true }] : []),
        ...(earned > 0 ? [{ id: `disc:${earned}`, label: `${earned}%`, hint: `${name}'s price list`, primary: !was }] : []),
        { id: 'disc:none', label: 'No discount', primary: was ? !kept : !(earned > 0), ...(was && !kept ? { hint: 'as it was' } : {}) },
        ...[5, 10].filter((p) => p !== earned).map((p) => ({ id: `disc:${p}`, label: `${p}%` })),
      ];
      return {
        messages: [{ text: q(9, 'Discount', `Any discount on ${bold(d?.name ?? 'this line')}? Type it as 10% or ₹500.`), options }],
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
    case 'desc': {
      const item = d?.itemId ? await port.item(d.itemId) : null;
      const fromItems = descText(item?.description);
      const was = d?.was && d.was.details !== undefined ? d.was.details : undefined;
      const product = bold(d?.name ?? 'it');
      const body = was !== undefined
        ? (was ? `The description under ${product} now:  \n${quoteLines(was)}  \nType the new one, or keep it.` : `${product} has no description now. Type one to print under its name.`)
        : fromItems
          ? `What should print under ${product}? Items keeps this description:  \n${quoteLines(fromItems)}  \nUse it, or type a different one.`
          : `What should print under ${product}: its size, model, or what the work covers? Type it, or tap ${bold('No description')}.${d?.itemId ? '' : ' It is saved with the new item in Items too.'}`;
      return {
        messages: [{
          text: q(7, 'Description', body),
          options: [
            ...(was ? [{ id: 'desc:same', label: 'Keep it as it is', primary: true }] : []),
            ...(fromItems && fromItems !== was ? [{ id: 'desc:items', label: 'Use the description from Items', primary: was === undefined }] : []),
            { id: 'desc:none', label: 'No description', ...(was === null ? { hint: 'as it was' } : {}) },
          ],
        }],
        input: { kind: 'longtext', placeholder: 'Description: size, model, what is included…' },
      };
    }
    case 'terms': {
      const own = c?.paymentTerms || null;
      const options: BotOption[] = [
        ...(st.paymentTerms ? [{ id: 'terms:same', label: 'Keep them as they are', hint: termsSaid(st.paymentTerms).slice(0, 60), primary: true }] : []),
        ...(own && own !== st.paymentTerms ? [{ id: 'terms:customer', label: termsSaid(own), hint: `${name}'s usual terms`, primary: !st.paymentTerms }] : []),
        ...(own === '100% advance' ? [] : [{ id: 'terms:advance', label: '100% advance', primary: !own && !st.paymentTerms }]),
        ...PAYMENT_TERMS.filter((p) => p.value !== own).map((p) => ({ id: `terms:${p.value}`, label: p.label, ...(p.days > 0 ? { hint: `Pay within ${p.days} days` } : {}) })),
        { id: 'terms:none', label: 'No payment terms' },
      ];
      return {
        messages: [{
          text: q(10, 'Payment terms', `What are the payment terms of this proforma? Tap one, or type your own, like "60% advance, 30% on delivery, 10% after installation".`),
          options,
        }],
        input: { kind: 'text', placeholder: 'Payment terms, in your words' },
      };
    }
    case 'review':
      return askReview(port, st);
    case 'change':
      return {
        messages: [{
          text: st.editOf ? `What would you like to change in ${bold(st.editOf.proformaNumber)}?` : 'What would you like to change?',
          options: [
            ...st.lines.flatMap((l, i) => [
              { id: `chg:line:${i}`, label: `Quantity or discount: ${l.name}` },
              { id: `chg:rate:${i}`, label: `Rate: ${l.name}`, hint: ratePer(l.ratePaise, l.uqc) },
              { id: `chg:desc:${i}`, label: `Description: ${l.name}`, hint: l.details ? `${l.details.split('\n')[0].slice(0, 40)}${l.details.length > 40 ? '…' : ''}` : 'none yet' },
              { id: `chg:remove:${i}`, label: `Remove ${l.name}` },
            ]),
            { id: 'chg:add', label: 'Add another item' },
            { id: 'chg:terms', label: 'Payment terms', hint: st.paymentTerms ? termsSaid(st.paymentTerms).slice(0, 60) : 'none' },
            { id: 'chg:customer', label: 'A different customer' },
            { id: 'chg:type', label: 'The invoice type', hint: st.invoiceType ? INVOICE_TYPE_LABEL[st.invoiceType] : undefined },
            { id: 'chg:back', label: st.editOf ? 'Nothing more: back to the proforma to save it' : 'Nothing, back to the proforma', primary: true },
            ...(st.editOf ? [{ id: 'edit:cancel', label: 'Cancel: keep it as it was' }] : []),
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
            ...(port.canEdit && !port.editLocked ? [{ id: 'edit:this', label: 'Edit this proforma', hint: 'Items, quantities, discount, customer or type' }] : []),
            ...(port.canInvoice ? [{ id: 'inv:this', label: 'Make the tax invoice from it now', hint: 'When the customer is ready to buy' }] : []),
          ],
        }],
        input: { kind: 'text', placeholder: port.canEdit && !port.editLocked ? 'Or "edit it", or "proforma for <company>"' : 'Or "proforma for <company>"' },
      };
    case 'edit-pick':
      return askEditPick(port, st);
    case 'edit-reason':
      return {
        messages: [{
          text: `${bold('Why are you changing it?')}  \nYour company keeps a reason for every change in the audit trail, beside who made it and when.`,
          options: [...Object.entries(REASONS).map(([id, label]) => ({ id, label })), { id: 'edit:cancel', label: 'Cancel: keep it as it was' }],
        }],
        input: { kind: 'text', placeholder: 'The reason for the change' },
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

async function askEditPick(port: ProformaPort, st: BotState): Promise<Asked> {
  const list = await port.editableProformas();
  if (!list.length) {
    return {
      messages: [{
        text: port.demo
          ? 'The sample company has no proforma to change yet. Make one first: when it is made, tap **Edit this proforma**.'
          : 'There is no proforma to change: each one is invoiced or delivered already, or none has been made yet. Make one first.',
        options: [{ id: 'restart', label: 'Make a proforma', primary: true }],
      }],
      input: { kind: 'text', placeholder: 'Or "proforma for <company>"' },
    };
  }
  const shown = st.typed ? findProformas(st.typed, list) : list;
  const options: BotOption[] = shown.slice(0, 8).map((p) => ({
    id: `edit:${p.salesOrderId}`,
    label: `${p.proformaNumber} · ${p.customerName}`,
    hint: `${inr(p.totalPaise)} · ${dmy(p.proformaDate)} · ${p.salesOrderNumber}`,
  }));
  if (st.typed) options.push({ id: 'edit:all', label: `All proformas you can change (${list.length})` });
  const more = !st.typed && list.length > 8 ? ` The ${list.length - 8} older ones: type the PI number or the company's name.` : '';
  const moreTyped = st.typed && shown.length > 8 ? ` The latest 8 of ${shown.length} are below: type the PI number for another.` : '';
  return {
    messages: [{
      text: st.typed
        ? `These proformas match "${st.typed}". Which one?${moreTyped}`
        : `${bold('Which proforma?')}  \nWhich proforma do you want to change? Tap it, or type its PI number or the company's name. One invoiced or delivered already can't be changed.${more}`,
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
        text: q(2, 'The tax invoice', `Here is the ${(preview.title ?? 'tax invoice').toLowerCase()} from ${bold(src.proformaNumber)}${preview.typeLabel ? ` (${preview.typeLabel})` : ''}, at the proforma's prices and discounts. Make it?`),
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
    const e = st.editOf;
    if (e) {
      const total = preview.totalPaise === e.totalPaise ? '' : ` The total goes from ${inr(e.totalPaise)} to ${inr(preview.totalPaise)}.`;
      return {
        messages: [{
          text: `Here is ${bold(e.proformaNumber)} with your changes, as it will be saved: the same PI number and date.${total} Save it?`,
          card: { type: 'preview', preview },
          options: [
            { id: 'review:ok', label: 'Save changes', primary: true },
            { id: 'review:change', label: 'Change something else' },
            { id: 'edit:cancel', label: 'Cancel: keep it as it was' },
          ],
        }],
        input: { kind: 'text', placeholder: 'Or type save, or what to change' },
      };
    }
    return {
      messages: [{
        text: `Here is the ${preview.typeLabel ? `${preview.typeLabel} ` : ''}proforma for ${bold(preview.customerName)}. Does it look right?`,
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
  const editing = !invoicing && !!st.editOf;
  const verb = invoicing ? 'Make' : editing ? 'Save' : 'Create';
  const options: BotOption[] = [
    { id: 'send:whatsapp', label: `${verb} it and send on WhatsApp`, hint: phone ?? 'I will ask for the number', primary: true },
    { id: 'send:email', label: `${verb} it and email it`, hint: email ?? 'I will ask for the address' },
    { id: 'send:both', label: `${verb} it and send both ways` },
    { id: 'send:none', label: `${verb} it, don't send yet` },
    ...(editing ? [{ id: 'edit:cancel', label: 'Cancel: keep it as it was' }] : []),
  ];
  const notes = [
    port.mailReady || port.demo ? null : 'Email is not set up on this server yet, so for email I will open your own mail app with everything filled in.',
  ].filter(Boolean);
  const body = invoicing
    ? `How should the tax invoice go to ${bold(c.name)}? Making it posts it to your books and marks the order Ready for delivery.`
    : editing
      ? `Send the changed proforma to ${bold(c.name)} again? Saving it changes ${st.editOf!.proformaNumber} in place: the same number and date.`
      : `How should it go to ${bold(c.name)}? Creating it saves the proforma.`;
  const full = `${body}${notes.length ? `  \n${notes.join(' ')}` : ''}`;
  return {
    messages: [{
      text: editing ? `${bold('Save and send')}  \n${full}` : q(invoicing ? 3 : 10, 'Send', full),
      options,
    }],
    input: { kind: 'text', placeholder: 'Or type an email or WhatsApp number' },
  };
}
