// Expense vouchers posted as journals (client list 2026-12-21, item 6): a
// voucher of several lines (expense heads, input GST, TDS, and the bank,
// cash or supplier), its accounts found by name as Tally names them.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/import-expense-vouchers.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { db, type Trx } from '../../lib/server/db';
import { installChartOfAccounts, accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { runImport, type ImportContext } from '../../lib/server/imports/run';
import { setBooksStartDate } from '../../lib/server/services/opening-balances';
import { columnFor, TEMPLATES } from '../../lib/imports/templates';
import { guessImportKind } from '../../lib/imports/file-kind';
import { EXPORT_MODULE_FOR } from '../../lib/imports/json';
import { importModule } from '../../lib/imports/modules';
import { taxLedgerCode } from '../../lib/server/imports/auto-masters';

async function withBook(fn: (trx: Trx, ctx: ImportContext) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const orgId = Number((await trx.insertInto('organizations').values({ name: 'Vouchers Co' }).executeTakeFirstOrThrow()).insertId);
      const branchId = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'HQ', state_code: '33', is_primary: 1 }).executeTakeFirstOrThrow()).insertId);
      await installChartOfAccounts(trx, orgId);
      await setBooksStartDate(trx, orgId, '2026-04-01');
      const acc = await accountIds(trx, orgId);
      await trx.insertInto('bank_accounts').values({ org_id: orgId, kind: 'bank', name: 'HDFC Current', ledger_account_id: acc[CODE.BANK_DEFAULT], opening_balance: '0.0000' }).execute();
      const ctx: ImportContext = { orgId, userId: null, branchId, onDuplicate: 'error' };
      await runImport(trx, ctx, 'contacts', [
        { type: 'vendor', name: 'Lakshmi Printers', state: '33' },
        { type: 'customer', name: 'Sri Murugan Motors', state: '33' },
      ]);
      await fn(trx, ctx);
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

/** Each line of an entry as [account code, debit − credit, party]. */
async function entryLines(trx: Trx, entryId: number) {
  return (await trx.selectFrom('journal_lines as jl').innerJoin('accounts as a', 'a.id', 'jl.account_id').leftJoin('contacts as c', 'c.id', 'jl.contact_id')
    .select(['a.code', 'jl.debit', 'jl.credit', 'c.display_name']).where('jl.entry_id', '=', entryId).orderBy('jl.line_no').execute())
    .map((l) => [l.code, Number(l.debit) - Number(l.credit), l.display_name ?? null]);
}
const entries = (trx: Trx, orgId: number) =>
  trx.selectFrom('journal_entries').select(['id', 'memo', 'entry_date', 'source_type']).where('org_id', '=', orgId).where('source_type', '=', 'manual').orderBy('id').execute();

test('a voucher of several lines: a new expense head, Tally\'s GST and TDS ledgers, the bank by name', async () => {
  await withBook(async (trx, ctx) => {
    const out = await runImport(trx, ctx, 'expense-vouchers', [
      { voucher_no: 'EXP-001', date: '30-04-2026', voucher_type: 'Journal', account: 'Printing & Stationery', debit: '5,000', narration: 'April brochures' },
      { voucher_no: 'EXP-001', date: '30-04-2026', account: 'Input CGST', debit: '450' },
      { voucher_no: 'EXP-001', date: '30-04-2026', account: 'SGST Input @9%', debit: '450' },
      { voucher_no: 'EXP-001', date: '30-04-2026', account: 'TDS on Contract 194C', credit: '100' },
      { voucher_no: 'EXP-001', date: '30-04-2026', account: 'hdfc  current', credit: '5,800' },
    ]);
    assert.deepEqual(out.errors, []);
    assert.equal(out.created, 1);
    const [e] = await entries(trx, ctx.orgId);
    assert.equal(e.memo, 'Expense voucher EXP-001 — April brochures');
    assert.deepEqual(await entryLines(trx, e.id), [
      ['7000', 5000, null], [CODE.ITC_CGST, 450, null], [CODE.ITC_SGST, 450, null], [CODE.TDS_PAYABLE, -100, null], [CODE.BANK_DEFAULT, -5800, null],
    ]);
    const made = await trx.selectFrom('accounts').select(['code', 'name', 'type']).where('org_id', '=', ctx.orgId).where('code', '=', '7000').executeTakeFirstOrThrow();
    assert.deepEqual([made.name, made.type], ['Printing & Stationery', 'expense']);
    assert.ok(out.notes.some((n) => /Expense accounts not in your chart, made from the file: Printing & Stationery/.test(n)));
    assert.deepEqual(Object.keys(out.createdIds ?? {}).sort(), ['accounts', 'journal_entries']);
  });
});

