// The proforma assistant (lib/server/ai/proforma-turn.ts): the client's ten
// questions — the type of invoice (B2B, B2C, export, SEZ, bill of supply),
// company, GSTIN (an export: the country), address from the GSTIN, goods or
// service, product from the list or new, stock, quantity, discount, email or
// WhatsApp — answered by tapping and by typing, on a stand-in book and on the
// real one, where the preview must equal the saved proforma and save nothing
// itself.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/proforma-bot.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { db, type Trx } from '../../lib/server/db';
import { installChartOfAccounts, accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import {
  ambiguousDiscount, asksForInvoice, asksForProforma, asksToEdit, asksToMakeProforma, isDocNumber, proformaQuery, clearWinner, companyFromRequest, discountPct, findGstin, findPhone, findStateCode,
  invoiceTypeIn, looksLikeAddress, rankByName, readCountry, readDiscount, readExportTax, readInvoiceType, readQuantity, readYesNo, sameDocNumber, saysOnlyInvoice, scoreName,
  splitProductLine, typeAnswer, typeLead, customerChangeIn,
} from '../../lib/ai/proforma-parse';
import { cloneDocument } from '../../lib/server/services/clone-document';
import { createProfile } from '../../lib/server/services/recurring-profiles';
import { toSalesDocInput } from '../../lib/server/sales-doc-input';
import { BotStateSchema, CHAT_TEXT_CHARS, CHAT_TURNS, INVOICE_SEED, invoiceTypeLabel, typeOfTreatment, type BotAnswer, type BotCustomer, type BotProforma, type BotState, type BotTurn, type InvoiceType } from '../../lib/ai/proforma-bot';
import { proformaTurn, type PortCreated, type PortInvoiced, type PortItem, type ProformaPort } from '../../lib/server/ai/proforma-turn';
import {
  AGENT_MAX_MODEL_CALLS, aiInput, aiOpening, consentOf, docOf, emailsIn, goAhead, guardedPort, movesToSave, personWay, phonesIn, proformaAgentProvider,
  proformaAgentTurn, saveRefusal, saysGo, wayOf,
} from '../../lib/server/ai/proforma-agent';
import { NO_USAGE, type AiProvider, type ChatMessage, type ChatRequest, type ChatResult, type ToolCall } from '../../lib/server/ai/types';
import { withOwnerScope } from '../../lib/server/own-records';
import { ApiError } from '../../lib/server/http';
import { livePort } from '../../lib/server/ai/proforma-live';
import { demoPort, type ProformaDemoRecording } from '../../lib/server/ai/proforma-demo';
import { documentLinkTarget } from '../../lib/server/services/sharing';
import { createSalesOrder, updateSalesDocument } from '../../lib/server/services/sales-documents';
import { challanFromSalesOrder, invoiceFromChallan } from '../../lib/server/services/order-flow';
import { printableDocument } from '../../lib/server/services/document-print';
import { indiaToday } from '../../lib/server/services/held-journals';
import { setPolicies } from '../../lib/server/services/org-settings';
import { saveDocPreferences } from '../../lib/server/services/doc-preferences';
import { gstinCheckChar } from '../../lib/gst/withholding';
import { qtyWithUnit, uqcWords } from '../../lib/tax/uqc';
import { termsText } from '../../lib/options';

// ── Reading what is typed ────────────────────────────────────────────────────

test('names are matched the way people type them', () => {
  assert.equal(scoreName('Ravi Motors', 'Ravi Motors Pvt. Ltd.'), 1, '"Pvt Ltd" is not part of the name');
  assert.ok(scoreName('ravi', 'Ravi Motors Pvt Ltd') > 0.88, 'the start of the name');
  assert.ok(scoreName('ravi motrs', 'Ravi Motors') > 0.8, 'a typo');
  assert.ok(scoreName('motors ravi', 'Ravi Motors') > 0.8, 'the words in another order');
  assert.ok(scoreName('Sharma Traders', 'Ravi Motors') < 0.55, 'another company');
  const rows = [{ n: 'Ravi Motors' }, { n: 'Ravi Mobiles' }, { n: 'Kumar Steels' }];
  assert.equal(clearWinner(rankByName('ravi', rows, (r) => r.n)), null, 'two Ravis: ask which');
  assert.equal(clearWinner(rankByName('kumar steel', rows, (r) => r.n))?.n, 'Kumar Steels');
});

test('discounts, quantities and yes or no', () => {
  assert.deepEqual(readDiscount('10%'), { kind: 'pct', pct: 10 });
  assert.deepEqual(readDiscount('7.5 percent'), { kind: 'pct', pct: 7.5 });
  assert.deepEqual(readDiscount('₹500'), { kind: 'amount', paise: 50_000 });
  assert.deepEqual(readDiscount('rs 250 off'), { kind: 'amount', paise: 25_000 });
  assert.deepEqual(readDiscount('1500'), { kind: 'amount', paise: 150_000 }, 'a bare number over 100 is rupees');
  assert.deepEqual(readDiscount('5'), { kind: 'pct', pct: 5 }, 'a bare number up to 100 is a percentage');
  assert.deepEqual(readDiscount('no discount'), { kind: 'none' });
  assert.deepEqual(readDiscount('nil'), { kind: 'none' });
  assert.equal(readDiscount('whatever'), null);
  assert.equal(discountPct({ kind: 'amount', paise: 50_000 }, 450_000), 11.1111);
  assert.equal(discountPct({ kind: 'amount', paise: 500_000 }, 450_000), null, 'more than the line');
  assert.equal(readQuantity('10 nos'), 10);
  assert.equal(readQuantity('2.5'), 2.5);
  assert.equal(readQuantity('ten'), 10);
  assert.equal(readQuantity('0'), null);
  assert.equal(readYesNo('yes'), true);
  assert.equal(readYesNo("that's all"), false);
  assert.equal(readYesNo('maybe'), null);
});

test('a product line said in one go is taken apart, and numbers in a name are left alone', () => {
  const line = (name: string, qty: number | null = null, discount: unknown = null, ratePaise: number | null = null) => ({ name, qty, discount, ratePaise });
  assert.deepEqual(splitProductLine('brake pad set 10 nos 5%'), line('brake pad set', 10, { kind: 'pct', pct: 5 }));
  assert.deepEqual(splitProductLine('10 x fitting labour'), line('fitting labour', 10));
  assert.deepEqual(splitProductLine('oil filter qty 4 ₹50 off'), line('oil filter', 4, { kind: 'amount', paise: 5_000 }));
  assert.deepEqual(splitProductLine('oil filter x 3 10%'), line('oil filter', 3, { kind: 'pct', pct: 10 }));
  assert.deepEqual(splitProductLine('fitting labour 2 hours'), line('fitting labour', 2));
  assert.deepEqual(splitProductLine('M8 bolt'), line('M8 bolt'));
  assert.deepEqual(splitProductLine('5W30 engine oil'), line('5W30 engine oil'));
  // A % or a quantity inside the name stays in it; only the end of the line is read.
  assert.deepEqual(splitProductLine('100% cotton shirt 20 pcs'), line('100% cotton shirt', 20), 'not a 100% discount');
  assert.deepEqual(splitProductLine('Cement 50 kg bag'), line('Cement 50 kg bag'), 'not 50 of "Cement bag"');
  assert.deepEqual(splitProductLine('Cement 50 kg bag 10 nos'), line('Cement 50 kg bag', 10));
  // A ₹ amount on its own is the rate; with "off" or "less" it is the discount.
  assert.deepEqual(splitProductLine('brake pad 10 nos @ ₹450'), line('brake pad', 10, null, 450_00));
  assert.deepEqual(splitProductLine('brake pad 10 nos ₹450 each'), line('brake pad', 10, null, 450_00));
  assert.deepEqual(splitProductLine('brake pad 10 nos ₹450 off'), line('brake pad', 10, { kind: 'amount', paise: 450_00 }));
  assert.deepEqual(splitProductLine('brake pad 10 nos less 5%'), line('brake pad', 10, { kind: 'pct', pct: 5 }));
  assert.deepEqual(splitProductLine('wire 2 dozen'), line('wire', 24));
});

test('quantities, yes, an address, and a discount that could be either', () => {
  assert.equal(readQuantity('2 dozen'), 24);
  assert.equal(readQuantity('1 lakh'), 100_000);
  assert.equal(readQuantity('a dozen'), 12);
  assert.equal(ambiguousDiscount('75'), 75, '₹75 or 75%: asked');
  assert.equal(ambiguousDiscount('100'), 100);
  assert.equal(ambiguousDiscount('20'), null, 'up to 50 is a percentage');
  assert.equal(ambiguousDiscount('500'), null, 'above 100 is rupees');
  assert.equal(ambiguousDiscount('75%'), null);
  assert.equal(readYesNo('yes please'), true);
  assert.equal(readYesNo('ok, thanks'), true);
  assert.equal(readYesNo('use this one'), true);
  assert.equal(readYesNo("that's fine"), true);
  assert.equal(readYesNo('no thanks'), false);
  assert.equal(readYesNo('No 4, MG Road'), null, 'an address that starts with "No"');
  assert.ok(looksLikeAddress('No 4, MG Road, Chennai 600002'));
  assert.ok(looksLikeAddress('Shop 3 Gandhi Road'));
  assert.ok(!looksLikeAddress('yes please'));
  assert.ok(!looksLikeAddress('use this one'));
  assert.ok(!looksLikeAddress('looks fine to me'));
});

test('a GSTIN, a phone, a state and a request are found in what is typed', () => {
  const g = findGstin('Ravi Motors 33aaacc1206d1zn');
  assert.equal(g?.gstin, '33AAACC1206D1ZN');
  assert.equal(g?.rest, 'Ravi Motors');
  assert.equal(g?.valid, true);
  assert.equal(findGstin('33AAACC1206D1ZM')?.valid, false, 'a wrong check character');
  assert.equal(findPhone('98400 12345'), '+91 98400 12345');
  assert.equal(findPhone('+91-9840012345'), '+91 98400 12345');
  assert.equal(findPhone('12345'), null);
  assert.equal(findStateCode('No 4, MG Road, Bengaluru 560001'), '29');
  assert.equal(findStateCode('Tamil Nadu'), '33');
  assert.equal(findStateCode('karnatak'), '29', 'a typo in a state');
  assert.equal(companyFromRequest('make a proforma for Ravi Motors'), 'Ravi Motors');
  assert.equal(companyFromRequest('create performa invoice to Kumar Steels.'), 'Kumar Steels');
  assert.ok(asksForProforma('Create a proforma invoice for Ravi Motors'));
  assert.ok(asksForProforma('can you make a proforma for Ravi Motors?'));
  assert.ok(asksForProforma('proforma for Ravi Motors'));
  assert.ok(!asksForProforma('how many proforma invoices are pending?'), 'a question about proformas is a question');
  assert.ok(!asksForProforma('Do we need a proforma for export?'));
  assert.ok(!asksForProforma('what is a proforma invoice?'));
  assert.ok(!asksForProforma('Did we raise a proforma for Ravi Motors?'), 'a question with "raise" in it');
  assert.ok(!asksForProforma('how do I make a proforma?'));
  assert.ok(asksToMakeProforma('make a proforma for Kumar Steels'));
  assert.ok(asksToMakeProforma('new proforma'));
  assert.ok(!asksToMakeProforma('the proforma for Kumar Steels'), 'naming one, not making one');
  assert.ok(!asksToMakeProforma('make the invoice from the proforma'));
});

test('a request to turn a proforma into the invoice is told from a proforma to make and from a question', () => {
  assert.deepEqual(asksForInvoice('convert PI/26-27/0003 to invoice'), { query: 'PI/26-27/0003' });
  assert.deepEqual(asksForInvoice('can you convert PI 3 to an invoice?'), { query: 'PI/3' }, 'asked as a question, still a request');
  assert.deepEqual(asksForInvoice('raise the tax invoice for PI no. 12'), { query: 'PI/12' });
  assert.deepEqual(asksForInvoice('convert proforma to invoice'), { query: '' });
  assert.deepEqual(asksForInvoice('tax invoice for Ravi Motors'), { query: 'Ravi Motors' });
  assert.deepEqual(asksForInvoice("turn Ravi Motors' proforma into a tax invoice"), { query: 'Ravi Motors' });
  assert.deepEqual(asksForInvoice('invoice the proforma for Kumar Steels please'), { query: 'Kumar Steels' });
  assert.deepEqual(asksForInvoice(INVOICE_SEED), { query: '' }, 'what the buttons start it with');
  assert.equal(asksForInvoice('create proforma invoice for Ravi Motors'), null, 'a proforma invoice is the proforma');
  assert.equal(asksForInvoice('make a proforma for Ravi'), null);
  assert.equal(asksForInvoice('how many invoices are pending?'), null, 'a question about invoices');
  assert.equal(asksForInvoice('what is a tax invoice?'), null);
  assert.equal(asksForInvoice('show invoices for Ravi Motors'), null);
  // Questions and other asks with "invoice" and a verb in them stay questions (the cold review's list).
  for (const q of [
    'Did we raise a tax invoice for Ravi Motors?',
    'How do I create a sales invoice for an export order?',
    'When do we need to raise the final invoice to Apex?',
    'Generate a GST invoice report for November',
    'send the tax invoice to Ravi Motors',
    'email the sales invoice to Ravi Motors',
    'could you tell me how to raise a tax invoice?',
  ]) assert.equal(asksForInvoice(q), null, q);
  // A proforma invoice is the proforma, however it is joined.
  for (const q of ['Make proforma-invoice for Ravi Motors', 'make pro forma/invoice for Ravi Motors', 'make a performa invoice for Ravi']) {
    assert.equal(asksForInvoice(q), null, q);
  }
  // What names the proforma at "Which proforma?".
  assert.equal(proformaQuery('invoice for Kumar Steels'), 'Kumar Steels');
  assert.equal(proformaQuery('PI for Kumar Steels'), 'Kumar Steels');
  assert.equal(proformaQuery("Kumar Steels' proforma"), 'Kumar Steels');
  assert.equal(proformaQuery('the proforma of Kumar Steels'), 'Kumar Steels');
  assert.equal(proformaQuery('convert PI/26-27/0004 to invoice'), 'PI/26-27/0004');
  assert.equal(proformaQuery('PI No. 4'), 'PI/4');
  assert.equal(proformaQuery('PI Industries'), 'PI Industries', 'a name that starts with PI is a name');
  assert.ok(isDocNumber('pi 3') && isDocNumber('PI/26-27/0003') && isDocNumber('so-26-27-7') && isDocNumber('PI no. 3'));
  assert.ok(!isDocNumber('PI Industries') && !isDocNumber('So Fresh Foods'));
  assert.ok(sameDocNumber('pi 3', 'PI/26-27/0003'));
  assert.ok(sameDocNumber('PI-0003', 'PI/26-27/0003'));
  assert.ok(sameDocNumber('pi/26-27/3', 'PI/26-27/0003'));
  assert.ok(!sameDocNumber('PI/25-26/0003', 'PI/26-27/0003'), 'another year');
  assert.ok(!sameDocNumber('SO 3', 'PI/26-27/0003'));
  assert.ok(!sameDocNumber('PI 4', 'PI/26-27/0003'));
});

test('the type of invoice and a country are read as people type them', () => {
  for (const [typed, type] of [
    ['B2B', 'b2b'], ['b2c', 'b2c'], ['retail customer', 'b2c'], ['not registered', 'b2c'], ['registered business', 'b2b'],
    ['Export', 'export'], ['overseas customer', 'export'], ['SEZ unit', 'sez'], ['bill of supply', 'bos'], ['exempt goods', 'bos'],
  ] as const) assert.equal(readInvoiceType(typed), type, typed);
  assert.equal(readInvoiceType('Ravi Motors'), null);
  assert.equal(invoiceTypeIn('make an export proforma for Gulf Fleet'), 'export');
  assert.equal(invoiceTypeIn('B2C proforma for Walk-in Garage'), 'b2c');
  assert.equal(invoiceTypeIn('bill of supply for Green Grocers'), 'bos');
  assert.equal(invoiceTypeIn('proforma for Falcon Exports (SEZ Unit)'), null, "the company's own name names no type");
  assert.equal(invoiceTypeIn('make a proforma for Ravi Motors'), null);
  assert.equal(companyFromRequest('bill of supply for Green Grocers'), 'Green Grocers');
  for (const [typed, code] of [['UAE', 'AE'], ['Dubai', 'AE'], ['sri lanka', 'LK'], ['United States', 'US'], ['us', 'US'], ['singapor', 'SG']] as const) {
    assert.equal(readCountry(typed), code, typed);
  }
  for (const typed of ['India', 'in', 'Ravi Motors']) assert.equal(readCountry(typed), null, typed);
});

test('the independent check: a type only when only a type is said; a buyer with no GST number is B2C; two letters that are words are not countries', () => {
  // A company whose name has a type's word in it is a company.
  for (const typed of ['Race Auto Exports Pvt Ltd', 'Falcon Exports (SEZ Unit)', 'Sunrise Exports', 'RideZ (B2C walk-in)', 'Mysuru walk-in buyer', 'Ravi Motors']) {
    assert.equal(typeAnswer(typed), null, typed);
  }
  for (const [typed, type] of [
    ['B2B', 'b2b'], ["it's an export invoice", 'export'], ['bill of supply please', 'bos'], ['tax invoice for an SEZ unit', 'sez'],
    ['to a registered business', 'b2b'], ['retail customer', 'b2c'], ['exempt goods', 'bos'],
  ] as const) assert.equal(typeAnswer(typed), type, typed);
  for (const [typed, type] of [
    ['no GST number', 'b2c'], ['without GST number', 'b2c'], ['B2B without GST', 'b2c'], ['without a GSTIN', 'b2c'],
    ['Deemed export', 'b2b'], ['no GST', 'bos'], ['nil rated', 'bos'], ['export', 'export'],
  ] as const) assert.equal(readInvoiceType(typed), type, typed);
  for (const typed of ['tax invoice', 'GST invoice', 'domestic', 'a normal invoice']) assert.ok(saysOnlyInvoice(typed), typed);
  for (const typed of ['B2B', 'Ravi Motors', 'export']) assert.ok(!saysOnlyInvoice(typed), typed);
  for (const typed of ['no', 'it', 'so', 'my', 'be', 'NO']) assert.equal(readCountry(typed), null, typed);
  for (const [typed, code] of [['LK', 'LK'], ['ae', 'AE'], ['us', 'US']] as const) assert.equal(readCountry(typed), code, typed);
  // An SEZ developer pays GST as the book taxes one: B2B. A bill of supply is one, to an SEZ unit too.
  assert.equal(typeOfTreatment('sez_developer'), 'b2b');
  assert.equal(invoiceTypeLabel('bos', 'sez'), 'Bill of Supply');
  assert.equal(invoiceTypeLabel('sez', 'sez'), 'SEZ (no IGST)');
});

test('the second check: a type said with whom it is for, LUT or IGST typed any way, places that are not countries', () => {
  for (const [typed, type, rest] of [
    ['B2B for Apex Motors', 'b2b', 'Apex Motors'], ['export customer Gulf Fleet', 'export', 'Gulf Fleet'], ['export to Dubai', 'export', 'Dubai'],
    ['B2C walk-in Ravi', 'b2c', 'Ravi'], ['SEZ unit: Falcon Exports', 'sez', 'Falcon Exports'],
  ] as const) assert.deepEqual(typeLead(typed), { type, rest }, typed);
  for (const typed of ['Export House Ltd', 'Race Auto Exports Pvt Ltd', 'Sunrise Exports', 'B2B']) assert.equal(typeLead(typed), null, typed);
  for (const [typed, type] of [['b2b only', 'b2b'], ['yes b2b', 'b2b'], ['end consumer', 'b2c'], ['export with igst paid', 'export']] as const) assert.equal(typeAnswer(typed), type, typed);
  assert.equal(readInvoiceType('SEZ developer'), 'b2b', 'the book bills an SEZ developer with GST');
  for (const [typed, withTax] of [
    ['without LUT', true], ['no LUT', true], ['we have no LUT', true], ['IGST paid, no LUT', true], ['not under LUT', true], ['LUT expired', true],
    ['without bond', true], ['zero rated with payment of IGST', true], ['with IGST paid', true], ['pay IGST', true], ['IGST', true],
    ['no tax', false], ['tax free', false], ["don't pay IGST", false], ['not paid', false], ['under the LUT', false], ['with LUT', false],
    ['without IGST', false], ['no IGST', false], ['IGST no', false], ['zero rated', false], ['without payment of IGST', false], ['under the LUT, no IGST', false],
    ['not sure', null], ["don't know", null], ['no', null], ['yes', null],
  ] as const) assert.equal(readExportTax(typed), withTax, typed);
  for (const typed of ['NA', 'na', 'pa', 'eg', 'Lagos', 'North Korea']) assert.notEqual(readCountry(typed), typed === 'Lagos' ? 'LA' : typed.length === 2 ? typed.toUpperCase() : 'KR', typed);
  assert.equal(readCountry('Lagos'), 'NG');
  assert.equal(readCountry('North Korea'), null);
  for (const [typed, code] of [['singapor', 'SG'], ['malasia', 'MY'], ['Malaysia', 'MY']] as const) assert.equal(readCountry(typed), code, typed);
});

// ── The conversation, on a stand-in book ─────────────────────────────────────

/** A made-up GSTIN whose check character is right (S). */
const KAVERI_GSTIN = '29AAKCS4821M1ZS';

const RAVI: BotCustomer = {
  id: '11', name: 'Ravi Motors', gstin: '33AAACC1206D1ZN', legalName: 'Ravi Motors Private Limited', tradeName: 'Ravi Motors',
  address: '12 Mount Road', city: 'Chennai', pincode: '600002', stateCode: '33', treatment: 'registered',
  email: 'accounts@ravi.example', phone: null, gstStatus: 'Active', constitution: null, registeredOn: null, source: 'book',
};
const ITEMS: PortItem[] = [
  { id: '1', kind: 'goods', name: 'Brake pad set', sku: 'BP-01', hsnSac: '8708', uqc: 'SET', ratePaise: 1000_00, gstRatePct: 18 },
  { id: '2', kind: 'goods', name: 'Oil filter', sku: null, hsnSac: '8421', uqc: 'NOS', ratePaise: 250_00, gstRatePct: 18 },
  { id: '3', kind: 'service', name: 'Fitting labour', sku: null, hsnSac: '998714', uqc: 'OTH', ratePaise: 500_00, gstRatePct: 18 },
];

const PROFORMAS: BotProforma[] = [
  { salesOrderId: '7', salesOrderNumber: 'SO/26-27/0007', proformaNumber: 'PI/26-27/0003', proformaDate: '2026-12-20', customerId: '11', customerName: 'Ravi Motors', totalPaise: 4720_00, partlyInvoiced: false },
  { salesOrderId: '8', salesOrderNumber: 'SO/26-27/0008', proformaNumber: 'PI/26-27/0004', proformaDate: '2026-12-21', customerId: '11', customerName: 'Ravi Motors', totalPaise: 1180_00, partlyInvoiced: true },
  { salesOrderId: '9', salesOrderNumber: 'SO/26-27/0009', proformaNumber: 'PI/26-27/0005', proformaDate: '2026-12-21', customerId: '12', customerName: 'Kumar Steels', totalPaise: 2360_00, partlyInvoiced: false },
];

test('a request to change a proforma is told from what is to change in it, from an invoice and from a question', () => {
  const e = (t: string) => asksToEdit(t);
  assert.deepEqual(e('edit it'), { query: '', named: false, proforma: false, rest: '' });
  assert.deepEqual(e('Edit this proforma'), { query: '', named: false, proforma: true, rest: '' });
  assert.deepEqual(e('I want to edit the proforma invoice'), { query: '', named: false, proforma: true, rest: '' });
  assert.deepEqual(e('i want edit option there'), { query: '', named: false, proforma: false, rest: 'there' });
  assert.deepEqual(e('change the quantity'), { query: '', named: false, proforma: false, rest: '' });
  assert.deepEqual(e('change the invoice type'), { query: '', named: false, proforma: false, rest: '' });
  assert.deepEqual(e('change PI/26-27/0003'), { query: 'PI/26-27/0003', named: true, proforma: true, rest: '' });
  assert.deepEqual(e('PI/26-27/0003 edit'), { query: 'PI/26-27/0003', named: true, proforma: true, rest: '' });
  assert.deepEqual(e('please modify the proforma for Kumar Steels'), { query: 'Kumar Steels', named: true, proforma: true, rest: 'Kumar Steels' });
  assert.deepEqual(e("edit Kumar Steels' proforma"), { query: 'Kumar Steels', named: true, proforma: true, rest: 'Kumar Steels' });
  assert.deepEqual(e('can you change the quantity in the proforma?'), { query: '', named: false, proforma: true, rest: '' });
  // A company named without the word proforma is what is left, for the assistant to look up.
  assert.deepEqual(e('Edit Apex Motors'), { query: '', named: false, proforma: false, rest: 'Apex Motors' });
  // A company whose name has a setup word in it is still a company.
  assert.equal(e('edit the proforma for Design Works')?.query, 'Design Works');
  // About the proforma's look or setup: a question for the AI, not a proforma to change (the independent check's cases).
  for (const q of ['change the proforma template', 'update proforma terms and conditions', 'fix the proforma PDF logo', 'update the PI series',
    'update me on proforma status', 'can you change the proforma template?']) assert.equal(e(q), null, q);
  // Not a change to a proforma.
  assert.equal(e('how do I edit a proforma?'), null);
  assert.equal(e('what is a proforma'), null);
  assert.equal(e('edit the invoice for Ravi Motors'), null);
  assert.equal(e('change it to invoice'), null);
  assert.equal(e('Ravi Motors'), null);
  // A name that starts with an edit word names no proforma, so it opens nothing outside the end of one.
  assert.equal(e('Alter Engineering')?.proforma ?? false, false);
  assert.equal(e('make a proforma for Kumar Steels'), null);
});

function fakePort(over: Partial<ProformaPort> = {}) {
  const created: BotState[] = [];
  const sent: BotState[] = [];
  const invoices: BotState[] = [];
  const invoiceSends: BotState[] = [];
  const updates: BotState[] = [];
  // What a change saved leaves on the stand-in book, read back when the proforma is opened again.
  const saved = new Map<string, { lines: BotState['lines']; totalPaise: number }>();
  const port: ProformaPort = {
    demo: false, newCustomerForm: false, today: '2026-12-22', orgName: 'Test Co', branchStateCode: '33', hsnDigits: 4, mailReady: true,
    exports: { lutArn: 'AD3303260456781', lutGap: null, defaultWithTax: false },
    async customers() { return [{ id: '11', name: 'Ravi Motors', legalName: RAVI.legalName, tradeName: null, gstin: RAVI.gstin, city: 'Chennai', stateCode: '33', treatment: 'registered' }]; },
    async recentCustomers() { return this.customers(); },
    async customer(id) { return id === '11' ? structuredClone(RAVI) : null; },
    async customerByGstin(gstin) { return gstin === RAVI.gstin ? (await this.customers())[0] : null; },
    async lookupGstin(gstin) {
      return {
        legalName: 'KAVERI SPARES PRIVATE LIMITED', tradeName: 'Kaveri Spares', status: 'Active', taxpayerType: 'Regular',
        constitution: 'Private Limited Company', registeredOn: '2018-01-01',
        address: { line: '9 Industrial Estate', city: 'Bengaluru', district: null, stateCode: gstin.slice(0, 2), pincode: '560058' },
        source: 'lookup-service',
      };
    },
    async items(kind) { return ITEMS.filter((i) => i.kind === kind); },
    async customerPrices() { return null; },
    async popularItems(kind) { return ITEMS.filter((i) => i.kind === kind); },
    async item(id) { return ITEMS.find((i) => i.id === id) ?? null; },
    async stock(id) { return id === '1' ? { onHand: 6, onOrders: 2 } : null; },
    async hsn() { return [{ code: '8708', description: 'Parts of motor vehicles', ratePct: 28, uqc: 'NOS' }]; },
    async preview(st) {
      return {
        customerName: st.customer!.name, gstin: st.customer!.gstin, address: null, placeOfSupply: '33 - Tamil Nadu', taxLabel: 'CGST + SGST',
        lines: [], subtotalPaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0, roundOffPaise: 0, totalPaise: 4720_00, date: '2026-12-22', adds: [],
      };
    },
    async create(st) {
      created.push(structuredClone(st));
      return { salesOrderId: '7', salesOrderNumber: 'SO/26-27/0007', proformaNumber: 'PI/26-27/0003', totalPaise: 4720_00, addedCustomer: !st.customer?.id, addedItems: st.lines.filter((l) => !l.itemId).map((l) => l.name) } satisfies PortCreated;
    },
    async send(st) {
      sent.push(structuredClone(st));
      return { done: ['WhatsApp is ready'], problems: [], links: [{ label: 'Send on WhatsApp', href: 'https://wa.me/919840012345', external: true, primary: true }] };
    },
    canInvoice: true,
    async openProformas() { return structuredClone(PROFORMAS); },
    async proforma(id) { return structuredClone(PROFORMAS.find((p) => p.salesOrderId === id) ?? null); },
    async invoicePreview(st) {
      return { ...(await this.preview(st)), title: 'Tax invoice', dueDate: '2027-01-21', totalPaise: st.source!.totalPaise, notes: ['The sales order is marked Ready for delivery.'] };
    },
    async makeInvoice(st) {
      invoices.push(structuredClone(st));
      return { invoiceId: '31', invoiceNumber: 'INV/26-27/0031', totalPaise: st.source!.totalPaise, heldForApproval: false, challanId: '5', challanNumber: 'DC/26-27/0005' } satisfies PortInvoiced;
    },
    async sendInvoice(st) {
      invoiceSends.push(structuredClone(st));
      return { done: ['WhatsApp is ready'], problems: [], links: [{ label: 'Send on WhatsApp', href: 'https://wa.me/919840012345', external: true, primary: true }] };
    },
    canEdit: true,
    changeReasons: false,
    editLocked: null,
    async editableProformas() { return structuredClone(PROFORMAS.filter((p) => !p.partlyInvoiced)); },
    async proformaToEdit(id) {
      const p = PROFORMAS.find((x) => x.salesOrderId === id && !x.partlyInvoiced);
      const now = saved.get(id);
      return p ? { ...structuredClone(p), lines: structuredClone(now?.lines ?? [{ ...SAVED_LINE }]), totalPaise: now?.totalPaise ?? p.totalPaise, billOfSupply: false, exportWithTax: null } : null;
    },
    async update(st) {
      updates.push(structuredClone(st));
      const e = st.editOf!;
      // What the lines come to with 18% GST, so a change shows in the total.
      const totalPaise = Math.round(st.lines.reduce((s, l) => s + l.ratePaise * l.qty * (1 - l.discountPct / 100), 0) * 1.18);
      saved.set(e.salesOrderId, { lines: structuredClone(st.lines), totalPaise });
      return { salesOrderId: e.salesOrderId, salesOrderNumber: e.salesOrderNumber, proformaNumber: e.proformaNumber, totalPaise, addedCustomer: !st.customer?.id, addedItems: [] } satisfies PortCreated;
    },
    ...over,
  };
  return { port, created, sent, invoices, invoiceSends, updates };
}

/** A proforma's line as the book has it: 4 brake pad sets at ₹1,000, no discount (₹4,720 with GST). */
const SAVED_LINE = { kind: 'goods' as const, itemId: '1', name: 'Brake pad set', hsnSac: '8708', uqc: 'SET', ratePaise: 1000_00, gstRatePct: 18, qty: 4, discountPct: 0, discountLabel: null, inStock: null };

/**
 * Answers in turn, each checked against the step it was given at; the last
 * turn. Question 1, the type of invoice, is answered as `type` (B2B unless
 * said) when the answers do not start with it. The description (7) and the
 * payment terms (10), when the answers skip them, are answered "none".
 */
async function talk(port: ProformaPort, answers: [step: string, answer: BotAnswer][], start: BotAnswer | null = null, type: InvoiceType = 'b2b') {
  let turn: BotTurn = await proformaTurn(port, null, start);
  if (turn.state.step === 'type' && answers[0]?.[0] !== 'type') answers = [['type', { choice: `type:${type}` }], ...answers];
  const pass = async (a: BotAnswer) => {
    // The state goes to the browser and back as JSON: it must survive that.
    const state = BotStateSchema.parse(JSON.parse(JSON.stringify(turn.state)));
    turn = await proformaTurn(port, state, a);
  };
  for (const [step, a] of answers) {
    for (const [skip, none] of [['desc', 'desc:none'], ['terms', 'terms:none']] as const) {
      if (turn.state.step === skip && step !== skip) await pass({ choice: none });
    }
    assert.equal(turn.state.step, step, `expected to be asked ${step}, was asked ${turn.state.step}: ${turn.messages.map((m) => m.text).join(' | ')}`);
    await pass(a);
  }
  return turn;
}

test('tapping through: an existing customer, goods from the list with stock, discount, WhatsApp', async () => {
  const { port, created, sent } = fakePort();
  const first = await proformaTurn(port, null, null);
  assert.equal(first.state.step, 'type', 'question 1 is the type of invoice');
  const types = first.messages.flatMap((m) => m.options ?? []).filter((o) => o.id.startsWith('type:'));
  // The short forms written out beside them.
  assert.deepEqual(types.map((o) => o.label), ['B2B (Business to business)', 'B2C (Business to consumer)', 'Export', 'SEZ (Special Economic Zone)', 'Bill of Supply']);
  const second = await proformaTurn(port, first.state, { choice: 'type:b2b' });
  assert.equal(second.state.step, 'company');
  // Question 2 asks existing or new first; an existing one is found by the first four letters, the latest billed to tap.
  assert.deepEqual(second.messages.flatMap((m) => m.options ?? []).map((o) => o.id), ['cust:existing', 'cust:new']);
  const third = await proformaTurn(port, second.state, { choice: 'cust:existing' });
  assert.deepEqual([third.state.step, third.state.custMode], ['company', 'existing']);
  assert.ok(third.messages.some((m) => /first four letters/.test(m.text)));
  assert.ok(third.messages.some((m) => m.options?.some((o) => o.id === 'cust:11')), 'recent customers are offered');

  const end = await talk(port, [
    ['type', { choice: 'type:b2b' }],
    ['company', { choice: 'cust:11' }],
    ['kind', { choice: 'kind:goods' }],
    ['product', { choice: 'item:1' }],
    ['qty', { text: '10' }],
    ['discount', { choice: 'disc:5' }],
    ['more', { choice: 'more:no' }],
    ['review', { choice: 'review:ok' }],
    ['send', { choice: 'send:whatsapp' }],
    ['phone', { text: '98400 12345' }],
  ]);
  assert.equal(end.state.step, 'done');
  assert.equal(created.length, 1, 'made once');
  assert.equal(sent.length, 1);
  const st = created[0];
  assert.equal(st.customer?.id, '11');
  assert.equal(st.invoiceType, 'b2b');
  assert.deepEqual(st.lines.map((l) => [l.itemId, l.qty, l.discountPct, l.inStock]), [['1', 10, 5, 6]]);
  assert.equal(st.phone, '+91 98400 12345');
  assert.equal(end.state.result?.proformaNumber, 'PI/26-27/0003');
  const done = end.messages.find((m) => m.card?.type === 'done');
  assert.ok(done?.links?.some((l) => l.href.startsWith('https://wa.me/')), 'the WhatsApp button');
  assert.ok(done?.links?.some((l) => l.href === '/print/sales-order/7?as=proforma'), 'the proforma');
});

test('the stock is shown for goods, and quoting more than is on hand is warned about, not refused', async () => {
  const { port } = fakePort();
  let t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }]]);
  t = await proformaTurn(port, t.state, { choice: 'item:1' });
  const stock = t.messages.find((m) => m.card?.type === 'stock');
  assert.deepEqual(stock?.card, { type: 'stock', name: 'Brake pad set', uqc: 'SET', onHand: 6, onOrders: 2, ratePaise: 1000_00 });
  assert.equal(t.state.step, 'desc', 'the description, then the quantity');
  t = await proformaTurn(port, t.state, { choice: 'desc:none' });
  assert.equal(t.state.step, 'qty');
  assert.ok(t.messages.some((m) => /What quantity of \*\*Brake pad set\*\*, in sets\? 6 sets in stock\./.test(m.text)), 'the unit in words');
  t = await proformaTurn(port, t.state, { text: '10' });
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /Only 6 sets in stock against 10 sets/.test(m.text)));
  assert.equal(t.state.step, 'discount');
});

