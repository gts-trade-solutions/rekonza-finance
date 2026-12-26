// The client's own proforma invoice format (2026-12-23): one boxed A4 page as
// their sample has it (components/print/proforma-sheet.tsx), chosen in
// Settings → PDF Templates; a line's "Name\nDetail …" text split into the
// name and its description (lib/print-doc.ts splitLineText), on every print.
//
//   npx tsx --test scripts/tests/proforma-print.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { splitLineText, type PrintDoc, type PrintLine } from '../../lib/print-doc';
import { DEFAULT_TEMPLATE, readTemplate } from '../../lib/print-template';
import { ProformaSheet, proformaAmount, proformaDate, proformaTotals, proformaType, proformaWords } from '../../components/print/proforma-sheet';
import { DocumentSheet, documentModel } from '../../components/print/document-print';
import { invoiceModel } from '../../components/print/invoice-print';
import type { InvoiceDetail } from '../../lib/api/client';

// tsx compiles the components' JSX to React.createElement.
(globalThis as { React?: typeof React }).React = React;

const line = (over: Partial<PrintLine>): PrintLine => ({
  description: 'Item', partNo: null, itemName: null, hsnSac: '998371', qty: 1, uqc: 'NOS', ratePaise: 0, discountPct: 0,
  taxablePaise: 0, gstRatePct: 18, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0, totalPaise: 0, ...over,
});

/** The client's sample: two lines, IGST at 18%, 64,900 in all. */
function sample(over: Partial<PrintDoc> = {}): PrintDoc {
  return {
    kind: 'sales-order', id: '7', number: 'PI/26-27/0012', title: 'Proforma Invoice', endorsement: 'Not a tax invoice.',
    date: '2026-12-23', status: 'confirmed', tag: null, copies: ['Original'],
    seller: {
      label: 'From', name: 'RACE INNOVATIONS PVT LTD', tradeName: null, address: 'No. 5, Second Floor\nAnna Salai', city: 'Chennai', pincode: '600002',
      stateCode: '33', gstin: '33AAFCR6885E1Z6', pan: 'AAFCR6885E', email: 'info@raceinnovations.in, kh@raceinnovations.in', phone: null,
      logoUrl: '/api/files/1', signatureUrl: '/api/files/2', signatoryName: 'K Hariharan', printLanguage: null, template: DEFAULT_TEMPLATE,
    },
    party: { label: 'Bill to', name: 'Shah Industries', address: '301, Sai Samarth, Near Shah Industrial Estate,\nGovandi E, Mumbai 400 088. Maharashtra. India', city: null, pincode: null, stateCode: '27', gstin: '27AAACS1234A1Z5' },
    partyId: '3', shipTo: null, placeOfSupply: '27', taxColumns: 'integrated',
    facts: [], totals: [{ label: 'Taxable value', paise: 55_000_00 }, { label: 'IGST', paise: 9_900_00 }],
    lines: [
      line({ description: 'Market survey\nSite visits in 3 cities\nReport on the portal', itemName: 'Market survey', partNo: 'SRV-001', qty: 4, ratePaise: 12_500_00, discountPct: 10, taxablePaise: 45_000_00, igstPaise: 8_100_00, totalPaise: 53_100_00 }),
      line({ description: 'Data entry', qty: 1, uqc: 'SET', ratePaise: 10_000_00, taxablePaise: 10_000_00, igstPaise: 1_800_00, totalPaise: 11_800_00 }),
    ],
    totalLabel: 'Amount payable', totalPaise: 64_900_00, after: [], allocations: null, notes: null, terms: null,
    proforma: {
      paymentTerms: 'Payment terms :60% advance, 30% against survey completion, 10% report submitted on the portal',
      reference: 'As per mail communication', delivery: 'In PDF format with our logo', supply: null,
      bank: { bankName: 'HDFC Bank', accountHolder: 'RACE INNOVATIONS PVT LTD', accountNumber: '50200012345678', ifsc: 'HDFC0001234', branchName: 'Anna Nagar' },
    },
    ...over,
  };
}

/** The text of a data-slot's element, tags taken out. */
const slotText = (html: string, slot: string) => {
  const at = html.indexOf(`data-slot="${slot}"`);
  assert.ok(at >= 0, `${slot} is on the sheet`);
  return html.slice(at, at + 20000).replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
};

