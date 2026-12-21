// Invoices → ⋯ → Convert CSV to JSON (lib/imports/invoice-csv-json.ts): a CSV of
// invoices made in another program, read into documents and written as the
// GST portal's GSTR-1 file, the IRP's e-invoice bulk file, or plain JSON.
// Pure: no database.
//
//   npx tsx --test scripts/tests/invoice-csv-json.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import Papa from 'papaparse';
import { isValidGstin } from '../../lib/tax/gst';
import { toUqc } from '../../lib/tax/uqc';
import { jsonGrid } from '../../lib/imports/json';
import { columnFor } from '../../lib/imports/templates';
import {
  csvJsonTemplate, einvoiceGaps, isEinvoiceable, mapHeadings, monthsOf, readInvoiceCsv, readNumber, readStateCode,
  toEinvoice, toGstr1, toPlainJson, type ConvDoc, type Seller,
} from '../../lib/imports/invoice-csv-json';

/** The portal's JSON, read loosely: the tests check its keys as the GST portal names them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Portal = any;

/** A valid GSTIN from its first 14 characters: the check character worked out. */
const gstin = (base: string) => {
  const c = [...'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'].find((ch) => isValidGstin(base + ch));
  assert.ok(c, base);
  return base + c;
};
const TN_BUYER = gstin('33AABCS1234F1Z');
const KA_BUYER = gstin('29AAACR5055K1Z');
const SEZ_BUYER = gstin('33AAFCS4321P1Z');
const SELLER: Seller = { gstin: gstin('33AAGCR4231F1Z'), legalName: 'Race Auto Spares', address: '1 Mount Road', city: 'Chennai', pincode: '600002', stateCode: '33' };

const grid = (rows: (string | number)[][]) => rows.map((r) => r.map(String));
const csv = (text: string) => Papa.parse<string[]>(text, { skipEmptyLines: false }).data;
const read = (g: unknown[][], sellerState = '33') => readInvoiceCsv(g, { sellerState });
const doc = (docs: ConvDoc[], number: string) => {
  const d = docs.find((x) => x.number === number);
  assert.ok(d, `${number} read`);
  return d;
};

// ── Reading ──────────────────────────────────────────────────────────────────

test('the template reads back with nothing left out, and its examples are valid', () => {
  const r = read(csv(csvJsonTemplate('33')));
  assert.deepEqual(r.problems, []);
  assert.equal(r.docs.length, 4, 'two lines of INV/0001 make one invoice');
  const one = doc(r.docs, 'INV/26-27/0001');
  assert.equal(one.lines.length, 2);
  assert.equal(one.intra, true);
  // 4 × 850 + 500 = 3,900 at 18%, split CGST / SGST.
  assert.equal(one.taxablePaise, 3_900_00);
  assert.equal(one.cgstPaise, 351_00);
  assert.equal(one.sgstPaise, 351_00);
  assert.equal(one.totalPaise, 4_602_00);
  const b2c = doc(r.docs, 'INV/26-27/0002');
  assert.equal(b2c.intra, false, 'Karnataka from Tamil Nadu');
  // 6 × 420 = 2,520 less 5% = 2,394; IGST 18% = 430.92.
  assert.equal(b2c.taxablePaise, 2_394_00);
  assert.equal(b2c.igstPaise, 430_92);
  const exp = doc(r.docs, 'INV/26-27/0003');
  assert.equal(exp.supply, 'export_lut');
  assert.equal(exp.pos, '96');
  assert.equal(exp.igstPaise, 0, 'an export under LUT carries no IGST');
  assert.equal(doc(r.docs, 'CN/26-27/0001').kind, 'CRN');
  assert.deepEqual(monthsOf(r.docs), [{ month: '2026-12', count: 4 }]);
});

