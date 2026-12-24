'use client';

// ─────────────────────────────────────────────────────────────────────────────
// The proforma assistant: a conversation that ends in a proforma invoice.
//
// It asks the client's questions one at a time (lib/ai/proforma-bot.ts),
// with a button for each likely answer, and takes typed answers too. The
// server reads each answer and asks the next question (POST /api/ai/proforma);
// this screen holds the conversation, shows the cards — the customer the
// GSTIN found, the stock, the proforma before it is made — and lets a person
// step back an answer or start over. Nothing is saved until the last answer.
//
// It is used in the corner assistant, on the assistant's page and from the
// sales order list, and it spends no AI credits. The same conversation turns
// a proforma into the tax invoice: which proforma, the invoice, then send.
//
// A new customer is filled in on the New Customer form, in a tab of its own;
// the form says on a BroadcastChannel when it saves, and the conversation
// carries on with that customer. Units show in words, never their codes.
// ─────────────────────────────────────────────────────────────────────────────

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp, CheckCircle2, ExternalLink, FileText, Loader2, MessageSquareText, Package, RotateCcw, Undo2, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api/client';
import { formatINR } from '@/lib/money';
import { uqcWords } from '@/lib/tax/uqc';
import { cn } from '@/lib/utils';
import {
  INVOICE_STEP_COUNT, INVOICE_STEP_OF, PROFORMA_CHANNEL, QUESTION_COUNT, QUESTION_OF, isFinalStep, isInvoiceStep,
  type BotAnswer, type BotCard, type BotMessage, type BotTurn, type ProformaChannelMessage,
} from '@/lib/ai/proforma-bot';
import { Markdown } from './markdown';

type Entry =
  | { id: number; who: 'bot'; msg: BotMessage; turn: number }
  | { id: number; who: 'me'; text: string };

interface Step {
  turn: BotTurn;
  /** How long the conversation was when this turn's question stood last. */
  length: number;
}

const qty = (n: number) => (Number.isInteger(n) ? n.toLocaleString('en-IN') : n.toLocaleString('en-IN', { maximumFractionDigits: 3 }));
/** "4 Numbers", "1 Set": a quantity with its unit in words. */
const qtyUnit = (n: number, uqc: string) => `${qty(n)} ${uqcWords(uqc, n)}`.trim();
/** "per set", "per metre"; a count, or no unit: "per unit". */
const perUnit = (uqc: string) => {
  const w = uqcWords(uqc, 1);
  return `per ${!w || /^(nos|numbers?)$/i.test(uqc.trim()) ? 'unit' : w.toLowerCase()}`;
};

const dmy = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');