test('typing through: a new company by GSTIN with its address filled in, a new product, ₹ discount, email', async () => {
  const { port, created } = fakePort();
  const end = await talk(port, [
    ['company', { text: 'Kaveri Spares' }],
    ['gstin', { text: '29aakcs4821m1z1' }], // a wrong check character first
    ['gstin', { text: '33AAACC1206D1ZN' }], // a customer already: taken, not added twice
  ]);
  assert.equal(end.state.customer?.id, '11', 'a GSTIN on file is that customer');

  const { port: p2, created: c2 } = fakePort();
  const valid = KAVERI_GSTIN;
  const t = await talk(p2, [
    ['company', { text: 'Kaveri Spares' }],
    ['gstin', { text: valid }],
  ]);
  assert.equal(t.state.step, 'address');
  const card = t.messages.find((m) => m.card?.type === 'customer');
  assert.equal(card?.card?.type === 'customer' && card.card.customer.address, '9 Industrial Estate', 'the address the GSTIN gives');
  assert.equal(t.state.customer?.stateCode, '29');

  const end2 = await talk(p2, [
    ['company', { text: 'Kaveri Spares' }],
    ['gstin', { text: valid }],
    ['address', { choice: 'addr:ok' }],
    ['kind', { text: 'goods' }],
    ['product', { text: 'Clutch plate 4 nos ₹200 off' }],
    ['new-hsn', { choice: 'hsn:8708' }], // the code brings its 28% and its unit
    ['new-rate', { text: '1,500' }],
    ['more', { text: 'no' }],
    ['review', { text: 'yes' }],
    ['send', { text: 'email' }],
    ['email', { text: 'buyer@kaveri.example' }],
  ]);
  assert.equal(end2.state.step, 'done');
  const st = c2[0];
  assert.equal(st.customer?.id, null);
  assert.equal(st.customer?.gstin, valid);
  assert.equal(st.customer?.treatment, 'registered');
  assert.deepEqual(
    st.lines.map((l) => [l.itemId, l.name, l.hsnSac, l.gstRatePct, l.uqc, l.ratePaise, l.qty, l.discountPct]),
    [[null, 'Clutch plate', '8708', 28, 'NOS', 1500_00, 4, 3.3333]],
    '₹200 off ₹6,000 is 3.3333%',
  );
  assert.equal(st.email, 'buyer@kaveri.example');
  assert.equal(created.length, 0);
});

test('an unregistered buyer: the state comes from the address, or is asked', async () => {
  const { port } = fakePort();
  // B2C: no GST number is asked; the address gives the state.
  let t = await talk(port, [
    ['company', { text: 'Walk-in Garage' }],
    ['address-text', { text: 'Shop 3, Gandhi Road, Bengaluru 560001' }],
  ], null, 'b2c');
  assert.equal(t.state.step, 'kind');
  assert.equal(t.state.customer?.stateCode, '29');
  assert.equal(t.state.customer?.pincode, '560001');
  assert.equal(t.state.customer?.treatment, 'unregistered');
  assert.equal(t.state.invoiceType, 'b2c');

  // B2B, then "not registered": it becomes B2C, and the state is asked when the address names none.
  t = await talk(port, [
    ['company', { text: 'Corner Shop' }],
    ['gstin', { text: 'not registered' }],
    ['address-text', { text: '14 Main Street' }],
    ['state', { text: 'Kerala' }],
  ]);
  assert.equal(t.state.customer?.stateCode, '32');
  assert.equal(t.state.invoiceType, 'b2c', 'a buyer with no GSTIN takes a B2C invoice');
});

test('question 1: the five types, typed or tapped; a company named first is kept and the type asked for it', async () => {
  const { port } = fakePort();
  let t = await proformaTurn(port, null, null);
  t = await proformaTurn(port, t.state, { text: 'Kaveri Spares' });
  assert.deepEqual([t.state.step, t.state.seed], ['type', 'Kaveri Spares'], 'a name, not a type: kept, and the type asked for it');
  assert.ok(t.messages.some((m) => /for \*\*Kaveri Spares\*\*/.test(m.text)));
  t = await proformaTurn(port, t.state, { text: '3' });
  assert.equal(t.state.invoiceType, 'export');
  assert.deepEqual([t.state.step, t.state.customer?.name, t.state.customer?.treatment, t.state.customer?.stateCode], ['country', 'Kaveri Spares', 'overseas', '96']);
  // "An export proforma for …": question 1 from the request, and the company taken up.
  t = await proformaTurn(port, null, { text: 'make an export proforma for Gulf Fleet' });
  assert.deepEqual([t.state.invoiceType, t.state.step, t.state.customer?.name], ['export', 'country', 'Gulf Fleet']);
  // Neither a type nor a name: asked again.
  t = await proformaTurn(port, (await proformaTurn(port, null, null)).state, { text: 'yes' });
  assert.equal(t.state.step, 'type');
  assert.ok(t.messages.some((m) => m.tone === 'warn'));
  // Each type's company question lists only the customers who take it.
  const b2b = await talk(port, [['company', { choice: 'cust:existing' }]], null, 'b2b');
  assert.ok(b2b.messages.some((m) => m.options?.some((o) => o.id === 'cust:11')), 'Ravi Motors takes B2B');
  const exp = await talk(port, [['company', { choice: 'cust:existing' }]], null, 'export');
  assert.ok(!exp.messages.some((m) => m.options?.some((o) => o.id === 'cust:11')), 'Ravi Motors is not offered for an export');
});

test('an export: the country, an address abroad, then under the LUT or with IGST', async () => {
  const { port, created } = fakePort();
  const t = await talk(port, [
    ['company', { text: 'Gulf Fleet Services LLC' }],
    ['country', { text: 'india' }],
    ['country', { text: 'Dubai' }],
    ['address-text', { text: 'PO Box 4411, Jebel Ali, Dubai 600002' }],
    ['export-tax', { text: 'hmm' }],
    ['export-tax', { choice: 'tax:lut' }],
    ['kind', { choice: 'kind:goods' }],
    ['product', { choice: 'item:1' }],
    ['qty', { text: '4' }],
    ['discount', { choice: 'disc:none' }],
  ], null, 'export');
  assert.ok(t.messages.some((m) => /no IGST \(GST 18%, zero-rated\)/.test(m.text)), t.messages.map((m) => m.text).join(' | '));
  let end = t;
  for (const a of [{ choice: 'more:no' }, { choice: 'terms:advance' }, { choice: 'review:ok' }, { choice: 'send:none' }]) end = await proformaTurn(port, end.state, a);
  assert.equal(end.state.step, 'done');
  assert.equal(created[0].paymentTerms, '100% advance');
  const c = created[0].customer!;
  assert.deepEqual([c.treatment, c.country, c.stateCode, c.gstin, c.pincode], ['overseas', 'AE', '96', null, null], 'abroad: no PIN code, the place of supply 96');
  assert.deepEqual([created[0].invoiceType, created[0].exportWithTax], ['export', false]);

  // IGST paid, typed.
  const igst = await talk(port, [['company', { text: 'Colombo Auto' }], ['country', { choice: 'country:LK' }], ['address-text', { choice: 'addr:skip' }], ['export-tax', { text: 'with IGST' }]], null, 'export');
  assert.deepEqual([igst.state.step, igst.state.exportWithTax], ['kind', true]);
  // No LUT in force: nothing to choose, IGST paid, and said why.
  const { port: noLut } = fakePort({ exports: { lutArn: null, lutGap: 'No LUT is declared for the organisation', defaultWithTax: true } });
  const n = await talk(noLut, [['company', { text: 'Gulf Fleet' }], ['country', { choice: 'country:AE' }], ['address-text', { choice: 'addr:skip' }]], null, 'export');
  assert.deepEqual([n.state.step, n.state.exportWithTax], ['kind', true]);
  assert.ok(n.messages.some((m) => m.tone === 'warn' && /No LUT is declared for the organisation, so this export pays IGST/.test(m.text)));
});

test('an SEZ unit needs its GSTIN, and is an SEZ unit whatever the record calls it', async () => {
  const { port } = fakePort();
  let t = await talk(port, [['company', { text: 'Falcon Exports' }]], null, 'sez');
  assert.equal(t.state.step, 'gstin');
  assert.ok(!t.messages.some((m) => m.options?.some((o) => o.id === 'gst:none')), '"not registered" is not offered');
  t = await proformaTurn(port, t.state, { text: 'not registered' });
  assert.equal(t.state.step, 'gstin', 'refused');
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /A unit in a Special Economic Zone is registered for GST/.test(m.text)));
  t = await proformaTurn(port, t.state, { text: KAVERI_GSTIN });
  assert.deepEqual([t.state.step, t.state.customer?.treatment, t.state.invoiceType], ['address', 'sez', 'sez']);
});

test('a customer who takes another type: the type follows them and is told; the type changed from the review', async () => {
  const { port } = fakePort();
  let t = await talk(port, [['company', { choice: 'cust:11' }]], null, 'b2c');
  assert.equal(t.state.invoiceType, 'b2b');
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /Ravi Motors\*\* is a registered business \(33AAACC1206D1ZN\), so this is a B2B invoice rather than a B2C invoice/.test(m.text)),
    t.messages.map((m) => m.text).join(' | '));
  // B2C, then a GSTIN typed: a business, so B2B.
  t = await talk(port, [['company', { text: `Kaveri Spares ${KAVERI_GSTIN}` }]], null, 'b2c');
  assert.equal(t.state.invoiceType, 'b2b');
  assert.equal(t.state.customer?.treatment, 'registered');

  // From the review.
  t = await talk(port, [
    ['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:service' }], ['product', { choice: 'item:3' }], ['qty', { text: '1' }],
    ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['review', { choice: 'review:change' }],
  ]);
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'chg:type' && o.hint === 'B2B')));
  t = await proformaTurn(port, t.state, { choice: 'chg:type' });
  assert.equal(t.state.step, 'type');
  // A bill of supply: Ravi Motors may take one, so they stay and it is back to the review.
  const bos = await proformaTurn(port, t.state, { choice: 'type:bos' });
  assert.deepEqual([bos.state.step, bos.state.customer?.id, bos.state.invoiceType], ['review', '11', 'bos']);
  // An export: Ravi Motors is in India, so the customer is asked again; the items stay.
  const exp = await proformaTurn(port, t.state, { choice: 'type:export' });
  assert.deepEqual([exp.state.step, exp.state.customer, exp.state.invoiceType, exp.state.lines.length], ['company', null, 'export', 1]);
  assert.ok(exp.messages.some((m) => /Ravi Motors\*\* is a registered business .*can't take an Export invoice/.test(m.text)));
  // A company being added keeps its name, and is asked what the new type needs.
  const review = await talk(port, [
    ['company', { text: 'Kaveri Spares' }], ['address-text', { text: '9 Beach Road, Chennai 600001' }], ['kind', { choice: 'kind:service' }], ['product', { choice: 'item:3' }],
    ['qty', { text: '1' }], ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['review', { choice: 'review:change' }], ['change', { choice: 'chg:type' }],
    ['type', { choice: 'type:b2b' }],
  ], null, 'b2c');
  assert.deepEqual([review.state.step, review.state.customer?.name, review.state.customer?.id], ['gstin', 'Kaveri Spares', null]);
});

test('a bill of supply takes only what carries no GST; a new product is asked exempt, nil-rated or non-GST', async () => {
  const dal: PortItem = { id: '30', kind: 'goods', name: 'Tur dal', sku: null, hsnSac: '0713', uqc: 'KGS', ratePaise: 120_00, gstRatePct: 0, taxPref: 'exempt' };
  const all = [...ITEMS, dal];
  const { port, created } = fakePort({
    async items(k) { return all.filter((i) => i.kind === k); },
    async item(id) { return all.find((i) => i.id === id) ?? null; },
    async popularItems(k) { return all.filter((i) => i.kind === k); },
  });
  let t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }]], null, 'bos');
  assert.equal(t.state.step, 'product');
  assert.deepEqual(t.messages.flatMap((m) => m.options ?? []).map((o) => o.id), ['item:30', 'chg:type'], 'only the exempt item, and a way out');
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'item:30' && /Exempt$/.test(o.hint ?? ''))));
  t = await proformaTurn(port, t.state, { choice: 'item:1' });
  assert.equal(t.state.step, 'product');
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /Brake pad set\*\* carries GST 18%, so it can't go on a bill of supply/.test(m.text)));
  t = await proformaTurn(port, t.state, { text: 'tur dal 10 kgs' });
  assert.equal(t.state.step, 'desc');
  t = await proformaTurn(port, t.state, { text: 'Unpolished, 25 kg bags' });
  assert.equal(t.state.step, 'discount');
  assert.equal(t.state.draft?.details, 'Unpolished, 25 kg bags');
  t = await proformaTurn(port, t.state, { choice: 'disc:none' });
  assert.ok(t.messages.some((m) => /no GST \(exempt\)/.test(m.text)), t.messages.map((m) => m.text).join(' | '));
  t = await proformaTurn(port, t.state, { choice: 'more:yes' });
  t = await proformaTurn(port, t.state, { choice: 'kind:goods' });
  t = await proformaTurn(port, t.state, { text: 'Fresh coriander 5 kgs' });
  assert.equal(t.state.step, 'new-hsn');
  t = await proformaTurn(port, t.state, { choice: 'hsn:8708' });
  assert.equal(t.state.step, 'new-gst', 'its rate is not taken from the HSN list');
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /gives 8708 GST at 28%/.test(m.text)));
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'pref:nil')));
  t = await proformaTurn(port, t.state, { text: '18' });
  assert.equal(t.state.step, 'new-gst', 'a rate is refused');
  t = await proformaTurn(port, t.state, { text: 'nil rated' });
  assert.equal(t.state.step, 'new-rate');
  t = await proformaTurn(port, t.state, { text: '40' });
  assert.equal(t.state.step, 'desc');
  t = await proformaTurn(port, t.state, { text: 'none' });
  assert.equal(t.state.step, 'discount');
  for (const a of [{ choice: 'disc:none' }, { choice: 'more:no' }, { text: 'net 30' }, { choice: 'review:ok' }, { choice: 'send:none' }]) t = await proformaTurn(port, t.state, a);
  assert.equal(t.state.step, 'done');
  assert.deepEqual(created[0].lines.map((l) => [l.name, l.gstRatePct, l.taxPref ?? null, l.details]), [['Tur dal', 0, 'exempt', 'Unpolished, 25 kg bags'], ['Fresh coriander', 0, 'nil', null]]);
  assert.equal(created[0].paymentTerms, 'net_30', '"net 30" typed is the preset');
  assert.equal(created[0].invoiceType, 'bos');
});

test('a request that names the company answers question 2 once the type is given; changes and Start over work from the review', async () => {
  const { port, created } = fakePort();
  let t = await proformaTurn(port, null, { text: 'make a proforma for ravi motors' });
  assert.equal(t.state.step, 'type', 'the type is asked first');
  assert.equal(t.state.seed, 'ravi motors');
  const likely = t.messages.flatMap((m) => m.options ?? []).find((o) => o.primary);
  assert.equal(likely?.id, 'type:b2b', 'Ravi Motors is registered: B2B is the likely type');
  assert.ok(t.messages.some((m) => /for \*\*Ravi Motors\*\*/.test(m.text)), 'asked for Ravi Motors');
  t = await proformaTurn(port, t.state, { choice: 'type:b2b' });
  assert.equal(t.state.customer?.id, '11', 'question 2 answered from the request');
  assert.equal(t.state.seed, null);
  assert.equal(t.state.step, 'kind');
  t = await proformaTurn(port, t.state, { text: 'oil filter x 3 10%' });
  assert.equal(t.state.step, 'desc', 'product, quantity and discount in one answer: only the description asked');
  t = await proformaTurn(port, t.state, { choice: 'desc:none' });
  assert.equal(t.state.step, 'more');
  assert.deepEqual(t.state.lines.map((l) => [l.name, l.qty, l.discountPct]), [['Oil filter', 3, 10]]);
  t = await proformaTurn(port, t.state, { text: 'fitting labour 2 hours' });
  t = await proformaTurn(port, t.state, { choice: 'desc:none' });
  assert.equal(t.state.step, 'discount', 'the next product named straight away, with its quantity');
  assert.deepEqual([t.state.draft?.name, t.state.draft?.qty], ['Fitting labour', 2]);
  t = await proformaTurn(port, t.state, { choice: 'disc:none' });
  t = await proformaTurn(port, t.state, { choice: 'more:no' });
  assert.equal(t.state.step, 'terms');
  t = await proformaTurn(port, t.state, { choice: 'terms:none' });
  assert.equal(t.state.step, 'review');
  t = await proformaTurn(port, t.state, { choice: 'review:change' });
  t = await proformaTurn(port, t.state, { choice: 'chg:line:0' });
  assert.equal(t.state.step, 'qty');
  t = await proformaTurn(port, t.state, { text: '5' });
  t = await proformaTurn(port, t.state, { text: 'no discount' });
  assert.equal(t.state.step, 'review', 'a changed line goes back to the review');
  assert.deepEqual(t.state.lines.map((l) => [l.name, l.qty, l.discountPct]), [['Oil filter', 5, 0], ['Fitting labour', 2, 0]], 'and back in its place');
  t = await proformaTurn(port, t.state, { choice: 'review:change' });
  t = await proformaTurn(port, t.state, { choice: 'chg:remove:1' });
  assert.deepEqual(t.state.lines.map((l) => l.name), ['Oil filter']);
  t = await proformaTurn(port, t.state, { choice: 'restart' });
  assert.equal(t.state.step, 'type');
  assert.equal(t.state.lines.length, 0);
  assert.equal(created.length, 0, 'nothing made along the way');
});

test('typed answers a question cannot use are asked again, not guessed', async () => {
  const { port } = fakePort();
  let t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:2' }], ['desc', { choice: 'desc:none' }]]);
  assert.equal(t.state.step, 'qty');
  t = await proformaTurn(port, t.state, { text: 'lots' });
  assert.equal(t.state.step, 'qty');
  assert.equal(t.messages[0].tone, 'warn');
  t = await proformaTurn(port, t.state, { text: '4' });
  t = await proformaTurn(port, t.state, { text: '₹5000' });
  assert.equal(t.state.step, 'discount', 'a discount above the line is refused');
  assert.match(t.messages[0].text, /more than the line/);
  // Payment terms typed in the business's own words are kept as they are; "none" leaves them out.
  t = await proformaTurn(port, t.state, { choice: 'disc:none' });
  t = await proformaTurn(port, t.state, { choice: 'more:no' });
  assert.equal(t.state.step, 'terms');
  t = await proformaTurn(port, t.state, { text: '60% advance, 30% against survey completion, 10% report submitted on the portal' });
  assert.deepEqual([t.state.step, t.state.paymentTerms], ['review', '60% advance, 30% against survey completion, 10% report submitted on the portal']);
});

test('the independent check\'s cases: a casual yes, a name that starts with Client, a ₹0 item, a rate changed, a 75 asked', async () => {
  // "yes please" at the address keeps the GST address; it is never saved as the address.
  const { port } = fakePort();
  let t = await talk(port, [['company', { text: 'Kaveri Spares' }], ['gstin', { text: KAVERI_GSTIN }], ['address', { text: 'yes please' }]]);
  assert.equal(t.state.step, 'kind');
  assert.equal(t.state.customer?.address, '9 Industrial Estate');
  t = await talk(port, [['company', { text: 'Kaveri Spares' }], ['gstin', { text: KAVERI_GSTIN }], ['address', { text: 'hmm' }]]);
  assert.equal(t.state.step, 'address', 'something that is neither yes nor an address is asked again');
  assert.equal(t.state.customer?.address, '9 Industrial Estate');
  t = await talk(port, [['company', { text: 'Kaveri Spares' }], ['gstin', { text: KAVERI_GSTIN }], ['address', { text: 'No 4, MG Road, Bengaluru 560001' }]]);
  assert.equal(t.state.customer?.address, 'No 4, MG Road, Bengaluru 560001', 'an address starting "No" is an address');
  assert.equal(t.state.customer?.pincode, '560001');

  // A company named "Client …" keeps its first word; "for …" is dropped.
  t = await talk(port, [['company', { text: 'Client Solutions Pvt Ltd' }]]);
  assert.equal(t.state.customer?.name, 'Client Solutions Pvt Ltd');
  t = await talk(port, [['company', { text: 'for Sharma Traders' }]]);
  assert.equal(t.state.customer?.name, 'Sharma Traders');

  // At the review, something typed that is neither yes nor a change is asked again.
  {
    const r = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:service' }], ['product', { choice: 'item:3' }], ['qty', { text: '1' }], ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['review', { text: 'hmm' }]]);
    assert.equal(r.state.step, 'review');
    assert.equal(r.input.kind, 'text', 'the review takes a typed answer');
    assert.ok(r.messages.some((m) => m.tone === 'warn' && /Looks right/.test(m.text)));
    const c = await proformaTurn(port, r.state, { text: 'change the quantity' });
    assert.equal(c.state.step, 'change');
  }

  // An item with no price is asked its rate; a rate said with the product is used.
  const free: PortItem = { id: '9', kind: 'goods', name: 'Wiper blade', sku: null, hsnSac: '8512', uqc: 'NOS', ratePaise: 0, gstRatePct: 18 };
  const { port: p2 } = fakePort({ async items(kind) { return [...ITEMS, free].filter((i) => i.kind === kind); }, async item(id) { return [...ITEMS, free].find((i) => i.id === id) ?? null; } });
  t = await talk(p2, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:9' }]]);
  assert.equal(t.state.step, 'new-rate', 'a ₹0 item is not quoted free');
  t = await talk(p2, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { text: 'oil filter 4 nos @ ₹240' }], ['desc', { choice: 'desc:none' }]]);
  assert.deepEqual([t.state.draft?.ratePaise, t.state.draft?.qty, t.state.step], [240_00, 4, 'discount']);

  // "75" could be ₹75 or 75%: both offered; each works.
  t = await proformaTurn(p2, t.state, { text: '75' });
  assert.equal(t.state.step, 'discount');
  const asked = t.messages.find((m) => m.options?.some((o) => o.id === 'disc:amt:7500'));
  assert.ok(asked && asked.options!.some((o) => o.id === 'disc:75'));
  t = await proformaTurn(p2, t.state, { choice: 'disc:amt:7500' });
  assert.deepEqual(t.state.lines.map((l) => [l.discountLabel, l.discountPct]), [['₹75.00 off', 7.8125]], '₹75 off ₹960');

  // The rate changed from the review: the quantity stays, the ₹ discount is worked out on the new rate.
  t = await proformaTurn(p2, t.state, { choice: 'more:no' });
  t = await proformaTurn(p2, t.state, { choice: 'terms:none' });
  t = await proformaTurn(p2, t.state, { choice: 'review:change' });
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'chg:rate:0')));
  t = await proformaTurn(p2, t.state, { choice: 'chg:rate:0' });
  assert.equal(t.state.step, 'new-rate');
  t = await proformaTurn(p2, t.state, { text: '300' });
  assert.equal(t.state.step, 'review');
  assert.deepEqual(t.state.lines.map((l) => [l.ratePaise, l.qty, l.discountLabel, l.discountPct]), [[300_00, 4, '₹75.00 off', 6.25]]);
});

test('a different customer from the review does not keep the first one\'s email or number', async () => {
  const { port, created } = fakePort();
  let t = await talk(port, [
    ['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:service' }], ['product', { choice: 'item:3' }], ['qty', { text: '1' }],
    ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['review', { choice: 'review:ok' }],
  ]);
  // Email chosen: Ravi's address on file is taken; then back to change the customer.
  const { port: failing } = fakePort({ async create() { throw Object.assign(new Error('PIN code must be six digits.'), { status: 400 }); } });
  t = await proformaTurn(failing, t.state, { choice: 'send:email' });
  assert.equal(t.state.step, 'review', 'a refused save goes back to the review');
  assert.equal(t.state.email, 'accounts@ravi.example');
  t = await proformaTurn(port, t.state, { choice: 'review:change' });
  t = await proformaTurn(port, t.state, { choice: 'chg:customer' });
  assert.deepEqual([t.state.email, t.state.phone, t.state.sendBy, t.state.step], [null, null, null, 'company']);
  assert.equal(created.length, 0);
});

