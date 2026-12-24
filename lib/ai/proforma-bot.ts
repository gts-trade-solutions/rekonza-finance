// ─────────────────────────────────────────────────────────────────────────────
// The proforma assistant's conversation, as the browser and the server share it.
//
// The assistant asks the client's questions in their order:
//
//   1 the type of invoice: B2B, B2C, export, SEZ or bill of supply
//   2 the company's name           7 for goods, the stock on hand
//   3 its GST number (an export:   8 the quantity
//     its country)                 9 the discount
//   4 the address the GSTIN gives 10 send it by email or WhatsApp
//   5 goods or a service
//   6 the product, from the list or a new one
//
// The type decides the rest: a B2B or SEZ customer has a GSTIN, a B2C buyer
// none; an export goes under the LUT or with IGST; a bill of supply takes only
// exempt, nil-rated or non-GST products. The proforma is that type, and so is
// the tax invoice made from it.
//
// The conversation is held in the browser as a BotState and sent back with
// each answer; the server (lib/server/ai/proforma-turn.ts) reads the answer,
// moves the state on, and says what to ask next. Nothing is saved until the
// last answer: then the customer (if new), any new product, the sales order
// and its proforma invoice are made in one transaction.
//
// When the customer is ready to buy, the same assistant turns a proforma into
// the tax invoice (the steps starting "inv-"): which proforma, the invoice as
// it will be, then email or WhatsApp. It marks the order Ready for delivery,
// which raises the invoice — and the delivery challan for the goods — as the
// sales order's own Ready button does (services/order-stages.ts).
//
// A proforma made already is changed the same way (editOf): the one just made,
// or one picked from the list. It opens at its items, the same questions change
// them, and Save changes rewrites it in place, as the sales order's Edit does —
// the same PI number, date and sales order — then sends it again if asked.
//
// No server imports: the screen and the tests use it too.
// ─────────────────────────────────────────────────────────────────────────────

import { z } from 'zod';

export const BOT_STEPS = [
  'type', 'company', 'company-pick', 'gstin', 'country', 'address', 'address-text', 'state', 'export-tax',
  // A new customer, filled in on the New Customer form in a tab of its own: waited for here.
  'new-customer',
  'kind', 'product', 'product-pick', 'new-hsn', 'new-gst', 'new-unit', 'new-rate',
  // The description printed under the product's name; the payment terms of the proforma.
  'desc',
  'qty', 'discount', 'more', 'terms', 'review', 'change', 'send', 'email', 'phone', 'done',
  // A proforma turned into the tax invoice.
  'inv-pick', 'inv-review', 'inv-send', 'inv-email', 'inv-phone', 'inv-done',
  // A proforma made already, changed: which one, and why when the company asks a reason for each change.
  'edit-pick', 'edit-reason',
] as const;
export type BotStep = (typeof BOT_STEPS)[number];

/** What the "invoice a proforma" buttons start the assistant with: it reads as a request to invoice one. */
export const INVOICE_SEED = 'Make the tax invoice from a proforma';

/** The steps of turning a proforma into the tax invoice. */
export const isInvoiceStep = (step: BotStep | null | undefined) => !!step && step.startsWith('inv-');
/** Where a conversation has finished: a proforma made, or an invoice. */
export const isFinalStep = (step: BotStep | null | undefined) => step === 'done' || step === 'inv-done';

const TREATMENTS = ['registered', 'registered_composition', 'unregistered', 'consumer', 'overseas', 'sez', 'sez_developer', 'deemed_export', 'uin', 'tax_deductor'] as const;
export type BotTreatment = (typeof TREATMENTS)[number];

/**
 * The five kinds of invoice, by GST: to a registered business (B2B), to a
 * buyer with no GSTIN (B2C), an export, a supply to an SEZ unit, and a bill
 * of supply for exempt, nil-rated or non-GST goods and services.
 */