test('headings from Zoho Books, the GST offline tool and by hand are all read', () => {
  // Zoho Books' invoice export.
  assert.deepEqual(
    mapHeadings(['Invoice Date', 'Invoice Number', 'Invoice Status', 'Customer Name', 'GST Identification Number (GSTIN)', 'Place of Supply', 'Item Name', 'HSN/SAC', 'Quantity', 'Usage unit', 'Item Price', 'Item Tax %', 'Item Total', 'Total']),
    ['date', 'invoice_no', 'status', 'customer', 'gstin', 'place_of_supply', 'item', 'hsn_sac', 'qty', 'uqc', 'rate', 'gst_rate', 'taxable', 'invoice_value'],
  );
  // The GST offline tool's B2B sheet: its "Rate" is the tax rate, beside a taxable value.
  assert.deepEqual(
    mapHeadings(['GSTIN/UIN of Recipient', 'Receiver Name', 'Invoice Number', 'Invoice date', 'Invoice Value', 'Place Of Supply', 'Reverse Charge', 'Applicable % of Tax Rate', 'Invoice Type', 'E-Commerce GSTIN', 'Rate', 'Taxable Value', 'Cess Amount']),
    ['gstin', 'customer', 'invoice_no', 'date', 'invoice_value', 'place_of_supply', 'reverse_charge', null, 'supply_type', null, 'gst_rate', 'taxable', 'cess'],
  );
  // Rekonza's own invoice template keeps "Rate" as the price.
  assert.deepEqual(mapHeadings(['Invoice number', 'Date', 'Customer', 'Quantity', 'Rate', 'GST rate']), ['invoice_no', 'date', 'customer', 'qty', 'rate', 'gst_rate']);
});

test('the GST offline tool’s B2B sheet, with its summary rows above the headings', () => {
  const r = read(grid([
    ['Summary For B2B(4)'],
    ['No. of Recipients', '', 'No. of Invoices', '', 'Total Invoice Value'],
    ['2', '', '3', '', '1234'],
    ['GSTIN/UIN of Recipient', 'Receiver Name', 'Invoice Number', 'Invoice date', 'Invoice Value', 'Place Of Supply', 'Reverse Charge', 'Applicable % of Tax Rate', 'Invoice Type', 'E-Commerce GSTIN', 'Rate', 'Taxable Value', 'Cess Amount'],
    [TN_BUYER, 'Sri Murugan Motors', 'A-101', '03-Dec-2026', '1180', '33-Tamil Nadu', 'N', '', 'Regular B2B', '', '18', '1000', ''],
    [SEZ_BUYER, 'Zone Exports', 'A-102', '04-Dec-2026', '11800', '33-Tamil Nadu', 'N', '', 'SEZ supplies with payment', '', '18', '10000', ''],
    [KA_BUYER, 'Bengaluru Motors', 'A-103', '05-Dec-2026', '5900', '29-Karnataka', 'N', '', 'Regular B2B', '', '18', '5000', ''],
    [KA_BUYER, 'Bengaluru Motors', 'A-103', '05-Dec-2026', '5900', '29-Karnataka', 'N', '', 'Regular B2B', '', '0', '0', ''],
  ]));
  assert.deepEqual(r.problems, []);
  assert.equal(r.docs.length, 3);
  const sez = doc(r.docs, 'A-102');
  assert.equal(sez.supply, 'sez_with_tax');
  assert.equal(sez.igstPaise, 1_800_00, 'SEZ with payment is IGST even within the state');
  const g = toGstr1(r.docs, { gstin: SELLER.gstin, month: '2026-12' }) as { b2b: { ctin: string; inv: { inum: string; inv_typ: string; val: number; pos: string; itms: { itm_det: { camt: number; iamt: number } }[] }[] }[] };
  const invs = g.b2b.flatMap((b) => b.inv.map((i) => ({ ...i, ctin: b.ctin })));
  assert.equal(invs.find((i) => i.inum === 'A-101')!.inv_typ, 'R');
  assert.equal(invs.find((i) => i.inum === 'A-101')!.itms[0].itm_det.camt, 90);
  assert.equal(invs.find((i) => i.inum === 'A-102')!.inv_typ, 'SEWP');
  assert.equal(invs.find((i) => i.inum === 'A-103')!.pos, '29');
  assert.equal(invs.find((i) => i.inum === 'A-103')!.val, 5900, 'the file’s invoice value is reported');
});

