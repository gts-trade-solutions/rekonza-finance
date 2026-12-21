// Purchase bills in one upload (client list 2026-12-21, item 5): one file of
// bills makes the vendors and items it names that are not in the books, and
// the supplier's own tax amounts are checked against the GST rates.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/import-bills-single.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { db, type Trx } from '../../lib/server/db';
import { installChartOfAccounts, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { runImport, type ImportContext } from '../../lib/server/imports/run';
import { setBooksStartDate } from '../../lib/server/services/opening-balances';
import { columnFor, TEMPLATES } from '../../lib/imports/templates';
import { guessImportKind } from '../../lib/imports/file-kind';

/** A GSTIN with its real check digit, from its first fourteen characters. */
function gstin(first14: string) {
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const prod = chars.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(prod / 36) + (prod % 36);
  }
  return first14 + chars[(36 - (sum % 36)) % 36];
}
const SAKTHI = gstin('33AAFCS1234K1Z');   // Tamil Nadu, as the branch
const LAKSHMI = gstin('33AABCL5678M1Z');
const KARNATAKA = gstin('29AAGCK4321P1Z'); // another state: IGST

async function withBook(fn: (trx: Trx, ctx: ImportContext) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const orgId = Number((await trx.insertInto('organizations').values({ name: 'Bills Co' }).executeTakeFirstOrThrow()).insertId);
      const branchId = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'HQ', state_code: '33', is_primary: 1, gstin: '33AABCI3131I1Z2' }).executeTakeFirstOrThrow()).insertId);
      await installChartOfAccounts(trx, orgId);
      await setBooksStartDate(trx, orgId, '2026-04-01');
      await fn(trx, { orgId, userId: null, branchId, onDuplicate: 'error' });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const contacts = (trx: Trx, orgId: number) =>
  trx.selectFrom('contacts').select(['id', 'display_name', 'kind', 'gstin', 'pan', 'state_code', 'gst_treatment']).where('org_id', '=', orgId).orderBy('id').execute();
const billOf = (trx: Trx, orgId: number, no: string) =>
  trx.selectFrom('bills').selectAll().where('org_id', '=', orgId).where('vendor_invoice_no', '=', no).executeTakeFirst();

