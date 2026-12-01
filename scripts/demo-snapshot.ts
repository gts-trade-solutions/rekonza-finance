// Records the demo book for the online demo (lib/demo-snapshot.ts).
//
// Opens the demo book through its own door on a running copy, visits every
// screen, clicks every tab, follows links into records, and keeps each /api
// reply under public/demo-snapshot. Every request that would write is blocked
// before it leaves the browser, so recording changes nothing in the books.
//
//   BASE=http://localhost:5001 npx tsx scripts/demo-snapshot.ts
//
// DEMO_AS_OF=YYYY-MM-DD: the book was seeded as at an earlier day (the seed
// cannot build it on the 1st of a month), so the browser is set to that day
// too, and so are the dates this script builds: the dashboard's "this month"
// and every date a screen asks for are the book's, not an empty new month. Run
// the server with the same day as its clock.
//
// Record the assistant's lookups alongside it (scripts/demo-ai-snapshot.ts),
// so the AI on the online demo quotes the figures the screens show.

import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from 'playwright';
import { snapshotQuery, SNAPSHOT_DIR, type SnapshotManifest } from '../lib/demo-snapshot';

/**
 * Moves the clock by whole days, keeping the time of day: the same script in
 * Node and in the page. A plain function, not a subclass, so that UTC, parse
 * and now are its own (a framework that copies Date's own properties keeps them).
 */
const shiftScript = (off: number) => `(() => {
  const Real = Date;
  function Shifted(...a) {
    if (!new.target) return new Real(Real.now() + ${off}).toString();
    const d = a.length === 0 ? new Real(Real.now() + ${off}) : new Real(...a);
    if (new.target !== Shifted) Object.setPrototypeOf(d, new.target.prototype);
    return d;
  }
  Shifted.prototype = Real.prototype;
  Object.defineProperties(Shifted, {
    now: { value: () => Real.now() + ${off}, writable: true, configurable: true },
    UTC: { value: Real.UTC, writable: true, configurable: true },
    parse: { value: Real.parse, writable: true, configurable: true },
  });
  globalThis.Date = Shifted;
})();`;

/** DEMO_AS_OF (above): how far back the book's day is, set before any date below is built. */
const DAY_SHIFT = (() => {
  const asOf = process.env.DEMO_AS_OF;
  if (!asOf) return 0;
  const now = new Date();
  const shift = Date.parse(`${asOf}T00:00:00Z`) - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (shift > 0) throw new Error(`DEMO_AS_OF ${asOf} is after today`);
  return shift;
})();
if (DAY_SHIFT) new Function(shiftScript(DAY_SHIFT))();

const BASE = (process.env.BASE || 'http://localhost:5001').replace(/\/$/, '');
const OUT = path.join(process.cwd(), 'public', SNAPSHOT_DIR);
/** How many records of one kind to open (invoices, bills, …). */
const PER_KIND = Number(process.env.PER_KIND) || 80;

const EXT: Record<string, string> = {
  'application/json': 'json',
  'text/csv': 'csv',
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/svg+xml': 'svg',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

// ── The screens ─────────────────────────────────────────────────────────────

function pages(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      // A route group, (app), adds nothing to the address.
      out.push(...pages(full, /^\(.*\)$/.test(name) ? prefix : `${prefix}/${name}`));
    } else if (name === 'page.tsx') {
      out.push(prefix || '/');
    }
  }
  return out;
}

const routes = [...pages(path.join('app', '(app)')), ...pages(path.join('app', 'portal'), '/portal')];
const fixed = routes.filter((r) => !r.includes('['));
// A record's screen; /sales/invoices/new is a form, not invoice "new".
const kinds = routes
  .filter((r) => r.includes('['))
  .map((r) => ({ route: r, re: new RegExp(`^${r.replace(/\[[^\]]+\]/g, '(?!new(?:/|$))[^/]+')}$`) }));