test('a send that fails after the save still says the proforma is made; a GST record with odd fields does not jam the conversation', async () => {
  const { port, created } = fakePort({ async send() { throw new Error('socket hang up'); } });
  const t = await talk(port, [
    ['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:service' }], ['product', { choice: 'item:3' }], ['qty', { text: '1' }],
    ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['review', { choice: 'review:ok' }],
    ['send', { choice: 'send:email' }],
  ]);
  assert.equal(t.state.step, 'done');
  assert.equal(created.length, 1);
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /PI\/26-27\/0003 is made, but sending it failed/.test(m.text)));

  const { port: odd } = fakePort({
    async lookupGstin() {
      return {
        legalName: 'X'.repeat(260), tradeName: null, status: 'Active', taxpayerType: 'SEZ Developer', constitution: 'Y'.repeat(90),
        registeredOn: '01/04/2019', address: { line: 'Z'.repeat(700), city: null, district: 'Bengaluru Urban', stateCode: '29', pincode: '56 0058' }, source: 'gst-system',
      };
    },
  });
  const g = await talk(odd, [['company', { text: 'Odd Co' }], ['gstin', { text: KAVERI_GSTIN }]]);
  assert.equal(g.state.step, 'address');
  const c = BotStateSchema.parse(JSON.parse(JSON.stringify(g.state))).customer!;
  assert.deepEqual([c.legalName?.length, c.constitution?.length, c.address?.length, c.registeredOn, c.pincode, c.city, c.treatment],
    [200, 60, 500, null, '560058', 'Bengaluru Urban', 'sez_developer']);
  assert.equal(g.state.invoiceType, 'b2b', 'an SEZ developer pays GST: a B2B invoice');
  assert.ok(!g.messages.some((m) => m.tone === 'warn' && /rather than/.test(m.text)), g.messages.map((m) => m.text).join(' | '));
  // An SEZ invoice asked for a developer: B2B, and told why.
  const s = await talk(odd, [['company', { text: 'Odd Co' }], ['gstin', { text: KAVERI_GSTIN }]], null, 'sez');
  assert.equal(s.state.invoiceType, 'b2b');
  assert.ok(s.messages.some((m) => m.tone === 'warn' && /an SEZ developer, so this is a B2B invoice rather than an SEZ invoice\. Rekonza bills an SEZ developer with GST/.test(m.text)), s.messages.map((m) => m.text).join(' | '));
});

test('the second check\'s cases: a type with whom it is for, the type changed part way through adding a company, "change type" only in so many words', async () => {
  const { port } = fakePort();
  const text = (t: BotTurn) => t.messages.map((m) => m.text).join(' | ');
  const q1 = async () => (await proformaTurn(port, null, null)).state;
  // "Export to Dubai": the type, and Dubai is no company.
  let t = await proformaTurn(port, await q1(), { text: 'export to Dubai' });
  assert.deepEqual([t.state.step, t.state.invoiceType, t.state.seed], ['company', 'export', null], text(t));
  // "B2B for Apex Motors": the type, and the company taken up.
  t = await proformaTurn(port, await q1(), { text: 'B2B for Apex Industries' });
  assert.deepEqual([t.state.step, t.state.invoiceType, t.state.customer?.name], ['gstin', 'b2b', 'Apex Industries'], text(t));
  t = await proformaTurn(port, null, { text: 'create proforma for export customer Gulf Fleet' });
  assert.deepEqual([t.state.step, t.state.invoiceType, t.state.customer?.name], ['country', 'export', 'Gulf Fleet'], text(t));
  t = await proformaTurn(port, null, { text: 'new proforma for an export to Dubai' });
  assert.deepEqual([t.state.step, t.state.invoiceType, t.state.customer], ['company', 'export', null], text(t));
  // Asked which type, "GST invoice for Apex Motors" names the company; a proforma named still turns to invoicing.
  t = await proformaTurn(port, await q1(), { text: 'GST invoice for Apex Motors' });
  assert.deepEqual([t.state.step, t.state.seed], ['type', 'Apex Motors'], text(t));
  t = await proformaTurn(port, await q1(), { text: 'convert PI/26-27/0003 to invoice' });
  assert.equal(t.state.step, 'inv-review', text(t));

  // The type changed while a company is being added: what the new type needs is asked, nothing skipped.
  let a = await talk(port, [['company', { text: 'Nova Buyer' }]], null, 'sez');
  assert.equal(a.state.step, 'gstin');
  a = await proformaTurn(port, a.state, { choice: 'chg:type' });
  a = await proformaTurn(port, a.state, { choice: 'type:b2c' });
  assert.deepEqual([a.state.step, a.state.customer?.name], ['address-text', 'Nova Buyer'], text(a));
  a = await proformaTurn(port, a.state, { choice: 'chg:type' });
  a = await proformaTurn(port, a.state, { choice: 'type:bos' });
  assert.equal(a.state.step, 'gstin', 'a bill of supply asks the GSTIN, or none');
  let x = await talk(port, [['company', { text: 'Lanka Tyres' }]], null, 'export');
  x = await proformaTurn(port, x.state, { choice: 'chg:type' });
  x = await proformaTurn(port, x.state, { choice: 'type:export' });
  assert.equal(x.state.step, 'country', 'the country still to ask');
  // A company added in full keeps its details when the type it takes is tapped again.
  let full = await talk(port, [['company', { text: 'Kaveri Spares' }], ['gstin', { text: KAVERI_GSTIN }], ['address', { choice: 'addr:ok' }]]);
  assert.equal(full.state.step, 'kind', text(full));
  full = await proformaTurn(port, full.state, { choice: 'chg:type' });
  full = await proformaTurn(port, full.state, { choice: 'type:b2b' });
  assert.equal(full.state.step, 'kind', text(full));

  // "Change type" only in so many words.
  let m = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }]]);
  assert.equal(m.state.step, 'product');
  const sw = await proformaTurn(port, m.state, { text: 'Switch type horn relay 10 nos' });
  assert.notEqual(sw.state.step, 'type', text(sw));
  m = await proformaTurn(port, m.state, { choice: 'item:1' });
  m = await proformaTurn(port, m.state, { choice: 'desc:none' });
  assert.equal(m.state.step, 'qty');
  const typed = await proformaTurn(port, m.state, { text: 'change the invoice type' });
  assert.equal(typed.state.step, 'type');
  assert.ok(typed.messages.some((n) => n.tone === 'warn' && /\*\*Brake pad set\*\* was not added yet/.test(n.text)), text(typed));
  m = await proformaTurn(port, m.state, { text: '2' });
  if (m.state.step === 'discount') m = await proformaTurn(port, m.state, { choice: 'disc:none' });
  assert.equal(m.state.step, 'more');
  for (const said of ['another type of item', 'different type of tyre']) assert.notEqual((await proformaTurn(port, m.state, { text: said })).state.step, 'type', said);
});

test('the independent check\'s cases for the type: names with a type\'s word, a way back from the country and the SEZ GSTIN, LUT typed, a note that fits', async () => {
  const { port } = fakePort();
  const text = (t: BotTurn) => t.messages.map((m) => m.text).join(' | ');
  // A company named in the request, its name with "Exports" in it: kept for question 2, the type asked.
  let t = await proformaTurn(port, null, { text: 'make a proforma for Race Auto Exports Pvt Ltd' });
  assert.deepEqual([t.state.step, t.state.invoiceType, t.state.seed], ['type', null, 'Race Auto Exports Pvt Ltd'], text(t));
  t = await proformaTurn(port, t.state, { choice: 'type:b2b' });
  assert.deepEqual([t.state.step, t.state.invoiceType, t.state.customer?.name], ['gstin', 'b2b', 'Race Auto Exports Pvt Ltd'], text(t));
  // Typed at question 1, the same.
  t = await proformaTurn(port, (await proformaTurn(port, null, null)).state, { text: 'Sunrise Exports' });
  assert.deepEqual([t.state.step, t.state.invoiceType, t.state.seed], ['type', null, 'Sunrise Exports']);
  // A customer on file whose whole name is a type's words is that customer.
  const { port: intl } = fakePort({ async customers() { return [{ id: '14', name: 'Exports International', legalName: null, tradeName: null, gstin: null, city: 'Chennai', stateCode: '33', treatment: 'registered' }]; } });
  t = await proformaTurn(intl, (await proformaTurn(intl, null, null)).state, { text: 'Exports International' });
  assert.deepEqual([t.state.step, t.state.invoiceType, t.state.seed], ['type', null, 'Exports International']);
  // "Tax invoice for an SEZ unit" at question 1 is the type, not one to invoice.
  t = await proformaTurn(port, (await proformaTurn(port, null, null)).state, { text: 'tax invoice for an SEZ unit' });
  assert.deepEqual([t.state.step, t.state.invoiceType], ['company', 'sez'], text(t));
  // "Tax invoice" says none of the five: asked which, nothing kept as a name.
  t = await proformaTurn(port, (await proformaTurn(port, null, null)).state, { text: 'tax invoice' });
  assert.deepEqual([t.state.step, t.state.seed], ['type', null]);
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /Which kind of tax invoice/.test(m.text)), text(t));
  t = await proformaTurn(port, t.state, { text: 'Deemed export' });
  assert.equal(t.state.invoiceType, 'b2b', 'a deemed export is billed in India');

  // The country question: a way back to question 1, tapped or typed; "India" names it.
  let c = await talk(port, [['company', { text: 'Kaveri Spares' }]], null, 'export');
  assert.equal(c.state.step, 'country');
  assert.ok(c.messages.some((m) => m.options?.some((o) => o.id === 'chg:type' && o.label === 'Not abroad: change the invoice type')));
  t = await proformaTurn(port, c.state, { text: 'India' });
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /tap \*\*Not abroad: change the invoice type\*\*/.test(m.text)), text(t));
  t = await proformaTurn(port, t.state, { text: 'no' });
  assert.equal(t.state.step, 'country', '"no" is not Norway');
  t = await proformaTurn(port, t.state, { text: 'change the invoice type' });
  assert.equal(t.state.step, 'type', text(t));
  t = await proformaTurn(port, c.state, { choice: 'chg:type' });
  assert.equal(t.state.step, 'type');
  // The SEZ unit's GSTIN: a way back too.
  const z = await talk(port, [['company', { text: 'Falcon Exports' }]], null, 'sez');
  assert.ok(z.messages.some((m) => m.options?.some((o) => o.id === 'chg:type')));
  assert.equal((await proformaTurn(port, z.state, { choice: 'chg:type' })).state.step, 'type');

  // Under the LUT or with IGST, typed: "no tax" is the LUT, not IGST.
  c = await talk(port, [['company', { text: 'Kaveri Spares' }], ['country', { text: 'UAE' }], ['address-text', { text: 'PO Box 4411, Dubai' }]], null, 'export');
  assert.equal(c.state.step, 'export-tax');
  for (const [typed, withTax] of [
    ['no tax', false], ['tax free', false], ["don't pay IGST", false], ['not paid', false], ['under the LUT', false], ['without IGST', false],
    ['with IGST paid', true], ['pay IGST', true], ['IGST', true], ['with tax, claim the refund', true],
  ] as const) {
    const a = await proformaTurn(port, c.state, { text: typed });
    assert.deepEqual([a.state.step, a.state.exportWithTax], ['kind', withTax], `${typed}: ${text(a)}`);
  }

  // A registered customer with no GSTIN on file stays B2B, and the card says nothing of B2C.
  const UIN: BotCustomer = { ...RAVI, id: '13', name: 'Embassy Motor Pool', gstin: null, legalName: null, tradeName: null, treatment: 'uin' };
  const { port: embassy } = fakePort({
    async customers() { return [{ id: '13', name: UIN.name, legalName: null, tradeName: null, gstin: null, city: 'Chennai', stateCode: '33', treatment: 'uin' }]; },
    async customer(id) { return id === '13' ? structuredClone(UIN) : null; },
  });
  const e = await talk(embassy, [['company', { choice: 'cust:13' }]]);
  const card = e.messages.find((m) => m.card?.type === 'customer')?.card;
  assert.ok(card?.type === 'customer' && !/B2C/.test(card.note ?? ''), JSON.stringify(card));
  assert.equal(e.state.invoiceType, 'b2b');
});

test('a customer\'s price list prices the item and offers its discount for the quantity', async () => {
  const { port, created } = fakePort({
    async customerPrices(id) {
      return id === '11' ? { prices: { '1': 900_00 }, discounts: [{ itemId: '1', minQty: 10, discountPct: 7.5 }, { itemId: null, minQty: 100, discountPct: 12 }] } : null;
    },
  });
  let t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }]]);
  assert.ok(t.messages.some((m) => /₹900\.00 per set from Ravi Motors's price list/.test(m.text)), texts(t));
  assert.equal(t.state.draft?.ratePaise, 900_00);
  t = await proformaTurn(port, t.state, { choice: 'desc:none' });
  t = await proformaTurn(port, t.state, { text: '12' });
  const offer = t.messages.at(-1)!.options!;
  assert.deepEqual(offer[0], { id: 'disc:7.5', label: '7.5%', hint: "Ravi Motors's price list", primary: true });
  t = await proformaTurn(port, t.state, { choice: offer[0].id });
  t = await proformaTurn(port, t.state, { choice: 'more:no' });
  t = await proformaTurn(port, t.state, { choice: 'terms:none' });
  t = await proformaTurn(port, t.state, { choice: 'review:ok' });
  t = await proformaTurn(port, t.state, { choice: 'send:none' });
  assert.deepEqual(created[0].lines.map((l) => [l.ratePaise, l.qty, l.discountPct]), [[900_00, 12, 7.5]]);
});

test('a service is asked as a service; with none for sale in Items, that is said, and goods offered instead', async () => {
  const toKind = async (port: ProformaPort, kind: 'goods' | 'service') => {
    let t = await proformaTurn(port, null, { text: 'b2b' });
    t = await proformaTurn(port, again(t.state), { choice: 'cust:11' });
    assert.equal(t.state.step, 'kind', texts(t));
    return proformaTurn(port, again(t.state), { choice: `kind:${kind}` });
  };
  // Services on file: listed, and asked as a service, not a product.
  const { port } = fakePort();
  let t = await toKind(port, 'service');
  assert.equal(t.state.step, 'product');
  const asked = t.messages.at(-1)!;
  assert.match(asked.text, /^\*\*6\. Service\*\*/);
  assert.match(asked.text, /Which service\? Pick from your list/);
  assert.ok(asked.options?.some((o) => o.id === 'item:3'));
  assert.equal(t.input?.placeholder, 'Service name, like "Installation charges"');

  // None for sale (none yet, or only bought, or archived): said so, no "pick from your list" over nothing.
  const none = fakePort({ async popularItems(k) { return ITEMS.filter((i) => i.kind === k && k === 'goods'); }, async items(k) { return ITEMS.filter((i) => i.kind === k && k === 'goods'); } });
  t = await toKind(none.port, 'service');
  const empty = t.messages.at(-1)!;
  assert.match(empty.text, /^\*\*6\. Service\*\*/);
  assert.match(empty.text, /You have no services for sale in Items yet\. Type the service's name/);
  assert.doesNotMatch(empty.text, /Pick from your list/);
  assert.deepEqual(empty.options?.map((o) => o.id), ['kind:goods'], 'goods offered, in case Service was tapped by mistake');
  // Tapped: goods listed.
  const goods = await proformaTurn(none.port, again(t.state), { choice: 'kind:goods' });
  assert.equal(goods.state.step, 'product');
  assert.equal(goods.state.draft?.kind, 'goods');
  assert.match(goods.messages.at(-1)!.text, /^\*\*6\. Product\*\*\s+Which goods\? Pick from your list/);
  assert.equal(goods.input?.placeholder, 'Product name (you can add "10 numbers 5%")');
  // A new service typed: added as a service.
  t = await proformaTurn(none.port, again(t.state), { text: 'Annual maintenance' });
  assert.equal(t.state.draft?.kind, 'service', texts(t));
  assert.notEqual(t.state.step, 'product', texts(t));
});

test('an item whose whole name has numbers in it is that item, not a quantity of another', async () => {
  const bag: PortItem = { id: '20', kind: 'goods', name: 'Cement 50 kg bag', sku: null, hsnSac: '2523', uqc: 'BAG', ratePaise: 400_00, gstRatePct: 28 };
  const { port } = fakePort({ async items(kind) { return [...ITEMS, bag].filter((i) => i.kind === kind); } });
  let t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { text: 'cement 50 kg bag' }], ['desc', { choice: 'desc:none' }]]);
  assert.deepEqual([t.state.draft?.itemId, t.state.draft?.qty, t.state.step], ['20', undefined, 'qty'], 'the quantity still asked');
  t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { text: 'Cement 50 kg bag 10 nos' }], ['desc', { choice: 'desc:none' }]]);
  assert.deepEqual([t.state.draft?.itemId, t.state.draft?.qty, t.state.step], ['20', 10, 'discount']);
  t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { text: 'Cement 50 kg bag 10 numbers' }], ['desc', { choice: 'desc:none' }]]);
  assert.deepEqual([t.state.draft?.itemId, t.state.draft?.qty, t.state.step], ['20', 10, 'discount'], '"numbers", as the placeholder says it');
});

// ── The client's points of 23 December: new or existing, four letters, the form, the description, payment terms, no short forms ──

test('units are said in words, never their codes; payment terms read as a person reads them', () => {
  assert.deepEqual([uqcWords('NOS'), uqcWords('NOS', 1), uqcWords('SET'), uqcWords('SET', 1), uqcWords('MTR'), uqcWords('pcs'), uqcWords('KGS', 2)],
    ['Numbers', 'Number', 'Sets', 'Set', 'Metres', 'Pieces', 'Kilograms']);
  assert.equal(uqcWords('OTH'), '', 'a service\'s "others" has no word');
  assert.equal(uqcWords('HRS'), 'HRS', 'a unit the list does not know, as written');
  assert.deepEqual([qtyWithUnit(4, 'NOS'), qtyWithUnit(1, 'SET'), qtyWithUnit(2.5, 'MTR'), qtyWithUnit(1, 'OTH')], ['4 Numbers', '1 Set', '2.5 Metres', '1']);
  assert.deepEqual([termsText('net_30'), termsText('due_on_receipt'), termsText('60% advance, 40% on delivery')], ['Net 30', 'Due on Receipt', '60% advance, 40% on delivery']);
});

test('question 2: existing or new; an existing customer by the first four letters; a new one on the New Customer form', async () => {
  const MORE = [
    { id: '11', name: 'Ravi Motors', legalName: RAVI.legalName, tradeName: null, gstin: RAVI.gstin, city: 'Chennai', stateCode: '33', treatment: 'registered' as const },
    { id: '12', name: 'Ravindra Auto Parts', legalName: null, tradeName: null, gstin: null, city: 'Madurai', stateCode: '33', treatment: 'unregistered' as const },
    { id: '13', name: 'M/s. Kumar Steels', legalName: null, tradeName: null, gstin: null, city: 'Salem', stateCode: '33', treatment: 'registered' as const },
  ];
  const { port } = fakePort({ newCustomerForm: true, async customers() { return MORE; } });
  let t = await talk(port, []);
  assert.equal(t.state.step, 'company');
  assert.match(t.messages.at(-1)!.text, /^\*\*2\. Customer\*\*\s+Is this proforma for an existing customer or a new one\?/);
  t = await proformaTurn(port, again(t.state), { text: 'existing' });
  assert.deepEqual([t.state.step, t.state.custMode], ['company', 'existing'], 'typed, the same as tapped');
  // Fewer than four letters: asked for four.
  let r = await proformaTurn(port, again(t.state), { text: 'Ra' });
  assert.ok(r.messages.some((m) => m.tone === 'warn' && /first four letters/.test(m.text)), texts(r));
  // Four letters: every name that starts with them, and a way to a new customer.
  r = await proformaTurn(port, again(t.state), { text: 'Ravi' });
  assert.equal(r.state.step, 'company-pick');
  assert.deepEqual(r.messages.at(-1)!.options!.map((o) => o.id), ['cust:11', 'cust:12', 'cust:new']);
  assert.match(r.messages.at(-1)!.text, /These customers' names start with "Ravi"/);
  r = await proformaTurn(port, again(r.state), { choice: 'cust:11' });
  assert.deepEqual([r.state.customer?.id, r.state.step], ['11', 'kind']);
  // "M/s." and a word inside the name count: "kuma" finds M/s. Kumar Steels.
  r = await proformaTurn(port, again(t.state), { text: 'kuma' });
  assert.deepEqual(r.messages.at(-1)!.options!.map((o) => o.id), ['cust:13', 'cust:new']);
  // None starts so: said, with the way to a new one.
  r = await proformaTurn(port, again(t.state), { text: 'Zebra' });
  assert.equal(r.state.step, 'company');
  assert.ok(r.messages.some((m) => m.tone === 'warn' && /No customer's name starts with "Zebra"/.test(m.text) && m.options?.some((o) => o.id === 'cust:new')), texts(r));

  // A new one: the GST number, then the New Customer form with it, in a tab of its own.
  t = await talk(port, [['company', { choice: 'cust:new' }]]);
  assert.deepEqual([t.state.step, t.state.custMode], ['gstin', 'new']);
  assert.match(t.messages.at(-1)!.text, /new customer's GST number\? Their name and address are read from it on the New Customer form/);
  t = await proformaTurn(port, again(t.state), { text: KAVERI_GSTIN });
  assert.equal(t.state.step, 'new-customer');
  const open = t.messages.at(-1)!.options!.find((o) => o.id === 'newcust:open')!;
  const url = new URL(open.href!, 'https://x.example');
  assert.equal(url.pathname, '/sales/customers/new');
  assert.deepEqual([url.searchParams.get('from'), url.searchParams.get('ref'), url.searchParams.get('gstin'), url.searchParams.get('treatment')], ['proforma', t.state.key, KAVERI_GSTIN, 'registered']);
  assert.ok(t.messages.at(-1)!.options!.some((o) => o.id === 'newcust:saved'));
  // Not saved yet: "I've saved it" finds nobody with the number, and says so.
  let n = await proformaTurn(port, again(t.state), { choice: 'newcust:saved' });
  assert.equal(n.state.step, 'new-customer');
  assert.ok(n.messages.some((m) => m.tone === 'warn' && new RegExp(`No customer has the GST number ${KAVERI_GSTIN} yet`).test(m.text)));
  // The form says it saved (the chat window sends the customer's id): carried on with them.
  n = await proformaTurn(port, again(t.state), { choice: 'cust:11' });
  assert.deepEqual([n.state.customer?.id, n.state.step], ['11', 'kind']);
  // Not registered for GST: the form, as for a buyer with none (and a B2B buyer with none is B2C).
  t = await talk(port, [['company', { choice: 'cust:new' }], ['gstin', { choice: 'gst:none' }]]);
  assert.deepEqual([t.state.step, t.state.invoiceType], ['new-customer', 'b2c']);
  assert.equal(new URL(t.messages.at(-1)!.options!.find((o) => o.id === 'newcust:open')!.href!, 'https://x.example').searchParams.get('gstin'), null);
  // An export or B2C buyer has no GST number to ask: the form straight away.
  t = await talk(port, [['company', { choice: 'cust:new' }]], null, 'export');
  assert.equal(t.state.step, 'new-customer');
  assert.equal(new URL(t.messages.at(-1)!.options!.find((o) => o.id === 'newcust:open')!.href!, 'https://x.example').searchParams.get('treatment'), 'overseas');
  // A GST number pasted at question 2 that is not on file: the form, with it.
  t = await talk(port, [['company', { text: KAVERI_GSTIN }]]);
  assert.equal(t.state.step, 'new-customer');
  // One that is on file: that customer.
  t = await talk(port, [['company', { text: RAVI.gstin! }]]);
  assert.equal(t.state.customer?.id, '11');

  // On the demo, which saves nothing, a new customer's name and details are asked in the chat.
  const { port: demoLike } = fakePort();
  t = await talk(demoLike, [['company', { choice: 'cust:new' }]]);
  assert.deepEqual([t.state.step, t.state.custMode], ['company', 'new']);
  assert.match(t.messages.at(-1)!.text, /new customer's name, as it should print/);
  t = await proformaTurn(demoLike, again(t.state), { text: 'Kaveri Spares' });
  assert.deepEqual([t.state.step, t.state.customer?.name, t.state.customer?.id], ['gstin', 'Kaveri Spares', null]);
});

test('question 7: the description, from Items or typed, kept on the line, and changed from the review', async () => {
  const WITH: PortItem[] = ITEMS.map((i) => (i.id === '1' ? { ...i, description: 'Front axle set of four\nCeramic, low dust' } : i));
  const { port, created } = fakePort({ async items(k) { return WITH.filter((i) => i.kind === k); }, async item(id) { return WITH.find((i) => i.id === id) ?? null; }, async popularItems(k) { return WITH.filter((i) => i.kind === k); } });
  let t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }]]);
  assert.equal(t.state.step, 'desc');
  const asked = t.messages.at(-1)!;
  assert.match(asked.text, /^\*\*7\. Description\*\*/);
  assert.match(asked.text, /Items keeps this description:/);
  assert.match(asked.text, /> Front axle set of four {2}\n> Ceramic, low dust/, 'each line of it shown');
  assert.deepEqual(asked.options!.map((o) => o.id), ['desc:items', 'desc:none']);
  assert.equal(t.input.kind, 'longtext', 'several lines can be typed');
  t = await proformaTurn(port, again(t.state), { choice: 'desc:items' });
  assert.deepEqual([t.state.step, t.state.draft?.details], ['qty', 'Front axle set of four\nCeramic, low dust']);
  t = await talk(port, [
    ['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }], ['desc', { choice: 'desc:items' }],
    ['qty', { text: '4' }], ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:yes' }],
    ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:2' }],
  ]);
  // An item with none in Items: typed, or none.
  assert.deepEqual(t.messages.at(-1)!.options!.map((o) => o.id), ['desc:none']);
  t = await proformaTurn(port, again(t.state), { text: '  Spin-on type\n\n  for 6-cylinder engines ' });
  assert.equal(t.state.draft?.details, 'Spin-on type\nfor 6-cylinder engines', 'its lines kept, spaces tidied');
  for (const a of [{ text: '2' }, { choice: 'disc:none' }, { choice: 'more:no' }, { choice: 'terms:none' }]) t = await proformaTurn(port, again(t.state), a);
  assert.equal(t.state.step, 'review');
  // Changed from the review: its description now shown, kept or typed anew; the line keeps its place.
  t = await proformaTurn(port, again(t.state), { choice: 'review:change' });
  assert.ok(t.messages.at(-1)!.options!.some((o) => o.id === 'chg:desc:1' && o.hint === 'Spin-on type'));
  assert.ok(t.messages.at(-1)!.options!.some((o) => o.id === 'chg:terms'));
  let c = await proformaTurn(port, again(t.state), { choice: 'chg:desc:1' });
  assert.equal(c.state.step, 'desc');
  assert.deepEqual(c.messages.at(-1)!.options!.map((o) => o.id), ['desc:same', 'desc:none']);
  const kept = await proformaTurn(port, again(c.state), { choice: 'desc:same' });
  assert.deepEqual([kept.state.step, kept.state.lines.map((l) => l.details)], ['review', ['Front axle set of four\nCeramic, low dust', 'Spin-on type\nfor 6-cylinder engines']]);
  c = await proformaTurn(port, again(c.state), { text: 'Cartridge type' });
  assert.deepEqual([c.state.step, c.state.lines.map((l) => [l.name, l.qty, l.details])], ['review', [['Brake pad set', 4, 'Front axle set of four\nCeramic, low dust'], ['Oil filter', 2, 'Cartridge type']]]);
  // Its quantity changed: the description stays, and is not asked again.
  c = await proformaTurn(port, again(c.state), { choice: 'review:change' });
  c = await proformaTurn(port, again(c.state), { choice: 'chg:line:0' });
  assert.equal(c.state.step, 'qty');
  for (const a of [{ text: '6' }, { choice: 'disc:none' }]) c = await proformaTurn(port, again(c.state), a);
  assert.deepEqual([c.state.step, c.state.lines[0].qty, c.state.lines[0].details], ['review', 6, 'Front axle set of four\nCeramic, low dust']);
  for (const a of [{ choice: 'review:ok' }, { choice: 'send:none' }]) c = await proformaTurn(port, again(c.state), a);
  assert.deepEqual(created[0].lines.map((l) => l.details), ['Front axle set of four\nCeramic, low dust', 'Cartridge type']);
});

test('question 10: the payment terms, the customer\'s own first, a preset or in the business\'s own words, changed from the review', async () => {
  const { port, created } = fakePort({ async customer(id) { return id === '11' ? { ...structuredClone(RAVI), paymentTerms: 'net_45' } : null; } });
  const t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:service' }], ['product', { choice: 'item:3' }], ['desc', { choice: 'desc:none' }], ['qty', { text: '1' }], ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }]]);
  assert.equal(t.state.step, 'terms');
  const asked = t.messages.at(-1)!;
  assert.match(asked.text, /^\*\*10\. Payment terms\*\*/);
  assert.deepEqual(asked.options![0], { id: 'terms:customer', label: 'Net 45 (pay within 45 days)', hint: "Ravi Motors's usual terms", primary: true });
  assert.ok(asked.options!.some((o) => o.id === 'terms:advance' && o.label === '100% advance'));
  assert.ok(!asked.options!.some((o) => o.id === 'terms:net_45'), 'not offered twice');
  let r = await proformaTurn(port, again(t.state), { choice: 'terms:customer' });
  assert.deepEqual([r.state.step, r.state.paymentTerms], ['review', 'net_45']);
  assert.ok(r.messages.some((m) => /Payment terms: \*\*Net 45 \(pay within 45 days\)\*\*/.test(m.text)));
  for (const [typed, saved] of [['30 days', 'net_30'], ['Net 15', 'net_15'], ['immediate', 'due_on_receipt'], ['no payment terms', ''], ['50% advance, balance before dispatch', '50% advance, balance before dispatch']] as const) {
    r = await proformaTurn(port, again(t.state), { text: typed });
    assert.deepEqual([r.state.step, r.state.paymentTerms], ['review', saved], typed);
  }
  // From the review: changed, and not asked again when another item is added.
  r = await proformaTurn(port, again(r.state), { choice: 'review:change' });
  r = await proformaTurn(port, again(r.state), { choice: 'chg:terms' });
  assert.equal(r.state.step, 'terms');
  r = await proformaTurn(port, again(r.state), { choice: 'terms:advance' });
  assert.deepEqual([r.state.step, r.state.paymentTerms], ['review', '100% advance']);
  r = await proformaTurn(port, again(r.state), { choice: 'review:change' });
  for (const a of [{ choice: 'chg:add' }, { choice: 'kind:goods' }, { choice: 'item:2' }, { choice: 'desc:none' }, { text: '1' }, { choice: 'disc:none' }, { choice: 'more:no' }]) r = await proformaTurn(port, again(r.state), a);
  assert.equal(r.state.step, 'review', 'asked once');
  for (const a of [{ choice: 'review:ok' }, { choice: 'send:none' }]) r = await proformaTurn(port, again(r.state), a);
  assert.equal(created[0].paymentTerms, '100% advance');
});

test('a new customer on the form: the ways back work, the name typed reaches the form, and nothing half added is saved', async () => {
  const { port, created } = fakePort({ newCustomerForm: true });
  // "No, an existing customer" at the GST number question: question 2 again, as an existing customer.
  let t = await talk(port, [['company', { choice: 'cust:new' }]]);
  assert.equal(t.state.step, 'gstin');
  assert.ok(t.messages.at(-1)!.options!.some((o) => o.id === 'cust:existing'));
  let r = await proformaTurn(port, again(t.state), { choice: 'cust:existing' });
  assert.deepEqual([r.state.step, r.state.custMode, r.state.customer], ['company', 'existing', null]);

  // The type changed part way: the form again for the new type; its placeholder is never a customer.
  t = await talk(port, [['company', { choice: 'cust:new' }]], null, 'sez');
  r = await proformaTurn(port, again(t.state), { choice: 'chg:type' });
  assert.equal(r.state.step, 'type');
  r = await proformaTurn(port, again(r.state), { choice: 'type:b2c' });
  assert.deepEqual([r.state.step, r.state.custMode], ['new-customer', 'new'], texts(r));
  assert.ok(!texts(r).includes('the new customer**'), 'the placeholder is not named as a customer');
  assert.equal(new URL(r.messages.at(-1)!.options!.find((o) => o.id === 'newcust:open')!.href!, 'https://x.example').searchParams.get('treatment'), 'consumer');
  // A GST number given, then B2B → SEZ: the form again, with the number.
  t = await talk(port, [['company', { choice: 'cust:new' }], ['gstin', { text: KAVERI_GSTIN }]]);
  assert.equal(t.state.step, 'new-customer');
  r = await proformaTurn(port, again(t.state), { choice: 'chg:type' });
  r = await proformaTurn(port, again(r.state), { choice: 'type:sez' });
  assert.equal(r.state.step, 'new-customer');
  const sezLink = new URL(r.messages.at(-1)!.options!.find((o) => o.id === 'newcust:open')!.href!, 'https://x.example');
  assert.deepEqual([sezLink.searchParams.get('gstin'), sezLink.searchParams.get('treatment')], [KAVERI_GSTIN, 'sez']);

  // A whole name typed and not found, then "A new customer instead": the name is filled in on the form.
  t = await talk(port, [['company', { text: 'existing' }]]);
  r = await proformaTurn(port, again(t.state), { text: 'Lanka Tyre Traders' });
  assert.equal(r.state.step, 'company');
  r = await proformaTurn(port, again(r.state), { choice: 'cust:new' });
  assert.equal(r.state.step, 'gstin');
  r = await proformaTurn(port, again(r.state), { choice: 'gst:none' });
  const named = new URL(r.messages.at(-1)!.options!.find((o) => o.id === 'newcust:open')!.href!, 'https://x.example');
  assert.equal(named.searchParams.get('name'), 'Lanka Tyre Traders');
  assert.match(r.messages.at(-1)!.text, /\*\*Lanka Tyre Traders\*\*'s details on the New Customer form/);
  // Letters that matched others are a search, not a name for the form.
  r = await proformaTurn(port, again(t.state), { text: 'Ravi' });
  r = await proformaTurn(port, again(r.state), { choice: 'cust:new' });
  assert.equal(r.state.customer?.name, 'the new customer');
  // An export: a way back to question 1 beside the form.
  t = await talk(port, [['company', { choice: 'cust:new' }]], null, 'export');
  assert.ok(t.messages.at(-1)!.options!.some((o) => o.id === 'chg:type'));

  // Typed while the form is open: a name not saved yet leaves the conversation waiting on the form.
  t = await talk(port, [['company', { choice: 'cust:new' }], ['gstin', { text: KAVERI_GSTIN }]]);
  r = await proformaTurn(port, again(t.state), { text: 'Kaveri Spares' });
  assert.deepEqual([r.state.step, r.state.customer?.gstin], ['new-customer', KAVERI_GSTIN]);
  assert.ok(r.messages.some((m) => m.tone === 'warn' && /Save the New Customer form first/.test(m.text)), texts(r));
  // "ok", "done": as "I've saved the customer".
  r = await proformaTurn(port, again(t.state), { text: 'done' });
  assert.ok(r.messages.some((m) => new RegExp(`No customer has the GST number ${KAVERI_GSTIN} yet`).test(m.text)), texts(r));
  // A customer on file by name: picked, as before.
  r = await proformaTurn(port, again(t.state), { text: 'Ravi Motors' });
  assert.equal(r.state.customer?.id, '11');

  // "A different customer" from the review: existing or new asked again, never a name to add here.
  t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }], ['qty', { text: '2' }], ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['terms', { choice: 'terms:none' }]]);
  assert.equal(t.state.step, 'review');
  r = await proformaTurn(port, again(t.state), { choice: 'review:change' });
  r = await proformaTurn(port, again(r.state), { choice: 'chg:customer' });
  assert.deepEqual([r.state.step, r.state.custMode], ['company', null]);
  assert.match(r.messages.at(-1)!.text, /existing customer or a new one/);
  r = await proformaTurn(port, again(r.state), { choice: 'cust:new' });
  assert.equal(r.state.step, 'gstin', 'the form path, not the name asked here');
  // A state from before the fix, "new" with the customer cleared, is asked existing or new on the book.
  const stale = { ...again(t.state), step: 'company' as const, customer: null, custMode: 'new' as const };
  r = await proformaTurn(port, stale, { text: 'Some New Name Pvt Ltd' });
  assert.notEqual(r.state.step, 'gstin');
  assert.ok(!r.state.customer || r.state.customer.id, 'no customer added by name on the book');
  assert.equal(created.length, 0);
});

