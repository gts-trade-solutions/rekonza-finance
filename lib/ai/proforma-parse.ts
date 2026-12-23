// ─────────────────────────────────────────────────────────────────────────────
// Reading what someone types to the proforma assistant.
//
// The assistant asks one question at a time, and every question has buttons,
// but people type: "ravi motor" for Ravi Motors Pvt Ltd, "10 nos", "5%",
// "₹500 off", "no discount", "yes", a GSTIN pasted with the company name in
// front of it. These readers turn that into the answer, without an AI model,
// so the assistant answers at once, costs no credits and works the same on
// the online demo. Nothing here touches the books.
//
// No server imports: the tests, the server and the browser all use it.
// ─────────────────────────────────────────────────────────────────────────────

import { GST_STATES, isValidGstin } from '../tax/gst';
import { COUNTRIES } from '../countries';
import type { InvoiceType } from './proforma-bot';

// ── Names ────────────────────────────────────────────────────────────────────

/** Words that say what kind of company it is, not which one. */
const NOISE = new Set([
  'pvt', 'private', 'ltd', 'limited', 'llp', 'co', 'company', 'inc', 'corp', 'corporation', 'the', 'ms', 'm', 's', 'and',
  'opc', 'pl', 'plc', 'enterprise', 'enterprises',
]);

/** A name as letters, digits and single spaces, without "Pvt Ltd", "M/s" and the like. */
export function normName(s: string): string {
  const words = s
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/m\/s\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  const kept = words.filter((w) => !NOISE.has(w));
  // "The Company" is still a name: keep the words when nothing else is left.
  return (kept.length ? kept : words).join(' ');
}

/** Edit distance, with a swap of two neighbouring letters counted as one edit. */
function distance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** 1 for the same text, falling towards 0 as more letters differ. */
export function similarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  return longest ? 1 - distance(a, b) / longest : 1;
}

/**
 * How well a typed name fits a name on file, from 0 to 1. The same name is 1;
 * the start of it ("ravi" for Ravi Motors) or every word typed found in it is
 * close to 1; a typo or two ("ravi motrs") still scores well.
 */
export function scoreName(typed: string, onFile: string): number {
  const q = normName(typed);
  const c = normName(onFile);
  if (!q || !c) return 0;
  if (q === c) return 1;
  const qs = q.replace(/ /g, '');
  const cs = c.replace(/ /g, '');
  if (qs === cs) return 0.99;
  let best = 0;
  if (c.startsWith(q) || cs.startsWith(qs)) best = Math.max(best, 0.9 + 0.08 * (qs.length / cs.length));
  const qt = q.split(' ');
  const ct = c.split(' ');
  const hit = (t: string) => ct.some((w) => w === t || (t.length >= 2 && w.startsWith(t)) || (t.length >= 4 && similarity(t, w) >= 0.75));
  const share = qt.filter(hit).length / qt.length;
  // Every word typed is in the name: strong, more so the more of the name it covers.
  if (share === 1) best = Math.max(best, 0.8 + 0.15 * Math.min(1, qt.length / ct.length));
  else best = Math.max(best, share * 0.7);
  best = Math.max(best, similarity(qs, cs) * 0.95);
  if (qs.length >= 3 && cs.includes(qs)) best = Math.max(best, 0.82);
  return Math.min(1, best);
}

export interface Ranked<T> {
  row: T;
  score: number;
}