test('a line’s text: the first line is the name, the rest its description', () => {
  assert.deepEqual(splitLineText('Market survey\nSite visits\nReport in PDF'), { name: 'Market survey', details: 'Site visits\nReport in PDF' });
  assert.deepEqual(splitLineText('Just a name'), { name: 'Just a name', details: null });
  assert.deepEqual(splitLineText('  Name  \r\n\r\n  Detail  \n'), { name: 'Name', details: 'Detail' }, 'blank lines and Windows line ends');
  assert.deepEqual(splitLineText('\n\nName\nDetail'), { name: 'Name', details: 'Detail' }, 'leading blank lines');
  assert.deepEqual(splitLineText(null), { name: '', details: null });
  assert.deepEqual(splitLineText('', 'Brake pad'), { name: 'Brake pad', details: null }, 'no text: the item’s name');
  // With the catalogue item's name: "Name\n…" splits; an item's own description goes under its name, as it always printed.
  assert.deepEqual(splitLineText('Brake pad\nFront axle', 'Brake pad'), { name: 'Brake pad', details: 'Front axle' });
  assert.deepEqual(splitLineText('brake PAD\nFront axle', 'Brake pad'), { name: 'Brake pad', details: 'Front axle' }, 'case aside');
  assert.deepEqual(splitLineText('Front axle\nOEM grade', 'Brake pad'), { name: 'Brake pad', details: 'Front axle\nOEM grade' });
  assert.deepEqual(splitLineText('Brake pad', 'Brake pad'), { name: 'Brake pad', details: null });
});

test('the proforma format setting: boxed by default, the template when chosen, kept through a save', () => {
  assert.equal(DEFAULT_TEMPLATE.proformaFormat, 'boxed');
  assert.equal(readTemplate(null).proformaFormat, 'boxed');
  assert.equal(readTemplate('{"layout":"simple"}').proformaFormat, 'boxed', 'a template saved before the setting');
  assert.equal(readTemplate({ proformaFormat: 'nonsense' }).proformaFormat, 'boxed');
  assert.equal(readTemplate({ proformaFormat: 'template' }).proformaFormat, 'template');
  const saved = readTemplate({ ...DEFAULT_TEMPLATE, layout: 'spreadsheet', proformaFormat: 'template' });
  assert.equal(readTemplate(JSON.stringify(saved)).proformaFormat, 'template', 'round trip through the stored JSON');
  assert.equal(readTemplate(JSON.stringify(saved)).layout, 'spreadsheet');
});

test('amounts, dates, words and the invoice type as the sample writes them', () => {
  assert.equal(proformaAmount(55_000_00), '55,000');
  assert.equal(proformaAmount(1_23_45_678_50), '1,23,45,678.50');
  assert.equal(proformaAmount(-40), '-0.40');
  assert.equal(proformaDate('2026-12-23'), '23.12.2026');
  assert.equal(proformaWords(64_900_00), 'Sixty four thousand nine hundred rupees only');
  assert.equal(proformaWords(1_00_050_50), 'One lakh fifty rupees and fifty paise only');
  assert.equal(proformaType(null), 'Proforma Invoice');
  assert.equal(proformaType('b2b'), 'Proforma Invoice (B2B: Business to Business)');
  assert.equal(proformaType('b2c'), 'Proforma Invoice (B2C: Business to Consumer)');
  assert.equal(proformaType('bill_of_supply'), 'Proforma Invoice (Bill of Supply)');
  assert.equal(proformaType('export_lut'), 'Proforma Invoice (Export under LUT, without IGST)');
  assert.equal(proformaType('export_with_tax'), 'Proforma Invoice (Export, with IGST paid)');
  assert.equal(proformaType('sez'), 'Proforma Invoice (To an SEZ unit, without IGST)');
  assert.deepEqual(proformaTotals(sample()), [{ label: 'IGST 18%', paise: 9_900_00 }]);
  const intra = sample({
    placeOfSupply: '33', taxColumns: 'split',
    lines: [line({ taxablePaise: 1_000_00, cgstPaise: 90_00, sgstPaise: 90_00, totalPaise: 1_180_00 })],
    totals: [{ label: 'Taxable value', paise: 1_000_00 }, { label: 'CGST', paise: 90_00 }, { label: 'SGST', paise: 90_00 }, { label: 'Shipping charges', paise: 50_00 }, { label: 'Round off', paise: -30 }],
  });
  assert.deepEqual(proformaTotals(intra), [
    { label: 'CGST 9%', paise: 90_00 }, { label: 'SGST 9%', paise: 90_00 }, { label: 'Shipping charges', paise: 50_00 }, { label: 'Round Off', paise: -30 },
  ]);
  assert.deepEqual(proformaTotals({ ...intra, placeOfSupply: '04' }).map((r) => r.label).slice(0, 2), ['CGST 9%', 'UTGST 9%'], 'Chandigarh: UTGST');
  assert.deepEqual(proformaTotals(sample({ taxColumns: 'none', totals: [{ label: 'Taxable value', paise: 55_000_00 }] })), [], 'a bill of supply: no tax');
});

