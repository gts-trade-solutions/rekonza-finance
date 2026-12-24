import { NextResponse } from 'next/server';
import { z } from 'zod';
import { route, body, toResponse, badRequest } from '@/lib/server/http';
import { auditMeta } from '@/lib/server/audit';
import { snapshotMode } from '@/lib/demo-snapshot';
import { BotAnswerSchema, BotStateSchema, INVOICE_SEED, isFinalStep } from '@/lib/ai/proforma-bot';
import { proformaTurn } from '@/lib/server/ai/proforma-turn';
import { aiInput, aiOpening, proformaAgentProvider, proformaAgentTurn } from '@/lib/server/ai/proforma-agent';

// ─────────────────────────────────────────────────────────────────────────────
// The proforma assistant: the conversation so far and the answer in, the
// next question out (lib/server/ai/proforma-turn.ts). No state: the browser
// holds the conversation and sends it back each time.
//
// Making a proforma is making a sales order, so it takes the right to create
// in Sales, the same as the sales order form; turning one into the tax
// invoice takes the right to edit sales as well, as the order's Ready for
// delivery button does (checked in proforma-live.ts).
//
// What is typed is read by the AI (lib/server/ai/proforma-agent.ts) where the
// server has an OpenAI key: it holds the conversation and answers the
// questions from whatever the person writes. Buttons answer directly. Neither
// spends AI credits (the user's choice). With no key, and on the online demo,
// typed answers are read by the engine's own rules.
// ─────────────────────────────────────────────────────────────────────────────

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Input = z.object({
  state: BotStateSchema.nullish(),
  answer: BotAnswerSchema.nullish(),
});

const live = route(
  async ({ orgId, user, role, branchId, req }) => {
    const input = await body(req, Input);
    if (isFinalStep(input.state?.step) && !input.answer) throw badRequest('This is made already.');
    const { livePort } = await import('@/lib/server/ai/proforma-live');
    const meta = auditMeta(req);
    const port = await livePort({ orgId, userId: user.userId, userName: user.name, role, branchId, homeBranchId: user.homeBranchId, req, ip: meta.ip, userAgent: meta.userAgent });
    const provider = proformaAgentProvider(port);
    const text = input.answer?.text?.trim() ?? '';
    // Typed: the AI reads it (the invoice button's own opening line goes straight to the engine).
    if (provider && text && !input.answer?.choice && text !== INVOICE_SEED) {
      return proformaAgentTurn(port, provider, input.state ?? null, text, req.signal);
    }
    const turn = await proformaTurn(port, input.state ?? null, input.answer ?? null);
    if (!provider) return turn;
    // With the AI on, the box stays open at every question, and a new conversation says it may all be said at once.
    const opening = !input.state && !input.answer ? [await aiOpening(port)] : [];
    return { ...turn, messages: [...turn.messages.slice(0, 1), ...opening, ...turn.messages.slice(1)], input: aiInput(turn.input), ai: true };
  },
  { permission: { module: 'sales', action: 'create' } },
);

// The online demo has no database: the same conversation runs on the recorded
// sample company (lib/server/ai/proforma-demo.ts), and nothing is saved or sent.
export const POST: typeof live = async (req, context) => {
  if (!snapshotMode()) return live(req, context);
  try {
    const input = Input.parse(await req.json().catch(() => ({})));
    const { demoPort } = await import('@/lib/server/ai/proforma-demo');
    return NextResponse.json(await proformaTurn(demoPort(), input.state ?? null, input.answer ?? null));
  } catch (err) {
    return toResponse(err);
  }
};