test('typed answers to the description and payment terms: "keep it", "yes", "no" and "cancel" are not saved as the text', async () => {
  const WITH: PortItem[] = ITEMS.map((i) => (i.id === '1' ? { ...i, description: 'Ceramic, low dust' } : i));
  const { port } = fakePort({
    async items(k) { return WITH.filter((i) => i.kind === k); }, async item(id) { return WITH.find((i) => i.id === id) ?? null; }, async popularItems(k) { return WITH.filter((i) => i.kind === k); },
    async customer(id) { return id === '11' ? { ...structuredClone(RAVI), paymentTerms: 'net_45' } : null; },
  });
  const t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }]]);
  assert.equal(t.state.step, 'desc');
  for (const [typed, details] of [['yes', 'Ceramic, low dust'], ['use it', 'Ceramic, low dust'], ['ok', 'Ceramic, low dust'], ['no', null], ['nothing', null], ['nope', null], ['Spin-on, for diesel', 'Spin-on, for diesel']] as const) {
    const r = await proformaTurn(port, again(t.state), { text: typed });
    assert.deepEqual([r.state.step, r.state.draft?.details], ['qty', details], typed);
  }
  // An item with no description in Items: "yes" is asked again, not saved.
  const plain = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:2' }]]);
  let r = await proformaTurn(port, again(plain.state), { text: 'yes' });
  assert.deepEqual([r.state.step, r.messages.at(0)?.tone], ['desc', 'warn']);
  r = await proformaTurn(port, again(plain.state), { text: 'cancel' });
  assert.equal(r.state.step, 'desc');

  // To the review, then the description changed: "keep it", "leave it", "same", "cancel" keep it.
  let rv = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }], ['desc', { text: 'Front axle' }], ['qty', { text: '2' }], ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['terms', { choice: 'terms:customer' }]]);
  assert.equal(rv.state.step, 'review');
  rv = await proformaTurn(port, again(rv.state), { choice: 'review:change' });
  const ch = await proformaTurn(port, again(rv.state), { choice: 'chg:desc:0' });
  for (const typed of ['keep it', 'leave it', 'same', 'cancel', 'yes']) {
    r = await proformaTurn(port, again(ch.state), { text: typed });
    assert.deepEqual([r.state.step, r.state.lines[0].details], ['review', 'Front axle'], typed);
  }
  r = await proformaTurn(port, again(ch.state), { text: 'leave it out' });
  assert.deepEqual([r.state.step, r.state.lines[0].details], ['review', null]);

  // The payment terms: "no", "nothing", "not needed" are none; "yes" and "keep it" the customer's own.
  const tm = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:2' }], ['desc', { choice: 'desc:none' }], ['qty', { text: '1' }], ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }]]);
  assert.equal(tm.state.step, 'terms');
  for (const [typed, saved] of [['no', ''], ['nothing', ''], ['not needed', ''], ['None.', ''], ['yes', 'net_45'], ['ok', 'net_45'], ['keep it', 'net_45']] as const) {
    r = await proformaTurn(port, again(tm.state), { text: typed });
    assert.deepEqual([r.state.step, r.state.paymentTerms], ['review', saved], typed);
  }
  r = await proformaTurn(port, again(tm.state), { text: 'cancel' });
  assert.deepEqual([r.state.step, r.state.paymentTerms, r.messages.at(0)?.tone], ['terms', null, 'warn'], 'nothing to keep yet: asked again');
  // Changed from the review: "keep them" offered first, and "cancel", "keep it", "yes" keep them.
  let tr = await proformaTurn(port, again(tm.state), { text: '50% advance' });
  tr = await proformaTurn(port, again(tr.state), { choice: 'review:change' });
  tr = await proformaTurn(port, again(tr.state), { choice: 'chg:terms' });
  assert.deepEqual(tr.messages.at(-1)!.options![0], { id: 'terms:same', label: 'Keep them as they are', hint: '50% advance', primary: true });
  for (const a of [{ choice: 'terms:same' }, { text: 'cancel' }, { text: 'keep it' }, { text: 'yes' }]) {
    r = await proformaTurn(port, again(tr.state), a);
    assert.deepEqual([r.state.step, r.state.paymentTerms], ['review', '50% advance'], JSON.stringify(a));
  }
});

test('the online demo walks the same questions on the recording, and saves and sends nothing', async () => {
  const rec: ProformaDemoRecording = {
    recordedAt: '', orgName: 'Demo Co', branchStateCode: '33', hsnDigits: 4,
    customers: [RAVI], recent: ['11'],
    items: ITEMS.map((i) => ({ ...i, stock: i.id === '1' ? { onHand: 6, onOrders: 0 } : null })),
    popular: { goods: ['1', '2'], service: ['3'] }, hsnCodes: [],
    lastNumbers: { so: 'SO/26-27/0041', pi: 'PI/26-27/0009' }, samples: {},
  };
  const port = demoPort(rec);
  const end = await talk(port, [
    ['company', { choice: 'cust:11' }],
    ['kind', { choice: 'kind:goods' }],
    ['product', { choice: 'item:1' }],
    ['qty', { text: '4' }],
    ['discount', { choice: 'disc:10' }],
    ['more', { choice: 'more:no' }],
    ['review', { choice: 'review:ok' }],
    ['send', { choice: 'send:email' }],
  ]);
  assert.equal(end.demo, true);
  assert.equal(end.state.result?.proformaNumber, 'PI/26-27/0010', 'the next number in the series');
  // 4 × ₹1,000 less 10% = ₹3,600 + 18% within Tamil Nadu = ₹4,248.
  assert.equal(end.state.result?.totalPaise, 4248_00);
  assert.ok(end.messages.some((m) => /Nothing is sent from the online demo/.test(m.text)));

  // Then its tax invoice, worked out from the same lines: nothing saved, named as the next in the series.
  let t = await proformaTurn(port, end.state, { choice: 'inv:this' });
  assert.equal(t.state.step, 'inv-review', t.messages.map((m) => m.text).join(' | '));
  const card = t.messages.find((m) => m.card?.type === 'preview')?.card;
  assert.ok(card?.type === 'preview');
  assert.equal(card.preview.title, 'Tax invoice');
  assert.equal(card.preview.totalPaise, 4248_00, 'the invoice equals the proforma');
  assert.ok(card.preview.notes?.some((n) => /delivery challan/.test(n)), 'goods go on a challan');
  t = await proformaTurn(port, t.state, { choice: 'inv:ok' });
  t = await proformaTurn(port, t.state, { choice: 'send:email' });
  assert.equal(t.state.step, 'inv-done');
  assert.deepEqual([t.state.invoice?.invoiceNumber, t.state.invoice?.challanNumber], ['INV/26-27/0001', 'DC/26-27/0001']);
  assert.ok(t.messages.some((m) => /the invoice goes by email to accounts@ravi\.example/.test(m.text)));
  const done = t.messages.find((m) => m.card?.type === 'invoiced');
  assert.equal(done?.links?.length, 0, 'no links into a book that does not exist');

  // The sample company recorded with no open proforma: said so, with a way to make one.
  const list = await proformaTurn(port, null, { text: INVOICE_SEED });
  assert.equal(list.state.step, 'inv-pick');
  assert.ok(list.messages.some((m) => /no open proforma yet/.test(m.text) && m.options?.some((o) => o.id === 'restart')));
});

// ── A proforma turned into the tax invoice ───────────────────────────────────

test('the online demo: a bill of supply to an SEZ unit is labelled a bill of supply, and so is its invoice, and a recorded one\'s', async () => {
  const FALCON: BotCustomer = { ...RAVI, id: '15', name: 'Falcon Exports (SEZ Unit)', gstin: '33AABCF9999J1ZY', legalName: null, tradeName: null, treatment: 'sez', email: null };
  const DAL = { id: '4', kind: 'goods' as const, name: 'Tur dal', sku: null, hsnSac: '0713', uqc: 'KGS', ratePaise: 120_00, gstRatePct: 0, taxPref: 'exempt' as const, stock: null };
  const rec: ProformaDemoRecording = {
    recordedAt: '', orgName: 'Demo Co', branchStateCode: '33', hsnDigits: 4,
    customers: [RAVI, FALCON], recent: ['11', '15'],
    items: [...ITEMS.map((i) => ({ ...i, stock: null })), DAL],
    popular: { goods: ['1', '4'], service: ['3'] }, hsnCodes: [],
    lastNumbers: { so: 'SO/26-27/0041', pi: 'PI/26-27/0009' }, samples: {},
    proformas: [{ ...PROFORMAS[0], customerId: '15', customerName: FALCON.name, totalPaise: 1200_00, billOfSupply: true,
      lines: [{ kind: 'goods', itemId: '4', name: 'Tur dal', hsnSac: '0713', uqc: 'KGS', ratePaise: 120_00, gstRatePct: 0, qty: 10, discountPct: 0, discountLabel: null, inStock: null }] }],
  };
  const port = demoPort(rec);
  const review = await talk(port, [
    ['company', { choice: 'cust:15' }],
    ['kind', { choice: 'kind:goods' }],
    ['product', { choice: 'item:4' }],
    ['qty', { text: '10' }],
    ['discount', { choice: 'disc:none' }],
    ['more', { choice: 'more:no' }],
    ['terms', { choice: 'terms:none' }],
  ], null, 'bos');
  const card = review.messages.find((m) => m.card?.type === 'preview')?.card;
  assert.ok(card?.type === 'preview');
  assert.deepEqual([card.preview.typeLabel, card.preview.taxLabel, card.preview.totalPaise], ['Bill of Supply', 'No GST (bill of supply)', 1200_00]);
  assert.ok(!review.messages.some((m) => /SEZ \(no IGST\)/.test(m.text)), review.messages.map((m) => m.text).join(' | '));
  let t = await proformaTurn(port, review.state, { choice: 'review:ok' });
  t = await proformaTurn(port, t.state, { choice: 'send:none' });
  t = await proformaTurn(port, t.state, { choice: 'inv:this' });
  const inv = t.messages.find((m) => m.card?.type === 'preview')?.card;
  assert.ok(inv?.type === 'preview');
  assert.deepEqual([inv.preview.title, inv.preview.typeLabel], ['Bill of supply', 'Bill of Supply']);
  // A recorded proforma made as a bill of supply: its invoice is one, whatever this conversation was.
  t = await proformaTurn(port, null, { text: 'convert PI/26-27/0003 to invoice' });
  assert.deepEqual([t.state.step, t.state.invoiceType], ['inv-review', 'bos'], t.messages.map((m) => m.text).join(' | '));
  const rinv = t.messages.find((m) => m.card?.type === 'preview')?.card;
  assert.ok(rinv?.type === 'preview' && rinv.preview.title === 'Bill of supply', JSON.stringify(rinv));
});

test('the proforma just made is turned into the tax invoice in the same conversation', async () => {
  const { port, invoices, invoiceSends } = fakePort();
  const made = await talk(port, [
    ['company', { choice: 'cust:11' }],
    ['kind', { choice: 'kind:goods' }],
    ['product', { choice: 'item:1' }],
    ['qty', { text: '4' }],
    ['discount', { choice: 'disc:none' }],
    ['more', { choice: 'more:no' }],
    ['review', { choice: 'review:ok' }],
    ['send', { choice: 'send:none' }],
  ]);
  assert.equal(made.state.step, 'done');
  assert.ok(made.messages.some((m) => m.options?.some((o) => o.id === 'inv:this')), 'offered once the proforma is made');

  // The same conversation carries on: the state as the browser sends it back.
  let t = await proformaTurn(port, BotStateSchema.parse(JSON.parse(JSON.stringify(made.state))), { choice: 'inv:this' });
  assert.equal(t.state.step, 'inv-review', t.messages.map((m) => m.text).join(' | '));
  assert.equal(t.state.source?.proformaNumber, 'PI/26-27/0003');
  const card = t.messages.find((m) => m.card?.type === 'preview')?.card;
  assert.ok(card?.type === 'preview' && card.preview.title === 'Tax invoice', 'the invoice is shown before it is made');
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'inv:ok')));
  t = await proformaTurn(port, t.state, { choice: 'inv:ok' });
  assert.equal(t.state.step, 'inv-send');
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'send:none' && /^Make it/.test(o.label))));
  t = await proformaTurn(port, t.state, { choice: 'send:none' });
  assert.equal(t.state.step, 'inv-done', t.messages.map((m) => m.text).join(' | '));
  assert.equal(invoices.length, 1, 'made once');
  assert.equal(invoiceSends.length, 0, 'not sent: asked not to');
  assert.equal(t.state.invoice?.invoiceNumber, 'INV/26-27/0031');
  const done = t.messages.find((m) => m.card?.type === 'invoiced');
  assert.ok(done?.card?.type === 'invoiced' && done.card.challanNumber === 'DC/26-27/0005');
  assert.ok(done?.links?.some((l) => l.href === '/sales/invoices/31/print'), 'the invoice to open');
  assert.ok(done?.links?.some((l) => l.href === '/sales/challans/5'), 'the challan with the goods');
  assert.match(done!.text, /Ready for delivery/);
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'mode:invoice')), 'another one next');
});

test('a typed request picks the proforma by number or company, and the list narrows as it is typed', async () => {
  const { port } = fakePort();
  // Its number: straight to the invoice.
  let t = await proformaTurn(port, null, { text: 'convert PI/26-27/0004 to invoice' });
  assert.equal(t.state.step, 'inv-review', t.messages.map((m) => m.text).join(' | '));
  assert.equal(t.state.source?.salesOrderId, '8');
  assert.equal(t.state.customer?.id, '11', 'the customer as the book has them, for sending');

  // A company with two open proformas: both offered, not the other company's.
  t = await proformaTurn(port, null, { text: 'tax invoice for Ravi Motors' });
  assert.equal(t.state.step, 'inv-pick');
  const ids = t.messages.flatMap((m) => m.options ?? []).map((o) => o.id);
  assert.ok(ids.includes('pi:7') && ids.includes('pi:8') && !ids.includes('pi:9'), ids.join(','));
  assert.ok(ids.includes('pi:all'));
  const part = t.messages.flatMap((m) => m.options ?? []).find((o) => o.id === 'pi:8');
  assert.match(part!.hint!, /part invoiced already/);

  // A number typed loosely there.
  t = await proformaTurn(port, t.state, { text: 'pi 5' });
  assert.equal(t.state.step, 'inv-review');
  assert.equal(t.state.source?.customerName, 'Kumar Steels');

  // From the greeting's button; a name that matches nothing is said so.
  const first = await proformaTurn(port, null, null);
  assert.ok(first.messages.some((m) => m.options?.some((o) => o.id === 'mode:invoice')), 'the greeting offers invoicing');
  t = await proformaTurn(port, first.state, { choice: 'mode:invoice' });
  assert.equal(t.state.step, 'inv-pick');
  assert.equal(t.messages.flatMap((m) => m.options ?? []).filter((o) => o.id.startsWith('pi:')).length, 3, 'all open proformas');
  t = await proformaTurn(port, t.state, { text: 'Sharma Traders' });
  assert.equal(t.state.step, 'inv-pick');
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /No open proforma matches "Sharma Traders"/.test(m.text)));

  // A different proforma from the review; "no" there too.
  t = await proformaTurn(port, null, { text: 'convert PI/26-27/0003 to invoice' });
  t = await proformaTurn(port, t.state, { choice: 'inv:other' });
  assert.equal(t.state.step, 'inv-pick');
  assert.equal(t.state.source, null);
  t = await proformaTurn(port, null, { text: INVOICE_SEED });
  assert.equal(t.state.step, 'inv-pick', 'the buttons start here');
  // A proforma asked for at the list starts one instead: the type first, then Ravi Motors.
  t = await proformaTurn(port, t.state, { text: 'make a proforma for Ravi Motors' });
  assert.deepEqual([t.state.step, t.state.seed], ['type', 'Ravi Motors']);
  t = await proformaTurn(port, t.state, { text: 'b2b' });
  assert.equal(t.state.step, 'kind');
  assert.equal(t.state.customer?.id, '11');
});

test('what is typed part way through invoicing is read for what it means (the cold review\'s cases)', async () => {
  const { port } = fakePort();
  const pick = () => proformaTurn(port, null, { text: INVOICE_SEED });
  const said = (t: { messages: { text: string }[] }) => t.messages.map((m) => m.text).join(' | ');

  // At "Which proforma?": a company named with a few words around it is a search, not a new proforma.
  for (const typed of ['invoice for Kumar Steels', 'PI for Kumar Steels', "Kumar Steels' proforma", 'the proforma for Kumar Steels']) {
    const t = await proformaTurn(port, (await pick()).state, { text: typed });
    assert.equal(t.state.step, 'inv-review', `${typed}: ${said(t)}`);
    assert.equal(t.state.source?.salesOrderId, '9', typed);
  }
  // A whole request typed there: its number.
  let t = await proformaTurn(port, (await pick()).state, { text: 'convert PI/26-27/0004 to invoice' });
  assert.equal(t.state.source?.salesOrderId, '8', said(t));
  t = await proformaTurn(port, (await pick()).state, { text: 'PI no. 5' });
  assert.equal(t.state.source?.salesOrderId, '9', said(t));

  // At the invoice to check: another proforma named is that one.
  const atReview = (await proformaTurn(port, null, { text: 'convert PI/26-27/0003 to invoice' })).state;
  t = await proformaTurn(port, atReview, { text: 'PI 5' });
  assert.equal(t.state.step, 'inv-review', said(t));
  assert.equal(t.state.source?.salesOrderId, '9');
  t = await proformaTurn(port, atReview, { text: 'convert PI/26-27/0005 to invoice' });
  assert.equal(t.state.source?.salesOrderId, '9', said(t));
  t = await proformaTurn(port, atReview, { text: 'hmm' });
  assert.equal(t.state.source?.salesOrderId, '7', 'not a proforma: asked again, nothing changed');
  assert.ok(t.messages.some((m) => m.tone === 'warn'));

  // Once an invoice is made: "invoice for …" is the next one, "proforma for …" a new proforma.
  let done = await proformaTurn(port, atReview, { text: 'yes' });
  done = await proformaTurn(port, done.state, { choice: 'send:none' });
  assert.equal(done.state.step, 'inv-done');
  t = await proformaTurn(port, done.state, { text: 'invoice for Kumar Steels' });
  assert.equal(t.state.step, 'inv-review', said(t));
  assert.equal(t.state.source?.salesOrderId, '9');
  // (Kumar Steels is not among the stand-in's customers, so the new proforma asks the type, then its GSTIN.)
  t = await proformaTurn(port, done.state, { text: 'proforma for Kumar Steels' });
  assert.deepEqual([t.state.step, t.state.seed], ['type', 'Kumar Steels'], said(t));
  t = await proformaTurn(port, t.state, { choice: 'type:b2b' });
  assert.equal(t.state.step, 'gstin', said(t));
  assert.equal(t.state.customer?.name, 'Kumar Steels');

  // A new proforma asked for in so many words, part way through: one is started; a type said with it answers question 1.
  t = await proformaTurn(port, atReview, { text: 'make a new B2B proforma for Kumar Steels' });
  assert.equal(t.state.step, 'gstin', said(t));
  assert.equal(t.state.invoiceType, 'b2b');
  assert.equal(t.state.source, null, 'the invoice under way is left');

  // "Proforma-invoice" is the proforma however it is joined: a new one, not the open one invoiced.
  t = await proformaTurn(port, null, { text: 'Make proforma-invoice for Ravi Motors' });
  assert.equal(t.state.step, 'type', said(t));
  t = await proformaTurn(port, t.state, { text: '1' });
  assert.equal(t.state.step, 'kind', said(t));
  assert.equal(t.state.customer?.id, '11');
});

test('"convert it to invoice" once a proforma is made turns that one, not the list', async () => {
  const { port } = fakePort();
  const made = await talk(port, [
    ['company', { choice: 'cust:11' }],
    ['kind', { choice: 'kind:goods' }],
    ['product', { choice: 'item:1' }],
    ['qty', { text: '4' }],
    ['discount', { choice: 'disc:none' }],
    ['more', { choice: 'more:no' }],
    ['review', { choice: 'review:ok' }],
    ['send', { choice: 'send:none' }],
  ]);
  for (const typed of ['convert it to invoice', 'make the tax invoice from it now', 'turn this into the tax invoice']) {
    const t = await proformaTurn(port, made.state, { text: typed });
    assert.equal(t.state.step, 'inv-review', `${typed}: ${t.messages.map((m) => m.text).join(' | ')}`);
    assert.equal(t.state.source?.proformaNumber, made.state.result?.proformaNumber, typed);
  }
  // Another one named: that one, from the list.
  const t = await proformaTurn(port, made.state, { text: 'convert PI 5 to invoice' });
  assert.equal(t.state.source?.salesOrderId, '9');
});