test('the boxed proforma sheet sets out every part of the sample', () => {
  const html = renderToStaticMarkup(createElement(ProformaSheet, { doc: sample() }));
  assert.match(html, /data-slot="proforma-sheet"/);
  assert.match(slotText(html, 'proforma-title'), /PROFORMA INVOICE/);
  const seller = slotText(html, 'proforma-seller');
  assert.match(seller, /Communication Address :/);
  assert.match(seller, /M\/s\. RACE INNOVATIONS PVT LTD/);
  assert.match(seller, /No\. 5, Second Floor Anna Salai Chennai 600002 GSTIN : 33AAFCR6885E1Z6 Email :info@raceinnovations\.in, kh@raceinnovations\.in/);
  assert.doesNotMatch(seller, /Tamil Nadu/, 'the address as the sample has it, without the state line');
  const facts = slotText(html, 'proforma-facts');
  assert.match(facts, /INVOICE TYPE Proforma Invoice INVOICE NO PI\/26-27\/0012 DATE 23\.12\.2026/);
  assert.match(facts, /Mode\/Terms of Payment Payment terms :60% advance, 30% against survey completion, 10% report submitted on the portal/);
  assert.match(facts, /PAN No: AAFCR6885E REF: As per mail communication Delivery : In PDF format with our logo/);
  const customer = slotText(html, 'proforma-customer');
  assert.match(customer, /Name & Address of the Customer M\/s\. Shah Industries 301, Sai Samarth, Near Shah Industrial Estate, Govandi E, Mumbai 400 088\. Maharashtra\. India GSTIN : 27AAACS1234A1Z5/);
  assert.match(slotText(html, 'proforma-bank'), /BANK DETAILS : Bank : HDFC Bank Bank Account No : 50200012345678 Branch : Anna Nagar IFSC Code HDFC0001234/);
  const lines = slotText(html, 'proforma-lines');
  assert.match(lines, /Sl\.No part no HSN Code Description QTY RATE INR AMOUNT INR/);
  assert.match(lines, /1 SRV-001 998371 Market survey Site visits in 3 cities Report on the portal Less discount 10% 4 Numbers 12,500 45,000/);
  assert.match(lines, /2 998371 Data entry 1 Set 10,000 10,000/, 'no item: no part number; SET in words');
  assert.match(lines, /IGST 18% 9,900/);
  assert.match(slotText(html, 'proforma-words'), /Amount Chargeable INR Sixty four thousand nine hundred rupees only INR 64,900/);
  assert.match(html, /E &amp; O\.E/);
  assert.match(slotText(html, 'proforma-declaration'), /Declaration: Certified that the particulars given above are true and the amount indicated represents the price actually charged and that there is no flow of additional consideration directly or indirectly from the buyer/);
  const sign = slotText(html, 'proforma-signature');
  assert.match(sign, /For RACE INNOVATIONS PVT LTD/);
  assert.match(sign, /Authorised Signatory/);
  assert.match(html, /data-slot="proforma-signature-image"[^>]*src="\/api\/files\/2"|src="\/api\/files\/2"[^>]*data-slot="proforma-signature-image"/);
  assert.match(slotText(html, 'proforma-computer-generated'), /This is a Computer Generated Proforma Invoice/);
  assert.doesNotMatch(html, /api\/files\/1/, 'no logo on this format');
  assert.doesNotMatch(html, /sheet-stamp/);
});

test('without a signature image the signatory signs by name; empty facts and bank stay as empty cells', () => {
  const doc = sample({ tag: 'Cancelled', proforma: { paymentTerms: null, reference: null, delivery: null, supply: 'bill_of_supply', bank: null }, taxColumns: 'none' });
  const html = renderToStaticMarkup(createElement(ProformaSheet, { doc: { ...doc, seller: { ...doc.seller, signatureUrl: null } } }));
  assert.match(slotText(html, 'proforma-signature'), /For RACE INNOVATIONS PVT LTD K Hariharan Authorised Signatory/);
  assert.doesNotMatch(html, /proforma-signature-image/);
  assert.match(slotText(html, 'proforma-facts'), /INVOICE TYPE Proforma Invoice \(Bill of Supply\)/);
  assert.match(slotText(html, 'proforma-facts'), /REF: Delivery : $|REF: Delivery :\s/);
  assert.match(slotText(html, 'proforma-bank'), /Bank : Bank Account No : Branch : IFSC Code/);
  assert.doesNotMatch(html, /IGST 18%/, 'a bill of supply has no tax rows');
  assert.match(slotText(html, 'sheet-stamp'), /Cancelled/);
});

