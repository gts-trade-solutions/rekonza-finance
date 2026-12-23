import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The proforma assistant on a company's own books.
//
// Everything it saves goes through the same code as the screens: a new
// customer through the contact form's checks and row (lib/server/contact-input.ts),
// a new product through the item form's (services/item-checks.ts), the order
// through createSalesOrder, the proforma through raiseProforma, the email
// through emailDocument and the WhatsApp link through createDocumentLink. So a
// proforma the assistant makes is the one the forms would have made, with the
// same audit trail, and every rule the forms keep is kept.
//
// The preview is that same save, made inside a transaction and rolled back, so
// the totals shown before "Create" are the totals the saved proforma carries
// to the paisa — HSN-dated rates, the business's registration on the day,
// reverse charge and all.
//
// A proforma turned into the tax invoice goes through setOrderStage('ready'),
// what the sales order's Ready for delivery button does: the invoice of what
// is left on the order, at its prices and discounts, and the delivery challan
// for its goods. Its preview is that, made and rolled back, the same way. It
// takes the right to edit sales, as that button does, and someone who sees
// only their own records sees and invoices only their own proformas — and
// only those of the branches they may act in, as every screen keeps them.
//
// A proforma changed is saved through updateSalesDocument, as the sales
// order's Edit saves it: the same row, number, date and PI number, every
// field the assistant does not ask about kept as it was, refused once
// anything on it is invoiced or delivered, and logged old → new with the
// reason for it when the company asks one. Its preview is that edit, made
// and rolled back.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import { db, transaction, type Executor, type Trx } from '../db';
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { badRequest, conflict, forbidden, notFound } from '../http';
import { hasPermission } from '../../rbac';
import type { RoleName } from '../../types';
import { toPaiseFromSql } from '../money-sql';
import { logAudit } from '../audit';
import { formatINR } from '../../money';
import { GST_STATES, exportPaysIgstByDefault, lutGap, stateName } from '../../tax/gst';
import { countryName } from '../../countries';
import { isHsnDigits } from '../../tax/hsn';
import { CreateInput as ContactCreateInput, checkGstin, duplicates, toRow } from '../contact-input';
import { ItemInput } from '../services/item-input';
import { checkNewItem, insertItem } from '../services/item-checks';
import { createSalesOrder, updateSalesDocument, type CreateSalesOrderInput } from '../services/sales-documents';
import { tradeProfile } from '../services/trade-profile';
import { markInvoiceSent } from '../services/sales';
import { raiseProforma, setOrderStage } from '../services/order-stages';
import { getPolicies } from '../services/org-settings';
import { editAfterSendingAllowed } from '../services/doc-preferences';
import { allowedBranchIds } from '../auth/branches';
import { indiaToday } from '../services/held-journals';
import { searchHsnCodes } from '../services/hsn-search';
import { stockPosition } from '../reports/stock';
import { createDocumentLink, createShareLink } from '../services/sharing';
import { discountsFor, pricesFor } from '../services/price-lists';
import { emailDocument, emailInvoice } from '../mail/documents';
import { mailReady, siteUrl } from '../mail/mailer';
import { ownedBy } from '../own-records';
import { lookupGstin } from '../integrations/gst/returns-service';
import { companyLookups } from '../integrations/lookup-allowance';
import { findEmail, whatsappDigits } from '../../ai/proforma-parse';
import { splitLineText } from '../../print-doc';
import { termsText } from '../../options';
import { BotLineSchema, invoiceTypeLabel, typeOfTreatment, type BotCustomer, type BotLine, type BotPreview, type BotProforma, type BotState, type TaxPref } from '../../ai/proforma-bot';
import { taxLabelOf, type CustomerPrices, type PortCreated, type PortCustomer, type PortInvoiced, type PortItem, type PortLookup, type PortSent, type ProformaPort } from './proforma-turn';

export interface LiveContext {
  orgId: number;
  userId: number;
  userName: string;
  role: RoleName;
  branchId: number;
  /** Their home branch, for the branches they may act in; read from their user when left out. */
  homeBranchId?: number | null;
  /** For the IP in the audit trail, and the site's address in links. */
  req?: Request;
  ip?: string | null;
  userAgent?: string | null;
}

export interface LiveOptions {
  /** Reads. A test passes its own transaction. */
  ex?: Executor;
  /** Runs a save that is kept. */
  run?: <T>(fn: (trx: Trx) => Promise<T>) => Promise<T>;
  /** Runs a save that is undone: the preview. */
  runDry?: <T>(fn: (trx: Trx) => Promise<T>) => Promise<T>;
  lookup?: (gstin: string) => Promise<PortLookup>;
  mail?: { ready: boolean; send: typeof emailDocument; sendInvoice?: typeof emailInvoice };
}

const UNDO = Symbol('proforma preview');

/** A save made and rolled back: what it would have been, without keeping it. */
async function dryRun<T>(fn: (trx: Trx) => Promise<T>): Promise<T> {
  let out: T | undefined;
  try {
    await db.transaction().execute(async (trx) => {
      out = await fn(trx);
      throw UNDO;
    });
  } catch (err) {
    if (err !== UNDO) throw err;
  }
  return out as T;
}

/**
 * The same proforma is never made twice for one conversation (a double tap, a
 * retried request): kept per company, person and conversation, with what was
 * in it, and held from the moment the save starts so two requests at once
 * share it. The same conversation changed after its proforma was made (its
 * reply lost, then Back) is refused rather than handed the old proforma.
 */
type Made = { at: number; fp: string; created: Promise<PortCreated> };
const made = (globalThis as { __rekonzaProformaMade2?: Map<string, Made> }).__rekonzaProformaMade2 ??= new Map();
const KEEP_MS = 30 * 60_000;
/** The same for a change saved: one per conversation, proforma and save, with what was in it. */
const edited = (globalThis as { __rekonzaProformaEdited?: Map<string, Made> }).__rekonzaProformaEdited ??= new Map();
/** The same for the tax invoice made from a proforma: one per conversation and proforma. */
const invoiced = (globalThis as { __rekonzaProformaInvoiced?: Map<string, { at: number; made: Promise<PortInvoiced> }> }).__rekonzaProformaInvoiced ??= new Map();
/**
 * What was sent, by conversation, document and way of sending: the same request
 * again (an answer lost on the way back, a tap twice) shows what was sent and
 * sends nothing more — no second email, share link or audit row.
 */
const sentOnce = (globalThis as { __rekonzaProformaSent?: Map<string, { at: number; sent: Promise<PortSent> }> }).__rekonzaProformaSent ??= new Map();
function sendOnce(key: string, send: () => Promise<PortSent>): Promise<PortSent> {
  const seen = sentOnce.get(key);
  if (seen && Date.now() - seen.at < KEEP_MS) return seen.sent;
  for (const [k, v] of sentOnce) if (Date.now() - v.at > KEEP_MS) sentOnce.delete(k);
  const sending = send();
  sentOnce.set(key, { at: Date.now(), sent: sending });
  // A send that throws is not kept: asked again, it is tried again.
  sending.catch(() => sentOnce.delete(key));
  return sending;
}

/** The order's header row as it stands, for the edit log's old → new, as the screen's stage change logs it. */
async function orderRow(ex: Executor, orgId: number, id: number) {
  const r = await ex.selectFrom('sales_orders').selectAll().where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  return r ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])) : null;
}