test('what is owed: a party with no account, or the party\'s own name, goes to payables; a new supplier is made', async () => {
  await withBook(async (trx, ctx) => {
    const out = await runImport(trx, ctx, 'expense-vouchers', [
      { voucher_no: 'EXP-002', date: '2026-05-02', account: 'Rent', debit: '10000' },
      { voucher_no: 'EXP-002', date: '2026-05-02', account: 'Input IGST', debit: '1800' },
      { voucher_no: 'EXP-002', date: '2026-05-02', party: 'Kumar Estates', credit: '11800' },
      { voucher_no: 'EXP-003', date: '2026-05-03', account: 'Lakshmi Printers', credit: '2360' },
      { voucher_no: 'EXP-003', date: '2026-05-03', account: '6600', debit: '2000', party: 'Lakshmi Printers' },
      { voucher_no: 'EXP-003', date: '2026-05-03', account: 'CGST', debit: '180' },
      { voucher_no: 'EXP-003', date: '2026-05-03', account: 'SGST', debit: '180' },
      { voucher_no: 'EXP-004', date: '2026-05-04', account: 'Sundry Creditors', party: 'Lakshmi Printers', debit: '2360' },
      { voucher_no: 'EXP-004', date: '2026-05-04', account: 'Cash', credit: '2360' },
    ]);
    assert.deepEqual(out.errors, []);
    assert.equal(out.created, 3);
    const [a, b, c] = await entries(trx, ctx.orgId);
    assert.deepEqual(await entryLines(trx, a.id), [[CODE.RENT, 10000, null], [CODE.ITC_IGST, 1800, null], [CODE.AP, -11800, 'Kumar Estates']]);
    assert.deepEqual(await entryLines(trx, b.id), [
      [CODE.AP, -2360, 'Lakshmi Printers'], [CODE.OFFICE, 2000, 'Lakshmi Printers'], [CODE.ITC_CGST, 180, null], [CODE.ITC_SGST, 180, null],
    ], 'a debit names input tax, a supplier\'s own name what is owed to it');
    assert.deepEqual(await entryLines(trx, c.id), [[CODE.AP, 2360, 'Lakshmi Printers'], [CODE.CASH, -2360, null]]);
    const kumar = await trx.selectFrom('contacts').select(['kind', 'state_code', 'gst_treatment']).where('org_id', '=', ctx.orgId).where('display_name', '=', 'Kumar Estates').executeTakeFirstOrThrow();
    assert.deepEqual([kumar.kind, kumar.state_code, kumar.gst_treatment], ['vendor', '33', 'unregistered']);
    assert.ok(out.notes.some((n) => /Vendors not in your books, made from the file: Kumar Estates/.test(n)));
  });
});

test('refused: an unbalanced voucher, two dates, an unknown credit, a sales voucher; their new heads go with them', async () => {
  await withBook(async (trx, ctx) => {
    const out = await runImport(trx, ctx, 'expense-vouchers', [
      { voucher_no: 'V1', date: '2026-05-01', account: 'Staff Welfare', debit: '1000' },
      { voucher_no: 'V1', date: '2026-05-01', account: 'HDFC Current', credit: '900' },
      { voucher_no: 'V2', date: '2026-05-01', account: 'Staff Welfare', debit: '500' },
      { voucher_no: 'V2', date: '2026-05-02', account: 'HDFC Current', credit: '500' },
      { voucher_no: 'V3', date: '2026-05-03', account: 'Office Expenses', debit: '500' },
      { voucher_no: 'V3', date: '2026-05-03', account: 'Director Loan', credit: '500' },
      { voucher_no: 'V4', date: '2026-05-04', voucher_type: 'Sales', account: 'Sri Murugan Motors', debit: '500' },
      { voucher_no: 'V4', date: '2026-05-04', account: 'Sales', credit: '500' },
      { voucher_no: 'V5', date: '2026-05-05', account: 'Staff Welfare', debit: '300' },
      { voucher_no: 'V5', date: '2026-05-05', account: 'HDFC Current', credit: '300' },
    ]);
    assert.equal(out.created, 1, 'only V5');
    const msg = (row: number) => out.errors.find((e) => e.row === row)?.message ?? '';
    assert.match(msg(2), /V1 does not balance: debits ₹1,000\.00, credits ₹900\.00, a difference of ₹100\.00/);
    assert.match(msg(4), /one date: this one has 2026-05-01 and 2026-05-02/);
    assert.match(msg(6), /"Director Loan" is not in your chart of accounts.*A credit has to name where the money came from/);
    assert.equal(out.errors.find((e) => e.row === 6)?.field, 'Account');
    assert.match(msg(8), /A Sales voucher is not an expense voucher/);
    // Staff Welfare was made for V1 and V2 and taken back with them; V5 made it once.
    const heads = await trx.selectFrom('accounts').select(['code', 'name']).where('org_id', '=', ctx.orgId).where('code', '>=', '7000').execute();
    assert.deepEqual(heads.map((h) => [h.code, h.name]), [['7000', 'Staff Welfare']]);
    assert.equal(out.createdIds?.accounts?.length, 1);
  });
});