test('a customer kept as "M/s. …" is not given a second M/s.', () => {
  const doc = sample();
  const html = renderToStaticMarkup(createElement(ProformaSheet, { doc: { ...doc, party: { ...doc.party, name: 'M/s. Nabros Transport Pvt Ltd' } } }));
  assert.match(html, /M\/s\. <span[^>]*>Nabros Transport Pvt Ltd<\/span>/);
  assert.doesNotMatch(html, /M\/s\. <span[^>]*>M\/s/);
});

test('the proforma prints boxed unless the Sales Order template is chosen; the plain order keeps its template', () => {
  const boxed = renderToStaticMarkup(createElement(DocumentSheet, { doc: sample(), copyLabel: null, last: true }));
  assert.match(boxed, /data-slot="proforma-sheet"/);
  const tpl = sample();
  tpl.seller = { ...tpl.seller, template: { ...DEFAULT_TEMPLATE, proformaFormat: 'template' } };
  const zoho = renderToStaticMarkup(createElement(DocumentSheet, { doc: tpl, copyLabel: null, last: true }));
  assert.doesNotMatch(zoho, /proforma-sheet/);
  assert.match(zoho, /data-slot="tax-invoice"/);
  const order = renderToStaticMarkup(createElement(DocumentSheet, { doc: { ...sample(), proforma: undefined, title: 'Sales Order' }, copyLabel: null, last: true }));
  assert.doesNotMatch(order, /proforma-sheet/);
});

test('the Zoho templates and the tax invoice print a line’s name and its description apart', () => {
  const m = documentModel(sample(), null);
  assert.deepEqual([m.lines[0].name, m.lines[0].description], ['Market survey', 'Site visits in 3 cities\nReport on the portal']);
  assert.deepEqual([m.lines[1].name, m.lines[1].description], ['Data entry', null]);
  assert.equal(m.signatureUrl, '/api/files/2');
  // An item picked from the catalogue with its own description: the item's name heads it.
  const picked = documentModel(sample({ lines: [line({ description: 'Front axle\nOEM grade', itemName: 'Brake pad' })] }), null);
  assert.deepEqual([picked.lines[0].name, picked.lines[0].description], ['Brake pad', 'Front axle\nOEM grade']);

  const inv = {
    number: 'INV-1', supplyType: 'intra', supplyKind: 'goods', placeOfSupply: '33', status: 'approved', date: '2026-12-23', dueDate: '2026-12-30',
    paymentTerms: null, orderNumber: null, reverseCharge: false, billOfSupply: false, debitNote: null, voucherType: null, exportInfo: null, foreign: null,
    ewayBill: null, printFields: [], printTemplate: null, shipTo: null, notes: null, terms: null,
    tax: { cgstPaise: 9_00, sgstPaise: 9_00, igstPaise: 0, cessPaise: 0 },
    einvoice: { status: 'not_applicable' }, totalPaise: 118_00, amountPaidPaise: 0, balancePaise: 118_00,
    shippingChargePaise: 0, tcsPaise: 0, adjustmentPaise: 0, adjustmentLabel: null, roundOffPaise: 0,
    seller: { name: 'Race', registration: 'regular', gstin: '33AAFCR6885E1Z6', address: null, city: null, pincode: null, stateCode: '33', logoUrl: null, signatureUrl: '/api/files/2', signatoryName: null, tradeName: null, pan: null, phone: null, email: null, bank: null, upi: null },
    buyer: { name: 'Shah', gstin: null, address: null, city: null, pincode: null, stateCode: '33' },
    lines: [
      { itemName: null, description: 'Survey\nThree cities', hsnSac: '998371', qty: 1, uqc: 'NOS', ratePaise: 100_00, discountPct: 0, taxablePaise: 100_00, gstRatePct: 18, cgstPaise: 9_00, sgstPaise: 9_00, igstPaise: 0, cessPaise: 0, totalPaise: 118_00 },
      { itemName: 'Brake pad', description: 'Front axle', hsnSac: '8708', qty: 1, uqc: 'NOS', ratePaise: 0, discountPct: 0, taxablePaise: 0, gstRatePct: 18, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0, totalPaise: 0 },
    ],
  } as unknown as InvoiceDetail;
  const im = invoiceModel(inv, null);
  assert.deepEqual([im.lines[0].name, im.lines[0].description], ['Survey', 'Three cities']);
  assert.deepEqual([im.lines[1].name, im.lines[1].description], ['Brake pad', 'Front axle'], 'as the invoice always printed an item with its description');
  assert.equal(im.signatureUrl, '/api/files/2');
});