/** The rows whose name fits what was typed, best first; none under the floor. */
export function rankByName<T>(typed: string, rows: T[], nameOf: (r: T) => string | (string | null)[], opts: { limit?: number; floor?: number } = {}): Ranked<T>[] {
  const floor = opts.floor ?? 0.55;
  const out: Ranked<T>[] = [];
  for (const row of rows) {
    const names = ([] as (string | null)[]).concat(nameOf(row)).filter((n): n is string => !!n);
    const score = Math.max(0, ...names.map((n) => scoreName(typed, n)));
    if (score >= floor) out.push({ row, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, opts.limit ?? 6);
}

/** One row clearly fits: a strong score and nothing close behind it. */
export function clearWinner<T>(ranked: Ranked<T>[], strong = 0.88): T | null {
  const [first, second] = ranked;
  if (!first || first.score < strong) return null;
  if (second && second.score > first.score - 0.08) return null;
  return first.row;
}

// ── Numbers, money and discounts ─────────────────────────────────────────────

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100, dozen: 12,
};

/** A plain number from "1,250", "2.5", "₹ 450", "ten". Null when there is none. */
export function readNumber(text: string): number | null {
  const t = text.toLowerCase().replace(/[₹,]/g, '').replace(/\b(rs|inr)\.?/g, ' ').trim();
  const m = t.match(/-?\d+(?:\.\d+)?/);
  if (m) {
    let n = Number(m[0]);
    // "1.5 lakh", "2 k" as people say amounts.
    const after = t.slice((m.index ?? 0) + m[0].length).trim();
    if (/^(lakh|lakhs|lac|l)\b/.test(after)) n *= 100_000;
    else if (/^(crore|crores|cr)\b/.test(after)) n *= 10_000_000;
    else if (/^(k|thousand)\b/.test(after)) n *= 1000;
    return Number.isFinite(n) ? n : null;
  }
  for (const [w, n] of Object.entries(WORD_NUMBERS)) if (new RegExp(`\\b${w}\\b`).test(t)) return n;
  return null;
}

/** Rupees as paise, from "450", "₹1,250.50", "1.2 lakh". Null when there is no amount. */
export function readRupeesPaise(text: string): number | null {
  const n = readNumber(text);
  if (n === null || n < 0) return null;
  return Math.round(n * 100);
}

export type Discount =
  | { kind: 'none' }
  | { kind: 'pct'; pct: number }
  | { kind: 'amount'; paise: number };

const NO_WORDS = /^(no|nope|nil|none|zero|0|no discount|without discount|nothing|na|n\/a|skip|not needed|no need)\.?$/i;

/**
 * A discount from "10%", "10 percent", "₹500", "rs 500 off", "500 rupees",
 * "no discount". A bare number up to 100 is a percentage ("5"); above it, an
 * amount ("500"). Null when it says neither.
 */
export function readDiscount(text: string): Discount | null {
  const t = text.trim().toLowerCase();
  if (!t) return null;
  if (NO_WORDS.test(t) || /\bno discount\b/.test(t)) return { kind: 'none' };
  const pct = t.match(/(\d+(?:\.\d+)?)\s*(%|percent|per cent|pc\b)/);
  if (pct) {
    const v = Number(pct[1]);
    return v <= 0 ? { kind: 'none' } : v <= 100 ? { kind: 'pct', pct: v } : null;
  }
  const money = /₹|\brs\.?\b|\binr\b|rupee|\bflat\b/.test(t);
  const n = readNumber(t);
  if (n === null) return null;
  if (n <= 0) return { kind: 'none' };
  if (money || n > 100) return { kind: 'amount', paise: Math.round(n * 100) };
  return { kind: 'pct', pct: n };
}

/**
 * A discount as the percentage a line stores (four places, as the column
 * holds), for a line worth `grossPaise` before it. An amount larger than the
 * line is refused: null.
 */
export function discountPct(d: Discount, grossPaise: number): number | null {
  if (d.kind === 'none') return 0;
  if (d.kind === 'pct') return Math.round(d.pct * 10_000) / 10_000;
  if (grossPaise <= 0 || d.paise > grossPaise) return null;
  return Math.round((d.paise / grossPaise) * 100 * 10_000) / 10_000;
}

/** A quantity: "10", "10 nos", "x 10", "qty 12", "2.5 kg", "a dozen", "2 dozen", "1 lakh". Null when there is none or it is not above zero. */
export function readQuantity(text: string): number | null {
  const t = text.toLowerCase();
  if (/\bdozen\b/.test(t) && !/\d/.test(t)) return 12;
  const n = readNumber(t);
  if (n === null || n <= 0) return null;
  // "2 dozen" is 24: the number counts dozens.
  return /\d\s*(dozen|doz)\b/.test(t) ? n * 12 : n;
}

/**
 * A bare number at the discount question between 50 and 100 ("75"): as likely
 * ₹75 as 75%, so it is asked rather than guessed. Null for anything else.
 */
export function ambiguousDiscount(text: string): number | null {
  const t = text.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return n > 50 && n <= 100 ? n : null;
}

const UNIT_WORDS = 'numbers|number|nos|no|pcs|pc|pieces|piece|units|unit|qty|kg|kgs|kilo|kilos|g|gm|gms|grams|ltr|ltrs|litre|litres|l|mtr|mtrs|metre|metres|m|box|boxes|set|sets|pairs|pair|pack|packs|bags|bag|rolls|roll|hours|hrs|hour|days|day|months|month|sqft|sq ft|tonnes|tons|ton|mt|dozen|doz';

const NUM = '\\d[\\d,]*(?:\\.\\d+)?';
const MONEY = '(?:₹|rs\\.?|inr)';
/** What a product line may end with, each read off its end in turn. */
const TAIL: { slot: 'discount' | 'qty' | 'rate'; re: RegExp; read: (m: RegExpMatchArray) => unknown }[] = [
  // "no discount"
  { slot: 'discount', re: /(?:^|\s)(?:with\s+)?no\s+discount$/i, read: () => ({ kind: 'none' }) },
  // "₹200 off", "10% off", "5 percent discount", "rs 50 less"
  { slot: 'discount', re: new RegExp(`(?:^|\\s)(?:with\\s+)?(${MONEY}\\s*${NUM}|${NUM}\\s*(?:%|percent|per cent|rs|rupees))\\s*(?:off|discount|disc\\.?|less)$`, 'i'), read: (m) => readDiscount(m[1]) },
  // "less 10%", "discount ₹500", "disc 5"
  { slot: 'discount', re: new RegExp(`(?:^|\\s)(?:less|discount|disc\\.?)\\s*[:=]?\\s*(${MONEY}?\\s*${NUM}\\s*(?:%|percent)?)$`, 'i'), read: (m) => readDiscount(m[1]) },
  // "5%" at the end: a discount (a % inside the name, "100% cotton", stays in it)
  { slot: 'discount', re: /(?:^|\s)(\d+(?:\.\d+)?)\s*(?:%|percent|per cent)$/i, read: (m) => readDiscount(`${m[1]}%`) },
  // "@ ₹450", "at 450 each", "rate 450", "₹450 per piece", "₹450"
  { slot: 'rate', re: new RegExp(`(?:^|\\s)(?:(?:@|at|rate|price)\\s*[:=]?\\s*${MONEY}?|${MONEY})\\s*(${NUM})\\s*(?:\\/-)?(?:\\s*(?:each|per\\s+\\w+|\\/\\s*\\w+))?$`, 'i'), read: (m) => readRupeesPaise(m[1]) },
  // "qty 4", "quantity: 4"
  { slot: 'qty', re: /(?:^|\s)(?:qty|quantity)\s*[:=]?\s*(\d+(?:\.\d+)?)$/i, read: (m) => Number(m[1]) },
  // "x 3", "× 3"
  { slot: 'qty', re: /(?:^|\s)[x×*]\s*(\d+(?:\.\d+)?)$/i, read: (m) => Number(m[1]) },
  // "10 nos", "2 hours", "2 dozen"
  { slot: 'qty', re: new RegExp(`(?:^|\\s)(\\d+(?:\\.\\d+)?)\\s*(${UNIT_WORDS})\\.?$`, 'i'), read: (m) => Number(m[1]) * (/^(dozen|doz)$/i.test(m[2]) ? 12 : 1) },
];

/**
 * A product line said in one go — "brake pad set 10 nos 5%", "10 x fitting
 * labour", "oil filter qty 4 ₹50 off", "brake pad 10 nos @ ₹450" — taken
 * apart into what it is, how many, the discount and a rate. They are read off
 * the end of the line (or a quantity off its start), so numbers inside a
 * name stay in it: "M8 bolt", "5W30 oil", "Cement 50 kg bag", "100% cotton
 * shirt". A ₹ amount is a discount only with "off", "less" or "discount";
 * on its own it is the rate.
 */
export function splitProductLine(text: string): { name: string; qty: number | null; discount: Discount | null; ratePaise: number | null } {
  let rest = text.trim();
  const got: { discount: Discount | null; qty: number | null; rate: number | null } = { discount: null, qty: null, rate: null };
  const clean = () => { rest = rest.replace(/(?:[\s,;:+-]|\band\b|\bwith\b)+$/i, '').trim(); };
  clean();
  for (let round = 0; round < 6; round++) {
    let took = false;
    for (const t of TAIL) {
      const key = t.slot === 'rate' ? 'rate' : t.slot;
      if (got[key] !== null) continue;
      const m = rest.match(t.re);
      if (!m || m.index === undefined || m.index === 0 && m[0].trim() === rest) continue;
      const v = t.read(m);
      if (v === null || v === undefined || (typeof v === 'number' && !(v > 0) && t.slot === 'qty')) continue;
      (got as Record<string, unknown>)[key] = v;
      rest = rest.slice(0, m.index);
      clean();
      took = true;
      break;
    }
    if (!took) break;
  }
  // A quantity said first: "10 x fitting labour", "10 nos brake pad", "qty 4 oil filter".
  if (got.qty === null) {
    const lead = rest.match(new RegExp(`^(?:(?:qty|quantity)\\s*[:=]?\\s*)?(\\d+(?:\\.\\d+)?)\\s*(?:[x×*]|(${UNIT_WORDS})\\.?(?:\\s+of)?)\\s+(?=\\S)`, 'i'))
      ?? rest.match(/^(?:qty|quantity)\s*[:=]?\s*(\d+(?:\.\d+)?)\s+(?=\S)/i);
    if (lead && Number(lead[1]) > 0) {
      got.qty = Number(lead[1]) * (lead[2] && /^(dozen|doz)$/i.test(lead[2]) ? 12 : 1);
      rest = rest.slice(lead[0].length);
    }
  }
  const name = rest.replace(/\s+/g, ' ').replace(/^[\s,:;-]+|[\s,:;-]+$/g, '').trim();
  return { name, qty: got.qty, discount: got.discount, ratePaise: got.rate };
}

// ── Yes, no and the like ─────────────────────────────────────────────────────

export function readYesNo(text: string): boolean | null {
  // Whole answers only, with "please" or "thanks" allowed after: "No 4, MG Road" is an address, not a no.
  const t = text.trim().toLowerCase().replace(/[.!]+$/, '').replace(/[,\s]+(please|pls|plz|thanks|thank you|thx|sir|madam|ji)$/g, '').trim();
  if (/^(y|yes|yeah|yep|yup|ya|ok|okay|k|sure|correct|right|fine|done|confirm|confirmed|go|go ahead|proceed|perfect|great|all good|looks (good|right|fine|ok|okay|correct)|(that'?s|thats|it'?s|its) (fine|right|correct|ok|okay|good)|use (this|it|that)( one| address)?|this one|same|haan|ha|aam|sari|seri)$/.test(t)) return true;
  if (/^(n|no|nope|nah|not now|wrong|no thanks|no thank you|not this( one)?|that'?s all|thats all|nothing|nothing else|no more|done adding|illa|nahi|change it|a different one|different)$/.test(t)) return false;
  return null;
}

/** Text that reads as a postal address rather than a reply: a number in it and some length, or a few words with commas. */
export function looksLikeAddress(text: string): boolean {
  const t = text.trim();
  if (readYesNo(t) !== null) return false;
  const words = t.split(/[\s,]+/).filter(Boolean).length;
  return (/\d/.test(t) && t.length >= 8 && words >= 2) || (/,/.test(t) && words >= 3);
}

/** "start over", "restart", "new proforma": begin again. */
export const isRestart = (text: string) => /^(start\s*(over|again)|restart|reset|new proforma|begin again)\.?$/i.test(text.trim());

// ── Identifiers ──────────────────────────────────────────────────────────────

const GSTIN_ANYWHERE = /\b(\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z])\b/;

/** A GSTIN somewhere in the text, whatever its case, with what else was said. */
export function findGstin(text: string): { gstin: string; rest: string; valid: boolean } | null {
  const upper = text.toUpperCase();
  const m = upper.replace(/\s+/g, ' ').match(GSTIN_ANYWHERE) ?? upper.replace(/\s+/g, '').match(GSTIN_ANYWHERE);
  if (!m) return null;
  const gstin = m[1];
  const at = upper.indexOf(gstin);
  const rest = at >= 0 ? `${text.slice(0, at)} ${text.slice(at + gstin.length)}` : text.replace(new RegExp(gstin, 'i'), ' ');
  return { gstin, rest: rest.replace(/\b(gstin|gst\s*(no|number|#)?|gst)\b[:.]?/gi, ' ').replace(/\s+/g, ' ').replace(/^[\s,:;-]+|[\s,:;-]+$/g, '').trim(), valid: isValidGstin(gstin) };
}

/** Something typed that is plainly meant as a GSTIN (15 letters and digits, or "gst …"), right or wrong. */
export const looksLikeGstin = (text: string) => /^\s*(gstin|gst)?\s*[:#-]?\s*\d{2}[a-z0-9]{13}\s*$/i.test(text);

/** "Not registered", "unregistered", "no GST": a party without a GSTIN. */
export const saysUnregistered = (text: string) =>
  /^(no|none|nil|na|n\/a|not registered|unregistered|no gst|no gstin|not available|they don'?t have( one)?|don'?t have|dont know|don't know|skip|consumer|individual)\.?$/i.test(text.trim());

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
export function findEmail(text: string): string | null {
  return text.match(EMAIL)?.[0].toLowerCase() ?? null;
}

/**
 * A phone number from what was typed: a ten-digit Indian mobile (with or
 * without +91 or a leading 0), or an international number with its country
 * code. Null when it is not one.
 */
export function findPhone(text: string): string | null {
  const d = text.replace(/[^\d+]/g, '');
  const digits = d.replace(/\+/g, '');
  if (/^(?:91|0)?[6-9]\d{9}$/.test(digits)) return `+91 ${digits.slice(-10, -5)} ${digits.slice(-5)}`;
  if (d.startsWith('+') && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}

/** A WhatsApp number: digits only, with India's 91 for a ten-digit mobile (as components/sales/send-invoice.tsx). */
export function whatsappDigits(phone: string | null | undefined): string {
  const d = (phone ?? '').replace(/\D/g, '');
  return d.length === 10 ? `91${d}` : d.replace(/^0+/, '');
}

// ── States ───────────────────────────────────────────────────────────────────

/** Names people use that differ from the GST list's. */
const STATE_ALIASES: Record<string, string> = {
  tn: '33', 'tamilnadu': '33', 'madras': '33', chennai: '33', coimbatore: '33', madurai: '33',
  ka: '29', bangalore: '29', bengaluru: '29', mysore: '29', karnatka: '29',
  kl: '32', kochi: '32', cochin: '32', trivandrum: '32',
  ap: '37', ts: '36', hyderabad: '36', telengana: '36',
  mh: '27', mumbai: '27', bombay: '27', pune: '27', nagpur: '27',
  dl: '07', 'new delhi': '07', gj: '24', ahmedabad: '24', surat: '24',
  up: '09', noida: '09', lucknow: '09', wb: '19', kolkata: '19', calcutta: '19',
  pondicherry: '34', pondy: '34', orissa: '21', 'j&k': '01', jk: '01', goa: '30', rj: '08', jaipur: '08',
  gurgaon: '06', gurugram: '06', chandigarh: '04', mp: '23', indore: '23', bhopal: '23',
};

/** The GST state code a piece of text names: "Tamil Nadu", "Karnataka", "Bengaluru 560001". */
export function findStateCode(text: string): string | null {
  const t = ` ${text.toLowerCase().replace(/[^a-z& ]+/g, ' ').replace(/\s+/g, ' ')} `;
  // Longest names first, so "Andhra Pradesh" is not read as a "Pradesh" somewhere else.
  const names = Object.entries(GST_STATES)
    .filter(([code]) => /^\d\d$/.test(code) && code !== '96' && code !== '97' && code !== '99')
    .map(([code, name]) => [code, name.toLowerCase().replace(/[^a-z& ]+/g, ' ').replace(/\s+/g, ' ').trim()] as const)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [code, name] of names) if (t.includes(` ${name} `)) return code;
  for (const [alias, code] of Object.entries(STATE_ALIASES).sort((a, b) => b[0].length - a[0].length)) {
    if (t.includes(` ${alias} `)) return code;
  }
  // A typo in a state's own name: "karnatak", "maharastra".
  const words = t.trim();
  let best: { code: string; s: number } | null = null;
  for (const [code, name] of names) {
    const s = similarity(words, name);
    if (s >= 0.8 && (!best || s > best.s)) best = { code, s };
  }
  return best?.code ?? null;
}

/** "Make a proforma for Ravi Motors" → "Ravi Motors": the company named in an opening request, if any. */
export function companyFromRequest(text: string): string | null {
  const m = text.match(/\b(?:proforma|pro\s*forma|performa|pi)\b(?:\s+invoice)?\s+(?:for|to)\s+(.+)$/i)
    ?? text.match(/\b(?:quote|quotation|invoice|bill of supply)\s+(?:for|to)\s+(.+)$/i);
  const name = m?.[1]?.replace(/[.?!]+$/, '').trim();
  return name && name.length >= 2 ? name : null;
}

/**
 * Whether a number as typed names this document: "PI/26-27/0003", "pi 3" and
 * "PI-0003" all name PI/26-27/0003; "PI/25-26/0003" does not.
 */
export function sameDocNumber(typed: string, number: string): boolean {
  const norm = (s: string) => s.toUpperCase().replace(/\s+/g, '');
  const a = norm(typed);
  const b = norm(number);
  if (a === b) return true;
  const parts = (s: string) => {
    const m = s.match(/^([A-Z]+)\D*?(?:(\d{2})-?(\d{2})\D+)?0*(\d+)$/);
    return m ? { prefix: m[1], fy: m[2] ? `${m[2]}${m[3]}` : null, n: Number(m[4]) } : null;
  };
  const x = parts(a);
  const y = parts(b);
  return !!x && !!y && x.prefix === y.prefix && x.n === y.n && (!x.fy || x.fy === y.fy);
}

/** A proforma or sales order number as people type it: PI/26-27/0003, so-26-27-0007, PI 0003, PI no. 3. */
const DOC_NUMBER = /\b(PI|SO)\s*(?:no\.?|number|#)?\s*[/\-]?\s*((?:\d{2}\s*-\s*\d{2}\s*[/\-]\s*)?\d{1,6})\b/i;

/** The number a text names, written so sameDocNumber reads it: "pi no. 3" → "PI/3". */
export function docNumberIn(text: string): string | null {
  const m = text.match(DOC_NUMBER);
  return m ? `${m[1].toUpperCase()}/${m[2].replace(/\s+/g, '')}` : null;
}

/** Whether a text is a PI or SO number rather than a name: "PI 3" is, "PI Industries" is not. */
export const isDocNumber = (text: string) => /^\s*(PI|SO)\s*(no\.?|number|#)?\s*[/\-]?\s*\d[\d/\s-]*$/i.test(text);

/** "Proforma invoice", "proforma-invoice", "pro forma / invoice": the proforma, not an invoice. */
const PROFORMA_WORDS = /\b(pro\s*-?\s*forma|performa)([\s\-/]+invoices?)?\b/gi;

/** A question, whatever verbs are in it: "did we raise …", "how do I create …", "what is …". */
const QUESTION_START = /^(do|does|did|should|shall|is|are|was|were|what|what's|why|when|how|who|whom|whose|where|which|has|have|had|am)\b/;
const ABOUT_IT = /\b(how (do|to|can|should|does|did|much)|what is|tell me|explain|meaning of|difference between)\b/;

/**
 * A request to turn a proforma into the tax invoice — "convert PI/26-27/0003
 * to invoice", "tax invoice for Ravi Motors", "make the invoice from the
 * proforma" — with what names the proforma: its number, the company, or ''
 * when nothing does. Null when it is something else: a proforma to make
 * ("proforma invoice for Ravi"), or a question about invoices.
 */
export function asksForInvoice(text: string): { query: string } | null {
  // "Proforma invoice" is the proforma, not an invoice.
  const plain = text.replace(PROFORMA_WORDS, 'proforma').replace(/\s+/g, ' ').trim();
  const t = plain.toLowerCase();
  if (!/\binvoic(e|es|ing)\b/.test(t)) return null;
  // A question is a question even with "raise" or "create" in it ("did we raise the tax invoice for Ravi?",
  // "how do I create a sales invoice?"), and so is a report ("generate a GST invoice report").
  if (QUESTION_START.test(t) || ABOUT_IT.test(t) || /\b(report|register|summary|statement|list|how many|count)\b/.test(t)) return null;
  // Asked for in so many words, even ending in "?": "can you convert PI/26-27/0003 to an invoice?".
  const asked = /\b(make|create|raise|generate|prepare|convert|turn|issue)\b/.test(t);
  // Otherwise it is about invoices already made: "send the tax invoice to Ravi", "show pending invoices".
  if (!asked && /\b(send|e-?mail|mail|share|whats\s?app|print|download|cancel|void|delete|edit|view|open|find|search|check|show|pending|which|total|status|outstanding|unpaid|paid|last|overdue|due)\b/.test(t)) return null;
  if (!asked && (/\?$/.test(t) || /^(will|would|can|could)\b/.test(t))) return null;

  const number = docNumberIn(plain);
  const fromProforma = /\bproforma\b/.test(t) || !!number;
  const act = asked || /\b(change|move|do|need|want)\b/.test(t);
  const kindOfInvoice = /\b(tax|final|sales|gst)\s+invoice\b/.test(t);
  const isRequest =
    // "convert / turn the proforma into an invoice", "invoice from / for / against the proforma", "invoice PI/26-27/0003"
    (fromProforma && (act || /\b(to|into|from|for|against|of)\b/.test(t) || /^invoice\b/.test(t)))
    // "tax invoice for Ravi Motors", "make the final invoice"
    || (kindOfInvoice && (act || /\b(for|to|from)\b/.test(t)))
    // "make an invoice for Ravi Motors", "raise invoice to Kumar Steels"
    || (act && /\binvoice\s+(for|to)\s+\S/.test(t));
  if (!isRequest) return null;

  if (number) return { query: number };
  // What is left once the request's own words are taken out is the company: "tax invoice for Ravi Motors" → "Ravi Motors".
  const rest = plain
    .replace(/['’]s\b/gi, '')
    .replace(/['’](?=\s|$)/g, '')
    .replace(/\b(please|pls|kindly|can|could|you|make|create|raise|generate|prepare|convert|turn|change|move|issue|send|do|need|want|i|we|the|a|an|my|our|this|that|it|its|now|tax|final|sales|gst|invoice|invoices|invoicing|proforma|into|to|from|for|against|of|on)\b/gi, ' ')
    .replace(/[.?!,:;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { query: rest.length >= 2 ? rest : '' };
}

/**
 * What names the proforma in an answer to "Which proforma?": its number, else
 * the company — "invoice for Kumar Steels", "PI for Kumar Steels", "Kumar
 * Steels' proforma" and "Kumar Steels" all name Kumar Steels.
 */
export function proformaQuery(text: string): string {
  const number = docNumberIn(text);
  if (number) return number;
  const asked = asksForInvoice(text)?.query;
  if (asked) return asked;
  const named = companyFromRequest(text.replace(PROFORMA_WORDS, 'proforma'));
  if (named) return named;
  const rest = text
    .replace(PROFORMA_WORDS, ' ')
    .replace(/['’]s\b/gi, '')
    .replace(/['’](?=\s|$)/g, '')
    // "PI" as a word for the proforma ("the PI of Kumar Steels", "Kumar Steels PI"), not in a name ("PI Industries").
    .replace(/\bpi\b(?=\s+(?:of|for)\b)|\bpi\s*$/gi, ' ')
    .replace(/\b(the|a|an|of|for|to|from|invoice|tax|open|please|pls)\b/gi, ' ')
    .replace(/[.?!,:;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return rest.length >= 2 ? rest : text.trim();
}

/**
 * A new proforma asked for in so many words — "make a proforma for Kumar
 * Steels", "new proforma" — as against naming one to invoice ("the proforma
 * for Kumar Steels").
 */
export function asksToMakeProforma(text: string): boolean {
  const t = text.replace(PROFORMA_WORDS, 'proforma').toLowerCase().trim();
  if (!/\bproforma\b/.test(t) || /\binvoic(e|es|ing)\b/.test(t)) return false;
  if (QUESTION_START.test(t) || ABOUT_IT.test(t)) return false;
  return /\b(make|create|raise|generate|prepare|draft|new|another)\b/.test(t);
}

/** "Edit …", "please change …", "I want to modify …", "can you edit …": a request that starts by asking for a change. */
const EDIT_LEAD = /^(?:(?:please|pls|kindly|ok|okay|now|then|and|so|hi|hey|also)[,!.]?\s+)*(?:(?:i|we)\s+(?:want|need|would like|wanna|have)\s+(?:to\s+)?|(?:can|could|will|would)\s+(?:you|i|we)\s+(?:please\s+)?|let\s+me\s+|let'?s\s+|go\s+(?:ahead\s+and\s+)?)?(?:edit|change|modify|correct|amend|revise|update|alter|fix|rework|redo)\b/;
/**
 * About the proforma's look or setup, not one proforma: its template, terms,
 * logo, numbering series, status ("change the proforma template", "update me
 * on the proforma status") — a question for the AI, or a screen of Settings.
 */
const ABOUT_SETUP = /\b(templates?|terms|conditions|t&c|logo|pdf|format|layout|design|series|numbering|prefix|settings?|preferences?|status|fields?|columns?|theme|colou?rs?|fonts?|signature|footer|header|watermark|reminders?)\b|^\s*update\s+(me|us)\b/;
/** The words of the request itself, and what in it is to change: what is left names the proforma. */
const EDIT_WORDS = /\b(please|pls|kindly|ok|okay|now|then|and|so|hi|hey|also|i|we|want|need|would|like|wanna|have|to|can|could|will|you|let|me|lets|go|ahead|edit|editing|change|modify|correct|amend|revise|update|alter|fix|rework|redo|the|a|an|my|our|this|that|it|its|one|same|proforma|pi|invoice|just|made|last|latest|again|for|of|in|on|option|give|quantity|quantities|qty|rate|rates|price|prices|discount|discounts|item|items|product|products|customer|type|line|lines|amount|total|gst|tax|hsn|date|address|email|phone|number)\b/gi;

/**
 * What is left once the request's words are out is what to change, not a name:
 * a number, a quantity or a discount ("edit this proforma, qty 10", "update the
 * PI with 20% discount", "change the proforma to 5 pcs"), or a line to add or take off.
 */
const CHANGE_DETAIL = /[%₹]|\d|^(?:with|to|by|at|add|adding|remove|removing|delete|drop|more|less|increase|reduce|make|set|put|plus|minus|extra)\b/i;
/** "Change the customer to Apex Motors", "party should be Ravi Motors": the customer to change it to. */
const CUSTOMER_TO = /\b(?:customer|party|client|buyer)(?:['’]?s)?(?:\s+name)?\s+(?:to|as|into|should\s+be|=)\s+(?:the\s+)?(?:customer\s+)?(.+?)\s*[.!]?\s*$/i;
/** "Change the customer", with nothing more. */
const CUSTOMER_ONLY = /^(?:(?:please|pls|kindly|ok|okay|now|then|so)[,!.]?\s+)*(?:change|edit|update|modify|correct|fix|switch|alter)\s+(?:the\s+|its\s+|this\s+|that\s+)?(?:proforma(?:['’]?s)?\s+|pi(?:['’]?s)?\s+)?(?:customer|party|client|buyer)(?:['’]?s)?(?:\s+name)?\s*[.!]?\s*$/i;

/**
 * A request to change the customer of the proforma in hand ("change the
 * customer to Apex Motors", "change the customer"), with the name said, if
 * any. Null when it is about anything else.
 */
export function customerChangeIn(text: string): { name: string | null } | null {
  const t = text.replace(PROFORMA_WORDS, 'proforma').replace(/\s+/g, ' ').trim();
  if (docNumberIn(t)) return null;
  const to = CUSTOMER_TO.exec(t);
  if (to) {
    const name = to[1].replace(/["“”]/g, '').trim();
    return { name: name.length >= 2 ? name.slice(0, 200) : null };
  }
  return CUSTOMER_ONLY.test(t) ? { name: null } : null;
}

/**
 * A request to change a proforma made already — "edit it", "edit this
 * proforma", "change PI/26-27/0003", "modify the proforma for Kumar Steels",
 * "I want to edit the PI" — with what names the proforma: its number or the
 * company ('' when nothing does); whether that is a name (`named`), not what
 * is to change ("change the quantity"); and whether a proforma was said in so
 * many words. Null for anything else: a question about editing ("how do I
 * edit a proforma?"), or an invoice to change ("edit the invoice for Ravi").
 */
export function asksToEdit(text: string): { query: string; named: boolean; proforma: boolean; rest: string } | null {
  const plain = text.replace(PROFORMA_WORDS, 'proforma').replace(/\s+/g, ' ').trim();
  const t = plain.toLowerCase();
  if (!t || QUESTION_START.test(t) || ABOUT_IT.test(t)) return null;
  // The setup words are looked for outside the company named ("… for Design Works" is a company).
  const named = companyFromRequest(plain);
  const at = named ? t.lastIndexOf(named.toLowerCase()) : -1;
  if (ABOUT_SETUP.test(at > 0 ? t.slice(0, at) : t)) return null;
  const number = docNumberIn(plain);
  const proforma = /\b(proforma|pi)\b/.test(t) || !!number;
  // Asked for at the start, or "edit" said with the proforma anywhere ("PI/26-27/0003 edit").
  if (!EDIT_LEAD.test(t) && !(proforma && /\b(edit|editing|modify|amend|revise)\b/.test(t))) return null;
  // An invoice, not a proforma ("the invoice type" is question 1 of the proforma).
  if (!proforma && /\binvoic/.test(t) && !/\b(invoice\s+type|type\s+of\s+(the\s+)?invoice)\b/.test(t)) return null;
  if (number) return { query: number, named: true, proforma: true, rest: '' };
  // The customer to change, not a proforma named: this one, its customer.
  if (customerChangeIn(plain)) return { query: '', named: false, proforma, rest: '' };
  // "for Apex Motors, qty 10": the company, without what is to change after it.
  const company = named ? named.replace(/\s*[,;].*$/, '').replace(/\s+(?:qty|quantity|with|at|to)\b.*$/i, '').trim() || null : null;
  // What is left once the request's own words are out: a company ("edit Apex Motors"), or nothing.
  const rest = plain
    .replace(/['’]s\b/gi, '')
    .replace(/['’](?=\s|$)/g, '')
    .replace(EDIT_WORDS, ' ')
    .replace(/[.?!,:;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // "for Kumar Steels", "of 3M India": a company named; otherwise a number or a line left over is what to change.
  if (rest.length >= 2 && CHANGE_DETAIL.test(rest) && !(company && /\b(?:for|of)\s+\S/i.test(plain))) return { query: '', named: false, proforma, rest: '' };
  if (company && rest.length >= 2) return { query: company.replace(/['’]s?$/i, '').trim(), named: true, proforma, rest };
  return proforma && rest.length >= 2 ? { query: rest, named: true, proforma, rest } : { query: '', named: false, proforma, rest: rest.length >= 2 ? rest : '' };
}

/** Whether a question to the assistant is really asking for a proforma to be made. */
export function asksForProforma(text: string): boolean {
  const t = text.toLowerCase().trim();
  if (!/\b(proforma|pro\s*-?\s*forma|performa)\b/.test(t)) return false;
  if (/\b(how many|list|show|pending|which|total|report|status|outstanding|unpaid|last)\b/.test(t)) return false;
  // A question is a question even with "raise" in it: "did we raise a proforma for Ravi?", "how do I make a proforma?".
  if (QUESTION_START.test(t) || ABOUT_IT.test(t)) return false;
  // Asked for in so many words: "make a proforma …", "can you create a proforma for …".
  if (/\b(make|create|raise|generate|prepare|send|draft|issue)\b/.test(t)) return true;
  // A question about proformas ("do we need a proforma for export?") is a question.
  if (/\?$/.test(t) || /^(do|does|did|should|is|are|what|why|when|how|who|where|can|could|will|would)\b/.test(t)) return false;
  return /\b(new|want|need|for)\b/.test(t);
}

// ── The type of invoice ──────────────────────────────────────────────────────

/** The type of invoice an answer names: "B2B", "export", "bill of supply", "to an SEZ unit", "retail customer". */
const typeWordsOf = (text: string) => ` ${text.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
export function readInvoiceType(text: string): InvoiceType | null {
  const t = typeWordsOf(text);
  if (/ (bill of supply|bos) /.test(t)) return 'bos';
  // A deemed export stays in India: a B2B invoice to its registered buyer. And
  // the book bills an SEZ developer with GST, as a B2B customer (resolveSupplyType).
  if (/ (deemed exports?|sez developers?) /.test(t)) return 'b2b';
  // Before B2B: "not registered" has "registered" in it. And "no GST number"
  // is a buyer without a GSTIN, not goods without GST.
  if (/ (b2c|b 2 c|consumers?|retail|individual|unregistered|not registered|no gstin|without (a )?gstin|(no|without( a)?) gst (number|no|registration|regn)|walk in|cash sale) /.test(t)) return 'b2c';
  // "B2B without GST": a business with no GSTIN.
  if (/ (b2b|b 2 b|business|businesses|dealer) /.test(t) && / (no|without) gst /.test(t)) return 'b2c';
  if (/ (sez|special economic zone) /.test(t)) return 'sez';
  if (/ (exports?|exported|exporting|overseas|foreign|abroad|international|outside india|lut) /.test(t)) return 'export';
  if (/ (exempt(ed)?|nil|nil rated|non gst|no gst|without gst|gst free|zero gst|0 gst) /.test(t)) return 'bos';
  if (/ (b2b|b 2 b|business|businesses|registered|with gstin|gst registered|dealer) /.test(t)) return 'b2b';
  return null;
}

// Every phrase readInvoiceType reads, and the words around one that add nothing
// ("it's an export invoice", "B2B please", "tax invoice for an SEZ unit").
const TYPE_PHRASE = / (bill of supply|bos|deemed exports?|sez developers?|b2c|b 2 c|consumers?|retail|individual|unregistered|not registered|no gstin|without (a )?gstin|(no|without( a)?) gst (number|no|registration|regn)|walk in|cash sale|sez|special economic zone|exports?|exported|exporting|overseas|foreign|abroad|international|outside india|lut|exempt(ed)?|nil rated|nil|non gst|no gst|without gst|gst free|zero gst|0 gst|b2b|b 2 b|business|businesses|registered|with gstin|gst registered|dealer)(?= )/g;
const TYPE_FILLER = new Set(('a an the it its s is this that one type kind invoice invoices bill proforma pi sale sales supply to for of under with without '
  + 'buyer buyers customer customers party client unit units please pls make i we want need give me our as go goes going choose pick select '
  + 'option tax gst igst ok okay will be goods good services service items item products product rated zero paid payment '
  + 'only just yes sure end new company firm').split(' '));
// The end of a company's name, which a type's word before it does not make a type: "Export House Ltd".
const NAME_ENDINGS = new Set('ltd limited pvt private llp co company corp corporation inc llc house traders trading enterprises industries international agencies & and'.split(' '));
// What a tax invoice is, said without which of the five: "tax invoice", "GST invoice", "domestic".
const GENERIC_INVOICE = new Set([...TYPE_FILLER, 'domestic', 'normal', 'regular', 'local', 'standard', 'ordinary', 'usual', 'india', 'indian', 'within', 'state', 'intra', 'inter', 'interstate', 'intrastate', 'yes']);

/**
 * The type when the answer is only a type ("B2B", "it's an export", "bill of
 * supply please"); null when anything else is said with it, as in a company's
 * name: "Race Auto Exports Pvt Ltd" is a company, not an export.
 */
export function typeAnswer(text: string): InvoiceType | null {
  const type = readInvoiceType(text);
  if (!type) return null;
  const left = typeWordsOf(text).replace(TYPE_PHRASE, ' ').split(' ').filter((w) => w && !TYPE_FILLER.has(w));
  return left.length ? null : type;
}
/**
 * A type said first and then whom it is for: "B2B for Apex Motors", "export
 * customer Gulf Fleet", "B2C walk-in Ravi" — the type, and the rest as typed.
 * The longest opening that is a type alone wins; null when none is, or when
 * what follows is only the end of a name ("Export House Ltd" is a company).
 */
export function typeLead(text: string): { type: InvoiceType; rest: string } | null {
  const words = text.trim().split(/\s+/);
  for (let k = words.length - 1; k >= 1; k--) {
    const type = typeAnswer(words.slice(0, k).join(' '));
    if (!type) continue;
    const rest = words.slice(k).join(' ').replace(/^[\s,:;–—-]+/, '').trim();
    const restWords = typeWordsOf(rest).trim().split(' ').filter(Boolean);
    if (!restWords.length || restWords.every((w) => NAME_ENDINGS.has(w))) return null;
    return { type, rest };
  }
  return null;
}

/**
 * "Under the LUT or with IGST?", typed: false for the LUT (no IGST), true for
 * IGST paid, null when it says neither or says it is not sure. No LUT said any
 * way ("without LUT", "LUT expired", "with payment of IGST") is IGST; no tax
 * said any way ("no IGST", "tax free", "don't pay", "not paid") is the LUT.
 */
export function readExportTax(text: string): boolean | null {
  const t = typeWordsOf(text.replace(/[’']/g, ''));
  if (/ (not sure|dont know|do not know|no idea|unsure|either|whichever|any one|anything) /.test(t)) return null;
  const noLut = / (without|no|not under|not on|not with|no valid|have no|dont have|do not have|never filed|not filed)( a| the| our| any| valid)? (lut|bond|undertaking)( |s )/.test(t)
    || / (lut|bond|undertaking) (has |is )?(expired|lapsed|not valid|invalid|not filed|missing|over|ended|not there) /.test(t);
  if (noLut || / with payment( of)? (the )?(igst|tax) /.test(t)) return true;
  if (/ (no|without|nil|zero|free of|exempt from|not paid|dont pay|do not pay|not pay|never pay|not paying|without payment of|without paying)( the| any)? (igst|tax|gst) /.test(t)
    || / (tax|igst|gst) (free|exempt|nil|not paid|no|none) /.test(t) || / (not paid|unpaid|no payment) /.test(t)) return false;
  if (/ (lut|bond|undertaking|zero rated) /.test(t)) return false;
  if (/ (igst|tax|taxed|pay|paid|paying|refund) /.test(t)) return true;
  return null;
}

/** "Tax invoice", "a GST invoice", "domestic": an invoice, without saying which of the five. */
export function saysOnlyInvoice(text: string): boolean {
  const words = typeWordsOf(text).trim().split(' ').filter(Boolean);
  return words.length > 0 && words.every((w) => GENERIC_INVOICE.has(w));
}

/**
 * The type named in an opening request — "an export proforma for Gulf Fleet",
 * "B2C proforma for Ravi" — read only before the company's name, so a company
 * called "Falcon Exports (SEZ Unit)" names no type.
 */
export function invoiceTypeIn(text: string): InvoiceType | null {
  const company = companyFromRequest(text);
  const at = company ? text.toLowerCase().lastIndexOf(company.toLowerCase()) : -1;
  return readInvoiceType((at >= 0 ? text.slice(0, at) : text).replace(PROFORMA_WORDS, ' '));
}

// ── Countries ────────────────────────────────────────────────────────────────

/** Names people use for a country that are not its own, or a city for it. */
const COUNTRY_ALIASES: Record<string, string> = {
  uae: 'AE', emirates: 'AE', dubai: 'AE', 'abu dhabi': 'AE', sharjah: 'AE',
  usa: 'US', 'u s a': 'US', america: 'US', 'united states of america': 'US',
  uk: 'GB', 'u k': 'GB', britain: 'GB', 'great britain': 'GB', england: 'GB', london: 'GB',
  ksa: 'SA', saudi: 'SA', riyadh: 'SA', jeddah: 'SA', colombo: 'LK', ceylon: 'LK',
  dhaka: 'BD', kathmandu: 'NP', muscat: 'OM', doha: 'QA', kuwait: 'KW', bahrain: 'BH',
  holland: 'NL', 'south korea': 'KR', korea: 'KR', russia: 'RU', vietnam: 'VN', 'hong kong': 'HK',
  lagos: 'NG', abuja: 'NG',
};

/** The country a piece of text names, as its two-letter code: "UAE", "Sri Lanka", "Dubai", "us". */
// Two letters that are words first: "no" is not Norway, nor "it" Italy.
const NOT_A_CODE = new Set(['no', 'it', 'so', 'my', 'be', 'me', 'am', 'is', 'as', 'at', 'to', 'or', 'by', 'go', 'do', 'hi', 'ok', 'an', 'of', 'on', 'up', 'we', 'he', 'id', 'in', 'na', 'pa', 'eg']);
export function readCountry(text: string): string | null {
  const raw = text.trim();
  if (/^[a-z]{2}$/i.test(raw) && !NOT_A_CODE.has(raw.toLowerCase())) {
    const code = raw.toUpperCase();
    if (COUNTRIES.some((c) => c.code === code)) return code;
  }
  const t = ` ${raw.toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ')} `;
  // Not a country the list has: not South Korea either.
  if (/ north korea /.test(t)) return null;
  const names = COUNTRIES.filter((c) => c.code !== 'IN')
    .map((c) => [c.code, c.name.toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim()] as const)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [code, name] of names) if (t.includes(` ${name} `)) return code;
  for (const [alias, code] of Object.entries(COUNTRY_ALIASES).sort((a, b) => b[0].length - a[0].length)) {
    if (t.includes(` ${alias} `)) return code;
  }
  const words = t.trim();
  let best: { code: string; s: number } | null = null;
  for (const [code, name] of names) {
    const sim = similarity(words, name);
    // Close enough for a slip ("singapor", "malasia"), not for another place ("lagos" is not Laos).
    if (sim >= 0.85 && (!best || sim > best.s)) best = { code, s: sim };
  }
  return best?.code ?? null;
}
