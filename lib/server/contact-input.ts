import 'server-only';

// What a new customer or vendor carries, and the checks it passes, shared by
// the contact form (app/api/contacts/route.ts) and the proforma assistant
// (lib/server/ai/proforma-live.ts), so a party the assistant adds is exactly
// the party the form would have added: the same GSTIN, state and PAN rules,
// the same refusal of a GSTIN already on file, the same duplicate warnings.

import { z } from 'zod';
import { db } from './db';
import { ApiError, conflict } from './http';
import { seal } from './crypto/fields';
import { isMasked } from './bank-mask';
import { joinSections } from '../tax/tds';
import { contactProblems } from '../validation/masters';
import { ZOHO_COLUMNS } from './services/contact-fields';

const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/;

export const ContactInput = z.object({
  kind: z.enum(['customer', 'vendor', 'both']),
  displayName: z.string().trim().min(1, 'A contact needs a name.').max(200),
  legalName: z.string().trim().max(200).nullish(),
  gstin: z.string().trim().toUpperCase().regex(GSTIN, 'That is not a valid 15-character GSTIN.').nullish()
    .or(z.literal('').transform(() => null)),
  pan: z.string().trim().toUpperCase().regex(/^[A-Z]{5}\d{4}[A-Z]$/, 'A PAN is five letters, four digits, a letter.').nullish()
    .or(z.literal('').transform(() => null)),
  gstTreatment: z.enum([
    'registered', 'registered_composition', 'unregistered', 'consumer',
    'overseas', 'sez', 'sez_developer', 'deemed_export', 'uin', 'tax_deductor',
  ]),
  stateCode: z.string().length(2, 'Pick a state.'),
  email: z.string().trim().email('That email does not look right.').nullish()
    .or(z.literal('').transform(() => null)),
  phone: z.string().trim().max(20).nullish(),
  paymentTerms: z.string().trim().max(50).nullish(),
  creditLimitPaise: z.number().int().min(0).optional(),
  /** Off: payments are not matched to bills; they settle the oldest first. */
  billWise: z.boolean().optional(),
  isMsme: z.boolean().optional(),
  msmeUdyamNo: z.string().trim().max(30).nullish(),
  msmeCategory: z.enum(['micro', 'small', 'medium']).nullish(),
  msmeActivity: z.enum(['manufacturing', 'services', 'trading']).nullish(),
  /** The credit period agreed in writing; leave empty when there is none. */
  msmeAgreementDays: z.number().int().min(1).max(45, 'The MSMED Act caps an agreed period at 45 days.').nullish(),
  bankAccountName: z.string().trim().max(150).nullish(),
  // A masked number (••••1234) comes back from a form that was shown one: leave the stored number as it is.
  bankAccountNo: z.preprocess((v) => (isMasked(v) ? undefined : v), z.string().trim().regex(/^[0-9A-Za-z]{6,34}$/, 'An account number is 6 to 34 letters and digits.').nullish()
    .or(z.literal('').transform(() => null))),
  bankIfsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'An IFSC is four letters, a zero, then six letters or digits.').nullish()
    .or(z.literal('').transform(() => null)),
  bankName: z.string().trim().max(120).nullish(),
  /** The currency they are invoiced or billed in. */
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'A currency is a three-letter code, such as USD.').optional(),
  /** The price list a customer is charged from; null for the items' own prices. */
  priceListId: z.coerce.number().int().positive().nullish(),
  /** One section, as older callers send it; tdsSections wins when both come. */
  tdsSection: z.string().trim().max(10).nullish(),
  /** Every section they deduct, or are paid, under; the first is the default. */
  tdsSections: z.array(z.string().trim().toUpperCase().min(2).max(10)).max(10).nullish(),
  /** From the GSTIN and the CIN (integrations/party-lookup.ts), or typed. */
  constitution: z.string().trim().max(60).nullish(),
  gstStatus: z.string().trim().max(30).nullish(),
  gstRegisteredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Give the date as yyyy-mm-dd.').nullish().or(z.literal('').transform(() => null)),
  cin: z.string().trim().toUpperCase().regex(/^[LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6}$|^[A-Z]{3}-\d{4}$/, 'A CIN is 21 characters, like U74999TN2015PTC123456 (an LLPIN is like AAB-1234).').nullish()
    .or(z.literal('').transform(() => null)),
  incorporatedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Give the date as yyyy-mm-dd.').nullish().or(z.literal('').transform(() => null)),
  /** An international party's country, as its two-letter ISO code (US, AE, GB …). */
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Pick the country.').nullish().or(z.literal('').transform(() => null)),
  /** What a customer buys: the items its documents offer. */
  supplies: z.enum(['goods', 'service', 'both']).optional(),
  billingAddress: z.string().trim().max(500).nullish(),
  shippingAddress: z.string().trim().max(500).nullish(),
  notes: z.string().trim().max(1000).nullish(),
  /** Who chases this customer's overdue invoices (services/exceptions.ts). */
  ownerUserId: z.coerce.number().int().positive().nullish(),
  // ── Zoho's customer and vendor fields (migration 112) ──
  contactType: z.enum(['business', 'individual']).optional(),
  salutation: z.string().trim().max(20).nullish(),
  firstName: z.string().trim().max(100).nullish(),
  lastName: z.string().trim().max(100).nullish(),
  mobile: z.string().trim().max(30).nullish(),
  language: z.string().trim().max(40).optional(),
  website: z.string().trim().max(255).nullish(),
  twitter: z.string().trim().max(100).nullish(),
  facebook: z.string().trim().max(100).nullish(),
  skype: z.string().trim().max(100).nullish(),
  department: z.string().trim().max(100).nullish(),
  designation: z.string().trim().max(100).nullish(),
  taxPreference: z.enum(['taxable', 'exempt']).optional(),
  taxExemptionReason: z.string().trim().max(200).nullish(),
  billingAttention: z.string().trim().max(150).nullish(),
  billingStreet2: z.string().trim().max(255).nullish(),
  billingCity: z.string().trim().max(100).nullish(),
  billingState: z.string().trim().max(80).nullish(),
  billingPincode: z.string().trim().max(20).nullish(),
  billingCountry: z.string().trim().max(80).nullish(),
  billingPhone: z.string().trim().max(30).nullish(),
  billingFax: z.string().trim().max(30).nullish(),
  shippingAttention: z.string().trim().max(150).nullish(),
  shippingStreet2: z.string().trim().max(255).nullish(),
  shippingCity: z.string().trim().max(100).nullish(),
  shippingState: z.string().trim().max(80).nullish(),
  shippingPincode: z.string().trim().max(20).nullish(),
  shippingCountry: z.string().trim().max(80).nullish(),
  shippingPhone: z.string().trim().max(30).nullish(),
  shippingFax: z.string().trim().max(30).nullish(),
  businessLegalName: z.string().trim().max(200).nullish(),
  businessTradeName: z.string().trim().max(200).nullish(),
});