test('sending the invoice: the number asked for; held for approval is not sent; a refusal is said; no right is told', async () => {
  {
    // Kumar Steels has no number on file: asked for, then WhatsApp.
    const { port, invoiceSends } = fakePort();
    let t = await proformaTurn(port, null, { text: 'invoice PI/26-27/0005' });
    t = await proformaTurn(port, t.state, { text: 'yes' });
    assert.equal(t.state.step, 'inv-send');
    t = await proformaTurn(port, t.state, { choice: 'send:whatsapp' });
    assert.equal(t.state.step, 'inv-phone');
    t = await proformaTurn(port, t.state, { text: '98400 12345' });
    assert.equal(t.state.step, 'inv-done');
    assert.equal(invoiceSends.length, 1);
    assert.equal(invoiceSends[0].phone, '+91 98400 12345');
    assert.ok(t.messages.find((m) => m.card?.type === 'invoiced')?.links?.[0]?.href.startsWith('https://wa.me/'), 'WhatsApp first');
  }
  {
    // An approval rule holds it: made, not sent.
    const { port, invoiceSends } = fakePort({
      async makeInvoice(st) {
        return { invoiceId: '32', invoiceNumber: 'INV/26-27/0032', totalPaise: st.source!.totalPaise, heldForApproval: true, challanId: null, challanNumber: null };
      },
    });
    let t = await proformaTurn(port, null, { text: 'convert PI/26-27/0003 to invoice' });
    t = await proformaTurn(port, t.state, { choice: 'inv:ok' });
    t = await proformaTurn(port, t.state, { choice: 'send:email' });
    assert.equal(t.state.step, 'inv-done', 'Ravi Motors has an email on file: nothing asked');
    assert.equal(invoiceSends.length, 0);
    assert.ok(t.messages.some((m) => m.tone === 'warn' && /waits for an admin's approval, so it was not sent/.test(m.text)));
    assert.equal(t.state.invoice?.heldForApproval, true);
  }
  {
    // The books refuse the invoice (negative stock, say): the reason, and only another proforma offered.
    const { port, invoices } = fakePort({
      async invoicePreview() { throw new ApiError(409, 'Brake pad set would go below zero in stock.', 'conflict'); },
      async makeInvoice() { throw new ApiError(409, 'Brake pad set would go below zero in stock.', 'conflict'); },
    });
    let t = await proformaTurn(port, null, { text: 'convert PI/26-27/0003 to invoice' });
    assert.equal(t.state.step, 'inv-review');
    const said = t.messages.find((m) => m.tone === 'error');
    assert.match(said!.text, /PI\/26-27\/0003 can't be invoiced as it is: Brake pad set would go below zero/);
    assert.deepEqual(said!.options?.map((o) => o.id), ['inv:other']);
    t = await proformaTurn(port, t.state, { text: 'yes' });
    t = await proformaTurn(port, t.state, { choice: 'send:none' });
    assert.equal(t.state.step, 'inv-review', 'back to the review with the reason');
    assert.ok(t.messages.some((m) => m.tone === 'error' && /I couldn't make the invoice: Brake pad set/.test(m.text)));
    assert.equal(invoices.length, 0);
  }
  {
    // A send that fails after the invoice is made still says it is made.
    const { port } = fakePort({ async sendInvoice() { throw new ApiError(400, 'Ravi Motors has no email address.', 'bad_request'); } });
    let t = await proformaTurn(port, null, { text: 'convert PI/26-27/0003 to invoice' });
    t = await proformaTurn(port, t.state, { choice: 'inv:ok' });
    t = await proformaTurn(port, t.state, { choice: 'send:email' });
    assert.equal(t.state.step, 'inv-done');
    assert.ok(t.messages.some((m) => m.tone === 'warn' && /INV\/26-27\/0031 is made, but sending it failed \(Ravi Motors has no email address\.\)/.test(m.text)));
  }
  {
    // Someone who may make proformas but not edit sales: told, and left to make a proforma.
    const { port } = fakePort({ canInvoice: false });
    const t = await proformaTurn(port, null, { text: 'convert PI/26-27/0003 to invoice' });
    assert.equal(t.state.step, 'type');
    assert.ok(t.messages.some((m) => m.tone === 'warn' && /needs the right to edit sales/.test(m.text)));
    assert.ok(!t.messages.some((m) => m.options?.some((o) => o.id === 'mode:invoice')), 'not offered');
  }
});

// ── On the real book ─────────────────────────────────────────────────────────

// ── A proforma made already, changed ─────────────────────────────────────────

/** The proforma made at the end of a conversation: 4 brake pad sets for Ravi Motors, not sent. */
async function madeOne(port: ProformaPort) {
  return talk(port, [
    ['company', { choice: 'cust:11' }],
    ['kind', { choice: 'kind:goods' }],
    ['product', { choice: 'item:1' }],
    ['qty', { text: '4' }],
    ['discount', { choice: 'disc:none' }],
    ['more', { choice: 'more:no' }],
    ['review', { choice: 'review:ok' }],
    ['send', { choice: 'send:none' }],
  ]);
}
const again = (s: BotState) => BotStateSchema.parse(JSON.parse(JSON.stringify(s)));
const texts = (t: BotTurn) => t.messages.map((m) => m.text).join(' | ');

test('the proforma just made is changed in the same conversation: the same number, the new total, sent again as its own', async () => {
  const { port, created, sent, updates } = fakePort();
  const made = await madeOne(port);
  assert.equal(made.state.step, 'done');
  const offered = made.messages.flatMap((m) => m.options ?? []);
  assert.ok(offered.some((o) => o.id === 'edit:this' && o.label === 'Edit this proforma'), 'offered once the proforma is made');

  // Opened at what to change, with the proforma as it stands.
  let t = await proformaTurn(port, again(made.state), { choice: 'edit:this' });
  assert.equal(t.state.step, 'change', texts(t));
  assert.equal(t.state.editOf?.proformaNumber, 'PI/26-27/0003');
  assert.equal(t.state.editOf?.fromDone, true);
  assert.equal(t.state.result, null);
  assert.ok(t.messages.some((m) => /Changing \*\*PI\/26-27\/0003\*\*, on sales order SO\/26-27\/0007/.test(m.text) && m.card?.type === 'preview'), texts(t));
  const change = t.messages.flatMap((m) => m.options ?? []).map((o) => o.id);
  for (const id of ['chg:line:0', 'chg:rate:0', 'chg:remove:0', 'chg:add', 'chg:customer', 'chg:type', 'chg:back', 'edit:cancel']) assert.ok(change.includes(id), `offers ${id}`);

  // The quantity and discount changed through the same questions.
  t = await proformaTurn(port, again(t.state), { choice: 'chg:line:0' });
  assert.equal(t.state.step, 'qty');
  t = await proformaTurn(port, again(t.state), { text: '6' });
  t = await proformaTurn(port, again(t.state), { choice: 'disc:10' });
  assert.equal(t.state.step, 'review', texts(t));
  assert.ok(t.messages.some((m) => /Here is \*\*PI\/26-27\/0003\*\* with your changes/.test(m.text)), texts(t));
  const review = t.messages.flatMap((m) => m.options ?? []);
  assert.deepEqual(review.map((o) => o.id), ['review:ok', 'review:change', 'edit:cancel']);
  assert.equal(review[0].label, 'Save changes');

  t = await proformaTurn(port, again(t.state), { text: 'save' });
  assert.equal(t.state.step, 'send', 'typed "save" is yes');
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'send:none' && o.label === "Save it, don't send yet")), texts(t));
  t = await proformaTurn(port, again(t.state), { choice: 'send:email' });
  assert.equal(t.state.step, 'done', texts(t));
  assert.equal(created.length, 1, 'not made again');
  assert.equal(updates.length, 1, 'saved over it once');
  assert.deepEqual([updates[0].lines[0].qty, updates[0].lines[0].discountPct], [6, 10]);
  assert.equal(updates[0].editOf?.salesOrderId, '7');
  // 6 × ₹1,000 less 10% = ₹5,400 + 18% = ₹6,372.
  assert.deepEqual(t.state.result, { salesOrderId: '7', salesOrderNumber: 'SO/26-27/0007', proformaNumber: 'PI/26-27/0003', totalPaise: 6372_00 });
  assert.deepEqual([t.state.revision, t.state.editOf], [1, null]);
  const done = t.messages.find((m) => m.card?.type === 'done')!;
  assert.match(done.text, /^Saved\. \*\*PI\/26-27\/0003\*\* is changed, keeping its number and date, on sales order SO\/26-27\/0007\. The total was ₹4,720\.00; it is now ₹6,372\.00\./);
  assert.ok(done.card?.type === 'done' && done.card.edited === true && done.card.wasTotalPaise === 4720_00 && done.card.totalPaise === 6372_00);
  assert.equal(sent.length, 1, 'sent, the changed one');
  assert.deepEqual([sent[0].revision, sent[0].email], [1, 'accounts@ravi.example'], 'a send of its own, to the email on file');

  // Changed again, typed: then given up, it is as it was saved.
  t = await proformaTurn(port, again(t.state), { text: 'change the quantity' });
  assert.equal(t.state.step, 'change', texts(t));
  t = await proformaTurn(port, again(t.state), { choice: 'chg:remove:0' });
  assert.equal(t.state.step, 'kind', 'the last line removed: an item asked for');
  t = await proformaTurn(port, again(t.state), { text: 'cancel the edit' });
  assert.equal(t.state.step, 'done', texts(t));
  assert.ok(t.messages.some((m) => /Nothing is changed: \*\*PI\/26-27\/0003\*\* stays as it was/.test(m.text)));
  assert.deepEqual([t.state.lines.length, t.state.lines[0].qty, t.state.result?.totalPaise, t.state.editOf], [1, 6, 6372_00, null]);
  assert.equal(updates.length, 1, 'nothing saved');
  // And the tax invoice from it is still offered.
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'inv:this')));
});

test('a proforma picked to change: by number, company or the list; invoiced in part, another customer\'s or not on file is refused; the reason asked when the company keeps one', async () => {
  const { port, updates } = fakePort();
  // The greeting offers it beside invoicing one.
  const hello = await proformaTurn(port, null, null);
  assert.ok(hello.messages.some((m) => m.options?.some((o) => o.id === 'mode:edit')));

  // By its number, typed to start.
  let t = await proformaTurn(port, null, { text: 'edit PI/26-27/0003' });
  assert.equal(t.state.step, 'change', texts(t));
  assert.deepEqual([t.state.editOf?.salesOrderId, t.state.editOf?.fromDone, t.state.customer?.id, t.state.invoiceType], ['7', false, '11', 'b2b']);
  // Given up: back to the list, not to a proforma "made".
  t = await proformaTurn(port, again(t.state), { choice: 'edit:cancel' });
  assert.equal(t.state.step, 'edit-pick', texts(t));
  assert.deepEqual([t.state.customer, t.state.lines], [null, []]);
  // The list: what can still be changed (PI/26-27/0004 is invoiced in part).
  const ids = t.messages.flatMap((m) => m.options ?? []).map((o) => o.id);
  assert.deepEqual(ids, ['edit:7', 'edit:9']);
  t = await proformaTurn(port, again(t.state), { text: 'PI/26-27/0004' });
  assert.ok(t.messages.some((m) => /No proforma you can change matches "PI\/26-27\/0004"/.test(m.text)), texts(t));
  // A customer no longer on file: said, and nothing opened.
  t = await proformaTurn(port, again(t.state), { choice: 'edit:9' });
  assert.equal(t.state.step, 'edit-pick');
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /Kumar Steels, the customer on PI\/26-27\/0005, is not one of your active customers/.test(m.text)), texts(t));
  // By the company, from the button.
  t = await proformaTurn(port, null, { choice: 'mode:edit' });
  assert.equal(t.state.step, 'edit-pick');
  t = await proformaTurn(port, again(t.state), { text: 'the proforma for Ravi Motors' });
  assert.equal(t.state.editOf?.salesOrderId, '7', texts(t));
  // Part way through choosing, a new proforma asked for is one.
  const fresh = await proformaTurn(port, again({ ...t.state, step: 'edit-pick', editOf: null }), { text: 'make a new proforma' });
  assert.equal(fresh.state.step, 'type');

  // Once one is made, another named is picked from the list, not this one changed.
  const made = await madeOne(port);
  const other = await proformaTurn(port, again(made.state), { text: 'edit the proforma for Kumar Steels' });
  assert.equal(other.state.step, 'edit-pick', texts(other));
  const same = await proformaTurn(port, again(made.state), { text: 'edit PI 3' });
  assert.deepEqual([same.state.step, same.state.editOf?.fromDone], ['change', true], texts(same));
  // Turning it into the invoice, or making another, is still read as that.
  assert.equal((await proformaTurn(port, again(made.state), { text: 'convert it to invoice' })).state.step, 'inv-review');
  assert.equal((await proformaTurn(port, again(made.state), { text: 'a proforma for Kumar Steels' })).state.step, 'type');

  // A company that keeps a reason for every change: asked before saving, and saved with it.
  const strict = fakePort({ changeReasons: true });
  t = await proformaTurn(strict.port, null, { text: 'change PI/26-27/0003' });
  t = await proformaTurn(strict.port, again(t.state), { choice: 'chg:back' });
  assert.equal(t.state.step, 'review');
  t = await proformaTurn(strict.port, again(t.state), { choice: 'review:ok' });
  assert.equal(t.state.step, 'edit-reason', texts(t));
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'why:customer')));
  t = await proformaTurn(strict.port, again(t.state), { text: 'ok' });
  assert.equal(t.state.step, 'edit-reason', 'two letters are not a reason');
  t = await proformaTurn(strict.port, again(t.state), { text: 'Customer wants 2 more sets' });
  assert.equal(t.state.step, 'send');
  t = await proformaTurn(strict.port, again(t.state), { choice: 'send:none' });
  assert.equal(t.state.step, 'done', texts(t));
  assert.equal(strict.updates[0].reason, 'Customer wants 2 more sets');
  assert.equal(t.state.reason, null, 'the next change asks again');
  assert.equal(updates.length, 0);

  // Someone who may not edit sales: not offered, and told when asked.
  const viewer = fakePort({ canEdit: false });
  const end = await madeOne(viewer.port);
  assert.ok(!end.messages.some((m) => m.options?.some((o) => o.id === 'edit:this')));
  const no = await proformaTurn(viewer.port, null, { text: 'edit PI/26-27/0003' });
  assert.ok(no.messages.some((m) => m.tone === 'warn' && /needs the right to edit sales/.test(m.text)), texts(no));
  assert.equal(no.state.step, 'type');
  const refused = await proformaTurn(viewer.port, again(end.state), { choice: 'edit:this' });
  assert.equal(refused.state.step, 'done');
  assert.ok(refused.messages.some((m) => /needs the right to edit sales/.test(m.text)));
  assert.equal(viewer.updates.length, 0);
});

test('the independent check\'s cases for changing one: another company named, a company named like a request, the order locked, cancel on every step, a reason like "wrong invoice type", a typed line on a bill of supply', async () => {
  const APEX = { id: '13', name: 'Apex Motors', legalName: null, tradeName: null, gstin: null, city: 'Chennai', stateCode: '33', treatment: 'unregistered' as const };
  const ALTER = { ...APEX, id: '14', name: 'Alter Engineering' };
  const { port } = fakePort({
    async customers() { return [{ id: '11', name: 'Ravi Motors', legalName: RAVI.legalName, tradeName: null, gstin: RAVI.gstin, city: 'Chennai', stateCode: '33', treatment: 'registered' }, APEX, ALTER]; },
  });
  const made = await madeOne(port);
  // "Edit Apex Motors" once Ravi Motors' proforma is made: Apex Motors' proformas, not this one.
  const apex = await proformaTurn(port, again(made.state), { text: 'Edit Apex Motors' });
  assert.equal(apex.state.step, 'edit-pick', texts(apex));
  assert.equal(apex.state.editOf, null);
  assert.ok(apex.messages.some((m) => /No proforma you can change matches "Apex Motors"/.test(m.text)), 'Apex Motors has none: not Ravi Motors\' one');
  // "Edit Ravi Motors": this one.
  const ravi = await proformaTurn(port, again(made.state), { text: 'edit Ravi Motors' });
  assert.deepEqual([ravi.state.step, ravi.state.editOf?.salesOrderId], ['change', '7'], texts(ravi));
  // "Alter Engineering", a customer on file, is a name: not a change asked for.
  const alter = await proformaTurn(port, again(made.state), { text: 'Alter Engineering' });
  assert.deepEqual([alter.state.step, alter.state.editOf], ['done', null], texts(alter));

  // Cancel is on every step of a change, and a reason that reads like "wrong invoice type" is a reason.
  const strict = fakePort({ changeReasons: true });
  let t = await proformaTurn(strict.port, null, { text: 'edit PI/26-27/0003' });
  t = await proformaTurn(strict.port, again(t.state), { choice: 'chg:back' });
  t = await proformaTurn(strict.port, again(t.state), { choice: 'review:ok' });
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'edit:cancel')), 'at the reason');
  t = await proformaTurn(strict.port, again(t.state), { text: 'Wrong invoice type' });
  assert.deepEqual([t.state.step, t.state.reason], ['send', 'Wrong invoice type'], texts(t));
  assert.ok(t.messages.some((m) => m.options?.some((o) => o.id === 'edit:cancel')), 'at the send');
  t = await proformaTurn(strict.port, again(t.state), { choice: 'edit:cancel' });
  assert.equal(t.state.step, 'edit-pick');
  assert.equal(strict.updates.length, 0);

  // The company's Sales Order Preferences keep confirmed orders as they are: not offered, and said when asked.
  const LOCK = "Your Sales Order Preferences don't allow editing confirmed orders.";
  const locked = fakePort({ editLocked: LOCK });
  const end = await madeOne(locked.port);
  assert.ok(!end.messages.some((m) => m.options?.some((o) => o.id === 'edit:this' || o.id === 'mode:edit')));
  const asked = await proformaTurn(locked.port, again(end.state), { text: 'edit it' });
  assert.equal(asked.state.step, 'done');
  assert.ok(asked.messages.some((m) => m.tone === 'warn' && m.text === LOCK), texts(asked));
  const typed = await proformaTurn(locked.port, null, { text: 'edit PI/26-27/0003' });
  assert.ok(typed.messages.some((m) => m.text === LOCK) && typed.state.step === 'type', texts(typed));
  assert.ok(!(await proformaTurn(locked.port, null, null)).messages.some((m) => m.options?.some((o) => o.id === 'mode:edit')), 'not in the greeting');

  // A line typed on a bill of supply (no item) keeps its tax: its quantity changed, no GST question.
  const FREE = { kind: 'service' as const, itemId: null, name: 'Packing', hsnSac: '998549', uqc: 'OTH', ratePaise: 200_00, gstRatePct: 0, qty: 1, discountPct: 0, discountLabel: null, inStock: null, free: true };
  const bos = fakePort({
    async proformaToEdit(id) { return id === '7' ? { ...structuredClone(PROFORMAS[0]), lines: [{ ...FREE }], billOfSupply: true, exportWithTax: null } : null; },
  });
  t = await proformaTurn(bos.port, null, { text: 'edit PI/26-27/0003' });
  assert.equal(t.state.invoiceType, 'bos');
  t = await proformaTurn(bos.port, again(t.state), { choice: 'chg:line:0' });
  t = await proformaTurn(bos.port, again(t.state), { text: '3' });
  assert.equal(t.state.step, 'discount', texts(t));
  t = await proformaTurn(bos.port, again(t.state), { choice: 'disc:none' });
  assert.deepEqual([t.state.step, t.state.lines[0].free, t.state.lines[0].itemId, t.state.lines[0].qty], ['review', true, null, 3]);
});

test('the second check\'s cases for changing one: what to change said with the request, "keep it as it was" on a line, the customer changed by name, a recorded one the demo can\'t show', async () => {
  // What to change typed with the request is not a name: this one is opened.
  for (const t of ['edit this proforma, qty 10', 'update the PI with 20% discount', 'change the proforma to 5 pcs', 'edit this proforma, add one more brake pad'])
    assert.deepEqual(asksToEdit(t), { query: '', named: false, proforma: true, rest: '' }, t);
  assert.deepEqual(asksToEdit('edit the proforma for Apex Motors, qty 10')?.query, 'Apex Motors');
  assert.deepEqual(asksToEdit('edit the proforma for 3M India')?.query, '3M India', 'a company with a number in it, named with "for"');
  assert.deepEqual(asksToEdit('change the customer to Apex Motors'), { query: '', named: false, proforma: false, rest: '' });
  assert.deepEqual(customerChangeIn('change the customer to Apex Motors'), { name: 'Apex Motors' });
  assert.deepEqual(customerChangeIn('Change customer to Ravi Motors.'), { name: 'Ravi Motors' });
  assert.deepEqual(customerChangeIn('change the customer'), { name: null });
  assert.equal(customerChangeIn('edit the proforma for Apex Motors'), null);
  assert.equal(customerChangeIn('change PI/26-27/0003 customer to Apex'), null, 'a proforma named by number is that one');

  const APEX: BotCustomer = { ...RAVI, id: '13', name: 'Apex Motors', gstin: `33AAACA1234B1Z${gstinCheckChar('33AAACA1234B1Z')}`, legalName: 'Apex Motors Private Limited', tradeName: 'Apex Motors' };
  const short = (c: BotCustomer) => ({ id: c.id!, name: c.name, legalName: c.legalName, tradeName: c.tradeName, gstin: c.gstin, city: c.city, stateCode: c.stateCode, treatment: c.treatment });
  const { port, updates } = fakePort({
    async customers() { return [short(RAVI), short(APEX)]; },
    async customer(id) { return id === '11' ? structuredClone(RAVI) : id === '13' ? structuredClone(APEX) : null; },
  });
  const made = await madeOne(port);
  for (const said of ['edit this proforma, qty 10', 'update the PI with 20% discount', 'edit this proforma, add one more brake pad']) {
    const t = await proformaTurn(port, again(made.state), { text: said });
    assert.deepEqual([t.state.step, t.state.editOf?.proformaNumber, t.state.editOf?.fromDone], ['change', 'PI/26-27/0003', true], `${said}: ${texts(t)}`);
  }

  // "Change the customer to Apex Motors": this one opened, and Apex Motors put on it, not Apex Motors' proformas.
  let t = await proformaTurn(port, again(made.state), { text: 'change the customer to Apex Motors' });
  assert.equal(t.state.editOf?.proformaNumber, 'PI/26-27/0003', texts(t));
  assert.equal(t.state.customer?.id, '13', `${t.state.step}: ${texts(t)}`);
  assert.notEqual(t.state.step, 'edit-pick');
  // "Change the customer": straight to the company question.
  t = await proformaTurn(port, again(made.state), { text: 'change the customer' });
  assert.deepEqual([t.state.step, t.state.editOf?.proformaNumber, t.state.customer], ['company', 'PI/26-27/0003', null], texts(t));

  // A line changed: its quantity and discount as they were are offered to keep, and "keep it as it was" keeps them.
  const LINE = { ...SAVED_LINE, discountPct: 12.5, discountLabel: '12.5%' };
  const disc = fakePort({
    async proformaToEdit(id) { return id === '7' ? { ...structuredClone(PROFORMAS[0]), lines: [{ ...LINE }], billOfSupply: false, exportWithTax: null } : null; },
  });
  t = await proformaTurn(disc.port, null, { text: 'edit PI/26-27/0003' });
  t = await proformaTurn(disc.port, again(t.state), { choice: 'chg:line:0' });
  assert.equal(t.state.step, 'qty');
  const keepQty = t.messages.flatMap((m) => m.options ?? []).find((o) => o.id === 'qty:keep');
  assert.equal(keepQty?.label, 'Keep 4 sets');
  t = await proformaTurn(disc.port, again(t.state), { text: '5' });
  assert.equal(t.state.step, 'discount');
  const discOptions = t.messages.flatMap((m) => m.options ?? []);
  assert.deepEqual([discOptions[0].id, discOptions[0].label, discOptions[0].primary], ['disc:keep', 'Keep 12.5% off', true]);
  // A bare "cancel" or "keep it as it was" here is about this line, not the whole change.
  const bare = await proformaTurn(disc.port, again(t.state), { text: 'cancel' });
  assert.ok(bare.state.editOf && bare.state.step === 'discount', texts(bare));
  t = await proformaTurn(disc.port, again(t.state), { text: 'keep it as it was' });
  assert.deepEqual([t.state.step, t.state.lines[0].qty, t.state.lines[0].discountPct, t.state.lines[0].discountLabel, !!t.state.editOf], ['review', 5, 12.5, '12.5%', true], texts(t));
  assert.ok(!('was' in t.state.lines[0]), 'what it was is not kept on the line');
  // The quantity kept by its button, the discount by its button.
  t = await proformaTurn(disc.port, again(t.state), { choice: 'review:change' });
  t = await proformaTurn(disc.port, again(t.state), { choice: 'chg:line:0' });
  assert.equal(t.state.draft?.was?.qty, 5, 'the quantity as it is now');
  t = await proformaTurn(disc.port, again(t.state), { choice: 'qty:keep' });
  t = await proformaTurn(disc.port, again(t.state), { choice: 'disc:keep' });
  assert.deepEqual([t.state.step, t.state.lines[0].qty, t.state.lines[0].discountPct], ['review', 5, 12.5]);
  // "Keep it as it was" at the review gives the change up; "cancel the edit" does wherever it is said.
  const kept = await proformaTurn(disc.port, again(t.state), { text: 'keep it as it was' });
  assert.deepEqual([kept.state.step, kept.state.editOf], ['edit-pick', null], texts(kept));
  t = await proformaTurn(disc.port, again(t.state), { choice: 'chg:line:0' });
  t = await proformaTurn(disc.port, again(t.state), { text: '7' });
  t = await proformaTurn(disc.port, again(t.state), { text: 'cancel the edit' });
  assert.deepEqual([t.state.step, t.state.editOf], ['edit-pick', null], texts(t));
  assert.equal(disc.updates.length + updates.length, 0, 'nothing saved');

  // A ₹ discount kept is the same rupees off the new quantity.
  const RS = { ...SAVED_LINE, discountPct: 12.5, discountLabel: '₹500 off' };
  const rs = fakePort({
    async proformaToEdit(id) { return id === '7' ? { ...structuredClone(PROFORMAS[0]), lines: [{ ...RS }], billOfSupply: false, exportWithTax: null } : null; },
  });
  t = await proformaTurn(rs.port, null, { text: 'edit PI/26-27/0003' });
  t = await proformaTurn(rs.port, again(t.state), { choice: 'chg:line:0' });
  t = await proformaTurn(rs.port, again(t.state), { text: '5' });
  assert.equal(t.messages.flatMap((m) => m.options ?? [])[0].label, 'Keep ₹500 off');
  t = await proformaTurn(rs.port, again(t.state), { choice: 'disc:keep' });
  // ₹500 off 5 × ₹1,000 is 10%.
  assert.deepEqual([t.state.lines[0].discountPct, t.state.lines[0].discountLabel], [10, '₹500 off']);

  // The demo offers to change only what it can show as the book would.
  const rec: ProformaDemoRecording = {
    recordedAt: '', orgName: 'Demo Co', branchStateCode: '33', hsnDigits: 4, customers: [RAVI], recent: ['11'],
    items: ITEMS.map((i) => ({ ...i, stock: null })), popular: { goods: ['1', '2'], service: ['3'] }, hsnCodes: [],
    lastNumbers: { so: 'SO/26-27/0041', pi: 'PI/26-27/0009' }, samples: {},
    proformas: [{ ...PROFORMAS[0], lines: [{ ...SAVED_LINE }], editable: false }, { ...PROFORMAS[2], customerId: '11', lines: [{ ...SAVED_LINE }], editable: true }],
  };
  const demo = demoPort(rec);
  assert.deepEqual((await demo.editableProformas()).map((p) => p.salesOrderId), ['9']);
  assert.equal(await demo.proformaToEdit('7'), null);
  assert.ok(!('editable' in ((await demo.proformaToEdit('9')) ?? {})), 'the recording\'s own flag stays in the recording');
  assert.ok(!('editable' in ((await demo.proforma('7')) ?? {})));
  assert.ok(((await demo.proforma('7'))?.lines?.length ?? 0) > 0, 'still there to invoice');
});

test('the online demo changes the proforma just made and a recorded one, keeping their numbers, and saves nothing', async () => {
  const rec: ProformaDemoRecording = {
    recordedAt: '', orgName: 'Demo Co', branchStateCode: '33', hsnDigits: 4,
    customers: [RAVI], recent: ['11'],
    items: ITEMS.map((i) => ({ ...i, stock: null })),
    popular: { goods: ['1', '2'], service: ['3'] }, hsnCodes: [],
    lastNumbers: { so: 'SO/26-27/0041', pi: 'PI/26-27/0009' }, samples: {},
    proformas: [{ ...PROFORMAS[0], lines: [{ ...SAVED_LINE }] }, { ...PROFORMAS[1], lines: [{ ...SAVED_LINE }] }],
  };
  const port = demoPort(rec);
  const made = await madeOne(port);
  assert.equal(made.state.result?.proformaNumber, 'PI/26-27/0010');
  let t = await proformaTurn(port, again(made.state), { choice: 'edit:this' });
  assert.equal(t.state.step, 'change', texts(t));
  t = await proformaTurn(port, again(t.state), { choice: 'chg:line:0' });
  t = await proformaTurn(port, again(t.state), { text: '5' });
  t = await proformaTurn(port, again(t.state), { choice: 'disc:none' });
  const card = t.messages.find((m) => m.card?.type === 'preview')?.card;
  // 5 × ₹1,000 + 18% = ₹5,900.
  assert.ok(card?.type === 'preview' && card.preview.totalPaise === 5900_00);
  t = await proformaTurn(port, again(t.state), { choice: 'review:ok' });
  t = await proformaTurn(port, again(t.state), { choice: 'send:none' });
  assert.equal(t.state.step, 'done', texts(t));
  assert.deepEqual([t.state.result?.proformaNumber, t.state.result?.salesOrderNumber, t.state.result?.totalPaise], ['PI/26-27/0010', 'SO/26-27/0042', 5900_00]);
  assert.ok(t.messages.some((m) => /online demo, so nothing was saved or sent\. On your own company, \*\*PI\/26-27\/0010\*\* is changed now/.test(m.text)), texts(t));
  // Its invoice is the changed one.
  const inv = await proformaTurn(port, again(t.state), { choice: 'inv:this' });
  const invCard = inv.messages.find((m) => m.card?.type === 'preview')?.card;
  assert.ok(invCard?.type === 'preview' && invCard.preview.totalPaise === 5900_00);

  // A recorded one, picked from the list (not the one invoiced in part), keeps its own date.
  const list = await proformaTurn(port, null, { choice: 'mode:edit' });
  assert.deepEqual(list.messages.flatMap((m) => m.options ?? []).map((o) => o.id), ['edit:7']);
  t = await proformaTurn(port, again(list.state), { choice: 'edit:7' });
  const asIs = t.messages.find((m) => m.card?.type === 'preview')?.card;
  assert.ok(asIs?.type === 'preview' && asIs.preview.date === '2026-12-20' && asIs.preview.totalPaise === 4720_00, JSON.stringify(asIs));
});

const UNDO = Symbol('rollback');
async function rolledBack(fn: (trx: Trx) => Promise<void>) {
  try {
    await db.transaction().execute(async (trx) => {
      await fn(trx);
      throw UNDO;
    });
  } catch (err) {
    if (err !== UNDO) throw err;
  }
}

async function book(trx: Trx) {
  const orgId = Number((await trx.insertInto('organizations').values({ name: 'Proforma Bot Co' }).executeTakeFirstOrThrow()).insertId);
  const branchId = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'HQ', state_code: '33', is_primary: 1 }).executeTakeFirstOrThrow()).insertId);
  await installChartOfAccounts(trx, orgId);
  const acc = await accountIds(trx, orgId);
  const userId = Number((await trx.insertInto('users').values({ org_id: orgId, name: 'Asha', email: `pf-${orgId}@example.test`, role: 'admin', is_active: 1 } as never).executeTakeFirstOrThrow()).insertId);
  const item = (values: Record<string, unknown>) => trx.insertInto('items').values({
    org_id: orgId, uqc: 'NOS', purchase_price: '0.0000', gst_rate_pct: 18, sale_account_id: acc[CODE.SALES], ...values,
  } as never).executeTakeFirstOrThrow().then((r) => Number(r.insertId));
  await trx.insertInto('hsn_codes').values([
    { org_id: orgId, code: '998714', kind: 'sac', description: 'Maintenance and repair of vehicles', gst_rate_pct: 18, is_active: 1 },
  ]).execute();
  const goods = await item({ kind: 'goods', name: 'Brake pad set', hsn_sac: '8708', sale_price: '1000.0000', track_inventory: 1, opening_stock_qty: '6', opening_stock_rate: '600.0000' });
  return { orgId, branchId, userId, goods };
}

/**
 * The live port on a test's own transaction: the preview made and undone inside it, GST records and mail stood in for.
 * A new customer is added in the chat, as the demo adds one, so the save of a new customer is tested on the real book;
 * `form` keeps the book's own way, the New Customer form.
 */
async function testPort(trx: Trx, b: Awaited<ReturnType<typeof book>>, mails: unknown[], role: 'admin' | 'sales' | 'staff' = 'admin', form = false): Promise<ProformaPort> {
  const port = await livePortOn(trx, b, mails, role);
  return form ? port : { ...port, newCustomerForm: false };
}

async function livePortOn(trx: Trx, b: Awaited<ReturnType<typeof book>>, mails: unknown[], role: 'admin' | 'sales' | 'staff') {
  return livePort(
    { orgId: b.orgId, userId: b.userId, userName: 'Asha', role, branchId: b.branchId },
    {
      ex: trx,
      run: (fn) => fn(trx),
      runDry: async (fn) => {
        await sql`SAVEPOINT proforma_preview`.execute(trx);
        try {
          return await fn(trx);
        } finally {
          await sql`ROLLBACK TO SAVEPOINT proforma_preview`.execute(trx);
        }
      },
      lookup: async (gstin) => ({
        legalName: 'KAVERI SPARES PRIVATE LIMITED', tradeName: 'Kaveri Spares', status: 'Active', taxpayerType: 'Regular',
        constitution: 'Private Limited Company', registeredOn: '2018-01-01',
        address: { line: '9 Industrial Estate', city: 'Bengaluru', district: null, stateCode: gstin.slice(0, 2), pincode: '560058' },
        source: 'lookup-service',
      }),
      mail: {
        ready: true,
        send: (async (...args: unknown[]) => { mails.push(args); return { to: ['buyer@kaveri.example'] }; }) as never,
        sendInvoice: (async (...args: unknown[]) => { mails.push(['invoice', ...args]); return { to: [(args[3] as { to: string[] }).to[0]] }; }) as never,
      },
    },
  );
}

