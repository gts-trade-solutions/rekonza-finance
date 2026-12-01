// Barcode scanning (lib/barcode.ts): what a scan finds, the shapes one number
// arrives in (a UPC read as EAN-13, an ISBN-10 printed as ISBN-13), check
// digits, where a new code goes on a new item, a scanner's burst of keys; the
// setting in Settings → Items (services/org-settings.ts); and the refusal of a
// barcode already on another item (services/item-barcodes.ts).
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/barcode.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import {
  codeKey, codesOf, fieldForNewCode, findByBarcode, gtinCheck, isbn10To13, isScannerBurst, normaliseCode,
} from '../../lib/barcode';
import { getPolicies, setPolicies } from '../../lib/server/services/org-settings';
import { barcodeClash } from '../../lib/server/services/item-barcodes';

// Published examples, each with a correct check digit.
const EAN13 = '4006381333931';
const UPC_A = '036000291452';
const EAN8 = '96385074';
const ISBN10 = '0-306-40615-2';
const ISBN13 = '9780306406157';

test('a code is compared without spaces, dashes or control characters, in capitals', () => {
  assert.equal(normaliseCode(' 890-1234 5678\r\n'), '89012345678');
  assert.equal(normaliseCode('bp-1'), 'BP1');
  assert.equal(normaliseCode('01\x1d17'), '0117', 'a GS1 group separator is dropped');
});

test('check digits are checked on GS1 numbers only', () => {
  for (const c of [EAN13, UPC_A, EAN8, ISBN13, `00${UPC_A}`]) assert.equal(gtinCheck(c), true, c);
  assert.equal(gtinCheck('4006381333932'), false, 'a wrong last digit');
  assert.equal(gtinCheck('BP-1'), null, 'a SKU is never wrong');
  assert.equal(gtinCheck('12345'), null, 'nor a short number');
});

test('an ISBN-10 is read as the ISBN-13 its barcode carries', () => {
  assert.equal(isbn10To13(ISBN10), ISBN13);
  assert.equal(isbn10To13('080442957X'), '9780804429573', 'X is ten');
  assert.equal(isbn10To13('0306406153'), null, 'a wrong ISBN-10 check digit');
});

test('one number in its several shapes is one code', () => {
  assert.equal(codeKey(UPC_A), codeKey(`0${UPC_A}`), 'UPC-A and its EAN-13');
  assert.equal(codeKey(UPC_A), codeKey(`00${UPC_A}`), 'and its GTIN-14');
  assert.equal(codeKey(ISBN10), codeKey(ISBN13), 'ISBN-10 and ISBN-13');
  assert.equal(codeKey('sku-01'), codeKey('SKU01'));
  assert.notEqual(codeKey(EAN13), codeKey(UPC_A));
});

const ITEMS = [
  { id: '1', name: 'Brake Pad Set', sku: 'BP-1', ean: EAN13, upc: null, isbn: null, mpn: 'MPN-77' },
  { id: '2', name: 'Cola 300ml', sku: 'COLA-300', upc: UPC_A, ean: null, isbn: null, mpn: null },
  { id: '3', name: 'Accounting Handbook', sku: 'BK-9', isbn: ISBN10, ean: null, upc: null, mpn: null },
  { id: '4', name: 'Mint Tin', sku: 'MT-1', ean: EAN8, upc: null, isbn: null, mpn: null },
];

test('a scan finds the item by any of its codes, or only by the one the setting names', () => {
  const ids = (code: string, field?: Parameters<typeof findByBarcode>[2]) => findByBarcode(ITEMS, code, field).map((i) => i.id);
  assert.deepEqual(ids(EAN13), ['1']);
  assert.deepEqual(ids('bp-1'), ['1'], 'a SKU typed in small letters');
  assert.deepEqual(ids('mpn77'), ['1']);
  assert.deepEqual(ids(`0${UPC_A}`), ['2'], 'a UPC pack read as EAN-13');
  assert.deepEqual(ids(ISBN13), ['3'], 'a book stored by its ISBN-10');
  assert.deepEqual(ids(EAN8), ['4']);
  assert.deepEqual(ids('8901234567890'), [], 'nobody has it');
  assert.deepEqual(ids(''), []);
  assert.deepEqual(ids(EAN13, 'ean'), ['1']);
  assert.deepEqual(ids('BP-1', 'ean'), [], 'scans read the EAN only: the SKU is not looked at');
  assert.deepEqual(ids('BP-1', 'sku'), ['1']);
  assert.deepEqual(codesOf(ITEMS[1], 'any').map((c) => c.field), ['sku', 'upc']);
});

