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
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import { db, transaction, type Executor, type Trx } from '../db';
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { badRequest, conflict, notFound } from '../http';
import { hasPermission } from '../../rbac';
import type { RoleName } from '../../types';
import { toPaiseFromSql } from '../money-sql';
import { logAudit } from '../audit';
import { formatINR } from '../../money';
import { GST_STATES, stateName, stateTaxLabel } from '../../tax/gst';
import { isHsnDigits } from '../../tax/hsn';
import { CreateInput as ContactCreateInput, checkGstin, duplicates, toRow } from '../contact-input';
import { ItemInput } from '../services/item-input';
import { checkNewItem, insertItem } from '../services/item-checks';
import { createSalesOrder } from '../services/sales-documents';
import { raiseProforma } from '../services/order-stages';
import { getPolicies } from '../services/org-settings';
import { indiaToday } from '../services/held-journals';
import { searchHsnCodes } from '../services/hsn-search';
import { stockPosition } from '../reports/stock';
import { createDocumentLink } from '../services/sharing';
import { discountsFor, pricesFor } from '../services/price-lists';
import { emailDocument } from '../mail/documents';
import { mailReady, siteUrl } from '../mail/mailer';
import { lookupGstin } from '../integrations/gst/returns-service';
import { companyLookups } from '../integrations/lookup-allowance';
import { findEmail, whatsappDigits } from '../../ai/proforma-parse';
import type { BotCustomer, BotPreview, BotState } from '../../ai/proforma-bot';
import type { CustomerPrices, PortCreated, PortCustomer, PortItem, PortLookup, PortSent, ProformaPort } from './proforma-turn';

export interface LiveContext {
  orgId: number;
  userId: number;
  userName: string;
  role: RoleName;
  branchId: number;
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
  mail?: { ready: boolean; send: typeof emailDocument };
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

/** What a proforma holds: its customer and lines, as a short hash. */
function fingerprint(st: BotState) {
  const c = st.customer;
  const lines = st.lines.map((l) => [l.itemId, l.itemId ? null : l.name, l.qty, l.ratePaise, l.discountPct, l.gstRatePct, l.hsnSac, l.uqc]);
  return createHash('sha256').update(JSON.stringify([c?.id ?? null, c?.id ? null : [c?.name, c?.gstin, c?.stateCode, c?.address], lines])).digest('base64url');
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

  const [org, chosen, policies] = await Promise.all([
    ex.selectFrom('organizations').select('name').where('id', '=', orgId).executeTakeFirst(),
    ex.selectFrom('branches').select(['id', 'state_code']).where('id', '=', ctx.branchId).where('org_id', '=', orgId).executeTakeFirst(),
    getPolicies(ex, orgId),
  ]);
  // Someone with no branch of their own (home branch Primary, kept as none) works in the primary one.
  const branch = chosen ?? await ex.selectFrom('branches').select(['id', 'state_code']).where('org_id', '=', orgId).where('is_primary', '=', 1).executeTakeFirst();
  if (!branch) throw notFound('Your branch could not be found. Pick one from the branch menu.');

  const audit = (a: Omit<Parameters<typeof logAudit>[0], 'orgId' | 'actorUserId' | 'actorName'>) =>
    logAudit({ orgId, actorUserId: ctx.userId, actorName: ctx.userName, ip: ctx.ip ?? null, userAgent: ctx.userAgent ?? null, ...a });

  let customerCache: PortCustomer[] | null = null;
  const itemCache = new Map<string, PortItem[]>();
  let stockCache: Map<string, number> | null = null;

  const toItem = (r: { id: number; kind: string; name: string; sku: string | null; hsn_sac: string | null; uqc: string; sale_price: unknown; gst_rate_pct: unknown }): PortItem => ({
    id: String(r.id), kind: r.kind === 'service' ? 'service' : 'goods', name: r.name, sku: r.sku, hsnSac: r.hsn_sac,
    uqc: r.uqc, ratePaise: toPaiseFromSql(r.sale_price as string), gstRatePct: Number(r.gst_rate_pct),
  });
  const itemCols = ['id', 'kind', 'name', 'sku', 'hsn_sac', 'uqc', 'sale_price', 'gst_rate_pct'] as const;
  const sellable = () => ex.selectFrom('items').select(itemCols).where('org_id', '=', orgId).where('is_archived', '=', 0)
    .where('item_type', 'in', ['sales', 'sales_and_purchases']);

  const toPortCustomer = (r: { id: number; display_name: string; legal_name: string | null; business_trade_name?: string | null; gstin: string | null; billing_city: string | null; state_code: string | null }): PortCustomer => ({
    id: String(r.id), name: r.display_name, legalName: r.legal_name, tradeName: r.business_trade_name ?? null,
    gstin: r.gstin, city: r.billing_city, stateCode: r.state_code,
  });
  const customerCols = ['id', 'display_name', 'legal_name', 'business_trade_name', 'gstin', 'billing_city', 'state_code'] as const;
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
      const input = parseAs(ContactCreateInput, {
        kind: 'customer',
        displayName: c.name,
        legalName: c.legalName,
        gstin: c.gstin,
        pan: c.gstin ? c.gstin.slice(2, 12) : null,
        gstTreatment: c.treatment,
        stateCode: c.stateCode ?? branch!.state_code,
        email: (st.sendBy === 'email' || st.sendBy === 'both' ? st.email : null) ?? c.email,
        phone: (st.sendBy === 'whatsapp' || st.sendBy === 'both' ? st.phone : null) ?? c.phone,
        billingAddress: c.address,
        billingCity: c.city,
        billingPincode: c.pincode,
        billingState: c.stateCode ? GST_STATES[c.stateCode] ?? null : null,
        billingCountry: 'India',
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
        itemType: 'sales_and_purchases',
      }, `new product ${l.name}`);
      await checkNewItem(orgId, input);
      const id = await insertItem(trx, orgId, input);
      madeNow.set(key, id);
      lineItemIds.push(id);
      addedItems.push(l.name);
      if (keep) await audit({ trx, action: 'create', targetType: 'item', targetId: id, targetLabel: l.name, detail: `Added ${l.kind} "${l.name}" (proforma assistant)` });
    }