/** Lists whose records open in a dialog, and the reply each dialog asks for. */
const DIALOGS = [
  { list: '/api/exceptions?view=active', detail: '/api/exceptions/[id]' },
  { list: '/api/exceptions?view=closed', detail: '/api/exceptions/[id]' },
  // A customer's record: the Income chart's other periods and basis, the
  // attachments behind the paperclip, and More → Configure Customer Portal.
  ...['this_fy', 'prev_fy', 'last_12', 'last_6'].flatMap((period) => ['accrual', 'cash'].map((basis) => ({
    list: '/api/contacts?kind=customer&limit=500', detail: `/api/contacts/[id]/activity?view=income&side=customer&period=${period}&basis=${basis}`,
  }))),
  // The Statement tab's Filter By: Outstanding (its dates match any period, as a report's do).
  { list: '/api/contacts?kind=customer&limit=500', detail: `/api/contacts/[id]/statement?side=customer&from=${new Date().toISOString().slice(0, 8)}01&to=${new Date().toISOString().slice(0, 10)}&filter=outstanding` },
  { list: '/api/contacts?kind=customer&limit=500', detail: '/api/files?targetType=contact&targetId=[id]' },
  { list: '/api/contacts?kind=customer&limit=500', detail: '/api/portal-access?contactId=[id]&side=customer' },
  // A vendor's record, the same.
  ...['this_fy', 'prev_fy', 'last_12', 'last_6'].flatMap((period) => ['accrual', 'cash'].map((basis) => ({
    list: '/api/contacts?kind=vendor', detail: `/api/contacts/[id]/activity?view=income&side=vendor&period=${period}&basis=${basis}`,
  }))),
  { list: '/api/contacts?kind=vendor', detail: `/api/contacts/[id]/statement?side=vendor&from=${new Date().toISOString().slice(0, 8)}01&to=${new Date().toISOString().slice(0, 10)}&filter=outstanding` },
  { list: '/api/contacts?kind=vendor', detail: '/api/files?targetType=contact&targetId=[id]' },
  { list: '/api/contacts?kind=vendor', detail: '/api/portal-access?contactId=[id]&side=vendor' },
  // Banking: an account's Edit form, and a transaction rule's.
  { list: '/api/banking/accounts?status=all', detail: '/api/banking/accounts/[id]' },
  { list: '/api/banking/rules', detail: '/api/banking/rules/[id]' },
  // Banking: a bank line's panel — Match Transactions (best and possible
  // matches), Categorize Manually, and what a matched line is matched to.
  { list: '/api/banking/transactions?status=all&limit=500', detail: '/api/banking/transactions/[id]' },
  // Edit, from a row's ⋯ or a record's toolbar: each document as saved, which the edit window opens with.
  ...(['estimate', 'sales-order', 'challan', 'credit-note'] as const).map((k) => ({ list: `/api/sales-documents?kind=${k}`, detail: `/api/sales-documents/${k}/[id]` })),
  { list: '/api/expenses?limit=500', detail: '/api/expenses/[id]' },
  // Purchases: a vendor credit's and a goods receipt's Edit window (a bill's opens on its own page).
  { list: '/api/purchase-documents?kind=vendor-credit', detail: '/api/vendor-credits/[id]' },
  { list: '/api/goods-receipts', detail: '/api/goods-receipts/[id]' },
  // Fixed Assets: an asset's window (History, Details, Verify & dispose), opened from a register row.
  { list: '/api/fixed-assets?view=register', detail: '/api/fixed-assets?view=asset&id=[id]' },
  // Its Verify & dispose tab: the sale advice and the preview for each way out (a typed amount or date still matches).
  { list: '/api/fixed-assets?view=register', detail: `/api/fixed-assets?view=sale-advice&id=[id]&date=${new Date().toISOString().slice(0, 10)}` },
  ...['invoice', 'bank', 'none'].map((via) => ({
    list: '/api/fixed-assets?view=register',
    detail: `/api/fixed-assets?view=disposal-preview&id=[id]&date=${new Date().toISOString().slice(0, 10)}&salePaise=0&via=${via}`,
  })),
];

/**
 * Zoho's bank account pages (/banking/transactions?account_id=…): each account's
 * tabs, visited, and the replies its pills, its All Transactions ▾ views, its
 * Dashboard periods and its Multi-Select & Match ask for, fetched as they would be.
 */