test('a row with no invoice number carries on the invoice above it', () => {
  const r = read(grid([
    ['Invoice No', 'Date', 'Party Name', 'Particulars', 'Qty', 'Rate', 'GST %'],
    ['T/1', '01/12/2026', 'Cash', 'Oil', '2', '100', '18'],
    ['', '', '', 'Filter', '1', '250', '18'],
    ['T/2', '02/12/2026', 'Cash', 'Oil', '1', '100', '18'],
  ]));
  assert.deepEqual(r.problems, []);
  assert.equal(doc(r.docs, 'T/1').lines.length, 2);
  assert.equal(doc(r.docs, 'T/1').taxablePaise, 450_00);
});

test('day and month are told apart from the whole column', () => {
  const head = ['Invoice number', 'Date', 'Rate', 'GST rate'];
  const indian = read(grid([head, ['1', '04/05/2026', '100', '18'], ['2', '13/05/2026', '100', '18']]));
  assert.equal(doc(indian.docs, '1').date, '2026-05-04');
  const us = read(grid([head, ['1', '04/05/2026', '100', '18'], ['2', '05/13/2026', '100', '18']]));
  assert.equal(doc(us.docs, '1').date, '2026-04-05');
});

test('what is left out, each with the reason in plain words', () => {
  const r = read(grid([
    ['Invoice number', 'Date', 'Customer', 'Customer GSTIN', 'Rate', 'GST rate', 'Status'],
    ['B1', '2026-12-01', 'Bad GSTIN', '33AABCS1234F1Z5', '100', '18', ''],
    ['B2', '2026-12-01', 'Half rate', '', '100', '9', ''],
    ['B3', 'someday', 'No date', '', '100', '18', ''],
    ['B4', '2026-12-01', 'One', '', '100', '18', ''],
    ['B4', '2026-12-02', 'One', '', '100', '18', ''],
    ['B5', '2026-12-01', 'Draft', '', '100', '18', 'Draft'],
    ['B6', '2026-12-01', 'Fine', '', '100', '18', ''],
  ]));
  assert.deepEqual(r.docs.map((d) => d.number), ['B6']);
  const why = (n: string) => r.problems.find((p) => p.number === n)?.message ?? '';
  assert.match(why('B1'), /not a valid GSTIN/);
  assert.match(why('B2'), /not a GST rate.*18, not 9/);
  assert.match(why('B3'), /not a date/);
  assert.match(why('B4'), /different dates/);
  assert.match(why('B5'), /draft/i);
  assert.deepEqual(r.problems.find((p) => p.number === 'B4')!.rows, [5, 6], 'rows are the file’s own line numbers');
});

test('a file with no invoice number, date, amount or rate column says which', () => {
  const r = read(grid([['Customer', 'Item'], ['A', 'B']]));
  assert.equal(r.docs.length, 0);
  assert.match(r.problems[0].message, /no Invoice number, Date, Rate or Taxable value, GST rate column/);
});

test('numbers and states as people write them', () => {
  assert.equal(readNumber('₹1,20,000.50'), 120000.5);
  assert.equal(readNumber('(500)'), -500);
  assert.equal(readNumber('Rs. 40'), 40);
  assert.equal(readNumber(''), null);
  assert.ok(Number.isNaN(readNumber('forty')!));
  for (const [v, code] of [['33', '33'], ['33-Tamil Nadu', '33'], ['TN', '33'], ['[KA] - Karnataka', '29'], ['Karnataka', '29'], ['Other Countries', '96'], ['97-Other Territory', '97'], ['Orissa', '21'], ['7', '07']] as const) {
    assert.equal(readStateCode(v), code, v);
  }
  assert.equal(readStateCode('Atlantis'), null);
  for (const [v, code] of [['pcs', 'PCS'], ['Kg', 'KGS'], ['Nos.', 'NOS'], ['PCS-PIECES', 'PCS'], ['litre', 'LTR'], ['BOX', 'BOX']] as const) assert.equal(toUqc(v), code, v);
  assert.equal(toUqc('widgets'), null);
});

// ── Tax ──────────────────────────────────────────────────────────────────────

