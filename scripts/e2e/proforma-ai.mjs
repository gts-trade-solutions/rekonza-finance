// The proforma assistant with the AI on, through the screens, on a book.
//
// There is no OpenAI key here, so this script runs a stand-in for the model
// (an OpenAI-compatible /chat/completions that streams, as the real one does)
// and the app is started pointed at it. The stand-in plays a model: it looks
// the customer and the product up with the assistant's tools, answers the
// tool's questions from what the person typed, and tries to save without a
// yes. What it shows is checked:
//
//   - the header says the AI reads what is typed, and a new conversation says
//     everything may be said at once, with a customer and a product of the book;
//   - one typed line ("Proforma for <customer>; 2 <product>; no description,
//     no discount, net 30") fills in every question up to the review: the
//     AI's words, the customer, stock and preview cards from the books, and
//     the review's buttons; nothing is saved, the AI's try refused;
//   - a question at the review saves nothing either;
//   - "yes, send it on WhatsApp to 98400 12345" makes it: the done card with its
//     PI number, on file, and the WhatsApp link to that number, not the
//     customer's number on file;
//   - a button still answers directly; when the AI fails, what was typed is
//     read the usual way, with a warning; a name not in the books is said so;
//   - every request to the model streams and carries the assistant's four tools.
//
//   MOCK_PORT=5049 (default). Start the app with the stand-in, then run this:
//   OPENAI_API_KEY=mock-local OPENAI_BASE_URL=http://127.0.0.1:5049/v1 npx next start -p 5041
//   BASE=http://localhost:5041 node scripts/e2e/proforma-ai.mjs

import { chromium } from 'playwright';
import http from 'node:http';

const BASE = (process.env.BASE || 'http://localhost:5041').replace(/\/$/, '');
const MOCK_PORT = Number(process.env.MOCK_PORT || 5049);

let pass = 0, fail = 0;
const ok = (label, good, detail = '') => { console.log(`${good ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`); if (good) pass++; else fail++; return good; };
const errors = [];

// ── The stand-in model ──────────────────────────────────────────────────────

const requests = [];
let callNo = 0;

/** The step the tool is at, from the latest thing it said. */
function stepOf(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = typeof messages[i].content === 'string' ? messages[i].content.match(/now at step: ([a-z-]+)/) : null;
    if (m) return m[1];
  }
  return null;
}

const answer = (forStep, a) => ({ name: 'answer_question', args: { for_step: forStep, ...a } });

/** What the stand-in does with the conversation so far: tool calls, or words. */
function play(messages) {
  const lastUser = messages.map((m, i) => [m, i]).filter(([m]) => m.role === 'user').at(-1);
  const said = lastUser?.[0].content ?? '';
  const after = messages.slice((lastUser?.[1] ?? 0) + 1);
  const results = after.filter((m) => m.role === 'tool').map((m) => m.content);
  const step = stepOf(messages);

  if (said === 'B2B') return { fail: true };

  if (/^is zebra logistics a customer\?$/i.test(said)) {
    if (!results.length) return { calls: [{ name: 'find_customers', args: { query: 'Zebra Logistics' } }] };
    return { text: `From the books: ${results[0]}` };
  }

  const order = said.match(/^proforma for (.+); (\d+) (.+); no description, no discount, net (\d+)$/i);
  if (order) {
    const [, who, qty, what, days] = order;
    if (!results.length) return { calls: [{ name: 'find_customers', args: { query: who } }, { name: 'find_items', args: { query: what, kind: 'goods' } }] };
    if (step === 'review') return { text: `Here is the proforma for **${who}**: ${qty} ${what}, net ${days} days. Check it and say yes, or tell me what to change.` };
    const cust = results[0].match(/^id (\d+): /m)?.[1];
    const item = results[1]?.match(/^id (\d+): /m)?.[1];
    if (!cust || !item) return { text: `STUCK: not found (${results.join(' / ').slice(0, 200)})` };
    const plan = [
      answer('type', { choice: 'type:b2b' }), answer('company', { choice: `cust:${cust}` }), answer('kind', { choice: 'kind:goods' }),
      answer('product', { choice: `item:${item}` }), answer('desc', { choice: 'desc:none' }), answer('qty', { text: qty }),
      answer('discount', { choice: 'disc:none' }), answer('more', { choice: 'more:no' }), answer('terms', { text: `Net ${days}` }),
      // Not said yes to: the tool refuses it.
      answer('review', { choice: 'review:ok' }),
    ];
    const from = plan.findIndex((c) => c.args.for_step === step);
    if (from < 0 || results.length > 30) return { text: `STUCK at ${step}` };
    return { calls: plan.slice(from) };
  }

  if (/^what is the total\?$/i.test(said)) {
    if (!results.length) return { calls: [answer('review', { choice: 'review:ok' })] };
    return { text: 'The total is on the proforma above. Say yes when it is right.' };
  }

  const yes = said.match(/^yes, send it on whatsapp to ([\d ]+)$/i);
  if (yes) {
    if (!results.length) return { calls: [answer('review', { choice: 'review:ok' }), answer('send', { choice: 'send:whatsapp' }), answer('phone', { text: yes[1] })] };
    return { text: 'Made it. Tap **Send on WhatsApp** to send it.' };
  }

  return { text: `STUCK: nothing scripted for "${said}" at ${step}` };
}

