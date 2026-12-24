import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The proforma assistant as an AI agent (the user's choice of 24 December 2026:
// "Full AI agent", free of AI credits).
//
// What is typed goes to the AI (OpenAI, the same key as Ask AI). The AI holds
// the conversation: it reads whatever the person writes — everything in one
// line, in any order, with typos, in English mixed with Tamil or Hindi — and
// asks only what is still missing. The work itself is done by the proforma
// engine (proforma-turn.ts), which the AI drives as its tool, answering the
// engine's twelve questions for the person; so every customer, product, rate,
// GST rate, stock figure and total still comes from the books and their rules,
// never from the model.
//
// Nothing is saved, changed, invoiced or sent on the AI's word alone. The AI
// reaches the books through a guarded port (guardedPort): a save is refused
// unless the person had the proforma (or invoice) in front of them when they
// wrote, said yes to it in this very message, and it is still exactly that;
// the way to send it must be in their own words, and an email address or
// WhatsApp number must be theirs or on file. The AI picks only the options the
// tool offers (or a customer, product or proforma by the id a look-up gave),
// and never gives the reason for a change.
//
// Buttons tapped skip the AI and answer the engine directly, as before. With
// no OpenAI key (the online demo, a machine without one) or when the AI fails,
// what is typed is read by the engine's own rules, as before.
// ─────────────────────────────────────────────────────────────────────────────

import { formatINR } from '../../money';
import { stateName } from '../../tax/gst';
import { qtyWithUnit, uqcWords } from '../../tax/uqc';
import { termsText } from '../../options';
import { findPhone, rankByName, readYesNo } from '../../ai/proforma-parse';
import {
  BotStateSchema, CHAT_TEXT_CHARS, CHAT_TURNS, QUESTION_OF, isFinalStep,
  type BotAnswer, type BotCard, type BotInputKind, type BotLink, type BotMessage, type BotOption, type BotState, type BotTurn,
} from '../../ai/proforma-bot';
import { aiMode, openAiSettings } from './config';
import { OpenAiProvider } from './openai';
import { askNow, proformaTurn, type PortCreated, type PortCustomer, type PortInvoiced, type PortItem, type PortSent, type ProformaPort } from './proforma-turn';
import type { AiProvider, ChatMessage, ToolCall, ToolSpec } from './types';

/** Model calls for one message, the last of which must answer in words. */
export const AGENT_MAX_MODEL_CALLS = 8;
/** Answers given to the engine for one message: a whole proforma in one line takes about a dozen. */
export const AGENT_MAX_ANSWERS = 30;

/** The AI is used where there is an OpenAI key, and never on the online demo. */
export function proformaAgentProvider(port: ProformaPort): AiProvider | null {
  if (port.demo || aiMode() !== 'openai') return null;
  const s = openAiSettings();
  return s ? new OpenAiProvider(s) : null;
}

// ── What the person said: a yes, the way to send it, an address or a number ─

/** Where the next answer saves the proforma (or invoice) and sends it. */
const SAVING_STEPS = new Set(['send', 'inv-send', 'email', 'phone', 'inv-email', 'inv-phone']);
/** Where the person has the proforma (or invoice) in front of them, as it would be saved. */
const SEEN_STEPS = new Set([...SAVING_STEPS, 'review', 'inv-review', 'edit-reason']);
/** A choice at a saving step that goes back rather than on. */
const WAY_BACK = /^(chg:|review:change$|edit:cancel$|inv:other$|restart$|mode:)/;

/** Words that ask for something to change: not a go-ahead. */
const CHANGE_WORDS = /\b(change|changed|instead|edit|remove|delete|add|less|more|increase|reduce|discount|rate|price|qty|quantity|units?|wrong|wait|stop|hold|cancel|different|another|other)\b/i;
const NEGATION = /\b(no|not|nope|never|don'?t|do not)\b/i;
/** The engine's own "save" at a change's review ("save", "ok save the changes"). */
const SAVE_IT = /^\s*(ok(ay)?[,\s]+|yes[,\s]+)?(please\s+)?save(\s+(it|them|this|now|the changes|changes|my changes))?(\s+please)?\s*[.!]?\s*$/i;
const GO_WORDS = new Set(['yes', 'yeah', 'yep', 'yup', 'ya', 'ok', 'okay', 'k', 'sure', 'confirm', 'confirmed', 'proceed', 'correct', 'fine', 'perfect',
  'great', 'good', 'make', 'create', 'save', 'send', 'generate', 'raise', 'do', 'done', 'go', 'approve', 'approved', 'haan', 'ha', 'sari', 'seri']);
const FILLER = new Set(['looks', 'look', 'all', 'ahead', 'it', "it's", 'its', 'this', 'that', "that's", 'thats', 'the', 'proforma', 'invoice', 'changes', 'now',
  'please', 'pls', 'plz', 'thanks', 'thank', 'you', 'sir', 'madam', 'ji', 'on', 'by', 'via', 'through', 'over', 'to', 'and', 'then', 'also', 'both',
  'ways', 'way', 'send', 'sent', 'whatsapp', 'whats', 'app', 'wa', 'email', 'e-mail', 'mail', 'them', 'a', 'an', 'just', 'me', 'for', 'with', 'right', 'away',
  'tax']);
/** "No more changes", "nothing to change": a yes, not a change. */
const NO_CHANGES = /\b(?:no (?:more |other |further )?changes?|nothing (?:more |else )?to change)\b/g;
/** What holds the save back at the reason for a change ("wait", "don't save yet", "let me check"); a reason may say "not" or "later". */
const HOLD_IT = /\b(wait|hold on|hold it|hold off|don'?t save|do not save|not yet|let me check|i'?ll check|need to check|cancel)\b/i;
const EMAILS = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
/** A run of digits that may be a phone number, as people type them: "98400 12345", "+91-98400-12345", "(044) 2345 6789". */
const PHONE_RUNS = /\+?\(?\d[\d\s().-]{6,}\d/g;
/** "Don't email it", "not on WhatsApp": a way said not to use. */
const NOT_THIS_WAY = /\b(?:no|not|don'?t|do not|never|without)\s+(?:send(?:ing)?\s+)?(?:it\s+)?(?:(?:on|by|via|over|through|in)\s+)?(?:whats\s?app|wa|e-?mail(?:ing)?|mail(?:ing)?)\b/g;
/** "Don't send it yet", "without sending": made, not sent (a bare "later" or "not now" is not a yes to it). */
const NOT_SENT = /\b(?:(?:don'?t|do not|no need to|not)\s+send(?:\s+it)?(?:\s+(?:yet|now|for now))?|without sending)\b/g;

/** What was written, the addresses and numbers in it taken out ("orders@add-on.in" asks for no change). */
const withoutContacts = (text: string) => text.replace(EMAILS, ' ').replace(PHONE_RUNS, ' ');

/** Every email address in what was written, as the tool reads one. */
export const emailsIn = (text: string) => [...new Set((text.match(EMAILS) ?? []).map((e) => e.toLowerCase()))];
/** Every phone number in what was written, as the tool reads one ("+91 98400 12345"). */
export const phonesIn = (text: string) => [...new Set((text.match(PHONE_RUNS) ?? []).map((r) => findPhone(r)).filter((p): p is string => !!p))];

/**
 * A yes to what is in front of them, with nothing else asked: "yes", "ok make it", "save the changes",
 * "perfect, send it on WhatsApp to 98400 12345". Not "make it 5 sets", "yes but …", "is it right?".
 */
export function saysGo(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t || t.endsWith('?')) return false;
  if (readYesNo(t) === true || SAVE_IT.test(t)) return true;
  // How to send it is not a no ("yes, don't send it yet", "yes, not by email"), nor is an address a change.
  const rest = withoutContacts(t).replace(NOT_THIS_WAY, ' ').replace(NOT_SENT, ' ').replace(NO_CHANGES, ' ')
    .replace(/\b(?:looks?|it'?s|that'?s|all) (?:right|good|fine|ok|okay|correct|perfect)\b/g, ' yes ');
  if (CHANGE_WORDS.test(rest) || NEGATION.test(rest)) return false;
  // What is left: only yes words and filler.
  const words = rest.replace(/[^\p{L}\p{N}'\s-]/gu, ' ').split(/\s+/).filter(Boolean);
  return words.some((w) => GO_WORDS.has(w)) && words.every((w) => GO_WORDS.has(w) || FILLER.has(w));
}

export type SendWay = 'whatsapp' | 'email' | 'both' | 'none';

const SAYS_NOT_SENT = /don'?t send|do not send|not send|without sending|no need to send|not now|\blater\b|\bskip\b|just (make|save|create)|\bsave (it )?only\b/;

/**
 * The way to send it that the person's words name. With a "no" or "not" in them, no way is read from them
 * ("don't send the proforma by email, just save it" is not sent; "their WhatsApp isn't working, email it"
 * names none): only "not sent", or nothing, and the AI asks. A bare "no", "create it" or "save it" means
 * not sent only as the answer to how to send it (`atSend`). Null when no way is named.
 */
export function personWay(text: string, atSend = false): SendWay | null {
  const t = text.toLowerCase().trim();
  const bare = atSend && /^(no|none|nope|create|save|make)\b/.test(withoutContacts(t).trim());
  if (/\b(?:no|not|never|don'?t|do not|without)\b|n't\b/.test(withoutContacts(t))) return SAYS_NOT_SENT.test(t) || bare ? 'none' : null;
  const mail = /e-?mail|\bmail\b/.test(t) || emailsIn(t).length > 0;
  const wa = /whats\s?app|\bwhatsup\b|\bwa\b/.test(t) || phonesIn(t).length > 0;
  if (/\bboth\b/.test(t) || (mail && wa)) return 'both';
  if (wa) return 'whatsapp';
  if (mail) return 'email';
  return SAYS_NOT_SENT.test(t) || bare ? 'none' : null;
}

/** The way an answer the AI gives at "how to send it" chooses: a button, or words as the tool reads them. */
export function wayOf(a: BotAnswer): SendWay | null {
  if (a.choice?.startsWith('send:')) {
    const w = a.choice.slice(5);
    return w === 'whatsapp' || w === 'email' || w === 'both' || w === 'none' ? w : null;
  }
  return a.text ? personWay(a.text, true) : null;
}

/**
 * Whether this message is the person's go-ahead for the proforma (or invoice) they have in front of them at
 * this step: a yes at the review; at "how to send it", the way or a yes; the address or number asked for. A
 * question, or anything asking for a change, is not. At the reason for a change, their answer is the reason.
 */
export function goAhead(step: string, text: string): boolean {
  const t = text.trim();
  // The reason for a change is theirs, so its words may ask for changes; but not "wait, don't save yet".
  if (step === 'edit-reason') return !!t && !t.endsWith('?') && !HOLD_IT.test(t.replace(NOT_SENT, ' '));
  if (!t || t.endsWith('?') || CHANGE_WORDS.test(withoutContacts(t).replace(NO_CHANGES, ' '))) return false;
  if (step === 'review' || step === 'inv-review') return saysGo(t);
  if (step === 'send' || step === 'inv-send') return personWay(t, true) !== null || saysGo(t);
  if (step === 'email' || step === 'inv-email') return emailsIn(t).length > 0;
  if (step === 'phone' || step === 'inv-phone') return phonesIn(t).length > 0;
  return false;
}

/** Whether an answer at this step moves the proforma (or invoice) on towards being saved. */
export function movesToSave(step: string, a: BotAnswer): boolean {
  if (SAVING_STEPS.has(step)) return !(a.choice && WAY_BACK.test(a.choice));
  if (step === 'review') return a.choice ? a.choice === 'review:ok' : saysGo(a.text ?? '');
  if (step === 'inv-review') return a.choice ? a.choice === 'inv:ok' : saysGo(a.text ?? '');
  return false;
}

/** Which document the conversation is on: a proforma being made, one being changed (each save its own), one being invoiced. */
const docBase = (st: BotState) => `${st.key}|${st.revision}|${st.editOf?.salesOrderId ?? ''}|${st.source?.salesOrderId ?? ''}`;
/** The document and its customer: what was said about one customer's proforma is not said about another's. */
export const docOf = (st: BotState) => `${docBase(st)}|${st.customer ? st.customer.id ?? `new:${st.customer.name.slice(0, 40)}` : ''}`;

/** Everything about the document that is saved: if any of it changes, it is not what the person said yes to. */
export function docPrint(st: BotState): string {
  const c = st.customer;
  return JSON.stringify([
    docOf(st), st.invoiceType, st.exportWithTax, st.paymentTerms,
    c ? [c.id, c.name, c.gstin, c.stateCode, c.address, c.city, c.pincode, c.country ?? null] : null,
    st.lines.map((l) => [l.itemId, l.name, l.details ?? null, l.qty, l.ratePaise, l.discountPct, l.gstRatePct, l.hsnSac, l.uqc, l.taxPref ?? null, l.free ?? false]),
  ]);
}

/** What the person has agreed to in this message, and their words about this document. */
export interface Consent {
  /** The document as it was in front of them when they wrote, if it was; null otherwise. */
  print: string | null;
  /** Their message is a go-ahead for it. */
  yes: boolean;
  prior: BotState | null;
  /** Their messages about this document (and its customer), oldest first, this one last. */
  words: string[];
  /** They wrote at "how to send it": a bare "no" or "save it" is the answer to it. */
  atSend: boolean;
  /** They wrote at the reason for a change: their message is the reason, and only a way named in it sends it. */
  atReason: boolean;
}

export function consentOf(prior: BotState | null, text: string): Consent {
  const seen = !!prior && SEEN_STEPS.has(prior.step);
  const earlier = prior ? wordsAbout(prior) : [];
  const atReason = prior?.step === 'edit-reason';
  return {
    print: seen ? docPrint(prior!) : null, yes: seen && goAhead(prior!.step, text), prior,
    words: atReason ? [text] : [...earlier, text], atSend: prior?.step === 'send' || prior?.step === 'inv-send', atReason,
  };
}

/**
 * The person's earlier messages about this document and its customer: those said with it, and those said
 * before the customer was settled (none chosen yet, or this new one by name before the form saved it), so
 * long as no other customer was chosen in between.
 */
function wordsAbout(st: BotState): string[] {
  const base = `${docBase(st)}|`;
  const mine = docOf(st);
  const sameBase = st.chat.filter((m) => m.doc?.startsWith(base));
  const customerOf = (doc: string) => doc.slice(base.length);
  const another = sameBase.some((m) => m.doc !== mine && customerOf(m.doc!) !== '' && !customerOf(m.doc!).startsWith('new:'));
  const unsettled = (doc: string) => customerOf(doc) === '' || (!!st.customer && customerOf(doc) === `new:${st.customer.name.slice(0, 40)}`);
  return sameBase.filter((m) => m.who === 'me' && (m.doc === mine || (!another && unsettled(m.doc!)))).map((m) => m.text);
}

/** The latest way to send it the person named, this message first. */
const namedWay = (c: Consent) => c.words.reduceRight<SendWay | null>((got, w, i) => got ?? personWay(w, c.atSend && i === c.words.length - 1), null);
/** They were asked for the address or number: the way was chosen already (by them, or from their words). */
const atContact = (c: Consent) => !!c.prior && ['email', 'phone', 'inv-email', 'inv-phone'].includes(c.prior.step);

/** An address or number the person gave, or the customer's on file. */
function contactOk(c: Consent, st: BotState, kind: 'email' | 'phone', value: string | null): boolean {
  if (!value) return false;
  if (kind === 'email') {
    const v = value.toLowerCase();
    return v === st.customer?.email?.toLowerCase() || c.words.some((w) => emailsIn(w).includes(v));
  }
  // The number on file as it is kept, or as read; one the person gave, as read.
  if (st.customer?.phone && value.trim() === st.customer.phone.trim()) return true;
  const v = findPhone(value);
  return !!v && (v === findPhone(st.customer?.phone ?? '') || c.words.some((w) => phonesIn(w).includes(v)));
}

/** Why this may not be saved (or sent) now, or null when the person has agreed to exactly this. */
export function saveRefusal(c: Consent, st: BotState): string | null {
  if (!c.yes || c.print === null) return 'you have not said yes to it yet';
  if (docPrint(st) !== c.print) return 'it has changed since your yes, so check it and say yes again';
  if (st.editOf && (st.reason ?? null) !== (c.prior?.reason ?? null) && !c.atReason) return 'the reason for the change is yours to give';
  return sendRefusal(c, st);
}

/** Why it may not be sent this way, to this address or number: the way theirs, the address or number theirs or on file. */
export function sendRefusal(c: Consent, st: BotState): string | null {
  if (st.sendBy !== namedWay(c) && !(atContact(c) && st.sendBy === c.prior!.sendBy)) return 'you have not said how to send it';
  if ((st.sendBy === 'email' || st.sendBy === 'both') && !contactOk(c, st, 'email', st.email)) return 'that email address is not one you gave or one on file';
  if ((st.sendBy === 'whatsapp' || st.sendBy === 'both') && !contactOk(c, st, 'phone', st.phone)) return 'that WhatsApp number is not one you gave or one on file';
  return null;
}

/**
 * The books, as the AI's answers reach them: nothing is saved, changed, invoiced or sent unless the person
 * agreed to exactly that in this message. The tool says the refusal to the person and goes back to the review.
 */
export function guardedPort(port: ProformaPort, consent: Consent): ProformaPort {
  const refuse = (why: string | null) => { if (why) throw Object.assign(new Error(`not saved yet: ${why}.`), { status: 409 }); };
  // What was saved in this message with the person's yes: its send follows (the tool clears a change's
  // marks before sending it), and is checked for the way and the address or number alone.
  const approved = new Set<string>();
  const save = <R,>(fn: (st: BotState) => Promise<R>, id: (r: R) => string) => async (st: BotState): Promise<R> => {
    refuse(saveRefusal(consent, st));
    const r = await fn(st);
    approved.add(id(r));
    return r;
  };
  const send = <M,>(fn: (st: BotState, made: M) => Promise<PortSent>, id: (m: M) => string) => async (st: BotState, made: M): Promise<PortSent> => {
    refuse(approved.has(id(made)) ? sendRefusal(consent, st) : saveRefusal(consent, st));
    return fn(st, made);
  };
  return {
    ...port,
    create: save((st) => port.create(st), (r) => `so:${r.salesOrderId}`),
    update: save((st) => port.update(st), (r) => `so:${r.salesOrderId}`),
    makeInvoice: save((st) => port.makeInvoice(st), (r) => `inv:${r.invoiceId}`),
    send: send((st, made: PortCreated) => port.send(st, made), (m) => `so:${m.salesOrderId}`),
    sendInvoice: send((st, made: PortInvoiced) => port.sendInvoice(st, made), (m) => `inv:${m.invoiceId}`),
  };
}

/** Choices the tool takes by id beside its buttons: what the books' look-ups found. */
const ID_PICKS: Record<string, RegExp> = {
  company: /^cust:\d+$/, 'company-pick': /^cust:\d+$/, product: /^item:\d+$/, 'inv-pick': /^pi:\d+$/, 'edit-pick': /^edit:\d+$/,
};

const TOOLS: ToolSpec[] = [
  {
    name: 'answer_question',
    description:
      'Answer the proforma tool\'s current question for the person, as they would: pick one of its options by id, or type text '
      + '("10", "5%", "33AABCR1234A1Z5", "Net 30", an email address, a phone number, a product name, a description). '
      + 'One answer per call; call again for the next question. Returns where the tool is now, what it said, and its next question with options. '
      + 'for_step must be the step the tool is at, or the answer is not given.',
    parameters: {
      type: 'object',
      properties: {
        for_step: { type: 'string', description: 'The step the tool is at now, as the last result gave it (for example "company" or "qty").' },
        choice: { type: 'string', description: 'The id of the option to pick, exactly as given (for example "type:b2b", "cust:11", "item:4", "disc:none").' },
        text: { type: 'string', description: 'What to type, when no option fits.' },
      },
      required: ['for_step'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_customers',
    description: 'Look up the business\'s customers by name, part of a name or GST number: their id (pick one at question 2 with choice "cust:<id>"), GST number, city and state, and the kind of customer.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'A name, the first letters of one, or a GST number.' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_items',
    description: 'Look up products and services in Items by name: their id (pick one at question 6 with choice "item:<id>", once goods or service is answered), rate, unit, HSN or SAC code, GST rate, stock on hand and description.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A product or service name, or part of one.' },
        kind: { type: 'string', enum: ['goods', 'service'], description: 'Only goods, or only services.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'start_over',
    description: 'Drop this proforma and start a new one from question 1. Only when the person asks for a new or different proforma.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function systemPrompt(port: ProformaPort): string {
  return `You are the proforma assistant in Rekonza, the accounting software of ${port.orgName}. You talk with someone at the business and make proforma invoices with them. You can also change a proforma already made, and turn a proforma into the tax invoice.

How you work
- A proforma tool does the work and checks everything against the books. It asks 12 questions: 1 the type of invoice (B2B, B2C, Export, SEZ, Bill of Supply); 2 the customer (an existing one, or a new one); 3 their GST number (or the country, for an export); 4 the address; 5 goods or service; 6 the product; 7 the description printed under it; 8 the quantity; 9 the discount, then whether there is another product; 10 the payment terms; 11 the review; 12 how to send it.
- Answer the tool's questions for the person with answer_question, from what they said: one answer per call, in order, as many calls as their message covers. Pick an option by its id when one fits; otherwise pass text as a person would type it. Always give for_step, the step the tool is at.
- Do not answer for the person what they did not say. When the tool reaches a question their message does not answer, stop and ask them that, in plain words. If the tool's question has buttons, the person sees them under your reply, so do not list every option.
- The type of invoice: from what they said when it is clear (a registered business is B2B; a person or shop with no GST number is B2C; a buyer abroad is Export); if not clear, ask.
- Use find_customers and find_items to look up names, GST numbers, prices, stock and descriptions, and to answer questions about them.
- Never invent a customer, product, price, GST rate, stock figure, PI number or total: say only what the tools return. When something is not in the books, say so; a new product is added through the tool's questions.
- A new customer is made on the New Customer form: when the tool offers "Open the New Customer form", tell the person to tap it, fill in the form and save; the conversation carries on by itself once it is saved. You cannot fill in that form.
- Nothing is saved until the person confirms. When the tool shows the review, tell them to check the proforma shown and say yes, or say what to change. Only after they say yes may you choose "Looks right" (or "Save changes") and the way to send it. The tool refuses these until the person has said yes to the proforma in front of them; and once anything is changed, they must see it again and say yes again.
- How to send it, and the email address or WhatsApp number, come only from the person: ask when they have not said. A number or address they give is where it goes.
- The reason for a change to a proforma is the person's: ask it, never choose one.
- To change something at the review, use the tool's change options (review:change, then the change menu).
- If they ask for something this assistant does not do (a quote, a bill, a report, a payment), tell them Ask AI or the screen does that.

How you write
- Short, friendly, plain English. The person may write in English mixed with Tamil or Hindi: understand it, and reply in English.
- No short forms: units in full (10 Numbers, 5 Metres), "GST number", "Letter of Undertaking (LUT)". Amounts in rupees as the tool gives them.
- Say briefly what you filled in, then the one thing you need next. At most 80 words, unless you list the lines.
- Use **bold** for the customer, products and amounts that matter. No tables and no headings.

Today is ${port.today}.`;
}

// ── What the model reads ────────────────────────────────────────────────────

const inr = (paise: number) => formatINR(paise);

function optionsLine(options: BotOption[]): string {
  return options.slice(0, 60).map((o) => `${o.id} = "${o.label}"${o.hint ? ` (${o.hint.slice(0, 60)})` : ''}${o.href ? ' [opens a page: the person taps it]' : ''}`).join('; ');
}

function cardLine(card: BotCard): string {
  switch (card.type) {
    case 'customer': {
      const c = card.customer;
      return `customer card: ${c.name}${c.id ? ` (id ${c.id})` : ' (new)'}; GST number ${c.gstin ?? 'none'}; ${[c.address, c.city, card.stateName].filter(Boolean).join(', ')}`;
    }
    case 'stock':
      return `stock card: ${card.name}: ${qtyWithUnit(card.onHand, card.uqc)} on hand, ${qtyWithUnit(card.onOrders, card.uqc)} on orders, ${inr(card.ratePaise)}`;
    case 'preview': {
      const p = card.preview;
      const lines = p.lines.map((l, i) => `${i + 1}) ${l.name} × ${qtyWithUnit(l.qty, l.uqc)} at ${inr(l.ratePaise)}${l.discountPct ? `, ${l.discountPct}% off` : ''} = ${inr(l.totalPaise)}${l.details ? ` [${l.details.replace(/\n/g, ' / ').slice(0, 120)}]` : ''}`).join('; ');
      return `preview card (${p.title ?? 'Proforma'}${p.typeLabel ? `, ${p.typeLabel}` : ''}): ${p.customerName}; ${p.taxLabel}; lines: ${lines}; total ${inr(p.totalPaise)}; payment terms ${p.paymentTerms ?? 'none'}${p.adds.length ? `; also adds ${p.adds.join(', ')}` : ''}`;
    }
    case 'done':
      return `done card: ${card.proformaNumber} on ${card.salesOrderNumber} for ${card.customerName}, ${inr(card.totalPaise)}${card.edited ? ' (changed)' : ''}${card.sent.length ? `; sent: ${card.sent.join(', ')}` : '; not sent'}`;
    case 'invoiced':
      return `invoice card: ${card.invoiceNumber} from ${card.proformaNumber} for ${card.customerName}, ${inr(card.totalPaise)}${card.heldForApproval ? ' (held for approval)' : ''}${card.sent.length ? `; sent: ${card.sent.join(', ')}` : ''}`;
  }
}

/** The proforma as it stands, in a few lines. */
function standing(st: BotState): string {
  const out: string[] = [];
  out.push(`type of invoice: ${st.invoiceType ?? 'not answered'}${st.exportWithTax === null ? '' : st.exportWithTax ? ' (IGST paid)' : ' (under the LUT)'}`);
  const c = st.customer;
  out.push(`customer: ${c ? `${c.name}${c.id ? ` (id ${c.id})` : ' (new, not saved yet)'}, GST number ${c.gstin ?? 'none'}, ${c.city ?? ''} ${c.stateCode ? stateName(c.stateCode) : ''}`.trim() : 'not chosen'}`);
  out.push(`lines: ${st.lines.length ? st.lines.map((l, i) => `${i + 1}) ${l.name} × ${qtyWithUnit(l.qty, l.uqc)} at ${inr(l.ratePaise)}${l.discountPct ? `, ${l.discountPct}% off` : ''}${l.details ? `, description "${l.details.replace(/\n/g, ' / ').slice(0, 80)}"` : ''}`).join('; ') : 'none yet'}`);
  if (st.draft?.name) out.push(`being added: ${st.draft.name}${st.draft.qty ? ` × ${st.draft.qty}` : ''}`);
  out.push(`payment terms: ${st.paymentTerms === null ? 'not asked yet' : st.paymentTerms ? termsText(st.paymentTerms) : 'none'}`);
  if (st.sendBy) out.push(`send by: ${st.sendBy}${st.email ? `, ${st.email}` : ''}${st.phone ? `, ${st.phone}` : ''}`);
  if (st.editOf) out.push(`changing: ${st.editOf.proformaNumber} (sales order ${st.editOf.salesOrderNumber})`);
  if (st.result) out.push(`made: ${st.result.proformaNumber} on sales order ${st.result.salesOrderNumber}, ${inr(st.result.totalPaise)}`);
  if (st.source) out.push(`invoicing: ${st.source.proformaNumber} for ${st.source.customerName}`);
  return out.join('\n');
}

/** What the engine said and asks now, for the model. */
function brief(st: BotState, messages: BotMessage[], input: { kind: BotInputKind }): string {
  const q = QUESTION_OF[st.step];
  const out: string[] = [`now at step: ${st.step}${q ? ` (question ${q} of 12)` : ''}${isFinalStep(st.step) ? ' (finished)' : ''}`];
  for (const m of messages) {
    if (m.text) out.push(`${m.tone === 'warn' || m.tone === 'error' ? 'WARNING: ' : ''}${m.text.replace(/\s+/g, ' ').slice(0, 600)}`);
    if (m.card) out.push(cardLine(m.card));
    if (m.options?.length) out.push(`options: ${optionsLine(m.options)}`);
    if (m.links?.length) out.push(`links shown: ${m.links.map((l) => l.label).join(', ')}`);
  }
  out.push(`the box takes: ${input.kind === 'none' ? 'nothing typed (buttons only)' : input.kind}`);
  return out.join('\n');
}

function customerWords(c: PortCustomer): string {
  const kind = c.treatment === 'overseas' ? 'abroad' : c.treatment === 'consumer' ? 'a consumer' : c.treatment === 'unregistered' ? 'not registered for GST'
    : c.treatment.startsWith('sez') ? 'in a Special Economic Zone' : 'a registered business';
  return `id ${c.id}: ${c.name}; GST number ${c.gstin ?? 'none'}; ${[c.city, c.stateCode ? stateName(c.stateCode) : null].filter(Boolean).join(', ') || 'no address'}; ${kind}`;
}

async function itemWords(port: ProformaPort, i: PortItem, withStock: boolean): Promise<string> {
  const per = uqcWords(i.uqc, 1) || 'unit';
  const stock = withStock && i.kind === 'goods' ? await port.stock(i.id).catch(() => null) : null;
  return [
    `id ${i.id}: ${i.name}`, i.kind, `${inr(i.ratePaise)} a ${per.toLowerCase()}`,
    i.hsnSac ? `${i.kind === 'service' ? 'SAC' : 'HSN'} ${i.hsnSac}` : null,
    `GST ${i.gstRatePct}%${i.taxPref && i.taxPref !== 'taxable' ? ` (${i.taxPref})` : ''}`,
    stock ? `${qtyWithUnit(stock.onHand, i.uqc)} in stock, ${qtyWithUnit(stock.onOrders, i.uqc)} on orders` : null,
    i.description ? `description "${i.description.replace(/\s+/g, ' ').slice(0, 120)}"` : null,
  ].filter(Boolean).join('; ');
}

// ── One message, answered ───────────────────────────────────────────────────

/** Tool calls of any kind for one message: look-ups as well as answers. */
export const AGENT_MAX_TOOL_CALLS = 48;

export async function proformaAgentTurn(
  port: ProformaPort,
  provider: AiProvider,
  prior: BotState | null,
  text: string,
  signal?: AbortSignal,
): Promise<BotTurn> {
  // What the person agrees to in this message, read before anything is answered for them.
  const consent = consentOf(prior, text);
  const books = guardedPort(port, consent);
  const memory = prior?.chat ?? [];

  // Where the conversation is: a new one starts at question 1, as the engine starts it.
  let st: BotState;
  let current: BotMessage[];
  let input: { kind: BotInputKind; placeholder: string };
  if (prior) {
    st = structuredClone(prior);
    const asked = await askNow(port, st);
    current = asked.messages;
    input = asked.input;
  } else {
    const first = await proformaTurn(port, null, null);
    st = first.state;
    current = first.messages.filter((m) => m.options?.length || m.card);
    input = first.input;
  }

  /** The cards from the books shown under the reply, each with the document as it was when it came. */
  const cards = new Map<'customer' | 'stock' | 'preview', { card: BotCard; print: string }>();
  /** What was made or invoiced in this message: always shown. */
  const made: BotCard[] = [];
  /** The books' own problems: a save refused or failed, a send that failed, an invoice held. */
  const problems: BotMessage[] = [];
  const links: BotLink[] = [];
  let answers = 0;
  let calls = 0;

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt(port) },
    ...memory.map((m): ChatMessage => (m.who === 'me' ? { role: 'user', content: m.text } : { role: 'assistant', content: m.text })),
    { role: 'system', content: `The proforma so far:\n${standing(st)}\n\nThe tool, now:\n${brief(st, current, input)}` },
    { role: 'user', content: text },
  ];

  const answerQuestion = async (args: { for_step?: unknown; choice?: unknown; text?: unknown }): Promise<string> => {
    const forStep = typeof args.for_step === 'string' ? args.for_step : '';
    const choice = typeof args.choice === 'string' && args.choice.trim() ? args.choice.trim().slice(0, 80) : null;
    // A choice is the answer: text with it is dropped, as the screen never sends both.
    const a: BotAnswer = choice ? { choice } : typeof args.text === 'string' && args.text.trim() ? { text: args.text.trim().slice(0, 1000) } : {};
    if (!a.choice && !a.text) return 'Not given: pass a choice or text.';
    if (forStep !== st.step) return `Not given: the tool is at step "${st.step}", not "${forStep}".\n${brief(st, current, input)}`;
    if (a.choice) {
      const offered = current.flatMap((m) => m.options ?? []).find((o) => o.id === a.choice);
      if (offered?.href) return `Not given: "${offered.label}" opens a page. The person taps it themselves; tell them to.`;
      if (!offered && !ID_PICKS[st.step]?.test(a.choice)) return `Not given: "${a.choice}" is not one of the tool's options now.\n${brief(st, current, input)}`;
    }
    if (st.step === 'edit-reason' && a.choice !== 'edit:cancel') {
      if (!consent.atReason) return 'Not given: the reason for the change is the person\'s. Ask them why they are changing it (the reasons show as buttons).';
      if (!consent.yes) return 'Not given: they have not given the reason yet (or asked to wait). Ask them why they are changing it.';
      // Their own words are the reason kept in the audit trail, whatever the AI would have picked.
      delete a.choice;
      a.text = text.trim().slice(0, 500);
    }
    if (movesToSave(st.step, a)) {
      if (!consent.yes || consent.print === null || docPrint(st) !== consent.print) {
        return 'Refused: nothing is saved or sent until the person says yes to the proforma in front of them. Show them where it stands and ask them to check it and confirm (they can also tap the button).';
      }
      if (st.step === 'send' || st.step === 'inv-send') {
        const way = wayOf(a);
        if (way && way !== namedWay(consent) && !(atContact(consent) && way === consent.prior!.sendBy)) {
          return 'Refused: the person has not said how to send it. Ask them: on WhatsApp, by email, both, or not sent yet (the buttons show under your reply).';
        }
        // A number or address the person gave is where it goes, not the one on file (one typed with the answer the tool reads itself).
        const said = consent.words.slice().reverse();
        if ((way === 'whatsapp' || way === 'both') && !phonesIn(a.text ?? '').length) st.phone = said.map((w) => phonesIn(w)[0]).find(Boolean) ?? st.phone;
        if ((way === 'email' || way === 'both') && !emailsIn(a.text ?? '').length) st.email = said.map((w) => emailsIn(w)[0]).find(Boolean) ?? st.email;
      }
      const typed = a.text ?? '';
      if (emailsIn(typed).some((e) => !contactOk(consent, st, 'email', e)) || phonesIn(typed).some((p) => !contactOk(consent, st, 'phone', p))) {
        return 'Refused: an email address or WhatsApp number is only one the person gave or one on file. Ask them for it.';
      }
    }
    if (++answers > AGENT_MAX_ANSWERS) return 'Refused: that is enough answers for one message. Tell the person where it stands and ask the next thing.';
    const at = st.step;
    const t = await proformaTurn(books, st, a);
    st = t.state;
    current = t.messages;
    input = t.input;
    for (const m of t.messages) {
      if (m.card?.type === 'done' || m.card?.type === 'invoiced') made.push(m.card);
      else if (m.card) cards.set(m.card.type, { card: m.card, print: docPrint(st) });
      for (const l of m.links ?? []) if (!links.some((x) => x.href === l.href)) links.push(l);
      // A save refused or failed, a send that failed, an invoice held: said in the books' own words too.
      if (m.text && (m.tone === 'error' || (m.tone === 'warn' && SAVING_STEPS.has(at))) && !problems.some((p) => p.text === m.text)) problems.push(m);
    }
    return brief(st, t.messages, t.input);
  };

  const run = async (call: ToolCall): Promise<string> => {
    if (++calls > AGENT_MAX_TOOL_CALLS) return 'Refused: that is enough look-ups for one message. Tell the person where it stands.';
    let args: Record<string, unknown> = {};
    try {
      args = call.arguments ? JSON.parse(call.arguments) : {};
    } catch {
      return 'The arguments were not valid JSON.';
    }
    switch (call.name) {
      case 'answer_question':
        return answerQuestion(args);
      case 'find_customers': {
        const query = String(args.query ?? '').trim().slice(0, 100);
        if (!query) return 'Give a name or GST number.';
        const all = await port.customers();
        const byGst = /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/i.test(query) ? all.filter((c) => c.gstin?.toUpperCase() === query.toUpperCase()) : [];
        const lower = query.toLowerCase();
        const starting = all.filter((c) => [c.name, c.legalName, c.tradeName].some((n) => n?.toLowerCase().replace(/^m\/s\.?\s*/, '').startsWith(lower)));
        const ranked = rankByName(query, all, (c) => [c.name, c.legalName, c.tradeName], { limit: 8, floor: 0.5 }).map((r) => r.row);
        const found = [...new Map([...byGst, ...starting, ...ranked].map((c) => [c.id, c])).values()].slice(0, 8);
        return found.length ? found.map(customerWords).join('\n') : `No customer's name fits "${query}".`;
      }
      case 'find_items': {
        const query = String(args.query ?? '').trim().slice(0, 100);
        if (!query) return 'Give a product or service name.';
        const kinds: ('goods' | 'service')[] = args.kind === 'goods' || args.kind === 'service' ? [args.kind] : ['goods', 'service'];
        const all = (await Promise.all(kinds.map((k) => port.items(k)))).flat();
        const ranked = rankByName(query, all, (i) => [i.name, i.sku], { limit: 6, floor: 0.45 }).map((r) => r.row);
        const lower = query.toLowerCase();
        const containing = all.filter((i) => i.name.toLowerCase().includes(lower));
        const found = [...new Map([...ranked, ...containing].map((i) => [i.id, i])).values()].slice(0, 6);
        if (!found.length) return `Nothing in Items fits "${query}".`;
        return (await Promise.all(found.map((i, n) => itemWords(port, i, n < 4)))).join('\n');
      }
      case 'start_over': {
        const t = await proformaTurn(port, null, null);
        st = t.state;
        current = t.messages.filter((m) => m.options?.length || m.card);
        input = t.input;
        // What was made before stays shown; the cards of the old one go.
        cards.clear();
        return `A new proforma.\n${brief(st, current, input)}`;
      }
      default:
        return `There is no tool called ${call.name}.`;
    }
  };

  let reply = '';
  let failed: Error | null = null;
  for (let n = 0; n < AGENT_MAX_MODEL_CALLS; n++) {
    const last = n === AGENT_MAX_MODEL_CALLS - 1;
    let res: Awaited<ReturnType<AiProvider['chat']>>;
    try {
      res = await provider.chat({ messages, tools: TOOLS, toolChoice: last ? 'none' : 'auto', maxOutputTokens: 2000, signal });
    } catch (err) {
      if (signal?.aborted) throw err;
      failed = err as Error;
      break;
    }
    if (!res.toolCalls.length || last) {
      reply = res.text.trim();
      break;
    }
    messages.push({ role: 'assistant', content: res.text || null, toolCalls: res.toolCalls });
    // In the order asked: each answer depends on where the one before left the tool. The books' own
    // errors are not the AI's: they go up as the engine's would.
    for (const call of res.toolCalls) {
      messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: await run(call) });
    }
  }
  if (failed) {
    console.warn('[proforma-agent] the AI failed:', failed.message);
    // The AI did not answer: what was typed is read by the engine's own rules, as before.
    if (!answers) {
      const t = await proformaTurn(port, prior, { text });
      const state = { ...t.state, chat: remember(memory, prior, t.state, text, null) };
      return { ...t, state, messages: [{ text: 'The AI is not answering just now, so I read that the usual way.', tone: 'warn' }, ...t.messages], input: aiInput(t.input), ai: true };
    }
    reply = 'The AI stopped part way. Here is where the proforma stands: carry on from the question below.';
  }
  // No words from the AI: the tool's own question (the last one asked, not the greeting before it).
  if (!reply) reply = current.filter((m) => m.options?.length || m === current.at(-1)).at(-1)?.text || 'Carry on from the question below.';

  // What the person sees: the AI's words; what was made; the cards from the books that still hold (the
  // customer chosen, the stock of the product being added, the preview to check, only as it stands now);
  // the books' own problems; the buttons of the question the tool is at, and the links to what was made.
  const now = docPrint(st);
  const keep = (k: 'customer' | 'stock' | 'preview') => {
    const c = cards.get(k);
    if (!c || isFinalStep(st.step)) return null;
    if (c.card.type === 'customer') return st.customer && (c.card.customer.id ?? null) === (st.customer.id ?? null) && c.card.customer.name === st.customer.name ? c.card : null;
    if (c.card.type === 'stock') return ['desc', 'qty', 'discount'].includes(st.step) && st.draft?.name === c.card.name ? c.card : null;
    // The preview to check; or, changing a proforma, the one as it stands beside the change menu.
    return (SEEN_STEPS.has(st.step) || (st.step === 'change' && !!st.editOf)) && c.print === now ? c.card : null;
  };
  const shown = [...made, ...(['customer', 'stock', 'preview'] as const).map(keep).filter((c): c is BotCard => !!c)];
  const out: BotMessage[] = [{ text: reply, ...(shown[0] ? { card: shown[0] } : {}) }];
  for (const c of shown.slice(1)) out.push({ text: '', card: c });
  out.push(...problems);
  const options = current.filter((m) => m.options?.length).at(-1)?.options ?? [];
  const tail = out[out.length - 1];
  if (options.length) tail.options = options;
  if (links.length) tail.links = links;

  st.chat = remember(memory, prior, st, text, reply);
  if (!BotStateSchema.safeParse(st).success) {
    const back = prior ? structuredClone(prior) : (await proformaTurn(port, null, null)).state;
    const asked = await askNow(port, back);
    return { state: back, messages: [{ text: "I couldn't use that. Try it another way, or tap Start over.", tone: 'warn' }, ...asked.messages], input: aiInput(asked.input), demo: port.demo, ai: true };
  }
  return { state: st, messages: out, input: aiInput(input), demo: port.demo, ai: true };
}

/**
 * The AI's memory: this message and its reply added, the latest few kept, each marked with the document it
 * was about: the one it ended on, or, when it went on to another document, the one it began on.
 */
function remember(memory: BotState['chat'], prior: BotState | null, st: BotState, text: string, reply: string | null): BotState['chat'] {
  const doc = docOf(prior && docBase(prior) !== docBase(st) ? prior : st);
  return [
    ...memory,
    { who: 'me' as const, text: text.slice(0, CHAT_TEXT_CHARS), doc },
    ...(reply ? [{ who: 'ai' as const, text: reply.slice(0, CHAT_TEXT_CHARS), doc }] : []),
  ].slice(-CHAT_TURNS);
}

/** A new conversation, with the AI on: everything may be said at once, shown with a customer and a product of this book. */
export async function aiOpening(port: ProformaPort): Promise<BotMessage> {
  const [who, what] = await Promise.all([
    port.recentCustomers().then((r) => r[0]?.name ?? null).catch(() => null),
    port.popularItems('goods').then((r) => r[0]?.name ?? null).catch(() => null),
  ]);
  const example = `Proforma for ${who ?? 'the customer'}, 10 ${what ?? 'of the product'} at 5% off, net 30, send on WhatsApp`;
  return { text: `You can also just tell me everything in your own words, like **"${example}"**. I fill in what I can from your books and ask only what is missing.` };
}

/** With the AI, anything may be typed at any question: the box is always open (a description keeps its lines). */
export function aiInput(input: { kind: BotInputKind; placeholder: string }): { kind: BotInputKind; placeholder: string } {
  return input.kind === 'longtext'
    ? input
    : { kind: 'text', placeholder: input.kind === 'none' ? 'Type here, or tap a button' : `${input.placeholder} — or say it in your own words` };
}
