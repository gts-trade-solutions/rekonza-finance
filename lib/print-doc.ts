// The documents besides the invoice that print, save as a PDF, go by email
// and open from a link or the portal, as each does in Zoho Books: quotes,
// sales orders, delivery challans, credit notes, retainer invoices, payment
// receipts, purchase orders, vendor credits, payment advices and bills.
// lib/server/services/document-print.ts reads one into this shape and
// components/print/document-print.tsx sets it out.

import type { PrintTemplate } from './print-template';

export type PrintKind =
  | 'estimate' | 'sales-order' | 'challan' | 'credit-note' | 'retainer' | 'payment-received'
  | 'purchase-order' | 'vendor-credit' | 'payment-made' | 'bill';

export const PRINT_KINDS: PrintKind[] = [
  'estimate', 'sales-order', 'challan', 'credit-note', 'retainer', 'payment-received',
  'purchase-order', 'vendor-credit', 'payment-made', 'bill',
];

export const isPrintKind = (v: unknown): v is PrintKind => typeof v === 'string' && (PRINT_KINDS as string[]).includes(v);

/** Whose document it is: the customer's or the vendor's. */
export const PRINT_SIDE: Record<PrintKind, 'customer' | 'vendor'> = {
  estimate: 'customer', 'sales-order': 'customer', challan: 'customer', 'credit-note': 'customer', retainer: 'customer', 'payment-received': 'customer',
  'purchase-order': 'vendor', 'vendor-credit': 'vendor', 'payment-made': 'vendor', bill: 'vendor',
};

/** What a person calls one, in a sentence: "quote QT-12". */
export const PRINT_NOUN: Record<PrintKind, string> = {
  estimate: 'quote', 'sales-order': 'sales order', challan: 'delivery challan', 'credit-note': 'credit note', retainer: 'retainer invoice',
  'payment-received': 'payment receipt', 'purchase-order': 'purchase order', 'vendor-credit': 'vendor credit', 'payment-made': 'payment advice', bill: 'bill',
};

/** Which can be emailed: a bill is the vendor's own document, kept for the record. */
export const EMAILABLE: Record<PrintKind, boolean> = {
  estimate: true, 'sales-order': true, challan: true, 'credit-note': true, retainer: true, 'payment-received': true,
  'purchase-order': true, 'vendor-credit': true, 'payment-made': true, bill: false,
};

/** Which can be cloned: the ones that post nothing and move no stock. */
export const CLONABLE: Record<PrintKind, boolean> = {
  estimate: true, 'sales-order': true, challan: false, 'credit-note': false, retainer: false, 'payment-received': false,
  'purchase-order': true, 'vendor-credit': false, 'payment-made': false, bill: false,
};

export interface PrintParty {
  label: string;
  name: string;
  address: string | null;
  city: string | null;
  pincode: string | null;
  stateCode: string | null;
  /** Undefined: not printed at all (an unregistered business has no GSTIN line). */
  gstin?: string | null;
  email?: string | null;
  phone?: string | null;
}

export interface PrintLine {
  /** "Name", or "Name\nDetail line …": the item's name, then its description (splitLineText). */
  description: string | null;
  /** The item's part number (its SKU), where the line is a catalogue item. */
  partNo?: string | null;
  /** The catalogue item's name, where the line is one (splitLineText). */
  itemName?: string | null;
  hsnSac: string | null;
  qty: number | null;
  uqc: string | null;
  ratePaise: number | null;
  discountPct: number;
  taxablePaise: number;
  gstRatePct: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
  totalPaise: number;
}

export interface PrintDoc {
  kind: PrintKind;
  id: string;
  number: string;
  /** What it is called on paper: "Quotation", "Delivery Challan", "Receipt Voucher" … */
  title: string;
  /** Words the law wants on its face, or that say what it is against. */
  endorsement: string | null;
  date: string;
  status: string;
  /** Stamped on the sheet: a draft, or a cancelled document. */
  tag: 'Draft' | 'Cancelled' | null;
  /** The copies it prints in (a challan travels in triplicate, Rule 55). */
  copies: string[];
  seller: PrintParty & {
    tradeName: string | null;
    pan: string | null;
    logoUrl: string | null;
    /** The authorised signatory's signature, as an image (Settings → PDF Templates, migration 143). */
    signatureUrl: string | null;
    signatoryName: string | null;
    printLanguage: string | null;
    template: PrintTemplate;
  };
  party: PrintParty;
  partyId: string;
  shipTo: PrintParty | null;
  placeOfSupply: string | null;
  /** intra (CGST + SGST), inter (IGST), or no tax columns at all. */
  taxColumns: 'split' | 'integrated' | 'none';
  /** The rows beside the parties: number, dates, reference, mode … */
  facts: { label: string; value: string }[];
  lines: PrintLine[];
  totals: { label: string; paise: number }[];
  totalLabel: string;
  totalPaise: number;
  /** After the total: paid, applied, balance due. */
  after: { label: string; paise: number }[];
  /** A payment's invoices or bills, or a credit's applications. */
  allocations: { label: string; rows: { number: string; date: string | null; paise: number }[] } | null;
  notes: string | null;
  terms: string | null;
  /** A sales order printed as its proforma invoice: what the client's boxed format prints besides the rest. */
  proforma?: PrintProforma;
}

export interface PrintProforma {
  /** "Mode/Terms of Payment": a preset as Zoho words it ("Net 30"), or the business's own words. */
  paymentTerms: string | null;
  /** "REF:": the order's reference number. */
  reference: string | null;
  /** "Delivery :": the order's delivery method. */
  delivery: string | null;
  /**
   * The type of invoice it is: 'b2b' to a buyer with a GST number, 'b2c' to one
   * without, 'bill_of_supply', 'export_lut', 'export_with_tax' or 'sez'.
   */
  supply: 'b2b' | 'b2c' | 'bill_of_supply' | 'export_lut' | 'export_with_tax' | 'sez' | null;
  /** The bank account chosen to print (organizations.print_bank_account_id). */
  bank: { bankName: string | null; accountHolder: string | null; accountNumber: string; ifsc: string | null; branchName: string | null } | null;
}

/**
 * A line's text as saved: "Name", or "Name\nDetail 1\nDetail 2". The first
 * line is the item's name; the lines after it are its description. Text with
 * no newline is the name alone.
 *
 * Given the catalogue item's name, a text that does not start with it is the
 * item's own description (what picking an item fills in): the item's name
 * heads the line and the whole text goes under it, as the invoice has always
 * printed it.
 */
export function splitLineText(text: string | null | undefined, itemName?: string | null): { name: string; details: string | null } {
  const item = itemName?.trim() || '';
  const lines = (text ?? '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim());
  const first = lines.findIndex(Boolean);
  if (first < 0) return { name: item, details: null };
  const name = lines[first];
  if (item && name.toLowerCase() !== item.toLowerCase()) {
    return { name: item, details: lines.slice(first).filter(Boolean).join('\n') };
  }
  const details = lines.slice(first + 1).filter(Boolean).join('\n');
  return { name: item || name, details: details || null };
}