export const CreateInput = ContactInput.extend({
  /**
   * Zoho's "Opening Balance": what they owed (or were owed) before the books
   * started. Kept as an opening bill dated the day before, as the Opening
   * Balances page enters one.
   */
  openingBalancePaise: z.number().int().min(0).max(1e15).optional(),
});

/** The sections to store: the list when it came, else the single one; undefined when neither came. */
export function sectionsOf(input: Partial<z.infer<typeof ContactInput>>): string | null | undefined {
  if (input.tdsSections !== undefined) return joinSections(input.tdsSections ?? []);
  if (input.tdsSection !== undefined) return joinSections(input.tdsSection ? [input.tdsSection] : []);
  return undefined;
}

export function toRow(input: z.infer<typeof ContactInput>) {
  return {
    kind: input.kind,
    display_name: input.displayName,
    legal_name: input.legalName ?? null,
    gstin: input.gstin ?? null,
    pan: input.pan ?? null,
    gst_treatment: input.gstTreatment,
    state_code: input.stateCode,
    email: input.email ?? null,
    phone: input.phone ?? null,
    payment_terms: input.paymentTerms ?? null,
    credit_limit: ((input.creditLimitPaise ?? 0) / 100).toFixed(4),
    bill_wise: input.billWise === false ? 0 : 1,
    is_msme: input.isMsme ? 1 : 0,
    msme_udyam_no: input.msmeUdyamNo ?? null,
    msme_category: input.isMsme ? input.msmeCategory ?? null : null,
    msme_activity: input.isMsme ? input.msmeActivity ?? null : null,
    msme_agreement_days: input.isMsme ? input.msmeAgreementDays ?? null : null,
    bank_account_name: input.bankAccountName ?? null,
    bank_account_no: seal(input.bankAccountNo ?? null),
    bank_ifsc: input.bankIfsc ?? null,
    bank_name: input.bankName ?? null,
    currency: input.currency ?? 'INR',
    price_list_id: input.priceListId ?? null,
    tds_applicable: sectionsOf(input) ? 1 : 0,
    tds_section: sectionsOf(input) ?? null,
    constitution: input.constitution ?? null,
    gst_status: input.gstStatus ?? null,
    gst_registered_on: input.gstRegisteredOn ?? null,
    cin: input.cin ?? null,
    incorporated_on: input.incorporatedOn ?? null,
    country: input.country ?? null,
    supplies: input.supplies ?? 'both',
    billing_address: input.billingAddress ?? null,
    shipping_address: input.shippingAddress ?? null,
    notes: input.notes ?? null,
    owner_user_id: input.ownerUserId ?? null,
    ...Object.fromEntries(Object.entries(ZOHO_COLUMNS).map(([k, col]) => [col, (input as Record<string, unknown>)[k] ?? null])),
    contact_type: input.contactType ?? 'business',
    language: input.language ?? 'English',
    tax_preference: input.taxPreference ?? 'taxable',
  };
}