/** The client's questions for a new company by GSTIN, a stocked part with ₹ off and a new service, up to the review (B2B). */
const TO_REVIEW: [string, BotAnswer][] = [
  ['company', { text: 'Kaveri Spares' }],
  ['gstin', { text: KAVERI_GSTIN }],
  ['address', { choice: 'addr:ok' }],
  ['kind', { choice: 'kind:goods' }],
  ['product', { text: 'brake pad' }],
  ['desc', { text: 'Front axle, ceramic\n  Fits   Ashok Leyland 1612  ' }],
  ['qty', { text: '10' }],
  ['discount', { text: '₹500' }],
  ['more', { choice: 'more:yes' }],
  ['kind', { choice: 'kind:service' }],
  ['product', { text: 'Wheel alignment' }],
  ['new-hsn', { text: '998714' }],
  ['new-rate', { text: '750' }],
  ['desc', { text: 'Four-wheel laser alignment' }],
  ['qty', { text: '2' }],
  ['discount', { choice: 'disc:none' }],
  ['more', { choice: 'more:no' }],
  ['terms', { text: '60% advance, 30% on delivery, 10% after installation' }],
];

test('on the real book: the preview saves nothing, and the proforma made equals it to the paisa', async () => {
  await rolledBack(async (trx) => {
    const b = await book(trx);
    const mails: unknown[] = [];
    const port = await testPort(trx, b, mails);
    const count = async () => {
      const n = async (t: 'contacts' | 'items' | 'sales_orders' | 'audit_log') =>
        Number((await trx.selectFrom(t).select(sql<number>`COUNT(*)`.as('n')).where('org_id', '=', b.orgId).executeTakeFirstOrThrow()).n);
      return { contacts: await n('contacts'), items: await n('items'), orders: await n('sales_orders'), audits: await n('audit_log') };
    };
    const before = await count();

    // Question 7: the stock of the item on file.
    assert.deepEqual(await port.stock(String(b.goods)), { onHand: 6, onOrders: 0 });

    const atReview = await talk(port, TO_REVIEW);
    assert.equal(atReview.state.step, 'review', atReview.messages.map((m) => m.text).join(' | '));
    const card = atReview.messages.find((m) => m.card?.type === 'preview')?.card;
    assert.ok(card && card.type === 'preview');
    const p = card.preview;
    // A Karnataka buyer from a Tamil Nadu branch: IGST. ₹10,000 less ₹500 = ₹9,500, ₹1,500 of work: 18% on ₹11,000.
    assert.equal(p.taxLabel, 'IGST');
    assert.equal(p.subtotalPaise, 11_000_00);
    assert.equal(p.igstPaise, 1_980_00);
    assert.equal(p.totalPaise, 12_980_00);
    assert.deepEqual(p.adds, ['Kaveri Spares as a new customer', 'Wheel alignment as a new product']);
    // The descriptions under the names, and the payment terms in the business's own words.
    assert.deepEqual(p.lines.map((l) => [l.name, l.details]), [['Brake pad set', 'Front axle, ceramic\nFits Ashok Leyland 1612'], ['Wheel alignment', 'Four-wheel laser alignment']]);
    assert.equal(p.paymentTerms, '60% advance, 30% on delivery, 10% after installation');
    assert.deepEqual(await count(), before, 'the preview saved nothing, not even an audit row');

    let t = await proformaTurn(port, atReview.state, { choice: 'review:ok' });
    assert.equal(t.state.step, 'send');
    t = await proformaTurn(port, t.state, { choice: 'send:both' });
    assert.equal(t.state.step, 'email');
    t = await proformaTurn(port, t.state, { text: 'buyer@kaveri.example' });
    assert.equal(t.state.step, 'phone');
    const atPhone = t.state;
    t = await proformaTurn(port, atPhone, { text: '9840012345' });
    assert.equal(t.state.step, 'done', t.messages.map((m) => m.text).join(' | '));
    const result = t.state.result!;

    // Saved: the customer from the GSTIN, the new service, the order at Proforma sent with its PI number.
    const so = await trx.selectFrom('sales_orders').selectAll().where('id', '=', Number(result.salesOrderId)).executeTakeFirstOrThrow();
    assert.equal(so.stage, 'proforma');
    assert.equal(so.status, 'open');
    assert.match(result.proformaNumber, /^PI/);
    assert.equal(so.place_of_supply, '29');
    assert.equal(Math.round(Number(so.total) * 100), p.totalPaise, 'saved total = preview total');
    assert.equal(result.totalPaise, p.totalPaise);
    const c = await trx.selectFrom('contacts').selectAll().where('id', '=', so.customer_id).executeTakeFirstOrThrow();
    assert.deepEqual(
      [c.display_name, c.gstin, c.pan, c.gst_treatment, c.state_code, c.billing_address, c.billing_city, c.billing_pincode, c.email, c.phone],
      ['Kaveri Spares', KAVERI_GSTIN, KAVERI_GSTIN.slice(2, 12), 'registered', '29', '9 Industrial Estate', 'Bengaluru', '560058', 'buyer@kaveri.example', '+91 98400 12345'],
    );
    const lines = await trx.selectFrom('sales_order_lines').select(['item_id', 'qty', 'discount_pct', 'description']).where('sales_order_id', '=', so.id).orderBy('line_no').execute();
    assert.equal(lines[0].item_id, b.goods);
    assert.equal(Number(lines[0].discount_pct), 5, '₹500 off ₹10,000');
    // Saved as "Name\nDescription", which the prints split again.
    assert.deepEqual(lines.map((l) => l.description), ['Brake pad set\nFront axle, ceramic\nFits Ashok Leyland 1612', 'Wheel alignment\nFour-wheel laser alignment']);
    assert.equal(so.payment_terms, '60% advance, 30% on delivery, 10% after installation');
    const added = await trx.selectFrom('items').select(['kind', 'name', 'hsn_sac', 'uqc', 'sale_price', 'description']).where('id', '=', lines[1].item_id!).executeTakeFirstOrThrow();
    assert.deepEqual([added.kind, added.name, added.hsn_sac, added.uqc, Number(added.sale_price), added.description], ['service', 'Wheel alignment', '998714', 'OTH', 750, 'Four-wheel laser alignment']);
    const after = await count();
    assert.deepEqual([after.contacts, after.items, after.orders], [before.contacts + 1, before.items + 1, before.orders + 1]);

    // Sent both ways: the email through the app, WhatsApp as a ready message with the proforma's own link.
    assert.equal(mails.length, 1);
    const done = t.messages.find((m) => m.card?.type === 'done')!;
    const wa = done.links!.find((l) => l.href.startsWith('https://wa.me/919840012345?text='));
    assert.ok(wa, 'the WhatsApp button');
    assert.match(decodeURIComponent(wa.href.split('?text=')[1]), new RegExp(`proforma invoice ${result.proformaNumber} for ₹12,980\\.00: \\S+/share/`));
    assert.ok(done.links!.some((l) => l.href === `/print/sales-order/${so.id}?as=proforma`));
    const link = await trx.selectFrom('share_links').select('doc_kind').where('org_id', '=', b.orgId).where('doc_id', '=', so.id).executeTakeFirstOrThrow();
    assert.deepEqual(documentLinkTarget(link.doc_kind), { kind: 'sales-order', proforma: true }, 'the link opens the proforma, not the order');
    const audits = await trx.selectFrom('audit_log').select(['action', 'target_type']).where('org_id', '=', b.orgId).execute();
    for (const [action, type] of [['create', 'contact'], ['create', 'item'], ['create', 'sales-order'], ['update', 'sales_order'], ['export', 'sales-order'], ['send', 'sales-order']]) {
      assert.ok(audits.some((a) => a.action === action && a.target_type === type), `audited: ${action} ${type}`);
    }

    // The last answer sent again (a double tap) does not make a second proforma.
    const again = await proformaTurn(port, atPhone, { text: '9840012345' });
    assert.equal(again.state.result?.proformaNumber, result.proformaNumber);
    const twice = await count();
    assert.deepEqual([twice.contacts, twice.items, twice.orders], [after.contacts, after.items, after.orders]);

    // The same conversation changed after its proforma was made (its reply lost, then Back): refused, not handed the old one.
    const changed = structuredClone(atPhone);
    changed.lines[0].qty = 3;
    const refused = await proformaTurn(port, changed, { text: '9840012345' });
    // Back to the review, which now finds Kaveri Spares on file (made with the first one) and offers the changes.
    assert.equal(refused.state.step, 'change');
    assert.ok(refused.messages.some((m) => /Kaveri Spares already has GSTIN/.test(m.text)));
    assert.ok(refused.messages.some((m) => m.tone === 'error' && m.text.includes(`${result.proformaNumber} was already made from this conversation`)));
    const still = await count();
    assert.equal(still.orders, after.orders);

    // Now on file: the same GSTIN typed again picks them, it does not add them twice.
    const known = await talk(port, [['company', { text: 'Someone' }], ['gstin', { text: KAVERI_GSTIN }]]);
    assert.equal(known.state.customer?.id, String(so.customer_id));
    assert.equal(known.state.step, 'kind');
  });
});

test('on the real book: a GSTIN on a vendor is refused with the reason, and an existing customer\'s blank email is filled', async () => {
  await rolledBack(async (trx) => {
    const b = await book(trx);
    const port = await testPort(trx, b, []);
    await trx.insertInto('contacts').values({ org_id: b.orgId, kind: 'vendor', display_name: 'Supplier', gst_treatment: 'registered', state_code: '29', gstin: KAVERI_GSTIN } as never).execute();
    const vendor = await talk(port, [['company', { text: 'Someone New' }], ['gstin', { text: KAVERI_GSTIN }]]);
    assert.equal(vendor.state.step, 'gstin', 'asked again');
    assert.ok(vendor.messages.some((m) => m.tone === 'warn' && /Supplier already has GSTIN .* as a vendor/.test(m.text)));

    // Ravi Motors buys on a price list: brake pads at ₹900, 5% off from 2.
    const list = Number((await trx.insertInto('price_lists').values({ org_id: b.orgId, name: 'Garages', basis: 'per_item', is_active: 1 } as never).executeTakeFirstOrThrow()).insertId);
    await trx.insertInto('price_list_items').values({ price_list_id: list, item_id: b.goods, rate: '900.0000' } as never).execute();
    await trx.insertInto('price_list_discounts').values({ price_list_id: list, item_id: b.goods, min_qty: '2', discount_pct: '5' } as never).execute();
    const ravi = Number((await trx.insertInto('contacts').values({ org_id: b.orgId, kind: 'customer', display_name: 'Ravi Motors', gst_treatment: 'unregistered', state_code: '33', price_list_id: list } as never).executeTakeFirstOrThrow()).insertId);
    // Each request gets its own port, as the route makes one per turn: this one sees Ravi Motors.
    const end = await talk(await testPort(trx, b, []), [
      ['company', { text: 'ravi motors' }],
      ['kind', { text: 'brake pad set 2 nos' }],
      ['discount', { choice: 'disc:5' }],
      ['more', { choice: 'more:no' }],
      ['review', { choice: 'review:ok' }],
      ['send', { text: 'email accounts@ravi.example' }],
    ], null, 'b2c');
    assert.equal(end.state.step, 'done', end.messages.map((m) => m.text).join(' | '));
    const c = await trx.selectFrom('contacts').select(['email']).where('id', '=', ravi).executeTakeFirstOrThrow();
    assert.equal(c.email, 'accounts@ravi.example');
    const so = await trx.selectFrom('sales_orders').select(['customer_id', 'supply_type', 'total']).where('id', '=', Number(end.state.result!.salesOrderId)).executeTakeFirstOrThrow();
    // 2 × ₹900 less 5% = ₹1,710, + 18% = ₹2,017.80, rounded to ₹2,018.
    assert.deepEqual([so.customer_id, so.supply_type, Number(so.total)], [ravi, 'intra', 2018]);
  });
});