/** What a proforma holds: its customer and lines, as a short hash. */
function fingerprint(st: BotState) {
  const c = st.customer;
  const lines = st.lines.map((l) => [l.itemId, l.itemId ? null : l.name, l.qty, l.ratePaise, l.discountPct, l.gstRatePct, l.hsnSac, l.uqc, l.taxPref ?? null, l.free ?? false, l.details ?? null]);
  return createHash('sha256').update(JSON.stringify([
    c?.id ?? null, c?.id ? null : [c?.name, c?.gstin, c?.stateCode, c?.address, c?.country ?? null], lines, st.invoiceType, st.exportWithTax, st.paymentTerms,
  ])).digest('base64url');
}

/** A form's own input schema, its first refusal said as the form would say it. */
function parseAs<S extends z.ZodTypeAny>(schema: S, data: unknown, what: string): z.output<S> {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  const i = r.error.issues[0];
  throw badRequest(`The ${what} can't be saved: ${i.path.length ? `${i.path.join(' ')} — ` : ''}${i.message}`);
}

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

export async function livePort(ctx: LiveContext, opts: LiveOptions = {}): Promise<ProformaPort> {
  const ex = opts.ex ?? db;
  const run = opts.run ?? (<T,>(fn: (trx: Trx) => Promise<T>) => transaction(fn));
  const runDry = opts.runDry ?? dryRun;
  const { orgId } = ctx;
  const today = indiaToday();

  const home = ctx.homeBranchId !== undefined ? ctx.homeBranchId
    : (await ex.selectFrom('users').select('home_branch_id').where('id', '=', ctx.userId).where('org_id', '=', orgId).executeTakeFirst())?.home_branch_id ?? null;
  const [org, chosen, policies, trade, branchIds, ordersEditable] = await Promise.all([
    ex.selectFrom('organizations').select('name').where('id', '=', orgId).executeTakeFirst(),
    ex.selectFrom('branches').select(['id', 'state_code']).where('id', '=', ctx.branchId).where('org_id', '=', orgId).executeTakeFirst(),
    getPolicies(ex, orgId),
    tradeProfile(ex, orgId),
    // The branches this person may act in (auth/branches.ts): a proforma of another is not theirs to change or invoice.
    allowedBranchIds({ userId: ctx.userId, orgId, role: ctx.role, homeBranchId: home }, ex),
    editAfterSendingAllowed(ex, orgId, 'sales_order'),
  ]);
  const mine = [...branchIds];
  // Someone with no branch of their own (home branch Primary, kept as none) works in the primary one.
  const branch = chosen ?? await ex.selectFrom('branches').select(['id', 'state_code']).where('org_id', '=', orgId).where('is_primary', '=', 1).executeTakeFirst();
  if (!branch) throw notFound('Your branch could not be found. Pick one from the branch menu.');

  const audit = (a: Omit<Parameters<typeof logAudit>[0], 'orgId' | 'actorUserId' | 'actorName'>) =>
    logAudit({ orgId, actorUserId: ctx.userId, actorName: ctx.userName, ip: ctx.ip ?? null, userAgent: ctx.userAgent ?? null, ...a });

  let customerCache: PortCustomer[] | null = null;
  const itemCache = new Map<string, PortItem[]>();
  let stockCache: Map<string, number> | null = null;

  const toItem = (r: { id: number; kind: string; name: string; sku: string | null; hsn_sac: string | null; uqc: string; sale_price: unknown; gst_rate_pct: unknown; tax_pref: string | null; description: string | null }): PortItem => ({
    id: String(r.id), kind: r.kind === 'service' ? 'service' : 'goods', name: r.name, sku: r.sku, hsnSac: r.hsn_sac,
    uqc: r.uqc, ratePaise: toPaiseFromSql(r.sale_price as string), gstRatePct: Number(r.gst_rate_pct),
    taxPref: (r.tax_pref ?? 'taxable') as TaxPref, description: r.description,
  });
  const itemCols = ['id', 'kind', 'name', 'sku', 'hsn_sac', 'uqc', 'sale_price', 'gst_rate_pct', 'tax_pref', 'description'] as const;
  const sellable = () => ex.selectFrom('items').select(itemCols).where('org_id', '=', orgId).where('is_archived', '=', 0)
    .where('item_type', 'in', ['sales', 'sales_and_purchases']);

  const toPortCustomer = (r: { id: number; display_name: string; legal_name: string | null; business_trade_name?: string | null; gstin: string | null; billing_city: string | null; state_code: string | null; gst_treatment: string }): PortCustomer => ({
    id: String(r.id), name: r.display_name, legalName: r.legal_name, tradeName: r.business_trade_name ?? null,
    gstin: r.gstin, city: r.billing_city, stateCode: r.state_code, treatment: r.gst_treatment as BotCustomer['treatment'],
  });
  const customerCols = ['id', 'display_name', 'legal_name', 'business_trade_name', 'gstin', 'billing_city', 'state_code', 'gst_treatment'] as const;
  const customersQ = () => ex.selectFrom('contacts').select(customerCols).where('org_id', '=', orgId).where('is_archived', '=', 0)
    .where('kind', 'in', ['customer', 'both']);

  const items = async (kind: 'goods' | 'service') => {
    const hit = itemCache.get(kind);
    if (hit) return hit;
    const list = (await sellable().where('kind', '=', kind).orderBy('name').limit(5000).execute()).map(toItem);
    itemCache.set(kind, list);
    return list;
  };

  // ── The save, shared by the preview and the real thing ──
  async function build(trx: Trx, st: BotState, keep: boolean) {
    const c = st.customer;
    if (!c) throw badRequest('Say which company the proforma is for first.');
    if (!st.lines.length) throw badRequest('The proforma needs at least one item.');

    let customerId: number;
    let addedCustomer = false;
    if (c.id) {
      const on = await trx.selectFrom('contacts').select(['id', 'email', 'phone', 'mobile']).where('id', '=', Number(c.id)).where('org_id', '=', orgId)
        .where('kind', 'in', ['customer', 'both']).executeTakeFirst();
      if (!on) throw notFound(`${c.name} is not one of your customers any more. Pick the customer again.`);
      customerId = on.id;
      // An email or number given for this proforma fills a blank on the customer,
      // for someone who may edit customers; one already on file is left as it is.
      if (keep && hasPermission(ctx.role, 'sales', 'edit')) {
        const set: Record<string, string> = {};
        const email = st.email ? findEmail(st.email) : null;
        if (email && email === st.email && !on.email && (st.sendBy === 'email' || st.sendBy === 'both')) set.email = email;
        if (st.phone && !on.phone && !on.mobile && (st.sendBy === 'whatsapp' || st.sendBy === 'both')) set.phone = st.phone;
        if (Object.keys(set).length) {
          await trx.updateTable('contacts').set(set).where('id', '=', on.id).execute();
          await audit({ trx, action: 'update', targetType: 'contact', targetId: on.id, targetLabel: c.name, detail: `${Object.keys(set).join(' and ')} added from the proforma assistant` });
        }
      }
    } else {
      // The contact form's own input, checks and row (lib/server/contact-input.ts).
      // A customer abroad has no GSTIN and no state: the place of supply is Foreign Country (96).
      const abroad = c.treatment === 'overseas';
      const input = parseAs(ContactCreateInput, {
        kind: 'customer',
        displayName: c.name,
        legalName: c.legalName,
        gstin: c.gstin,
        pan: c.gstin ? c.gstin.slice(2, 12) : null,
        gstTreatment: c.treatment,
        stateCode: abroad ? '96' : c.stateCode ?? branch!.state_code,
        country: abroad ? c.country ?? null : null,
        email: (st.sendBy === 'email' || st.sendBy === 'both' ? st.email : null) ?? c.email,
        phone: (st.sendBy === 'whatsapp' || st.sendBy === 'both' ? st.phone : null) ?? c.phone,
        billingAddress: c.address,
        billingCity: c.city,
        billingPincode: c.pincode,
        billingState: !abroad && c.stateCode ? GST_STATES[c.stateCode] ?? null : null,
        billingCountry: abroad ? (c.country ? countryName(c.country) : null) : 'India',
        constitution: c.constitution,
        gstStatus: c.gstStatus,
        gstRegisteredOn: c.registeredOn,
        businessLegalName: c.legalName,
        businessTradeName: c.tradeName,
        supplies: st.lines.every((l) => l.kind === 'goods') ? 'goods' : st.lines.every((l) => l.kind === 'service') ? 'service' : 'both',
      }, `customer ${c.name}`);
      checkGstin(input);
      // A GSTIN already on another party is refused here, as the form refuses it.
      await duplicates(orgId, input);
      const same = input.gstin ? await trx.selectFrom('contacts').select('display_name').where('org_id', '=', orgId).where('gstin', '=', input.gstin).where('is_archived', '=', 0).executeTakeFirst() : null;
      if (same) throw badRequest(`${same.display_name} already has GSTIN ${input.gstin}. Pick them as the customer instead.`);
      const ins = await trx.insertInto('contacts').values({ org_id: orgId, ...toRow(input) }).executeTakeFirstOrThrow();
      customerId = Number(ins.insertId);
      addedCustomer = true;
      if (keep) await audit({ trx, action: 'create', targetType: 'contact', targetId: customerId, targetLabel: c.name, detail: `Added customer ${c.name} (proforma assistant)` });
    }

    // New products, through the item form's checks and row (services/item-checks.ts).
    const addedItems: string[] = [];
    const lineItemIds: (number | null)[] = [];
    const madeNow = new Map<string, number>();
    for (const l of st.lines) {
      if (l.itemId) {
        lineItemIds.push(Number(l.itemId));
        continue;
      }
      // A line typed on the order with no item stays one: its text, not a new product.
      if (l.free) {
        lineItemIds.push(null);
        continue;
      }
      const key = `${l.kind}:${l.name.toLowerCase()}`;
      const already = madeNow.get(key) ?? (await trx.selectFrom('items').select('id').where('org_id', '=', orgId).where('is_archived', '=', 0)
        .where('kind', '=', l.kind).where('name', '=', l.name).executeTakeFirst())?.id;
      if (already) {
        lineItemIds.push(Number(already));
        madeNow.set(key, Number(already));
        continue;
      }
      const input = parseAs(ItemInput, {
        kind: l.kind, name: l.name, hsnSac: l.hsnSac, uqc: l.uqc, salePricePaise: l.ratePaise, gstRatePct: l.gstRatePct,
        // The description asked for it, kept in Items for the next time.
        ...(l.details ? { description: l.details } : {}),
        // Exempt, nil-rated or non-GST, as said for a bill of supply.
        ...(l.taxPref ? { taxPref: l.taxPref } : {}),
        itemType: 'sales_and_purchases',
      }, `new product ${l.name}`);
      await checkNewItem(orgId, input);
      const id = await insertItem(trx, orgId, input);
      madeNow.set(key, id);
      lineItemIds.push(id);
      addedItems.push(l.name);
      if (keep) await audit({ trx, action: 'create', targetType: 'item', targetId: id, targetLabel: l.name, detail: `Added ${l.kind} "${l.name}" (proforma assistant)` });
    }

    // The type asked first: an export's IGST as chosen (true paid, false under the LUT), a bill of supply's no tax.
    const taxed = {
      ...(c.treatment === 'overseas' && st.exportWithTax !== null ? { exportFromSource: st.exportWithTax } : {}),
      billOfSupply: st.invoiceType === 'bos',
    };
    // The payment terms asked (question 10); '' for none. A proforma changed and not asked keeps its own.
    const paymentTerms = st.paymentTerms === null ? undefined : st.paymentTerms.trim() || null;
    const lines = st.lines.map((l, i) => ({
      itemId: lineItemIds[i], hsnSac: l.hsnSac, qty: l.qty, uqc: l.uqc,
      ratePaise: l.ratePaise, discountPct: l.discountPct, gstRatePct: l.gstRatePct,
      // The line's text: its name, and under it the description asked (lib/print-doc.ts splits
      // the two again). A proforma changed keeps each line's own wording; a new one with no
      // description takes the item's name.
      ...(l.details ? { description: `${l.name}\n${l.details}` } : st.editOf || l.free ? { description: l.name } : {}),
    }));
    if (st.editOf) {
      const so = await saveOver(trx, st, customerId, { ...taxed, lines, ...(paymentTerms !== undefined ? { paymentTerms } : {}) });
      return { customerId, addedCustomer, addedItems, so };
    }
    const so = await createSalesOrder(trx, orgId, ctx.userId, {
      branchId: branch!.id,
      customerId,
      date: today,
      placeOfSupply: c.stateCode ?? undefined,
      status: 'open',
      paymentTerms: paymentTerms ?? null,
      ...taxed,
      lines,
    });
    return { customerId, addedCustomer, addedItems, so };
  }

  /**
   * A proforma changed: the order rewritten in place by the sales order's own
   * Edit (updateSalesDocument), which refuses it once anything on it is
   * invoiced or delivered, or when Sales Order Preferences keep confirmed
   * orders as they are. Only what the assistant asks about changes: its date,
   * branch, notes, terms, reference, salesperson, shipping and the rest are
   * carried over as they are, and so is its place of supply for the same
   * customer. Its PI number, date and stage are not the edit's to touch.
   */
  async function saveOver(trx: Trx, st: BotState, customerId: number, part: Pick<CreateSalesOrderInput, 'lines' | 'billOfSupply' | 'exportFromSource' | 'paymentTerms'>) {
    const e = st.editOf!;
    if (!canEdit) throw forbidden(NO_EDIT);
    const id = Number(e.salesOrderId);
    // Still an open proforma of this company's, and this person's to change (own records).
    const open = Number.isInteger(id) && id > 0 ? await proformasQ(trx).where('s.id', '=', id).executeTakeFirst() : null;
    if (!open) throw conflict(`${e.proformaNumber} can't be changed any more: it may be invoiced, ready for delivery or cancelled already.`);
    const problem = await editProblem(trx, id, open.proforma_number ?? open.number, open.number);
    if (problem) throw conflict(problem);
    const so = await trx.selectFrom('sales_orders')
      .select(['total', 'branch_id', 'customer_id', 'order_date', 'expected_ship_date', 'place_of_supply', 'notes', 'reference_number', 'terms', 'shipping_charge', 'adjustment', 'adjustment_label', 'reverse_charge', 'salesperson_id', 'payment_terms', 'delivery_method'])
      .where('id', '=', id).where('org_id', '=', orgId).executeTakeFirstOrThrow();
    const same = so.customer_id === customerId;
    const saved = await updateSalesDocument(trx, orgId, ctx.userId, id, {
      kind: 'sales-order',
      input: {
        branchId: so.branch_id,
        customerId,
        date: String(so.order_date).slice(0, 10),
        expectedShipDate: so.expected_ship_date ? String(so.expected_ship_date).slice(0, 10) : null,
        // Set on the order for this customer (shipped to another state, say): kept while they stay the customer.
        placeOfSupply: same ? so.place_of_supply : st.customer!.stateCode ?? undefined,
        notes: so.notes,
        referenceNumber: so.reference_number,
        terms: so.terms,
        shippingChargePaise: toPaiseFromSql(so.shipping_charge as string),
        adjustmentPaise: toPaiseFromSql(so.adjustment as string),
        adjustmentLabel: so.adjustment_label,
        // Reverse charge is the buyer's: kept for the same customer, and never on a bill of supply.
        reverseCharge: same && !part.billOfSupply && Number(so.reverse_charge) === 1,
        salespersonId: so.salesperson_id,
        paymentTerms: so.payment_terms,
        deliveryMethod: so.delivery_method,
        ...part,
      },
    });
    return { ...saved, wasTotalPaise: toPaiseFromSql(so.total as string) };
  }

  /**
   * What the sales order's Edit would undo on a proforma's order without
   * refusing it: quantities cancelled on it (Cancel Items), which rewriting its
   * lines would bring back. Said, and changed on the order itself.
   */
  async function editProblem(q: Executor, id: number, pi: string, so: string): Promise<string | null> {
    const cancelled = await q.selectFrom('sales_order_lines').select('id').where('sales_order_id', '=', id).where('qty_cancelled', '>', '0').executeTakeFirst();
    return cancelled ? `Part of ${pi} was cancelled on its sales order, and changing it here would bring that back. Change it on sales order ${so} instead.` : null;
  }

  async function readPreview(trx: Trx, st: BotState, b: Awaited<ReturnType<typeof build>>): Promise<BotPreview> {
    const head = await trx.selectFrom('sales_orders')
      .select(['subtotal', 'cgst', 'sgst', 'igst', 'cess', 'total', 'place_of_supply', 'supply_type', 'shipping_charge', 'adjustment', 'adjustment_label', 'bill_of_supply', 'order_date', 'proforma_date', 'payment_terms'])
      .where('id', '=', b.so.id).executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('sales_order_lines')
      .select(['description', 'hsn_sac', 'qty', 'uqc', 'rate', 'discount_pct', 'gst_rate_pct', 'taxable', 'cgst', 'sgst', 'igst', 'cess', 'line_total', 'item_id'])
      .where('sales_order_id', '=', b.so.id).orderBy('line_no').execute();
    const p = (v: unknown) => toPaiseFromSql(v as string);
    const taxes = p(head.cgst) + p(head.sgst) + p(head.igst) + p(head.cess);
    const c = st.customer!;
    const supply = head.supply_type;
    return {
      customerName: c.legalName || c.name,
      gstin: c.gstin,
      address: [c.address, [c.city, c.pincode].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null,
      placeOfSupply: `${head.place_of_supply} - ${stateName(head.place_of_supply)}`,
      taxLabel: taxLabelOf(supply, head.place_of_supply, Number(head.bill_of_supply) === 1),
      typeLabel: invoiceTypeLabel(Number(head.bill_of_supply) === 1 ? 'bos' : st.invoiceType ?? typeOfTreatment(c.treatment), supply),
      paymentTerms: head.payment_terms?.trim() ? termsText(head.payment_terms.trim()) : null,
      lines: lines.map((l, i) => {
        const gross = Math.round(p(l.rate) * Number(l.qty));
        // "Name\nDescription" as saved: the two again, as the proforma prints them.
        const text = l.description ? splitLineText(l.description, st.lines[i]?.name) : null;
        return {
          name: text?.name || st.lines[i]?.name || '',
          details: text?.details ?? null,
          hsnSac: l.hsn_sac, qty: Number(l.qty), uqc: l.uqc ?? st.lines[i]?.uqc ?? '', ratePaise: p(l.rate),
          discountPct: Number(l.discount_pct), discountPaise: gross - p(l.taxable), taxablePaise: p(l.taxable),
          gstRatePct: Number(l.gst_rate_pct), taxPaise: p(l.cgst) + p(l.sgst) + p(l.igst) + p(l.cess), totalPaise: p(l.line_total),
          isNew: !st.lines[i]?.itemId && !st.lines[i]?.free,
        };
      }),
      subtotalPaise: p(head.subtotal), cgstPaise: p(head.cgst), sgstPaise: p(head.sgst), igstPaise: p(head.igst), cessPaise: p(head.cess),
      // Shipping and an adjustment set on the order's form: a proforma changed here keeps them, and its total counts them.
      extras: [
        { label: 'Shipping', paise: p(head.shipping_charge) },
        { label: head.adjustment_label || 'Adjustment', paise: p(head.adjustment) },
      ].filter((x) => x.paise !== 0),
      roundOffPaise: p(head.total) - (p(head.subtotal) + taxes + p(head.shipping_charge) + p(head.adjustment)),
      totalPaise: p(head.total),
      // The proforma's own date once it has one (a proforma changed keeps it).
      date: String(head.proforma_date ?? head.order_date ?? today).slice(0, 10),
      adds: [
        ...(b.addedCustomer ? [`${c.name} as a new customer`] : []),
        ...b.addedItems.map((n) => `${n} as a new product`),
      ],
    };
  }

  const canShare = hasPermission(ctx.role, 'sales', 'export');
  const canInvoice = hasPermission(ctx.role, 'sales', 'edit');
  // Changing a proforma is the sales order's Edit, which takes the same right.
  const canEdit = canInvoice;
  const NO_EDIT = "Changing a proforma needs the right to edit sales, as the sales order's Edit does.";
  const mail = opts.mail ?? { ready: mailReady(), send: emailDocument, sendInvoice: emailInvoice };
  const sendInvoiceMail = mail.sendInvoice ?? emailInvoice;
  const base = siteUrl(ctx.req);

  // ── Proformas still to invoice ──
  // An admin acts in every branch; anyone else in their own, and always in the one the
  // assistant makes their proformas in (their branch now, or the primary one), so one just made is found.
  const reach = ctx.role === 'admin' ? null : [...new Set([...mine, branch.id])];
  const proformasQ = (q: Executor = ex) => ownedBy(
    q.selectFrom('sales_orders as s').innerJoin('contacts as c', 'c.id', 's.customer_id')
      .select(['s.id', 's.number', 's.proforma_number', 's.proforma_date', 's.customer_id', 'c.display_name', 's.total', 's.invoiced_amount', 's.status'])
      .where('s.org_id', '=', orgId).where('s.proforma_number', 'is not', null)
      .where('s.status', 'in', ['open', 'partially_invoiced']).where('s.stage', '<>', 'ready')
      .$if(reach !== null, (w) => w.where('s.branch_id', 'in', reach!)),
    // Someone who sees only their own records sees only the proformas they made (own-records.ts).
    's.created_by_user_id',
  );
  const toProforma = (r: { id: number; number: string; proforma_number: string | null; proforma_date: unknown; customer_id: number; display_name: string; total: unknown; invoiced_amount: unknown; status: string }): BotProforma => ({
    salesOrderId: String(r.id), salesOrderNumber: r.number, proformaNumber: r.proforma_number ?? r.number,
    proformaDate: String(r.proforma_date ?? today).slice(0, 10), customerId: String(r.customer_id), customerName: r.display_name,
    totalPaise: toPaiseFromSql(r.total as string), partlyInvoiced: r.status === 'partially_invoiced' || toPaiseFromSql(r.invoiced_amount as string) > 0,
  });
  /** The proforma a conversation names, if it is still open and this person's to invoice. */
  async function openProforma(q: Executor, st: BotState) {
    if (!canInvoice) throw forbidden("Turning a proforma into the tax invoice needs the right to edit sales, as the sales order's Ready for delivery button does.");
    const id = Number(st.source?.salesOrderId);
    if (!Number.isInteger(id) || id <= 0) throw badRequest('Pick the proforma to invoice first.');
    const r = await proformasQ(q).where('s.id', '=', id).executeTakeFirst();
    if (!r) throw conflict(`${st.source?.proformaNumber ?? 'That proforma'} is not open any more: it may be invoiced or cancelled already. Pick another.`);
    return r;
  }

  /** The invoice the order's Ready for delivery raises, read back: the same card as the proforma's. */
  async function readInvoice(trx: Trx, invoiceId: number, st: BotState, ready: { challan: { number: string } | null; closedChallans: { number: string }[]; openChallans: number }, partly: boolean): Promise<BotPreview> {
    const head = await trx.selectFrom('invoices')
      .select(['branch_id', 'subtotal', 'cgst', 'sgst', 'igst', 'cess', 'tcs', 'total', 'round_off', 'shipping_charge', 'adjustment', 'adjustment_label', 'place_of_supply', 'supply_type', 'invoice_date', 'due_date', 'status', 'bill_of_supply'])
      .where('id', '=', invoiceId).executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('invoice_lines')
      .select(['description', 'hsn_sac', 'qty', 'uqc', 'rate', 'discount_pct', 'gst_rate_pct', 'taxable', 'cgst', 'sgst', 'igst', 'cess', 'line_total', 'item_id'])
      .where('invoice_id', '=', invoiceId).orderBy('line_no').execute();
    // Stock at the invoice's branch after it (it is in this transaction), as the books' own check reads it:
    // goods it takes below zero are said, once an item, as the books allow it with a warning.
    const short: string[] = [];
    if (lines.some((l) => l.item_id)) {
      const after = new Map((await stockPosition(trx, orgId, today, { branchId: Number(head.branch_id), includeArchived: true })).lines.map((l) => [String(l.itemId), l.qty]));
      const told = new Set<string>();
      for (const l of lines) {
        const id = l.item_id ? String(l.item_id) : null;
        const left = id ? after.get(id) : undefined;
        if (!id || told.has(id) || left === undefined || left >= 0) continue;
        told.add(id);
        short.push(`${l.description ?? 'An item'} goes below zero in stock with this invoice (${left.toLocaleString('en-IN')} ${l.uqc ?? ''} after it).`.replace(' )', ')'));
      }
    }
    const p = (v: unknown) => toPaiseFromSql(v as string);
    const c = st.customer;
    const supply = head.supply_type;
    const extras = [
      { label: 'Shipping', paise: p(head.shipping_charge) },
      { label: head.adjustment_label || 'Adjustment', paise: p(head.adjustment) },
      { label: 'TCS', paise: p(head.tcs) },
    ].filter((e) => e.paise !== 0);
    const bos = Number(head.bill_of_supply) === 1;
    return {
      title: bos ? 'Bill of supply' : 'Tax invoice',
      customerName: c?.legalName || c?.name || st.source?.customerName || '',
      gstin: c?.gstin ?? null,
      address: c ? [c.address, [c.city, c.pincode].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null : null,
      placeOfSupply: `${head.place_of_supply} - ${stateName(head.place_of_supply)}`,
      taxLabel: taxLabelOf(supply, head.place_of_supply, bos),
      typeLabel: invoiceTypeLabel(bos ? 'bos' : c ? typeOfTreatment(c.treatment) : null, supply),
      lines: lines.map((l) => {
        const gross = Math.round(p(l.rate) * Number(l.qty));
        return {
          name: l.description ?? '', hsnSac: l.hsn_sac, qty: Number(l.qty), uqc: l.uqc ?? '', ratePaise: p(l.rate),
          discountPct: Number(l.discount_pct), discountPaise: gross - p(l.taxable), taxablePaise: p(l.taxable),
          gstRatePct: Number(l.gst_rate_pct), taxPaise: p(l.cgst) + p(l.sgst) + p(l.igst) + p(l.cess), totalPaise: p(l.line_total), isNew: false,
        };
      }),
      subtotalPaise: p(head.subtotal), cgstPaise: p(head.cgst), sgstPaise: p(head.sgst), igstPaise: p(head.igst), cessPaise: p(head.cess),
      extras, roundOffPaise: p(head.round_off), totalPaise: p(head.total),
      date: String(head.invoice_date).slice(0, 10), dueDate: String(head.due_date).slice(0, 10),
      adds: [],
      notes: [
        ...(partly ? ['Part of this order was invoiced before: this invoice takes what is left.'] : []),
        ...(ready.challan ? [`The goods go on a new delivery challan (${ready.challan.number}), made with the invoice.`] : []),
        ...(ready.closedChallans.length ? [`Goods already sent on ${ready.closedChallans.map((x) => x.number).join(', ')} are on this invoice.`] : []),
        ...(ready.openChallans ? ['Goods out on approval stay to be invoiced from their own challan.'] : []),
        ...short,
        ...(head.status === 'draft' ? ["Your approval rules catch this invoice: it will wait for an admin's approval before it posts."] : []),
        'The sales order is marked Ready for delivery.',
      ],
    };
  }

  return {
    demo: false,
    // A new customer is filled in on the New Customer form, every detail of it, in a tab of its own.
    newCustomerForm: true,
    today,
    orgName: org?.name ?? 'Your company',
    branchStateCode: branch.state_code,
    hsnDigits: isHsnDigits(policies.hsn?.digits) ? policies.hsn.digits : 4,
    mailReady: mail.ready,
    exports: { lutArn: trade.lutArn, lutGap: lutGap(trade, today), defaultWithTax: exportPaysIgstByDefault(trade, today) },

    async customers() {
      return (customerCache ??= (await customersQ().orderBy('display_name').limit(5000).execute()).map(toPortCustomer));
    },

    async recentCustomers() {
      // Whoever was billed or quoted most recently: the likeliest next proforma.
      const { rows } = await sql<{ id: number }>`
        SELECT customer_id AS id, MAX(at) AS at FROM (
          SELECT customer_id, created_at AS at FROM invoices WHERE org_id = ${orgId} AND status <> 'void'
          UNION ALL SELECT customer_id, created_at FROM sales_orders WHERE org_id = ${orgId}
          UNION ALL SELECT customer_id, created_at FROM estimates WHERE org_id = ${orgId}
        ) d GROUP BY customer_id ORDER BY at DESC LIMIT 12`.execute(ex);
      const ids = rows.map((r) => Number(r.id));
      if (!ids.length) return (await customersQ().orderBy('display_name').limit(5).execute()).map(toPortCustomer);
      const found = await customersQ().where('id', 'in', ids).execute();
      const by = new Map(found.map((r) => [r.id, toPortCustomer(r)]));
      return ids.map((id) => by.get(id)).filter((c): c is PortCustomer => !!c);
    },

    async customer(id) {
      const r = await ex.selectFrom('contacts')
        .select(['id', 'display_name', 'legal_name', 'business_trade_name', 'gstin', 'gst_treatment', 'state_code', 'country', 'billing_address', 'billing_street2', 'billing_city', 'billing_pincode', 'email', 'phone', 'mobile', 'gst_status', 'constitution', 'gst_registered_on', 'payment_terms'])
        .where('id', '=', Number(id)).where('org_id', '=', orgId).where('kind', 'in', ['customer', 'both']).where('is_archived', '=', 0)
        .executeTakeFirst();
      if (!r) return null;
      return {
        id: String(r.id), name: r.display_name, gstin: r.gstin, legalName: r.legal_name, tradeName: r.business_trade_name,
        address: [r.billing_address, r.billing_street2].filter(Boolean).join(', ') || null, city: r.billing_city, pincode: r.billing_pincode,
        stateCode: r.state_code, treatment: r.gst_treatment as BotCustomer['treatment'], email: r.email, phone: r.mobile || r.phone,
        country: r.country && /^[A-Z]{2}$/.test(r.country) ? r.country : null,
        gstStatus: r.gst_status, constitution: r.constitution,
        registeredOn: r.gst_registered_on ? String(r.gst_registered_on).slice(0, 10) : null, source: 'book',
        ...(r.payment_terms ? { paymentTerms: r.payment_terms.slice(0, 300) } : {}),
      };
    },

    async customerByGstin(gstin) {
      const r = await customersQ().where('gstin', '=', gstin).executeTakeFirst();
      if (r) return toPortCustomer(r);
      // A vendor with that GSTIN is the same party: the form refuses a second contact for it.
      const v = await ex.selectFrom('contacts').select(['id', 'display_name']).where('org_id', '=', orgId).where('gstin', '=', gstin).where('is_archived', '=', 0).executeTakeFirst();
      if (v) throw badRequest(`${v.display_name} already has GSTIN ${gstin}, as a vendor. Make them "both" on their contact page to bill them.`);
      return null;
    },

    async lookupGstin(gstin) {
      if (opts.lookup) return opts.lookup(gstin);
      const d = await lookupGstin(gstin, ctx.ip ?? undefined, companyLookups(orgId));
      return { ...d, source: d.source };
    },

    items,

    async customerPrices(customerId): Promise<CustomerPrices | null> {
      const id = Number(customerId);
      const [prices, discounts] = await Promise.all([pricesFor(ex, orgId, id), discountsFor(ex, orgId, id)]);
      if (!prices && !discounts) return null;
      return {
        prices: prices ? Object.fromEntries([...prices].map(([k, v]) => [String(k), v])) : {},
        discounts: (discounts ?? []).map((d) => ({ itemId: d.itemId === null ? null : String(d.itemId), minQty: d.minQty, discountPct: d.discountPct })),
      };
    },

    async popularItems(kind) {
      // Sold most over the last year, then the rest by name.
      const { rows } = await sql<{ id: number; n: number }>`
        SELECT l.item_id AS id, COUNT(*) AS n FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
         WHERE i.org_id = ${orgId} AND i.status <> 'void' AND l.item_id IS NOT NULL AND i.invoice_date >= DATE_SUB(${today}, INTERVAL 365 DAY)
         GROUP BY l.item_id ORDER BY n DESC LIMIT 40`.execute(ex);
      const list = await items(kind);
      const rank = new Map(rows.map((r, i) => [String(r.id), i]));
      return [...list].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9) || a.name.localeCompare(b.name)).slice(0, 8);
    },

    async item(id) {
      const r = await sellable().where('id', '=', Number(id)).executeTakeFirst();
      return r ? toItem(r) : null;
    },

    async stock(itemId) {
      const it = await ex.selectFrom('items').select(['kind', 'track_inventory']).where('id', '=', Number(itemId)).where('org_id', '=', orgId).executeTakeFirst();
      if (!it || it.kind !== 'goods' || !it.track_inventory) return null;
      if (!stockCache) {
        const pos = await stockPosition(ex, orgId, today);
        stockCache = new Map(pos.lines.map((l) => [l.itemId, l.qty]));
      }
      const promised = await ex.selectFrom('sales_order_lines as l').innerJoin('sales_orders as s', 's.id', 'l.sales_order_id')
        .select(sql<string>`COALESCE(SUM(l.qty - l.qty_invoiced), 0)`.as('q'))
        .where('s.org_id', '=', orgId).where('s.status', 'in', ['open', 'partially_invoiced']).where('l.item_id', '=', Number(itemId))
        .executeTakeFirst();
      return { onHand: stockCache.get(String(itemId)) ?? 0, onOrders: Math.max(0, num(promised?.q)) };
    },

    async hsn(query, kind) {
      const { hits } = await searchHsnCodes(ex, orgId, query, { kind, limit: 8 });
      return hits.map((h) => ({ code: h.code, description: h.description, ratePct: h.ratePct, uqc: h.uqc }));
    },

    async preview(st) {
      return runDry(async (trx) => readPreview(trx, st, await build(trx, st, false)));
    },

    async create(st) {
      const key = `${orgId}:${ctx.userId}:${st.key}`;
      const fp = fingerprint(st);
      const seen = made.get(key);
      if (seen && Date.now() - seen.at < KEEP_MS) {
        const before = await seen.created;
        if (seen.fp === fp) return before;
        throw conflict(`${before.proformaNumber} was already made from this conversation, before it was changed. Open it from Sales Orders, or tap Start over to make another proforma.`);
      }
      for (const [k, v] of made) if (Date.now() - v.at > KEEP_MS) made.delete(k);
      const saving = run(async (trx) => {
        const b = await build(trx, st, true);
        const pi = await raiseProforma(trx, orgId, b.so.id, today);
        await audit({
          trx, action: 'create', targetType: 'sales-order', targetId: b.so.id, targetLabel: b.so.number,
          detail: `sales order ${b.so.number} for ${(b.so.totalPaise / 100).toFixed(2)} (proforma assistant)`,
        });
        await audit({
          trx, action: 'update', targetType: 'sales_order', targetId: b.so.id, targetLabel: pi.number,
          detail: `Proforma invoice ${pi.number} for sales order #${b.so.id} (proforma assistant)`,
        });
        return {
          salesOrderId: String(b.so.id), salesOrderNumber: b.so.number, proformaNumber: pi.number, totalPaise: b.so.totalPaise,
          addedCustomer: b.addedCustomer, addedItems: b.addedItems,
        } satisfies PortCreated;
      });
      made.set(key, { at: Date.now(), fp, created: saving });
      try {
        return await saving;
      } catch (err) {
        made.delete(key);
        throw err;
      }
    },

    async send(st, created) {
      // A send after a change saved is its own (st.revision), not the one before the change.
      // What it holds is in the key too: a change saved again after a lost reply is sent again, as it now is.
      return sendOnce(`${orgId}:${ctx.userId}:${st.key}:proforma:${created.salesOrderId}:${st.revision}:${fingerprint(st)}:${st.sendBy}:${st.email ?? ''}:${st.phone ?? ''}`, async () => {
        const out: PortSent = { done: [], problems: [], links: [] };
        const name = st.customer!.name;
        const soId = Number(created.salesOrderId);
        const wantEmail = st.sendBy === 'email' || st.sendBy === 'both';
        const wantWa = st.sendBy === 'whatsapp' || st.sendBy === 'both';

        // One link to the proforma, for WhatsApp and for the mail app.
        let url: string | null = null;
        const link = async () => {
          if (url || !canShare) return url;
          const l = await run(async (trx) => {
            const shared = await createDocumentLink(trx, orgId, ctx.userId, { kind: 'sales-order', id: soId, days: 30, proforma: true });
            await audit({ trx, action: 'export', targetType: 'sales-order', targetId: soId, targetLabel: created.proformaNumber, detail: `Share link to the proforma invoice made, open until ${shared.expiresAt.slice(0, 10)} (proforma assistant)` });
            return shared;
          });
          url = `${base}${l.path}`;
          return url;
        };
        const message = (u: string | null) =>
          `Dear ${name}, please find proforma invoice ${created.proformaNumber} for ${formatINR(created.totalPaise)}${u ? `: ${u}` : '.'}\n— ${org?.name ?? ''}`.trim();

        if (wantEmail && st.email) {
          if (mail.ready) {
            try {
              const r = await mail.send(orgId, ctx.userId, 'sales-order', soId, { to: [st.email], baseUrl: base, proforma: true });
              await run((trx) => audit({ trx, action: 'send', targetType: 'sales-order', targetId: soId, detail: `proforma invoice emailed to ${r.to.join(', ')} (proforma assistant)` }));
              out.done.push(`Emailed to ${r.to.join(', ')}`);
            } catch (err) {
              out.problems.push(`The email did not go: ${(err as Error).message}`);
            }
          }
          if (!out.done.some((d) => d.startsWith('Emailed'))) {
            const u = await link();
            const subject = `Proforma invoice ${created.proformaNumber} from ${org?.name ?? ''}`.trim();
            out.links.push({ label: 'Email it from my mail app', href: `mailto:${encodeURIComponent(st.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message(u))}`, external: true, primary: !wantWa });
            if (!mail.ready) out.problems.push('Email is not set up on this server yet, so it could not go from here. Tap "Email it from my mail app": the message and link are filled in.');
          }
        }
        if (wantWa && st.phone) {
          const u = await link();
          out.links.unshift({ label: 'Send on WhatsApp', href: `https://wa.me/${whatsappDigits(st.phone)}?text=${encodeURIComponent(message(u))}`, external: true, primary: true });
          out.done.push(`WhatsApp is ready for ${st.phone}: tap Send on WhatsApp, then Send in WhatsApp`);
          if (!canShare) out.problems.push('Your role cannot share links, so the WhatsApp message gives the amount but no link to the proforma. Ask an admin for export rights in Sales.');
        }
        return out;
      });
    },

    // ── A proforma turned into the tax invoice ──

    canInvoice,

    async openProformas() {
      if (!canInvoice) return [];
      // Every open one (a picker shows the latest; a typed number or name finds any of them).
      const rows = await proformasQ().orderBy('s.proforma_date', 'desc').orderBy('s.id', 'desc').limit(5000).execute();
      return rows.map(toProforma);
    },

    async proforma(salesOrderId) {
      const id = Number(salesOrderId);
      if (!canInvoice || !Number.isInteger(id) || id <= 0) return null;
      const r = await proformasQ().where('s.id', '=', id).executeTakeFirst();
      return r ? toProforma(r) : null;
    },

    async invoicePreview(st) {
      return runDry(async (trx) => {
        const so = await openProforma(trx, st);
        const done = await setOrderStage(trx, orgId, ctx.userId, so.id, 'ready', today);
        if (!done.ready?.invoice) throw conflict(`Nothing is left to invoice on ${so.proforma_number}: what is on it is invoiced or cancelled already, or out on approval to be invoiced from its challan.`);
        return readInvoice(trx, done.ready.invoice.id, st, done.ready, so.status === 'partially_invoiced' || toPaiseFromSql(so.invoiced_amount as string) > 0);
      });
    },

    async makeInvoice(st) {
      // A double tap, or the request sent again, makes one invoice.
      const key = `${orgId}:${ctx.userId}:${st.key}:${st.source?.salesOrderId}`;
      const seen = invoiced.get(key);
      if (seen && Date.now() - seen.at < KEEP_MS) return seen.made;
      for (const [k, v] of invoiced) if (Date.now() - v.at > KEEP_MS) invoiced.delete(k);
      const making = run(async (trx) => {
        const so = await openProforma(trx, st);
        const before = await orderRow(trx, orgId, so.id);
        const done = await setOrderStage(trx, orgId, ctx.userId, so.id, 'ready', today);
        const inv = done.ready?.invoice;
        if (!inv) throw conflict(`Nothing is left to invoice on ${so.proforma_number}: what is on it is invoiced or cancelled already, or out on approval to be invoiced from its challan.`);
        const challan = done.ready?.challan ?? null;
        // The trail the Ready for delivery button leaves, and the invoice's own.
        await audit({
          trx, action: 'update', targetType: 'sales_order', targetId: so.id, targetLabel: so.number,
          payload: { before, after: await orderRow(trx, orgId, so.id) },
          detail: `Sales order #${so.id}: Ready for delivery, invoice ${inv.number}${challan ? `, challan ${challan.number}` : ''} (proforma assistant)`,
        });
        await audit({
          trx, action: 'create', targetType: 'invoice', targetId: inv.id, targetLabel: inv.number,
          detail: `Invoice ${inv.number} for ${(inv.totalPaise / 100).toFixed(2)} from proforma ${so.proforma_number} (proforma assistant)${inv.heldForApproval ? ', held for approval' : ''}`,
        });
        return {
          invoiceId: String(inv.id), invoiceNumber: inv.number, totalPaise: inv.totalPaise, heldForApproval: inv.heldForApproval,
          challanId: challan ? String(challan.id) : null, challanNumber: challan?.number ?? null,
        } satisfies PortInvoiced;
      });
      invoiced.set(key, { at: Date.now(), made: making });
      try {
        return await making;
      } catch (err) {
        invoiced.delete(key);
        throw err;
      }
    },

    // ── A proforma made already, changed ──

    canEdit,
    changeReasons: !!policies.controls?.changeReasons,
    // Every proforma's order is confirmed: a company that keeps confirmed orders as they are can't change one here.
    editLocked: ordersEditable ? null
      : "Your Sales Order Preferences don't allow editing confirmed orders, and a proforma's sales order is confirmed, so it can't be changed. An admin can allow it in Settings → Preferences → Sales Orders.",

    async editableProformas() {
      if (!canEdit) return [];
      // Open proformas with nothing on them invoiced or delivered: the sales order's Edit refuses the rest.
      const rows = await proformasQ().where('s.status', '=', 'open')
        .where((eb) => eb.not(eb.exists(eb.selectFrom('sales_order_lines as l').select('l.id').whereRef('l.sales_order_id', '=', 's.id')
          .where((w) => w.or([
            w('l.qty_invoiced', '>', '0'), w('l.qty_delivered', '>', '0'), w('l.qty_cancelled', '>', '0'),
            w.exists(w.selectFrom('challan_lines as cl').select('cl.id').whereRef('cl.so_line_id', '=', 'l.id')),
          ])))))
        .orderBy('s.proforma_date', 'desc').orderBy('s.id', 'desc').limit(5000).execute();
      return rows.map(toProforma).filter((p) => !p.partlyInvoiced);
    },

    async proformaToEdit(salesOrderId) {
      const id = Number(salesOrderId);
      if (!canEdit || !Number.isInteger(id) || id <= 0) return null;
      const r = await proformasQ().where('s.id', '=', id).executeTakeFirst();
      if (!r) return null;
      const pf = toProforma(r);
      if (pf.partlyInvoiced) throw conflict(`Part of ${pf.proformaNumber} is invoiced already, so it can't be changed. Delete that invoice first, or make a new proforma.`);
      const head = await ex.selectFrom('sales_orders').select(['bill_of_supply', 'supply_type', 'payment_terms']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirstOrThrow();
      const rows = await ex.selectFrom('sales_order_lines as l').leftJoin('items as i', 'i.id', 'l.item_id')
        .select(['l.item_id', 'l.description', 'l.hsn_sac', 'l.qty', 'l.uqc', 'l.rate', 'l.discount_pct', 'l.gst_rate_pct', 'i.kind', 'i.name', 'i.uqc as item_uqc', 'i.tax_pref'])
        .where('l.sales_order_id', '=', id).orderBy('l.line_no').execute();
      const onOrder = `Change it on sales order ${pf.salesOrderNumber} instead.`;
      const problem = await editProblem(ex, id, pf.proformaNumber, pf.salesOrderNumber);
      if (problem) throw conflict(problem);
      if (!rows.length) throw conflict(`${pf.proformaNumber} has no lines. ${onOrder}`);
      if (rows.length > 50) throw conflict(`${pf.proformaNumber} has ${rows.length} lines, more than the assistant takes (50). ${onOrder}`);
      const lines: BotLine[] = rows.map((l, i) => {
        const pct = Number(l.discount_pct);
        // Its own wording, split as the proforma prints it: the item's name (a line with no item:
        // its first line), and the text under it its description.
        const text = splitLineText(l.description ?? l.name ?? '', l.item_id ? l.name : null);
        const line = {
          kind: l.kind === 'service' || (!l.kind && /^99/.test(l.hsn_sac ?? '')) ? 'service' as const : 'goods' as const,
          itemId: l.item_id ? String(l.item_id) : null,
          name: text.name || `Line ${i + 1}`,
          details: text.details,
          hsnSac: l.hsn_sac,
          uqc: l.uqc || l.item_uqc || 'NOS',
          ratePaise: toPaiseFromSql(l.rate as string),
          gstRatePct: Number(l.gst_rate_pct),
          qty: Number(l.qty),
          discountPct: pct,
          discountLabel: pct ? `${pct}%` : null,
          inStock: null,
          ...(l.tax_pref ? { taxPref: l.tax_pref as TaxPref } : {}),
          ...(l.item_id ? {} : { free: true }),
        };
        // A line the assistant can't hold as it is (a long description, a quantity of 0) is changed on the order itself.
        const ok = BotLineSchema.safeParse(line);
        if (!ok.success) throw conflict(`Line ${i + 1} of ${pf.proformaNumber} can't be changed here (${ok.error.issues[0].path.join(' ')}: ${ok.error.issues[0].message}). ${onOrder}`);
        return ok.data;
      });
      const supply = head.supply_type;
      return {
        ...pf, lines, billOfSupply: Number(head.bill_of_supply) === 1, paymentTerms: head.payment_terms ?? '',
        exportWithTax: supply === 'export_with_tax' ? true : supply === 'export_lut' ? false : null,
      };
    },

    async update(st) {
      const e = st.editOf;
      if (!e) throw badRequest('Pick the proforma to change first.');
      if (!canEdit) throw forbidden(NO_EDIT);
      // The company keeps a reason for every change: the assistant asks it, and it goes in the audit trail.
      if (policies.controls?.changeReasons && !st.reason?.trim()) throw badRequest('Say why you are changing it: your company keeps a reason for every change in the audit trail.');
      // A double tap, or the request sent again, saves it once; the same save changed since is saved as it now is.
      const key = `${orgId}:${ctx.userId}:${st.key}:edit:${e.salesOrderId}:${st.revision}`;
      const fp = fingerprint(st);
      const seen = edited.get(key);
      if (seen && seen.fp === fp && Date.now() - seen.at < KEEP_MS) return seen.created;
      for (const [k, v] of edited) if (Date.now() - v.at > KEEP_MS) edited.delete(k);
      const saving = run(async (trx) => {
        const b = await build(trx, st, true);
        const so = b.so as Awaited<ReturnType<typeof updateSalesDocument>> & { wasTotalPaise: number };
        // Its numbers as the book has them, not as the conversation says.
        const pi = (await trx.selectFrom('sales_orders').select('proforma_number').where('id', '=', so.id).executeTakeFirst())?.proforma_number ?? so.number;
        // The sales order's Edit leaves this trail: what it was and what it is, field by field.
        await audit({
          trx, action: 'update', targetType: 'sales-order', targetId: so.id, targetLabel: so.number,
          detail: `Edited ${so.number}, proforma ${pi} (proforma assistant)`,
          payload: { before: so.before, after: so.after },
          reason: st.reason,
        });
        return {
          salesOrderId: String(so.id), salesOrderNumber: so.number, proformaNumber: pi, totalPaise: so.totalPaise,
          addedCustomer: b.addedCustomer, addedItems: b.addedItems, wasTotalPaise: so.wasTotalPaise,
        } satisfies PortCreated;
      });
      edited.set(key, { at: Date.now(), fp, created: saving });
      try {
        return await saving;
      } catch (err) {
        edited.delete(key);
        throw err;
      }
    },

    async sendInvoice(st, inv) {
      return sendOnce(`${orgId}:${ctx.userId}:${st.key}:invoice:${inv.invoiceId}:${st.sendBy}:${st.email ?? ''}:${st.phone ?? ''}`, async () => {
        const out: PortSent = { done: [], problems: [], links: [] };
        const name = st.customer?.name ?? st.source?.customerName ?? '';
        const id = Number(inv.invoiceId);
        const wantEmail = st.sendBy === 'email' || st.sendBy === 'both';
        const wantWa = st.sendBy === 'whatsapp' || st.sendBy === 'both';
        const head = await ex.selectFrom('invoices').select(['due_date']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
        const due = head?.due_date ? String(head.due_date).slice(0, 10).split('-').reverse().join('/') : null;

        // The invoice's own view-and-pay link, for WhatsApp and the mail app. Handing
        // it out sends the invoice, as the invoice's own Share does (invoice-send-share.tsx).
        let url: string | null = null;
        const link = async () => {
          if (url || !canShare) return url;
          const l = await run(async (trx) => {
            const now = await trx.selectFrom('invoices').select('status').where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
            if (now?.status === 'approved') await markInvoiceSent(trx, orgId, ctx.userId, id);
            const shared = await createShareLink(trx, orgId, ctx.userId, { invoiceId: id, days: 90 });
            await audit({ trx, action: 'export', targetType: 'invoice', targetId: id, targetLabel: inv.invoiceNumber, detail: `Share link to the invoice made, open until ${shared.expiresAt.slice(0, 10)} (proforma assistant)` });
            return shared;
          });
          url = `${base}${l.path}`;
          return url;
        };
        const message = (u: string | null) =>
          `Dear ${name}, please find tax invoice ${inv.invoiceNumber} for ${formatINR(inv.totalPaise)}${due ? `, due by ${due}` : ''}${u ? `. View, download or pay it here: ${u}` : '.'}\n— ${org?.name ?? ''}`.trim();

        if (wantEmail && st.email) {
          if (mail.ready) {
            try {
              const r = await sendInvoiceMail(orgId, ctx.userId, id, { to: [st.email], baseUrl: base });
              await run((trx) => audit({ trx, action: 'send', targetType: 'invoice', targetId: id, targetLabel: inv.invoiceNumber, detail: `invoice emailed to ${r.to.join(', ')} (proforma assistant)` }));
              out.done.push(`Emailed to ${r.to.join(', ')}`);
            } catch (err) {
              out.problems.push(`The email did not go: ${(err as Error).message}`);
            }
          }
          if (!out.done.some((d) => d.startsWith('Emailed'))) {
            const u = await link();
            const subject = `Invoice ${inv.invoiceNumber} from ${org?.name ?? ''}`.trim();
            out.links.push({ label: 'Email it from my mail app', href: `mailto:${encodeURIComponent(st.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message(u))}`, external: true, primary: !wantWa });
            if (!mail.ready) out.problems.push('Email is not set up on this server yet, so it could not go from here. Tap "Email it from my mail app": the message and link are filled in.');
          }
        }
        if (wantWa && st.phone) {
          const u = await link();
          out.links.unshift({ label: 'Send on WhatsApp', href: `https://wa.me/${whatsappDigits(st.phone)}?text=${encodeURIComponent(message(u))}`, external: true, primary: true });
          out.done.push(`WhatsApp is ready for ${st.phone}: tap Send on WhatsApp, then Send in WhatsApp`);
          if (!canShare) out.problems.push('Your role cannot share links, so the WhatsApp message gives the amount but no link to the invoice. Ask an admin for export rights in Sales.');
        }
        return out;
      });
    },
  };
}