test('the file’s own tax amounts are used, and a missing rate is read off them', () => {
  const r = read(grid([
    ['Invoice number', 'Date', 'Customer GSTIN', 'Taxable value', 'CGST', 'SGST', 'IGST'],
    ['G1', '2026-12-01', TN_BUYER, '1000.00', '90.01', '89.99', ''],
  ]));
  const d = doc(r.docs, 'G1');
  assert.equal(d.lines[0].gstRatePct, 18);
  assert.equal(d.cgstPaise, 90_01);
  assert.equal(d.sgstPaise, 89_99);
  assert.equal(d.totalPaise, 1_180_00);
});

test('IGST charged within the state, or CGST across states, is flagged to check', () => {
  const r = read(grid([
    ['Invoice number', 'Date', 'Place of supply', 'Taxable value', 'GST rate', 'IGST', 'CGST', 'SGST'],
    ['W1', '2026-12-01', '33', '1000', '18', '180', '', ''],
    ['W2', '2026-12-01', '29', '1000', '18', '', '90', '90'],
  ]));
  assert.match(doc(r.docs, 'W1').warnings.join(' '), /IGST, but the place of supply is your own state/);
  assert.match(doc(r.docs, 'W2').warnings.join(' '), /another state: IGST is expected/);
});

test('reverse charge: the invoice charges no GST, the return reports what the buyer owes, the IRP is told RegRev Y', () => {
  const r = read(grid([
    ['Invoice number', 'Date', 'Customer', 'Customer GSTIN', 'HSN/SAC', 'Rate', 'GST rate', 'Reverse charge', 'CGST', 'SGST', 'Customer address', 'Customer city', 'Customer PIN code'],
    ['R1', '2026-12-01', 'Transport Co', TN_BUYER, '996511', '10000', '5', 'Y', '0', '0', '2 Beach Road', 'Chennai', '600001'],
  ]));
  assert.deepEqual(r.problems, []);
  const d = doc(r.docs, 'R1');
  assert.equal(d.totalPaise, 10_000_00, 'the invoice value is without the tax');
  assert.equal(d.cgstPaise + d.sgstPaise, 500_00, 'the tax owed, worked out from the rate though the file wrote zeros');
  const g = toGstr1(r.docs, { gstin: SELLER.gstin, month: '2026-12' }) as { b2b: { inv: { rchrg: string; val: number; itms: { itm_det: { camt: number; samt: number } }[] }[] }[] };
  const inv = g.b2b[0].inv[0];
  assert.equal(inv.rchrg, 'Y');
  assert.equal(inv.val, 10000);
  assert.equal(inv.itms[0].itm_det.camt + inv.itms[0].itm_det.samt, 500);
  const e = toEinvoice(d, SELLER);
  assert.equal(e.TranDtls.RegRev, 'Y');
  assert.equal(e.ValDtls.CgstVal + e.ValDtls.SgstVal, 0);
  assert.equal(e.ValDtls.TotInvVal, 10000);
  assert.equal(e.ItemList[0].IsServc, 'Y');

  const consumer = read(grid([['Invoice number', 'Date', 'Rate', 'GST rate', 'Reverse charge'], ['R2', '2026-12-01', '100', '5', 'Y']]));
  assert.match(consumer.problems[0].message, /only to a registered buyer/);
});

test('credit notes written with negative amounts read as notes of those amounts', () => {
  const r = read(grid([
    ['Credit Note Number', 'Credit Note Date', 'Customer GSTIN', 'Quantity', 'Rate', 'GST rate', 'Total'],
    ['CN-9', '2026-12-10', TN_BUYER, '-2', '-100', '18', '-236'],
  ]));
  assert.deepEqual(r.problems, []);
  const d = doc(r.docs, 'CN-9');
  assert.equal(d.kind, 'CRN', 'a "Credit Note Number" column holds credit notes');
  assert.equal(d.taxablePaise, 200_00);
  assert.equal(d.totalPaise, 236_00);
});

// ── GSTR-1 ───────────────────────────────────────────────────────────────────