test('on the real book: the proforma becomes the tax invoice it previewed, the order is ready with its challan, made once, seen only by who may', async () => {
  await rolledBack(async (trx) => {
    const b = await book(trx);
    const mails: unknown[] = [];
    const ravi = Number((await trx.insertInto('contacts').values({ org_id: b.orgId, kind: 'customer', display_name: 'Ravi Motors', gst_treatment: 'unregistered', state_code: '33', email: 'accounts@ravi.example' } as never).executeTakeFirstOrThrow()).insertId);
    const port = await testPort(trx, b, mails);
    const made = await talk(port, [
      ['company', { text: 'ravi motors' }],
      ['kind', { text: 'brake pad set 2 nos' }],
      ['discount', { choice: 'disc:none' }],
      ['more', { choice: 'more:no' }],
      ['review', { choice: 'review:ok' }],
      ['send', { choice: 'send:none' }],
    ], null, 'b2c');
    assert.equal(made.state.step, 'done', made.messages.map((m) => m.text).join(' | '));
    const soId = Number(made.state.result!.salesOrderId);
    const pi = made.state.result!.proformaNumber;
    assert.deepEqual((await port.openProformas()).map((p) => p.proformaNumber), [pi], 'listed to invoice');
    const invoicesNow = async () => Number((await trx.selectFrom('invoices').select(sql<number>`COUNT(*)`.as('n')).where('org_id', '=', b.orgId).executeTakeFirstOrThrow()).n);

    // The preview: the invoice the order's Ready raises, made and undone.
    let t = await proformaTurn(port, made.state, { choice: 'inv:this' });
    assert.equal(t.state.step, 'inv-review', t.messages.map((m) => m.text).join(' | '));
    const card = t.messages.find((m) => m.card?.type === 'preview')?.card;
    assert.ok(card?.type === 'preview');
    const p = card.preview;
    // 2 × ₹1,000 + 18% within Tamil Nadu = ₹2,360, as on the proforma.
    assert.equal(p.totalPaise, 2_360_00);
    assert.equal(p.totalPaise, made.state.result!.totalPaise, 'the invoice is the proforma, priced the same');
    assert.equal(p.title, 'Tax invoice');
    assert.ok(p.dueDate, 'the due date from the customer\'s terms');
    assert.ok(p.notes?.some((n) => /delivery challan \(DC/.test(n)), p.notes?.join(' | '));
    assert.equal(await invoicesNow(), 0, 'the preview made nothing');
    const so0 = await trx.selectFrom('sales_orders').select(['stage', 'status']).where('id', '=', soId).executeTakeFirstOrThrow();
    assert.deepEqual([so0.stage, so0.status], ['proforma', 'open'], 'and moved nothing');

    t = await proformaTurn(port, t.state, { choice: 'inv:ok' });
    t = await proformaTurn(port, t.state, { choice: 'send:both' });
    assert.equal(t.state.step, 'inv-phone', 'email on file; the WhatsApp number asked');
    const atPhone = t.state;
    t = await proformaTurn(port, atPhone, { text: '9840012345' });
    assert.equal(t.state.step, 'inv-done', t.messages.map((m) => m.text).join(' | '));
    const inv = t.state.invoice!;

    const row = await trx.selectFrom('invoices').selectAll().where('id', '=', Number(inv.invoiceId)).executeTakeFirstOrThrow();
    assert.equal(Math.round(Number(row.total) * 100), p.totalPaise, 'made = previewed');
    assert.equal(row.customer_id, ravi);
    assert.equal(row.source_doc_type, 'sales_order');
    assert.equal(row.source_doc_id, soId);
    assert.equal(row.status, 'sent', 'sent once its link went out');
    assert.ok(row.journal_entry_id, 'posted to the books');
    const so = await trx.selectFrom('sales_orders').select(['stage', 'status']).where('id', '=', soId).executeTakeFirstOrThrow();
    assert.deepEqual([so.stage, so.status], ['ready', 'invoiced']);
    const dc = await trx.selectFrom('delivery_challans').select(['id', 'number', 'invoice_id', 'status']).where('org_id', '=', b.orgId).executeTakeFirstOrThrow();
    assert.deepEqual([String(dc.id), dc.number, dc.invoice_id, dc.status], [inv.challanId, inv.challanNumber, row.id, 'invoiced']);
    assert.deepEqual((await port.openProformas()).map((x) => x.proformaNumber), [], 'no longer open');

    // Sent both ways: the email through the app's invoice email, WhatsApp with the invoice's own link.
    assert.equal(mails.length, 1);
    assert.equal((mails[0] as unknown[])[0], 'invoice');
    const done = t.messages.find((m) => m.card?.type === 'invoiced')!;
    const wa = done.links!.find((l) => l.href.startsWith('https://wa.me/919840012345?text='));
    assert.ok(wa);
    assert.match(decodeURIComponent(wa.href.split('?text=')[1]), new RegExp(`tax invoice ${inv.invoiceNumber.replace(/\//g, '\\/')} for ₹2,360\\.00, due by \\d{2}/\\d{2}/\\d{4}\\. View, download or pay it here: \\S+/share/`));
    assert.ok(done.links!.some((l) => l.href === `/sales/invoices/${inv.invoiceId}/print`));
    const link = await trx.selectFrom('share_links').select(['doc_type', 'doc_id']).where('org_id', '=', b.orgId).where('doc_type', '=', 'invoice').executeTakeFirstOrThrow();
    assert.equal(link.doc_id, row.id);
    const audits = await trx.selectFrom('audit_log').select(['action', 'target_type', 'detail']).where('org_id', '=', b.orgId).execute();
    for (const [action, type] of [['update', 'sales_order'], ['create', 'invoice'], ['export', 'invoice'], ['send', 'invoice']]) {
      assert.ok(audits.some((a) => a.action === action && a.target_type === type && /proforma assistant/.test(a.detail ?? '')), `audited: ${action} ${type}`);
    }

    // The order's edit log has its old → new, as the screen's Ready button leaves it.
    const trail = await trx.selectFrom('audit_log').select(['payload']).where('org_id', '=', b.orgId)
      .where('action', '=', 'update').where('target_type', '=', 'sales_order').where('detail', 'like', '%Ready for delivery%').executeTakeFirstOrThrow();
    const change = (typeof trail.payload === 'string' ? JSON.parse(trail.payload) : trail.payload) as { before: { stage: string }; after: { stage: string; status: string } };
    assert.deepEqual([change.before.stage, change.after.stage, change.after.status], ['proforma', 'ready', 'invoiced']);

    // The last answer sent again (a double tap, or an answer lost on the way back) does not make a second invoice…
    const again = await proformaTurn(port, atPhone, { text: '9840012345' });
    assert.equal(again.state.invoice?.invoiceNumber, inv.invoiceNumber);
    assert.equal(await invoicesNow(), 1);
    // …nor send it again: no second email, share link or audit row, and the same WhatsApp message to tap.
    assert.equal(mails.length, 1, 'emailed once');
    assert.equal((await trx.selectFrom('share_links').select('id').where('org_id', '=', b.orgId).where('doc_type', '=', 'invoice').execute()).length, 1, 'one link');
    assert.equal((await trx.selectFrom('audit_log').select('id').where('org_id', '=', b.orgId).where('action', '=', 'send').where('target_type', '=', 'invoice').execute()).length, 1, 'one send in the trail');
    assert.ok(again.messages.find((m) => m.card?.type === 'invoiced')?.links?.some((l) => l.href === wa.href), 'the same WhatsApp message');
    // Typed for again in a new conversation: not open any more.
    const late = await proformaTurn(port, null, { text: `convert ${pi} to invoice` });
    assert.equal(late.state.step, 'inv-pick');
    assert.ok(late.messages.some((m) => /There is no open proforma to invoice/.test(m.text)));

    // Another proforma: someone who sees only their own records does not see it; one who may not edit sales cannot invoice it.
    const second = await talk(await testPort(trx, b, []), [
      ['company', { text: 'ravi motors' }],
      ['kind', { text: 'brake pad set 1 nos' }],
      ['discount', { choice: 'disc:none' }],
      ['more', { choice: 'more:no' }],
      ['review', { choice: 'review:ok' }],
      ['send', { choice: 'send:none' }],
    ], null, 'b2c');
    const other = Number((await trx.insertInto('users').values({ org_id: b.orgId, name: 'Other', email: `pf-other-${b.orgId}@example.test`, role: 'sales', is_active: 1 } as never).executeTakeFirstOrThrow()).insertId);
    assert.deepEqual(await withOwnerScope(other, () => port.openProformas()), [], 'not their proforma');
    assert.equal((await withOwnerScope(b.userId, () => port.openProformas())).length, 1, 'their own');
    // Nor by its id put in the state by hand: not previewed, not made, and the conversation says it is not open to them.
    const theirs = { ...second.state, source: { salesOrderId: second.state.result!.salesOrderId, salesOrderNumber: '', proformaNumber: 'PI', customerName: '', totalPaise: 0 } };
    assert.equal(await withOwnerScope(other, () => port.proforma(second.state.result!.salesOrderId)), null);
    await assert.rejects(withOwnerScope(other, () => port.invoicePreview(theirs)), /not open any more/);
    await assert.rejects(withOwnerScope(other, () => port.makeInvoice({ ...theirs, key: `${theirs.key}-other` })), /not open any more/);
    const notTheirs = await withOwnerScope(other, () => proformaTurn(port, second.state, { choice: 'inv:this' }));
    assert.equal(notTheirs.state.step, 'inv-pick');
    assert.ok(notTheirs.messages.some((m) => /not open any more/.test(m.text)));
    assert.equal(await invoicesNow(), 1, 'nothing made for them');
    const staff = await testPort(trx, b, [], 'staff');
    assert.equal(staff.canInvoice, false);
    assert.deepEqual(await staff.openProformas(), []);
    await assert.rejects(staff.makeInvoice({ ...second.state, source: { salesOrderId: second.state.result!.salesOrderId, salesOrderNumber: '', proformaNumber: '', customerName: '', totalPaise: 0 } }), /needs the right to edit sales/);
    const refused = await proformaTurn(staff, second.state, { choice: 'inv:this' });
    assert.ok(refused.messages.some((m) => m.tone === 'warn' && /needs the right to edit sales/.test(m.text)));
    assert.equal(await invoicesNow(), 1);

    // More than is left in stock (6 at the start, 2 invoiced): the books allow it with a warning, and the preview says so.
    assert.ok(!p.notes?.some((n) => /below zero/.test(n)), 'the first one stayed within stock');
    const big = await talk(await testPort(trx, b, []), [
      ['company', { text: 'ravi motors' }],
      ['kind', { text: 'brake pad set 9 nos' }],
      ['discount', { choice: 'disc:none' }],
      ['more', { choice: 'more:no' }],
      ['review', { choice: 'review:ok' }],
      ['send', { choice: 'send:none' }],
    ], null, 'b2c');
    const bigTurn = await proformaTurn(await testPort(trx, b, []), big.state, { choice: 'inv:this' });
    const bigCard = bigTurn.messages.find((m) => m.card?.type === 'preview')?.card;
    assert.ok(bigCard?.type === 'preview' && bigCard.preview.notes?.some((n) => /Brake pad set goes below zero in stock with this invoice \(-5 NOS after it\)/.test(n)), JSON.stringify(bigCard && bigCard.type === 'preview' ? bigCard.preview.notes : null));
    assert.equal(await invoicesNow(), 1, 'still only previewed');
  });
});

test('on the real book: a bill of supply, an export under the LUT and with IGST, an SEZ unit and a B2C buyer are each saved as that type and invoiced as it', async () => {
  await rolledBack(async (trx) => {
    const b = await book(trx);
    const today = indiaToday();
    const y = Number(today.slice(0, 4));
    await trx.updateTable('organizations').set({ lut_declared: 1, lut_arn: 'AD3303260456781', lut_valid_from: `${y - 1}-01-01`, lut_valid_to: `${y + 1}-12-31`, export_igst: 'nil_lut' } as never)
      .where('id', '=', b.orgId).execute();
    const acc = await accountIds(trx, b.orgId);
    const dal = Number((await trx.insertInto('items').values({
      org_id: b.orgId, kind: 'goods', name: 'Tur dal', uqc: 'KGS', hsn_sac: '0713', sale_price: '120.0000', purchase_price: '0.0000', gst_rate_pct: 0, tax_pref: 'exempt',
      sale_account_id: acc[CODE.SALES],
    } as never).executeTakeFirstOrThrow()).insertId);
    const order = (id: string) => trx.selectFrom('sales_orders').selectAll().where('id', '=', Number(id)).executeTakeFirstOrThrow();
    const customerOf = (id: number) => trx.selectFrom('contacts').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const finish: [string, BotAnswer][] = [['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['terms', { choice: 'terms:none' }]];

    // ── A bill of supply ──
    const atReview = await talk(await testPort(trx, b, []), [
      ['company', { text: 'Green Grocers' }],
      ['gstin', { choice: 'gst:none' }],
      ['address-text', { text: '4 Market Road, Chennai 600001' }],
      ['kind', { text: 'tur dal 10 kgs' }],
      ...finish,
    ], null, 'bos');
    assert.equal(atReview.state.step, 'review', atReview.messages.map((m) => m.text).join(' | '));
    const card = atReview.messages.find((m) => m.card?.type === 'preview')?.card;
    assert.ok(card?.type === 'preview');
    assert.deepEqual([card.preview.typeLabel, card.preview.taxLabel, card.preview.totalPaise], ['Bill of Supply', 'No GST (bill of supply)', 1200_00]);
    let port = await testPort(trx, b, []);
    let t = await proformaTurn(port, atReview.state, { choice: 'review:ok' });
    t = await proformaTurn(port, t.state, { choice: 'send:none' });
    assert.equal(t.state.step, 'done', t.messages.map((m) => m.text).join(' | '));
    const bosSo = await order(t.state.result!.salesOrderId);
    assert.deepEqual([bosSo.bill_of_supply, bosSo.supply_type, Number(bosSo.total), Number(bosSo.cgst) + Number(bosSo.sgst) + Number(bosSo.igst)], [1, 'intra', 1200, 0]);
    const print = await printableDocument(trx, b.orgId, 'sales-order', bosSo.id, { proforma: true });
    assert.equal(print.taxColumns, 'none');
    assert.match(print.endorsement ?? '', /The bill of supply follows on delivery/);
    assert.ok(print.facts.some((f) => f.label === 'Supply' && /Bill of supply/.test(f.value)));
    // Its invoice is a bill of supply too.
    t = await proformaTurn(port, t.state, { choice: 'inv:this' });
    const invCard = t.messages.find((m) => m.card?.type === 'preview')?.card;
    assert.ok(invCard?.type === 'preview');
    assert.deepEqual([invCard.preview.title, invCard.preview.typeLabel], ['Bill of supply', 'Bill of Supply']);
    t = await proformaTurn(port, t.state, { choice: 'inv:ok' });
    t = await proformaTurn(port, t.state, { choice: 'send:none' });
    assert.equal(t.state.step, 'inv-done', t.messages.map((m) => m.text).join(' | '));
    const bosInv = await trx.selectFrom('invoices').select(['bill_of_supply', 'total', 'cgst', 'sgst']).where('id', '=', Number(t.state.invoice!.invoiceId)).executeTakeFirstOrThrow();
    assert.deepEqual([bosInv.bill_of_supply, Number(bosInv.total), Number(bosInv.cgst) + Number(bosInv.sgst)], [1, 1200, 0]);
    // A taxed line on a bill of supply is refused, made new or edited in; an edit that does not say keeps it a bill of supply.
    const grocer = bosSo.customer_id;
    await assert.rejects(createSalesOrder(trx, b.orgId, b.userId, { branchId: b.branchId, customerId: grocer, date: today, billOfSupply: true, lines: [{ itemId: b.goods, qty: 1 }] }),
      /A bill of supply carries no tax/);
    const plain = await createSalesOrder(trx, b.orgId, b.userId, { branchId: b.branchId, customerId: grocer, date: today, billOfSupply: true, lines: [{ itemId: dal, qty: 2 }] });
    await updateSalesDocument(trx, b.orgId, b.userId, plain.id, { kind: 'sales-order', input: { branchId: b.branchId, customerId: grocer, date: today, lines: [{ itemId: dal, qty: 3 }] } });
    assert.equal((await order(String(plain.id))).bill_of_supply, 1, 'kept on an edit');
    await assert.rejects(updateSalesDocument(trx, b.orgId, b.userId, plain.id, { kind: 'sales-order', input: { branchId: b.branchId, customerId: grocer, date: today, lines: [{ itemId: b.goods, qty: 1 }] } }),
      /A bill of supply carries no tax/);
    // The order form's box says so either way, and unticked the order is a tax invoice again.
    const back = await createSalesOrder(trx, b.orgId, b.userId, { branchId: b.branchId, customerId: grocer, date: today, billOfSupply: true, lines: [{ itemId: dal, qty: 1 }] });
    const formEdit = toSalesDocInput({ kind: 'sales-order', branchId: b.branchId, customerId: grocer, date: today, billOfSupply: false, lines: [{ itemId: String(b.goods), qty: 1 }] } as never, b.branchId);
    assert.equal(formEdit.kind === 'sales-order' && formEdit.input.billOfSupply, false);
    await updateSalesDocument(trx, b.orgId, b.userId, back.id, formEdit);
    const backSo = await order(String(back.id));
    assert.ok(backSo.bill_of_supply === 0 && Number(backSo.cgst) + Number(backSo.sgst) > 0, 'a tax invoice again, with its GST');
    // A 0% line whose HSN code carries cess is not a bill of supply's.
    await trx.insertInto('hsn_codes').values({ org_id: b.orgId, code: '2402', kind: 'hsn', description: 'Cigars', gst_rate_pct: '0', cess_rate_pct: '5' } as never).execute();
    await assert.rejects(createSalesOrder(trx, b.orgId, b.userId, { branchId: b.branchId, customerId: grocer, date: today, billOfSupply: true,
      lines: [{ description: 'Cheroots', hsnSac: '2402', qty: 1, ratePaise: 100_00, gstRatePct: 0 }] }), /line 1's HSN code 2402 carries cess/);
    // A copy of it is a bill of supply too; a recurring bill of supply with cess is refused when saved.
    const copy = await cloneDocument(trx, b.orgId, b.userId, 'sales-order', plain.id, today);
    assert.equal((await order(String(copy.id))).bill_of_supply, 1, 'cloned as a bill of supply');
    await assert.rejects(createProfile(trx, b.orgId, { branchId: b.branchId, customerId: grocer, name: 'Cheroots', entityType: 'bill_of_supply', frequency: 'monthly', every: 1,
      startDate: today, lines: [{ itemId: null, description: 'Cheroots', qty: 1, ratePaise: 100_00, gstRatePct: 0, hsnSac: '2402' }] } as never), /HSN code 2402 carries cess/);
    // Invoiced from its challan, it is a bill of supply as well.
    const dc = await challanFromSalesOrder(trx, b.orgId, b.userId, plain.id, { date: today });
    const fromDc = await invoiceFromChallan(trx, b.orgId, b.userId, dc.id, { date: today, dueDate: today });
    assert.equal((await trx.selectFrom('invoices').select('bill_of_supply').where('id', '=', fromDc.id).executeTakeFirstOrThrow()).bill_of_supply, 1);

    // ── An export under the LUT: a new customer abroad ──
    const lut = await talk(await testPort(trx, b, []), [
      ['company', { text: 'Gulf Fleet Services LLC' }],
      ['country', { text: 'UAE' }],
      ['address-text', { text: 'PO Box 4411, Jebel Ali, Dubai' }],
      ['export-tax', { choice: 'tax:lut' }],
      ['kind', { text: 'brake pad set 2 nos' }],
      ...finish,
      ['review', { choice: 'review:ok' }],
      ['send', { choice: 'send:none' }],
    ], null, 'export');
    assert.equal(lut.state.step, 'done', lut.messages.map((m) => m.text).join(' | '));
    const lutSo = await order(lut.state.result!.salesOrderId);
    assert.deepEqual([lutSo.supply_type, lutSo.place_of_supply, Number(lutSo.igst), Number(lutSo.total)], ['export_lut', '96', 0, 2000]);
    const gulf = await customerOf(lutSo.customer_id);
    assert.deepEqual([gulf.gst_treatment, gulf.country, gulf.state_code, gulf.gstin, gulf.billing_country], ['overseas', 'AE', '96', null, 'United Arab Emirates']);
    port = await testPort(trx, b, []);
    t = await proformaTurn(port, lut.state, { choice: 'inv:this' });
    const lutCard = t.messages.find((m) => m.card?.type === 'preview')?.card;
    assert.ok(lutCard?.type === 'preview' && lutCard.preview.typeLabel === 'Export under LUT (no IGST)', JSON.stringify(lutCard));
    t = await proformaTurn(port, t.state, { choice: 'inv:ok' });
    t = await proformaTurn(port, t.state, { choice: 'send:none' });
    assert.equal((await trx.selectFrom('invoices').select('supply_type').where('id', '=', Number(t.state.invoice!.invoiceId)).executeTakeFirstOrThrow()).supply_type, 'export_lut');

    // ── An export with IGST: the same customer, now on file ──
    const paid = await talk(await testPort(trx, b, []), [
      ['company', { text: 'Gulf Fleet Services LLC' }],
      ['export-tax', { choice: 'tax:igst' }],
      ['kind', { text: 'brake pad set 1 nos' }],
      ...finish,
      ['review', { choice: 'review:ok' }],
      ['send', { choice: 'send:none' }],
    ], null, 'export');
    const paidSo = await order(paid.state.result!.salesOrderId);
    assert.deepEqual([paidSo.customer_id, paidSo.supply_type, Number(paidSo.igst), Number(paidSo.total)], [gulf.id, 'export_with_tax', 180, 1180]);

    // ── An SEZ unit ──
    const sez = await talk(await testPort(trx, b, []), [
      ['company', { text: 'Falcon Exports' }],
      ['gstin', { text: KAVERI_GSTIN }],
      ['address', { choice: 'addr:ok' }],
      ['kind', { text: 'brake pad set 1 nos' }],
      ...finish,
      ['review', { choice: 'review:ok' }],
      ['send', { choice: 'send:none' }],
    ], null, 'sez');
    const sezSo = await order(sez.state.result!.salesOrderId);
    assert.deepEqual([sezSo.supply_type, Number(sezSo.igst), (await customerOf(sezSo.customer_id)).gst_treatment], ['sez', 0, 'sez']);
    assert.ok((await printableDocument(trx, b.orgId, 'sales-order', sezSo.id, { proforma: true })).facts.some((f) => f.value === 'To an SEZ unit, without IGST'));

    // ── A B2C buyer: no GSTIN asked ──
    const b2c = await talk(await testPort(trx, b, []), [
      ['company', { text: 'Walk-in Customer' }],
      ['address-text', { text: '2 Beach Road, Chennai 600001' }],
      ['kind', { text: 'brake pad set 1 nos' }],
      ...finish,
      ['review', { choice: 'review:ok' }],
      ['send', { choice: 'send:none' }],
    ], null, 'b2c');
    const b2cSo = await order(b2c.state.result!.salesOrderId);
    const walkIn = await customerOf(b2cSo.customer_id);
    assert.deepEqual([walkIn.gst_treatment, walkIn.gstin, walkIn.state_code, b2cSo.supply_type, Number(b2cSo.cgst) > 0], ['unregistered', null, '33', 'intra', true]);
  });
});

test('on the real book: a proforma changed keeps its number, date, stage and the order\'s other fields, its typed lines stay text; refused once invoiced, to others, without the right or when the order is locked; the reason kept', async () => {
  await rolledBack(async (trx) => {
    const b = await book(trx);
    const mails: unknown[] = [];
    await trx.insertInto('contacts').values({ org_id: b.orgId, kind: 'customer', display_name: 'Ravi Motors', gst_treatment: 'unregistered', state_code: '33', email: 'accounts@ravi.example' } as never).execute();
    const port = await testPort(trx, b, mails);
    const made = await talk(port, [
      ['company', { text: 'ravi motors' }],
      ['kind', { text: 'brake pad set 2 nos' }],
      ['discount', { choice: 'disc:none' }],
      ['more', { choice: 'more:no' }],
      ['review', { choice: 'review:ok' }],
      ['send', { choice: 'send:email' }],
    ], null, 'b2c');
    assert.equal(made.state.step, 'done', texts(made));
    assert.equal(mails.length, 1, 'emailed when made');
    const soId = Number(made.state.result!.salesOrderId);
    const pi = made.state.result!.proformaNumber;
    const n = async (t: 'items' | 'sales_orders' | 'contacts') => Number((await trx.selectFrom(t).select(sql<number>`COUNT(*)`.as('n')).where('org_id', '=', b.orgId).executeTakeFirstOrThrow()).n);
    const edits = () => trx.selectFrom('audit_log').select(['detail', 'payload', 'reason']).where('org_id', '=', b.orgId)
      .where('action', '=', 'update').where('target_type', '=', 'sales-order').where('detail', 'like', 'Edited %').execute();

    // What the order's own form sets, and the assistant does not ask about, and a line typed on it with no item.
    await trx.updateTable('sales_orders').set({
      notes: 'Deliver to the back gate.', terms: 'Advance 50%.', reference_number: 'PO-778', shipping_charge: '150.0000', expected_ship_date: '2027-01-05',
      payment_terms: 'net_30', delivery_method: 'By road', adjustment: '-10.0000', adjustment_label: 'Round off',
    }).where('id', '=', soId).execute();
    await trx.insertInto('sales_order_lines').values({ org_id: b.orgId, sales_order_id: soId, line_no: 2, item_id: null, description: 'Packing and forwarding', hsn_sac: '998714', qty: '1', uqc: 'OTH', rate: '200.0000', discount_pct: '0', gst_rate_pct: '18' } as never).execute();
    const was = await trx.selectFrom('sales_orders').selectAll().where('id', '=', soId).executeTakeFirstOrThrow();
    const [items0, orders0, contacts0] = [await n('items'), await n('sales_orders'), await n('contacts')];

    // Opened: both lines, the typed one as text; the shipping counted; its own date.
    let t = await proformaTurn(port, again(made.state), { choice: 'edit:this' });
    assert.equal(t.state.step, 'change', texts(t));
    assert.deepEqual(t.state.lines.map((l) => [l.name, l.itemId === null, l.free ?? false, l.kind, l.qty]), [['Brake pad set', false, false, 'goods', 2], ['Packing and forwarding', true, true, 'service', 1]]);
    const asIs = t.messages.find((m) => m.card?.type === 'preview')?.card;
    assert.ok(asIs?.type === 'preview');
    // 2 × ₹1,000 + ₹200, + 18% within Tamil Nadu = ₹2,596, ₹150 shipping and ₹10 off = ₹2,736.
    assert.equal(asIs.preview.totalPaise, 2736_00);
    assert.deepEqual(asIs.preview.extras, [{ label: 'Shipping', paise: 150_00 }, { label: 'Round off', paise: -10_00 }]);
    assert.deepEqual(asIs.preview.lines.map((l) => l.isNew), [false, false], 'nothing new to add');
    assert.equal(asIs.preview.date, String(was.proforma_date).slice(0, 10));
    assert.deepEqual(asIs.preview.adds, []);

    t = await proformaTurn(port, again(t.state), { choice: 'chg:line:0' });
    t = await proformaTurn(port, again(t.state), { text: '3' });
    t = await proformaTurn(port, again(t.state), { choice: 'disc:none' });
    assert.equal(t.state.step, 'review', texts(t));
    const review = t.messages.find((m) => m.card?.type === 'preview')?.card;
    // 3 × ₹1,000 + ₹200 = ₹3,200 + 18% = ₹3,776, ₹150 shipping and ₹10 off = ₹3,916.
    assert.ok(review?.type === 'preview' && review.preview.totalPaise === 3916_00);
    const still = await trx.selectFrom('sales_orders').select(['total']).where('id', '=', soId).executeTakeFirstOrThrow();
    assert.equal(String(still.total), String(was.total), 'the preview saved nothing');
    t = await proformaTurn(port, again(t.state), { choice: 'review:ok' });
    const atSend = again(t.state);
    t = await proformaTurn(port, atSend, { choice: 'send:email' });
    assert.equal(t.state.step, 'done', texts(t));
    assert.equal(t.state.result?.totalPaise, 3916_00);
    assert.equal(t.state.result?.proformaNumber, pi);
    // The total before, as the book had it (the line typed in above was not counted in it).
    const doneCard = t.messages.find((m) => m.card?.type === 'done')?.card;
    assert.ok(doneCard?.type === 'done' && doneCard.wasTotalPaise === Math.round(Number(was.total) * 100), JSON.stringify(doneCard));

    const now = await trx.selectFrom('sales_orders').selectAll().where('id', '=', soId).executeTakeFirstOrThrow();
    for (const k of ['number', 'proforma_number', 'proforma_date', 'stage', 'status', 'order_date', 'notes', 'terms', 'reference_number', 'expected_ship_date', 'shipping_charge',
      'adjustment', 'adjustment_label', 'payment_terms', 'delivery_method', 'salesperson_id', 'reverse_charge', 'bill_of_supply', 'created_by_user_id', 'branch_id', 'customer_id', 'place_of_supply'] as const) {
      assert.equal(String(now[k]), String(was[k]), `${k} kept`);
    }
    assert.equal(Math.round(Number(now.total) * 100), 3916_00, 'the new total');
    const lines = await trx.selectFrom('sales_order_lines').select(['item_id', 'description', 'qty', 'rate']).where('sales_order_id', '=', soId).orderBy('line_no').execute();
    assert.deepEqual(lines.map((l) => [l.item_id === null, l.description, Number(l.qty), Number(l.rate)]), [[false, 'Brake pad set', 3, 1000], [true, 'Packing and forwarding', 1, 200]]);
    assert.deepEqual([await n('items'), await n('sales_orders'), await n('contacts')], [items0, orders0, contacts0], 'the same order: no new order, item or customer');
    const trail = await edits();
    assert.equal(trail.length, 1);
    assert.match(trail[0].detail ?? '', new RegExp(`^Edited ${now.number.replace(/\//g, '\\/')}, proforma ${pi.replace(/\//g, '\\/')} \\(proforma assistant\\)$`));
    const change = (typeof trail[0].payload === 'string' ? JSON.parse(trail[0].payload) : trail[0].payload) as { before: { header: Record<string, unknown> } | Record<string, unknown>; after: unknown };
    assert.ok(change.before && change.after, 'old → new for the edit log');
    assert.equal(mails.length, 2, 'emailed again: the changed one is a send of its own');

    // The same save sent again (a double tap, an answer lost): saved once and sent once.
    const twice = await proformaTurn(port, atSend, { choice: 'send:email' });
    assert.equal(twice.state.result?.totalPaise, 3916_00);
    assert.equal((await edits()).length, 1);
    assert.equal(mails.length, 2);

    // Made a bill of supply with a taxed item: refused at the review, said, nothing saved.
    t = await proformaTurn(port, again(t.state), { choice: 'edit:this' });
    t = await proformaTurn(port, again(t.state), { choice: 'chg:type' });
    t = await proformaTurn(port, again(t.state), { choice: 'type:bos' });
    assert.equal(t.state.step, 'change', texts(t));
    assert.ok(t.messages.some((m) => m.tone === 'error' && /A bill of supply carries no tax/.test(m.text)), texts(t));
    t = await proformaTurn(port, again(t.state), { choice: 'edit:cancel' });
    assert.equal(t.state.step, 'done');
    assert.equal((await edits()).length, 1);
    const doneState = again(t.state);

    // Someone else who sees only their own records: nothing to change, and by its id put in by hand, refused.
    const other = Number((await trx.insertInto('users').values({ org_id: b.orgId, name: 'Other', email: `pf-edit-${b.orgId}@example.test`, role: 'sales', is_active: 1 } as never).executeTakeFirstOrThrow()).insertId);
    const byHand: BotState = { ...doneState, step: 'send', sendBy: 'none', editOf: { salesOrderId: String(soId), salesOrderNumber: now.number, proformaNumber: pi, totalPaise: 0, fromDone: false, was: { customer: doneState.customer!, lines: doneState.lines, invoiceType: 'b2c', exportWithTax: null, paymentTerms: null } } };
    assert.deepEqual(await withOwnerScope(other, () => port.editableProformas()), []);
    assert.equal(await withOwnerScope(other, () => port.proformaToEdit(String(soId))), null);
    await assert.rejects(withOwnerScope(other, () => port.update({ ...byHand, key: `${byHand.key}-other` })), /can't be changed any more/);
    const notTheirs = await withOwnerScope(other, () => proformaTurn(port, doneState, { choice: 'edit:this' }));
    assert.equal(notTheirs.state.step, 'done');
    assert.ok(notTheirs.messages.some((m) => m.tone === 'warn' && /can't be changed any more/.test(m.text)), texts(notTheirs));
    // Someone who may not edit sales.
    const staff = await testPort(trx, b, [], 'staff');
    assert.equal(staff.canEdit, false);
    assert.deepEqual(await staff.editableProformas(), []);
    await assert.rejects(staff.update({ ...byHand, key: `${byHand.key}-staff` }), /needs the right to edit sales/);
    assert.equal((await edits()).length, 1);

    // A company that keeps a reason for every change: refused without one, and kept in the trail with it.
    await setPolicies(trx, b.orgId, null, { controls: { changeReasons: true } } as never);
    const strict = await testPort(trx, b, mails);
    assert.equal(strict.changeReasons, true);
    await assert.rejects(strict.update({ ...byHand, key: `${byHand.key}-strict` }), /Say why you are changing it/);
    t = await proformaTurn(strict, doneState, { choice: 'edit:this' });
    t = await proformaTurn(strict, again(t.state), { choice: 'chg:line:0' });
    t = await proformaTurn(strict, again(t.state), { text: '4' });
    t = await proformaTurn(strict, again(t.state), { choice: 'disc:none' });
    t = await proformaTurn(strict, again(t.state), { choice: 'review:ok' });
    assert.equal(t.state.step, 'edit-reason', texts(t));
    t = await proformaTurn(strict, again(t.state), { choice: 'why:mistake' });
    t = await proformaTurn(strict, again(t.state), { choice: 'send:none' });
    assert.equal(t.state.step, 'done', texts(t));
    const withReason = await edits();
    assert.equal(withReason.length, 2);
    assert.ok(withReason.some((r) => r.reason === 'Correcting a mistake'), JSON.stringify(withReason.map((r) => r.reason)));
    await setPolicies(trx, b.orgId, null, { controls: { changeReasons: false } } as never);

    // Sales Order Preferences that keep confirmed orders as they are: said when it is opened, and nothing moves.
    await saveDocPreferences(trx, b.orgId, null, 'sales_order', { settings: { allowEditAfterSending: false } });
    const locked = await proformaTurn(port, again(t.state), { choice: 'edit:this' });
    assert.equal(locked.state.step, 'done');
    assert.ok(locked.messages.some((m) => m.tone === 'warn' && /Sales Order Preferences do not allow editing confirmed orders/.test(m.text)), texts(locked));
    await saveDocPreferences(trx, b.orgId, null, 'sales_order', { settings: { allowEditAfterSending: true } });

    // A quantity cancelled on the order (Cancel Items): not listed, and said when opened, since the change would bring it back.
    await trx.updateTable('sales_order_lines').set({ qty_cancelled: '1' }).where('sales_order_id', '=', soId).where('line_no', '=', 2).execute();
    assert.deepEqual(await port.editableProformas(), []);
    await assert.rejects(port.proformaToEdit(String(soId)), /was cancelled on its sales order/);
    await assert.rejects(port.update({ ...byHand, key: `${byHand.key}-cancelled` }), /was cancelled on its sales order/);
    const cancelled = await proformaTurn(port, again(t.state), { choice: 'edit:this' });
    assert.ok(cancelled.state.step === 'done' && cancelled.messages.some((m) => m.tone === 'warn' && /was cancelled on its sales order/.test(m.text)), texts(cancelled));
    await trx.updateTable('sales_order_lines').set({ qty_cancelled: '0' }).where('sales_order_id', '=', soId).execute();
    assert.equal((await port.editableProformas()).length, 1);

    // Another branch's proforma, for someone who may act only in this one: not listed, opened, changed or invoiced.
    const otherBranch = Number((await trx.insertInto('branches').values({ org_id: b.orgId, name: 'Branch B', state_code: '33', is_primary: 0 } as never).executeTakeFirstOrThrow()).insertId);
    const inB = await talk(await testPort(trx, { ...b, branchId: otherBranch }, []), [
      ['company', { text: 'ravi motors' }],
      ['kind', { text: 'brake pad set 1 nos' }],
      ['discount', { choice: 'disc:none' }],
      ['more', { choice: 'more:no' }],
      ['review', { choice: 'review:ok' }],
      ['send', { choice: 'send:none' }],
    ], null, 'b2c');
    assert.equal(inB.state.step, 'done', texts(inB));
    const bId = inB.state.result!.salesOrderId;
    const here = Number((await trx.insertInto('users').values({ org_id: b.orgId, name: 'Here only', email: `pf-here-${b.orgId}@example.test`, role: 'sales', is_active: 1, home_branch_id: b.branchId } as never).executeTakeFirstOrThrow()).insertId);
    await trx.insertInto('user_branches').values({ user_id: here, branch_id: b.branchId }).execute();
    const hereOnly = await testPort(trx, { ...b, userId: here }, [], 'sales');
    assert.ok(!(await hereOnly.editableProformas()).some((x) => x.salesOrderId === bId), 'not listed to change');
    assert.ok(!(await hereOnly.openProformas()).some((x) => x.salesOrderId === bId), 'nor to invoice');
    assert.ok((await hereOnly.editableProformas()).some((x) => x.salesOrderId === String(soId)), 'this branch\'s still is');
    assert.equal(await hereOnly.proformaToEdit(bId), null);
    assert.equal(await hereOnly.proforma(bId), null);
    const bState: BotState = { ...byHand, key: `${byHand.key}-b`, editOf: { ...byHand.editOf!, salesOrderId: bId } };
    await assert.rejects(hereOnly.update(bState), /can't be changed any more/);
    await assert.rejects(hereOnly.makeInvoice({ ...bState, source: { salesOrderId: bId, salesOrderNumber: '', proformaNumber: '', customerName: '', totalPaise: 0 } }), /not open any more/);
    // The admin, who acts in every branch, sees both (a port is made for each request: this one knows the new branch).
    const adminNow = await testPort(trx, b, mails);
    assert.ok((await adminNow.editableProformas()).some((x) => x.salesOrderId === bId));

    // Invoiced: not listed, not opened, not saved over.
    let inv = await proformaTurn(port, again(t.state), { choice: 'inv:this' });
    inv = await proformaTurn(port, again(inv.state), { choice: 'inv:ok' });
    inv = await proformaTurn(port, again(inv.state), { choice: 'send:none' });
    assert.equal(inv.state.step, 'inv-done', texts(inv));
    assert.deepEqual((await adminNow.editableProformas()).map((x) => x.salesOrderId), [bId], 'only the other branch\'s is left');
    assert.equal(await port.proformaToEdit(String(soId)), null);
    await assert.rejects(port.update({ ...byHand, key: `${byHand.key}-late` }), /can't be changed any more/);
    const late = await proformaTurn(hereOnly, null, { text: `edit ${pi}` });
    assert.equal(late.state.step, 'edit-pick');
    assert.ok(late.messages.some((m) => /There is no proforma to change/.test(m.text)), texts(late));
    assert.equal((await edits()).length, 2);

    // Someone granted only Branch B, at work in this branch (their home branch, or the primary one):
    // the assistant makes their proforma here, and finds it again to change or invoice.
    const away = Number((await trx.insertInto('users').values({ org_id: b.orgId, name: 'Away', email: `pf-away-${b.orgId}@example.test`, role: 'sales', is_active: 1, home_branch_id: b.branchId } as never).executeTakeFirstOrThrow()).insertId);
    await trx.insertInto('user_branches').values({ user_id: away, branch_id: otherBranch }).execute();
    const awayMade = await talk(await testPort(trx, { ...b, userId: away }, [], 'sales'), [
      ['company', { text: 'ravi motors' }],
      ['kind', { text: 'brake pad set 1 nos' }],
      ['discount', { choice: 'disc:none' }],
      ['more', { choice: 'more:no' }],
      ['review', { choice: 'review:ok' }],
      ['send', { choice: 'send:none' }],
    ], null, 'b2c');
    assert.equal(awayMade.state.step, 'done', texts(awayMade));
    const awayId = awayMade.state.result!.salesOrderId;
    const awayNow = await testPort(trx, { ...b, userId: away }, [], 'sales');
    assert.ok((await awayNow.editableProformas()).some((x) => x.salesOrderId === awayId), 'listed to change');
    assert.ok((await awayNow.openProformas()).some((x) => x.salesOrderId === awayId), 'and to invoice');
    assert.ok(await awayNow.proformaToEdit(awayId));
    const awayEdit = await proformaTurn(awayNow, again(awayMade.state), { choice: 'edit:this' });
    assert.deepEqual([awayEdit.state.step, awayEdit.state.editOf?.salesOrderId], ['change', awayId], texts(awayEdit));
  });
});

// ── The AI agent (proforma-agent.ts): a scripted stand-in for the model ─────

type Scripted = (req: ChatRequest, n: number) => Partial<ChatResult> | Error;
let callNo = 0;
const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({ id: `c${++callNo}`, name, arguments: JSON.stringify(args) });
const ans = (forStep: string, a: BotAnswer) => call('answer_question', { for_step: forStep, ...a });

/** A model that answers as scripted, one reply per call, and keeps what it was sent. */
function scriptedAi(script: Scripted[]) {
  const seen: { messages: ChatMessage[]; toolChoice: ChatRequest['toolChoice'] }[] = [];
  const provider: AiProvider = {
    name: 'standin', model: 'scripted',
    async chat(req) {
      seen.push({ messages: structuredClone(req.messages), toolChoice: req.toolChoice });
      const step = script[seen.length - 1] ?? script[script.length - 1];
      const r = step(req, seen.length - 1);
      if (r instanceof Error) throw r;
      return { text: '', toolCalls: [], usage: NO_USAGE, finishReason: 'stop', ...r };
    },
  };
  /** What the tools said back, in order. */
  const toolSaid = () => (seen.at(-1)?.messages ?? []).filter((m) => m.role === 'tool').map((m) => m.content as string);
  return { provider, seen, toolSaid };
}

/** The stand-in book at the review: Ravi Motors, 4 brake pad sets, no discount, net 30. */
async function atReview(port: ProformaPort) {
  const t = await talk(port, [
    ['company', { choice: 'cust:11' }],
    ['kind', { choice: 'kind:goods' }],
    ['product', { choice: 'item:1' }],
    ['qty', { text: '4' }],
    ['discount', { choice: 'disc:none' }],
    ['more', { choice: 'more:no' }],
    ['terms', { text: 'Net 30' }],
  ]);
  assert.equal(t.state.step, 'review', texts(t));
  return BotStateSchema.parse(JSON.parse(JSON.stringify(t.state)));
}

test('the AI agent: one message answers many questions, looked up in the books, and stops at the review for a yes', async () => {
  const { port, created, sent } = fakePort();
  const ai = scriptedAi([
    () => ({ toolCalls: [call('find_customers', { query: 'ravi' }), call('find_items', { query: 'brake pad', kind: 'goods' })] }),
    () => ({
      toolCalls: [
        ans('type', { choice: 'type:b2b' }), ans('company', { choice: 'cust:11' }), ans('kind', { choice: 'kind:goods' }),
        ans('product', { choice: 'item:1' }), ans('desc', { choice: 'desc:none' }), ans('qty', { text: '4' }),
        ans('discount', { choice: 'disc:none' }), ans('more', { choice: 'more:no' }), ans('terms', { text: 'Net 30' }),
        // Not said yes to: refused.
        ans('review', { choice: 'review:ok' }),
      ],
    }),
    () => ({ text: 'Here is the proforma for **Ravi Motors**: 4 brake pad sets. Check it and say yes, or tell me what to change.' }),
  ]);
  const turn = await proformaAgentTurn(port, ai.provider, null, 'Proforma for Ravi Motors, 4 brake pad sets, no description, no discount, net 30');
  const said = ai.toolSaid();
  assert.match(said[0], /id 11: Ravi Motors; GST number 33AAACC1206D1ZN; Chennai, Tamil Nadu; a registered business/);
  assert.match(said[1], /id 1: Brake pad set; goods; .*HSN 8708; GST 18%; 6 Sets in stock, 2 Sets on orders/);
  assert.match(said.at(-1)!, /^Refused: nothing is saved or sent until the person says yes/);
  assert.equal(turn.state.step, 'review', texts(turn));
  assert.deepEqual([created.length, sent.length], [0, 0], 'nothing saved');
  assert.equal(turn.state.lines.length, 1);
  assert.equal(turn.state.lines[0].qty, 4);
  assert.match(turn.state.paymentTerms ?? '', /30/);
  assert.equal(turn.ai, true);
  assert.match(turn.messages[0].text, /Ravi Motors/);
  // The cards come from the books: the customer and the preview to check, under the AI's words (the stock
  // was for the quantity, asked and answered).
  assert.deepEqual(turn.messages.map((m) => m.card?.type), ['customer', 'preview']);
  assert.ok(turn.messages.at(-1)!.options!.some((o) => o.id === 'review:ok'), "the review's buttons under it");
  assert.deepEqual(turn.state.chat.map((m) => m.who), ['me', 'ai'], 'the AI remembers the message and its reply');
  // The model was told where the tool is, what it asks and what it offers.
  const first = ai.seen[0].messages;
  assert.equal(first[0].role, 'system');
  assert.match(first[1].content as string, /now at step: type \(question 1 of 12\)[\s\S]*type:b2b = "B2B \(Business to business\)"/);
  assert.equal(BotStateSchema.safeParse(JSON.parse(JSON.stringify(turn.state))).success, true);
});

test('the AI agent: a yes to the proforma shown saves it, sent the way the person named, to the number they gave', async () => {
  const { port, created, sent } = fakePort();
  const prior = await atReview(port);
  const ai = scriptedAi([
    () => ({ toolCalls: [ans('review', { choice: 'review:ok' }), ans('send', { choice: 'send:whatsapp' }), ans('phone', { text: '98400 12345' })] }),
    () => ({ text: 'Made **PI/26-27/0003** for Ravi Motors. Tap Send on WhatsApp to send it.' }),
  ]);
  const turn = await proformaAgentTurn(port, ai.provider, prior, 'yes, send it on WhatsApp to 98400 12345');
  assert.equal(turn.state.step, 'done', ai.toolSaid().join('\n---\n'));
  assert.deepEqual([created.length, sent.length], [1, 1]);
  assert.equal(sent[0].phone?.replace(/\D/g, '').slice(-10), '9840012345');
  // Made: the done card, not the preview, and the link to send it.
  assert.ok(turn.messages.some((m) => m.card?.type === 'done'));
  assert.ok(!turn.messages.some((m) => m.card?.type === 'preview'), 'the preview is not shown once it is made');
  assert.ok(turn.messages.at(-1)!.links!.some((l) => l.href.startsWith('https://wa.me/')));
});

test('the AI agent: no save without a yes; a change made in the same message takes the yes back', async () => {
  // A question at the review is no yes.
  {
    const { port, created } = fakePort();
    const prior = await atReview(port);
    const ai = scriptedAi([() => ({ toolCalls: [ans('review', { choice: 'review:ok' })] }), () => ({ text: 'The total is ₹4,720.' })]);
    const turn = await proformaAgentTurn(port, ai.provider, prior, 'what is the total?');
    assert.match(ai.toolSaid()[0], /^Refused/);
    assert.deepEqual([turn.state.step, created.length], ['review', 0]);
    // Typed "Looks right" by the AI is refused the same way.
    const ai2 = scriptedAi([() => ({ toolCalls: [ans('review', { text: 'yes looks right' })] }), () => ({ text: 'Say yes when it is right.' })]);
    const turn2 = await proformaAgentTurn(port, ai2.provider, prior, 'hmm');
    assert.match(ai2.toolSaid()[0], /^Refused/);
    assert.deepEqual([turn2.state.step, created.length], ['review', 0]);
  }
  // "ok" and then a change: the changed proforma is seen again before it is saved.
  {
    const { port, created } = fakePort();
    const prior = await atReview(port);
    const ai = scriptedAi([
      () => ({ toolCalls: [ans('review', { choice: 'review:change' }), ans('change', { choice: 'chg:terms' }), ans('terms', { choice: 'terms:advance' })] }),
      (_req, n) => ({ toolCalls: [ans('review', { choice: 'review:ok' })], text: String(n) }),
      () => ({ text: 'Changed to 100% advance. Check it and say yes.' }),
    ]);
    const turn = await proformaAgentTurn(port, ai.provider, prior, 'ok, but 100% advance');
    assert.equal(turn.state.paymentTerms, '100% advance', ai.toolSaid().join('\n---\n'));
    assert.match(ai.toolSaid().at(-1)!, /^Refused/);
    assert.deepEqual([turn.state.step, created.length], ['review', 0]);
    const ai2 = scriptedAi([
      () => ({ toolCalls: [ans('review', { choice: 'review:change' }), ans('change', { choice: 'chg:back' })] }),
      () => ({ toolCalls: [ans('review', { choice: 'review:ok' })] }),
      () => ({ text: 'Check it again and say yes.' }),
    ]);
    const turn2 = await proformaAgentTurn(port, ai2.provider, prior, 'ok');
    assert.doesNotMatch(ai2.toolSaid().at(-1)!, /^Refused/, 'back unchanged: the same proforma, the yes stands');
    assert.deepEqual([turn2.state.step, created.length], ['send', 0], 'and how to send it is still asked');
  }
  // An option and text together: the option is the answer, and only an option the tool offers.
  {
    const { port, created, sent } = fakePort();
    const prior = await atReview(port);
    const ai = scriptedAi([
      () => ({ toolCalls: [ans('review', { choice: 'x', text: 'yes' }), ans('review', { choice: 'review:ok', text: 'yes' }), ans('review', { choice: 'newco' })] }),
      () => ({ text: 'Say yes when it is right.' }),
    ]);
    const turn = await proformaAgentTurn(port, ai.provider, prior, "what's the total?");
    const said = ai.toolSaid();
    assert.match(said[0], /^Not given: "x" is not one of the tool's options now/);
    assert.match(said[1], /^Refused: nothing is saved/);
    assert.match(said[2], /^Not given: "newco"/);
    assert.deepEqual([turn.state.step, created.length, sent.length], ['review', 0, 0]);
    // At "how to send it": a way back with an address in its text is only the way back, and saves nothing.
    const atSend = BotStateSchema.parse(JSON.parse(JSON.stringify((await proformaTurn(port, prior, { choice: 'review:ok' })).state)));
    assert.equal(atSend.step, 'send');
    const ai2 = scriptedAi([() => ({ toolCalls: [ans('send', { choice: 'review:change', text: 'email accounts@made.up' })] }), () => ({ text: 'What would you like to change?' })]);
    const turn2 = await proformaAgentTurn(port, ai2.provider, atSend, 'hmm');
    assert.equal(created.length, 0, ai2.toolSaid().join('\n---\n'));
    assert.notEqual(turn2.state.email, 'accounts@made.up');
  }
  // A link the person taps is not the AI's to choose.
  {
    const { port } = fakePort({ newCustomerForm: true });
    const g = '29AAKCS4821M1Z';
    const t = await talk(port, [['company', { choice: 'cust:new' }], ['gstin', { text: g + gstinCheckChar(g) }]]);
    const form = t.messages.flatMap((m) => m.options ?? []).find((o) => o.href);
    assert.ok(form, `the form's link is offered at ${t.state.step}`);
    const ai = scriptedAi([() => ({ toolCalls: [ans(t.state.step, { choice: form!.id })] }), () => ({ text: 'Tap Open the New Customer form.' })]);
    await proformaAgentTurn(port, ai.provider, BotStateSchema.parse(JSON.parse(JSON.stringify(t.state))), 'a new customer');
    assert.match(ai.toolSaid()[0], /opens a page\. The person taps it themselves/);
  }
});

test('the AI agent: the books refuse a save the person did not agree to, whatever the answers', async () => {
  const { port, created } = fakePort();
  const prior = await atReview(port);
  const yes = consentOf(prior, 'yes, send it on WhatsApp to 98400 12345');
  const atSend = { ...structuredClone(prior), step: 'send' as const, sendBy: 'whatsapp' as const, phone: '+91 98400 12345' };
  assert.equal(saveRefusal(yes, atSend), null, 'agreed: exactly this, this way, to this number');
  assert.match(saveRefusal(consentOf(prior, 'what is the total?'), atSend)!, /not said yes/);
  assert.match(saveRefusal(consentOf({ ...prior, step: 'qty' }, 'yes'), atSend)!, /not said yes/, 'a yes to a question, not to the proforma');
  assert.match(saveRefusal(yes, { ...atSend, lines: [{ ...atSend.lines[0], qty: 5 }] })!, /changed since your yes/);
  assert.match(saveRefusal(yes, { ...atSend, paymentTerms: '100% advance' })!, /changed since your yes/);
  assert.match(saveRefusal(yes, { ...atSend, source: { salesOrderId: '9' } as BotState['source'] })!, /changed since your yes/, 'another document');
  assert.match(saveRefusal(yes, { ...atSend, customer: { ...RAVI, id: '12', name: 'Kumar Steels' } })!, /changed since your yes/, 'another customer');
  assert.match(saveRefusal(yes, { ...atSend, sendBy: 'email', email: RAVI.email })!, /not said how to send it/);
  assert.match(saveRefusal(yes, { ...atSend, phone: '+91 98400 99999' })!, /WhatsApp number is not one you gave/);
  assert.match(saveRefusal(consentOf(prior, 'yes, email it'), { ...atSend, sendBy: 'email', email: 'accounts@made.up' })!, /email address is not one you gave/);
  assert.equal(saveRefusal(consentOf(prior, 'yes, email it'), { ...atSend, sendBy: 'email', email: RAVI.email }), null, 'the address on file');
  assert.equal(saveRefusal(consentOf(prior, "yes, don't send it"), { ...atSend, sendBy: 'none', phone: null }), null);
  assert.match(saveRefusal(consentOf(prior, "yes, don't email it"), { ...atSend, sendBy: 'email', email: RAVI.email })!, /not said how to send it/, 'a way said not to use');
  // The way said in an earlier message about this proforma counts; one said about another does not.
  const before = { ...prior, chat: [{ who: 'me' as const, text: 'and whatsapp it to 98400 12345', doc: docOf(prior) }] };
  assert.equal(saveRefusal(consentOf(before, 'yes'), atSend), null);
  const other = { ...prior, chat: [{ who: 'me' as const, text: 'and whatsapp it to 98400 12345', doc: 'another|' }] };
  assert.match(saveRefusal(consentOf(other, 'yes'), atSend)!, /not said how to send it/);
  // At the number, the way was chosen already: the number typed is enough.
  const atPhone = { ...prior, step: 'phone' as const, sendBy: 'whatsapp' as const };
  assert.equal(saveRefusal(consentOf(atPhone, '98400 12345'), atSend), null);
  assert.match(saveRefusal(consentOf(atPhone, 'hold on, make it 10 units'), atSend)!, /not said yes/);
  // A change's reason is the person's.
  const editing = { ...atSend, editOf: { salesOrderId: '7', salesOrderNumber: 'SO/26-27/0007', proformaNumber: 'PI/26-27/0003' } as BotState['editOf'] };
  const editPrior = { ...prior, editOf: editing.editOf };
  assert.match(saveRefusal(consentOf(editPrior, 'yes, whatsapp 98400 12345'), { ...editing, reason: 'Customer asked' })!, /reason for the change is yours/);
  // At the reason, only the reason is given: how to send it must be in that message, not an earlier one.
  const atReason = { ...editPrior, step: 'edit-reason' as const, chat: [{ who: 'me' as const, text: 'whatsapp it to 98400 12345', doc: docOf(editPrior) }] };
  assert.equal(saveRefusal(consentOf(atReason, 'the customer asked for it'), { ...editing, reason: 'the customer asked for it' }), 'you have not said how to send it');
  assert.equal(saveRefusal(consentOf(atReason, 'the customer asked for it, whatsapp 98400 12345'), { ...editing, reason: 'the customer asked for it' }), null);
  assert.match(saveRefusal(consentOf(atReason, "hold on, don't save yet, I need to check the rate"), { ...editing, reason: 'x', sendBy: 'none', phone: null })!, /not said yes/);
  assert.equal(saveRefusal(consentOf(atReason, "customer asked for advance, don't send it"), { ...editing, reason: 'x', sendBy: 'none', phone: null }), null);
  // A number said for one customer is not said for another (the customer changed after it was said).
  const kumar = { ...structuredClone(prior), customer: { ...RAVI, id: '12', name: 'Kumar Steels', phone: '+919845022113' } };
  const saidForRavi = { ...kumar, chat: [{ who: 'me' as const, text: 'whatsapp it to 98400 12345', doc: docOf(prior) }] };
  assert.match(saveRefusal(consentOf(saidForRavi, 'yes'), { ...kumar, step: 'send', sendBy: 'whatsapp', phone: '+91 98400 12345' })!, /not said how to send it/);
  assert.equal(saveRefusal(consentOf(saidForRavi, 'yes, on whatsapp'), { ...kumar, step: 'send', sendBy: 'whatsapp', phone: '+919845022113' }), null, "Kumar's own number on file");
  assert.match(saveRefusal(consentOf(saidForRavi, 'yes, on whatsapp'), { ...kumar, step: 'send', sendBy: 'whatsapp', phone: '+91 98400 12345' })!, /WhatsApp number is not one you gave/);
  // Said before the customer was settled: it is about the one then chosen, unless another was chosen in between.
  const unsettled = { ...prior, chat: [{ who: 'me' as const, text: 'whatsapp it to 98400 12345', doc: docOf({ ...prior, customer: null }) }] };
  assert.equal(saveRefusal(consentOf(unsettled, 'yes'), atSend), null);
  const asNew = { ...prior, chat: [{ who: 'me' as const, text: 'whatsapp it to 98400 12345', doc: docOf({ ...prior, customer: { ...RAVI, id: null } }) }] };
  assert.equal(saveRefusal(consentOf(asNew, 'yes'), atSend), null, 'the new customer by name, then saved on the form');
  const between = { ...prior, chat: [...unsettled.chat, { who: 'me' as const, text: 'Kumar Steels', doc: docOf({ ...prior, customer: { ...RAVI, id: '12', name: 'Kumar Steels' } }) }] };
  assert.match(saveRefusal(consentOf(between, 'yes'), atSend)!, /not said how to send it/);
  // A number on file the tool cannot read as one is still the one on file.
  const landline = { ...structuredClone(prior), customer: { ...RAVI, phone: '044 2345 6789 / 2345 6790' } };
  assert.equal(saveRefusal(consentOf(landline, 'yes, whatsapp it'), { ...landline, step: 'send', sendBy: 'whatsapp', phone: '044 2345 6789 / 2345 6790' }), null);
  // The guarded books: create, change, invoice and send refuse, as a problem the tool says to the person.
  const books = guardedPort(port, consentOf(prior, 'what is the total?'));
  await assert.rejects(books.create(atSend), (e: Error & { status?: number }) => e.status === 409 && /^not saved yet: you have not said yes to it yet\.$/.test(e.message));
  await assert.rejects(books.update(atSend), (e: Error & { status?: number }) => e.status === 409);
  await assert.rejects(books.makeInvoice(atSend), (e: Error & { status?: number }) => e.status === 409);
  assert.equal(created.length, 0);
  assert.equal((await guardedPort(port, yes).create(atSend)).proformaNumber, 'PI/26-27/0003');
});

test('the AI agent: a change is saved with the person\'s own reason, shown beside the change menu, and a message is kept with its own document', async () => {
  const { port, updates, sent } = fakePort({ changeReasons: true });
  const made = await talk(port, [
    ['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }], ['qty', { text: '4' }],
    ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['review', { choice: 'review:ok' }], ['send', { choice: 'send:none' }],
  ]);
  const json = (s: BotState) => BotStateSchema.parse(JSON.parse(JSON.stringify(s)));
  // "Edit this proforma", typed: the change menu, with the proforma as it stands.
  const open = scriptedAi([() => ({ toolCalls: [ans('done', { choice: 'edit:this' })] }), () => ({ text: 'What would you like to change?' })]);
  const opened = await proformaAgentTurn(port, open.provider, json(made.state), 'edit this proforma');
  assert.equal(opened.state.step, 'change', open.toolSaid().join('\n---\n'));
  assert.ok(opened.messages.some((m) => m.card?.type === 'preview'), 'the proforma as it stands');
  // The terms changed, then a yes: the reason is asked, not chosen by the AI.
  const change = scriptedAi([
    () => ({ toolCalls: [ans('change', { choice: 'chg:terms' }), ans('terms', { choice: 'terms:advance' })] }),
    () => ({ text: 'Changed to 100% advance. Check it and say yes.' }),
  ]);
  const changed = await proformaAgentTurn(port, change.provider, json(opened.state), 'make it 100% advance');
  assert.equal(changed.state.step, 'review', change.toolSaid().join('\n---\n'));
  const why = scriptedAi([
    () => ({ toolCalls: [ans('review', { choice: 'review:ok' }), ans('edit-reason', { text: 'Customer request' })] }),
    () => ({ text: 'Why are you changing it?' }),
  ]);
  const asked = await proformaAgentTurn(port, why.provider, json(changed.state), 'yes save it');
  assert.equal(asked.state.step, 'edit-reason', why.toolSaid().join('\n---\n'));
  assert.match(why.toolSaid().at(-1)!, /^Not given: the reason for the change is the person's/);
  // "Wait": nothing is saved.
  const wait = scriptedAi([() => ({ toolCalls: [ans('edit-reason', { text: 'Customer request' })] }), () => ({ text: 'Sure, take your time.' })]);
  await proformaAgentTurn(port, wait.provider, json(asked.state), "hold on, don't save yet, I need to check the rate");
  assert.match(wait.toolSaid()[0], /^Not given: they have not given the reason yet/);
  assert.equal(updates.length, 0);
  // "Cancel" typed at the reason: the AI may take it.
  const cancel = scriptedAi([() => ({ toolCalls: [ans('edit-reason', { choice: 'edit:cancel' })] }), () => ({ text: 'Kept as it was.' })]);
  const cancelled = await proformaAgentTurn(port, cancel.provider, json(asked.state), 'cancel, keep it as it was');
  assert.doesNotMatch(cancel.toolSaid()[0], /^(Not given|Refused)/, cancel.toolSaid()[0]);
  assert.notEqual(cancelled.state.step, 'edit-reason');
  assert.equal(updates.length, 0);
  // Their reason, in their words, and how to send it in the same message: saved under the same number, and sent.
  const save = scriptedAi([
    () => ({ toolCalls: [ans('edit-reason', { choice: 'why:price' }), ans('send', { choice: 'send:whatsapp' })] }),
    () => ({ text: 'Saved and sent.' }),
  ]);
  const reason = 'the customer will pay in advance; whatsapp it to 98400 12345';
  const saved = await proformaAgentTurn(port, save.provider, json(asked.state), reason);
  assert.equal(updates.length, 1, save.toolSaid().join('\n---\n'));
  assert.equal(updates[0].reason, reason, 'their own words');
  assert.equal(saved.state.result?.proformaNumber, 'PI/26-27/0003');
  assert.equal(sent.length, 1, `the change sent again: ${saved.messages.map((m) => m.text).join(' | ')}`);
  assert.equal(sent[0].phone, '+91 98400 12345');
  assert.ok(!saved.messages.some((m) => /sending it failed/.test(m.text)));
  // A message that goes on to a new proforma is kept with the one it was about.
  const on = scriptedAi([() => ({ toolCalls: [call('start_over')] }), () => ({ text: 'A new proforma: which type of invoice?' })]);
  const next = await proformaAgentTurn(port, on.provider, json(saved.state), 'now a proforma for Kumar Steels');
  assert.notEqual(next.state.key, saved.state.key);
  assert.equal(next.state.chat.at(-2)?.doc, docOf(saved.state), 'kept with the proforma it began on');
  assert.ok(next.state.chat.length >= 2, 'the memory carries on into the new proforma');
});

test('the rules read a way said not to use as no way: "don\'t send the proforma by email, just save it" is saved, not emailed', async () => {
  const { port, created, sent } = fakePort();
  const t = await talk(port, [
    ['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }], ['qty', { text: '4' }],
    ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['review', { choice: 'review:ok' }],
    ['send', { text: "don't send the proforma by email, just save it" }],
  ]);
  assert.deepEqual([t.state.step, t.state.sendBy, created.length, sent.length], ['done', 'none', 1, 0]);
  const t2 = await talk(fakePort().port, [
    ['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }], ['qty', { text: '4' }],
    ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['review', { choice: 'review:ok' }],
    ['send', { text: "their WhatsApp isn't working" }],
  ]);
  assert.equal(t2.state.step, 'send', 'asked again');
  for (const [said, way] of [['no', 'none'], ['no need', 'none'], ["don't send", 'none'], ['not now', 'none'], ['whatsapp', 'whatsapp'], ['both', 'both']] as const) {
    const t3 = await talk(fakePort().port, [
      ['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }], ['qty', { text: '4' }],
      ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['review', { choice: 'review:ok' }], ['send', { text: said }],
    ]);
    assert.equal(t3.state.sendBy, way, said);
  }
});

test('the AI agent: a switch to another proforma in the same message is not what was said yes to', async () => {
  const { port, invoices } = fakePort();
  const made = await talk(port, [
    ['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }], ['qty', { text: '4' }],
    ['discount', { choice: 'disc:none' }], ['more', { choice: 'more:no' }], ['review', { choice: 'review:ok' }], ['send', { choice: 'send:none' }],
  ]);
  let t = await proformaTurn(port, BotStateSchema.parse(JSON.parse(JSON.stringify(made.state))), { choice: 'inv:this' });
  t = await proformaTurn(port, t.state, { choice: 'inv:ok' });
  assert.equal(t.state.step, 'inv-send');
  const ai = scriptedAi([
    () => ({ toolCalls: [ans('inv-send', { text: 'convert PI/26-27/0005 to invoice' })] }),
    (req) => {
      const step = [...req.messages].reverse().map((m) => (typeof m.content === 'string' ? m.content.match(/now at step: ([a-z-]+)/)?.[1] : null)).find(Boolean);
      return step === 'inv-review' ? { toolCalls: [ans('inv-review', { choice: 'inv:ok' })] } : { text: `at ${step}` };
    },
    () => ({ toolCalls: [ans('inv-send', { choice: 'send:none' })] }),
    () => ({ text: 'Done.' }),
  ]);
  await proformaAgentTurn(port, ai.provider, BotStateSchema.parse(JSON.parse(JSON.stringify(t.state))), "don't send it, and invoice PI/26-27/0005");
  const said = ai.seen.flatMap((s) => s.messages).filter((m) => m.role === 'tool').map((m) => m.content as string);
  assert.ok(said.some((c) => /now at step: inv-review/.test(c)), `the tool switched to the other proforma: ${said.join('\n---\n').slice(0, 600)}`);
  assert.ok(said.some((c) => /^Refused: nothing is saved/.test(c)), 'and its invoice was refused');
  assert.equal(invoices.length, 0, 'no invoice nobody saw');
});

test('the AI agent: how to send it, an email address and a number come only from the person', async () => {
  // A yes, but no way named: the AI cannot choose one.
  {
    const { port, created } = fakePort();
    const prior = await atReview(port);
    const ai = scriptedAi([() => ({ toolCalls: [ans('review', { choice: 'review:ok' }), ans('send', { choice: 'send:email' })] }), () => ({ text: 'How shall I send it?' })]);
    const turn = await proformaAgentTurn(port, ai.provider, prior, 'yes');
    assert.match(ai.toolSaid().at(-1)!, /^Refused: the person has not said how to send it/);
    assert.deepEqual([turn.state.step, created.length], ['send', 0]);
    // Said in an earlier message of the conversation: that counts.
    const said = { ...prior, chat: [{ who: 'me' as const, text: 'make a proforma for ravi and email it', doc: docOf(prior) }, { who: 'ai' as const, text: 'Sure.' }] };
    const ai2 = scriptedAi([() => ({ toolCalls: [ans('review', { choice: 'review:ok' }), ans('send', { choice: 'send:email' })] }), () => ({ text: 'Made and emailed.' })]);
    const turn2 = await proformaAgentTurn(port, ai2.provider, said, 'yes');
    assert.deepEqual([turn2.state.step, created.length], ['done', 1], ai2.toolSaid().join('\n---\n'));
    assert.equal(turn2.state.chat.length, 4);
  }
  // A number the person did not give.
  {
    const { port, created, sent } = fakePort();
    const prior = await atReview(port);
    const ai = scriptedAi([
      () => ({ toolCalls: [ans('review', { choice: 'review:ok' }), ans('send', { choice: 'send:whatsapp' }), ans('phone', { text: '98400 99999' })] }),
      () => ({ text: "What is Ravi Motors's WhatsApp number?" }),
    ]);
    const turn = await proformaAgentTurn(port, ai.provider, prior, 'yes, on WhatsApp');
    assert.match(ai.toolSaid().at(-1)!, /^Refused: an email address or WhatsApp number is only one the person gave or one on file/);
    assert.equal(turn.state.step, 'phone');
    assert.equal(sent.length, 0);
    assert.ok(created.length <= 1);
  }
  // A number on file, and another one said: it goes to the one said.
  {
    const { port, sent } = fakePort({ async customer(id) { return id === '11' ? { ...structuredClone(RAVI), phone: '+919845022113' } : null; } });
    const prior = await atReview(port);
    const ai = scriptedAi([() => ({ toolCalls: [ans('review', { choice: 'review:ok' }), ans('send', { choice: 'send:both' })] }), () => ({ text: 'Made and sent.' })]);
    const turn = await proformaAgentTurn(port, ai.provider, prior, 'yes, send both ways: whatsapp 98400 12345 and mail to buyer@ravi.example');
    assert.equal(turn.state.step, 'done', ai.toolSaid().join('\n---\n'));
    assert.equal(sent[0].phone?.replace(/\D/g, '').slice(-10), '9840012345', 'the number said, not the one on file');
    assert.equal(sent[0].email, 'buyer@ravi.example', 'the address said, not the one on file');
  }
  assert.equal(wayOf({ choice: 'send:both' }), 'both');
  assert.equal(wayOf({ text: 'accounts@ravi.example' }), 'email');
  assert.equal(wayOf({ text: '98400 12345' }), 'whatsapp');
  assert.equal(wayOf({ text: "don't send it yet" }), 'none');
  assert.equal(personWay('whatsapp and mail it'), 'both');
  assert.equal(personWay('yes'), null);
  assert.equal(personWay("don't email it, just save"), 'none');
  assert.equal(personWay("don't send the proforma by email, just save it"), 'none');
  assert.equal(personWay("please don't email or WhatsApp it"), null, 'neither: asked again');
  assert.equal(personWay("their WhatsApp isn't working, email it"), null, 'a "not" in it: asked again');
  assert.equal(personWay('not by email, WhatsApp only'), null);
  assert.equal(personWay('save it', true), 'none', 'the answer to how to send it');
  assert.equal(personWay('save it'), null, 'said at the review, it is a yes, not how to send it');
  assert.equal(personWay('Make a proforma for Ravi Motors, 4 brake pads'), null);
  assert.equal(personWay('no, 6 units'), null);
  assert.equal(personWay('no', true), 'none');
  assert.deepEqual(emailsIn('send it to A@B.in and c@d.co.in'), ['a@b.in', 'c@d.co.in']);
  assert.deepEqual(phonesIn('number is 98400-12345, or (98400) 12346, or 98400.12347'), ['+91 98400 12345', '+91 98400 12346', '+91 98400 12347']);
  assert.deepEqual(phonesIn('+1 98400 12345'), ['+19840012345'], 'another country is another number');
  assert.deepEqual(phonesIn('2 brake pads, net 30, 18%'), []);
});

test('the AI agent: answers only the question the tool is at, and owns up to what it cannot do', async () => {
  const { port } = fakePort();
  const ai = scriptedAi([() => ({ toolCalls: [ans('company', { choice: 'cust:11' }), call('nope'), { id: 'x', name: 'find_items', arguments: '{bad' }] }), () => ({ text: 'Which type of invoice is it?' })]);
  const turn = await proformaAgentTurn(port, ai.provider, null, 'proforma for Ravi Motors');
  const said = ai.toolSaid();
  assert.match(said[0], /^Not given: the tool is at step "type", not "company"/);
  assert.match(said[1], /There is no tool called nope/);
  assert.match(said[2], /not valid JSON/);
  assert.equal(turn.state.step, 'type');
  assert.equal(turn.messages[0].text, 'Which type of invoice is it?');
  assert.ok(turn.messages[0].options!.some((o) => o.id === 'type:b2b'), "question 1's buttons under it");
  // Names not in the books are said so.
  const ai2 = scriptedAi([() => ({ toolCalls: [call('find_customers', { query: 'Zebra Logistics' }), call('find_items', { query: 'tyre' })] }), () => ({ text: 'Not on file.' })]);
  await proformaAgentTurn(port, ai2.provider, null, 'is zebra logistics a customer? any tyres?');
  assert.deepEqual(ai2.toolSaid(), [`No customer's name fits "Zebra Logistics".`, 'Nothing in Items fits "tyre".']);
});

test('the AI agent: when the AI fails, what was typed is read the usual way; part way, it says where it stands', async () => {
  const { port } = fakePort();
  const down = scriptedAi([() => new Error('the model is down')]);
  const turn = await proformaAgentTurn(port, down.provider, null, 'B2B');
  assert.equal(turn.messages[0].tone, 'warn');
  assert.match(turn.messages[0].text, /The AI is not answering just now/);
  assert.equal(turn.state.step, 'company', 'the rules read "B2B" as question 1');
  assert.equal(turn.ai, true);
  const part = scriptedAi([() => ({ toolCalls: [ans('type', { choice: 'type:b2b' })] }), () => new Error('cut off')]);
  const t2 = await proformaAgentTurn(port, part.provider, null, 'b2b for ravi');
  assert.equal(t2.state.step, 'company');
  assert.match(t2.messages[0].text, /stopped part way/);
  // Stopped by the person: no answer at all.
  const ctl = new AbortController();
  ctl.abort();
  const stopped = scriptedAi([() => new Error('aborted')]);
  await assert.rejects(proformaAgentTurn(port, stopped.provider, null, 'b2b', ctl.signal));
});

test('the AI agent: a few model calls a message, the last in words; the memory kept short; the box always open', async () => {
  const { port } = fakePort();
  const busy = scriptedAi([(req) => (req.toolChoice === 'none' ? { text: 'Which customer?' } : { toolCalls: [call('find_customers', { query: 'ravi' })] })]);
  const turn = await proformaAgentTurn(port, busy.provider, null, 'ravi');
  assert.equal(busy.seen.length, AGENT_MAX_MODEL_CALLS);
  assert.equal(busy.seen.at(-1)!.toolChoice, 'none');
  assert.equal(turn.messages[0].text, 'Which customer?');
  // The memory: the latest turns, the oldest dropped.
  const long = { ...turn.state, chat: Array.from({ length: CHAT_TURNS }, (_, i) => ({ who: (i % 2 ? 'ai' : 'me') as 'me' | 'ai', text: `m${i}` })) };
  const quiet = scriptedAi([() => ({ text: 'Sure.' })]);
  const t2 = await proformaAgentTurn(port, quiet.provider, long, 'x'.repeat(5000));
  assert.equal(t2.state.chat.length, CHAT_TURNS);
  assert.equal(t2.state.chat[0].text, 'm2');
  assert.equal(t2.state.chat.at(-2)!.text.length, CHAT_TEXT_CHARS);
  assert.deepEqual(quiet.seen[0].messages.slice(1, 3).map((m) => [m.role, m.content]), [['user', 'm0'], ['assistant', 'm1']]);
  // A reply in no words: the tool's own question.
  const mute = scriptedAi([() => ({ text: '' })]);
  const t3 = await proformaAgentTurn(port, mute.provider, null, 'hi');
  assert.match(t3.messages[0].text, /type of invoice/i);
  // The box.
  assert.deepEqual(aiInput({ kind: 'none', placeholder: '' }), { kind: 'text', placeholder: 'Type here, or tap a button' });
  assert.deepEqual(aiInput({ kind: 'longtext', placeholder: 'The description' }), { kind: 'longtext', placeholder: 'The description' });
  assert.deepEqual(aiInput({ kind: 'number', placeholder: '10' }), { kind: 'text', placeholder: '10 — or say it in your own words' });
  // The opening, with a customer and a product of this book.
  assert.match((await aiOpening(port)).text, /Proforma for Ravi Motors, 10 Brake pad set at 5% off/);
  // Only where there is a key, and never on the online demo.
  assert.equal(proformaAgentProvider(fakePort({ demo: true }).port), null);
  if (!process.env.OPENAI_API_KEY) assert.equal(proformaAgentProvider(port), null);
});

test('the AI agent: what counts as a yes', () => {
  for (const y of ['yes', 'Yes please', 'ok', 'okay make it', 'looks good', 'confirm', 'go ahead', 'haan', 'perfect, send it']) assert.equal(saysGo(y), true, y);
  for (const y of ['save', 'save changes', 'ok save the changes', 'send it on WhatsApp', 'yes, send it on WhatsApp to 98400 12345', "it's fine, send it",
    "yes, don't send it yet", 'ok, not by email, whatsapp it', 'looks right, no more changes', 'make the tax invoice', 'yes, orders@add-on.in']) assert.equal(saysGo(y), true, y);
  for (const n of ['no', 'wait', 'yes but change the qty', 'not yet', 'what is the total?', 'change it to 5', 'hmm', 'make it 5 sets', 'yes, make it 5 sets',
    'ok 10 units', 'sure, 18%', 'correct the rate to 500', 'is it right', 'yes for Kumar Steels']) assert.equal(saysGo(n), false, n);
  assert.equal(goAhead('review', 'yes'), true);
  assert.equal(goAhead('review', 'make it 5 sets'), false);
  assert.equal(goAhead('send', 'on whatsapp'), true);
  assert.equal(goAhead('phone', '98400 12345'), true);
  assert.equal(goAhead('qty', 'yes'), false);
  assert.equal(goAhead('send', "don't send yet, I want to change the quantity"), false);
  assert.equal(goAhead('send', 'accounts@ravi.in'), true, 'the address alone, as the box asks');
  assert.equal(goAhead('send', "what's their mail id?"), false);
  assert.equal(goAhead('email', 'hold on, make it 10 units'), false);
  assert.equal(goAhead('email', 'accounts@ravi.in'), true);
  assert.equal(goAhead('edit-reason', 'the customer asked for 10 instead'), true, 'the reason is their answer');
  assert.equal(goAhead('edit-reason', "wait, don't save yet"), false);
  assert.equal(goAhead('edit-reason', 'not yet'), false);
  assert.equal(goAhead('edit-reason', 'the rate was not what we agreed'), true);
  assert.equal(goAhead('edit-reason', 'customer will pay later'), true);
  for (const later of ['ok, later', 'ok, not now', 'fine, later', 'do it later']) {
    assert.equal(goAhead('review', later), false, later);
    assert.equal(goAhead('inv-review', later), false, later);
  }
  assert.equal(goAhead('send', 'later'), true, 'at how to send it, "later" is: not sent yet');
  assert.equal(goAhead('send', 'orders@add-on.in'), true, 'an address is not a change');
  assert.equal(movesToSave('review', { choice: 'review:ok' }), true);
  assert.equal(movesToSave('review', { choice: 'review:change' }), false);
  assert.equal(movesToSave('send', { choice: 'send:none' }), true);
  assert.equal(movesToSave('send', { choice: 'chg:terms' }), false);
  assert.equal(movesToSave('inv-review', { choice: 'inv:ok' }), true);
  assert.equal(movesToSave('inv-review', { choice: 'inv:other' }), false);
  assert.equal(movesToSave('qty', { text: '10' }), false);
});

test.after(async () => {
  await db.destroy();
});