test('one file: a new vendor is made from its name and GSTIN, once, and new items with it', async () => {
  await withBook(async (trx, ctx) => {
    const out = await runImport(trx, ctx, 'bills', [
      { bill_no: 'SS/101', date: '2026-05-04', vendor: 'Sakthi Steels', vendor_gstin: SAKTHI, vendor_city: 'Coimbatore', item: 'MS Angle 40x40', hsn_sac: '7216', unit: 'kg', qty: '100', rate: '65', gst_rate: '18', cgst: '585', sgst: '585', invoice_value: '10030' },
      { bill_no: 'SS/101', date: '2026-05-04', vendor: 'Sakthi Steels', vendor_gstin: SAKTHI, item: 'Machine repair', hsn_sac: '998719', qty: '1', rate: '2000', gst_rate: '18', cgst: '180', sgst: '180' },
      { bill_no: 'SS/102', date: '2026-05-09', vendor: 'sakthi  steels', item: 'MS Angle 40x40', qty: '10', rate: '65', gst_rate: '18', cgst: '58.50', sgst: '58.50' },
      { bill_no: 'R/7', date: '2026-05-10', vendor: 'Ravi Hardware', description: 'Bolts and nuts', hsn_sac: '7318', qty: '1', rate: '500', gst_rate: '18' },
    ]);
    assert.deepEqual(out.errors, []);
    assert.equal(out.created, 3);

    const cs = await contacts(trx, ctx.orgId);
    assert.equal(cs.length, 2, 'Sakthi once (the second bill found it by name), Ravi without a GSTIN');
    const sakthi = cs.find((c) => c.gstin === SAKTHI)!;
    assert.deepEqual([sakthi.display_name, sakthi.kind, sakthi.state_code, sakthi.gst_treatment, sakthi.pan], ['Sakthi Steels', 'vendor', '33', 'registered', 'AAFCS1234K']);
    const ravi = cs.find((c) => c.display_name === 'Ravi Hardware')!;
    assert.deepEqual([ravi.gst_treatment, ravi.state_code], ['unregistered', '33'], 'no GSTIN, no state: the book\'s own state');

    const items = await trx.selectFrom('items').select(['name', 'kind', 'hsn_sac', 'uqc', 'gst_rate_pct', 'purchase_price', 'created_source', 'purchase_account_id'])
      .where('org_id', '=', ctx.orgId).orderBy('name').execute();
    assert.deepEqual(items.map((i) => [i.name, i.kind, i.hsn_sac, i.uqc, Number(i.gst_rate_pct), Number(i.purchase_price), i.created_source]), [
      ['Machine repair', 'service', '998719', 'OTH', 18, 2000, 'import'],
      ['MS Angle 40x40', 'goods', '7216', 'KGS', 18, 65, 'import'],
    ], 'made once each; a SAC makes a service; "kg" read as KGS');
    assert.ok(items.every((i) => i.purchase_account_id), 'the Purchases head, as an item made by hand');

    const b = (await billOf(trx, ctx.orgId, 'SS/101'))!;
    assert.deepEqual([Number(b.subtotal), Number(b.cgst), Number(b.sgst), Number(b.igst), Number(b.round_off), Number(b.total)], [8500, 765, 765, 0, 0, 10030]);
    assert.equal(b.vendor_id, sakthi.id);
    assert.equal(Number((await billOf(trx, ctx.orgId, 'SS/102'))!.total), 767);

    assert.equal(out.createdIds?.contacts?.length, 2);
    assert.equal(out.createdIds?.items?.length, 2);
    assert.equal(out.createdIds?.bills?.length, 3, 'the bills are named too, so the history does not offer to undo the vendors alone');
    assert.ok(out.notes.some((n) => /Vendors not in your books, made from the file: Sakthi Steels \(33AAFCS1234K1Z.\), Ravi Hardware/.test(n)), out.notes.join(' | '));
    assert.ok(out.notes.some((n) => /Items not in your books, made from the file: MS Angle 40x40, Machine repair/.test(n)));
  });
});

test('a vendor already in the books is found by its GSTIN under another name; a customer becomes both', async () => {
  await withBook(async (trx, ctx) => {
    await runImport(trx, ctx, 'contacts', [
      { type: 'vendor', name: 'Lakshmi Auto Components Pvt Ltd', gstin: LAKSHMI },
      { type: 'customer', name: 'Sri Murugan Motors', state: '33' },
    ]);
    const out = await runImport(trx, ctx, 'bills', [
      { bill_no: 'LA/1', date: '2026-06-01', vendor: 'Lakshmi Auto', vendor_gstin: LAKSHMI.toLowerCase(), description: 'Brake pads', hsn_sac: '8708', qty: '2', rate: '500', gst_rate: '18' },
      { bill_no: 'SM/9', date: '2026-06-02', vendor: 'Sri Murugan Motors', description: 'Towing', hsn_sac: '9967', qty: '1', rate: '1000', gst_rate: '18' },
    ]);
    assert.deepEqual(out.errors, []);
    const cs = await contacts(trx, ctx.orgId);
    assert.equal(cs.length, 2, 'no new vendor');
    assert.equal((await billOf(trx, ctx.orgId, 'LA/1'))!.vendor_id, cs.find((c) => c.gstin === LAKSHMI)!.id);
    assert.equal(cs.find((c) => c.display_name === 'Sri Murugan Motors')!.kind, 'both');
    assert.ok(out.notes.some((n) => /Found by GSTIN under the name in your books: Lakshmi Auto → Lakshmi Auto Components Pvt Ltd/.test(n)));
    assert.ok(out.notes.some((n) => /Now both a customer and a supplier: Sri Murugan Motors/.test(n)));
    assert.equal(out.createdIds?.contacts, undefined, 'nothing made, nothing to undo');

    // The same name with another GSTIN is not quietly the same supplier.
    const clash = await runImport(trx, ctx, 'bills', [
      { bill_no: 'LA/2', date: '2026-06-03', vendor: 'Lakshmi Auto Components Pvt Ltd', vendor_gstin: SAKTHI, description: 'Brake pads', qty: '1', rate: '500', gst_rate: '18' },
    ]);
    assert.equal(clash.errors[0].field, 'Vendor GSTIN');
    assert.match(clash.errors[0].message, /is in your books with GSTIN 33AABCL5678M1Z., not 33AAFCS1234K1Z./);
  });
});

