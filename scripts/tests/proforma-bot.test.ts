// The proforma assistant (lib/server/ai/proforma-turn.ts): the client's nine
// questions — company, GSTIN, address from the GSTIN, goods or service,
// product from the list or new, stock, quantity, discount, email or WhatsApp —
// answered by tapping and by typing, on a stand-in book and on the real one,
// where the preview must equal the saved proforma and save nothing itself.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/proforma-bot.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { db, type Trx } from '../../lib/server/db';
import { installChartOfAccounts, accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import {
  ambiguousDiscount, asksForProforma, clearWinner, companyFromRequest, discountPct, findGstin, findPhone, findStateCode,
  looksLikeAddress, rankByName, readDiscount, readQuantity, readYesNo, scoreName, splitProductLine,
} from '../../lib/ai/proforma-parse';
import { BotStateSchema, type BotAnswer, type BotCustomer, type BotState, type BotTurn } from '../../lib/ai/proforma-bot';
import { proformaTurn, type PortCreated, type PortItem, type ProformaPort } from '../../lib/server/ai/proforma-turn';
import { livePort } from '../../lib/server/ai/proforma-live';
import { demoPort, type ProformaDemoRecording } from '../../lib/server/ai/proforma-demo';
import { documentLinkTarget } from '../../lib/server/services/sharing';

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

function fakePort(over: Partial<ProformaPort> = {}) {
  const created: BotState[] = [];
  const sent: BotState[] = [];
  const port: ProformaPort = {
    demo: false, today: '2026-12-22', orgName: 'Test Co', branchStateCode: '33', hsnDigits: 4, mailReady: true,
    async customers() { return [{ id: '11', name: 'Ravi Motors', legalName: RAVI.legalName, tradeName: null, gstin: RAVI.gstin, city: 'Chennai', stateCode: '33' }]; },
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
    ...over,
  };
  return { port, created, sent };
}

/** Answers in turn, each checked against the step it was given at; the last turn. */
async function talk(port: ProformaPort, answers: [step: string, answer: BotAnswer][], start: BotAnswer | null = null) {
  let turn: BotTurn = await proformaTurn(port, null, start);
  for (const [step, a] of answers) {
    assert.equal(turn.state.step, step, `expected to be asked ${step}, was asked ${turn.state.step}: ${turn.messages.map((m) => m.text).join(' | ')}`);
    // The state goes to the browser and back as JSON: it must survive that.
    const state = BotStateSchema.parse(JSON.parse(JSON.stringify(turn.state)));
    turn = await proformaTurn(port, state, a);
  }
  return turn;
}

test('tapping through: an existing customer, goods from the list with stock, discount, WhatsApp', async () => {
  const { port, created, sent } = fakePort();
  const first = await proformaTurn(port, null, null);
  assert.equal(first.state.step, 'company');
  assert.ok(first.messages.some((m) => m.options?.some((o) => o.id === 'cust:11')), 'recent customers are offered');

  const end = await talk(port, [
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
  t = await proformaTurn(port, t.state, { text: '10' });
  assert.ok(t.messages.some((m) => m.tone === 'warn' && /Only 6 SET in stock/.test(m.text)));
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
  let t = await talk(port, [
    ['company', { text: 'Walk-in Garage' }],
    ['gstin', { choice: 'gst:none' }],
    ['address-text', { text: 'Shop 3, Gandhi Road, Bengaluru 560001' }],
  ]);
  assert.equal(t.state.step, 'kind');
  assert.equal(t.state.customer?.stateCode, '29');
  assert.equal(t.state.customer?.pincode, '560001');
  assert.equal(t.state.customer?.treatment, 'unregistered');

  t = await talk(port, [
    ['company', { text: 'Corner Shop' }],
    ['gstin', { text: 'not registered' }],
    ['address-text', { text: '14 Main Street' }],
    ['state', { text: 'Kerala' }],
  ]);
  assert.equal(t.state.customer?.stateCode, '32');
});

test('a request that names the company answers question 1; changes and Start over work from the review', async () => {
  const { port, created } = fakePort();
  let t = await proformaTurn(port, null, { text: 'make a proforma for ravi motors' });
  assert.equal(t.state.customer?.id, '11', 'question 1 answered from the request');
  assert.equal(t.state.step, 'kind');
  t = await proformaTurn(port, t.state, { text: 'oil filter x 3 10%' });
  assert.equal(t.state.step, 'more', 'product, quantity and discount in one answer');
  assert.deepEqual(t.state.lines.map((l) => [l.name, l.qty, l.discountPct]), [['Oil filter', 3, 10]]);
  t = await proformaTurn(port, t.state, { text: 'fitting labour 2 hours' });
  assert.equal(t.state.step, 'discount', 'the next product named straight away, with its quantity');
  assert.deepEqual([t.state.draft?.name, t.state.draft?.qty], ['Fitting labour', 2]);
  t = await proformaTurn(port, t.state, { choice: 'disc:none' });
  t = await proformaTurn(port, t.state, { choice: 'more:no' });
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
  assert.equal(t.state.step, 'company');
  assert.equal(t.state.lines.length, 0);
  assert.equal(created.length, 0, 'nothing made along the way');
});

test('typed answers a question cannot use are asked again, not guessed', async () => {
  const { port } = fakePort();
  let t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:2' }]]);
  assert.equal(t.state.step, 'qty');
  t = await proformaTurn(port, t.state, { text: 'lots' });
  assert.equal(t.state.step, 'qty');
  assert.equal(t.messages[0].tone, 'warn');
  t = await proformaTurn(port, t.state, { text: '4' });
  t = await proformaTurn(port, t.state, { text: '₹5000' });
  assert.equal(t.state.step, 'discount', 'a discount above the line is refused');
  assert.match(t.messages[0].text, /more than the line/);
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
  t = await talk(p2, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { text: 'oil filter 4 nos @ ₹240' }]]);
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
});

test('a customer\'s price list prices the item and offers its discount for the quantity', async () => {
  const { port, created } = fakePort({
    async customerPrices(id) {
      return id === '11' ? { prices: { '1': 900_00 }, discounts: [{ itemId: '1', minQty: 10, discountPct: 7.5 }, { itemId: null, minQty: 100, discountPct: 12 }] } : null;
    },
  });
  let t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { choice: 'item:1' }]]);
  assert.ok(t.messages.some((m) => /₹900\.00 \/ SET from Ravi Motors's price list/.test(m.text)));
  assert.equal(t.state.draft?.ratePaise, 900_00);
  t = await proformaTurn(port, t.state, { text: '12' });
  const offer = t.messages.at(-1)!.options!;
  assert.deepEqual(offer[0], { id: 'disc:7.5', label: '7.5%', hint: "Ravi Motors's price list", primary: true });
  t = await proformaTurn(port, t.state, { choice: offer[0].id });
  t = await proformaTurn(port, t.state, { choice: 'more:no' });
  t = await proformaTurn(port, t.state, { choice: 'review:ok' });
  t = await proformaTurn(port, t.state, { choice: 'send:none' });
  assert.deepEqual(created[0].lines.map((l) => [l.ratePaise, l.qty, l.discountPct]), [[900_00, 12, 7.5]]);
});