export function ProformaBot({
  variant = 'compact',
  seed,
  onClose,
  onAsk,
  onFinished,
}: {
  /** Compact in the corner panel, wider on the assistant's page. */
  variant?: 'compact' | 'full';
  /** What was typed to start it ("a proforma for Ravi Motors"): question 1 may be answered already. */
  seed?: string | null;
  onClose?: () => void;
  /** Back to asking about the books, where that is on. */
  onAsk?: () => void;
  /** A proforma or invoice made (true: opening the assistant again starts a new one), or the conversation gone on from it (false). */
  onFinished?: (final: boolean) => void;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [turn, setTurn] = useState<BotTurn | null>(null);
  const [turnNo, setTurnNo] = useState(0);
  const [past, setPast] = useState<Step[]>([]);
  const [busy, setBusy] = useState(false);
  // What is waited on: something typed, which the AI reads when it is on (a button answers at once).
  const [typed, setTyped] = useState(false);
  const [input, setInput] = useState('');
  const nextId = useRef(1);
  const turnRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const started = useRef(false);
  // Read when a turn comes back, so the latest one is called.
  const finished = useRef(onFinished);
  finished.current = onFinished;

  const post = useCallback(async (state: BotTurn['state'] | null, answer: BotAnswer | null, shown: string | null) => {
    setBusy(true);
    const mine: Entry[] = shown ? [{ id: nextId.current++, who: 'me', text: shown }] : [];
    setEntries((e) => [...e, ...mine]);
    try {
      const next = await api.post<BotTurn>('/api/ai/proforma', { state, answer });
      const no = ++turnRef.current;
      const said = next.messages.map((msg) => ({ id: nextId.current++, who: 'bot' as const, msg, turn: no }));
      setEntries((e) => [...e, ...said]);
      setTurnNo(no);
      setTurn(next);
      // Into an end (a proforma or invoice made), or on from one: the panel and the lists behind are told.
      const wasFinal = isFinalStep(state?.step);
      const isFinal = isFinalStep(next.state.step);
      if (isFinal && (!wasFinal || next.state.step !== state?.step)) finished.current?.(true);
      else if (!isFinal && wasFinal) finished.current?.(false);
      return true;
    } catch (err) {
      const text = err instanceof ApiError ? err.message : 'The assistant could not be reached. Check the connection and try again.';
      setEntries((e) => [...e, { id: nextId.current++, who: 'bot', msg: { text, tone: 'error' }, turn: -1 }]);
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void post(null, seed ? { text: seed } : null, seed ?? null);
  }, [post, seed]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [entries, busy]);

  useEffect(() => {
    if (!busy && turn && turn.input.kind !== 'none' && window.matchMedia('(min-width: 640px)').matches) inputRef.current?.focus();
  }, [busy, turn]);

  const answer = async (a: BotAnswer, shown: string) => {
    if (busy || !turn) return;
    const before: Step = { turn, length: entries.length };
    const ok = await post(turn.state, a, shown);
    if (ok) setPast((p) => [...p, before]);
  };

  const submit = () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput('');
    setTyped(true);
    void answer({ text }, text).finally(() => setTyped(false));
  };

  // The New Customer form, saved in its own tab for this conversation: carried on with that customer,
  // while question 2 is still open (waiting on the form, or a name typed meanwhile). One saved during
  // a turn is taken up when the turn is over.
  const latest = useRef({ turn, answer, busy });
  latest.current = { turn, answer, busy };
  const savedOnForm = useRef<ProformaChannelMessage | null>(null);
  const takeSaved = useCallback(() => {
    const m = savedOnForm.current;
    const { turn: t, answer: say, busy: working } = latest.current;
    if (!m || working || !t) return;
    savedOnForm.current = null;
    if (t.state.key !== m.ref || !['new-customer', 'company', 'company-pick'].includes(t.state.step)) return;
    void say({ choice: `cust:${m.customerId}` }, `Saved ${m.name} on the New Customer form`);
  }, []);
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = new BroadcastChannel(PROFORMA_CHANNEL);
    ch.onmessage = (ev: MessageEvent<ProformaChannelMessage>) => {
      const m = ev.data;
      if (!m || m.type !== 'customer-saved' || typeof m.ref !== 'string' || !/^\d+$/.test(String(m.customerId))) return;
      savedOnForm.current = m;
      takeSaved();
    };
    return () => ch.close();
  }, [takeSaved]);
  useEffect(() => {
    if (!busy) takeSaved();
  }, [busy, turn, takeSaved]);

  /** One answer back: the conversation as it stood before it, asking that question again. */
  const back = () => {
    if (busy || !past.length) return;
    const prev = past[past.length - 1];
    setPast((p) => p.slice(0, -1));
    setEntries((e) => e.slice(0, prev.length));
    setTurn(prev.turn);
    // The restored question's buttons are live again.
    const last = [...entries.slice(0, prev.length)].reverse().find((x): x is Extract<Entry, { who: 'bot' }> => x.who === 'bot' && x.turn > 0);
    if (last) {
      turnRef.current = last.turn;
      setTurnNo(last.turn);
    }
  };

  const restart = () => {
    if (busy) return;
    setPast([]);
    setEntries([]);
    setTurn(null);
    void post(null, null, null);
  };

  const step = turn?.state.step;
  const invoicing = isInvoiceStep(step);
  const question = step ? (invoicing ? INVOICE_STEP_OF[step] : QUESTION_OF[step]) : undefined;
  const done = isFinalStep(step);
  // A proforma being changed is named, whatever question it is at.
  const changing = turn?.state.editOf;
  const progress = done
    ? (invoicing ? 'Tax invoice made' : turn?.state.revision ? 'Proforma changed' : 'Proforma made')
    : step === 'edit-pick'
      ? 'Change a proforma'
      : changing
        ? `Changing ${changing.proformaNumber}`
        : question
          ? (invoicing ? `Tax invoice from a proforma · step ${question} of ${INVOICE_STEP_COUNT}` : `Question ${question} of ${QUESTION_COUNT}`)
          : 'Starting…';

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', variant === 'full' && 'bg-card')} data-slot="proforma-bot" data-step={busy ? 'busy' : step ?? 'starting'}>
      <header className="flex items-center gap-2 border-b px-3 py-2.5 sm:px-4">
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-primary/10 text-primary" aria-hidden>
          <FileText className="size-4" />
        </span>
        <div className="min-w-0 flex-1 leading-tight">
          <p className="truncate text-sm font-semibold">Proforma assistant</p>
          <p className="truncate text-[11px] text-muted-foreground" data-slot="proforma-progress">
            {progress}
            {turn?.ai && <span data-slot="proforma-ai"> · AI reads what you type</span>}
            {turn?.demo && ' · demo: nothing is saved'}
          </p>
        </div>
        <IconButton label="Back one answer" onClick={back} disabled={busy || !past.length || done}>
          <Undo2 />
        </IconButton>
        <IconButton label="Start over" onClick={restart} disabled={busy}>
          <RotateCcw />
        </IconButton>
        {onAsk && (
          <IconButton label="Ask about your books instead" onClick={onAsk} disabled={busy}>
            <MessageSquareText />
          </IconButton>
        )}
        {onClose && (
          <IconButton label="Close" onClick={onClose}>
            <X />
          </IconButton>
        )}
      </header>

      <div ref={scrollRef} className={cn('min-h-0 flex-1 overflow-y-auto py-4 thin-scroll', variant === 'full' ? 'px-4 sm:px-6' : 'px-4')}>
        <div className={cn('space-y-3', variant === 'full' && 'mx-auto max-w-3xl')}>
          {entries.map((e) =>
            e.who === 'me' ? (
              <div key={e.id} className="flex justify-end" data-slot="proforma-mine">
                <div className="max-w-[85%] whitespace-pre-wrap rounded-lg rounded-tr-sm bg-primary/10 px-3 py-1.5 text-sm">{e.text}</div>
              </div>
            ) : (
              <BotBubble
                key={e.id}
                msg={e.msg}
                live={e.turn === turnNo && !busy}
                onPick={(id, label) => void (id === 'restart' ? restart() : answer({ choice: id }, label))}
              />
            ),
          )}
          {busy && (
            <p className="flex items-center gap-1.5 pl-9 text-xs text-muted-foreground" data-slot="proforma-busy">
              <Loader2 className="size-3 animate-spin" />{' '}
              {typed && turn?.ai ? 'Thinking…'
                : step === 'send' || step === 'email' || step === 'phone' ? 'Making the proforma…'
                : step === 'inv-send' || step === 'inv-email' || step === 'inv-phone' ? 'Making the invoice…' : 'Working…'}
            </p>
          )}
        </div>
      </div>

      <footer className="border-t p-3">
        {turn && turn.input.kind !== 'none' ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
            className="flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25"
          >
            {turn.input.kind === 'longtext' ? (
              // A description: several lines. Enter starts a new line; Ctrl+Enter or the arrow sends it.
              <textarea
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    submit();
                  }
                }}
                placeholder={`${turn.input.placeholder} (Ctrl+Enter sends)`}
                rows={3}
                maxLength={780}
                className="min-h-16 min-w-0 flex-1 resize-y bg-transparent py-1 text-sm outline-none placeholder:text-muted-foreground"
                aria-label="Your answer"
                data-slot="proforma-input"
                disabled={busy}
              />
            ) : (
              <input
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(turn.input.kind === 'gstin' ? e.target.value.toUpperCase() : e.target.value)}
                placeholder={turn.input.placeholder}
                type={turn.input.kind === 'email' ? 'email' : turn.input.kind === 'phone' ? 'tel' : 'text'}
                inputMode={turn.input.kind === 'number' ? 'decimal' : turn.input.kind === 'phone' ? 'tel' : undefined}
                maxLength={turn.input.kind === 'gstin' ? 40 : 500}
                autoComplete="off"
                className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                aria-label="Your answer"
                data-slot="proforma-input"
                disabled={busy}
              />
            )}
            <Button type="submit" size="icon-sm" disabled={!input.trim() || busy} aria-label="Send the answer" data-slot="proforma-send">
              <ArrowUp className="size-4" />
            </Button>
          </form>
        ) : (
          <p className="px-1 text-xs text-muted-foreground">{busy ? 'One moment…' : 'Tap one of the answers above.'}</p>
        )}
        <p className="mt-1.5 px-1 text-[11px] text-muted-foreground">
          Answers itself from your customers and items · no AI credits used
        </p>
      </footer>
    </div>
  );
}

function IconButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4"
    >
      {children}
    </button>
  );
}

function BotBubble({ msg, live, onPick }: { msg: BotMessage; live: boolean; onPick: (id: string, label: string) => void }) {
  return (
    <div className="flex gap-2.5" data-slot="proforma-bot-message" data-tone={msg.tone ?? 'plain'}>
      <span className="mt-0.5 grid size-6.5 shrink-0 place-items-center rounded-full bg-primary/10 text-primary" aria-hidden>
        <FileText className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        {/* A card the AI shows under its words comes on its own, with no words of its own. */}
        {msg.text && (
          <div
            className={cn(
              'rounded-lg rounded-tl-sm px-3 py-2 text-sm',
              msg.tone === 'warn' ? 'border border-warning/40 bg-warning/10'
                : msg.tone === 'error' ? 'border border-destructive/30 bg-destructive/5 text-destructive'
                : msg.tone === 'ok' ? 'border border-success/30 bg-success/10'
                : 'bg-muted/60',
            )}
          >
            <Markdown>{msg.text}</Markdown>
          </div>
        )}
        {msg.card && <Card card={msg.card} />}
        {msg.links && msg.links.length > 0 && (
          <div className="flex flex-wrap gap-1.5" data-slot="proforma-links">
            {msg.links.map((l) =>
              l.external ? (
                <Button key={l.href} asChild size="sm" variant={l.primary ? 'default' : 'outline'}>
                  <a href={l.href} target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="size-3.5" /> {l.label}
                  </a>
                </Button>
              ) : (
                <Button key={l.href} asChild size="sm" variant={l.primary ? 'default' : 'outline'}>
                  <Link href={l.href}>
                    <FileText className="size-3.5" /> {l.label}
                  </Link>
                </Button>
              ),
            )}
          </div>
        )}
        {msg.options && msg.options.length > 0 && (
          <div className="flex flex-wrap gap-1.5" data-slot="proforma-options">
            {msg.options.map((o) => {
              const look = cn(
                'max-w-full rounded-md border px-2.5 py-1.5 text-left text-[13px] leading-snug transition-colors disabled:cursor-default disabled:opacity-50',
                o.primary ? 'border-primary bg-primary text-primary-foreground hover:bg-primary/90' : 'bg-background hover:border-primary/40 hover:bg-accent/40',
              );
              const body = (
                <>
                  <span className="flex items-center gap-1">{o.href && <ExternalLink className="size-3.5 shrink-0" />}{o.label}</span>
                  {o.hint && <span className={cn('block text-[11px]', o.primary ? 'text-primary-foreground/80' : 'text-muted-foreground')}>{o.hint}</span>}
                </>
              );
              // A page to open (the New Customer form), in a tab of its own so this conversation stays.
              return o.href && o.href.startsWith('/') && !o.href.startsWith('//') ? (
                live ? (
                  <a key={o.id} href={o.href} target="_blank" rel="noopener" data-option={o.id} className={look}>{body}</a>
                ) : (
                  <span key={o.id} data-option={o.id} className={cn(look, 'cursor-default opacity-50')}>{body}</span>
                )
              ) : (
                <button key={o.id} type="button" disabled={!live} onClick={() => onPick(o.id, o.label)} data-option={o.id} className={look}>
                  {body}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function Card({ card }: { card: BotCard }) {
  switch (card.type) {
    case 'customer': {
      const c = card.customer;
      return (
        <div className="rounded-md border bg-background p-3 text-[13px]" data-slot="proforma-customer">
          <p className="font-semibold">{c.legalName && c.legalName !== c.name ? c.legalName : c.name}</p>
          {c.tradeName && c.tradeName !== c.name && c.tradeName !== c.legalName && <p className="text-xs text-muted-foreground">Trade name {c.tradeName}</p>}
          <dl className="mt-1.5 grid grid-cols-[5.5rem_1fr] gap-x-2 gap-y-0.5 text-xs">
            <dt className="text-muted-foreground">GST number</dt>
            <dd className="font-mono">{c.gstin ?? 'Not registered'}</dd>
            <dt className="text-muted-foreground">Address</dt>
            <dd>{[c.address, [c.city, c.pincode].filter(Boolean).join(' ')].filter(Boolean).join(', ') || '—'}</dd>
            <dt className="text-muted-foreground">State</dt>
            <dd>{card.stateName}</dd>
            {(c.email || c.phone) && (
              <>
                <dt className="text-muted-foreground">Contact</dt>
                <dd>{[c.email, c.phone].filter(Boolean).join(' · ')}</dd>
              </>
            )}
          </dl>
          {card.note && <p className="mt-1.5 text-[11px] text-muted-foreground">{card.note}</p>}
        </div>
      );
    }
    case 'stock': {
      const free = card.onHand - card.onOrders;
      return (
        <div className="flex items-center gap-3 rounded-md border bg-background p-3 text-[13px]" data-slot="proforma-stock">
          <Package className="size-5 shrink-0 text-primary" />
          <div className="min-w-0 flex-1">
            <p>
              <span className={cn('text-base font-semibold tabular-nums', card.onHand <= 0 && 'text-destructive')}>{qtyUnit(card.onHand, card.uqc)}</span>{' '}
              <span className="text-muted-foreground">in stock</span>
            </p>
            <p className="text-xs text-muted-foreground">
              {card.onOrders > 0 ? `${qty(card.onOrders)} on open orders · ${free >= 0 ? `${qty(free)} free` : `${qty(-free)} short`} · ` : ''}
              {formatINR(card.ratePaise)} {perUnit(card.uqc)}
            </p>
          </div>
        </div>
      );
    }
    case 'preview': {
      const p = card.preview;
      return (
        <div className="overflow-hidden rounded-md border bg-background text-[13px]" data-slot="proforma-preview" data-kind={p.title ? 'invoice' : 'proforma'}>
          <div className="border-b bg-muted/40 px-3 py-2">
            <div className="flex items-start justify-between gap-2">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {p.title ?? 'Proforma invoice'} · {dmy(p.date)}{p.dueDate ? ` · due ${dmy(p.dueDate)}` : ''}
              </p>
              {/* Question 1's answer: the type of invoice it is. */}
              {p.typeLabel && (
                <span className="shrink-0 rounded-full border border-primary/30 bg-primary/10 px-2 py-px text-[11px] font-medium text-primary" data-slot="proforma-type">
                  {p.typeLabel}
                </span>
              )}
            </div>
            <p className="font-semibold">{p.customerName}</p>
            <p className="text-xs text-muted-foreground">
              {p.gstin ? `GST number ${p.gstin} · ` : ''}Place of supply {p.placeOfSupply} · {p.taxLabel}
            </p>
            {p.address && <p className="text-xs text-muted-foreground">{p.address}</p>}
            {p.paymentTerms && <p className="text-xs" data-slot="proforma-terms"><span className="text-muted-foreground">Payment terms:</span> {p.paymentTerms}</p>}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  <th className="px-3 py-1.5 font-medium">Item</th>
                  <th className="px-2 py-1.5 text-right font-medium">Quantity</th>
                  <th className="px-2 py-1.5 text-right font-medium">Rate</th>
                  <th className="px-3 py-1.5 text-right font-medium">Amount</th>
                </tr>
              </thead>
              <tbody>
                {p.lines.map((l, i) => (
                  <tr key={i} className="border-b last:border-0 align-top">
                    <td className="px-3 py-1.5">
                      <span className="font-medium">{l.name}</span>
                      {l.isNew && <span className="ml-1 rounded bg-primary/10 px-1 text-[10px] text-primary">new</span>}
                      {l.details && <span className="block whitespace-pre-line text-[11px]" data-slot="proforma-line-details">{l.details}</span>}
                      <span className="block text-[11px] text-muted-foreground">
                        {l.hsnSac ? `HSN/SAC ${l.hsnSac} · ` : ''}GST {l.gstRatePct}%{l.discountPaise ? ` · less ${formatINR(l.discountPaise)} (${l.discountPct}%)` : ''}
                      </span>
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{qtyUnit(l.qty, l.uqc)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{formatINR(l.ratePaise)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatINR(l.taxablePaise)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <dl className="space-y-0.5 border-t px-3 py-2 text-xs tabular-nums">
            <Row label="Taxable value" value={p.subtotalPaise} />
            {p.cgstPaise > 0 && <Row label="CGST" value={p.cgstPaise} />}
            {p.sgstPaise > 0 && <Row label={p.taxLabel.includes('UTGST') ? 'UTGST' : 'SGST'} value={p.sgstPaise} />}
            {p.igstPaise > 0 && <Row label="IGST" value={p.igstPaise} />}
            {p.cessPaise > 0 && <Row label="Cess" value={p.cessPaise} />}
            {p.extras?.map((e, i) => <Row key={`${i}:${e.label}`} label={e.label} value={e.paise} />)}
            {p.roundOffPaise !== 0 && <Row label="Rounding" value={p.roundOffPaise} />}
            <div className="flex justify-between border-t pt-1 text-sm font-semibold">
              <dt>Total</dt>
              <dd data-slot="proforma-total">{formatINR(p.totalPaise)}</dd>
            </div>
          </dl>
          {p.adds.length > 0 && <p className="border-t px-3 py-1.5 text-[11px] text-muted-foreground">Will also add {p.adds.join(' and ')}.</p>}
          {p.notes && p.notes.length > 0 && (
            <ul className="space-y-0.5 border-t px-3 py-1.5 text-[11px] text-muted-foreground" data-slot="proforma-notes">
              {p.notes.map((n) => <li key={n}>{n}</li>)}
            </ul>
          )}
        </div>
      );
    }
    case 'invoiced':
      return (
        <div className="rounded-md border border-success/40 bg-success/10 p-3 text-[13px]" data-slot="proforma-invoiced">
          <p className="flex items-center gap-1.5 font-semibold">
            <CheckCircle2 className="size-4 text-success" /> {card.demo ? 'Would be ' : ''}Tax invoice {card.invoiceNumber}
          </p>
          <p className="text-xs text-muted-foreground">
            {card.customerName} · {formatINR(card.totalPaise)} · from {card.proformaNumber} · sales order {card.salesOrderNumber}
            {card.challanNumber ? ` · challan ${card.challanNumber}` : ''}
          </p>
          {card.heldForApproval && <p className="mt-1 text-xs">Waiting for an admin&apos;s approval before it posts.</p>}
          {card.sent.map((s) => (
            <p key={s} className="mt-1 text-xs">{s}</p>
          ))}
        </div>
      );
    case 'done':
      return (
        <div className="rounded-md border border-success/40 bg-success/10 p-3 text-[13px]" data-slot="proforma-done">
          <p className="flex items-center gap-1.5 font-semibold">
            <CheckCircle2 className="size-4 text-success" /> {card.demo ? 'Would be ' : ''}{card.proformaNumber}
            {card.edited && <span className="font-normal text-muted-foreground" data-slot="proforma-changed"> · changed</span>}
          </p>
          <p className="text-xs text-muted-foreground">
            {card.customerName} · {formatINR(card.totalPaise)} · sales order {card.salesOrderNumber}
            {card.edited && card.wasTotalPaise !== undefined && card.wasTotalPaise !== card.totalPaise && ` · was ${formatINR(card.wasTotalPaise)}`}
          </p>
          {card.sent.map((s) => (
            <p key={s} className="mt-1 text-xs">{s}</p>
          ))}
        </div>
      );
  }
}

function Row({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex justify-between">
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{formatINR(value)}</dd>
    </div>
  );
}