test('a mistyped GSTIN fails its bill by the check digit, and makes nobody', async () => {
  await withBook(async (trx, ctx) => {
    const bad = SAKTHI.slice(0, 14) + (SAKTHI[14] === 'A' ? 'B' : 'A');
    const out = await runImport(trx, ctx, 'bills', [
      { bill_no: 'X/1', date: '2026-05-04', vendor: 'Sakthi Steels', vendor_gstin: bad, description: 'Steel', qty: '1', rate: '100', gst_rate: '18' },
    ]);
    assert.equal(out.created, 0);
    assert.equal(out.errors[0].field, 'Vendor GSTIN');
    assert.match(out.errors[0].message, /check digit/);
    assert.equal((await contacts(trx, ctx.orgId)).length, 0);
  });
});

test("the file's tax amounts: agreeing within ₹1 goes in, more is refused and leaves no vendor or item behind", async () => {
  await withBook(async (trx, ctx) => {
    const out = await runImport(trx, ctx, 'bills', [
      // 18% of ₹10,000 is ₹900 + ₹900; the file says ₹600 CGST.
      { bill_no: 'NV/1', date: '2026-05-04', vendor: 'New Vendor One', vendor_gstin: SAKTHI, item: 'Copper wire', hsn_sac: '7408', qty: '10', rate: '1000', gst_rate: '18', cgst: '600', sgst: '900' },
      // In-state supplier, but the file charges IGST.
      { bill_no: 'NV/2', date: '2026-05-04', vendor: 'New Vendor Two', vendor_gstin: LAKSHMI, description: 'Cable', hsn_sac: '8544', qty: '1', rate: '1000', gst_rate: '18', igst: '180' },
      // Paise off on each head, and an invoice value rounded to the rupee.
      { bill_no: 'NV/3', date: '2026-05-05', vendor: 'New Vendor Three', vendor_gstin: KARNATAKA, description: 'Panel', hsn_sac: '8537', qty: '1', rate: '1000.40', gst_rate: '18', igst: '180', invoice_value: '1180' },
      // An invoice value ₹5 off is not rounding.
      { bill_no: 'NV/4', date: '2026-05-05', vendor: 'New Vendor Three', description: 'Panel', hsn_sac: '8537', qty: '1', rate: '1000', gst_rate: '18', igst: '180', invoice_value: '1185' },
    ]);
    assert.equal(out.created, 1, 'only NV/3');
    const byRow = new Map(out.errors.map((e) => [e.row, e]));
    assert.match(byRow.get(2)!.message, /does not agree with the GST rates.*CGST ₹600\.00 on the bill, ₹900\.00 from the rates/);
    assert.match(byRow.get(3)!.message, /charges IGST.*New Vendor Two is in state 33, the same as this branch, which makes it CGST and SGST/);
    assert.equal(byRow.get(5)!.field, 'Invoice value');
    assert.match(byRow.get(5)!.message, /invoice value is ₹1,185\.00, but its lines come to ₹1,180\.00 with tax/);

    const names = (await contacts(trx, ctx.orgId)).map((c) => c.display_name);
    assert.deepEqual(names, ['New Vendor Three'], 'the refused bills took their new vendors back with them');
    assert.equal((await trx.selectFrom('items').select('id').where('org_id', '=', ctx.orgId).execute()).length, 0, 'and the item made for NV/1');
    assert.equal(out.createdIds?.contacts?.length, 1);

    const b = (await billOf(trx, ctx.orgId, 'NV/3'))!;
    assert.deepEqual([Number(b.subtotal), Number(b.igst), Number(b.round_off), Number(b.total)], [1000.4, 180.07, -0.47, 1180]);
    // The entry carries the round-off on its own head, and balances.
    const lines = await trx.selectFrom('journal_lines as jl').innerJoin('accounts as a', 'a.id', 'jl.account_id')
      .select(['a.code', 'jl.debit', 'jl.credit']).where('jl.entry_id', '=', b.journal_entry_id!).execute();
    const at = (code: string) => lines.filter((x) => x.code === code).reduce((t, x) => t + Number(x.debit) - Number(x.credit), 0);
    assert.equal(at(CODE.ROUNDING).toFixed(2), '-0.47');
    assert.equal(at(CODE.AP).toFixed(2), '-1180.00');
    assert.equal(lines.reduce((t, x) => t + Number(x.debit) - Number(x.credit), 0).toFixed(2), '0.00');
  });
});