test("Tally's Day Book: number and date on a voucher's first line only, a Total line at the foot", async () => {
  await withBook(async (trx, ctx) => {
    const out = await runImport(trx, ctx, 'expense-vouchers', [
      { voucher_no: '12', date: '01-06-2026', voucher_type: 'Payment', account: 'Electricity & Water', debit: '2,400' },
      { account: 'HDFC Current', credit: '2,400' },
      { voucher_no: '13', date: '02-06-2026', voucher_type: 'Payment', account: 'Conveyance', debit: '350', narration: 'Auto fare' },
      { account: 'Petty Cash', credit: '350' },
      { account: 'Total', debit: '2,750', credit: '2,750' },
    ]);
    assert.deepEqual(out.errors, []);
    assert.equal(out.created, 2);
    const [, b] = await entries(trx, ctx.orgId);
    assert.equal(String(b.entry_date).slice(0, 10), '2026-06-02');
    assert.deepEqual(await entryLines(trx, b.id), [['7000', 350, null], [CODE.CASH, -350, null]]);
  });
});

test('Tally numbers each type and year from 1: Payment 1 and Journal 1 are two vouchers, a Journal 1 of each year too', async () => {
  await withBook(async (trx, ctx) => {
    const out = await runImport(trx, ctx, 'expense-vouchers', [
      { voucher_no: '1', date: '2026-05-02', voucher_type: 'Payment', account: 'Staff Welfare', debit: '1000' },
      { voucher_no: '1', date: '2026-05-02', voucher_type: 'Payment', account: 'HDFC Current', credit: '1000' },
      { voucher_no: '1', date: '2026-05-02', voucher_type: 'Journal', account: 'Office Expenses', debit: '400' },
      { voucher_no: '1', date: '2026-05-02', voucher_type: 'Journal', party: 'Lakshmi Printers', credit: '400' },
      { voucher_no: '7', date: '2026-05-03', voucher_type: 'Journal', account: 'Office Expenses', debit: '50' },
      { voucher_no: '7', date: '2026-05-03', account: 'HDFC Current', credit: '50' },
      { voucher_no: '7', date: '2027-05-03', voucher_type: 'Journal', account: 'Office Expenses', debit: '60' },
      { voucher_no: '7', date: '2027-05-03', account: 'HDFC Current', credit: '60' },
    ]);
    assert.deepEqual(out.errors, []);
    assert.equal(out.created, 4);
    const memos = (await entries(trx, ctx.orgId)).map((e) => e.memo);
    assert.deepEqual(memos, ['Expense voucher Payment 1', 'Expense voucher 1', 'Expense voucher 7', 'Expense voucher 7']);
    // The same file again: each is found as itself, none doubles.
    const again = await runImport(trx, ctx, 'expense-vouchers', [
      { voucher_no: '1', date: '2026-05-02', voucher_type: 'Payment', account: 'Staff Welfare', debit: '1000' },
      { voucher_no: '1', date: '2026-05-02', voucher_type: 'Payment', account: 'HDFC Current', credit: '1000' },
      { voucher_no: '1', date: '2026-05-02', voucher_type: 'Journal', account: 'Office Expenses', debit: '400' },
      { voucher_no: '1', date: '2026-05-02', voucher_type: 'Journal', party: 'Lakshmi Printers', credit: '400' },
    ]);
    assert.equal(again.created, 0);
    assert.equal(again.errors.filter((e) => e.duplicate).length, 2);
  });
});

