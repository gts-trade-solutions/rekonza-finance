// Tally vouchers as the documents they are (client list 2026-12-21, item 4):
// sales as invoices, purchases as bills, notes as notes, receipts and
// payments as payments set against the bills Tally named. What does not fit
// a document posts as a journal entry, with the reason.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/tally-documents.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { db, type Trx } from '../../lib/server/db';
import { installChartOfAccounts, accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { verifyLedgerBalances } from '../../lib/server/ledger/posting';
import { setBooksStartDate } from '../../lib/server/services/opening-balances';
import { importTally, importTallyFileVouchers, importTallyVouchers } from '../../lib/server/imports/tally';
import { getPolicies, setPolicies } from '../../lib/server/services/org-settings';
import type { ImportOutcome } from '../../lib/server/imports/run';
import { gstDetailOn, gstOnChain, ledgerGstChain, parseTallyFiles } from '../../lib/tally/xml';
import { tallyJsonToXml } from '../../lib/tally/json';
import { tallySampleXml } from '../../lib/tally/sample';

interface Fixture { trx: Trx; orgId: number; branchId: number; acc: Record<string, number> }

async function withFixture(fn: (f: Fixture) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const orgId = Number((await trx.insertInto('organizations').values({ name: 'Tally Documents Co' }).executeTakeFirstOrThrow()).insertId);
      const branchId = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'HQ', state_code: '33', is_primary: 1 }).executeTakeFirstOrThrow()).insertId);
      await installChartOfAccounts(trx, orgId);
      await setBooksStartDate(trx, orgId, '2026-04-01');
      await fn({ trx, orgId, branchId, acc: await accountIds(trx, orgId) });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const ctx = (f: Fixture) => ({ orgId: f.orgId, userId: null, branchId: f.branchId, onDuplicate: 'skip' as const });
const part = (outs: ImportOutcome[], label: string) => outs.find((o) => o.label?.startsWith(label));
const errorsOf = (outs: ImportOutcome[]) => outs.flatMap((o) => o.errors);
const money = (v: unknown) => Number(v);

/** A GSTIN with its check character, from its first fourteen. */
function gstin(first14: string) {
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = chars.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return first14 + chars[(36 - (sum % 36)) % 36];
}
const KAVERI_GSTIN = gstin('29AAACK1234A1Z');

// ── Tally's XML, written the way TallyPrime writes it: a debit negative ─────
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const amt = (rupees: number) => (-rupees).toFixed(2);
const bills = (refs: [string, string, number, number?][]) => refs.map(([name, type, r, days]) =>
  `<BILLALLOCATIONS.LIST><NAME>${esc(name)}</NAME><BILLTYPE>${type}</BILLTYPE>${days ? `<BILLCREDITPERIOD>${days} Days</BILLCREDITPERIOD>` : ''}<AMOUNT>${amt(r)}</AMOUNT></BILLALLOCATIONS.LIST>`).join('');
/** A ledger entry: rupees debit-positive, with bill-wise details if any. */
const entry = (ledger: string, rupees: number, refs = '') =>
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${esc(ledger)}</LEDGERNAME><AMOUNT>${amt(rupees)}</AMOUNT>${refs}</ALLLEDGERENTRIES.LIST>`;
/** A stock line, sold (credit, negative rupees here) or bought (debit). */
const stock = (item: string, qty: number, rate: number, rupees: number, ledger: string, extra = '') =>
  `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>${esc(item)}</STOCKITEMNAME>${extra}<RATE>${rate.toFixed(2)}/Nos</RATE><AMOUNT>${amt(rupees)}</AMOUNT>` +
  `<ACTUALQTY> ${qty} Nos</ACTUALQTY><BILLEDQTY> ${qty} Nos</BILLEDQTY>` +
  `<ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>${esc(ledger)}</LEDGERNAME><AMOUNT>${amt(rupees)}</AMOUNT></ACCOUNTINGALLOCATIONS.LIST></ALLINVENTORYENTRIES.LIST>`;
const voucher = (o: { guid: string; type: string; no: string; date: string; party?: string; head?: string; body: string }) =>
  `<TALLYMESSAGE><VOUCHER VCHTYPE="${o.type}"><GUID>${o.guid}</GUID><DATE>${o.date.replace(/-/g, '')}</DATE><VOUCHERTYPENAME>${o.type}</VOUCHERTYPENAME>` +
  `<VOUCHERNUMBER>${esc(o.no)}</VOUCHERNUMBER>${o.party ? `<PARTYLEDGERNAME>${esc(o.party)}</PARTYLEDGERNAME>` : ''}${o.head ?? ''}${o.body}</VOUCHER></TALLYMESSAGE>`;
const envelope = (parts: string[]) => `<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${parts.join('')}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;

test('a voucher reads with its stock lines, bill-wise details, GSTIN, place of supply and IRN', () => {
  const xml = envelope([voucher({
    guid: 'g1', type: 'Sales', no: 'INV/001', date: '2026-06-01', party: 'Kaveri Motors',
    head: `<PARTYGSTIN>${KAVERI_GSTIN}</PARTYGSTIN><PLACEOFSUPPLY>Karnataka</PLACEOFSUPPLY><IRN>a1b2c3</IRN><IRNACKNO>112610001</IRNACKNO><IRNACKDATE>20260601</IRNACKDATE>`,
    body: entry('Kaveri Motors', 11_800, bills([['INV/001', 'New Ref', 11_800, 30]])) +
      stock('Alloy Wheel 15in', 4, 2_500, -10_000, 'Sales @ 18%', '<GSTHSNNAME>87087000</GSTHSNNAME><DISCOUNT>0</DISCOUNT>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE>18</GSTRATE></RATEDETAILS.LIST>') +
      entry('IGST', -1_800),
  })]);
  const [v] = parseTallyFiles([xml]).vouchers;
  assert.equal(v.partyGstin, KAVERI_GSTIN);
  assert.equal(v.placeOfSupply, 'Karnataka');
  assert.deepEqual(v.irn, { irn: 'a1b2c3', ackNo: '112610001', ackDate: '2026-06-01' });
  assert.deepEqual(v.stock, [{
    item: 'Alloy Wheel 15in', qty: 4, unit: 'Nos', ratePaise: 2_500_00, amountPaise: 10_000_00, discountPct: null,
    ledger: 'Sales @ 18%', hsn: '87087000', gstRatePct: 18,
  }]);
  assert.deepEqual(v.billRefs, [{ name: 'INV/001', type: 'New Ref', amountPaise: 11_800_00, creditDays: 30 }]);
  // The ledger lines are what they were: the stock line's ledger carries its value.
  assert.deepEqual(v.lines.find((l) => l.ledger === 'Sales @ 18%'), { ledger: 'Sales @ 18%', debitPaise: 0, creditPaise: 10_000_00 });
});