    const so = await createSalesOrder(trx, orgId, ctx.userId, {
      branchId: branch!.id,
      customerId,
      date: today,
      placeOfSupply: c.stateCode ?? undefined,
      status: 'open',
      lines: st.lines.map((l, i) => ({
        itemId: lineItemIds[i], hsnSac: l.hsnSac, qty: l.qty, uqc: l.uqc,
        ratePaise: l.ratePaise, discountPct: l.discountPct, gstRatePct: l.gstRatePct,
      })),
    });
    return { customerId, addedCustomer, addedItems, so };
  }

  async function readPreview(trx: Trx, st: BotState, b: Awaited<ReturnType<typeof build>>): Promise<BotPreview> {
    const head = await trx.selectFrom('sales_orders')
      .select(['subtotal', 'cgst', 'sgst', 'igst', 'cess', 'total', 'place_of_supply', 'supply_type', 'shipping_charge', 'adjustment'])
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
      taxLabel: supply === 'intra' ? `CGST + ${stateTaxLabel(head.place_of_supply)}` : supply === 'inter' || supply === 'export_with_tax' ? 'IGST' : 'No GST',
      lines: lines.map((l, i) => {
        const gross = Math.round(p(l.rate) * Number(l.qty));
        return {
          name: l.description ?? st.lines[i]?.name ?? '',
          hsnSac: l.hsn_sac, qty: Number(l.qty), uqc: l.uqc ?? st.lines[i]?.uqc ?? '', ratePaise: p(l.rate),
          discountPct: Number(l.discount_pct), discountPaise: gross - p(l.taxable), taxablePaise: p(l.taxable),
          gstRatePct: Number(l.gst_rate_pct), taxPaise: p(l.cgst) + p(l.sgst) + p(l.igst) + p(l.cess), totalPaise: p(l.line_total),
          isNew: !st.lines[i]?.itemId,
        };
      }),
      subtotalPaise: p(head.subtotal), cgstPaise: p(head.cgst), sgstPaise: p(head.sgst), igstPaise: p(head.igst), cessPaise: p(head.cess),
      roundOffPaise: p(head.total) - (p(head.subtotal) + taxes + p(head.shipping_charge) + p(head.adjustment)),
      totalPaise: p(head.total),
      date: today,
      adds: [
        ...(b.addedCustomer ? [`${c.name} as a new customer`] : []),
        ...b.addedItems.map((n) => `${n} as a new product`),
      ],
    };
  }

  const canShare = hasPermission(ctx.role, 'sales', 'export');
  const mail = opts.mail ?? { ready: mailReady(), send: emailDocument };
  const base = siteUrl(ctx.req);

  return {
    demo: false,
    today,
    orgName: org?.name ?? 'Your company',
    branchStateCode: branch.state_code,
    hsnDigits: isHsnDigits(policies.hsn?.digits) ? policies.hsn.digits : 4,
    mailReady: mail.ready,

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
      return ids.map((id) => by.get(id)).filter((c): c is PortCustomer => !!c).slice(0, 5);
    },

    async customer(id) {
      const r = await ex.selectFrom('contacts')
        .select(['id', 'display_name', 'legal_name', 'business_trade_name', 'gstin', 'gst_treatment', 'state_code', 'billing_address', 'billing_street2', 'billing_city', 'billing_pincode', 'email', 'phone', 'mobile', 'gst_status', 'constitution', 'gst_registered_on'])
        .where('id', '=', Number(id)).where('org_id', '=', orgId).where('kind', 'in', ['customer', 'both']).where('is_archived', '=', 0)
        .executeTakeFirst();
      if (!r) return null;
      return {
        id: String(r.id), name: r.display_name, gstin: r.gstin, legalName: r.legal_name, tradeName: r.business_trade_name,
        address: [r.billing_address, r.billing_street2].filter(Boolean).join(', ') || null, city: r.billing_city, pincode: r.billing_pincode,
        stateCode: r.state_code, treatment: r.gst_treatment as BotCustomer['treatment'], email: r.email, phone: r.mobile || r.phone,
        gstStatus: r.gst_status, constitution: r.constitution,
        registeredOn: r.gst_registered_on ? String(r.gst_registered_on).slice(0, 10) : null, source: 'book',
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
          if (!mail.ready) out.problems.push('Email is not set up on this server yet (Settings → Email), so it could not go from here. Tap "Email it from my mail app": the message and link are filled in.');
        }
      }
      if (wantWa && st.phone) {
        const u = await link();
        out.links.unshift({ label: 'Send on WhatsApp', href: `https://wa.me/${whatsappDigits(st.phone)}?text=${encodeURIComponent(message(u))}`, external: true, primary: true });
        out.done.push(`WhatsApp is ready for ${st.phone}: tap Send on WhatsApp, then Send in WhatsApp`);
        if (!canShare) out.problems.push('Your role cannot share links, so the WhatsApp message gives the amount but no link to the proforma. Ask an admin for export rights in Sales.');
      }
      return out;
    },
  };
}