test('a Contra makes nothing: a bank this book lacks is refused; Accessories are not cess', async () => {
  await withBook(async (trx, ctx) => {
    const out = await runImport(trx, ctx, 'expense-vouchers', [
      { voucher_no: 'C1', date: '2026-05-04', voucher_type: 'Contra', account: 'SBI Current', debit: '5000' },
      { voucher_no: 'C1', date: '2026-05-04', voucher_type: 'Contra', account: 'HDFC Current', credit: '5000' },
      { voucher_no: 'A1', date: '2026-05-05', voucher_type: 'Journal', account: 'Computer Accessories', debit: '1000' },
      { voucher_no: 'A1', date: '2026-05-05', voucher_type: 'Journal', account: 'HDFC Current', credit: '1000' },
    ]);
    assert.equal(out.created, 1);
    assert.match(out.errors.find((e) => e.row === 2)?.message ?? '', /"SBI Current" is not one of your bank or cash accounts. A Contra voucher only moves money between them/);
    assert.equal((await trx.selectFrom('accounts').select('id').where('org_id', '=', ctx.orgId).where('name', '=', 'SBI Current').execute()).length, 0);
    const [e] = await entries(trx, ctx.orgId);
    const lines = await entryLines(trx, e.id);
    assert.equal(lines[0][0], '7000', 'a new expense head, not input cess');
    assert.equal(taxLedgerCode('Computer Accessories', 'debit'), null);
    assert.equal(taxLedgerCode('Processing Charges', 'debit'), null);
    assert.equal(taxLedgerCode('Compensation Cess Input', 'debit'), CODE.ITC_CESS);
  });
});

test('the same voucher again: skipped, or named a duplicate; a check run thrown away leaves nothing', async () => {
  await withBook(async (trx, ctx) => {
    const file = [
      { voucher_no: 'EXP-9', date: '2026-07-01', account: 'Rent', debit: '100' },
      { voucher_no: 'EXP-9', date: '2026-07-01', account: 'HDFC Current', credit: '100' },
    ];
    assert.equal((await runImport(trx, ctx, 'expense-vouchers', file)).created, 1);
    const skip = await runImport(trx, { ...ctx, onDuplicate: 'skip' }, 'expense-vouchers', file);
    assert.deepEqual([skip.created, skip.skipped], [0, 1]);
    const err = await runImport(trx, ctx, 'expense-vouchers', file);
    assert.equal(err.errors[0].duplicate, true);
    assert.match(err.errors[0].message, /already in your books as journal/);
    // A check run, thrown away, leaves nothing.
    await sql`SAVEPOINT check_run`.execute(trx);
    await runImport(trx, ctx, 'expense-vouchers', [
      { voucher_no: 'EXP-10', date: '2026-07-02', account: 'Courier Charges', debit: '80' },
      { voucher_no: 'EXP-10', date: '2026-07-02', party: 'Speed Couriers', credit: '80' },
    ]);
    await sql`ROLLBACK TO SAVEPOINT check_run`.execute(trx);
    assert.equal((await trx.selectFrom('accounts').select('id').where('org_id', '=', ctx.orgId).where('name', '=', 'Courier Charges').execute()).length, 0);
    assert.equal((await trx.selectFrom('contacts').select('id').where('org_id', '=', ctx.orgId).where('display_name', '=', 'Speed Couriers').execute()).length, 0);
  });
});

test('wired in: headings Tally writes, file guessing, the JSON export it reads, the module, the tax names', () => {
  const day = ['Date', 'Particulars', 'Vch Type', 'Vch No.', 'Debit', 'Credit'];
  assert.deepEqual(day.map((h) => columnFor('expense-vouchers', h)), ['date', 'account', 'voucher_type', 'voucher_no', 'debit', 'credit']);
  assert.equal(guessImportKind(day, 'DayBook.xlsx'), 'expense-vouchers');
  assert.equal(guessImportKind(['Voucher number', 'Date', 'Account code', 'Debit', 'Credit', 'Party', 'Narration'], 'journals.csv'), 'journals', 'a journals file stays a journals file');
  assert.equal(EXPORT_MODULE_FOR['expense-vouchers'], 'journals');
  assert.equal(importModule('expense-vouchers')?.back, '/purchases/expenses');
  assert.match(TEMPLATES['expense-vouchers'].description, /not counted in GSTR-3B table 4\(A\)/);
  assert.deepEqual(
    ['Input CGST', 'CGST Input 9%', 'Output IGST', 'IGST @18%', 'TDS Payable', 'TDS Receivable', 'Cess', 'Rent'].map((n) => taxLedgerCode(n, 'debit')),
    [CODE.ITC_CGST, CODE.ITC_CGST, CODE.GST_IGST, CODE.ITC_IGST, CODE.TDS_PAYABLE, CODE.TDS_RECEIVABLE, CODE.ITC_CESS, null],
  );
  assert.equal(taxLedgerCode('IGST', 'credit'), CODE.GST_IGST, 'a credit to plain IGST is output tax');
});

test.after(async () => {
  await db.destroy();
});