test('a register with no quantity or rate: the taxable value, and the GST rate its tax shows', async () => {
  await withBook(async (trx, ctx) => {
    const out = await runImport(trx, ctx, 'bills', [
      { bill_no: 'KA/55', date: '2026-07-01', vendor: 'Karnataka Polymers', vendor_gstin: KARNATAKA, description: 'PVC granules', taxable_value: '25,000', igst: '4,500', invoice_value: '30,550' },
      { bill_no: 'KA/55', date: '2026-07-01', vendor: 'Karnataka Polymers', vendor_gstin: KARNATAKA, description: 'Freight', taxable_value: '1000', igst: '50' },
      // Quantity, rate and a taxable value that does not agree with them.
      { bill_no: 'KA/56', date: '2026-07-02', vendor: 'Karnataka Polymers', description: 'PVC granules', qty: '10', rate: '100', taxable_value: '1200', gst_rate: '18' },
    ]);
    assert.equal(out.created, 1);
    assert.match(out.errors[0].message, /taxable value ₹1,200\.00 does not agree with quantity × rate less discount, ₹1,000\.00/);
    const b = (await billOf(trx, ctx.orgId, 'KA/55'))!;
    assert.deepEqual([Number(b.subtotal), Number(b.igst), Number(b.cgst), b.supply_type, Number(b.total)], [26000, 4550, 0, 'inter', 30550]);
    const rates = await trx.selectFrom('bill_lines').select('gst_rate_pct').where('bill_id', '=', b.id).orderBy('line_no').execute();
    assert.deepEqual(rates.map((r) => Number(r.gst_rate_pct)), [18, 5], 'read from each line\'s tax');
    const vendor = (await contacts(trx, ctx.orgId))[0];
    assert.deepEqual([vendor.state_code, vendor.gstin], ['29', KARNATAKA], 'its state from the GSTIN');
  });
});

test("the bill's figures written on each of its lines are taken once", async () => {
  await withBook(async (trx, ctx) => {
    const row = { bill_no: 'RP/3', date: '2026-07-04', vendor: 'Repeat Traders', vendor_gstin: LAKSHMI, hsn_sac: '8708', qty: '1', rate: '500', gst_rate: '18', cgst: '90', sgst: '90', invoice_value: '1180' };
    const out = await runImport(trx, ctx, 'bills', [{ ...row, description: 'Left' }, { ...row, description: 'Right' }]);
    assert.deepEqual(out.errors, []);
    assert.equal(Number((await billOf(trx, ctx.orgId, 'RP/3'))!.total), 1180);
  });
});

