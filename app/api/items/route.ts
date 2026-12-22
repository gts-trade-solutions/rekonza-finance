import { z } from 'zod';
import { sql } from 'kysely';
import { db, transaction } from '@/lib/server/db';
import { saveKit } from '@/lib/server/services/kits';
import { route, body, query, asId, badRequest, conflict } from '@/lib/server/http';
import { toSqlFromPaise } from '@/lib/server/money-sql';
import { assertFresh } from '@/lib/server/concurrency';
import { logAudit, auditMeta, snapshot, changesBetween, describeChanges } from '@/lib/server/audit';
import { selectItems, shapeItems } from '@/lib/server/services/item-read';
import { ItemInput, UpdateInput } from '@/lib/server/services/item-input';
import { checkBarcodes, checkGroup, checkHsn, checkLinks, checkMaster, checkNewItem, checkRate, checkUnit, code, insertItem } from '@/lib/server/services/item-checks';

const ListQuery = z.object({
  kind: z.enum(['goods', 'service', 'all']).optional(),
  search: z.string().optional(),
  archived: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(300),
  offset: z.coerce.number().int().min(0).default(0),
});

/**
 * The item catalogue, with how much each item has actually sold
 * (services/item-read.ts, which one item's own page reads too).
 */
export const GET = route(
  async ({ orgId, req }) => {
    const q = query(req, ListQuery);

    let base = selectItems(orgId);
    if (!q.archived) base = base.where('is_archived', '=', 0);
    if (q.kind && q.kind !== 'all') base = base.where('kind', '=', q.kind);
    if (q.search) {
      const term = `%${q.search}%`;
      base = base.where((eb) =>
        eb.or([
          eb('name', 'like', term), eb('sku', 'like', term), eb('hsn_sac', 'like', term),
          // A barcode typed or scanned into the search finds its item.
          eb('upc', 'like', term), eb('ean', 'like', term), eb('isbn', 'like', term), eb('mpn', 'like', term),
        ]),
      );
    }

    const rows = await base.orderBy('name').limit(q.limit).offset(q.offset).execute();
    return { items: await shapeItems(orgId, rows) };
  },
  { permission: { module: 'sales', action: 'view' } },
);

export const POST = route(
  async ({ orgId, user, req }) => {
    const input = await body(req, ItemInput);
    await checkNewItem(orgId, input);
    const id = await insertItem(db, orgId, input);
    if (input.kitComponents?.length) await transaction((trx) => saveKit(trx, orgId, id, input.kitComponents!));
    await logAudit({
      orgId, actorUserId: user.userId, actorName: user.name, action: 'create',
      targetType: 'item', targetId: id, targetLabel: input.name,
      detail: `Added ${input.kind} "${input.name}"`, ...auditMeta(req),
    });

    return { id: asId(id), name: input.name };
  },
  { permission: { module: 'sales', action: 'create' } },
);