test('GSTR-1: each document in its table, the HSN summary split, the documents issued counted', () => {
  const r = read(csv(csvJsonTemplate('33')));
  const g = toGstr1(r.docs, { gstin: SELLER.gstin, month: '2026-12' }) as Portal;
  assert.equal(g.gstin, SELLER.gstin);
  assert.equal(g.fp, '122026');
  assert.deepEqual(Object.keys(g).sort(), ['b2b', 'b2cs', 'cdnr', 'doc_issue', 'exp', 'fp', 'gstin', 'hsn'].sort());
  assert.equal(g.b2b[0].ctin, TN_BUYER);
  assert.deepEqual(g.b2b[0].inv[0].itms, [{ num: 1, itm_det: { rt: 18, txval: 3900, iamt: 0, camt: 351, samt: 351, csamt: 0 } }]);
  assert.equal(g.b2b[0].inv[0].idt, '03-12-2026');
  assert.deepEqual(g.b2cs, [{ sply_ty: 'INTER', pos: '29', typ: 'OE', rt: 18, txval: 2394, iamt: 430.92, camt: 0, samt: 0, csamt: 0 }]);
  assert.equal(g.exp[0].exp_typ, 'WOPAY');
  assert.equal(g.exp[0].inv[0].sbnum, 'SB1234567');
  assert.equal(g.exp[0].inv[0].sbdt, '10-12-2026');
  assert.equal(g.cdnr[0].nt[0].ntty, 'C');
  assert.equal(g.cdnr[0].nt[0].val, 1003);
  // HSN, net of the credit note: 4 brake pad sets less 1 returned.
  const pads = g.hsn.hsn_b2b.find((h: Portal) => h.hsn_sc === '87083000');
  assert.equal(pads.qty, 3);
  assert.equal(pads.txval, 2550);
  const fitting = g.hsn.hsn_b2b.find((h: Portal) => h.hsn_sc === '998714');
  assert.equal(fitting.uqc, 'NA', 'a service has no unit');
  assert.equal(fitting.qty, 0);
  assert.ok(g.hsn.hsn_b2c.some((h: Portal) => h.hsn_sc === '27101980'));
  assert.deepEqual(g.doc_issue.doc_det.map((d: Portal) => [d.doc_num, d.docs[0].from, d.docs[0].to, d.docs[0].totnum]), [
    [1, 'INV/26-27/0001', 'INV/26-27/0003', 3],
    [5, 'CN/26-27/0001', 'CN/26-27/0001', 1],
  ]);
  // Before May 2025 the HSN table was one list.
  const old = read(grid([['Invoice number', 'Date', 'HSN/SAC', 'Rate', 'GST rate'], ['O1', '2025-04-10', '8708', '100', '18']]));
  assert.ok((toGstr1(old.docs, { gstin: SELLER.gstin, month: '2025-04' }) as Portal).hsn.data);
});

test('GSTR-1: B2CL above the limit, its credit note in CDNUR, nil and exempt in table 8, cancelled counted only', () => {
  const r = read(grid([
    ['Invoice number', 'Document type', 'Date', 'Place of supply', 'HSN/SAC', 'Quantity', 'Rate', 'GST rate', 'Tax preference', 'Against invoice', 'Status'],
    ['L1', '', '2026-12-01', 'KA', '8708', '1', '150000', '18', '', '', ''],
    ['L2', '', '2026-12-02', 'KA', '8708', '1', '50000', '18', '', '', ''],
    ['N1', '', '2026-12-03', '33', '0401', '10', '50', '0', 'nil', '', ''],
    ['N1', '', '2026-12-03', '33', '9992', '1', '1000', '0', 'exempt', '', ''],
    ['X1', '', '2026-12-04', '33', '8708', '1', '100', '18', '', '', 'Cancelled'],
    ['LC1', 'Credit note', '2026-12-09', 'KA', '8708', '1', '10000', '18', '', 'L1', ''],
  ]));
  assert.deepEqual(r.problems, []);
  const g = toGstr1(r.docs, { gstin: SELLER.gstin, month: '2026-12' }) as Portal;
  assert.equal(g.b2cl[0].pos, '29');
  assert.deepEqual(g.b2cl[0].inv.map((i: Portal) => i.inum), ['L1'], 'a ₹50,000 consumer sale stays in B2CS');
  assert.deepEqual(g.b2cl[0].inv[0].itms[0].itm_det, { rt: 18, txval: 150000, iamt: 27000, csamt: 0 });
  assert.equal(g.b2cs[0].txval, 50000);
  assert.deepEqual(g.cdnur, [{ typ: 'B2CL', ntty: 'C', nt_num: 'LC1', nt_dt: '09-12-2026', val: 11800, pos: '29', itms: [{ num: 1, itm_det: { rt: 18, txval: 10000, iamt: 1800, csamt: 0 } }] }]);
  assert.deepEqual(g.nil.inv, [{ sply_ty: 'INTRAB2C', nil_amt: 500, expt_amt: 1000, ngsup_amt: 0 }]);
  const series = g.doc_issue.doc_det.find((d: Portal) => d.doc_num === 1).docs;
  assert.equal(series.reduce((t: number, s: Portal) => t + s.cancel, 0), 1, 'the cancelled invoice is counted in table 13');
  assert.ok(!JSON.stringify(g.b2cs).includes('X1') && g.b2cs.every((b: Portal) => b.pos !== '33' || b.txval !== 100), 'and left out of the tables');
});