const BANK_PAGES = ['Status.Uncategorized', 'Status.All', 'Status.Excluded', 'Dashboard'];
const BANK_REPLIES = [
  '/api/banking/accounts/[id]',
  '/api/banking/transactions?bankAccountId=[id]&status=unmatched&limit=500',
  '/api/banking/transactions?bankAccountId=[id]&status=unmatched&view=best&limit=500',
  '/api/banking/transactions?bankAccountId=[id]&status=unmatched&view=recognized&limit=500',
  // Excluded's two pills (migration 125): kept out by a person, or automatically as a duplicate.
  '/api/banking/transactions?bankAccountId=[id]&status=excluded&view=manually_excluded&limit=500',
  '/api/banking/transactions?bankAccountId=[id]&status=excluded&view=auto_excluded&limit=500',
  // The strip above the account: its address for emailed statements.
  '/api/banking/inbound?accountId=[id]',
  '/api/banking/accounts/[id]/books',
  '/api/banking/accounts/[id]/books?direction=in',
  '/api/banking/accounts/[id]/books?direction=out',
  '/api/banking/overview?account=[id]&period=30d&status=active',
  '/api/banking/overview?account=[id]&period=12m&status=active',
  '/api/banking/overview?account=[id]&period=30d',
  '/api/banking/overview?account=[id]&period=12m',
  '/api/banking/accounts/[id]/candidates?direction=in',
  '/api/banking/accounts/[id]/candidates?direction=out',
];

/** Edit screens reached by an address with ?edit=: each payment's, opened as its Edit button opens it. */
const EDIT_PAGES = [
  { api: '/api/payments?kind=received&limit=500', screen: '/sales/payments/new?edit=[id]' },
  { api: '/api/payments?kind=made&limit=500', screen: '/purchases/payments/new?edit=[id]' },
];

/**
 * Replies a screen asks for only when a button is pressed — an export, the
 * documents behind a GSTR-3B figure — fetched once at the end so the demo can
 * answer them too. `{lastMonth}` is the month before the recording.
 */
const ON_DEMAND = [
  '/api/export?module=all',
  // Banking → More → Auto-upload bank statements from email; Preferences; Payments Received ⋯ → Online Payments.
  '/api/banking/inbound',
  '/api/banking/preferences',
  '/api/payment-links?list=1',
  ...['contacts', 'items', 'accounts', 'invoices', 'bills', 'journals', 'journal-lines', 'credit-notes', 'estimates', 'sales-orders',
    'purchase-orders', 'expenses', 'payments-received', 'payments-made', 'vendor-credits', 'bank-transactions'].map((m) => `/api/export?module=${m}`),
  ...['3.1a', '3.1b', '3.1c', '3.1d', '3.1e', '3.1.1i', '3.1.1ii', '4A1', '4A2', '4A3', '4A4', '4A5', '4B1', '4B2', '4D1', '4D2', '5gst', '5nongst', '3.2']
    .map((row) => `/api/gst?view=gstr3b-docs&ret={lastMonth}&row=${encodeURIComponent(row)}`),
  '/api/gst?view=gstr3b-file&ret={lastMonth}',
  '/api/documents/targets',
  // An asset's Verify & dispose tab: the disposal approval rule.
  '/api/fixed-assets?view=approval',
  // The HSN/SAC box searches the GST master as one types: the codes a visitor is likely to try.
  ...['9983', '998311', '998314', '9954', '8708', '87083000', '4011', '8714'].flatMap((q) =>
    ['all', 'goods', 'service'].map((kind) => `/api/hsn-codes/search?q=${q}&kind=${kind}&limit=40`)),
  '/api/documents/targets?type=bill&q=',
  // Items' ⋯ → HSN/SAC Update History and Validate HSN/SAC, and the custom views behind "New View".
  '/api/items/hsn-history',
  '/api/hsn-codes?activeOnly=true',
  '/api/saved-views?list=items',
  '/api/saved-views?list=customers',
  '/api/saved-views?list=vendors',
  // Zoho's module Preferences: read by every new quote, order, challan and credit note, and by their Preferences pages.
  ...['estimate', 'sales_order', 'invoice', 'challan', 'credit_note'].map((t) => `/api/settings/document-preferences?type=${t}`),
  // The Banking Overview's period, scope and Active/Inactive/All Accounts menus.
  ...['30d', '12m'].flatMap((period) => ['active', 'inactive', 'all'].map((status) => `/api/banking/overview?period=${period}&status=${status}`)),
  '/api/banking/accounts?status=all',
  '/api/banking/accounts?status=inactive',
];