export const PATCH = route(
  async ({ orgId, user, req }) => {
    const input = await body(req, UpdateInput);
    const id = Number(input.id);
    if (input.uqc) input.uqc = (await checkUnit(orgId, input.uqc)) ?? input.uqc;
    if (input.gstRatePct !== undefined) checkRate(input.gstRatePct);

    const existing = await db
      .selectFrom('items')
      .select(['id', 'name', 'kind', 'hsn_sac', 'uqc', 'alt_uqc', 'alt_factor', 'min_level', 'reorder_level', 'upc', 'ean', 'isbn'])
      .where('id', '=', id)
      .where('org_id', '=', orgId)
      .executeTakeFirst();
    if (!existing) throw badRequest('That item does not exist.');
    await assertFresh(db, 'items', orgId, id, input.expectedUpdatedAt, existing.name);

    await checkHsn(
      orgId,
      input.hsnSac === undefined ? existing.hsn_sac : input.hsnSac,
      (input.kind ?? existing.kind) as 'goods' | 'service',
    );
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    checkMaster({
      uqc: input.uqc ?? existing.uqc,
      altUqc: input.altUqc === undefined ? existing.alt_uqc : input.altUqc,
      altFactor: input.altFactor === undefined ? num(existing.alt_factor) : input.altFactor,
      minLevel: input.minLevel === undefined ? num(existing.min_level) : input.minLevel,
      reorderLevel: input.reorderLevel === undefined ? num(existing.reorder_level) : input.reorderLevel,
    });
    await checkGroup(orgId, input.stockGroupId);
    await checkLinks(orgId, input);
    // Only a code being changed is checked: an item that already shares one (from an
    // import, or from before this check) can still be edited, and is listed as a
    // choice when that code is scanned.
    const changed = (v: string | null | undefined, was: string | null) => (v && v !== was ? v : null);
    await checkBarcodes(orgId, id, {
      upc: changed(code(input.upc), existing.upc), ean: changed(code(input.ean), existing.ean), isbn: changed(code(input.isbn), existing.isbn),
    });

    if (input.isArchived) {
      // Archiving an item used on a document that is still open would leave
      // that document referring to something the pickers can no longer show.
      const open = await db
        .selectFrom('invoice_lines')
        .innerJoin('invoices', 'invoices.id', 'invoice_lines.invoice_id')
        .select(sql<string>`COUNT(*)`.as('n'))
        .where('invoices.org_id', '=', orgId)
        .where('invoice_lines.item_id', '=', id)
        .where('invoices.status', '=', 'draft')
        .executeTakeFirst();
      if (Number(open?.n ?? 0) > 0) {
        throw conflict(`"${existing.name}" is on a draft invoice. Remove it there first, or issue the draft.`);
      }
    }

    const patch: Record<string, unknown> = {};
    const set = (col: string, v: unknown) => { if (v !== undefined) patch[col] = v; };
    set('kind', input.kind);
    set('name', input.name);
    set('sku', input.sku);
    set('hsn_sac', input.hsnSac);
    set('uqc', input.uqc);
    set('sale_price', input.salePricePaise === undefined ? undefined : toSqlFromPaise(input.salePricePaise));
    set('purchase_price', input.purchasePricePaise === undefined ? undefined : toSqlFromPaise(input.purchasePricePaise));
    set('gst_rate_pct', input.gstRatePct);
    set('tax_pref', input.taxPref);
    set('description', input.description);
    set('origin', input.origin);
    set('track_inventory', input.trackInventory === undefined ? undefined : input.trackInventory ? 1 : 0);
    set('track_batches', input.trackBatches === undefined ? undefined : input.trackBatches ? 1 : 0);
    set('reorder_level', input.reorderLevel);
    set('opening_stock_qty', input.openingStockQty === undefined ? undefined
      : input.openingStockQty === null ? null : String(input.openingStockQty));
    set('opening_stock_rate', input.openingStockRatePaise === undefined ? undefined
      : input.openingStockRatePaise === null ? null : toSqlFromPaise(input.openingStockRatePaise));
    set('is_archived', input.isArchived === undefined ? undefined : input.isArchived ? 1 : 0);
    set('mrp', input.mrpPaise === undefined ? undefined : input.mrpPaise === null ? null : toSqlFromPaise(input.mrpPaise));
    set('standard_cost', input.standardCostPaise === undefined ? undefined
      : input.standardCostPaise === null ? null : toSqlFromPaise(input.standardCostPaise));
    set('alt_uqc', input.altUqc === undefined ? undefined : input.altUqc ? input.altUqc.toUpperCase() : null);
    // No second unit, no factor for it.
    set('alt_factor', input.altUqc === null || input.altUqc === '' ? null
      : input.altFactor === undefined ? undefined : input.altFactor === null ? null : String(input.altFactor));
    set('min_level', input.minLevel);
    set('track_serials', input.trackSerials === undefined ? undefined : input.trackSerials ? 1 : 0);
    set('stock_group_id', input.stockGroupId);
    set('valuation_method', input.valuationMethod);
    set('item_type', input.itemType);
    // Only a service is a digital service.
    set('is_digital_service', input.isDigitalService === undefined ? undefined
      : input.isDigitalService && (input.kind ?? existing.kind) === 'service' ? 1 : 0);
    set('upc', code(input.upc));
    set('ean', code(input.ean));
    set('isbn', code(input.isbn));
    set('mpn', code(input.mpn));
    set('purchase_description', input.purchaseDescription);
    set('sale_account_id', input.saleAccountId);
    set('purchase_account_id', input.purchaseAccountId);
    set('preferred_vendor_id', input.preferredVendorId);

    const before = await snapshot(db, 'items', orgId, id, Object.keys(patch));
    if (Object.keys(patch).length) {
      await db.updateTable('items').set(patch).where('id', '=', id).where('org_id', '=', orgId).execute();
    }
    const changes = changesBetween(before, patch);
    if (input.kitComponents !== undefined) await transaction((trx) => saveKit(trx, orgId, id, input.kitComponents!));

    await logAudit({
      orgId, actorUserId: user.userId, actorName: user.name, action: 'update',
      targetType: 'item', targetId: id, targetLabel: existing.name,
      detail: `${input.isArchived ? 'Archived' : 'Updated'} "${existing.name}": ${describeChanges(changes)}`,
      payload: { changes }, ...auditMeta(req),
    });

    return { id: asId(id) };
  },
  { permission: { module: 'sales', action: 'edit' } },
);