test('GSTR-1 holds only the chosen month’s documents', () => {
  const r = read(grid([['Invoice number', 'Date', 'Customer GSTIN', 'Rate', 'GST rate'], ['M1', '2026-11-30', TN_BUYER, '100', '18'], ['M2', '2026-12-01', TN_BUYER, '100', '18']]));
  assert.deepEqual(monthsOf(r.docs).map((m) => m.month), ['2026-12', '2026-11']);
  const nov = toGstr1(r.docs, { gstin: SELLER.gstin, month: '2026-11' }) as Portal;
  assert.deepEqual(nov.b2b[0].inv.map((i: Portal) => i.inum), ['M1']);
  assert.equal(nov.fp, '112026');
});

// ── E-invoice ────────────────────────────────────────────────────────────────

test('e-invoice: B2B, SEZ and exports only; each one’s values tie to its total', () => {
  const r = read(csv(csvJsonTemplate('33')));
  const docs = r.docs.filter(isEinvoiceable);
  assert.deepEqual(docs.map((d) => d.number), ['INV/26-27/0001', 'INV/26-27/0003', 'CN/26-27/0001'], 'the walk-in sale is not e-invoiced');
  for (const d of docs) {
    const e = toEinvoice(d, SELLER);
    const v = e.ValDtls;
    assert.equal(Math.round((v.AssVal + v.CgstVal + v.SgstVal + v.IgstVal + v.CesVal + v.OthChrg - v.Discount + v.RndOffAmt) * 100), Math.round(v.TotInvVal * 100), d.number);
    assert.equal(e.SellerDtls.Gstin, SELLER.gstin);
  }
  const inv = toEinvoice(doc(r.docs, 'INV/26-27/0001'), SELLER);
  assert.equal(inv.DocDtls.Dt, '03/12/2026');
  assert.equal(inv.BuyerDtls.Pin, 600002);
  assert.equal(inv.ItemList[0].Unit, 'SET');
  assert.equal(inv.ItemList[1].IsServc, 'Y');
  assert.equal(inv.ItemList[1].Qty, undefined, 'no quantity on a service line');
  const exp = toEinvoice(doc(r.docs, 'INV/26-27/0003'), SELLER);
  assert.equal(exp.TranDtls.SupTyp, 'EXPWOP');
  assert.equal(exp.BuyerDtls.Gstin, 'URP');
  assert.equal(exp.BuyerDtls.Pin, 999999);
  assert.equal(exp.BuyerDtls.Stcd, '96');
  assert.equal(exp.ExpDtls?.ShipBNo, 'SB1234567');
  assert.equal(exp.ExpDtls?.CntCode, 'AE');
  assert.equal(toEinvoice(doc(r.docs, 'CN/26-27/0001'), SELLER).DocDtls.Typ, 'CRN');
});

