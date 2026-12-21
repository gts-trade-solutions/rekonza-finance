'use client';

// How Tally's vouchers come in (client list 2026-12-21, item 4): as the
// documents they are — sales invoices, bills, credit and debit notes,
// payments received and made, so the lists, the party pages, stock and the
// GST returns carry them — or every voucher as a journal entry, as before,
// for periods whose returns Tally already filed.

import { FileText, BookOpen } from 'lucide-react';
import { cn } from '@/lib/utils';

export function VoucherModeChoice({ value, onChange, disabled }: { value: boolean; onChange: (asDocuments: boolean) => void; disabled?: boolean }) {
  const options = [
    {
      key: true, icon: FileText, title: 'As invoices, bills and payments', badge: 'Recommended',
      body: 'Sales become sales invoices and purchases bills; credit and debit notes come in as notes; receipts and payments are set against the bills Tally named. Missing customers, vendors and stock items are added. They reach the GST returns, the party pages and stock. Contras and journals stay journal entries.',
    },
    {
      key: false, icon: BookOpen, title: 'All as journal entries', badge: null,
      body: 'Every voucher posts as a journal entry with its Tally type, number and narration: in the ledgers and statements, but not in the GST returns or the invoice and bill lists. For periods whose returns Tally already filed.',
    },
  ];
  return (
    <div role="radiogroup" aria-label="How the vouchers come in" className="grid gap-2 sm:grid-cols-2" data-slot="tally-voucher-mode">
      {options.map((o) => {
        const on = value === o.key;
        return (
          <button
            key={String(o.key)} type="button" role="radio" aria-checked={on} disabled={disabled}
            onClick={() => onChange(o.key)}
            data-slot={o.key ? 'tally-as-documents' : 'tally-as-journals'}
            className={cn(
              'flex items-start gap-2.5 rounded-md border p-3 text-left transition-colors disabled:opacity-60',
              on ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'hover:bg-muted/50',
            )}
          >
            <span className={cn('mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border', on ? 'border-primary' : 'border-muted-foreground/50')}>
              {on && <span className="size-2 rounded-full bg-primary" />}
            </span>
            <span className="space-y-1">
              <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                <o.icon className="size-3.5 text-muted-foreground" />{o.title}
                {o.badge && <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800">{o.badge}</span>}
              </span>
              <span className="block text-xs leading-relaxed text-muted-foreground">{o.body}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
