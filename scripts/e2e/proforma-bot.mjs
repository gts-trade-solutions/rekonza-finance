// The proforma assistant, through the screens, on the seeded demo book:
//
//   - question 1, the type of invoice: the five buttons; an export to a
//     customer abroad under the LUT, and a bill of supply of exempt goods,
//     through the screens; an SEZ unit and a B2C buyer through the API;
//   - Sales → Sales Orders → "Proforma with AI": an existing customer typed,
//     Back one answer, goods from the buttons with the stock card, quantity,
//     5% off, a new service with its SAC code and rate, the review, the panel
//     closed and opened again with the conversation still there, "send both
//     ways": the done card's WhatsApp and mail links, the proforma printed, the
//     share link opening signed out, the new service in Items;
//   - the AI page (or the Ask panel): a new company by its GSTIN (a typo
//     refused first), its address, a product, quantity and discount in one
//     answer, the totals worked out here and compared, WhatsApp to a typed
//     number, the new customer on file;
//   - the proforma turned into the tax invoice: Sales Orders → "Invoice a
//     proforma with AI", its PI number typed, the invoice at the proforma's
//     total, WhatsApp; the invoice, the order at Ready for delivery, its
//     challan, the link opening signed out, the proforma no longer offered;
//     on the AI page, "convert PI/… to invoice" typed;
//   - a proforma made, then changed in the chatbot: "Edit this proforma", its
//     quantity and discount changed, Save changes: the same PI number at the
//     new total on the card, on file and in its print; changed again and
//     cancelled; one made already opened from the greeting's list by number;
//   - the client's points of 23 December: question 2 asks existing or new, an
//     existing customer is found by the first four letters, a new one is filled
//     in on the New Customer form in a tab of its own and the chat carries on
//     with them; each line's description (from Items, or typed over several
//     lines) is asked, shown and printed under its name; the payment terms are
//     asked, in the business's own words; units show in words, not codes;
//   - a sales user makes one and invoices it, and sees only their own; a staff
//     user may make proformas but not invoice them; a viewer sees no button and
//     is refused by the API.
//
// With DEMO=1, against the online demo build (DEMO_SNAPSHOT=1): the same
// questions on the recording, nothing saved or sent.
//
//   BASE=http://localhost:5041 node scripts/e2e/proforma-bot.mjs
//   DEMO=1 BASE=http://localhost:5042 node scripts/e2e/proforma-bot.mjs

import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const BASE = (process.env.BASE || 'http://localhost:5041').replace(/\/$/, '');
const DEMO = process.env.DEMO === '1';
const recording = JSON.parse(readFileSync(path.join(process.cwd(), 'lib', 'server', 'ai', 'proforma-demo.json'), 'utf8'));

const browser = await chromium.launch({ channel: 'chrome', headless: true });
let pass = 0, fail = 0;
const ok = (label, good, detail = '') => { console.log(`${good ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`); good ? pass++ : fail++; return good; };
const tag = String(Date.now()).slice(-6);
const errors = [];