/** Lists whose records open from a row, and the screen each record opens on. */
const ROWS = [
  { api: '/api/contacts?kind=customer&limit=500', screen: '/sales/customers/[id]' },
  { api: '/api/contacts?kind=vendor&archived=true', screen: '/purchases/vendors/[id]' },
  { api: '/api/invoices?limit=500', screen: '/sales/invoices/[id]' },
  { api: '/api/bills?limit=500', screen: '/purchases/bills/[id]' },
  // Inactive ones too, as the item list's "All Items" shows them.
  { api: '/api/items?archived=true', screen: '/sales/items/[id]' },
  // Quotes, sales orders, challans and credit notes open beside their list as
  // Zoho's do (2026-11-23); their Edit forms are the record's sub-page.
  ...(['estimates', 'sales-orders', 'challans', 'credit-notes'] as const).map((p, i) => ({
    api: `/api/sales-documents?kind=${(['estimate', 'sales-order', 'challan', 'credit-note'] as const)[i]}&limit=500`, screen: `/sales/${p}/[id]`,
  })),
  // Printed copies, opened from a row's "⋯" menu, which leaves no link on the page to follow.
  ...['estimate', 'sales-order', 'challan', 'credit-note', 'retainer'].map((k) => ({ api: `/api/sales-documents?kind=${k}`, screen: `/print/${k}/[id]` })),
  ...['purchase-order', 'vendor-credit'].map((k) => ({ api: `/api/purchase-documents?kind=${k}`, screen: `/print/${k}/[id]` })),
  { api: '/api/payments?kind=received&limit=500', screen: '/print/payment-received/[id]' },
  // A payment received opens beside its list (Zoho's split view), with its receipt.
  { api: '/api/payments?kind=received&limit=500', screen: '/sales/payments/[id]' },
  // A service (retainer) invoice opens beside its list; its Edit page is recorded beneath it.
  { api: '/api/sales-documents?kind=retainer', screen: '/sales/retainers/[id]' },
  // A recurring invoice profile opens beside its list; its Edit page is recorded beneath it.
  { api: '/api/recurring-invoices', screen: '/sales/recurring/[id]' },
  { api: '/api/payments?kind=made&limit=500', screen: '/print/payment-made/[id]' },
];

/** Printed copies of each kind recorded at most; they share one route, so they are counted by kind. */
const PRINT_PER_KIND = 12;

// ── The recording ───────────────────────────────────────────────────────────

const replies = new Map<string, Map<string, string>>(); // path → query → file
const bodies = new Map<string, Buffer>(); // file → body
const blocked = new Set<string>();
const failed = new Set<string>();
const pending: Promise<void>[] = [];
let current = '/login';

async function keep(res: import('playwright').Response) {
  const url = new URL(res.url());
  if (res.status() !== 200) {
    failed.add(`${res.status()} ${url.pathname} (on ${current})`);
    return;
  }
  const type = (res.headers()['content-type'] || '').split(';')[0].trim();
  const ext = EXT[type];
  if (!ext) return;
  let body = await res.body().catch(() => null);
  if (!body) return;
  // The banner that says saving is off reads this flag; the real server never sends it.
  if (url.pathname === '/api/auth/me') body = Buffer.from(JSON.stringify({ ...JSON.parse(body.toString('utf8')), demoSnapshot: true }));
  const file = `${createHash('sha256').update(body).digest('hex').slice(0, 20)}.${ext}`;
  bodies.set(file, body);
  const byQuery = replies.get(url.pathname) ?? new Map<string, string>();
  byQuery.set(snapshotQuery(url.searchParams), file);
  replies.set(url.pathname, byQuery);
}

async function settle(page: Page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(400);
}