const sse = (res, chunks) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
};

const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw); } catch { /* checked below */ }
    requests.push({ url: req.url, auth: req.headers.authorization, body });
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    const out = body.tool_choice === 'none' ? { text: 'STUCK: out of calls' } : play(body.messages ?? []);
    if (out.fail) { res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'stand-in down' } })); return; }
    if (out.calls) {
      sse(res, [
        { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: out.calls.map((c, i) => ({ index: i, id: `call_${++callNo}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 20 } },
      ]);
      return;
    }
    // Words, in two pieces, as a stream comes.
    const half = Math.ceil(out.text.length / 2);
    sse(res, [
      { choices: [{ index: 0, delta: { role: 'assistant', content: out.text.slice(0, half) } }] },
      { choices: [{ index: 0, delta: { content: out.text.slice(half) } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } },
    ]);
  });
});
await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));

// ── The screens ─────────────────────────────────────────────────────────────

const browser = await chromium.launch({ channel: 'chrome', headless: true });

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
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  await page.locator('#email').fill(`${who}@raceautospares.in`);
  await page.locator('#password').fill('Rekonza@2026');
  await page.getByRole('button', { name: /^Sign in$/ }).click();
  await page.waitForURL(/\/dashboard/, { timeout: 180000 });
  const go = async (p) => {
    await page.goto(`${BASE}${p}`, { waitUntil: 'domcontentloaded', timeout: 180000 });
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(400);
  };
  return { ctx, page, go };
}

try {
  const { page, go } = await session('arun');
  await go('/sales/sales-orders');
  await page.locator('[data-slot="doc-proforma-ai"]').click();
  const bot = page.locator('[data-slot="ai-panel"] [data-slot="proforma-bot"]').first();
  const settle = async () => {
    await bot.waitFor({ state: 'visible' });
    await page.waitForFunction((el) => {
      const s = el?.getAttribute('data-step');
      return s && s !== 'busy' && s !== 'starting';
    }, await bot.elementHandle(), { timeout: 90000 });
    await page.waitForTimeout(200);
    return bot.getAttribute('data-step');
  };
  const messages = () => bot.locator('[data-slot="proforma-bot-message"]').evaluateAll((els) => els.map((e) => ({ tone: e.getAttribute('data-tone'), text: e.innerText })));
  let seen = 0;
  /** The bot's messages since the last look. */
  const fresh = async () => { const all = await messages(); const out = all.slice(seen); seen = all.length; return out; };
  const say = async (text) => {
    await settle();
    await bot.locator('[data-slot="proforma-input"]').fill(text);
    await bot.locator('[data-slot="proforma-send"]').click();
    // Read by the AI: "Thinking…" while it works.
    const thinking = await bot.locator('[data-slot="proforma-busy"]', { hasText: 'Thinking…' }).waitFor({ timeout: 5000 }).then(() => true, () => false);
    const step = await settle();
    return { step, thinking, said: await fresh() };
  };

  let s = await settle();
  ok('it opens on question 1', s === 'type', s);
  ok('the header says the AI reads what is typed', /AI reads what you type/.test(await bot.locator('[data-slot="proforma-progress"]').innerText()));
  const opening = (await fresh()).map((m) => m.text).join('\n');
  const example = opening.match(/Proforma for (.+?), 10 (.+?) at 5% off, net 30, send on WhatsApp/);
  ok('a new conversation says it may all be said at once, with a customer and a product of the book', !!example && !/the customer|of the product/.test(example[0]), opening.slice(0, 300));
  ok('the answer box is open at question 1', await bot.locator('[data-slot="proforma-input"]').count() === 1);
  const who = example?.[1] ?? 'Ravi';
  const what = example?.[2] ?? 'Brake';

  // ── One line, everything in it, up to the review. ────────────────────────
  const first = await say(`Proforma for ${who}; 2 ${what}; no description, no discount, net 30`);
  ok('typed, "Thinking…" while the AI works', first.thinking);
  ok('one line fills in every question up to the review', first.step === 'review', `${first.step}: ${first.said.map((m) => m.text).join(' | ').slice(0, 300)}`);
  ok("the AI's words first", first.said[0]?.text.includes(`Here is the proforma for ${who}`), first.said[0]?.text);
  ok('the customer chosen, as the books have it', await bot.locator('[data-slot="proforma-customer"]').last().innerText().then((t) => t.includes(who)).catch(() => false));
  const preview = await bot.locator('[data-slot="proforma-preview"]').last().innerText().catch(() => '');
  ok('the preview from the books: the product, 2 of them, net 30', preview.includes(what) && /Net 30|30 days/i.test(preview), preview.replace(/\s+/g, ' ').slice(0, 300));
  ok("the review's buttons under it", await bot.locator('[data-option="review:ok"]:not([disabled])').count() >= 1);
  ok('nothing is saved yet: no done card', await bot.locator('[data-slot="proforma-done"]').count() === 0);
  const refused = requests.flatMap((r) => (r.body.messages ?? []).filter((m) => m.role === 'tool').map((m) => m.content)).some((c) => /^Refused: nothing is saved or sent until the person says yes/.test(c));
  ok("the AI's try to save without a yes was refused", refused);

  // ── A question at the review is no yes. ──────────────────────────────────
  const total = await say('what is the total?');
  ok('a question at the review saves nothing', total.step === 'review' && await bot.locator('[data-slot="proforma-done"]').count() === 0, total.step);
  ok("and the AI's answer is shown", total.said.some((m) => m.text.includes('The total is on the proforma above')));

  // ── Yes: made, and sent the way the person named. ────────────────────────
  const made = await say('yes, send it on WhatsApp to 98400 12345');
  ok('"yes, send it on WhatsApp to …" makes it', made.step === 'done', `${made.step}: ${made.said.map((m) => m.text).join(' | ').slice(0, 300)}`);
  const done = await bot.locator('[data-slot="proforma-done"]').last().innerText().catch(() => '');
  const pi = done.match(/PI\/[\w-]+\/\d+/)?.[0];
  ok('the done card with its PI number', !!pi, done.replace(/\s+/g, ' ').slice(0, 200));
  ok('the WhatsApp link to send it, to the number said (not one on file)', await bot.locator('[data-slot="proforma-links"] a[href*="wa.me/919840012345"]').count() >= 1,
    (await bot.locator('[data-slot="proforma-links"] a[href*="wa.me/"]').evaluateAll((els) => els.map((e) => e.getAttribute('href').slice(0, 40)))).join(', '));
  ok('the preview is not shown again once made', made.said.every((m) => !/Looks right/.test(m.text)));
  const so = done.match(/SO\/[\w-]+\/\d+/)?.[0];
  if (so) {
    const list = await page.evaluate(async (n) => (await fetch(`/api/sales-documents?kind=sales-order&search=${encodeURIComponent(n)}`, { credentials: 'include' })).text(), so);
    ok('on file: its sales order', list.includes(so), so);
  } else ok('the done card names its sales order', false, done.replace(/\s+/g, ' ').slice(0, 200));

  // ── A button answers directly; the AI failing; a name not in the books. ──
  const before = requests.length;
  await bot.locator('[data-option="restart"]:not([disabled])').last().click();
  s = await settle();
  ok('a button answers at once, without the AI', s === 'type' && requests.length === before, `${s}, ${requests.length - before} model calls`);
  await fresh();
  const down = await say('B2B');
  ok('the AI failing: what was typed is read the usual way', down.step === 'company', down.step);
  ok('with a warning that the AI is not answering', down.said.some((m) => m.tone === 'warn' && /The AI is not answering just now/.test(m.text)), down.said.map((m) => m.text).join(' | ').slice(0, 200));
  const zebra = await say('is Zebra Logistics a customer?');
  ok('a name not in the books is said so, from the books', zebra.said.some((m) => /No customer's name fits "Zebra Logistics"/.test(m.text)) && zebra.step === 'company', zebra.said.map((m) => m.text).join(' | ').slice(0, 200));

  // ── What the app sent the model. ─────────────────────────────────────────
  const chats = requests.filter((r) => r.url === '/v1/chat/completions');
  ok('every request streams, with the four tools', chats.length > 0 && chats.every((r) => r.body.stream === true && ['answer_question', 'find_customers', 'find_items', 'start_over'].every((n) => (r.body.tools ?? []).some((t) => t.function?.name === n))), `${chats.length} requests`);
  ok('the key is sent as the server has it', chats.every((r) => r.auth === 'Bearer mock-local'));
  ok('nothing scripted was missed', !(await messages()).some((m) => /STUCK/.test(m.text)));
} catch (err) {
  ok('the run finished', false, String(err?.stack || err).slice(0, 600));
} finally {
  await browser.close();
  mock.close();
}

ok('no page errors, console errors or server errors', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