export const INVOICE_TYPES = ['b2b', 'b2c', 'export', 'sez', 'bos'] as const;
export type InvoiceType = (typeof INVOICE_TYPES)[number];

export const INVOICE_TYPE_LABEL: Record<InvoiceType, string> = {
  b2b: 'B2B', b2c: 'B2C', export: 'Export', sez: 'SEZ', bos: 'Bill of Supply',
};
/** The short forms written out, beside them on the buttons (the client reads no short forms). */
export const INVOICE_TYPE_FULL: Record<InvoiceType, string | null> = {
  b2b: 'Business to business', b2c: 'Business to consumer', export: null, sez: 'Special Economic Zone', bos: null,
};
export const INVOICE_TYPE_HINT: Record<InvoiceType, string> = {
  b2b: 'To a business registered for GST, with its GST number',
  b2c: 'To a buyer with no GST number',
  export: 'Outside India: under the Letter of Undertaking, or with integrated GST paid',
  sez: 'To a unit in a Special Economic Zone, with no integrated GST',
  bos: 'Exempt or nil-rated goods and services: no GST',
};

/**
 * The invoice a customer of this GST treatment takes (any customer in India may
 * also take a bill of supply). An SEZ developer is billed with GST, as the
 * book taxes one (resolveSupplyType in lib/tax/gst.ts): a B2B invoice, not an SEZ one.
 */
export function typeOfTreatment(t: BotTreatment): Exclude<InvoiceType, 'bos'> {
  switch (t) {
    case 'unregistered': case 'consumer': return 'b2c';
    case 'overseas': return 'export';
    case 'sez': return 'sez';
    default: return 'b2b';
  }
}

/** Whether a customer of this treatment can be billed on this type of invoice. */
export const fitsType = (type: InvoiceType, t: BotTreatment) => (type === 'bos' ? t !== 'overseas' : typeOfTreatment(t) === type);

/** What an item is for GST when it carries none, as Items keeps it (items.tax_pref). */
export const TAX_PREFS = ['taxable', 'exempt', 'nil', 'non_gst'] as const;
export type TaxPref = (typeof TAX_PREFS)[number];
export const TAX_PREF_LABEL: Record<Exclude<TaxPref, 'taxable'>, string> = { exempt: 'Exempt', nil: 'Nil-rated', non_gst: 'Non-GST' };

const s = (max: number) => z.string().max(max).nullable();

export const BotCustomerSchema = z.object({
  /** The customer on file; null for a company the assistant will add. */
  id: z.string().max(20).nullable(),
  name: z.string().min(1).max(200),
  gstin: s(15),
  legalName: s(200),
  tradeName: s(200),
  /** Street lines, as the GST record or the person gave them. */
  address: s(500),
  city: s(100),
  pincode: s(10),
  stateCode: s(2),
  /** An overseas customer's country, as its two-letter ISO code (AE, US, LK …). */
  country: z.string().regex(/^[A-Z]{2}$/).nullable().optional(),
  treatment: z.enum(TREATMENTS),
  email: s(200),
  phone: s(30),
  gstStatus: s(30),
  constitution: s(60),
  registeredOn: s(10),
  /** Where the details came from: the book, the GST system, a lookup service, the number alone, or typed. */
  source: z.enum(['book', 'gst-system', 'lookup-service', 'number', 'typed']),
  /** Their usual payment terms, as the customer's page keeps them: a preset (net_30) or in words. */
  paymentTerms: s(300).optional(),
});
export type BotCustomer = z.infer<typeof BotCustomerSchema>;