test('e-invoice: SEZ with IGST and deemed exports are named as the file says; a round-off goes in RndOffAmt', () => {
  const r = read(grid([
    ['Invoice number', 'Date', 'Customer GSTIN', 'Supply type', 'HSN/SAC', 'Rate', 'GST rate', 'Invoice value'],
    ['S1', '2026-12-01', SEZ_BUYER, 'SEZ with IGST', '8708', '1000.40', '18', '1180.00'],
    ['D1', '2026-12-01', KA_BUYER, 'Deemed export', '8708', '1000', '18', ''],
  ]));
  assert.deepEqual(r.problems, []);
  const s = toEinvoice(doc(r.docs, 'S1'), SELLER);
  assert.equal(s.TranDtls.SupTyp, 'SEZWP');
  assert.equal(s.ValDtls.IgstVal, 180.07);
  assert.equal(s.ValDtls.RndOffAmt, -0.47, '1,000.40 + 180.07 = 1,180.47, billed as 1,180');
  assert.equal(s.ValDtls.TotInvVal, 1180);
  assert.equal(toEinvoice(doc(r.docs, 'D1'), SELLER).TranDtls.SupTyp, 'DEXP');
  const g = toGstr1(r.docs, { gstin: SELLER.gstin, month: '2026-12' }) as Portal;
  assert.deepEqual(g.b2b.flatMap((b: Portal) => b.inv.map((i: Portal) => i.inv_typ)).sort(), ['DE', 'SEWP']);
});

test('e-invoice: what the IRP would refuse is named', () => {
  const r = read(grid([['Invoice number', 'Date', 'Customer GSTIN', 'Rate', 'GST rate'], ['E1', '2026-12-01', TN_BUYER, '100', '18']]));
  const gaps = einvoiceGaps(doc(r.docs, 'E1'), { ...SELLER, address: '' });
  assert.deepEqual(gaps, ['your address, city and PIN code', 'the customer’s address', 'the customer’s city', 'the customer’s 6-digit PIN code', 'an HSN/SAC on every line']);
});

test('a customer the books know fills the address the file leaves out, and the GSTIN when the file has no GSTIN column', () => {
  const r = readInvoiceCsv(grid([['Invoice number', 'Date', 'Customer', 'Rate', 'GST rate'], ['K1', '2026-12-01', 'sri murugan motors', '100', '18']]), {
    sellerState: '33',
    customers: [{ name: 'Sri Murugan Motors', gstin: TN_BUYER, stateCode: '33', address: '12 Anna Salai', city: 'Chennai', pincode: '600002' }],
  });
  const d = doc(r.docs, 'K1');
  assert.equal(d.gstin, TN_BUYER);
  assert.deepEqual(d.buyer, { address: '12 Anna Salai', city: 'Chennai', pincode: '600002', stateCode: '33' });
  assert.equal(r.filledFromCustomers, 1);
});

// ── Plain JSON ───────────────────────────────────────────────────────────────

test('plain JSON goes back in through Settings → Import: invoices and credit notes', () => {
  const r = read(csv(csvJsonTemplate('33')));
  const json = toPlainJson(r.docs, { source: 'x.csv', seller: SELLER }) as Portal;
  assert.equal(json.format, 'rekonza-invoices');
  assert.equal(json.invoices.length, 3);
  assert.equal(json.credit_notes.length, 1);
  assert.equal(json.invoices[0].lines.length, 2);
  assert.equal(json.invoices[0].total, 4602);

  const text = JSON.stringify(json);
  const [heads, ...rows] = jsonGrid(text, 'invoices');
  const at = (k: string) => heads.indexOf(k);
  // Every column the invoice import needs is there under its own key.
  for (const k of ['invoice_no', 'date', 'customer', 'item', 'hsn_sac', 'qty', 'rate', 'discount_pct', 'gst_rate']) {
    assert.equal(columnFor('invoices', k), k, k);
    assert.ok(at(k) >= 0, `${k} in the grid`);
  }
  assert.equal(rows.length, 4, 'one row per line');
  const walkIn = rows.find((x) => x[at('invoice_no')] === 'INV/26-27/0002')!;
  assert.equal(walkIn[at('discount_pct')], '5');
  assert.equal(walkIn[at('rate')], '420');

  const [cnHeads, ...cnRows] = jsonGrid(text, 'credit-notes');
  assert.equal(cnRows.length, 1);
  assert.equal(cnRows[0][cnHeads.indexOf('number')], 'CN/26-27/0001');
  assert.equal(cnRows[0][cnHeads.indexOf('against_invoice')], 'INV/26-27/0001');
});
