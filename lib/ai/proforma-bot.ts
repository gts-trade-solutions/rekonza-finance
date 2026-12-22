// ─────────────────────────────────────────────────────────────────────────────
// The proforma assistant's conversation, as the browser and the server share it.
//
// The assistant asks the client's questions in their order:
//
//   1 the company's name           6 for goods, the stock on hand
//   2 its GST number               7 the quantity
//   3 the address the GSTIN gives  8 the discount
//   4 goods or a service           9 send it by email or WhatsApp
//   5 the product, from the list or a new one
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
// No server imports: the screen and the tests use it too.
// ─────────────────────────────────────────────────────────────────────────────

import { z } from 'zod';

export const BOT_STEPS = [
  'company', 'company-pick', 'gstin', 'address', 'address-text', 'state',
  'kind', 'product', 'product-pick', 'new-hsn', 'new-gst', 'new-unit', 'new-rate',
  'qty', 'discount', 'more', 'review', 'change', 'send', 'email', 'phone', 'done',
  // A proforma turned into the tax invoice.
  'inv-pick', 'inv-review', 'inv-send', 'inv-email', 'inv-phone', 'inv-done',
] as const;
export type BotStep = (typeof BOT_STEPS)[number];

/** What the "invoice a proforma" buttons start the assistant with: it reads as a request to invoice one. */
export const INVOICE_SEED = 'Make the tax invoice from a proforma';

/** The steps of turning a proforma into the tax invoice. */
export const isInvoiceStep = (step: BotStep | null | undefined) => !!step && step.startsWith('inv-');
/** Where a conversation has finished: a proforma made, or an invoice. */
export const isFinalStep = (step: BotStep | null | undefined) => step === 'done' || step === 'inv-done';

const TREATMENTS = ['registered', 'registered_composition', 'unregistered', 'consumer', 'overseas', 'sez', 'sez_developer', 'deemed_export', 'uin', 'tax_deductor'] as const;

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
  treatment: z.enum(TREATMENTS),
  email: s(200),
  phone: s(30),
  gstStatus: s(30),
  constitution: s(60),
  registeredOn: s(10),
  /** Where the details came from: the book, the GST system, a lookup service, the number alone, or typed. */
  source: z.enum(['book', 'gst-system', 'lookup-service', 'number', 'typed']),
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
});
export type BotLine = z.infer<typeof BotLineSchema>;

/** The line being put together: a product chosen, its quantity and discount still to come. */
export const BotDraftSchema = BotLineSchema.partial().extend({ kind: z.enum(['goods', 'service']) });
export type BotDraft = z.infer<typeof BotDraftSchema>;

export const BotStateSchema = z.object({
  v: z.literal(1),
  /** Made by the server at the start; the same proforma is never created twice for it. */
  key: z.string().min(8).max(64),
  step: z.enum(BOT_STEPS),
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
}

export interface BotPreviewLine {
  name: string;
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
  lines: BotPreviewLine[];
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

export type BotInputKind = 'text' | 'number' | 'gstin' | 'email' | 'phone' | 'none';

export interface BotTurn {
  state: BotState;
  messages: BotMessage[];
  /** What the box under the conversation takes next. */
  input: { kind: BotInputKind; placeholder: string };
  /** The online demo: nothing is saved or sent. */
  demo: boolean;
}

/** The questions in the client's words, numbered as the screen shows progress. */
export const QUESTION_OF: Partial<Record<BotStep, number>> = {
  company: 1, 'company-pick': 1, gstin: 2, address: 3, 'address-text': 3, state: 3,
  kind: 4, product: 5, 'product-pick': 5, 'new-hsn': 5, 'new-gst': 5, 'new-unit': 5, 'new-rate': 5,
  qty: 7, discount: 8, more: 8, review: 9, change: 9, send: 9, email: 9, phone: 9, done: 9,
};
export const QUESTION_COUNT = 9;

/** Turning a proforma into the tax invoice: which one, check it, send it. */
export const INVOICE_STEP_OF: Partial<Record<BotStep, number>> = {
  'inv-pick': 1, 'inv-review': 2, 'inv-send': 3, 'inv-email': 3, 'inv-phone': 3, 'inv-done': 3,
};
export const INVOICE_STEP_COUNT = 3;
