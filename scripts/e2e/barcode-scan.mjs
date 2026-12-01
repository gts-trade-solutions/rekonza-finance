// Barcode scanning, through the screens, on the demo book (whose goods carry
// EAN-13 codes, lib/mock/seed/items.ts):
//
//   - Settings → Items: the Barcode scanning card beside HSN, its "Try a scan";
//   - a new invoice: Scan Item with a counter scanner (keys and Enter), a scanner
//     that sends no Enter (a burst of keys), the same pack twice (quantity 2),
//     an unknown pack (New item with this code, saved with its EAN and HSN), the
//     item picker finding a pack by its barcode, and the camera: Chrome's fake
//     camera films a generated EAN-13 and the reader adds the item;
//   - a bill (the purchase price) and a new purchase order (scan twice, two);
//   - the item form's check-digit warning; a duplicate barcode refused;
//   - the item list's search; the setting narrowed to the SKU, and switched off.
//
//   BASE=http://localhost:5041 node scripts/e2e/barcode-scan.mjs

import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5041';
const SHOTS = process.env.SHOTS || path.join(process.cwd(), 'shots');
mkdirSync(SHOTS, { recursive: true });

// ── An EAN-13 drawn into a fake camera's video (YUV4MPEG2), for Chrome to film.
const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const R = L.map((p) => [...p].map((b) => (b === '0' ? '1' : '0')).join(''));
const G = R.map((p) => [...p].reverse().join(''));
const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
const check = (body) => { let s = 0; for (let i = 0; i < body.length; i++) s += Number(body[body.length - 1 - i]) * (i % 2 === 0 ? 3 : 1); return `${body}${(10 - (s % 10)) % 10}`; };
const ean = (n) => check(`8901234${String(n).padStart(5, '0')}`);
function eanModules(code) {
  const d = code.split('').map(Number);
  let m = '101';
  for (let i = 1; i <= 6; i++) m += (PARITY[d[0]][i - 1] === 'L' ? L : G)[d[i]];
  m += '01010';
  for (let i = 7; i <= 12; i++) m += R[d[i]];
  return `${m}101`;
}
function writeY4m(file, code, W = 640, H = 480) {
  const mods = eanModules(code);
  const px = 5;
  const left = Math.floor((W - mods.length * px) / 2);
  const y = Buffer.alloc(W * H, 235);
  for (let row = 140; row < 340; row++) {
    for (let i = 0; i < mods.length; i++) {
      if (mods[i] !== '1') continue;
      for (let k = 0; k < px; k++) y[row * W + left + i * px + k] = 16;
    }
  }
  const uv = Buffer.alloc((W / 2) * (H / 2), 128);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), y, uv, uv]);
  writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...Array(10).fill(frame)]));
}

const CAMERA_CODE = ean(104); // Oil Filter – Universal M20
const video = path.join(os.tmpdir(), `rekonza-scan-${process.pid}.y4m`);
writeY4m(video, CAMERA_CODE);

const browser = await chromium.launch({
  channel: 'chrome', headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${video}`],
});
const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, permissions: ['camera'] });
const page = await ctx.newPage();
page.setDefaultTimeout(60000);
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${String(e.message).slice(0, 200)}`));
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  const t = m.text();
  if (/favicon|DevTools/i.test(t)) return;
  // The duplicate-barcode refusal is asked for on purpose.
  if (/Failed to load resource.*400/.test(t)) return;
  errors.push(`console: ${t.slice(0, 200)}`);
});
page.on('response', (r) => { if (r.status() >= 500) errors.push(`HTTP ${r.status()} ${r.url().replace(BASE, '')}`); });

let pass = 0, fail = 0, n = 0;
const ok = (label, good, detail = '') => { console.log(`${good ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`); good ? pass++ : fail++; return good; };
const shot = async (what) => { n++; const f = path.join(SHOTS, `barcode-${String(n).padStart(2, '0')}-${what}.png`); await page.screenshot({ path: f, fullPage: true }); console.log(`      shot ${path.basename(f)}`); };
const idle = async (ms = 400) => { await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}); await page.waitForTimeout(ms); };
const go = async (p) => { await page.goto(`${BASE}${p}`, { waitUntil: 'domcontentloaded', timeout: 180000 }); await idle(900); };
const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
  // A book that keeps a reason with every change asks for one: given, as the screens' prompt would.
  const r = await fetch(u, { method: m, credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-Change-Reason': encodeURIComponent('Barcode test') }, body: b ? JSON.stringify(b) : undefined });
  let j = null; try { j = await r.json(); } catch { /* none */ }
  return { status: r.status, body: j };
}, [method, p, body]);
const tag = String(Date.now()).slice(-6);