test('a code on two items finds both, for the person to choose', () => {
  const twice = [...ITEMS, { id: '5', name: 'Brake Pad Set (old)', sku: 'BP-0', ean: EAN13 }];
  assert.deepEqual(findByBarcode(twice, EAN13).map((i) => i.id), ['1', '5']);
});

test("a new pack's code goes where it belongs on the new item", () => {
  assert.equal(fieldForNewCode(ISBN13), 'isbn');
  assert.equal(fieldForNewCode(ISBN10), 'isbn');
  assert.equal(fieldForNewCode(UPC_A), 'upc');
  assert.equal(fieldForNewCode(EAN13), 'ean');
  assert.equal(fieldForNewCode(EAN8), 'ean');
  assert.equal(fieldForNewCode('ABC-12'), 'sku');
  assert.equal(fieldForNewCode(EAN13, 'sku'), 'sku', 'the field the scanner reads, when one is chosen');
});

test("a scanner's burst of keys is told apart from typing", () => {
  assert.equal(isScannerBurst([0, 4, 9, 13, 18, 22, 27, 31, 36, 40, 45, 49, 54]), true);
  assert.equal(isScannerBurst([0, 140, 260, 410, 530]), false, 'a quick typist');
  assert.equal(isScannerBurst([0, 5, 10]), false, 'too short to tell');
});

async function rolledBack(fn: (trx: Trx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => { await fn(trx); throw rollback; });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

test('the setting is on and reads any code until the business changes it', async () => {
  await rolledBack(async (trx) => {
    const orgId = Number((await trx.insertInto('organizations').values({ name: 'Scan Co' }).executeTakeFirstOrThrow()).insertId);
    assert.deepEqual((await getPolicies(trx, orgId)).barcode, { enabled: true, field: 'any' });
    const after = await setPolicies(trx, orgId, null, { barcode: { enabled: true, field: 'ean' } });
    assert.deepEqual(after.barcode, { enabled: true, field: 'ean' });
    assert.deepEqual((await setPolicies(trx, orgId, null, { barcode: { enabled: false } as never })).barcode, { enabled: false, field: 'ean' }, 'a part keeps the rest');
    await assert.rejects(setPolicies(trx, orgId, null, { barcode: { enabled: true, field: 'qr' } as never }), /SKU, UPC, EAN, ISBN or MPN/);
    assert.equal((await getPolicies(trx, orgId)).hsn.digits, 4, 'the HSN setting beside it is untouched');
  });
});

test('a barcode already on another active item is refused, in any of its shapes', async () => {
  await rolledBack(async (trx) => {
    const orgId = Number((await trx.insertInto('organizations').values({ name: 'Scan Co' }).executeTakeFirstOrThrow()).insertId);
    const item = async (name: string, sku: string, codes: Record<string, string | number>) => Number((await trx.insertInto('items').values({
      org_id: orgId, kind: 'goods', name, sku, hsn_sac: '8708', uqc: 'NOS', sale_price: '100.0000', purchase_price: '80.0000', gst_rate_pct: 18, ...codes,
    } as never).executeTakeFirstOrThrow()).insertId);
    const cola = await item('Cola 300ml', 'C1', { ean: `0${UPC_A}` });
    await item('Handbook', 'B1', { isbn: ISBN13 });
    await item('Old Pads', 'P0', { ean: EAN13, is_archived: 1 });

    const clash = await barcodeClash(trx, orgId, null, { upc: UPC_A });
    assert.match(clash ?? '', /036000291452 is already the EAN of "Cola 300ml"/, 'a UPC and its EAN-13 are one code');
    assert.match(await barcodeClash(trx, orgId, null, { isbn: ISBN10 }) ?? '', /ISBN of "Handbook"/);
    assert.equal(await barcodeClash(trx, orgId, cola, { ean: `0${UPC_A}` }), null, 'the item itself');
    assert.equal(await barcodeClash(trx, orgId, null, { ean: EAN13 }), null, 'an inactive item does not block its code');
    assert.equal(await barcodeClash(trx, orgId, null, { ean: EAN8 }), null, 'a new code');
    assert.equal(await barcodeClash(trx, orgId, null, {}), null);
  });
});

test.after(() => db.destroy());