test('an item whose whole name has numbers in it is that item, not a quantity of another', async () => {
  const bag: PortItem = { id: '20', kind: 'goods', name: 'Cement 50 kg bag', sku: null, hsnSac: '2523', uqc: 'BAG', ratePaise: 400_00, gstRatePct: 28 };
  const { port } = fakePort({ async items(kind) { return [...ITEMS, bag].filter((i) => i.kind === kind); } });
  let t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { text: 'cement 50 kg bag' }]]);
  assert.deepEqual([t.state.draft?.itemId, t.state.draft?.qty, t.state.step], ['20', undefined, 'qty'], 'question 7 still asked');
  t = await talk(port, [['company', { choice: 'cust:11' }], ['kind', { choice: 'kind:goods' }], ['product', { text: 'Cement 50 kg bag 10 nos' }]]);
  assert.deepEqual([t.state.draft?.itemId, t.state.draft?.qty, t.state.step], ['20', 10, 'discount']);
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
});

// ── On the real book ─────────────────────────────────────────────────────────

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

/** The live port on a test's own transaction: the preview made and undone inside it, GST records and mail stood in for. */
async function testPort(trx: Trx, b: Awaited<ReturnType<typeof book>>, mails: unknown[], role: 'admin' | 'sales' = 'admin') {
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
      mail: { ready: true, send: (async (...args: unknown[]) => { mails.push(args); return { to: ['buyer@kaveri.example'] }; }) as never },
    },
  );
}

/** The client's nine questions for a new company by GSTIN, a stocked part with ₹ off and a new service, up to the review. */
const TO_REVIEW: [string, BotAnswer][] = [
  ['company', { text: 'Kaveri Spares' }],
  ['gstin', { text: KAVERI_GSTIN }],
  ['address', { choice: 'addr:ok' }],
  ['kind', { choice: 'kind:goods' }],
  ['product', { text: 'brake pad' }],
  ['qty', { text: '10' }],
  ['discount', { text: '₹500' }],
  ['more', { choice: 'more:yes' }],
  ['kind', { choice: 'kind:service' }],
  ['product', { text: 'Wheel alignment' }],
  ['new-hsn', { text: '998714' }],
  ['new-rate', { text: '750' }],
  ['qty', { text: '2' }],
  ['discount', { choice: 'disc:none' }],
  ['more', { choice: 'more:no' }],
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

    // Question 6: the stock of the item on file.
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
    const lines = await trx.selectFrom('sales_order_lines').select(['item_id', 'qty', 'discount_pct']).where('sales_order_id', '=', so.id).orderBy('line_no').execute();
    assert.equal(lines[0].item_id, b.goods);
    assert.equal(Number(lines[0].discount_pct), 5, '₹500 off ₹10,000');
    const added = await trx.selectFrom('items').select(['kind', 'name', 'hsn_sac', 'uqc', 'sale_price']).where('id', '=', lines[1].item_id!).executeTakeFirstOrThrow();
    assert.deepEqual([added.kind, added.name, added.hsn_sac, added.uqc, Number(added.sale_price)], ['service', 'Wheel alignment', '998714', 'OTH', 750]);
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
    ]);
    assert.equal(end.state.step, 'done', end.messages.map((m) => m.text).join(' | '));
    const c = await trx.selectFrom('contacts').select(['email']).where('id', '=', ravi).executeTakeFirstOrThrow();
    assert.equal(c.email, 'accounts@ravi.example');
    const so = await trx.selectFrom('sales_orders').select(['customer_id', 'supply_type', 'total']).where('id', '=', Number(end.state.result!.salesOrderId)).executeTakeFirstOrThrow();
    // 2 × ₹900 less 5% = ₹1,710, + 18% = ₹2,017.80, rounded to ₹2,018.
    assert.deepEqual([so.customer_id, so.supply_type, Number(so.total)], [ravi, 'intra', 2018]);
  });
});

test.after(async () => {
  await db.destroy();
});