// The line table of a document form, and one line's figures.
const lineRows = () => page.locator('table:has(th:has-text("Item Details")) tbody tr');
async function line(i) {
  const r = lineRows().nth(i);
  return {
    item: (await r.locator('td').nth(0).locator('[data-slot="combobox-trigger"]').first().innerText()).trim(),
    hsn: (await r.locator('td').nth(1).innerText()).trim(),
    qty: Number(await r.locator('td').nth(2).locator('input').inputValue()),
    rate: Number(await r.locator('td').nth(3).locator('input').inputValue()),
  };
}
/** A counter scanner: the code typed in a few milliseconds a key, then Enter (or not). */
async function scan(code, { enter = true } = {}) {
  await page.locator('[data-slot="scan-item-input"]').focus();
  await page.keyboard.type(code, { delay: 4 });
  if (enter) await page.keyboard.press('Enter');
  await page.waitForTimeout(enter ? 300 : 600);
}
const outcome = async () => (await page.locator('[data-slot="scan-item-bar"] [aria-live]').innerText()).trim();

try {
  // ── Sign in to the demo book.
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded', timeout: 180000 }); await idle();
  await page.locator('#email').fill('arun@raceautospares.in');
  await page.locator('#password').fill('Rekonza@2026');
  await page.getByRole('button', { name: /^Sign in$/ }).click();
  await page.waitForURL(/\/dashboard/, { timeout: 180000 });
  ok('signed in to the demo book', true);

  const masters = (await api('GET', '/api/masters')).body;
  const byName = (re) => masters.items.find((i) => re.test(i.name));
  const pads = byName(/^Brake Pad Set/), filter = byName(/^Air Filter/), oil = byName(/^Oil Filter/), clutch = byName(/^Clutch Plate/);
  ok('the masters carry each item\'s EAN and the scan setting', pads?.ean === ean(101) && masters.barcode?.enabled === true && masters.barcode?.field === 'any', `${pads?.ean} ${JSON.stringify(masters.barcode)}`);

  // ── Settings → Items.
  await go('/settings/items');
  const card = page.locator('[data-slot="barcode-setting"]');
  ok('Settings → Items has the Barcode scanning card beside HSN', await card.count() === 1 && await page.locator('[data-slot="hsn-setting"]').count() === 1);
  ok('scanning is on, reading any code', await card.locator('[data-slot="barcode-enabled"] input').isChecked() && await card.locator('[data-slot="barcode-field-any"] input').isChecked());
  ok('it says how many items carry a code', /19 of 21 active items/.test(await card.locator('[data-slot="barcode-coverage"]').innerText()) || /\d+ of \d+ active items/.test(await card.locator('[data-slot="barcode-coverage"]').innerText()), await card.locator('[data-slot="barcode-coverage"]').innerText());
  await card.locator('[data-slot="barcode-try-input"]').fill(ean(101));
  await card.locator('[data-slot="barcode-try-input"]').press('Enter');
  const tried = await card.locator('[data-slot="barcode-try-result"]').innerText();
  ok('Try a scan names the item, its HSN and GST', /Brake Pad Set/.test(tried) && /HSN 8708/.test(tried) && /GST 28%/.test(tried), tried);
  await shot('settings-items');

  // ── A new invoice: Scan Item.
  await go('/sales/invoices/new');
  await page.locator('[data-slot="scan-item-open"]').click();
  ok('Scan Item opens a box that has the focus', await page.locator('[data-slot="scan-item-input"]').evaluate((el) => el === document.activeElement));
  await scan(ean(101));
  let l0 = await line(0);
  ok('a scan fills the first line with the item', /Brake Pad Set/.test(l0.item), l0.item);
  ok('… with its HSN', l0.hsn.includes('8708'), l0.hsn);
  ok('… its sale price and quantity 1', l0.rate === 1450 && l0.qty === 1, `${l0.rate} × ${l0.qty}`);
  ok('the box says what was added', /Added Brake Pad Set.*HSN 8708.*GST 28%/.test(await outcome()), await outcome());
  await scan(ean(101));
  l0 = await line(0);
  ok('the same pack again makes it quantity 2, on the same line', l0.qty === 2 && await lineRows().count() === 1, `${l0.qty}, ${await lineRows().count()} line(s)`);
  await scan(ean(103), { enter: false });
  const l1 = await line(1).catch(() => null);
  ok('a scanner that sends no Enter still adds the pack (a new line)', !!l1 && /Air Filter/.test(l1.item) && l1.hsn.includes('8421'), JSON.stringify(l1));
  const gst = await lineRows().nth(1).locator('td').nth(5).innerText();
  ok('… at its own GST rate', /18%/.test(gst), gst);

  // The camera: the fake camera films the Oil Filter's EAN-13.
  await page.locator('[data-slot="scan-item-camera"]').click();
  await page.locator('[data-slot="camera-scan"]').waitFor();
  const read = await page.locator('[data-slot="camera-last"]').waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
  ok('the camera reads the barcode (ZXing on this Chrome)', read, read ? await page.locator('[data-slot="camera-last"]').innerText() : (await page.locator('[data-slot="camera-problem"]').innerText().catch(() => 'no reading')));
  await shot('camera');
  await page.getByRole('button', { name: 'Done' }).click();
  await idle(300);
  const rowsNow = await lineRows().count();
  const oilLine = await line(rowsNow - 1);
  ok('… and the item goes on the invoice', /Oil Filter/.test(oilLine.item) && oilLine.hsn.includes('8421'), JSON.stringify(oilLine));
  ok('the camera is let go when the dialog closes', await page.evaluate(() => [...document.querySelectorAll('video')].every((v) => !v.srcObject)));

  // A pack nobody has: create it there, with its EAN and HSN.
  const fresh = '4006381333931';
  await scan(fresh);
  ok('an unknown pack says so, and offers a new item', /No item has the code 4006381333931/.test(await outcome()) && await page.locator('[data-slot="scan-item-new"]').count() === 1, await outcome());
  await page.locator('[data-slot="scan-item-new"]').click();
  const dlg = page.locator('[data-slot="quick-item"]');
  await dlg.waitFor();
  ok('the new item has the scanned code in its Barcode box', await dlg.getByLabel('Barcode').inputValue() === fresh);
  ok('… saved as its EAN', /Saved as the item's EAN/.test(await dlg.innerText()));
  await dlg.getByPlaceholder('Item name').fill(`Scanned Brake Fluid ${tag}`);
  await dlg.locator('[data-slot="quick-item-hsn-picker"] [data-slot="combobox-trigger"]').first().click();
  await page.getByPlaceholder('Type the code or what it is').last().fill('3819');
  await page.waitForTimeout(900); await idle(300);
  await page.locator('div[role="option"]').filter({ hasText: '3819' }).first().click();
  await idle(200);
  await shot('new-item-from-scan');
  await dlg.getByRole('button', { name: 'Add item' }).click();
  await dlg.waitFor({ state: 'hidden' });
  await idle(400);
  const created = await line(await lineRows().count() - 1);
  ok('the new item goes on the invoice with its HSN', /Scanned Brake Fluid/.test(created.item) && created.hsn.includes('3819'), JSON.stringify(created));
  await scan(fresh);
  const again = await line(await lineRows().count() - 1);
  ok('scanning that pack again now finds the new item (quantity 2)', /Scanned Brake Fluid/.test(again.item) && again.qty === 2, JSON.stringify(again));
  const saved = (await api('GET', `/api/items?search=${fresh}`)).body?.items ?? [];
  ok('the item was saved with the EAN and the HSN', saved.length === 1 && saved[0].ean === fresh && saved[0].hsnSac?.startsWith('3819'), JSON.stringify(saved.map((i) => [i.name, i.ean, i.hsnSac])));
  await shot('invoice-scanned-lines');

  // The item picker finds a pack by its barcode (a scanner pointed at the picker).
  await page.getByRole('button', { name: 'Add New Row' }).click();
  await lineRows().last().locator('[data-slot="combobox-trigger"]').first().click();
  await page.getByPlaceholder('Search items by name, SKU or HSN').last().fill(clutch.ean);
  await page.waitForTimeout(300);
  const found = await page.locator('div[role="option"]').allInnerTexts();
  ok("the item picker's search finds an item by its EAN", found.length === 1 && /Clutch Plate/.test(found[0]), found.join(' | ').slice(0, 120));
  await page.keyboard.press('Escape');

  // ── A bill: the purchase price.
  await go('/purchases/bills/new');
  await page.locator('[data-slot="scan-item-open"]').click();
  await scan(ean(101));
  const b0 = await line(0);
  ok('on a bill a scan takes the purchase price', /Brake Pad Set/.test(b0.item) && b0.rate === 980 && b0.hsn.includes('8708'), JSON.stringify(b0));

  // ── A new purchase order (one item): scan picks it, scanning again orders two.
  await go('/purchases/purchase-orders');
  await page.getByRole('button', { name: /New purchase order/ }).click();
  await page.getByRole('dialog').locator('[data-slot="scan-item-open"]').click();
  await scan(filter.ean);
  await scan(filter.ean);
  const poDlg = page.getByRole('dialog');
  const poItem = await poDlg.locator('[data-slot="combobox-trigger"]').filter({ hasText: /Air Filter/ }).count();
  const poQty = await poDlg.locator('input[type=number]').first().inputValue();
  ok('a new purchase order: the scan picks the item, a second scan makes it two', poItem === 1 && poQty === '2', `${poItem} ${poQty}`);
  await shot('purchase-order-scan');
  await page.keyboard.press('Escape');

  // ── The item form: a wrong check digit is pointed out; a code on another item is refused.
  await go('/sales/items/new');
  await page.locator('#item-code-ean').fill('8901234001012');
  ok('the item form flags an EAN whose last digit does not fit', await page.locator('[data-slot="item-code-ean-check"]').count() === 1);
  await page.locator('#item-code-ean').fill(ean(101));
  ok('… and not a right one', await page.locator('[data-slot="item-code-ean-check"]').count() === 0);
  ok('each code box has a camera button', await page.locator('[data-slot="item-codes"] [data-slot="camera-code-button"]').count() === 3);
  const dup = await api('POST', '/api/items', { kind: 'goods', name: `Copy pads ${tag}`, hsnSac: '8708', uqc: 'NOS', salePricePaise: 100, purchasePricePaise: 50, gstRatePct: 28, taxPref: 'taxable', itemType: 'sales_and_purchases', isDigitalService: false, ean: ean(101) });
  const why = (r) => String(r.body?.error?.message ?? r.body?.error ?? r.body?.message ?? '');
  ok('a barcode already on another item is refused', dup.status === 400 && /already the EAN of "Brake Pad Set/.test(why(dup)), `${dup.status} ${why(dup).slice(0, 160)}`);
  // A UPC pack, and the same number with a leading zero as an EAN-13: one code.
  const base = { kind: 'goods', hsnSac: '2202', uqc: 'NOS', salePricePaise: 4000, purchasePricePaise: 3000, gstRatePct: 18, taxPref: 'taxable', itemType: 'sales_and_purchases', isDigitalService: false };
  const cola = await api('POST', '/api/items', { ...base, name: `Cola can ${tag}`, upc: '036000291452' });
  const colaEan = await api('POST', '/api/items', { ...base, name: `Cola can copy ${tag}`, ean: '0036000291452' });
  ok('… in any shape a scanner reads it (a UPC and its EAN-13)', cola.status === 200 && colaEan.status === 400 && /already the UPC of "Cola can/.test(why(colaEan)), `${cola.status} ${colaEan.status} ${why(colaEan).slice(0, 120)}`);
  if (cola.body?.id) await api('DELETE', `/api/items/${cola.body.id}`);

  // ── The item list's search.
  await go('/sales/items');
  // A page-level list hands its search to the top bar ("Search in Items").
  const ownBox = page.getByPlaceholder(/Search item, SKU, HSN or barcode/);
  if (await ownBox.count()) await ownBox.fill(ean(102));
  else await page.locator('header input[placeholder^="Search"]').first().fill(ean(102));
  await idle(400);
  const listed = (await page.locator('tbody tr').allInnerTexts()).filter((x) => x.trim());
  ok('the item list finds an item by its EAN', listed.length === 1 && /Clutch Plate/.test(listed[0]), listed.map((x) => x.slice(0, 40)).join(' | '));

  // ── The setting narrowed to the SKU, then switched off, then restored.
  const put = (barcode) => api('PUT', '/api/settings/policies', { barcode });
  ok('the setting is saved', (await put({ enabled: true, field: 'sku' })).status === 200);
  await go('/sales/invoices/new');
  await page.locator('[data-slot="scan-item-open"]').click();
  await scan(ean(101));
  ok('reading the SKU only, an EAN is not found, and the box says why', /as its SKU/.test(await outcome()), await outcome());
  await scan(pads.sku);
  ok('… and the SKU is', /Added Brake Pad Set/.test(await outcome()), await outcome());
  await put({ enabled: false, field: 'any' });
  await go('/sales/invoices/new');
  ok('switched off, the forms offer no Scan Item', await page.locator('[data-slot="scan-item-open"]').count() === 0 && await page.getByRole('button', { name: 'Add New Row' }).count() === 1);
  await put({ enabled: true, field: 'any' });
  await go('/sales/invoices/new');
  ok('switched back on, Scan Item is back', await page.locator('[data-slot="scan-item-open"]').count() === 1);

  // Tidy: the item made from the unknown pack is deleted (it is on no saved document).
  if (saved[0]?.id) await api('DELETE', `/api/items/${saved[0].id}`);
} catch (e) {
  ok('the run reached its end', false, String(e?.stack ?? e).slice(0, 500));
  await shot('error').catch(() => {});
}

for (const e of errors) ok('no page, console or server error', false, e);
console.log(`\nbarcode-scan: ${pass} passed, ${fail} failed`);
await browser.close();
process.exit(fail ? 1 : 0);