export const BotLineSchema = z.object({
  kind: z.enum(['goods', 'service']),
  /** The item on file; null for a new product, saved to Items with the proforma. */
  itemId: z.string().max(20).nullable(),
  name: z.string().min(1).max(200),
  hsnSac: s(8),
  uqc: z.string().min(1).max(10),
  ratePaise: z.number().int().min(0).max(1e13),
  gstRatePct: z.number().min(0).max(50),
  qty: z.number().positive().max(1e9),
  discountPct: z.number().min(0).max(100),
  /** The discount as it was said ("₹500 off", "10%"), for the summary. */
  discountLabel: s(40),
  /** Goods on hand when it was added; null for a service or a new product. */
  inStock: z.number().nullable(),
  /** Exempt, nil-rated or non-GST: a new product on a bill of supply is saved to Items as that. */
  taxPref: z.enum(TAX_PREFS).optional(),
  /** A line with no item, as a proforma being changed has it (typed on the order form): kept as text, not added to Items. */
  free: z.boolean().optional(),
  /**
   * The description printed under the name (null: none). The line saves its text as
   * "Name\nDescription" (lib/print-doc.ts splits it back for the prints).
   */
  details: s(780).optional(),
});
export type BotLine = z.infer<typeof BotLineSchema>;

/** The line being put together: a product chosen, its quantity and discount still to come. */
export const BotDraftSchema = BotLineSchema.partial().extend({
  kind: z.enum(['goods', 'service']),
  /** A line being changed: its quantity and discount before, offered to keep. */
  was: z.object({ qty: z.number().positive().max(1e9), discountPct: z.number().min(0).max(100), discountLabel: s(40), details: s(780).optional() }).optional(),
});
export type BotDraft = z.infer<typeof BotDraftSchema>;

/** The AI's memory of the conversation: this many messages (typed and answered), each up to this long. */
export const CHAT_TURNS = 16;
export const CHAT_TEXT_CHARS = 1200;

export const BotStateSchema = z.object({
  v: z.literal(1),
  /** Made by the server at the start; the same proforma is never created twice for it. */
  key: z.string().min(8).max(64),
  step: z.enum(BOT_STEPS),
  /** Question 1: the type of invoice. */
  invoiceType: z.enum(INVOICE_TYPES).nullable().default(null),
  /** An export: IGST paid (true) or under the LUT (false). */
  exportWithTax: z.boolean().nullable().default(null),
  /** The company named in the opening request ("a proforma for Ravi Motors"), taken up once the type is answered. */
  seed: s(200).default(null),
  customer: BotCustomerSchema.nullable(),
  lines: z.array(BotLineSchema).max(50),
  draft: BotDraftSchema.nullable(),
  /** What was typed and is being asked about: a company or product name not on file. */
  typed: s(200),
  /** The line being changed from the review, put back where it was once changed. */
  editing: z.number().int().min(0).max(49).nullable(),
  sendBy: z.enum(['email', 'whatsapp', 'both', 'none']).nullable(),
  email: s(200),
  phone: s(30),
  result: z.object({
    salesOrderId: z.string(),
    salesOrderNumber: z.string(),
    proformaNumber: z.string(),
    totalPaise: z.number().int(),
  }).nullable(),
  /** A proforma made already, being changed: saved over in place, its number and date kept. */
  editOf: z.object({
    salesOrderId: z.string().max(20),
    salesOrderNumber: z.string().max(50),
    proformaNumber: z.string().max(50),
    /** Its total before the change, to say what the change did to it. */
    totalPaise: z.number().int(),
    /** Opened from the end of the conversation that made it (not the list): a cancel goes back there. */
    fromDone: z.boolean(),
    /** It as it was opened, put back if the change is cancelled. */
    was: z.object({
      customer: BotCustomerSchema,
      lines: z.array(BotLineSchema).max(50),
      invoiceType: z.enum(INVOICE_TYPES).nullable(),
      exportWithTax: z.boolean().nullable(),
      paymentTerms: s(300).default(null),
    }),
  }).nullable().default(null),
  /** Why it is being changed, when the company keeps a reason for every change (Settings → Controls). */
  reason: s(500).default(null),
  /** Question 2: an existing customer (found by the first letters of their name) or a new one (the New Customer form). */
  custMode: z.enum(['existing', 'new']).nullable().default(null),
  /** The proforma's payment terms: a preset code (net_30) or the business's own words. Null: not asked yet. */
  paymentTerms: s(300).default(null),
  /** How many times this conversation has saved changes to its proforma: a send after each is its own. */
  revision: z.number().int().min(0).max(1000).default(0),
  /**
   * What was typed and what the AI said back, latest last (lib/server/ai/proforma-agent.ts):
   * the AI's memory of the conversation. Buttons tapped are not in it; the state says where they led.
   * `doc` is the document a message was about: only the person's words about this one say how to send it.
   */
  chat: z.array(z.object({ who: z.enum(['me', 'ai']), text: z.string().max(CHAT_TEXT_CHARS), doc: z.string().max(160).optional() })).max(CHAT_TURNS).default([]),
  /** The proforma being turned into the tax invoice. */
  source: z.object({
    salesOrderId: z.string().max(20),
    // As long as the columns they come from (sales_orders.number is 50).
    salesOrderNumber: z.string().max(50),
    proformaNumber: z.string().max(50),
    customerName: z.string().max(200),
    totalPaise: z.number().int(),
  }).nullable().default(null),
  /** The tax invoice made from it. */
  invoice: z.object({
    invoiceId: z.string().max(20),
    invoiceNumber: z.string().max(50),
    totalPaise: z.number().int(),
    /** Saved for an admin's approval (an approval rule caught it) instead of posted. */
    heldForApproval: z.boolean(),
    challanId: z.string().max(20).nullable(),
    challanNumber: z.string().max(50).nullable(),
  }).nullable().default(null),
});
export type BotState = z.infer<typeof BotStateSchema>;