test('the sample company: its sale an invoice, its purchase a bill, its receipt and payment set against them', async () => {
  await withFixture(async (f) => {
    const file = parseTallyFiles([tallySampleXml('2026-11-07')]);
    assert.deepEqual(errorsOf(await importTally(f.trx, ctx(f), file.masters)), []);
    const outs = await importTallyFileVouchers(f.trx, ctx(f), file.vouchers, file.masters);
    assert.deepEqual(errorsOf(outs), []);
    assert.equal(part(outs, 'Sales invoices')?.created, 1);
    assert.equal(part(outs, 'Purchase bills')?.created, 1);
    assert.equal(part(outs, 'Payments received')?.created, 1);
    assert.equal(part(outs, 'Payments made')?.created, 1);
    const journals = part(outs, 'Journal entries')!;
    assert.equal(journals.created, 3, 'the contra, the rent paid in cash and the audit-fee journal');
    assert.doesNotMatch(journals.notes.join(' '), /could not be raised/);

    const inv = await f.trx.selectFrom('invoices as i').innerJoin('contacts as c', 'c.id', 'i.customer_id')
      .select(['i.id', 'i.number', 'i.status', 'i.subtotal', 'i.cgst', 'i.sgst', 'i.igst', 'i.total', 'i.supply_type', 'c.display_name'])
      .where('i.org_id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.deepEqual([inv.number, inv.display_name, inv.status, inv.supply_type], ['SB/0042', 'Sri Murugan Auto Stores', 'paid', 'intra']);
    assert.deepEqual([money(inv.subtotal), money(inv.cgst), money(inv.sgst), money(inv.igst), money(inv.total)], [10_000, 900, 900, 0, 11_800]);
    const line = await f.trx.selectFrom('invoice_lines as l').innerJoin('items as it', 'it.id', 'l.item_id')
      .select(['it.name', 'l.qty', 'l.rate', 'l.gst_rate_pct', 'l.hsn_sac']).where('l.invoice_id', '=', inv.id).executeTakeFirstOrThrow();
    assert.deepEqual([line.name, Number(line.qty), money(line.rate), Number(line.gst_rate_pct), line.hsn_sac], ['Clutch Plate Assembly', 10, 1_000, 18, '87089300']);
    const ein = await f.trx.selectFrom('einvoices').select('status').where('invoice_id', '=', inv.id).executeTakeFirstOrThrow();
    assert.equal(ein.status, 'not_applicable', 'never queued for the IRP from here');

    const bill = await f.trx.selectFrom('bills').select(['vendor_invoice_no', 'status', 'total', 'cgst']).where('org_id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.deepEqual([bill.vendor_invoice_no, bill.status, money(bill.total), money(bill.cgst)], ['AS/1187', 'paid', 5_900, 450]);

    const net = async (accountId: number) => Number((await sql<{ v: string }>`
      SELECT COALESCE(SUM(debit - credit), 0) AS v FROM journal_lines WHERE org_id = ${f.orgId} AND account_id = ${accountId}`.execute(f.trx)).rows[0].v);
    assert.equal(await net(f.acc[CODE.ITC_CGST]), 450);
    assert.equal(await net(f.acc[CODE.GST_CGST]), -900);
    assert.equal(await net(f.acc[CODE.AR]), 0, 'invoiced and received');
    assert.equal(await net(f.acc[CODE.AP]), 0, 'billed and paid');
    const bank = await f.trx.selectFrom('bank_accounts').select('ledger_account_id').where('org_id', '=', f.orgId).where('name', '=', 'Canara Bank - Current A/c').executeTakeFirstOrThrow();
    assert.equal(await net(bank.ledger_account_id), 11_800 - 5_000 - 5_900);
    assert.ok((await verifyLedgerBalances(f.trx, f.orgId)).balanced);

    // The same file again: nothing doubles.
    const again = await importTallyFileVouchers(f.trx, ctx(f), file.vouchers, file.masters);
    assert.deepEqual(again.map((o) => o.label), ['Journal entries from Tally']);
    assert.equal(again[0].created, 0);
    assert.equal(again[0].skipped, 7);
  });
});

test('vouchers alone: parties and stock items made, IGST, round off, TDS, cash sales, notes, and a voucher that fits nothing', async () => {
  await withFixture(async (f) => {
    await f.trx.insertInto('bank_accounts').values([
      { org_id: f.orgId, kind: 'bank', name: 'HDFC Current', ledger_account_id: f.acc[CODE.BANK_DEFAULT], opening_balance: '0.0000' },
      { org_id: f.orgId, kind: 'cash', name: 'Cash', ledger_account_id: f.acc[CODE.CASH], opening_balance: '0.0000' },
    ]).execute();
    const K = 'Kaveri Motors';
    const L = 'Lakshmi Auto Components';
    const xml = envelope([
      // An inter-state sale with a stock line, to a party the book has never seen; Tally registered its IRN.
      voucher({ guid: 's1', type: 'Sales', no: 'INV/001', date: '2026-06-01', party: K,
        head: `<PARTYGSTIN>${KAVERI_GSTIN}</PARTYGSTIN><PLACEOFSUPPLY>Karnataka</PLACEOFSUPPLY><IRN>irn-0001</IRN><IRNACKNO>1126</IRNACKNO><IRNACKDATE>20260601</IRNACKDATE>`,
        body: entry(K, 11_800, bills([['INV/001', 'New Ref', 11_800, 30]])) +
          stock('Alloy Wheel 15in', 4, 2_500, -10_000, 'Sales @ 18%', '<GSTHSNNAME>87087000</GSTHSNNAME>') + entry('IGST', -1_800) }),
      // A service sale under a ledger the chart lacks, rounded off to the rupee.
      voucher({ guid: 's2', type: 'Sales', no: 'INV/002', date: '2026-06-02', party: K,
        body: entry(K, 1_179) + entry('Service Charges', -999.5) + entry('IGST', -179.91) + entry('Round Off', 0.41) }),
      // Paid less 2% TDS, against INV/001.
      voucher({ guid: 'r1', type: 'Receipt', no: '1', date: '2026-06-20', party: K,
        body: entry('HDFC Current', 11_564) + entry('TDS Receivable', 236) + entry(K, -11_800, bills([['INV/001', 'Agst Ref', 11_800]])) }),
      // A purchase from a new supplier in the same state, rounded off.
      voucher({ guid: 'p1', type: 'Purchase', no: '7', date: '2026-06-05', party: L, head: '<REFERENCE>LAC/778</REFERENCE>',
        body: stock('Alloy Wheel 15in', 10, 1_500.03, 15_000.3, 'Purchase @ 18%') + entry('Input CGST', 1_350.03) + entry('Input SGST', 1_350.03) +
          entry('Round Off', -0.36) + entry(L, -17_700, bills([['LAC/778', 'New Ref', 17_700, 45]])) }),
      voucher({ guid: 'pay1', type: 'Payment', no: '3', date: '2026-06-25', party: L,
        body: entry(L, 17_700, bills([['LAC/778', 'Agst Ref', 17_700]])) + entry('HDFC Current', -17_700) }),
      // Sold for cash: an invoice to Cash Sales, received there and then.
      voucher({ guid: 's3', type: 'Sales', no: 'INV/003', date: '2026-06-10', party: 'Cash',
        body: entry('Cash', 590) + entry('Service Charges', -500) + entry('CGST', -45) + entry('SGST', -45) }),
      // Service charges credited back on INV/002.
      voucher({ guid: 'cn1', type: 'Credit Note', no: 'CN/1', date: '2026-06-15', party: K,
        body: entry('Service Charges', 100) + entry('IGST', 18) + entry(K, -118, bills([['INV/002', 'Agst Ref', 118]])) }),
      // One wheel sent back to the supplier.
      voucher({ guid: 'dn1', type: 'Debit Note', no: 'DN/1', date: '2026-06-18', party: L,
        body: entry(L, 1_770) + stock('Alloy Wheel 15in', 1, 1_500, -1_500, 'Purchase @ 18%') + entry('Input CGST', -135) + entry('Input SGST', -135) }),
      // Tax at 7%: no GST rate gives it, so it is a journal entry, and says why.
      voucher({ guid: 's4', type: 'Sales', no: 'INV/004', date: '2026-06-28', party: K,
        body: entry(K, 1_070) + entry('Service Charges', -1_000) + entry('IGST', -70) }),
    ]);
    const file = parseTallyFiles([xml]);
    const outs = await importTallyFileVouchers(f.trx, ctx(f), file.vouchers);
    assert.deepEqual(errorsOf(outs), []);
    assert.equal(part(outs, 'Sales invoices')?.created, 3);
    assert.equal(part(outs, 'Purchase bills')?.created, 1);
    assert.equal(part(outs, 'Credit notes')?.created, 1);
    assert.equal(part(outs, 'Vendor credits')?.created, 1);
    assert.equal(part(outs, 'Payments received')?.created, 1);
    assert.equal(part(outs, 'Payments made')?.created, 1);
    const journals = part(outs, 'Journal entries')!;
    assert.equal(journals.created, 1);
    assert.match(journals.notes.join('\n'), /INV\/004 of 2026-06-28: its tax \(₹70\.00\) does not match a GST rate/);

    // The customer, made from the voucher's GSTIN, in Karnataka.
    const kaveri = await f.trx.selectFrom('contacts').select(['id', 'kind', 'gstin', 'state_code']).where('org_id', '=', f.orgId).where('display_name', '=', K).executeTakeFirstOrThrow();
    assert.deepEqual([kaveri.kind, kaveri.gstin, kaveri.state_code], ['customer', KAVERI_GSTIN, '29']);
    const lakshmi = await f.trx.selectFrom('contacts').select(['id', 'kind', 'state_code']).where('org_id', '=', f.orgId).where('display_name', '=', L).executeTakeFirstOrThrow();
    assert.deepEqual([lakshmi.kind, lakshmi.state_code], ['vendor', '33']);
    const wheel = await f.trx.selectFrom('items').select(['hsn_sac', 'kind']).where('org_id', '=', f.orgId).where('name', '=', 'Alloy Wheel 15in').executeTakeFirstOrThrow();
    assert.deepEqual([wheel.hsn_sac, wheel.kind], ['87087000', 'goods']);
    const service = await f.trx.selectFrom('accounts').select('type').where('org_id', '=', f.orgId).where('name', '=', 'Service Charges').executeTakeFirstOrThrow();
    assert.equal(service.type, 'income', 'a ledger a sale credits is made an income head');

    const inv = async (no: string) => f.trx.selectFrom('invoices').select(['id', 'status', 'subtotal', 'cgst', 'sgst', 'igst', 'adjustment', 'total', 'place_of_supply', 'due_date', 'customer_id', 'amount_paid'])
      .where('org_id', '=', f.orgId).where('number', '=', no).executeTakeFirstOrThrow();
    const i1 = await inv('INV/001');
    assert.deepEqual([i1.status, money(i1.igst), money(i1.total), i1.place_of_supply, String(i1.due_date).slice(0, 10)], ['paid', 1_800, 11_800, '29', '2026-07-01']);
    const e1 = await f.trx.selectFrom('einvoices').select(['status', 'irn', 'ack_no']).where('invoice_id', '=', i1.id).executeTakeFirstOrThrow();
    assert.deepEqual([e1.status, e1.irn, e1.ack_no], ['submitted', 'irn-0001', '1126'], "Tally's IRN is kept");
    const i2 = await inv('INV/002');
    assert.deepEqual([money(i2.subtotal), money(i2.igst), money(i2.adjustment), money(i2.total)], [999.5, 179.91, -0.41, 1_179]);
    assert.equal(money(i2.amount_paid), 118, 'the credit note set against it');
    const i3 = await inv('INV/003');
    const cash = await f.trx.selectFrom('contacts').select('display_name').where('id', '=', i3.customer_id).executeTakeFirstOrThrow();
    assert.deepEqual([cash.display_name, i3.status, money(i3.cgst), money(i3.total)], ['Cash Sales', 'paid', 45, 590]);

    const receipt = await f.trx.selectFrom('payments').select(['amount', 'tds_amount', 'unapplied_amount']).where('org_id', '=', f.orgId)
      .where('kind', '=', 'received').where('contact_id', '=', kaveri.id).executeTakeFirstOrThrow();
    assert.deepEqual([money(receipt.amount), money(receipt.tds_amount), money(receipt.unapplied_amount)], [11_564, 236, 0]);

    const bill = await f.trx.selectFrom('bills').select(['vendor_invoice_no', 'status', 'subtotal', 'cgst', 'sgst', 'round_off', 'total', 'due_date']).where('org_id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.deepEqual([bill.vendor_invoice_no, bill.status, money(bill.subtotal), money(bill.total), String(bill.due_date).slice(0, 10)], ['LAC/778', 'paid', 15_000.3, 17_700, '2026-07-20']);
    assert.ok(Math.abs(money(bill.cgst) - 1_350.03) <= 0.01 && Math.abs(money(bill.sgst) - 1_350.03) <= 0.01);
    // Tally rounds each head (1,350.03 twice); 18% of 15,000.30 here is 2,700.05, so the paisa moves to the round off.
    assert.ok(Math.abs(money(bill.round_off) + 0.36) <= 0.02);

    const note = await f.trx.selectFrom('credit_notes').select(['number', 'igst', 'total', 'status']).where('org_id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.deepEqual([note.number, money(note.igst), money(note.total)], ['CN/1', 18, 118]);
    const credit = await f.trx.selectFrom('vendor_credits').select(['total']).where('org_id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.equal(money(credit.total), 1_770);

    // What each party owes is what Tally says: Kaveri 1,179 − 118 on INV/002, Lakshmi a credit of 1,770 to use.
    const owes = async (contactId: number, code: string) => Number((await sql<{ v: string }>`
      SELECT COALESCE(SUM(debit - credit), 0) AS v FROM journal_lines WHERE org_id = ${f.orgId} AND contact_id = ${contactId} AND account_id = ${f.acc[code]}`.execute(f.trx)).rows[0].v);
    assert.equal(await owes(kaveri.id, CODE.AR), 1_179 - 118 + 1_070);
    assert.equal(await owes(lakshmi.id, CODE.AP), 1_770);
    assert.ok((await verifyLedgerBalances(f.trx, f.orgId)).balanced);

    // Run again: nothing comes in twice.
    const again = await importTallyFileVouchers(f.trx, ctx(f), file.vouchers);
    assert.equal(again.length, 1);
    assert.equal(again[0].created, 0);
    assert.equal(again[0].skipped, 9);
  });
});

test('a bill whose TDS this book would work out differently is a journal entry, and says so', async () => {
  await withFixture(async (f) => {
    await f.trx.insertInto('contacts').values({ org_id: f.orgId, kind: 'vendor', display_name: 'Ravi Transport', state_code: '33', gst_treatment: 'unregistered' } as never).execute();
    await f.trx.insertInto('accounts').values({ org_id: f.orgId, code: '6640', name: 'Freight Inward', type: 'expense' }).execute();
    // 1% of a ₹5,000 bill: below 194C's single-bill threshold, so this book would deduct none.
    const xml = envelope([voucher({ guid: 'p1', type: 'Purchase', no: '9', date: '2026-06-05', party: 'Ravi Transport', head: '<REFERENCE>RT/55</REFERENCE>',
      body: entry('Freight Inward', 5_000) + entry('TDS on Contracts 194C', -50) + entry('Ravi Transport', -4_950) })]);
    const outs = await importTallyFileVouchers(f.trx, ctx(f), parseTallyFiles([xml]).vouchers);
    assert.deepEqual(errorsOf(outs), []);
    assert.equal(outs.length, 1);
    assert.equal(outs[0].created, 1);
    assert.match(outs[0].notes.join('\n'), /Purchase 9 of 2026-06-05: its TDS would be ₹0\.00 under 194C, not Tally's ₹50\.00/);
    assert.equal((await f.trx.selectFrom('bills').select('id').where('org_id', '=', f.orgId).execute()).length, 0, 'the bill was taken back');
    assert.ok((await verifyLedgerBalances(f.trx, f.orgId)).balanced);
  });
});

test('a book that blocks paying a bill one entered oneself still takes Tally\'s payment: it was made in Tally', async () => {
  await withFixture(async (f) => {
    const user = async (email: string) => Number((await f.trx.insertInto('users').values({
      org_id: f.orgId, name: email, email, password_hash: 'x', role: 'admin', is_active: 1,
    } as never).executeTakeFirstOrThrow()).insertId);
    const me = await user(`me-${f.orgId}@example.com`);
    await user(`other-${f.orgId}@example.com`);
    const controls = (await getPolicies(f.trx, f.orgId)).controls;
    await setPolicies(f.trx, f.orgId, me, { controls: { ...controls, segregation: 'block' } });
    const file = parseTallyFiles([tallySampleXml('2026-11-07')]);
    await importTally(f.trx, { ...ctx(f), userId: me }, file.masters);
    const outs = await importTallyFileVouchers(f.trx, { ...ctx(f), userId: me }, file.vouchers, file.masters);
    assert.deepEqual(errorsOf(outs), []);
    assert.equal(part(outs, 'Payments made')?.created, 1);
    const bill = await f.trx.selectFrom('bills').select(['status', 'created_by_user_id']).where('org_id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.deepEqual([bill.status, bill.created_by_user_id], ['paid', me]);
  });
});

test("a connected company's sales and receipts come in as invoices and payments, line by ledger", async () => {
  await withFixture(async (f) => {
    const connectorId = Number((await f.trx.insertInto('tally_connectors').values({ org_id: f.orgId, status: 'active' } as never).executeTakeFirstOrThrow()).insertId);
    const companyId = Number((await f.trx.insertInto('tally_companies').values({ org_id: f.orgId, connector_id: connectorId, guid: 'co-1', name: 'Old Books' } as never).executeTakeFirstOrThrow()).insertId);
    await f.trx.insertInto('tally_groups').values([
      { company_id: companyId, name: 'Sundry Debtors', parent: null, nature: 'assets' },
      { company_id: companyId, name: 'Bank Accounts', parent: null, nature: 'assets' },
      { company_id: companyId, name: 'Sales Accounts', parent: null, nature: 'income' },
      { company_id: companyId, name: 'Duties & Taxes', parent: null, nature: 'liabilities' },
    ] as never).execute();
    await f.trx.insertInto('tally_ledgers').values([
      { company_id: companyId, name: 'Sharma Traders', parent: 'Sundry Debtors' },
      { company_id: companyId, name: 'HDFC Current', parent: 'Bank Accounts' },
      { company_id: companyId, name: 'Sales', parent: 'Sales Accounts' },
      { company_id: companyId, name: 'Output CGST 9%', parent: 'Duties & Taxes', closing_paise: -100 },
      { company_id: companyId, name: 'Output SGST 9%', parent: 'Duties & Taxes', closing_paise: -100 },
    ] as never).execute();
    const customer = Number((await f.trx.insertInto('contacts').values({ org_id: f.orgId, kind: 'customer', display_name: 'Sharma Traders', state_code: '33', gst_treatment: 'unregistered' } as never).executeTakeFirstOrThrow()).insertId);
    await f.trx.insertInto('bank_accounts').values({ org_id: f.orgId, kind: 'bank', name: 'HDFC Current', ledger_account_id: f.acc[CODE.BANK_DEFAULT], opening_balance: '0.0000' }).execute();
    const add = async (guid: string, type: string, date: string, party: string, lines: [string, number, number][]) => {
      const id = Number((await f.trx.insertInto('tally_vouchers').values({
        company_id: companyId, guid, voucher_type: type, base_type: type, number: guid.toUpperCase(), date, party,
        amount_paise: lines.reduce((t, l) => t + l[1], 0),
      } as never).executeTakeFirstOrThrow()).insertId);
      await f.trx.insertInto('tally_voucher_entries').values(lines.map(([ledger, debit, credit], i) => ({
        voucher_id: id, company_id: companyId, line_no: i + 1, ledger, debit_paise: debit, credit_paise: credit,
      })) as never).execute();
    };
    await add('s-1', 'Sales', '2026-05-02', 'Sharma Traders', [['Sharma Traders', 11_800_00, 0], ['Sales', 0, 10_000_00], ['Output CGST 9%', 0, 900_00], ['Output SGST 9%', 0, 900_00]]);
    await add('r-1', 'Receipt', '2026-05-20', 'Sharma Traders', [['HDFC Current', 5_000_00, 0], ['Sharma Traders', 0, 5_000_00]]);

    const outs = await importTallyVouchers(f.trx, ctx(f), companyId);
    assert.deepEqual(errorsOf(outs), []);
    assert.equal(part(outs, 'Sales invoices')?.created, 1);
    assert.equal(part(outs, 'Payments received')?.created, 1);
    const inv = await f.trx.selectFrom('invoices').select(['number', 'status', 'cgst', 'total', 'amount_paid']).where('customer_id', '=', customer).executeTakeFirstOrThrow();
    assert.deepEqual([inv.number, inv.status, money(inv.cgst), money(inv.total), money(inv.amount_paid)], ['S-1', 'partially_paid', 900, 11_800, 5_000],
      'a receipt with no bill named settles the oldest invoice');

    // Asked for journal entries only, the same company comes across as before.
    const plain = await importTallyVouchers(f.trx, ctx(f), companyId, {}, { asDocuments: false });
    assert.equal(plain.length, 1);
    assert.equal(plain[0].skipped, 2, 'already in, as documents');
  });
});

test('vouchers alone, the independent check: Tally\'s Cash ledger, numbers met again, a renumbered invoice paid, a debit note on an asset, paise kept', async () => {
  await withFixture(async (f) => {
    // A book as made here: its till is "Cash in Hand", Tally's is "Cash".
    await f.trx.insertInto('bank_accounts').values([
      { org_id: f.orgId, kind: 'bank', name: 'HDFC Current', ledger_account_id: f.acc[CODE.BANK_DEFAULT], opening_balance: '0.0000' },
      { org_id: f.orgId, kind: 'cash', name: 'Cash in Hand', ledger_account_id: f.acc[CODE.CASH], opening_balance: '0.0000' },
    ]).execute();
    await f.trx.insertInto('accounts').values([
      { org_id: f.orgId, code: '1810', name: 'Office Equipment', type: 'asset' },
      { org_id: f.orgId, code: '6640', name: 'Freight Inward', type: 'expense' },
    ]).execute();
    // A maker-checker rule on credit notes here: one issued in Tally was approved there, and is not held.
    await f.trx.insertInto('approval_rules').values({ org_id: f.orgId, document_type: 'credit_note', threshold_amount: '50.0000', approver_role: 'admin', is_active: 1 } as never).execute();
    const K = 'Kaveri Motors';
    const L = 'Lakshmi Auto Components';
    const LONG = 'RIPL/2026-27/00001'; // 18 characters: not a GST invoice number
    const xml = envelope([
      voucher({ guid: 'c1', type: 'Sales', no: '1', date: '2026-06-01', party: 'Cash',
        body: entry('Cash', 590) + entry('Service Charges', -500) + entry('CGST', -45) + entry('SGST', -45) }),
      voucher({ guid: 's2', type: 'Sales', no: LONG, date: '2026-06-02', party: K,
        body: entry(K, 1_180, bills([[LONG, 'New Ref', 1_180]])) + entry('Service Charges', -1_000) + entry('CGST', -90) + entry('SGST', -90) }),
      // Two credit-note types, each numbered from 1; and one in paise.
      voucher({ guid: 'n1', type: 'Credit Note', no: '1', date: '2026-06-15', party: K,
        body: entry('Service Charges', 100) + entry('CGST', 9) + entry('SGST', 9) + entry(K, -118) }),
      voucher({ guid: 'n2', type: 'Credit Note', no: '1', date: '2026-06-20', party: K,
        body: entry('Service Charges', 50) + entry('CGST', 4.5) + entry('SGST', 4.5) + entry(K, -59) }),
      voucher({ guid: 'n3', type: 'Credit Note', no: '2', date: '2026-06-21', party: K,
        body: entry('Service Charges', 100.4) + entry('CGST', 9.04) + entry('SGST', 9.04) + entry(K, -118.48) }),
      // A supplier's number used twice: the same bill again, and a new year's bill 12.
      voucher({ guid: 'p1', type: 'Purchase', no: '12', date: '2026-06-05', party: L,
        body: entry('Purchase @ 18%', 500) + entry('Input CGST', 45) + entry('Input SGST', 45) + entry(L, -590) }),
      voucher({ guid: 'p1-again', type: 'Purchase', no: '12', date: '2026-06-05', party: L,
        body: entry('Purchase @ 18%', 500) + entry('Input CGST', 45) + entry('Input SGST', 45) + entry(L, -590) }),
      voucher({ guid: 'p2', type: 'Purchase', no: '12', date: '2026-07-25', party: L,
        body: entry('Purchase @ 18%', 1_000) + entry('Input CGST', 90) + entry('Input SGST', 90) + entry(L, -1_180) }),
      // "Accessories" has cess in it, and is not cess.
      voucher({ guid: 'p3', type: 'Purchase', no: '13', date: '2026-06-07', party: L,
        body: entry('Computer Accessories', 1_000) + entry('Input CGST', 90) + entry('Input SGST', 90) + entry(L, -1_180) }),
      // Debit notes: one takes back an asset (a journal entry), one a freight cost (a vendor credit, said so).
      voucher({ guid: 'd1', type: 'Debit Note', no: 'DN/1', date: '2026-06-18', party: L,
        body: entry(L, 1_180) + entry('Office Equipment', -1_000) + entry('Input CGST', -90) + entry('Input SGST', -90) }),
      voucher({ guid: 'd2', type: 'Debit Note', no: 'DN/2', date: '2026-06-19', party: L,
        body: entry(L, 118) + entry('Freight Inward', -100) + entry('Input CGST', -9) + entry('Input SGST', -9) }),
    ]);
    const outs = await importTallyFileVouchers(f.trx, ctx(f), parseTallyFiles([xml]).vouchers);
    assert.deepEqual(errorsOf(outs), []);
    assert.equal(part(outs, 'Sales invoices')?.created, 2);
    assert.equal(part(outs, 'Credit notes')?.created, 3, 'a number met again is given the next one, not the end of the import');
    assert.equal(part(outs, 'Purchase bills')?.created, 2);
    assert.equal(part(outs, 'Vendor credits')?.created, 1);
    const journals = part(outs, 'Journal entries')!;
    assert.equal(journals.created, 2, "the new year's bill 12 and the debit note on the asset");
    const said = outs.flatMap((o) => o.notes).join('\n');
    assert.match(said, /Purchase 12 of 2026-07-25: the supplier's bill number 12 is already on another of their bills here/);
    assert.match(said, /DN\/1 of 2026-06-18: it credits Office Equipment \(asset\)/);
    assert.match(said, /so they were left out: Purchase 12 of 2026-06-05 \(bill 12 is already in your books as /);
    assert.match(said, /Tally credited Freight Inward; the vendor credit takes it back out of Purchases/);
    assert.match(said, /Tally's number 1 is already used here, so it was given the next number/);
    assert.match(said, /Not in your books, so made from the vouchers: customers Kaveri Motors; suppliers Lakshmi Auto Components; expense heads Purchase @ 18%, Computer Accessories; income heads Service Charges/);

    // Tally's Cash is the till: a cash sale, and no customer called Cash.
    assert.equal((await f.trx.selectFrom('contacts').select('id').where('org_id', '=', f.orgId).where('display_name', '=', 'Cash').execute()).length, 0);
    const sale = await f.trx.selectFrom('invoices as i').innerJoin('contacts as c', 'c.id', 'i.customer_id').select(['c.display_name', 'i.status'])
      .where('i.org_id', '=', f.orgId).where('i.total', '=', '590.0000').executeTakeFirstOrThrow();
    assert.deepEqual([sale.display_name, sale.status], ['Cash Sales', 'paid']);

    const accessories = await f.trx.selectFrom('accounts').select('type').where('org_id', '=', f.orgId).where('name', '=', 'Computer Accessories').executeTakeFirstOrThrow();
    assert.equal(accessories.type, 'expense');
    const net = async (code: string) => Number((await sql<{ v: string }>`
      SELECT COALESCE(SUM(debit - credit), 0) AS v FROM journal_lines WHERE org_id = ${f.orgId} AND account_id = ${f.acc[code]}`.execute(f.trx)).rows[0].v);
    assert.equal(await net(CODE.ITC_CESS), 0, 'nothing went to input cess');

    const notes = await f.trx.selectFrom('credit_notes').select(['number', 'total', 'notes']).where('org_id', '=', f.orgId).orderBy('id').execute();
    assert.deepEqual(notes.map((n) => money(n.total)), [118, 59, 118.48], 'kept to the paisa');
    assert.equal(notes[0].number, '1');
    assert.notEqual(notes[1].number, '1');
    const equipment = Number((await sql<{ v: string }>`
      SELECT COALESCE(SUM(debit - credit), 0) AS v FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
       WHERE jl.org_id = ${f.orgId} AND a.name = 'Office Equipment'`.execute(f.trx)).rows[0].v);
    assert.equal(equipment, -1_000, 'the asset came down, as in Tally');

    // The renumbered invoice, paid in a later upload against Tally's number.
    const renumbered = await f.trx.selectFrom('invoices').select(['id', 'number', 'status']).where('org_id', '=', f.orgId).where('total', '=', '1180.0000').executeTakeFirstOrThrow();
    assert.notEqual(renumbered.number, LONG);
    const receipt = envelope([voucher({ guid: 'r1', type: 'Receipt', no: '1', date: '2026-06-30', party: K,
      body: entry('HDFC Current', 1_180) + entry(K, -1_180, bills([[LONG, 'Agst Ref', 1_180]])) })]);
    const paid = await importTallyFileVouchers(f.trx, ctx(f), parseTallyFiles([receipt]).vouchers);
    assert.deepEqual(errorsOf(paid), []);
    assert.equal(part(paid, 'Payments received')?.created, 1);
    const after = await f.trx.selectFrom('invoices').select('status').where('id', '=', renumbered.id).executeTakeFirstOrThrow();
    assert.equal(after.status, 'paid');
    assert.ok((await verifyLedgerBalances(f.trx, f.orgId)).balanced);
  });
});

test('a reference that names nothing here settles the oldest the party owes, as Tally\'s balance has it', async () => {
  await withFixture(async (f) => {
    await f.trx.insertInto('bank_accounts').values({ org_id: f.orgId, kind: 'bank', name: 'HDFC Current', ledger_account_id: f.acc[CODE.BANK_DEFAULT], opening_balance: '0.0000' }).execute();
    const K = 'Kaveri Motors';
    const xml = envelope([
      voucher({ guid: 's1', type: 'Sales', no: 'A1', date: '2026-06-01', party: K,
        body: entry(K, 1_180) + entry('Service Charges', -1_000) + entry('CGST', -90) + entry('SGST', -90) }),
      voucher({ guid: 'r1', type: 'Receipt', no: '1', date: '2026-06-30', party: K,
        body: entry('HDFC Current', 1_000) + entry(K, -1_000, bills([['OLD/77', 'Agst Ref', 1_000]])) }),
    ]);
    const outs = await importTallyFileVouchers(f.trx, ctx(f), parseTallyFiles([xml]).vouchers);
    assert.deepEqual(errorsOf(outs), []);
    const inv = await f.trx.selectFrom('invoices').select(['status', 'amount_paid']).where('org_id', '=', f.orgId).where('number', '=', 'A1').executeTakeFirstOrThrow();
    assert.deepEqual([inv.status, money(inv.amount_paid)], ['partially_paid', 1_000]);
  });
});

// ── HSN and SAC codes, wherever Tally keeps them ──────────────────────────────
/** GST rate details as TallyPrime writes them: CGST and SGST half each, IGST whole, cess. */
const rateDetails = (rate: number) => [['CGST', rate / 2], ['SGST/UTGST', rate / 2], ['IGST', rate], ['Cess', 0]]
  .map(([h, r]) => `<RATEDETAILS.LIST><GSTRATEDUTYHEAD>${h}</GSTRATEDUTYHEAD><GSTRATEVALUATIONTYPE>Based on Value</GSTRATEVALUATIONTYPE><GSTRATE> ${r}</GSTRATE></RATEDETAILS.LIST>`).join('');
/** TallyPrime 3's HSN/SAC Details, from a date. */
const hsnDetails = (from: string, code: string) =>
  `<HSNDETAILS.LIST><APPLICABLEFROM>${from.replace(/-/g, '')}</APPLICABLEFROM><HSNCODE>${code}</HSNCODE><SRCOFHSNDETAILS>Specify Details Here</SRCOFHSNDETAILS></HSNDETAILS.LIST>`;
/** GST Details from a date; Tally.ERP 9 and the first TallyPrime releases keep the HSN in them too. */
const gstDetails = (from: string, rate: number, code = '') =>
  `<GSTDETAILS.LIST><APPLICABLEFROM>${from.replace(/-/g, '')}</APPLICABLEFROM>${code ? `<HSNCODE>${code}</HSNCODE>` : ''}<TAXABILITY>Taxable</TAXABILITY>` +
  `<STATEWISEDETAILS.LIST><STATENAME>&#4; Any</STATENAME>${rateDetails(rate)}</STATEWISEDETAILS.LIST></GSTDETAILS.LIST>`;
const master = (kind: 'GROUP' | 'LEDGER' | 'STOCKGROUP' | 'STOCKITEM', name: string, parent: string, extra = '') =>
  `<TALLYMESSAGE><${kind} NAME="${esc(name)}"><PARENT>${esc(parent)}</PARENT>${extra}</${kind}></TALLYMESSAGE>`;
/** A sales or purchase ledger's line on an accounting invoice, with the HSN/SAC (and rate) TallyPrime writes on it. */
const codedEntry = (ledger: string, rupees: number, hsn: string, rate?: number) =>
  `<ALLLEDGERENTRIES.LIST><GSTHSNNAME>${hsn}</GSTHSNNAME><GSTHSNDESCRIPTION>Services</GSTHSNDESCRIPTION><LEDGERNAME>${esc(ledger)}</LEDGERNAME>` +
  `<AMOUNT>${amt(rupees)}</AMOUNT>${rate ? rateDetails(rate) : ''}</ALLLEDGERENTRIES.LIST>`;

/** A company's masters: HSN/SAC on a group, on ledgers (by date), and on a stock group. */
const HSN_MASTERS = envelope([
  master('GROUP', 'Service Income', 'Sales Accounts', hsnDetails('2025-04-01', '998714') + gstDetails('2025-04-01', 18)),
  master('LEDGER', 'Repair Charges', 'Service Income'),
  // The code changed on 1 April 2026; a voucher takes the one in force on its date.
  master('LEDGER', 'Consulting Fees', 'Sales Accounts', gstDetails('2017-07-01', 18, '998311') + gstDetails('2026-04-01', 18, '998312')),
  master('LEDGER', 'AMC Charges', 'Sales Accounts', hsnDetails('2025-04-01', '9987 13')),
  master('LEDGER', 'Misc Income', 'Indirect Incomes'),
  master('LEDGER', 'Kaveri Motors', 'Sundry Debtors'),
  master('STOCKGROUP', 'Brake Parts', 'Spares', gstDetails('2025-04-01', 18, '87083000')),
  master('STOCKGROUP', 'Spares', ''),
  master('STOCKITEM', 'Brake Pad Set', 'Brake Parts', '<BASEUNITS>Nos</BASEUNITS>'),
]);

test('HSN and SAC codes read from wherever Tally keeps them: the voucher line, the ledger by date, its group, the stock group; and from JSON alike', () => {
  const file = parseTallyFiles([HSN_MASTERS, envelope([voucher({
    guid: 'h1', type: 'Sales', no: 'S/1', date: '2026-06-01', party: 'Kaveri Motors',
    body: entry('Kaveri Motors', 1_770) + codedEntry('Repair Charges', -1_000, '9987 19', 18) + codedEntry('Repair Charges', -500, 'Not Applicable') +
      entry('CGST', -135) + entry('SGST', -135),
  })])]);
  const { masters } = file;
  assert.deepEqual(masters.groupGst?.get('Service Income'), [
    { from: '2025-04-01', hsn: '998714', gstRatePct: null }, { from: '2025-04-01', hsn: null, gstRatePct: 18 },
  ]);
  const led = (n: string) => masters.ledgers.find((l) => l.name === n)!;
  assert.equal(led('Repair Charges').gst, undefined, 'none of its own: its group says');
  assert.deepEqual(gstDetailOn(led('Consulting Fees').gst, '2026-03-31'), { hsn: '998311', gstRatePct: 18 });
  assert.deepEqual(gstDetailOn(led('Consulting Fees').gst, '2026-06-01'), { hsn: '998312', gstRatePct: 18 });
  assert.deepEqual(gstDetailOn(led('AMC Charges').gst, '2026-06-01'), { hsn: '998713', gstRatePct: null });
  const pad = masters.stockItems.find((s) => s.name === 'Brake Pad Set')!;
  assert.deepEqual([pad.hsn, pad.gstRatePct, pad.parent], ['87083000', 18, 'Brake Parts'], 'from its stock group');
  // The voucher's own line names its code and rate; a line naming "Not Applicable" names none.
  assert.deepEqual(file.vouchers[0].ledgerTax, [{ ledger: 'Repair Charges', hsn: '998719', gstRatePct: 18, amountPaise: -1_000_00 }]);

  // TallyPrime's JSON export is the same objects in lower case, lists as arrays.
  const json = JSON.stringify({ tallymessage: [
    { metadata: { type: 'Group', name: 'Service Income' }, parent: 'Sales Accounts', hsndetails: [{ applicablefrom: '20250401', hsncode: '998714' }] },
    { metadata: { type: 'Ledger', name: 'Repair Charges' }, parent: 'Service Income' },
    { metadata: { type: 'Voucher', vchtype: 'Sales', remoteid: 'j1' }, date: '20260601', vouchertypename: 'Sales', vouchernumber: 'S/2', partyledgername: 'Kaveri Motors',
      allledgerentries: [
        { ledgername: 'Kaveri Motors', amount: '-1180.00' },
        { ledgername: 'Repair Charges', gsthsnname: '998714', amount: '1000.00', ratedetails: [{ gstratedutyhead: 'IGST', gstrate: '18' }] },
        { ledgername: 'IGST', amount: '180.00' },
      ] },
  ] });
  const fromJson = parseTallyFiles([tallyJsonToXml(json)]);
  assert.deepEqual(fromJson.masters.groupGst?.get('Service Income'), [{ from: '2025-04-01', hsn: '998714', gstRatePct: null }]);
  assert.deepEqual(fromJson.vouchers[0].ledgerTax, [{ ledger: 'Repair Charges', hsn: '998714', gstRatePct: 18, amountPaise: -1_000_00 }]);
});

test('a book that asks for an HSN on every line: Tally\'s ledger-only notes and invoices come in as documents with Tally\'s codes', async () => {
  await withFixture(async (f) => {
    const me = null;
    await setPolicies(f.trx, f.orgId, me, { hsn: { digits: 6 } });
    const K = 'Kaveri Motors';
    const file = parseTallyFiles([HSN_MASTERS, envelope([
      // The group's SAC, on a sale under a ledger with none of its own.
      voucher({ guid: 's1', type: 'Sales', no: 'R/1', date: '2026-06-01', party: K,
        body: entry(K, 5_900, bills([['R/1', 'New Ref', 5_900]])) + entry('Repair Charges', -5_000) + entry('CGST', -450) + entry('SGST', -450) }),
      // One ledger entered twice under two codes: two lines, each with its own.
      voucher({ guid: 's2', type: 'Sales', no: 'R/2', date: '2026-06-02', party: K,
        body: entry(K, 1_770) + codedEntry('Repair Charges', -1_000, '998714') + codedEntry('Repair Charges', -500, '998729') + entry('CGST', -135) + entry('SGST', -135) }),
      // Credit notes with no stock line: the group's code, the ledger's code in force on the date, the line's own over the ledger's.
      voucher({ guid: 'c1', type: 'Credit Note', no: 'CN/1', date: '2026-06-10', party: K,
        body: entry('Repair Charges', 1_000) + entry('CGST', 90) + entry('SGST', 90) + entry(K, -1_180, bills([['R/1', 'Agst Ref', 1_180]])) }),
      voucher({ guid: 'c2', type: 'Credit Note', no: 'CN/2', date: '2026-06-11', party: K,
        body: entry('Consulting Fees', 500) + entry('CGST', 45) + entry('SGST', 45) + entry(K, -590) }),
      voucher({ guid: 'c3', type: 'Credit Note', no: 'CN/3', date: '2026-06-12', party: K,
        body: codedEntry('AMC Charges', 200, '998719') + entry('CGST', 18) + entry('SGST', 18) + entry(K, -236) }),
      // A ledger with no code anywhere: still a journal entry in this book, and the reason says where Tally was looked in.
      voucher({ guid: 'c4', type: 'Credit Note', no: 'CN/4', date: '2026-06-13', party: K,
        body: entry('Misc Income', 100) + entry('CGST', 9) + entry('SGST', 9) + entry(K, -118) }),
      // A four-digit code where this book prints six: the invoice comes in without it, as before codes were read, and says so.
      voucher({ guid: 's3', type: 'Sales', no: 'R/3', date: '2026-06-14', party: K,
        body: entry(K, 1_180) + codedEntry('Repair Charges', -1_000, '9987') + entry('CGST', -90) + entry('SGST', -90) }),
    ])]);
    assert.deepEqual(errorsOf(await importTally(f.trx, ctx(f), file.masters)), []);
    const outs = await importTallyFileVouchers(f.trx, ctx(f), file.vouchers, file.masters);
    assert.deepEqual(errorsOf(outs), []);
    assert.equal(part(outs, 'Sales invoices')?.created, 3);
    assert.equal(part(outs, 'Credit notes')?.created, 3);
    const journals = part(outs, 'Journal entries')!;
    assert.equal(journals.created, 1);
    assert.match(journals.notes.join('\n'), /CN\/4 of 2026-06-13: .*no HSN or SAC code.*Tally's file gives none for it/);
    assert.match(part(outs, 'Sales invoices')!.notes.join('\n'),
      /R\/3 of 2026-06-14: the HSN\/SAC 9987 Tally gives the Repair Charges ledger was left off \(9987 has 4 digits; your settings print SAC with 6/);

    const invLines = async (number: string) => (await f.trx.selectFrom('invoice_lines as l').innerJoin('invoices as i', 'i.id', 'l.invoice_id')
      .select(['l.hsn_sac', 'l.taxable', 'l.gst_rate_pct']).where('i.org_id', '=', f.orgId).where('i.number', '=', number).orderBy('l.line_no').execute())
      .map((l) => [l.hsn_sac, money(l.taxable), Number(l.gst_rate_pct)]);
    assert.deepEqual(await invLines('R/1'), [['998714', 5_000, 18]]);
    assert.deepEqual(await invLines('R/2'), [['998714', 1_000, 18], ['998729', 500, 18]]);
    assert.deepEqual(await invLines('R/3'), [[null, 1_000, 18]]);
    const noteLines = async (number: string) => (await f.trx.selectFrom('credit_note_lines as l').innerJoin('credit_notes as n', 'n.id', 'l.credit_note_id')
      .select(['l.hsn_sac', 'l.taxable']).where('n.org_id', '=', f.orgId).where('n.number', '=', number).execute())
      .map((l) => [l.hsn_sac, money(l.taxable)]);
    assert.deepEqual(await noteLines('CN/1'), [['998714', 1_000]]);
    assert.deepEqual(await noteLines('CN/2'), [['998312', 500]]);
    assert.deepEqual(await noteLines('CN/3'), [['998719', 200]]);
    // Each code is on the book's list, as one typed into an item would be.
    const listed = (await f.trx.selectFrom('hsn_codes').select('code').where('org_id', '=', f.orgId).execute()).map((h) => h.code).sort();
    // The masters import gave the stock item its stock group's code too.
    assert.deepEqual(listed, ['87083000', '998312', '998714', '998719', '998729']);
    const pad = await f.trx.selectFrom('items').select('hsn_sac').where('org_id', '=', f.orgId).where('name', '=', 'Brake Pad Set').executeTakeFirstOrThrow();
    assert.equal(pad.hsn_sac, '87083000');
    assert.ok((await verifyLedgerBalances(f.trx, f.orgId)).balanced);
  });
});

test('masters one day, vouchers alone the next: the codes the masters gave the ledgers are kept for them', async () => {
  await withFixture(async (f) => {
    await setPolicies(f.trx, f.orgId, null, { hsn: { digits: 6 } });
    const K = 'Kaveri Motors';
    const masters = await importTally(f.trx, ctx(f), parseTallyFiles([HSN_MASTERS]).masters);
    assert.deepEqual(errorsOf(masters), []);
    assert.match(masters.flatMap((o) => o.notes).join('\n'), /3 ledgers have an HSN\/SAC or GST rate in Tally/);
    // A Day Book from Tally.ERP 9: no code on its lines, and no masters with it.
    const dayBook = (guid: string, no: string, date: string, ledger: string) => envelope([voucher({ guid, type: 'Credit Note', no, date, party: K,
      body: entry(ledger, 1_000) + entry('CGST', 90) + entry('SGST', 90) + entry(K, -1_180) })]);
    const first = await importTallyFileVouchers(f.trx, ctx(f), parseTallyFiles([dayBook('d1', 'CN/1', '2026-06-01', 'Repair Charges')]).vouchers);
    assert.deepEqual(errorsOf(first), []);
    assert.equal(part(first, 'Credit notes')?.created, 1);
    const second = await importTallyFileVouchers(f.trx, ctx(f), parseTallyFiles([dayBook('d2', 'CN/2', '2026-06-01', 'Consulting Fees')]).vouchers);
    assert.equal(part(second, 'Credit notes')?.created, 1);
    const codes = await f.trx.selectFrom('credit_note_lines as l').innerJoin('credit_notes as n', 'n.id', 'l.credit_note_id')
      .select(['n.number', 'l.hsn_sac']).where('n.org_id', '=', f.orgId).orderBy('n.number').execute();
    assert.deepEqual(codes.map((c) => [c.number, c.hsn_sac]), [['CN/1', '998714'], ['CN/2', '998312']], 'the group\'s; the ledger\'s in force on the date');

    // The masters again, Tally having cleared the ledger's code: what was kept goes, and the next note has none to take.
    await importTally(f.trx, ctx(f), parseTallyFiles([envelope([master('LEDGER', 'Consulting Fees', 'Sales Accounts', '<GSTDETAILS.LIST><APPLICABLEFROM>20170701</APPLICABLEFROM></GSTDETAILS.LIST>')])]).masters);
    const kept = async () => (await f.trx.selectFrom('tally_ledger_gst').select('ledger_name').where('org_id', '=', f.orgId).execute()).map((r) => r.ledger_name).sort();
    assert.deepEqual(await kept(), ['amc charges', 'repair charges']);
    const third = await importTallyFileVouchers(f.trx, ctx(f), parseTallyFiles([dayBook('d3', 'CN/3', '2026-06-02', 'Consulting Fees')]).vouchers);
    assert.match(part(third, 'Journal entries')!.notes.join('\n'), /CN\/3 .*no HSN or SAC code/);

    // A file of one ledger, with no groups in it: its group's code, kept before, stays.
    await importTally(f.trx, ctx(f), parseTallyFiles([envelope([master('LEDGER', 'Repair Charges', 'Service Income', '<GSTDETAILS.LIST></GSTDETAILS.LIST>')])]).masters);
    // The connector's mirror and a Trial Balance say nothing of GST: nothing kept changes.
    await importTally(f.trx, ctx(f), { groups: new Map([['Service Income', 'Sales Accounts']]), ledgers: [{ name: 'Repair Charges', parent: 'Service Income', balancePaise: 0, gstin: null, pan: null, stateName: null, email: null, phone: null, address: null, pincode: null, creditDays: null, bills: [] }], stockItems: [] });
    assert.deepEqual(await kept(), ['amc charges', 'repair charges']);
    const fourth = await importTallyFileVouchers(f.trx, ctx(f), parseTallyFiles([dayBook('d4', 'CN/5', '2026-06-03', 'Repair Charges')]).vouchers);
    assert.equal(part(fourth, 'Credit notes')?.created, 1);
  });
});

test('exempt in Tally stops a group\'s rate; a code that starts after the voucher leaves the group\'s in force', () => {
  const file = parseTallyFiles([envelope([
    master('GROUP', 'Store Sales', 'Sales Accounts', gstDetails('2017-07-01', 18, '998599')),
    master('LEDGER', 'Exempt Sales', 'Store Sales', '<GSTDETAILS.LIST><APPLICABLEFROM>20170701</APPLICABLEFROM><TAXABILITY>Exempt</TAXABILITY></GSTDETAILS.LIST>'),
    master('LEDGER', 'New Line Sales', 'Store Sales', hsnDetails('2026-04-01', '998600')),
    master('STOCKGROUP', 'Groceries', '', gstDetails('2017-07-01', 18, '19059090')),
    master('STOCKITEM', 'Milk 500ml', 'Groceries', '<GSTDETAILS.LIST><APPLICABLEFROM>20170701</APPLICABLEFROM><TAXABILITY>Nil Rated</TAXABILITY></GSTDETAILS.LIST>'),
  ])]);
  const { masters } = file;
  const chainOf = (n: string) => ledgerGstChain(masters, masters.ledgers.find((l) => l.name === n)!);
  assert.deepEqual(gstOnChain(chainOf('Exempt Sales'), '2026-06-01'), { hsn: '998599', gstRatePct: 0, rateInherited: false });
  assert.deepEqual(gstOnChain(chainOf('New Line Sales'), '2025-06-01'), { hsn: '998599', gstRatePct: 18, rateInherited: true }, 'its own code starts later');
  assert.deepEqual(gstOnChain(chainOf('New Line Sales'), '2026-06-01'), { hsn: '998600', gstRatePct: 18, rateInherited: true });
  const milk = masters.stockItems[0];
  assert.deepEqual([milk.hsn, milk.gstRatePct, milk.hsnInherited], ['19059090', 0, true], 'nil rated: 0, not the group\'s 18');
});

test('a stock group\'s rate is a first guess: when the voucher\'s tax says otherwise, the rest is worked out', async () => {
  await withFixture(async (f) => {
    const file = parseTallyFiles([HSN_MASTERS, envelope([
      master('STOCKITEM', 'Wiper Blade', 'Brake Parts', gstDetails('2025-04-01', 5, '85124000')),
      voucher({ guid: 'w1', type: 'Sales', no: 'W/1', date: '2026-06-01', party: 'Kaveri Motors',
        body: entry('Kaveri Motors', 2_330) + stock('Brake Pad Set', 2, 500, -1_000, 'Sales') + stock('Wiper Blade', 4, 250, -1_000, 'Sales') +
          entry('CGST', -165) + entry('SGST', -165) }),
    ])]);
    const outs = await importTallyFileVouchers(f.trx, ctx(f), file.vouchers, file.masters);
    assert.deepEqual(errorsOf(outs), []);
    assert.equal(part(outs, 'Sales invoices')?.created, 1, part(outs, 'Journal entries')?.notes.join(' '));
    const rates = await f.trx.selectFrom('invoice_lines').select(['description', 'gst_rate_pct', 'hsn_sac']).where('org_id', '=', f.orgId).orderBy('line_no').execute();
    assert.deepEqual(rates.map((r) => [r.description, Number(r.gst_rate_pct), r.hsn_sac]), [['Brake Pad Set', 28, '87083000'], ['Wiper Blade', 5, '85124000']]);
  });
});

test('a code a stock item takes from its stock group, too short for this book, is left off and the masters still come in', async () => {
  await withFixture(async (f) => {
    await setPolicies(f.trx, f.orgId, null, { hsn: { digits: 6 } });
    const outs = await importTally(f.trx, ctx(f), parseTallyFiles([envelope([
      master('STOCKGROUP', 'Spares', '', gstDetails('2025-04-01', 18, '8708')),
      master('STOCKITEM', 'Brake Pad', 'Spares', '<BASEUNITS>Nos</BASEUNITS>'),
      master('STOCKITEM', 'Clutch Plate', 'Spares', gstDetails('2025-04-01', 18, '87089300') + '<BASEUNITS>Nos</BASEUNITS>'),
    ])]).masters);
    assert.deepEqual(errorsOf(outs), []);
    assert.match(outs.flatMap((o) => o.notes).join('\n'), /1 stock item came in without the HSN its stock group gives in Tally.*Brake Pad \(8708\)/);
    const items = await f.trx.selectFrom('items').select(['name', 'hsn_sac']).where('org_id', '=', f.orgId).orderBy('name').execute();
    assert.deepEqual(items.map((i) => [i.name, i.hsn_sac]), [['Brake Pad', null], ['Clutch Plate', '87089300']]);
  });
});

test('a stock line with no code, for an item this book holds without one, takes the code of Tally\'s stock group', async () => {
  await withFixture(async (f) => {
    await f.trx.insertInto('items').values({ org_id: f.orgId, kind: 'goods', name: 'Brake Pad Set', uqc: 'NOS', gst_rate_pct: '18.00', hsn_sac: null } as never).execute();
    const file = parseTallyFiles([HSN_MASTERS, envelope([voucher({ guid: 'b1', type: 'Sales', no: 'B/1', date: '2026-06-01', party: 'Kaveri Motors',
      body: entry('Kaveri Motors', 1_180) + stock('Brake Pad Set', 2, 500, -1_000, 'Sales') + entry('CGST', -90) + entry('SGST', -90) })])]);
    const outs = await importTallyFileVouchers(f.trx, ctx(f), file.vouchers, file.masters);
    assert.deepEqual(errorsOf(outs), []);
    assert.equal(part(outs, 'Sales invoices')?.created, 1);
    const line = await f.trx.selectFrom('invoice_lines').select('hsn_sac').where('org_id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.equal(line.hsn_sac, '87083000');
  });
});

test('purchases and debit notes carry Tally\'s codes as sales do: bills, debit notes to a supplier and to a customer, stock lines; and kept codes for a later Day Book', async () => {
  await withFixture(async (f) => {
    await setPolicies(f.trx, f.orgId, null, { hsn: { digits: 6 } });
    const K = 'Kaveri Motors';
    const L = 'Lakshmi Auto Components';
    const file = parseTallyFiles([HSN_MASTERS, envelope([
      master('GROUP', 'Workshop Costs', 'Purchase Accounts', hsnDetails('2025-04-01', '998729') + gstDetails('2025-04-01', 18)),
      master('LEDGER', 'Outsourced Repairs', 'Workshop Costs'),
      master('LEDGER', 'Freight Inward', 'Direct Expenses', gstDetails('2017-07-01', 12, '996511')),
      master('LEDGER', 'Purchase @ 18%', 'Purchase Accounts'),
      master('LEDGER', L, 'Sundry Creditors'),
      // A purchase with no stock line: its ledger's group's SAC.
      voucher({ guid: 'p1', type: 'Purchase', no: '1', date: '2026-06-01', party: L, head: '<REFERENCE>LB/1</REFERENCE>',
        body: entry('Outsourced Repairs', 2_000) + entry('Input CGST', 180) + entry('Input SGST', 180) + entry(L, -2_360, bills([['LB/1', 'New Ref', 2_360]])) }),
      // Two ledgers at two rates: the ledger's own code and rate, and the line's own code over the group's.
      voucher({ guid: 'p2', type: 'Purchase', no: '2', date: '2026-06-02', party: L, head: '<REFERENCE>LB/2</REFERENCE>',
        body: entry('Freight Inward', 1_000) + codedEntry('Outsourced Repairs', 500, '998719', 18) + entry('Input CGST', 105) + entry('Input SGST', 105) + entry(L, -1_710) }),
      // Goods bought: the stock group's code.
      voucher({ guid: 'p3', type: 'Purchase', no: '3', date: '2026-06-03', party: L, head: '<REFERENCE>LB/3</REFERENCE>',
        body: stock('Brake Pad Set', 4, 500, 2_000, 'Purchase @ 18%') + entry('Input CGST', 180) + entry('Input SGST', 180) + entry(L, -2_360) }),
      // A debit note to the supplier with no stock line, at two rates: a vendor credit, line by line, each with its code.
      voucher({ guid: 'd1', type: 'Debit Note', no: 'DN/1', date: '2026-06-10', party: L,
        body: entry(L, 1_740) + entry('Freight Inward', -500) + entry('Outsourced Repairs', -1_000) + entry('Input CGST', -120) + entry('Input SGST', -120) }),
      // Goods sent back to the supplier.
      voucher({ guid: 'd2', type: 'Debit Note', no: 'DN/2', date: '2026-06-11', party: L,
        body: entry(L, 590) + stock('Brake Pad Set', 1, 500, -500, 'Purchase @ 18%') + entry('Input CGST', -45) + entry('Input SGST', -45) }),
      // A debit note to a customer (charged more after the sale): an invoice-kind debit note with the ledger's group's SAC.
      voucher({ guid: 'd3', type: 'Debit Note', no: 'DR/1', date: '2026-06-12', party: K,
        body: entry(K, 1_180) + entry('Repair Charges', -1_000) + entry('CGST', -90) + entry('SGST', -90) }),
    ])]);
    assert.deepEqual(errorsOf(await importTally(f.trx, ctx(f), file.masters)), []);
    const outs = await importTallyFileVouchers(f.trx, ctx(f), file.vouchers, file.masters);
    assert.deepEqual(errorsOf(outs), []);
    assert.equal(part(outs, 'Purchase bills')?.created, 3, part(outs, 'Journal entries')?.notes.join(' '));
    assert.equal(part(outs, 'Vendor credits')?.created, 2, part(outs, 'Journal entries')?.notes.join(' '));
    assert.equal(part(outs, 'Debit notes')?.created, 1, part(outs, 'Journal entries')?.notes.join(' '));
    assert.equal(part(outs, 'Journal entries')?.created ?? 0, 0);

    const billLines = async (no: string) => (await f.trx.selectFrom('bill_lines as l').innerJoin('bills as b', 'b.id', 'l.bill_id')
      .select(['l.description', 'l.hsn_sac', 'l.taxable', 'l.gst_rate_pct']).where('b.org_id', '=', f.orgId).where('b.vendor_invoice_no', '=', no).orderBy('l.line_no').execute())
      .map((l) => [l.description, l.hsn_sac, money(l.taxable), Number(l.gst_rate_pct)]);
    assert.deepEqual(await billLines('LB/1'), [['Outsourced Repairs', '998729', 2_000, 18]]);
    assert.deepEqual(await billLines('LB/2'), [['Freight Inward', '996511', 1_000, 12], ['Outsourced Repairs', '998719', 500, 18]]);
    assert.deepEqual((await billLines('LB/3')).map((l) => [l[1], l[2], l[3]]), [['87083000', 2_000, 18]]);

    const creditLines = async () => (await f.trx.selectFrom('vendor_credit_lines as l').innerJoin('vendor_credits as c', 'c.id', 'l.vendor_credit_id')
      .select(['c.reason', 'l.description', 'l.hsn_sac', 'l.qty', 'l.taxable', 'l.gst_rate_pct']).where('c.org_id', '=', f.orgId).orderBy('c.id').orderBy('l.line_no').execute())
      .map((l) => [l.description, l.hsn_sac, Number(l.qty), money(l.taxable), Number(l.gst_rate_pct)]);
    assert.deepEqual(await creditLines(), [
      ['Freight Inward', '996511', 1, 500, 12], ['Outsourced Repairs', '998729', 1, 1_000, 18],
      ['Brake Pad Set', '87083000', 1, 500, 18],
    ]);
    const credits = await f.trx.selectFrom('vendor_credits').select(['total']).where('org_id', '=', f.orgId).orderBy('id').execute();
    assert.deepEqual(credits.map((c) => money(c.total)), [1_740, 590]);

    const debit = await f.trx.selectFrom('invoice_lines as l').innerJoin('invoices as i', 'i.id', 'l.invoice_id')
      .select(['i.doc_kind', 'l.hsn_sac', 'l.taxable']).where('i.org_id', '=', f.orgId).execute();
    assert.deepEqual(debit.map((d) => [d.doc_kind, d.hsn_sac, money(d.taxable)]), [['debit_note', '998714', 1_000]]);

    // A Day Book alone the next day: the codes the masters gave are kept for the purchase ledgers too.
    const later = await importTallyFileVouchers(f.trx, ctx(f), parseTallyFiles([envelope([
      voucher({ guid: 'p4', type: 'Purchase', no: '4', date: '2026-06-20', party: L, head: '<REFERENCE>LB/4</REFERENCE>',
        body: entry('Outsourced Repairs', 1_000) + entry('Freight Inward', 1_000) + entry('Input CGST', 150) + entry('Input SGST', 150) + entry(L, -2_300) }),
      voucher({ guid: 'd4', type: 'Debit Note', no: 'DN/3', date: '2026-06-21', party: L,
        body: entry(L, 118) + entry('Outsourced Repairs', -100) + entry('Input CGST', -9) + entry('Input SGST', -9) }),
      // Goods sent back at 10% off their rate: a vendor credit's line takes no discount, so it is priced at what Tally credited.
      voucher({ guid: 'd5', type: 'Debit Note', no: 'DN/4', date: '2026-06-22', party: L,
        body: entry(L, 1_062) + stock('Brake Pad Set', 2, 500, -900, 'Purchase @ 18%') + entry('Input CGST', -81) + entry('Input SGST', -81) }),
    ])]).vouchers);
    assert.deepEqual(errorsOf(later), []);
    assert.deepEqual(await billLines('LB/4'), [['Outsourced Repairs', '998729', 1_000, 18], ['Freight Inward', '996511', 1_000, 12]]);
    assert.deepEqual((await creditLines()).slice(3), [['Outsourced Repairs', '998729', 1, 100, 18], ['Brake Pad Set', '87083000', 2, 900, 18]]);
    assert.ok((await verifyLedgerBalances(f.trx, f.orgId)).balanced);
  });
});

test.after(async () => {
  await db.destroy();
});
