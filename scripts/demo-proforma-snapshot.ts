// Records what the proforma assistant needs on the online demo, which has no
// database: the sample company's customers, products, stock, HSN codes and
// last document numbers, read through the live assistant's own reads
// (lib/server/ai/proforma-live.ts), so the demo offers exactly what the real
// one would. Read-only. Run after the demo book is seeded, beside
// scripts/demo-ai-snapshot.ts:
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/demo-proforma-snapshot.ts

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../lib/server/db';
import { livePort } from '../lib/server/ai/proforma-live';
import type { ProformaDemoRecording } from '../lib/server/ai/proforma-demo';
import { isValidGstin } from '../lib/tax/gst';
import { tradeProfile } from '../lib/server/services/trade-profile';
import type { BotCustomer } from '../lib/ai/proforma-bot';
import { splitLineText } from '../lib/print-doc';

const OUT = join(process.cwd(), 'lib', 'server', 'ai', 'proforma-demo.json');

/** A GSTIN's check character (the GSTN's mod-36 rule), for the sample records. */
function withCheck(first14: string) {
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = chars.indexOf(first14[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(p / 36) + (p % 36);
  }
  const g = first14 + chars[(36 - (sum % 36)) % 36];
  if (!isValidGstin(g)) throw new Error(`${g} does not check`);
  return g;
}

async function main() {
  const org = await db.selectFrom('organizations').select(['id', 'name']).where('is_demo', '=', 1).orderBy('id').executeTakeFirstOrThrow();
  const admin = await db.selectFrom('users').select(['id', 'name', 'home_branch_id']).where('org_id', '=', org.id).where('role', '=', 'admin').orderBy('id').executeTakeFirstOrThrow();
  const branch = await db.selectFrom('branches').select('id').where('org_id', '=', org.id).where('is_primary', '=', 1).executeTakeFirstOrThrow();
  const port = await livePort({ orgId: org.id, userId: admin.id, userName: admin.name, role: 'admin', branchId: branch.id });

  const short = await port.customers();
  const customers: BotCustomer[] = [];
  for (const c of short) {
    const full = await port.customer(c.id);
    if (full) customers.push(full);
  }
  const recent = (await port.recentCustomers()).map((c) => c.id);

  const items: ProformaDemoRecording['items'] = [];
  for (const kind of ['goods', 'service'] as const) {
    for (const i of await port.items(kind)) items.push({ ...i, stock: kind === 'goods' ? await port.stock(i.id) : null });
  }
  // The customers' price lists: only the rates that differ from an item's own are kept.
  const ownRate = new Map(items.map((i) => [i.id, i.ratePaise]));
  const terms: NonNullable<ProformaDemoRecording['terms']> = {};
  for (const c of customers) {
    const t = await port.customerPrices(c.id!);
    if (t) terms[c.id!] = { ...t, prices: Object.fromEntries(Object.entries(t.prices).filter(([id, p]) => ownRate.has(id) && ownRate.get(id) !== p)) };
  }
  const popular = {
    goods: (await port.popularItems('goods')).map((i) => i.id),
    service: (await port.popularItems('service')).map((i) => i.id),
  };
  const hsnCodes = (await db.selectFrom('hsn_codes').select(['code', 'kind', 'description', 'gst_rate_pct', 'uqc'])
    .where('org_id', '=', org.id).where('is_active', '=', 1).orderBy('code').execute())
    .map((h) => ({ code: h.code, kind: h.kind as 'hsn' | 'sac', description: h.description, ratePct: Number(h.gst_rate_pct), uqc: h.uqc ?? null }));
  const last = async (col: 'number' | 'proforma_number') =>
    (await db.selectFrom('sales_orders').select(col).where('org_id', '=', org.id).where(col, 'is not', null).orderBy('id', 'desc').executeTakeFirst())?.[col] ?? null;
  // The invoice and challan a proforma turned into the invoice would be numbered after.
  const lastInvoice = (await db.selectFrom('invoices').select('number').where('org_id', '=', org.id).where('branch_id', '=', branch.id)
    .where('doc_kind', '=', 'invoice').orderBy('id', 'desc').executeTakeFirst())?.number ?? null;
  const lastChallan = (await db.selectFrom('delivery_challans').select('number').where('org_id', '=', org.id).where('branch_id', '=', branch.id)
    .orderBy('id', 'desc').executeTakeFirst())?.number ?? null;

  // Its proformas still to invoice, with what is left on each line, for the demo's invoice.
  const itemKind = new Map(items.map((i) => [i.id, i.kind]));
  const itemName = new Map(items.map((i) => [i.id, i.name]));
  const proformas: NonNullable<ProformaDemoRecording['proformas']> = [];
  // Those the book would let be changed (nothing invoiced, delivered, cancelled or on a challan).
  const changeable = new Set((await port.editableProformas()).map((p) => p.salesOrderId));
  for (const p of await port.openProformas()) {
    const rows = await db.selectFrom('sales_order_lines').select(['item_id', 'description', 'hsn_sac', 'qty', 'qty_invoiced', 'qty_cancelled', 'uqc', 'rate', 'discount_pct', 'gst_rate_pct'])
      .where('sales_order_id', '=', Number(p.salesOrderId)).orderBy('line_no').execute();
    const lines = rows
      .map((r) => ({ r, left: Number(r.qty) - Number(r.qty_invoiced) - Number(r.qty_cancelled) }))
      .filter(({ left }) => left > 1e-9)
      .map(({ r, left }) => ({
        kind: (r.item_id && itemKind.get(String(r.item_id))) || (/^99/.test(r.hsn_sac ?? '') ? 'service' : 'goods'),
        // Kept within what a conversation's state takes (BotLineSchema), or every later turn would be refused.
        itemId: r.item_id ? String(r.item_id) : null,
        // "Name\nDetails", split as the book reads it back: the name, and the description under it.
        ...(() => {
          const t = splitLineText(r.description ?? 'Item', r.item_id ? itemName.get(String(r.item_id)) : null);
          return { name: (t.name || 'Item').slice(0, 200), details: t.details ? t.details.slice(0, 780) : null };
        })(),
        hsnSac: r.hsn_sac, uqc: (r.uqc ?? 'NOS').slice(0, 10),
        ratePaise: Math.round(Number(r.rate) * 100), gstRatePct: Number(r.gst_rate_pct), qty: left, discountPct: Number(r.discount_pct),
        discountLabel: Number(r.discount_pct) ? `${Number(r.discount_pct)}%` : null, inStock: null,
        // A line typed on the order with no item: kept as text when it is changed, as the book does.
        ...(r.item_id ? {} : { free: true }),
      } as const));
    // Its own type, which the invoice keeps: a bill of supply, an export under the LUT or with IGST.
    const so = await db.selectFrom('sales_orders').select(['bill_of_supply', 'supply_type', 'shipping_charge', 'adjustment', 'place_of_supply', 'payment_terms'])
      .where('id', '=', Number(p.salesOrderId)).executeTakeFirstOrThrow();
    const tax = {
      billOfSupply: Number(so.bill_of_supply) === 1,
      exportWithTax: so.supply_type === 'export_with_tax' ? true : so.supply_type === 'export_lut' ? false : null,
    };
    // A state carries at most 50 lines: a longer proforma is left out of the demo's list.
    // Changed on the demo only if the demo works it out as the book would: no shipping or
    // adjustment on it, supplied to its customer's own state (the demo's preview has neither).
    const stateCode = customers.find((c) => c.id === p.customerId)?.stateCode ?? null;
    const editable = changeable.has(p.salesOrderId) && !Number(so.shipping_charge) && !Number(so.adjustment)
      && (!so.place_of_supply || so.place_of_supply === stateCode || so.place_of_supply === '96');
    if (lines.length && lines.length <= 50) proformas.push({ ...p, ...tax, editable, paymentTerms: so.payment_terms ?? '', lines: lines.map((l) => ({ ...l })) });
  }

  // Two sample GST records, plainly made up, so a visitor sees the address fill
  // in from a GSTIN without the demo spending a paid lookup.
  const a = withCheck('29AAKCS4821M1Z');
  const b = withCheck('33ABEFS7314K1Z');
  const samples: ProformaDemoRecording['samples'] = {
    [a]: {
      legalName: 'SAMPLE MOTORS PRIVATE LIMITED', tradeName: 'Sample Motors', status: 'Active', taxpayerType: 'Regular',
      constitution: 'Private Limited Company', registeredOn: '2019-04-01',
      address: { line: 'No. 14, 2nd Cross, Peenya Industrial Area', city: 'Bengaluru', district: 'Bengaluru Urban', stateCode: '29', pincode: '560058' },
      source: 'lookup-service',
    },
    [b]: {
      legalName: 'SAMPLE ENGINEERING WORKS', tradeName: 'Sample Engineering Works', status: 'Active', taxpayerType: 'Regular',
      constitution: 'Partnership', registeredOn: '2017-07-01',
      address: { line: 'Plot 7, SIDCO Industrial Estate, Ambattur', city: 'Chennai', district: 'Chennai', stateCode: '33', pincode: '600098' },
      source: 'lookup-service',
    },
  };

  const recording: ProformaDemoRecording = {
    recordedAt: new Date().toISOString(),
    orgName: port.orgName,
    branchStateCode: port.branchStateCode,
    hsnDigits: port.hsnDigits,
    customers, recent, items, popular, hsnCodes, terms,
    lastNumbers: { so: await last('number'), pi: await last('proforma_number'), inv: lastInvoice, dc: lastChallan },
    proformas,
    samples,
    // Its LUT, for an export's "under the LUT or with IGST" (question 1, Export).
    exports: (({ lutDeclared, lutArn, lutValidFrom, lutValidTo, exportIgst }) => ({ lutDeclared, lutArn, lutValidFrom, lutValidTo, exportIgst }))(await tradeProfile(db, org.id)),
  };
  const json = JSON.stringify(recording);
  writeFileSync(OUT, json);
  console.log(`Recorded ${customers.length} customers, ${items.length} products, ${hsnCodes.length} HSN codes, ${proformas.length} open proformas for ${org.name}; last invoice ${lastInvoice}, challan ${lastChallan}; samples ${a}, ${b}: ${(json.length / 1024).toFixed(0)} KB → ${OUT}`);
  await db.destroy();
}

main().catch(async (err) => {
  console.error(err);
  await db.destroy();
  process.exit(1);
});