async function session(who) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(60000);
  page.on('pageerror', (e) => errors.push(`${who} pageerror: ${String(e.message).slice(0, 200)}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (/favicon|DevTools|Failed to load resource.*(400|403|404)/i.test(t)) return;
    errors.push(`${who} console: ${t.slice(0, 200)}`);
  });
  page.on('response', (r) => { if (r.status() >= 500) errors.push(`${who} HTTP ${r.status()} ${r.url().replace(BASE, '')}`); });
  if (DEMO) {
    await page.goto(`${BASE}/login?demo=1`, { waitUntil: 'domcontentloaded', timeout: 180000 });
    const opened = await page.evaluate(async (role) => (await fetch('/api/auth/demo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role }) })).ok, who === 'arun' ? 'admin' : who);
    if (!opened) throw new Error('the demo book did not open');
  } else {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded', timeout: 180000 });
    await page.locator('#email').fill(`${who}@raceautospares.in`);
    await page.locator('#password').fill('Rekonza@2026');
    await page.getByRole('button', { name: /^Sign in$/ }).click();
    await page.waitForURL(/\/dashboard/, { timeout: 180000 });
  }
  const go = async (p) => {
    await page.goto(`${BASE}${p}`, { waitUntil: 'domcontentloaded', timeout: 180000 });
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(400);
  };
  const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
    const r = await fetch(u, { method: m, credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    let j = null; try { j = await r.json(); } catch { /* none */ }
    return { status: r.status, body: j };
  }, [method, p, body]);
  return { ctx, page, go, api };
}

/** Drives one proforma bot on the page: its step, its buttons, its answer box. */
function driver(page, scope) {
  const bot = page.locator(`${scope} [data-slot="proforma-bot"]`).first();
  const settle = async () => {
    await bot.waitFor({ state: 'visible' });
    await page.waitForFunction((el) => {
      const s = el?.getAttribute('data-step');
      return s && s !== 'busy' && s !== 'starting';
    }, await bot.elementHandle(), { timeout: 60000 });
    await page.waitForTimeout(150);
    return bot.getAttribute('data-step');
  };
  const lastBot = () => bot.locator('[data-slot="proforma-bot-message"]');
  // The description (question 7) and the payment terms (10), where a flow is not about them:
  // answered "none" as they come, unless d.auto is turned off to answer them by hand.
  const skipNew = async (s) => {
    while (d.auto && (s === 'desc' || s === 'terms')) {
      await bot.locator(`[data-option="${s === 'desc' ? 'desc:none' : 'terms:none'}"]:not([disabled])`).last().click();
      s = await settle();
    }
    return s;
  };
  const d = {
    bot,
    auto: true,
    step: settle,
    async expect(label, want) {
      let s = await settle();
      if (s !== want) s = await skipNew(s);
      return ok(label, s === want, `step ${s}, wanted ${want}; last: ${(await lastBot().last().innerText()).slice(0, 160).replace(/\s+/g, ' ')}`);
    },
    async pick(id) {
      await settle();
      await bot.locator(`[data-option="${id}"]:not([disabled])`).last().click();
      return skipNew(await settle());
    },
    /** The buttons whose answer starts so; "cust:" at question 2 taps "Existing customer" first, and lists the customers. */
    async options(prefix) {
      await settle();
      if (prefix === 'cust:' && d.auto && await bot.locator('[data-option="cust:existing"]:not([disabled])').count()) {
        await bot.locator('[data-option="cust:existing"]:not([disabled])').last().click();
        await settle();
      }
      const all = await bot.locator(`[data-option^="${prefix}"]:not([disabled])`).evaluateAll((els) => els.map((e) => ({ id: e.getAttribute('data-option'), text: e.innerText })));
      return prefix === 'cust:' ? all.filter((o) => /^cust:\d+$/.test(o.id)) : all;
    },
    /** Typed and sent with the send button (a description's box takes Enter as a new line). */
    async say(text) {
      await settle();
      const box = bot.locator('[data-slot="proforma-input"]');
      await box.fill(text);
      await bot.locator('[data-slot="proforma-send"]').click();
      return skipNew(await settle());
    },
    /** The bot's messages since the last answer. */
    async latest() {
      const all = await lastBot().evaluateAll((els) => els.map((e) => ({ tone: e.getAttribute('data-tone'), text: e.innerText })));
      return all;
    },
    progress: () => bot.locator('[data-slot="proforma-progress"]').innerText(),
  };
  return d;
}

/** One answer through the assistant's API; the description and payment terms, where they come, answered "none". */
async function apiTurn(api, state, answer) {
  let at = (await api('POST', '/api/ai/proforma', { state, answer })).body;
  while (at?.state?.step === 'desc' || at?.state?.step === 'terms') {
    at = (await api('POST', '/api/ai/proforma', { state: at.state, answer: { choice: at.state.step === 'desc' ? 'desc:none' : 'terms:none' } })).body;
  }
  return at;
}

/** A GSTIN's check character (the GSTN's mod-36 rule). */
function withCheck(first14) {
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = chars.indexOf(first14[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return first14 + chars[(36 - (sum % 36)) % 36];
}
// On the demo, the recording's sample GSTIN (its GST record fills the address); on a book, one new to it each run.
const GSTIN = DEMO ? '29AAKCS4821M1ZS' : withCheck(`29AAKCS${tag.slice(-4)}M1Z`);
const BAD_GSTIN = GSTIN.slice(0, 14) + (GSTIN[14] === '1' ? '2' : '1');

const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const firstWordUnique = recording.items.filter((i) => i.kind === 'goods' && i.stock && i.gstRatePct > 0).find((i) => {
  const w = i.name.split(/\s+/)[0].toLowerCase();
  return w.length > 4 && recording.items.filter((j) => j.name.toLowerCase().includes(w)).length === 1;
});
const word = firstWordUnique.name.split(/\s+/)[0].toLowerCase();

let s;
try {
  // ── 1. Sales Orders → Proforma with AI, as the admin. ─────────────────────
  const admin = await session('arun');
  const { page } = admin;
  await admin.go('/sales/sales-orders');
  ok('Sales Orders has the "Proforma with AI" button', await page.locator('[data-slot="doc-proforma-ai"]').count() === 1);
  await page.locator('[data-slot="doc-proforma-ai"]').click();
  const b = driver(page, '[data-slot="ai-panel"]');
  await b.expect('it opens on question 1, the type of invoice', 'type');
  ok('question 1 of 12', /Question 1 of 12/.test(await b.progress()), await b.progress());
  if (DEMO) ok('the demo says nothing is saved', /demo: nothing is saved/.test(await b.progress()));
  const types = await b.options('type:');
  ok('five types, the short forms written out: B2B, B2C, Export, SEZ, Bill of Supply', types.map((t) => t.text.split('\n')[0]).join(', ') === 'B2B (Business to business), B2C (Business to consumer), Export, SEZ (Special Economic Zone), Bill of Supply', types.map((t) => t.text.replace(/\s+/g, ' ')).join(' | '));
  // The questions not about the description and terms answer them by hand here.
  b.auto = false;
  await b.pick('type:b2b');
  await b.expect('B2B → question 2, the customer', 'company');
  ok('question 2 of 12', /Question 2 of 12/.test(await b.progress()), await b.progress());
  const choose = (await b.options('cust:e')).concat(await b.options('cust:n'));
  ok('question 2 asks existing or new first', choose.map((o) => o.id).join(',') === 'cust:existing,cust:new' && /existing customer or a new one/.test((await b.latest()).at(-1).text), choose.map((o) => o.text.split('\n')[0]).join(', '));
  await b.pick('cust:existing');
  await b.expect('Existing customer → its letters asked', 'company');
  ok('"Type the first four letters"', /first four letters/.test((await b.latest()).at(-1).text));
  const recent = (await b.options('cust:')).filter((o) => /^cust:\d+$/.test(o.id));
  ok('recent customers are offered as buttons', recent.length >= 3, recent.map((r) => r.text.split('\n')[0]).join(', '));
  s = await b.say('ap');
  ok('fewer than four letters: asked for four', s === 'company' && (await b.latest()).some((m) => m.tone === 'warn' && /at least the first four letters/.test(m.text)), s);

  await b.say('apex motors');
  await b.expect('a customer typed in lower case is found', 'kind');
  ok('their card shows the GST number on file', /GST number\s*29AABCA1111A1ZN/.test(await b.bot.locator('[data-slot="proforma-customer"]').last().innerText()));
  await b.bot.getByRole('button', { name: 'Back one answer' }).click();
  await b.expect('Back one answer goes back to question 2', 'company');
  s = await b.say('Apex');
  ok('four letters → the customers whose names start with them', s === 'company-pick', s);
  const starting = (await b.options('cust:')).filter((o) => /^cust:\d+$/.test(o.id));
  ok('every one listed starts with "Apex", and a new customer is offered', starting.length >= 1 && starting.every((o) => /^apex/i.test(o.text)) && (await b.options('cust:new')).length === 1, starting.map((o) => o.text.split('\n')[0]).join(', '));
  await b.pick(starting.find((r) => /Apex Motors/.test(r.text))?.id ?? starting[0].id);
  await b.expect('picked from those', 'kind');

  await b.pick('kind:goods');
  await b.expect('goods → which product', 'product');
  const popular = await b.options('item:');
  ok('the products sold most are buttons, with rate and GST', popular.length >= 4 && popular.every((p) => /₹.*GST \d+%/.test(p.text)), popular.map((p) => p.text.split('\n')[0]).join(', '));
  // Names, not ids: a book seeded afresh numbers its items differently from the recording.
  const byName = (label) => recording.items.find((i) => i.name === label.split('\n')[0]);
  const stocked = popular.find((p) => byName(p.text)?.stock) ?? popular[0];
  const stockedItem = { name: stocked.text.split('\n')[0] };
  await b.pick(stocked.id);
  await b.expect('the product → its description', 'desc');
  const stockCard = await b.bot.locator('[data-slot="proforma-stock"]').last().innerText();
  const onHand = Number(stockCard.match(/(-?[\d,.]+)[^\n]*?in stock/i)?.[1]?.replace(/,/g, '') ?? NaN);
  ok('the stock on hand is shown', Number.isFinite(onHand), stockCard.replace(/\s+/g, ' '));
  ok('its unit in words, not a code', !/\b(NOS|PCS|SET|MTR|KGS|LTR|BOX|PAC)\b/.test(stockCard), stockCard.replace(/\s+/g, ' '));
  const descAsked = (await b.latest()).at(-1).text;
  ok('question 7: the description to print under its name', /^7\. Description/.test(descAsked) && /What should print under/.test(descAsked), descAsked.slice(0, 160).replace(/\s+/g, ' '));
  ok('in a box for several lines', (await b.bot.locator('textarea[data-slot="proforma-input"]').count()) === 1);
  const details = `Front axle, ${tag}\nCeramic, low dust`;
  s = await b.say(details);
  ok('the description typed → the quantity', s === 'qty', s);
  ok('asked in words: "What quantity of …, in …"', /What quantity of .+, in [a-z]/.test((await b.latest()).at(-1).text) && !/\b(NOS|PCS|SET)\b/.test((await b.latest()).at(-1).text), (await b.latest()).at(-1).text.slice(0, 120));
  if (DEMO) ok('as recorded', onHand === byName(stocked.text)?.stock?.onHand, `${onHand}`);
  const many = (Number.isFinite(onHand) ? Math.max(0, onHand) : 5) + 7;
  await b.say(String(many));
  await b.expect('quantity → discount', 'discount');
  ok('more than the stock is warned about, not refused', (await b.latest()).some((m) => m.tone === 'warn' && /in stock against/.test(m.text)));
  await b.pick('disc:5');
  await b.expect('discount → add another?', 'more');
  ok('the line is summed up as it is added', (await b.latest()).some((m) => m.tone === 'ok' && /^Added /.test(m.text) && /less 5%/.test(m.text)));

  await b.pick('more:yes');
  await b.pick('kind:service');
  const service = `Wheel alignment check ${tag}`;
  s = await b.say(`${service} 2 nos`);
  if (s === 'product-pick') {
    // A run before this one added a service of a close name: it is offered, with "add as new".
    ok('a name close to one on file is offered, with "add as new"', (await b.options('newitem')).length === 1);
    s = await b.pick('newitem');
  }
  ok('a new service is taken as new, and asks its SAC code', s === 'new-hsn', s);
  s = await b.say('998714');
  if (s === 'new-gst') s = await b.pick('rate:18');
  ok('the SAC code → the rate (unit OTH for a service)', s === 'new-rate', s);
  s = await b.say('750');
  ok('a new service → its description (none in Items yet)', s === 'desc' && (await b.options('desc:items')).length === 0, s);
  s = await b.say('Four-wheel laser alignment');
  ok('the quantity given with the name is kept: straight to the discount', s === 'discount', s);
  await b.pick('disc:none');
  s = await b.pick('more:no');
  ok('no more → question 10, the payment terms', s === 'terms' && /^10\. Payment terms/.test((await b.latest()).at(-1).text), s);
  // Net 30 as its own button, or as the customer's usual terms when those are theirs.
  const termIds = (await b.options('terms:')).map((o) => o.id);
  ok('presets and 100% advance offered', termIds.includes('terms:advance') && (termIds.includes('terms:net_30') || termIds.includes('terms:customer')) && termIds.includes('terms:none'), termIds.join(' '));
  const terms = '60% advance, 30% on delivery, 10% after installation';
  s = await b.say(terms);
  ok('the terms in the business\'s own words → the review', s === 'review', s);
  b.auto = true;
  const preview = b.bot.locator('[data-slot="proforma-preview"]').last();
  const previewText = await preview.innerText();
  ok('the review shows the payment terms', (await preview.locator('[data-slot="proforma-terms"]').innerText()).includes(terms));
  ok('and each description under its name', (await preview.locator('[data-slot="proforma-line-details"]').allInnerTexts()).join(' | ') === `${details} | Four-wheel laser alignment`,
    (await preview.locator('[data-slot="proforma-line-details"]').allInnerTexts()).join(' | '));
  ok('quantities in words, not codes', !/\b(NOS|PCS|SET|OTH)\b/.test(previewText), previewText.slice(0, 300).replace(/\s+/g, ' '));
  ok('the preview has both lines, the new one marked', previewText.includes(stockedItem?.name ?? '') && previewText.includes(service) && /new/i.test(previewText), previewText.slice(0, 300).replace(/\s+/g, ' '));
  ok('Apex is in Karnataka: IGST', /IGST/.test(previewText));
  ok('the preview carries the type: B2B', (await preview.locator('[data-slot="proforma-type"]').innerText()) === 'B2B');
  const total = await b.bot.locator('[data-slot="proforma-total"]').last().innerText();

  // Closed half-way, the conversation is still there when the panel opens again.
  await b.bot.getByRole('button', { name: 'Close' }).click();
  ok('Close hides the panel', !(await page.locator('[data-slot="ai-panel"]').first().isVisible()));
  await page.locator('[data-slot="ai-launcher"]').click();
  await b.expect('opened again: still at the review', 'review');
  ok('with the same total', (await b.bot.locator('[data-slot="proforma-total"]').last().innerText()) === total, total);
  await b.bot.getByRole('button', { name: 'Close' }).click();
  await page.locator('[data-slot="doc-proforma-ai"]').click();
  await b.expect('"Proforma with AI" pressed again shows the proforma under way, not a new one', 'review');

  await b.pick('review:ok');
  await b.expect('Looks right → question 12, send', 'send');
  ok('the send buttons show the email and number on file', /\+91/.test((await b.options('send:whatsapp'))[0]?.text ?? ''));
  await b.pick('send:both');
  await b.expect('email and number on file: made at once', 'done');
  const doneCard = await b.bot.locator('[data-slot="proforma-done"]').last().innerText();
  const pi = doneCard.match(/PI\/[\w-]+\/\d+/)?.[0];
  ok('the done card names the proforma number and the total', !!pi && doneCard.includes(total.replace(/\s/g, '')) || doneCard.includes(total), doneCard.replace(/\s+/g, ' '));
  const links = await b.bot.locator('[data-slot="proforma-links"] a').evaluateAll((els) => els.map((e) => ({ text: e.innerText.trim(), href: e.getAttribute('href') })));
  const wa = links.find((l) => /WhatsApp/.test(l.text));
  if (DEMO) {
    ok('the demo makes nothing and says so', (await b.latest()).some((m) => /Nothing is sent from the online demo/.test(m.text)) && !links.length);
  } else {
    ok('Send on WhatsApp: wa.me, the number on file, the message with a link', !!wa && /^https:\/\/wa\.me\/91\d{10}\?text=/.test(wa.href) && /\/share\//.test(decodeURIComponent(wa.href)), wa?.href.slice(0, 120));
    const mailLink = links.find((l) => /mail app/.test(l.text));
    ok('no email server here: "Email it from my mail app" with the message filled in', !!mailLink && /^mailto:/.test(mailLink.href) && (await b.latest()).some((m) => m.tone === 'warn' && /Email is not set up/.test(m.text)), mailLink?.href.slice(0, 80));
    const open = links.find((l) => l.text === 'Open the proforma');
    ok('Open the proforma links to its print', /^\/print\/sales-order\/\d+\?as=proforma$/.test(open?.href ?? ''), open?.href);
    ok('progress says made', /Proforma made/.test(await b.progress()));
    // The Sales Orders list behind the panel shows the new order without a reload.
    const soNumber = doneCard.match(/SO\/[\w-]+\/\d+/)?.[0];
    await page.waitForTimeout(1500);
    ok('the list behind shows the new sales order', !!soNumber && (await page.locator('table').first().innerText()).includes(soNumber), soNumber);

    // The proforma, printed.
    await admin.go(open.href);
    const printed = await page.locator('body').innerText();
    ok('it prints as a Proforma Invoice with its number', /Proforma Invoice/i.test(printed) && printed.includes(pi), pi);
    ok('with both lines', printed.includes(stockedItem.name) && printed.includes(service));
    ok('in the boxed format, with the payment terms and each description under its name', (await page.locator('[data-slot="proforma-words"]').count()) === 1
      && printed.includes(terms) && printed.includes('Ceramic, low dust') && printed.includes('Four-wheel laser alignment'), printed.slice(0, 300).replace(/\s+/g, ' '));
    ok('its quantities in words, not unit codes', !/\b\d+\s+(NOS|PCS|SET|OTH)\b/.test(printed));
    // The order, at its stage.
    const soId = open.href.match(/sales-order\/(\d+)/)[1];
    await admin.go(`/sales/sales-orders/${soId}`);
    await page.getByText('Details', { exact: true }).first().click();
    await page.waitForTimeout(500);
    ok('the sales order is at Proforma sent', /Stage\s*Proforma sent/i.test(await page.locator('main').innerText()));
    // The link in the WhatsApp message opens the proforma for someone not signed in.
    const share = decodeURIComponent(wa.href).match(/https?:\/\/\S+\/share\/[\w-]+/)?.[0];
    const stranger = await browser.newContext();
    const sp = await stranger.newPage();
    await sp.goto(share.replace(/^https?:\/\/[^/]+/, BASE), { waitUntil: 'domcontentloaded', timeout: 120000 });
    await sp.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    const shared = await sp.locator('body').innerText();
    ok('the WhatsApp link opens the proforma, signed out', /Proforma Invoice/i.test(shared) && shared.includes(pi), share);
    await stranger.close();
    const masters = (await admin.api('GET', '/api/masters')).body;
    ok('the new service is in Items, SAC 998714, ₹750', masters.items.some((i) => i.name === service && i.hsnSac === '998714'), JSON.stringify(masters.items.find((i) => i.name === service) ?? null).slice(0, 160));

    // ── 1b. That proforma becomes the tax invoice. ─────────────────────────────
    await admin.go('/sales/sales-orders');
    ok('Sales Orders has "Invoice a proforma with AI"', await page.locator('[data-slot="doc-proforma-invoice-ai"]').count() === 1);
    await page.locator('[data-slot="doc-proforma-invoice-ai"]').click();
    const bi = driver(page, '[data-slot="ai-panel"]');
    await bi.expect('it opens on the open proformas', 'inv-pick');
    ok('step 1 of 3', /Tax invoice from a proforma · step 1 of 3/.test(await bi.progress()), await bi.progress());
    const listed = await bi.options('pi:');
    ok('the proforma just made is offered first', listed[0]?.text.includes(pi), listed.map((o) => o.text.split('\n')[0]).slice(0, 3).join(', '));
    s = await bi.say(pi.toLowerCase());
    ok('its number typed → the invoice to check', s === 'inv-review', s);
    const inv = bi.bot.locator('[data-slot="proforma-preview"][data-kind="invoice"]').last();
    const invText = await inv.innerText();
    ok('a Tax invoice with both lines, due on the customer\'s terms', /Tax invoice/i.test(invText) && invText.includes(stockedItem.name) && invText.includes(service) && /due \d{2}\/\d{2}\/\d{4}/i.test(invText), invText.slice(0, 200).replace(/\s+/g, ' '));
    ok('at the proforma\'s total', (await bi.bot.locator('[data-slot="proforma-total"]').last().innerText()) === total, total);
    ok('the goods go on a delivery challan; the order is marked ready', /delivery challan \(DC/.test(invText) && /Ready for delivery/.test(invText));
    ok('more than in stock: the invoice says it goes below zero', /goes below zero in stock with this invoice/.test(invText), invText.match(/[^\n]*below zero[^\n]*/)?.[0]);
    await bi.pick('inv:ok');
    await bi.expect('Make the tax invoice → how to send it', 'inv-send');
    s = await bi.pick('send:whatsapp');
    ok('the number on file: made at once', s === 'inv-done', s);
    const invCard = await bi.bot.locator('[data-slot="proforma-invoiced"]').last().innerText();
    const invNumber = invCard.match(/INV\/[\w-]+\/\d+/)?.[0];
    const dcNumber = invCard.match(/DC\/[\w-]+\/\d+/)?.[0];
    ok('the card names the invoice, the proforma and the challan', !!invNumber && !!dcNumber && invCard.includes(pi), invCard.replace(/\s+/g, ' '));
    ok('progress says the invoice is made', /Tax invoice made/.test(await bi.progress()));
    const invLinks = await bi.bot.locator('[data-slot="proforma-links"] a').evaluateAll((els) => els.map((e) => ({ text: e.innerText.trim(), href: e.getAttribute('href') })));
    const invWa = invLinks.find((l) => /WhatsApp/.test(l.text));
    ok('WhatsApp: the invoice, its due date and its own link', !!invWa && new RegExp(`tax invoice ${invNumber.replace(/\//g, '\\/')} for ₹.*due by .*\\/share\\/`).test(decodeURIComponent(invWa.href)), decodeURIComponent(invWa?.href ?? '').slice(0, 160));
    const openInv = invLinks.find((l) => l.text === 'Open the invoice');
    ok('Open the invoice → its print', /^\/sales\/invoices\/\d+\/print$/.test(openInv?.href ?? ''), openInv?.href);
    ok('the challan is linked', invLinks.some((l) => l.text === `Delivery challan ${dcNumber}` && /^\/sales\/challans\/\d+$/.test(l.href)));
    const invId = openInv.href.match(/invoices\/(\d+)/)[1];
    const detail = JSON.stringify((await admin.api('GET', `/api/invoices/${invId}`)).body ?? {});
    const totalPaise = Math.round(Number(total.replace(/[^\d.]/g, '')) * 100);
    ok('the invoice is on file: sent, at that total', detail.includes(`"number":"${invNumber}"`) && detail.includes('"status":"sent"') && detail.includes(`"totalPaise":${totalPaise}`), detail.slice(0, 200));
    await admin.go(`/sales/sales-orders/${soId}`);
    await page.getByText('Details', { exact: true }).first().click();
    await page.waitForTimeout(500);
    ok('the sales order is now Ready for delivery', /Stage\s*Ready for delivery/i.test(await page.locator('main').innerText()));
    const invShare = decodeURIComponent(invWa.href).match(/https?:\/\/\S+\/share\/[\w-]+/)?.[0];
    const stranger2 = await browser.newContext();
    const sp2 = await stranger2.newPage();
    await sp2.goto(invShare.replace(/^https?:\/\/[^/]+/, BASE), { waitUntil: 'domcontentloaded', timeout: 120000 });
    await sp2.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    ok('the WhatsApp link opens the tax invoice, signed out', (await sp2.locator('body').innerText()).includes(invNumber), invShare);
    await stranger2.close();
    const again = (await admin.api('POST', '/api/ai/proforma', { answer: { text: `convert ${pi} to invoice` } })).body;
    ok('asked for again, it is no longer open', again?.state?.step === 'inv-pick' && !JSON.stringify(again.messages).includes(`"pi:${soId}"`), again?.messages?.map((m) => m.text).join(' | ').slice(0, 200));
  }
  if (DEMO) {
    // The demo: the proforma just made, worked out as its invoice; nothing saved.
    await b.pick('inv:this');
    await b.expect('"Make the tax invoice from it now" → the invoice to check', 'inv-review');
    await b.bot.getByRole('button', { name: 'Close' }).click();
    await page.locator('[data-slot="ai-launcher"]').click();
    await b.expect('closed part way through the invoice and opened again: still there', 'inv-review');
    ok('at the proforma\'s total', (await b.bot.locator('[data-slot="proforma-total"]').last().innerText()) === total, total);
    await b.pick('inv:ok');
    s = await b.pick('send:none');
    ok('made on the demo: nothing saved, said so', s === 'inv-done' && (await b.latest()).some((m) => /online demo, so nothing was saved or sent/.test(m.text)), s);
    const card = await b.bot.locator('[data-slot="proforma-invoiced"]').last().innerText();
    const next = (n) => n.replace(/(\d+)$/, (d) => String(Number(d) + 1).padStart(d.length, '0'));
    ok('named as the next invoice and challan', card.includes(`Would be Tax invoice ${next(recording.lastNumbers.inv)}`) && card.includes(next(recording.lastNumbers.dc)), card.replace(/\s+/g, ' '));
    await b.bot.getByRole('button', { name: 'Close' }).click();
    await page.locator('[data-slot="doc-proforma-invoice-ai"]').click();
    const bd = driver(page, '[data-slot="ai-panel"]');
    await bd.expect('"Invoice a proforma with AI" on the demo → the list', 'inv-pick');
    ok('the sample company has none open: said, with a way to make one', (await bd.latest()).some((m) => /no open proforma yet/.test(m.text)) && (await bd.options('restart')).length === 1);
  }

  // ── 1c. Question 1's types: an export, a bill of supply; an SEZ unit and a B2C buyer by the API. ──
  {
    await admin.go('/sales/sales-orders');
    await page.locator('[data-slot="doc-proforma-ai"]').click();
    const bt = driver(page, '[data-slot="ai-panel"]');
    if ((await bt.step()) !== 'type') {
      await bt.bot.getByRole('button', { name: 'Start over' }).click();
    }
    await bt.expect('a new proforma opens on the type of invoice', 'type');
    await bt.pick('type:export');
    await bt.expect('Export → question 2, the company', 'company');
    const abroad = await bt.options('cust:');
    ok('Export: only the customers abroad are offered', abroad.length >= 1 && abroad.every((o) => /Gulf|Colombo/i.test(o.text)), abroad.map((o) => o.text.split('\n')[0]).join(', '));
    await bt.pick(abroad.find((o) => /Gulf/i.test(o.text))?.id ?? abroad[0].id);
    await bt.expect('a customer abroad → under the LUT or with IGST', 'export-tax');
    ok('the LUT is offered with its ARN', (await bt.options('tax:lut'))[0]?.text.includes('AD33'), (await bt.options('tax:lut'))[0]?.text);
    await bt.pick('tax:lut');
    await bt.expect('under the LUT → goods or service', 'kind');
    s = await bt.say(`${word} 2 nos`);
    if (s === 'discount') s = await bt.pick('disc:none');
    ok('the line says no IGST', (await bt.latest()).some((m) => /no IGST/.test(m.text)), (await bt.latest()).map((m) => m.text).join(' | ').slice(0, 200));
    await bt.pick('more:no');
    await bt.expect('→ the review', 'review');
    const exp = bt.bot.locator('[data-slot="proforma-preview"]').last();
    const expText = await exp.innerText();
    ok('the export proforma: "Export under LUT (no IGST)", place of supply 96, no IGST', (await exp.locator('[data-slot="proforma-type"]').innerText()) === 'Export under LUT (no IGST)'
      && /96 - /.test(expText) && /No IGST \(export under LUT\)/.test(expText), expText.slice(0, 240).replace(/\s+/g, ' '));
    const expTotal = await bt.bot.locator('[data-slot="proforma-total"]').last().innerText();
    ok('at the rate with no tax', expTotal.replace(/\s/g, '') === rupees(Math.round((firstWordUnique.ratePaise * 2) / 100) * 100), `${expTotal} vs ${rupees(firstWordUnique.ratePaise * 2)}`);
    await bt.pick('review:ok');
    s = await bt.pick('send:none');
    ok('the export proforma is made', s === 'done', s);
    if (!DEMO) {
      const href = (await bt.bot.locator('[data-slot="proforma-links"] a').evaluateAll((els) => els.map((e) => e.getAttribute('href')))).find((h) => /as=proforma/.test(h));
      await admin.go(href);
      const printed = await page.locator('body').innerText();
      ok('its print says it is an export under the LUT', /Export under LUT, without IGST/i.test(printed), printed.match(/[^\n]*LUT[^\n]*/)?.[0]);
      await admin.go('/sales/sales-orders');
      await page.locator('[data-slot="doc-proforma-ai"]').click();
    }

    // A bill of supply: only what carries no GST is offered.
    if ((await bt.step()) !== 'type') await bt.pick('restart');
    await bt.expect('another proforma → the type again', 'type');
    await bt.pick('type:bos');
    await bt.expect('Bill of Supply → the company', 'company');
    const customers = await bt.options('cust:');
    await bt.pick(customers[0].id);
    s = await bt.step();
    ok('a customer in India → goods or service', s === 'kind', s);
    await bt.pick('kind:goods');
    const zero = await bt.options('item:');
    const zeroNames = recording.items.filter((i) => i.kind === 'goods' && i.gstRatePct === 0).map((i) => i.name);
    ok('only the goods that carry no GST are offered', zero.length >= 1 && zero.every((o) => zeroNames.includes(o.text.split('\n')[0])), zero.map((o) => o.text.split('\n')[0]).join(', '));
    ok('with a way to change the type', (await bt.options('chg:type')).length === 1);
    s = await bt.say(`${word} 1 nos`);
    ok('a taxed product is refused for a bill of supply, with the reason', s === 'product' && (await bt.latest()).some((m) => m.tone === 'warn' && /can't go on a bill of supply/.test(m.text)), s);
    await bt.pick(zero[0].id);
    s = await bt.say('5');
    if (s === 'discount') s = await bt.pick('disc:none');
    ok('the line says no GST', (await bt.latest()).some((m) => /no GST/.test(m.text)), (await bt.latest()).map((m) => m.text).join(' | ').slice(0, 200));
    await bt.pick('more:no');
    await bt.expect('→ the review', 'review');
    const bos = bt.bot.locator('[data-slot="proforma-preview"]').last();
    const bosText = await bos.innerText();
    ok('the bill of supply: "Bill of Supply", no GST', (await bos.locator('[data-slot="proforma-type"]').innerText()) === 'Bill of Supply' && /No GST \(bill of supply\)/.test(bosText), bosText.slice(0, 240).replace(/\s+/g, ' '));
    await bt.pick('review:ok');
    s = await bt.pick('send:none');
    ok('the bill of supply proforma is made', s === 'done', s);
    const bosPrint = DEMO ? null : (await bt.bot.locator('[data-slot="proforma-links"] a').evaluateAll((els) => els.map((e) => e.getAttribute('href')))).find((h) => /sales-order\/\d+/.test(h ?? ''));
    const bosSoId = bosPrint?.match(/sales-order\/(\d+)/)?.[1];
    await bt.pick('inv:this');
    await bt.expect('its invoice → to check', 'inv-review');
    const bosInv = await bt.bot.locator('[data-slot="proforma-preview"][data-kind="invoice"]').last().innerText();
    ok('its invoice is a bill of supply too', /^Bill of supply/im.test(bosInv) && /Bill of Supply/.test(bosInv), bosInv.slice(0, 160).replace(/\s+/g, ' '));
    await bt.pick('inv:ok');
    s = await bt.pick('send:none');
    ok('made', s === 'inv-done', s);
    if (!DEMO) {
      const invHref = (await bt.bot.locator('[data-slot="proforma-links"] a').evaluateAll((els) => els.map((e) => e.getAttribute('href')))).find((h) => /^\/sales\/invoices\/\d+$/.test(h));
      const one = (await admin.api('GET', `/api/invoices/${invHref.split('/').pop()}`)).body;
      ok('on file as a bill of supply, with no tax', JSON.stringify(one).includes('"billOfSupply":true') || JSON.stringify(one).includes('"bill_of_supply":1'), JSON.stringify(one).slice(0, 200));
    }
    await bt.bot.getByRole('button', { name: 'Close' }).click();
    // Its sales order says so; and the order form has the box, to make one or turn one back.
    if (!DEMO) {
      ok('the bill of supply\'s sales order is found', !!bosSoId, bosPrint);
      await admin.go(`/sales/sales-orders/${bosSoId}`);
      await page.getByText('Details', { exact: true }).first().click();
      await page.waitForTimeout(500);
      ok('the sales order says Bill of Supply', /Bill of Supply\s*Yes: no GST/i.test(await page.locator('main').innerText()));
    }
    await admin.go('/sales/sales-orders/new');
    await page.locator('[data-slot="bill-of-supply"]').first().waitFor({ timeout: 30000 }).catch(() => {});
    ok('the sales order form has the bill-of-supply box', (await page.locator('[data-slot="bill-of-supply"]').count()) === 1);

    // A company whose name has "Exports" in it is a company, not an export (the independent check's case).
    const named = (await admin.api('POST', '/api/ai/proforma', { answer: { text: 'make a proforma for Race Auto Exports Pvt Ltd' } })).body;
    ok('"Race Auto Exports Pvt Ltd" is kept as the company, and the type asked', named?.state?.step === 'type' && named.state.invoiceType === null && named.state.seed === 'Race Auto Exports Pvt Ltd', JSON.stringify(named?.state ?? named).slice(0, 160));
    const typed = (await admin.api('POST', '/api/ai/proforma', { state: named.state, answer: { choice: 'type:b2b' } })).body;
    ok('B2B: taken up for question 2 as a business in India', typed?.state?.invoiceType === 'b2b' && !['country', 'type', 'company'].includes(typed.state.step) && /Race Auto Exports/.test(typed.state.customer?.name ?? typed.state.typed ?? ''), `${typed?.state?.step} ${typed?.state?.customer?.name}`);
    // An export to a new company: its country, with a way back to question 1.
    const country = (await admin.api('POST', '/api/ai/proforma', { answer: { text: 'make an export proforma for Lanka Tyre Traders' } })).body;
    if (DEMO) {
      ok('an export to a new company asks the country, with a way back', country?.state?.step === 'country' && country.messages.some((m) => m.options?.some((o) => o.id === 'chg:type')), country?.state?.step);
    } else {
      // The book: not one of the customers, said, with the way to add it as new on the New Customer form.
      ok('an export to a company not on file: said, with "A new customer instead"', country?.state?.step === 'company' && country.messages.some((m) => m.options?.some((o) => o.id === 'cust:new')), country?.state?.step);
      const toNew = (await admin.api('POST', '/api/ai/proforma', { state: country.state, answer: { choice: 'cust:new' } })).body;
      const formLink = toNew?.messages?.flatMap((m) => m.options ?? []).find((o) => o.id === 'newcust:open')?.href ?? '';
      ok('→ the New Customer form with the name typed, as Overseas, and a way back to question 1', toNew?.state?.step === 'new-customer'
        && /[?&]name=Lanka\+Tyre\+Traders/.test(formLink) && /[?&]treatment=overseas/.test(formLink) && toNew.messages.some((m) => m.options?.some((o) => o.id === 'chg:type')), formLink);
      await admin.go(formLink);
      await page.locator('[data-slot="contact-for-proforma"]').waitFor({ timeout: 30000 }).catch(() => {});
      const named = await page.evaluate(() => [...document.querySelectorAll('input')].map((i) => i.value));
      ok('the form opens with the name filled in', named.filter((v) => v === 'Lanka Tyre Traders').length >= 1, named.filter(Boolean).slice(0, 6).join(' | '));
    }

    // An SEZ unit and a B2C buyer, through the API, to the review.
    // A name close to some on file: the one on file (an SEZ unit), or added as new (a B2C buyer).
    const viaApi = async (opening, answers, pickFirst = 'cust:') => {
      let at = await apiTurn(admin.api, undefined, { text: opening });
      for (const a of answers) {
        if (at?.state?.step === 'company-pick') {
          const pick = at.messages.flatMap((m) => m.options ?? []).find((o) => o.id.startsWith(pickFirst) && o.id !== 'cust:new');
          at = await apiTurn(admin.api, at.state, { choice: pick.id });
        }
        at = await apiTurn(admin.api, at.state, a);
      }
      return at;
    };
    const previewOf = (at) => at?.messages?.find((m) => m.card?.type === 'preview')?.card?.preview;
    const sez = await viaApi('make an SEZ proforma for Falcon Exports', [{ text: `${word} 1 nos` }, { choice: 'disc:none' }, { choice: 'more:no' }]);
    const sp = previewOf(sez);
    ok('an SEZ unit (asked for in so many words): "SEZ (no IGST)", no tax', sez?.state?.invoiceType === 'sez' && sp?.typeLabel === 'SEZ (no IGST)' && sp.igstPaise === 0 && sp.cgstPaise === 0,
      `${sez?.state?.step} ${JSON.stringify(sp ?? sez?.messages?.map((m) => m.text)).slice(0, 200)}`);
    // A new B2C buyer: on the demo, their address here; on a book, the New Customer form (saved here through its API), then on.
    let b2c;
    if (DEMO) {
      b2c = await viaApi(`make a B2C proforma for Walk-in Buyer ${tag}`, [{ text: '2 Beach Road, Chennai 600001' }, { text: `${word} 1 nos` }, { choice: 'disc:none' }, { choice: 'more:no' }], 'newco');
    } else {
      let at = await apiTurn(admin.api, undefined, { text: 'make a B2C proforma' });
      at = await apiTurn(admin.api, at.state, { choice: 'cust:new' });
      const form = at?.messages?.flatMap((m) => m.options ?? []).find((o) => o.id === 'newcust:open');
      ok('a new B2C buyer on a book: straight to the New Customer form, as a consumer', at?.state?.step === 'new-customer' && /treatment=consumer/.test(form?.href ?? ''), `${at?.state?.step} ${form?.href}`);
      const made = await admin.api('POST', '/api/contacts', { kind: 'customer', displayName: `Walk-in Buyer ${tag}`, gstTreatment: 'consumer', stateCode: '33', billingAddress: '2 Beach Road', billingCity: 'Chennai', billingPincode: '600001', billingState: 'Tamil Nadu', billingCountry: 'India' });
      ok('the buyer saved', made.status === 200 || made.status === 201, `${made.status} ${JSON.stringify(made.body).slice(0, 160)}`);
      b2c = at;
      for (const a of [{ choice: `cust:${made.body?.id}` }, { text: `${word} 1 nos` }, { choice: 'disc:none' }, { choice: 'more:no' }]) b2c = await apiTurn(admin.api, b2c.state, a);
    }
    const bp = previewOf(b2c);
    ok('a B2C buyer: no GSTIN asked, "B2B" not shown, CGST + SGST in Tamil Nadu', b2c?.state?.invoiceType === 'b2c' && bp?.typeLabel === 'B2C' && !bp.gstin && /CGST/.test(bp.taxLabel),
      `${b2c?.state?.step} ${JSON.stringify(bp ?? b2c?.messages?.map((m) => m.text)).slice(0, 200)}`);
  }

  // ── 1d. The proforma just made, changed in the chatbot: the same PI number, the new total. ──
  {
    await admin.go('/sales/sales-orders');
    await page.locator('[data-slot="doc-proforma-ai"]').click();
    const be = driver(page, '[data-slot="ai-panel"]');
    if ((await be.step()) !== 'type') await be.bot.getByRole('button', { name: 'Start over' }).click();
    await be.expect('a proforma to change: the type first', 'type');
    await be.pick('type:b2b');
    const custs = await be.options('cust:');
    await be.pick(custs.find((o) => /Apex/.test(o.text))?.id ?? custs[0].id);
    s = await be.say(`${word} 2 nos`);
    if (s === 'discount') s = await be.pick('disc:none');
    await be.pick('more:no');
    await be.pick('review:ok');
    s = await be.pick('send:none');
    ok('made, to change', s === 'done', s);
    const madeCard = await be.bot.locator('[data-slot="proforma-done"]').last().innerText();
    const ePi = madeCard.match(/PI\/[\w-]+\/\d+/)?.[0];
    const eSo = madeCard.match(/SO\/[\w-]+\/\d+/)?.[0];
    const madeTotal = madeCard.match(/₹[\d,]+\.\d{2}/)?.[0];
    ok('"Edit this proforma" is offered under it', (await be.options('edit:this')).length === 1 && /Edit this proforma/.test((await be.options('edit:this'))[0].text));
    s = await be.pick('edit:this');
    ok('Edit this proforma → it as it stands, and what to change', s === 'change', s);
    ok('the header names the proforma being changed', (await be.progress()).includes(`Changing ${ePi}`), await be.progress());
    const asIs = await be.bot.locator('[data-slot="proforma-preview"]').last().innerText();
    ok('the proforma as it stands is shown', asIs.includes(firstWordUnique.name) && asIs.includes(madeTotal), asIs.slice(0, 200).replace(/\s+/g, ' '));
    ok('with a way to cancel', (await be.options('edit:cancel')).length === 1);
    await be.pick('chg:line:0');
    await be.expect('its quantity is asked again', 'qty');
    ok('with its quantity as it was, to keep', /^Keep \d/.test((await be.options('qty:keep'))[0]?.text ?? ''), (await be.options('qty:keep'))[0]?.text);
    s = await be.say('5');
    ok('then its discount', s === 'discount', s);
    await be.pick('disc:10');
    await be.expect('→ the proforma with the change', 'review');
    const newTotal = await be.bot.locator('[data-slot="proforma-total"]').last().innerText();
    ok('the review says the total goes from the old to the new', newTotal !== madeTotal && (await be.latest()).some((m) => m.text.includes(`goes from ${madeTotal} to ${newTotal}`)), `${madeTotal} → ${newTotal}`);
    ok('"Save changes" is offered', ((await be.options('review:ok'))[0]?.text ?? '').startsWith('Save changes'));
    s = await be.pick('review:ok');
    if (s === 'edit-reason') {
      // The company keeps a reason for every change (Settings → Controls): asked once, before saving.
      ok('the company keeps a reason for every change: asked why, with the usual reasons and a cancel',
        (await be.options('why:')).length >= 3 && (await be.options('edit:cancel')).length === 1);
      s = await be.pick('why:customer');
    }
    ok('Save changes → send it again?', s === 'send', `${s}; last: ${(await be.latest()).map((m) => m.text).join(' ').slice(0, 160)}`);
    ok('the buttons say save', /^Save it, don't send yet/.test((await be.options('send:none'))[0]?.text ?? ''), (await be.options('send:none'))[0]?.text);
    s = await be.pick('send:none');
    ok('saved', s === 'done', s);
    const savedCard = await be.bot.locator('[data-slot="proforma-done"]').last().innerText();
    ok('the same PI number, marked changed, at the new total, with the old one', savedCard.includes(ePi) && /changed/.test(savedCard) && savedCard.includes(newTotal) && savedCard.includes(`was ${madeTotal}`), savedCard.replace(/\s+/g, ' '));
    ok('the header says changed', /Proforma changed/.test(await be.progress()), await be.progress());
    if (DEMO) {
      ok('the demo saved nothing, and says so', (await be.latest()).some((m) => /online demo, so nothing was saved or sent/.test(m.text)));
    } else {
      ok('said: saved, keeping its number and date', (await be.latest()).some((m) => /^Saved\. .* is changed, keeping its number and date/.test(m.text)), (await be.latest()).map((m) => m.text).join(' | ').slice(0, 200));
      const href = (await be.bot.locator('[data-slot="proforma-links"] a').evaluateAll((els) => els.map((e) => e.getAttribute('href')))).find((h) => /as=proforma/.test(h ?? ''));
      const eId = href?.match(/sales-order\/(\d+)/)?.[1];
      await page.waitForTimeout(1500);
      const listText = await page.locator('table').first().innerText();
      ok('the list behind shows the order at the new total', listText.includes(eSo) && listText.includes(newTotal.replace(/^₹/, '')), eSo);
      const rec = (await admin.api('GET', `/api/sales-documents/sales-order/${eId}`)).body ?? {};
      const newPaise = Math.round(Number(newTotal.replace(/[^\d.]/g, '')) * 100);
      ok('on file: the same order and PI number, at the new total, still at Proforma sent', rec.number === eSo && rec.proformaNumber === ePi && rec.totalPaise === newPaise && rec.stage === 'proforma',
        JSON.stringify({ number: rec.number, pi: rec.proformaNumber, total: rec.totalPaise, stage: rec.stage }));
      // The print in a tab of its own, the conversation left open in this one.
      const tab = await admin.ctx.newPage();
      await tab.goto(`${BASE}${href}`, { waitUntil: 'domcontentloaded', timeout: 180000 });
      await tab.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
      const printed = await tab.locator('body').innerText();
      // The boxed format prints whole rupees without ".00", as the business's own proforma does.
      ok('its print: the same PI number at the new total', /Proforma Invoice/i.test(printed) && printed.includes(ePi) && printed.includes(newTotal.replace(/^₹/, '').replace(/\.00$/, '')), `${ePi} ${newTotal}`);
      // The sales order itself prints its proforma again, from its ⋯ menu.
      await tab.goto(`${BASE}/sales/sales-orders/${eId}`, { waitUntil: 'domcontentloaded', timeout: 180000 });
      await tab.locator('[data-slot="doc-more"]').first().waitFor({ timeout: 60000 });
      await tab.locator('[data-slot="doc-more"]').first().click();
      const printItem = tab.locator('[data-slot="so-proforma-print"]');
      await printItem.waitFor({ timeout: 10000 }).catch(() => {});
      ok('the sales order\'s ⋯ menu has Print Proforma Invoice', (await printItem.count()) === 1 && (await printItem.innerText()).includes(ePi), await printItem.innerText().catch(() => 'none'));
      await printItem.click().catch(() => {});
      await tab.waitForURL(/as=proforma/, { timeout: 30000 }).catch(() => {});
      await tab.locator('[data-slot="proforma-words"]').waitFor({ timeout: 60000 }).catch(() => {});
      ok('→ the proforma, in the boxed format', /as=proforma/.test(tab.url()) && (await tab.locator('[data-slot="proforma-words"]').count()) === 1, tab.url());
      await tab.close();
    }

    // Changed again, typed, and given up: nothing changes.
    s = await be.say('edit this proforma, qty 10');
    ok('"edit this proforma, qty 10" typed: this one opened, not a search for "10"', s === 'change' && (await be.progress()).includes(`Changing ${ePi}`), `${s}; ${await be.progress()}`);
    s = await be.pick('chg:line:0');
    s = await be.say('cancel');
    ok('a bare "cancel" part way through a line is not the whole change given up', s === 'qty', s);
    s = await be.say('keep it as it was');
    ok('"keep it as it was" there keeps the quantity: on to its discount', s === 'discount', s);
    s = await be.say('cancel the edit');
    ok('"cancel the edit" gives the whole change up: back at the end', s === 'done', s);
    s = await be.say('edit it');
    ok('"edit it" typed opens it again', s === 'change', s);
    s = await be.pick('chg:remove:0');
    ok('its only line removed: an item asked for', s === 'kind', s);
    s = await be.say('cancel the edit');
    ok('cancelled: back at the end, nothing changed', s === 'done' && (await be.latest()).some((m) => /Nothing is changed: .* stays as it was/.test(m.text)), s);
    ok('still at the saved total', (await be.bot.locator('[data-slot="proforma-done"]').last().innerText()).includes(newTotal));

    // From the greeting: a proforma made already, picked from the list or typed.
    await be.pick('restart');
    ok('the greeting offers changing one made already', (await be.options('mode:edit')).length === 1);
    s = await be.pick('mode:edit');
    ok('→ the proformas that can be changed', s === 'edit-pick', s);
    ok('the header says so', /Change a proforma/.test(await be.progress()), await be.progress());
    if (DEMO && !(recording.proformas ?? []).some((x) => !x.partlyInvoiced)) {
      ok('the sample company has none recorded: said, with a way to make one', (await be.latest()).some((m) => /no proforma to change yet/.test(m.text)) && (await be.options('restart')).length === 1);
    } else if (DEMO) {
      const listed = await be.options('edit:');
      ok('the recorded proformas that can be changed are listed', listed.length >= 1, listed.map((o) => o.text.replace(/\s+/g, ' ')).slice(0, 3).join(' | '));
      s = await be.pick(listed[0].id);
      ok('one picked → it opens', s === 'change', s);
      s = await be.pick('edit:cancel');
      ok('given up from the list: back to the list', s === 'edit-pick', s);
    } else {
      const listed = await be.options('edit:');
      ok('the one changed is listed, at its new total', listed.some((o) => o.text.includes(ePi) && o.text.includes(newTotal)), listed.map((o) => o.text.replace(/\s+/g, ' ')).slice(0, 3).join(' | '));
      s = await be.say(ePi.toLowerCase());
      ok('its number typed → it opens', s === 'change' && (await be.progress()).includes(ePi), s);
      s = await be.pick('edit:cancel');
      ok('given up from the list: back to the list', s === 'edit-pick', s);
    }
    await be.bot.getByRole('button', { name: 'Close' }).click();
  }

  // ── 2. A new company by GSTIN, typed answers: on a book, filled in on the New Customer form. ──
  let pi2 = null;
  const company = `Kaveri Test ${tag}`;
  await admin.go('/ai');
  let b2;
  const onAiPage = (await page.locator('[data-slot="ai-input"]').count()) > 0;
  if (onAiPage) {
    await page.locator('[data-slot="ai-input"]').fill(`make a proforma for ${company}`);
    await page.locator('[data-slot="ai-input"]').press('Enter');
    b2 = driver(page, 'main');
    const first = await b2.step();
    ok('a proforma asked for on the AI page opens the assistant on the type, for that company', first === 'type' && (await b2.latest()).some((m) => m.text.includes(company)), first);
  } else {
    await page.locator('[data-slot="ai-proforma"]').click();
    b2 = driver(page, 'main');
  }
  if (DEMO) {
    // The demo saves nothing: a new company's details are asked in the chat.
    let first = await b2.say('b2b');
    if (!onAiPage) first = await b2.say(company);
    if (first === 'company-pick') first = await b2.pick('newco');
    ok('a new company → its GST number', first === 'gstin', first);
  } else {
    let first = await b2.say('b2b');
    if (!onAiPage) first = await b2.say(company);
    ok('"b2b" typed, the company named not on file: said so, with "A new customer instead"', first === 'company' && (await b2.latest()).some((m) => m.tone === 'warn' && /No customer's name starts with/.test(m.text)) && (await b2.options('cust:new')).length >= 1, first);
    first = await b2.pick('cust:new');
    ok('New customer → its GST number', first === 'gstin' && /New Customer form/.test((await b2.latest()).at(-1).text), first);
  }
  s = await b2.say(BAD_GSTIN);
  ok('a GST number with a wrong check character is refused, asked again', s === 'gstin' && (await b2.latest()).some((m) => m.tone === 'warn' && /does not match/.test(m.text)));
  // On the demo this is a sample with a GST record; here, without a lookup key, the number alone.
  s = await b2.say(GSTIN.toLowerCase());
  if (!DEMO) {
    ok('a GST number not on file → the New Customer form, to fill in all their details', s === 'new-customer', s);
    const link = b2.bot.locator('[data-option="newcust:open"]').last();
    const href = await link.getAttribute('href');
    ok('it opens in a tab of its own, with the GST number', (await link.getAttribute('target')) === '_blank' && href.includes(`gstin=${GSTIN}`) && href.includes('from=proforma'), href);
    const [tab] = await Promise.all([admin.ctx.waitForEvent('page'), link.click()]);
    await tab.waitForLoadState('domcontentloaded');
    await tab.locator('[data-slot="contact-for-proforma"]').waitFor({ timeout: 60000 });
    ok('the form says it is for the proforma', /carries on with them/.test(await tab.locator('[data-slot="contact-for-proforma"]').innerText()));
    ok('with the GST number filled in', (await tab.locator('input[aria-label="GSTIN"]').inputValue()) === GSTIN);
    await tab.locator('input[aria-label="Company Name"]').fill(company);
    await tab.locator('[data-slot="contact-save"]').click();
    await tab.waitForURL(/\/sales\/customers\/\d+/, { timeout: 60000 }).catch(() => {});
    ok('saved: the form goes on to the customer', /\/sales\/customers\/\d+/.test(tab.url()), tab.url());
    await tab.close();
    s = await b2.step();
    ok('back in the chat, it carried on with the customer saved', s === 'kind' && (await b2.latest()).some((m) => m.text.includes(company)), `${s}; ${(await b2.latest()).at(-1)?.text.slice(0, 120)}`);
  } else if (s === 'address') {
    ok('the address comes from the GST record', /Peenya|Bengaluru/i.test(await b2.bot.locator('[data-slot="proforma-customer"]').last().innerText()));
    s = await b2.pick('addr:ok');
  } else {
    ok('no GST record here: the state from the number, the address asked', s === 'address-text' && (await b2.latest()).some((m) => /Karnataka/.test(m.text)), s);
    s = await b2.say('Plot 9, Peenya Industrial Area, Bengaluru 560058');
  }
  ok('→ goods or service', s === 'kind', s);
  s = await b2.say(`${word} 3 nos 10%`);
  ok(`a product named with its quantity and discount ("${word} 3 nos 10%") is added once its description is answered`, s === 'more', s);
  s = await b2.say('no');
  ok('"no" → the review (the payment terms answered "none")', s === 'review', s);
  const gross = firstWordUnique.ratePaise * 3;
  const taxable = gross - Math.round(gross * 0.1);
  const tax = Math.round((taxable * firstWordUnique.gstRatePct) / 100);
  const want = Math.round((taxable + tax) / 100) * 100;
  const total2 = await b2.bot.locator('[data-slot="proforma-total"]').last().innerText();
  ok('the total is the GST arithmetic: 3 × rate less 10% plus IGST, rounded', total2.replace(/\s/g, '') === rupees(want), `${total2} vs ${rupees(want)}`);
  s = await b2.say('yes');
  ok('"yes" → send', s === 'send', s);
  s = await b2.say('whatsapp');
  ok('"whatsapp" with no number on file → asks the number', s === 'phone', s);
  s = await b2.say('98400 12345');
  ok('the number → made', s === 'done', s);
  if (!DEMO) {
    const links2 = await b2.bot.locator('[data-slot="proforma-links"] a').evaluateAll((els) => els.map((e) => e.getAttribute('href')));
    ok('WhatsApp to the typed number', links2.some((h) => /^https:\/\/wa\.me\/919840012345\?/.test(h)));
    const masters = (await admin.api('GET', '/api/masters')).body;
    const c = masters.contacts.find((x) => x.name === company || x.displayName === company);
    ok('the new customer is on file with the GSTIN', !!c && c.gstin === GSTIN, JSON.stringify(c ?? null).slice(0, 200));

    // Its invoice, asked for in so many words on the AI page.
    pi2 = (await b2.bot.locator('[data-slot="proforma-done"]').last().innerText()).match(/PI\/[\w-]+\/\d+/)?.[0];
    await admin.go('/ai');
    let b4;
    if (await page.locator('[data-slot="ai-input"]').count()) {
      await page.locator('[data-slot="ai-input"]').fill(`convert ${pi2} to invoice`);
      await page.locator('[data-slot="ai-input"]').press('Enter');
      b4 = driver(page, 'main');
      s = await b4.step();
      ok(`"convert ${pi2} to invoice" typed on the AI page → that invoice`, s === 'inv-review', s);
    } else {
      await page.locator('[data-slot="ai-proforma-invoice"]').click();
      b4 = driver(page, 'main');
      s = await b4.say(pi2);
      ok('the AI page\'s "Turn a proforma into the tax invoice", its number typed → that invoice', s === 'inv-review', s);
    }
    ok('the invoice is the proforma\'s total', (await b4.bot.locator('[data-slot="proforma-total"]').last().innerText()) === total2, total2);
    s = await b4.say('yes');
    ok('"yes" → send', s === 'inv-send', s);
    s = await b4.pick('send:none');
    ok('made, not sent', s === 'inv-done' && /INV\//.test(await b4.bot.locator('[data-slot="proforma-invoiced"]').last().innerText()), s);
  }
  await admin.ctx.close();

  // ── 3. Roles. ──────────────────────────────────────────────────────────────
  if (!DEMO) {
    // The admin leaves a proforma open (through the assistant's API), so a sales user's list can be seen to leave it out.
    const adm = await session('arun');
    let at = await apiTurn(adm.api, undefined, { text: 'make a proforma for apex motors' });
    for (const answer of [{ choice: 'type:b2b' }, { text: `${word} 1 nos` }, { choice: 'disc:none' }, { choice: 'more:no' }, { choice: 'review:ok' }, { choice: 'send:none' }]) {
      at = await apiTurn(adm.api, at.state, answer);
    }
    const adminOpen = at?.state?.result;
    ok('the admin has a proforma open', at?.state?.step === 'done' && !!adminOpen, at?.state?.step);
    const sales = await session('vikram');
    await sales.go('/sales/sales-orders');
    ok('a sales user has the button', await sales.page.locator('[data-slot="doc-proforma-ai"]').count() === 1);
    await sales.page.locator('[data-slot="doc-proforma-ai"]').click();
    const b3 = driver(sales.page, '[data-slot="ai-panel"]');
    await b3.pick('type:b2b');
    await b3.say('apex motors');
    await b3.say(`${word} 1 nos`);
    await b3.pick('disc:none');
    await b3.pick('more:no');
    await b3.pick('review:ok');
    s = await b3.pick('send:none');
    ok('a sales user makes one, not sent', s === 'done', s);
    const madeCard = await b3.bot.locator('[data-slot="proforma-done"]').last().innerText();
    const pi3 = madeCard.match(/PI\/[\w-]+\/\d+/)?.[0];
    const so3 = madeCard.match(/SO\/[\w-]+\/\d+/)?.[0];
    // Its invoice in the same panel; closed part way, the conversation is kept.
    await b3.pick('inv:this');
    await b3.expect('"Make the tax invoice from it now" → the invoice to check', 'inv-review');
    await b3.bot.getByRole('button', { name: 'Close' }).click();
    await sales.page.locator('[data-slot="ai-launcher"]').click();
    await b3.expect('closed part way through the invoice and opened again: still there', 'inv-review');
    await b3.pick('inv:ok');
    s = await b3.pick('send:none');
    ok('their own proforma turned into the invoice', s === 'inv-done', s);
    // The list behind fetches again: the order is invoiced, without a reload.
    const rowOf = (n) => sales.page.locator('table tbody tr', { hasText: n }).first();
    await sales.page.waitForFunction((n) => [...document.querySelectorAll('table tbody tr')].some((tr) => tr.textContent.includes(n) && /invoiced|ready/i.test(tr.textContent)), so3, { timeout: 20000 }).catch(() => {});
    ok('the Sales Orders list behind shows it invoiced, without a reload', /invoiced|ready/i.test(await rowOf(so3).innerText().catch(() => '')), (await rowOf(so3).innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160));
    await b3.bot.getByRole('button', { name: 'Close' }).click();
    await sales.page.locator('[data-slot="doc-proforma-ai"]').click();
    await b3.expect('once made and closed, the button starts a new proforma', 'type');
    // Another one, for the list of their own.
    await b3.pick('type:b2b');
    await b3.say('apex motors');
    await b3.say(`${word} 1 nos`);
    await b3.pick('disc:none');
    await b3.pick('more:no');
    await b3.pick('review:ok');
    s = await b3.pick('send:none');
    const pi3b = (await b3.bot.locator('[data-slot="proforma-done"]').last().innerText()).match(/PI\/[\w-]+\/\d+/)?.[0];
    ok('a second one made', s === 'done' && !!pi3b, pi3b);
    await b3.bot.getByRole('button', { name: 'Close' }).click();
    ok('a sales user may invoice a proforma', await sales.page.locator('[data-slot="doc-proforma-invoice-ai"]').count() === 1);
    await sales.page.locator('[data-slot="doc-proforma-invoice-ai"]').click();
    await b3.expect('→ their open proformas', 'inv-pick');
    const theirs = await b3.options('pi:');
    // Vikram sees only his own records (own-records): his proforma, not the admin's.
    // (PI numbers run per branch, so another branch's PI/26-27/0002 can share the number: counted, not matched by text.
    // Whose records are whose is proven in scripts/tests/proforma-bot.test.ts.)
    ok('only their own open proforma is offered: not the admin\'s, nor theirs invoiced already', theirs.length === 1 && theirs[0].text.includes(pi3b) && !theirs.some((o) => o.id === `pi:${adminOpen?.salesOrderId}`), theirs.map((o) => `${o.id} ${o.text.split('\n')[0]}`).join(', '));
    await b3.pick(theirs.find((o) => o.text.includes(pi3b)).id);
    await b3.pick('inv:ok');
    s = await b3.pick('send:none');
    ok('a sales user turns their proforma into the invoice', s === 'inv-done', s);
    await sales.ctx.close();

    // Suresh is staff on the book's custom Storekeeper role, which has no Sales at all: for this
    // check he is on the plain staff role (Sales: view and create), and is put back after.
    const suresh = (await adm.api('GET', '/api/settings/users')).body.users.find((u) => u.email === 'suresh@raceautospares.in');
    const plain = await adm.api('POST', '/api/settings/users', { action: 'update', id: suresh.id, role: 'staff', customRoleId: null });
    ok('a staff user, on the plain staff role for this check', plain.status === 200, String(plain.status));
    try {
      const staff = await session('suresh');
      await staff.go('/sales/sales-orders');
      ok('a staff user may make proformas', await staff.page.locator('[data-slot="doc-proforma-ai"]').count() === 1);
      ok('but has no invoice button (no right to edit sales)', await staff.page.locator('[data-slot="doc-proforma-invoice-ai"]').count() === 0);
      const asked = (await staff.api('POST', '/api/ai/proforma', { answer: { text: `convert ${pi3} to invoice` } })).body;
      ok('asked by typing, told why, and left at question 1', asked?.state?.step === 'type' && asked.messages.some((m) => m.tone === 'warn' && /needs the right to edit sales/.test(m.text)), asked?.messages?.[0]?.text?.slice(0, 120));
      await staff.ctx.close();
    } finally {
      const back = await adm.api('POST', '/api/settings/users', { action: 'update', id: suresh.id, role: suresh.role, customRoleId: suresh.customRoleId });
      ok('and put back on their own role', back.status === 200, String(back.status));
      await adm.ctx.close();
    }

    const viewer = await session('deepa');
    await viewer.go('/sales/sales-orders');
    ok('a viewer has no button', await viewer.page.locator('[data-slot="doc-proforma-ai"]').count() === 0 && await viewer.page.locator('[data-slot="doc-proforma-invoice-ai"]').count() === 0);
    const refused = await viewer.api('POST', '/api/ai/proforma', {});
    ok('and the API refuses a viewer', refused.status === 403, String(refused.status));
    await viewer.ctx.close();
  }
} catch (err) {
  ok('the run finished', false, String(err?.stack ?? err).slice(0, 600));
}

ok('no page errors, no server errors', errors.length === 0, errors.slice(0, 6).join(' | '));
await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
