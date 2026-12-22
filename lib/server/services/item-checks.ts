import 'server-only';

// The checks a new or edited item passes, and the saving of a new one, shared
// by the item form (app/api/items/route.ts) and the proforma assistant
// (lib/server/ai/proforma-live.ts): a product the assistant adds is the product
// the form would have added, with the same HSN, unit, rate and account rules.

import type { z } from 'zod';
import { checkHsnCode } from '../../tax/hsn';
import { itemProblems, unitProblem } from '../../validation/masters';
import { GST_RATES } from '../../tax/gst';
import { getPolicies } from './org-settings';
import { db, type Executor } from '../db';
import { badRequest } from '../http';
import { toSqlFromPaise } from '../money-sql';
import { CODE, accountIds } from '../ledger/chart-of-accounts';
import { barcodeClash } from './item-barcodes';
import type { ItemInput } from './item-input';

/** A stock group has to be one of the book's own. */
export async function checkGroup(orgId: number, id: number | null | undefined) {
  if (!id) return;
  const g = await db.selectFrom('stock_groups').select('id').where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!g) throw badRequest('That stock group does not exist.');
}

/**
 * The item's accounts and vendor have to be the book's own: a sales account an
 * income head, a purchase account an expense (or, for capital goods, an asset),
 * the preferred vendor a vendor.
 */