export const BotAnswerSchema = z.object({
  /** A button pressed: its id. */
  choice: z.string().max(80).optional(),
  /** Something typed. */
  text: z.string().max(1000).optional(),
});
export type BotAnswer = z.infer<typeof BotAnswerSchema>;

export interface BotOption {
  id: string;
  label: string;
  /** A second, quieter line: a GSTIN and city, a price, a stock figure. */
  hint?: string;
  primary?: boolean;
  /** A page to open in a new tab instead of an answer (the New Customer form). */
  href?: string;
}

export interface BotPreviewLine {
  name: string;
  /** The description printed under the name. */
  details?: string | null;
  hsnSac: string | null;
  qty: number;
  uqc: string;
  ratePaise: number;
  discountPct: number;
  discountPaise: number;
  taxablePaise: number;
  gstRatePct: number;
  taxPaise: number;
  totalPaise: number;
  isNew: boolean;
}

export interface BotPreview {
  customerName: string;
  gstin: string | null;
  address: string | null;
  placeOfSupply: string;
  /** "CGST + SGST", "IGST", "No GST" … */
  taxLabel: string;
  /** The type of invoice: "B2B", "Export under LUT", "Bill of Supply" … */
  typeLabel?: string;
  lines: BotPreviewLine[];
  /** The payment terms, as the proforma prints them ("Net 30", or the business's own words); null for none. */
  paymentTerms?: string | null;
  subtotalPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
  /** Shipping, an adjustment, TCS: what the order carries besides its lines and tax. */
  extras?: { label: string; paise: number }[];
  roundOffPaise: number;
  totalPaise: number;
  date: string;
  /** What will be added with it: a new customer, new products. */
  adds: string[];
  /** The tax invoice from a proforma: its heading and what goes with it. */
  title?: string;
  dueDate?: string | null;
  /** What else making it does: the challan for the goods, the order marked ready. */
  notes?: string[];
}

/** An open proforma, as the list to turn into an invoice shows it. */
export interface BotProforma {
  salesOrderId: string;
  salesOrderNumber: string;
  proformaNumber: string;
  proformaDate: string;
  customerId: string;
  customerName: string;
  totalPaise: number;
  /** Part of it invoiced already: the invoice takes what is left. */
  partlyInvoiced: boolean;
}