test('a bill on two GST rates, laid out as GSTR-2B does: each line its own tax, the invoice value on every row', async () => {
  await withBook(async (trx, ctx) => {
    const row = { bill_no: 'MR/9', date: '2026-07-06', vendor: 'Mixed Rates Co', vendor_gstin: LAKSHMI, qty: '1', invoice_value: '1770' };
    const out = await runImport(trx, ctx, 'bills', [
      { ...row, description: 'Brake pads', hsn_sac: '8708', rate: '1000', gst_rate: '18', cgst: '90', sgst: '90' },
      { ...row, description: 'Lubricant', hsn_sac: '2710', rate: '500', gst_rate: '18', cgst: '45', sgst: '45' },
    ]);
    assert.deepEqual(out.errors, []);
    const bill = (await billOf(trx, ctx.orgId, 'MR/9'))!;
    assert.deepEqual([Number(bill.subtotal), Number(bill.cgst), Number(bill.total)], [1500, 135, 1770]);
    // Two lines with the same tax, the value on both rows: read as each line's tax, the value once.
    const twin = { bill_no: 'MR/10', date: '2026-07-07', vendor: 'Mixed Rates Co', vendor_gstin: LAKSHMI, hsn_sac: '8708', qty: '1', rate: '500', gst_rate: '18', cgst: '45', sgst: '45', invoice_value: '1180' };
    const again = await runImport(trx, ctx, 'bills', [{ ...twin, description: 'Left' }, { ...twin, description: 'Right' }]);
    assert.deepEqual(again.errors, []);
    assert.equal(Number((await billOf(trx, ctx.orgId, 'MR/10'))!.total), 1180);
  });
});

test('a check run, thrown away, leaves no vendor; Skip Duplicates leaves a bill already in', async () => {
  await withBook(async (trx, ctx) => {
    const file = [{ bill_no: 'CK/1', date: '2026-05-04', vendor: 'Check Vendor', vendor_gstin: SAKTHI, item: 'Steel rod', hsn_sac: '7214', qty: '1', rate: '100', gst_rate: '18' }];
    // As the import route does it: the whole run inside a transaction that is dropped.
    await sql`SAVEPOINT check_run`.execute(trx);
    const check = await runImport(trx, ctx, 'bills', file);
    assert.equal(check.created, 1);
    await sql`ROLLBACK TO SAVEPOINT check_run`.execute(trx);
    assert.equal((await contacts(trx, ctx.orgId)).length, 0);
    assert.equal((await trx.selectFrom('items').select('id').where('org_id', '=', ctx.orgId).execute()).length, 0);

    const real = await runImport(trx, ctx, 'bills', file);
    assert.equal(real.created, 1);
    const again = await runImport(trx, { ...ctx, onDuplicate: 'skip' }, 'bills', file);
    assert.deepEqual([again.created, again.skipped, again.errors.length], [0, 1, 0]);
    assert.equal((await contacts(trx, ctx.orgId)).length, 1);
    const twice = await runImport(trx, ctx, 'bills', file);
    assert.equal(twice.errors[0].duplicate, true);
  });
});

test("the template's example row goes in as it is: a new vendor and item, its tax agreeing", async () => {
  await withBook(async (trx, ctx) => {
    const row = Object.fromEntries(TEMPLATES.bills.columns.map((c) => [c.key, c.example]));
    const out = await runImport(trx, ctx, 'bills', [row]);
    assert.deepEqual(out.errors, []);
    assert.equal(out.created, 1);
    assert.equal(out.createdIds?.contacts?.length, 1);
  });
});

test("a purchase register's headings read as the bills import", () => {
  const headings = ['Supplier Invoice No.', 'Supplier Invoice Date', 'Supplier Name', 'GSTIN/UIN of Supplier', 'Taxable Value', 'Integrated Tax', 'Central Tax', 'State/UT Tax', 'Cess', 'Invoice Value'];
  assert.deepEqual(headings.map((h) => columnFor('bills', h)), ['bill_no', 'date', 'vendor', 'vendor_gstin', 'taxable_value', 'igst', 'cgst', 'sgst', 'cess', 'invoice_value']);
  assert.equal(columnFor('bills', 'GST Identification Number (GSTIN)'), 'vendor_gstin');
  assert.equal(columnFor('bills', 'Vendor GSTIN'), 'vendor_gstin');
  assert.equal(guessImportKind(headings, 'purchase-register.xlsx'), 'bills');
  assert.ok(!TEMPLATES.bills.columns.find((c) => c.key === 'qty')!.required, 'a register needs no quantity');
});

test.after(async () => {
  await db.destroy();
});