export async function checkLinks(orgId: number, m: { saleAccountId?: number | null; purchaseAccountId?: number | null; preferredVendorId?: number | null }) {
  const account = async (id: number, types: string[], what: string) => {
    const a = await db.selectFrom('accounts').select(['type', 'name', 'is_active']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
    if (!a) throw badRequest(`That ${what} is not in your chart of accounts.`);
    if (!types.includes(a.type)) throw badRequest(`${a.name} is ${a.type === 'income' ? 'an income' : `an ${a.type}`} account; the ${what} has to be ${types.length > 1 ? 'an expense or asset' : `an ${types[0]}`} account.`);
    if (!a.is_active) throw badRequest(`${a.name} is switched off in the chart of accounts.`);
  };
  if (m.saleAccountId) await account(m.saleAccountId, ['income'], 'sales account');
  if (m.purchaseAccountId) await account(m.purchaseAccountId, ['expense', 'asset'], 'purchase account');
  if (m.preferredVendorId) {
    const v = await db.selectFrom('contacts').select('kind').where('id', '=', m.preferredVendorId).where('org_id', '=', orgId).executeTakeFirst();
    if (!v || (v.kind !== 'vendor' && v.kind !== 'both')) throw badRequest('The preferred vendor has to be one of your vendors.');
  }
}

/** A product code: letters, digits and dashes, as printed under a barcode. */
export const code = (v: string | null | undefined) => (v ? v.trim().toUpperCase() || null : v);

/** A barcode on another active item is refused (services/item-barcodes.ts). */
export async function checkBarcodes(orgId: number, itemId: number | null, codes: { upc?: string | null; ean?: string | null; isbn?: string | null }) {
  const clash = await barcodeClash(db, orgId, itemId, codes);
  if (clash) throw badRequest(clash);
}

/** The master's own rules, on what the item will be once saved. */
export function checkMaster(m: { uqc?: string | null; altUqc?: string | null; altFactor?: number | null; minLevel?: number | null; reorderLevel?: number | null }) {
  if (m.altUqc) {
    if (!m.altFactor) throw badRequest(`Say how many ${m.uqc ?? 'units'} make one ${m.altUqc}.`);
    if (m.altUqc.toUpperCase() === (m.uqc ?? '').toUpperCase()) throw badRequest('The second unit has to differ from the main one.');
  }
  if (m.minLevel != null && m.reorderLevel != null && m.minLevel > m.reorderLevel) {
    throw badRequest('The minimum level is the floor; the reorder level sits at or above it.');
  }
}

/**
 * An HSN/SAC on an item, as Zoho Books checks it: digits only, a length the
 * tariff uses, at least the digits the business prints (Settings → Items), and
 * the right kind: a SAC (99…) on a service, an HSN on goods, so the supply is
 * filed in the right GSTR-1 table. Any properly formed code is accepted; the
 * saved list under Settings → HSN and SAC codes only offers suggestions.
 */
export async function checkHsn(orgId: number, hsn: string | null | undefined, kind: 'goods' | 'service' | undefined) {
  if (!hsn) return;
  const { hsn: setting } = await getPolicies(db, orgId);
  const check = checkHsnCode(hsn, { digits: setting.digits, kind: kind ?? null });
  if (!check.ok) throw badRequest(check.problem ?? `${hsn} is not an HSN or SAC.`);
}

/**
 * The unit, as the bulk import checks it too (lib/validation/masters.ts): a
 * GST unit (UQC), or one the book already uses. "PIECE" for PCS or "KG" for
 * KGS is read as the code; anything else is refused, as GSTR-1's HSN summary
 * and the e-invoice would refuse it.
 */
export async function checkUnit(orgId: number, uqc: string | null | undefined): Promise<string | undefined> {
  if (!uqc) return uqc ?? undefined;
  const known = new Set((await db.selectFrom('items').select('uqc').distinct().where('org_id', '=', orgId).execute()).map((r) => String(r.uqc).toUpperCase()));
  const u = unitProblem(uqc, known);
  if (u.problem) throw badRequest(u.problem.message);
  return u.unit ?? uqc;
}

/** A GST rate the law has, as the bulk import checks it too (lib/validation/masters.ts). */
export function checkRate(rate: number) {
  const p = itemProblems({ kind: 'goods', gstRatePct: rate }, { hsnDigits: 4, gstRates: GST_RATES })[0];
  if (p) throw badRequest(p.message);
}

/** Every check the form makes before a new item is saved. The unit comes back as its GST code (PIECE as PCS). */
export async function checkNewItem(orgId: number, input: z.infer<typeof ItemInput>) {
  await checkHsn(orgId, input.hsnSac, input.kind);
  input.uqc = (await checkUnit(orgId, input.uqc)) ?? input.uqc;
  checkRate(input.gstRatePct);
  checkMaster(input);
  await checkGroup(orgId, input.stockGroupId);
  await checkLinks(orgId, input);
  await checkBarcodes(orgId, null, { upc: code(input.upc), ean: code(input.ean), isbn: code(input.isbn) });
}

/** Save a new item that has passed checkNewItem; its id. */
export async function insertItem(ex: Executor, orgId: number, input: z.infer<typeof ItemInput>): Promise<number> {
  // Which income and expense heads this item posts to. The posting engine
  // falls back to Sales and Purchases when these are null, so an item without
  // them still works — but then the columns say nothing, and an item created
  // through the API would differ from one the seed made. Goods and services
  // are separate income heads because the P&L is more useful when they are.
  const acc = await accountIds(ex, orgId);
  const saleAccountId = input.saleAccountId
    ?? acc[input.kind === 'service' ? CODE.SERVICE_INCOME : CODE.SALES] ?? null;
  const purchaseAccountId = input.purchaseAccountId ?? acc[CODE.PURCHASES] ?? null;

  const inserted = await ex
    .insertInto('items')
    .values({
      org_id: orgId,
      kind: input.kind,
      sale_account_id: saleAccountId,
      purchase_account_id: purchaseAccountId,
      name: input.name,
      sku: input.sku ?? null,
      hsn_sac: input.hsnSac ?? null,
      uqc: input.uqc,
      sale_price: toSqlFromPaise(input.salePricePaise),
      purchase_price: toSqlFromPaise(input.purchasePricePaise),
      gst_rate_pct: input.gstRatePct,
      tax_pref: input.taxPref,
      description: input.description ?? null,
      origin: input.origin ?? 'local',
      track_inventory: input.trackInventory ? 1 : 0,
      track_batches: input.trackBatches && input.trackInventory ? 1 : 0,
      reorder_level: input.reorderLevel ?? null,
      opening_stock_qty: input.openingStockQty == null ? null : String(input.openingStockQty),
      opening_stock_rate: input.openingStockRatePaise == null ? null : toSqlFromPaise(input.openingStockRatePaise),
      mrp: input.mrpPaise == null ? null : toSqlFromPaise(input.mrpPaise),
      standard_cost: input.standardCostPaise == null ? null : toSqlFromPaise(input.standardCostPaise),
      alt_uqc: input.altUqc ? input.altUqc.toUpperCase() : null,
      alt_factor: input.altUqc && input.altFactor ? String(input.altFactor) : null,
      min_level: input.minLevel ?? null,
      track_serials: input.trackSerials && input.trackInventory ? 1 : 0,
      stock_group_id: input.stockGroupId ?? null,
      valuation_method: input.valuationMethod ?? null,
      item_type: input.itemType,
      is_digital_service: input.kind === 'service' && input.isDigitalService ? 1 : 0,
      upc: code(input.upc) ?? null,
      ean: code(input.ean) ?? null,
      isbn: code(input.isbn) ?? null,
      mpn: code(input.mpn) ?? null,
      purchase_description: input.purchaseDescription ?? null,
      preferred_vendor_id: input.preferredVendorId ?? null,
    })
    .executeTakeFirstOrThrow();
  return Number(inserted.insertId);
}
