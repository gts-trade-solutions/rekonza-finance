'use client';

// ─────────────────────────────────────────────────────────────────────────────
// The organisation's AI credit balance, held once for the whole app.
//
// The top bar, the corner assistant and the assistant's page all show the
// same number from here, so an answered question or a purchase moves every
// one of them at once. It also owns the two things any screen may want to
// open: the top-up dialog, and the corner assistant — asking about the books,
// or the proforma assistant (components/ai/proforma-bot.tsx).
// ─────────────────────────────────────────────────────────────────────────────

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { TopUpDialog } from '@/components/billing/topup-dialog';
import { ai, type AiWallet } from '@/lib/api/ai';
import { usePermission } from '@/lib/store/hooks';

export interface CreditsContextValue {
  /** Null until loaded, and for anyone whose role has no assistant. */
  wallet: AiWallet | null;
  refresh: () => Promise<void>;
  /** An answer settled with this balance: move every display without a round trip. */
  setAvailable: (mc: number) => void;
  /** Open the top-up dialog. Does nothing for someone who cannot buy. */
  topUp: () => void;
  assistantOpen: boolean;
  setAssistantOpen: (open: boolean) => void;
  /**
   * The proforma assistant in the corner panel, with what was typed to start it; null for asking about the books.
   * done: the conversation is at its end (a proforma or invoice made); made counts what it has made, for lists to fetch again.
   */
  proforma: { seed: string | null; nonce: number; done?: boolean; made?: number } | null;
  /** Open the corner panel on the proforma assistant: the one under way, or a new one when a request is given. */
  openProforma: (seed?: string | null) => void;
  /** Back to asking about the books. */
  closeProforma: () => void;
  /** The conversation reached its end (true: the next open starts a new one), or went on from it (false). */
  finishProforma: (final: boolean) => void;
}

const noop = () => {};

const CreditsContext = createContext<CreditsContextValue>({
  wallet: null,
  refresh: async () => {},
  setAvailable: noop,
  topUp: noop,
  assistantOpen: false,
  setAssistantOpen: noop,
  proforma: null,
  openProforma: noop,
  closeProforma: noop,
  finishProforma: noop,
});

export function CreditsProvider({ children }: { children: React.ReactNode }) {
  const canUseAi = usePermission('ai', 'view');
  const [wallet, setWallet] = useState<AiWallet | null>(null);
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [proforma, setProforma] = useState<{ seed: string | null; nonce: number; done?: boolean; made?: number } | null>(null);

  const refresh = useCallback(async () => {
    if (!canUseAi) {
      setWallet(null);
      return;
    }
    try {
      setWallet(await ai.wallet());
    } catch {
      // The balance is a convenience. The app works without it, and the next
      // refresh will try again.
    }
  }, [canUseAi]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Coming back to the tab after paying in another one, or after a Razorpay
  // window: catch up rather than show the old balance.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refresh]);

  const setAvailable = useCallback((mc: number) => setWallet((w) => (w ? { ...w, availableMc: mc } : w)), []);
  const topUp = useCallback(() => setTopUpOpen(true), []);
  const openProforma = useCallback((seed?: string | null) => {
    // Opened again with nothing new to say: the proforma under way is shown, not thrown away.
    setProforma((p) => (p && !p.done && !seed ? p : { seed: seed ?? null, nonce: (p?.nonce ?? 0) + 1 }));
    setAssistantOpen(true);
  }, []);
  const closeProforma = useCallback(() => setProforma(null), []);
  const finishProforma = useCallback((final: boolean) => setProforma((p) => {
    if (!p) return p;
    // Each proforma or invoice made counts, so a list behind fetches again after each.
    if (final) return { ...p, done: true, made: (p.made ?? 0) + 1 };
    // Gone on from the end (its invoice, or another one): closing the panel keeps the conversation.
    return p.done ? { ...p, done: false } : p;
  }), []);

  const value = useMemo<CreditsContextValue>(
    () => ({ wallet, refresh, setAvailable, topUp, assistantOpen, setAssistantOpen, proforma, openProforma, closeProforma, finishProforma }),
    [wallet, refresh, setAvailable, topUp, assistantOpen, proforma, openProforma, closeProforma, finishProforma],
  );

  return (
    <CreditsContext.Provider value={value}>
      {children}
      {wallet?.canManage && (
        <TopUpDialog
          open={topUpOpen}
          onOpenChange={setTopUpOpen}
          availableMc={wallet.availableMc}
          onPurchased={() => void refresh()}
        />
      )}
    </CreditsContext.Provider>
  );
}

export const useCredits = (): CreditsContextValue => useContext(CreditsContext);

/** Changes each time the proforma assistant makes something: a list's cue to fetch again. */
export function useAssistantMade(): string {
  const { proforma } = useCredits();
  return proforma?.made ? `${proforma.nonce}:${proforma.made}` : '';
}