async function visit(page: Page, route: string) {
  current = route;
  try {
    await page.goto(BASE + route, { waitUntil: 'networkidle', timeout: 120_000 });
  } catch {
    await settle(page);
  }
  await page.waitForTimeout(600);
  // Each tab, in turn; one that leads to another address is followed back.
  const tabs = await page.getByRole('tab').count();
  for (let i = 0; i < tabs; i++) {
    try {
      const tab = page.getByRole('tab').nth(i);
      if (!(await tab.isVisible()) || (await tab.getAttribute('aria-selected')) === 'true') continue;
      await tab.click({ timeout: 3_000 });
      await settle(page);
      if (new URL(page.url()).pathname !== route.split('?')[0]) {
        await page.goto(BASE + route, { waitUntil: 'networkidle', timeout: 60_000 }).catch(() => {});
      }
    } catch {
      /* a tab that cannot be clicked has nothing to record */
    }
  }
  // A list's views (Zoho's title menu, "All Invoices ▾"): each one asks the
  // server for its own rows (?status=paid…), so each is chosen in turn.
  const picker = page.locator('[data-slot="view-picker"]');
  if (await picker.count().catch(() => 0)) {
    try {
      await picker.first().click({ timeout: 3_000 });
      // The menu opens with its search box first: wait for the views themselves.
      await page.locator('[data-slot="table-tab"]').first().waitFor({ state: 'visible', timeout: 5_000 });
      const views = await page.locator('[data-slot="table-tab"]').evaluateAll((els) => [...new Set(els.map((e) => e.getAttribute('data-tab') || ''))]);
      // A menu fading out is still in the page: wait until it has gone before opening the next.
      const closed = () => page.waitForFunction(() => !document.querySelector('[data-slot="table-tab"]'), null, { timeout: 5_000 }).catch(() => {});
      await page.keyboard.press('Escape');
      await closed();
      for (const v of views.slice(1)) {
        await picker.first().click({ timeout: 3_000 });
        await page.locator(`[data-slot="table-tab"][data-tab="${v}"]`).first().click({ timeout: 3_000 });
        await closed();
        await settle(page);
      }
    } catch {
      /* a menu that cannot be opened has nothing more to record */
    }
  }
  // A statement's cash basis (Zoho's "Report basis"): the same screen once more, counted when paid.
  const basis = page.locator('[data-slot="report-basis"]');
  if (await basis.count().catch(() => 0)) {
    await basis.first().selectOption('cash').catch(() => {});
    await settle(page);
  }
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  // As text, not a function: the TypeScript runner may wrap a function in helpers the page does not have.
  if (DAY_SHIFT) await context.addInitScript({ content: shiftScript(DAY_SHIFT) });
  const page = await context.newPage();

  await page.route(`${BASE}/api/**`, (r) => {
    const req = r.request();
    const p = new URL(req.url()).pathname;
    if (req.method() === 'GET' || p === '/api/auth/demo' || p === '/api/auth/logout') return r.continue();
    blocked.add(`${req.method()} ${p} (on ${current})`);
    return r.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Blocked while recording.', code: 'recording' }) });
  });
  page.on('response', (res) => {
    const url = new URL(res.url());
    if (`${url.protocol}//${url.host}` === BASE && url.pathname.startsWith('/api/') && res.request().method() === 'GET') {
      pending.push(keep(res).catch(() => {}));
    }
  });

  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle', timeout: 120_000 });
  const opened = await page.evaluate(async () => {
    const r = await fetch('/api/auth/demo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'admin' }) });
    return r.status;
  });
  if (opened !== 200) throw new Error(`The demo book did not open (${opened}). Is it seeded? npm run db:seed`);

  // Screens reached by an address with a query, not by a tab button: Zoho's
  // settings open one setting per ?tab=, and Home's Software Checklist tab
  // loads the board only when it is open.
  const SETTINGS_TABS = ['org', 'statutory', 'users', 'numbering', 'custom-fields', 'workflows', 'tags', 'integrations', 'backups', 'policies', 'controls', 'health', 'sign-ins', 'privacy', 'developer'];
  const queue = [...fixed, '/dashboard?tab=checklist', ...SETTINGS_TABS.map((t) => `/settings?tab=${t}`)];
  const queued = new Set(queue);
  const perKind = new Map<string, number>();
  const enqueue = (p: string) => {
    if (queued.has(p)) return;
    const k = kinds.find((x) => x.re.test(p));
    if (!k) return;
    const printed = k.route === '/print/[kind]/[id]';
    const key = printed ? p.split('/').slice(0, 3).join('/') : k.route;
    const n = perKind.get(key) ?? 0;
    if (n >= (printed ? PRINT_PER_KIND : PER_KIND)) return;
    perKind.set(key, n + 1);
    queued.add(p);
    queue.push(p);
  };
  // Every row of these lists, since a row opened by clicking it leaves no link to follow.
  for (const { api, screen } of ROWS) {
    const res = await page.request.get(BASE + api);
    const body = res.ok() ? await res.json() : null;
    const rows = Array.isArray(body) ? body : (Object.values(body ?? {}).find(Array.isArray) as { id: string }[] | undefined);
    for (const row of rows ?? []) enqueue(screen.replace('[id]', String(row.id)));
  }
  // Each bank account's page, on each of its tabs.
  {
    const res = await page.request.get(`${BASE}/api/banking/accounts?status=all`);
    const body = res.ok() ? await res.json() as { accounts: { id: string }[] } : { accounts: [] };
    for (const a of body.accounts) {
      for (const f of BANK_PAGES) {
        const p = `/banking/transactions?account_id=${a.id}&filter_by=${f}`;
        if (!queued.has(p)) { queued.add(p); queue.push(p); }
      }
    }
  }
  // A payment's edit screen asks for its customer's or vendor's open documents too: visit each.
  for (const { api, screen } of EDIT_PAGES) {
    const res = await page.request.get(BASE + api);
    const body = res.ok() ? await res.json() : null;
    const rows = Array.isArray(body) ? body : (Object.values(body ?? {}).find(Array.isArray) as { id: string }[] | undefined);
    for (const row of (rows ?? []).slice(0, PER_KIND)) {
      const p = screen.replace('[id]', String(row.id));
      if (!queued.has(p)) { queued.add(p); queue.push(p); }
    }
  }
  const started = Date.now();
  for (let i = 0; i < queue.length; i++) {
    const route = queue[i];
    await visit(page, route);
    console.log(`${String(i + 1).padStart(4)}/${queue.length}  ${route}`);

    // Records this screen links to, and the screens beneath a record (its print view, say).
    const hrefs = await page.$$eval('a[href^="/"]', (as) => as.map((a) => a.getAttribute('href') || '')).catch(() => [] as string[]);
    // A fixed screen (/portal/login) is not a record, even where it looks like one (/portal/[token]).
    const kind = fixed.includes(route) ? undefined : kinds.find((k) => k.re.test(route));
    if (kind) {
      for (const sub of kinds) if (sub.route.startsWith(`${kind.route}/`)) hrefs.push(route + sub.route.slice(kind.route.length));
    }
    for (const href of hrefs) enqueue(href.split(/[?#]/)[0]);
  }

  // Records that open in a dialog, not on a page of their own: fetched from the
  // page as the dialog would, so the replies are recorded like any other.
  for (const { list, detail } of DIALOGS) {
    const ids = await page.evaluate(async (url) => {
      const r = await fetch(url);
      if (!r.ok) return [] as string[];
      const body = await r.json();
      const rows = Array.isArray(body) ? body : Object.values(body).find(Array.isArray) ?? [];
      return (rows as { id: string }[]).map((x) => String(x.id));
    }, list).catch(() => [] as string[]);
    for (const id of ids.slice(0, PER_KIND)) {
      await page.evaluate((url) => fetch(url).then((r) => r.text()), detail.replace('[id]', id)).catch(() => {});
    }
  }

  // What each bank account's pills, views and Multi-Select & Match ask for.
  const bankIds = await page.evaluate(async () => {
    const r = await fetch('/api/banking/accounts?status=all');
    return r.ok ? ((await r.json()) as { accounts: { id: string }[] }).accounts.map((a) => a.id) : [];
  }).catch(() => [] as string[]);
  for (const id of bankIds) {
    for (const u of BANK_REPLIES) await page.evaluate((x) => fetch(x).then((r) => r.text()), u.replace(/\[id\]/g, id)).catch(() => {});
  }

  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  const lastMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  for (const url of ON_DEMAND) {
    await page.evaluate((u) => fetch(u).then((r) => r.text()), url.replace('{lastMonth}', lastMonth)).catch(() => {});
  }

  await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST' })).catch(() => {});
  await Promise.all(pending);
  await browser.close();

  // ── Write it out ────────────────────────────────────────────────────────────

  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  let bytes = 0;
  for (const [file, body] of bodies) {
    // Only the files some reply still points at.
    if (![...replies.values()].some((m) => [...m.values()].includes(file))) continue;
    writeFileSync(path.join(OUT, file), body);
    bytes += body.length;
  }
  const manifest: SnapshotManifest = {
    recordedAt: new Date().toISOString(),
    routes: Object.fromEntries([...replies].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, m]) => [p, [...m]])),
  };
  writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest));

  console.log(`\n${queue.length} screens in ${Math.round((Date.now() - started) / 1000)}s`);
  console.log(`${replies.size} API paths, ${[...replies.values()].reduce((n, m) => n + m.size, 0)} replies, ${new Set([...replies.values()].flatMap((m) => [...m.values()])).size} files, ${(bytes / 1e6).toFixed(1)} MB`);
  for (const k of kinds) console.log(`  ${k.route}: ${perKind.get(k.route) ?? 0} opened`);
  if (blocked.size) console.log(`\nWrites blocked:\n  ${[...blocked].join('\n  ')}`);
  if (failed.size) console.log(`\nNot recorded (not 200):\n  ${[...failed].join('\n  ')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