/**
 * A registered party must carry a GSTIN, and its first two digits are the state
 * code. Letting those disagree produces invoices with the wrong place of supply
 * — which is the difference between charging IGST and charging CGST+SGST.
 */
export function checkGstin(input: Partial<z.infer<typeof ContactInput>>) {
  // The rules live in lib/validation/masters.ts, shared with the bulk import,
  // so an import accepts exactly what this form accepts (status review 7).
  // A registered party carries a GSTIN whose first two digits are its state;
  // its fifteenth character is a check digit (one character mistyped fails
  // it, and the IRP refuses an invoice carrying it); characters 3 to 12 are
  // the PAN; an email, phone and Indian PIN code must be real ones.
  const problems = contactProblems({
    gstin: input.gstin, pan: input.pan, gstTreatment: input.gstTreatment, stateCode: input.stateCode, country: input.country,
    email: input.email, phone: input.phone, mobile: input.mobile, pincode: input.billingPincode, shippingPincode: input.shippingPincode,
  });
  if (problems.length) {
    throw new ApiError(400, `${problems[0].field}: ${problems[0].message}`, 'bad_request',
      Object.fromEntries(problems.map((p) => [p.field, p.message])));
  }
}

/**
 * The same party entered twice is how one bill gets paid twice and how a
 * customer's dues end up split where no credit limit sees them. The same GSTIN
 * is refused outright; the same PAN (another state's registration, which is
 * proper) or the same name is let through with a warning to look first.
 */
export async function duplicates(orgId: number, input: { displayName?: string; gstin?: string | null; pan?: string | null }, exceptId?: number) {
  const warnings: string[] = [];
  const others = (q: ReturnType<typeof contactsOf>) => (exceptId ? q.where('id', '<>', exceptId) : q);
  function contactsOf() {
    return db.selectFrom('contacts').select(['id', 'display_name', 'kind']).where('org_id', '=', orgId).where('is_archived', '=', 0);
  }
  if (input.gstin) {
    const same = await others(contactsOf().where('gstin', '=', input.gstin)).executeTakeFirst();
    if (same) {
      throw conflict(`${same.display_name} already has GSTIN ${input.gstin}. Open that ${same.kind} instead — if they are both a customer and a vendor, make them "both".`);
    }
  }
  if (input.pan) {
    const same = await others(contactsOf().where('pan', '=', input.pan)).execute();
    if (same.length) warnings.push(`Same PAN as ${same.map((c) => c.display_name).join(', ')}. Right for another state's registration; otherwise this may be a duplicate.`);
  }
  if (input.displayName) {
    // Compared as letters and digits only, so "Sharma Traders Pvt. Ltd." meets "SHARMA TRADERS PVT LTD".
    const key = input.displayName.toLowerCase().replace(/[^a-z0-9]/g, '');
    const same = (await others(contactsOf()).execute()).filter((c) => c.display_name.toLowerCase().replace(/[^a-z0-9]/g, '') === key);
    if (same.length) warnings.push(`There is already a ${same[0].kind} called ${same[0].display_name}. Check this is not the same party entered twice.`);
  }
  return warnings;
}