export interface BotLink {
  label: string;
  href: string;
  /** Opens outside the app (WhatsApp, the mail app). */
  external?: boolean;
  primary?: boolean;
}

export type BotCard =
  | { type: 'customer'; customer: BotCustomer; stateName: string; note?: string }
  | { type: 'stock'; name: string; uqc: string; onHand: number; onOrders: number; ratePaise: number }
  | { type: 'preview'; preview: BotPreview }
  | {
      type: 'done';
      proformaNumber: string;
      salesOrderNumber: string;
      customerName: string;
      totalPaise: number;
      sent: string[];
      demo: boolean;
      /** Changed, not made: the same proforma saved over, and its total before. */
      edited?: boolean;
      wasTotalPaise?: number;
    }
  | {
      type: 'invoiced';
      invoiceNumber: string;
      proformaNumber: string;
      salesOrderNumber: string;
      challanNumber: string | null;
      customerName: string;
      totalPaise: number;
      heldForApproval: boolean;
      sent: string[];
      demo: boolean;
    };

export interface BotMessage {
  text: string;
  tone?: 'warn' | 'error' | 'ok';
  card?: BotCard;
  options?: BotOption[];
  links?: BotLink[];
}

/** longtext: several lines (a description), with Enter for a new line. */
export type BotInputKind = 'text' | 'longtext' | 'number' | 'gstin' | 'email' | 'phone' | 'none';

export interface BotTurn {
  state: BotState;
  messages: BotMessage[];
  /** What the box under the conversation takes next. */
  input: { kind: BotInputKind; placeholder: string };
  /** The online demo: nothing is saved or sent. */
  demo: boolean;
  /** What is typed is read by the AI (OpenAI), which answers the questions from it; buttons still answer directly. */
  ai?: boolean;
}

/**
 * The New Customer form, opened from the assistant (?from=proforma&ref=<state.key>), says on
 * this BroadcastChannel when it saves the customer; the conversation with that key carries on
 * with them (components/ai/proforma-bot.tsx, components/contacts/contact-form.tsx).
 */
export const PROFORMA_CHANNEL = 'rekonza-proforma';
export type ProformaChannelMessage = { type: 'customer-saved'; ref: string; customerId: string; name: string };

/** The questions in the client's words, numbered as the screen shows progress. */
export const QUESTION_OF: Partial<Record<BotStep, number>> = {
  type: 1, company: 2, 'company-pick': 2, gstin: 3, country: 3, 'new-customer': 3, address: 4, 'address-text': 4, state: 4, 'export-tax': 4,
  kind: 5, product: 6, 'product-pick': 6, 'new-hsn': 6, 'new-gst': 6, 'new-unit': 6, 'new-rate': 6, desc: 7,
  qty: 8, discount: 9, more: 9, terms: 10, review: 11, change: 11, send: 12, email: 12, phone: 12, done: 12,
};
export const QUESTION_COUNT = 12;

/** The type of invoice as the proforma and its invoice show it: an export says how its IGST goes. */
export function invoiceTypeLabel(type: InvoiceType | null, supplyType?: string | null): string {
  // A bill of supply is one whoever it goes to, an SEZ unit included.
  if (type === 'bos') return INVOICE_TYPE_LABEL.bos;
  if (supplyType === 'export_lut') return 'Export under LUT (no IGST)';
  if (supplyType === 'export_with_tax') return 'Export with IGST';
  if (supplyType === 'sez') return 'SEZ (no IGST)';
  return type ? INVOICE_TYPE_LABEL[type] : 'B2B';
}

/** Turning a proforma into the tax invoice: which one, check it, send it. */
export const INVOICE_STEP_OF: Partial<Record<BotStep, number>> = {
  'inv-pick': 1, 'inv-review': 2, 'inv-send': 3, 'inv-email': 3, 'inv-phone': 3, 'inv-done': 3,
};
export const INVOICE_STEP_COUNT = 3;
