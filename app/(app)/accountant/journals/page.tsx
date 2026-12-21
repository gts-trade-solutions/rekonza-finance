'use client';

// Manual journals — the primitive underneath every other screen.
//
// Each line is one-sided: a debit or a credit, never both. The two columns must
// agree exactly before anything can be posted, and the server enforces that
// again on arrival. An entry that does not balance is not a warning to be
// dismissed; it is an entry that cannot exist.

import { FoldNav } from '@/components/layout/nav-state';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { BookOpen, CalendarClock, Clock, History, LayoutTemplate, Loader2, Pencil, Plus, Trash2, Undo2 } from 'lucide-react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Combobox } from '@/components/ui/combobox';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from '@/components/ui/dialog';
import { PageHeader } from '@/components/shared/page-header';
import { ModuleMenu } from '@/components/shared/module-menu';
import { DataTable, type Column } from '@/components/shared/data-table';
import { Money } from '@/components/shared/money';
import { AsyncPage } from '@/components/shared/async-state';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { NextNumberField } from '@/components/forms/next-number-field';
import { JournalEntryTable } from '@/components/shared/journal-table';
import { Attachments } from '@/components/shared/attachments';
import { TagsPanel } from '@/components/shared/tags-panel';
import { CostCentreSelect, useCostCentres } from '@/components/forms/cost-centre-picker';
import { ContactPicker } from '@/components/forms/quick-create';
import {
  accounts as accountsApi, api, ApiError, bills as billApi, heldJournals, invoices as invoiceApi, journal, voucherReversals,
  type AccountRow, type HeldJournalRow, type HeldJournalWithReversal, type JournalEntryRow, type JournalResponse, type JournalTemplateRow, sentForApproval,
} from '@/lib/api/client';
import { useApi, useApiAction } from '@/lib/api/use-api';
import { usePermission } from '@/lib/store/hooks';

interface DraftRow {
  key: string; accountId: string; debit: number; credit: number; description: string;
  /** On Receivables or Payables: whose account, and which of their documents it settles. */
  contactId: string; againstId: string;
  /** On an income or expense line: the cost centre it belongs to. */
  costCentreId: string;
}

const emptyRow = (k: string): DraftRow => ({ key: k, accountId: '', debit: 0, credit: 0, description: '', contactId: '', againstId: '', costCentreId: '' });
const AR_CODE = '1100';
const AP_CODE = '2100';
const today = () => new Date().toISOString().slice(0, 10);

type SaveMode = 'post' | 'optional' | 'post_dated';
const SAVE_LABEL: Record<SaveMode, string> = { post: 'Post journal', optional: 'Save as optional', post_dated: 'Save post-dated' };
const KIND_LABEL: Record<HeldJournalRow['kind'], string> = { optional: 'Optional', post_dated: 'Post-dated', approval: 'Awaiting approval' };
const dmy = (d: string) => new Date(d).toLocaleDateString('en-IN');

/** The entries reversed from here (services/voucher-reversals.ts REVERSIBLE): a document's entry goes with its document. */
const REVERSIBLE = new Set(['manual', 'opening', 'opening_balance', 'reclassification', 'recurring', 'doubtful_debts', 'tally_import', 'fx_revaluation', 'write_off', 'bank_entry']);

export default function JournalsPage() {
  const canCreate = usePermission('accountant', 'create');

  // Manual and opening entries only. Everything else on this ledger was posted
  // by a document, and belongs on that document's screen rather than here.
  // An edited or deleted journal shows only as it now stands, as in Zoho: the
  // reversed entry and its reversal stay in the ledger, out of this list unless asked for.
  const [showReversed, setShowReversed] = useState(false);
  const state = useApi<JournalResponse>(
    () => journal.list({ sourceType: 'manual,opening,write_off,doubtful_debts,reclassification', limit: 300, hideReversed: showReversed ? '0' : '1' }),
    [showReversed],
  );
  const canEdit = usePermission('accountant', 'edit');
  const canDelete = usePermission('accountant', 'void');
  // Zoho's Edit: the form filled with the entry; saving reverses it and posts the corrected one.
  const [editing, setEditing] = useState<JournalEntryRow | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [deleting, setDeleting] = useState<JournalEntryRow | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteReason, setDeleteReason] = useState('');
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const chart = useApi<{ accounts: AccountRow[] }>(() => accountsApi.list(), []);
  const held = useApi(() => heldJournals.list(), []);
  const [mode, setMode] = useState<SaveMode>('post');

  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(today());
  // ?edit=<entry id>: arrived from a ledger row's ⋯ → Edit — that journal opens for editing.
  const editParam = useSearchParams().get('edit');
  const [editOpened, setEditOpened] = useState(false);
  useEffect(() => {
    if (!editParam || editOpened || !state.data) return;
    setEditOpened(true);
    const row = state.data.entries.find((e) => String(e.id) === editParam);
    if (row) startEdit(row);
    // A journal of another kind (a recurring journal's entry, a bank account's own entry), or older than
    // the list: fetched on its own, from a report row's Edit.
    else {
      void journal.list({ entryId: editParam, limit: 1 }).then((r) => {
        const one = r.entries[0];
        if (one && !one.reversalOf && !one.reversedBy) startEdit(one);
        else toast.error('That journal cannot be edited here', { description: one ? 'It is reversed already, or is itself a reversal.' : 'It was not found.' });
      }, (e: Error) => toast.error('That journal could not be opened', { description: e.message }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editParam, editOpened, state.data]);
  const startEdit = (r: JournalEntryRow) => {
    setEditing(r);
    setDate(String(r.date).slice(0, 10));
    setMemo(r.memo ?? '');
    setReverseOn('');
    setMode('post');
    const filled = r.lines.map((l, i) => ({
      ...emptyRow(`e${i}`), accountId: l.accountId, debit: l.debitPaise, credit: l.creditPaise,
      description: l.description ?? '', contactId: l.contactId ?? '', costCentreId: l.costCentreId ?? '',
    }));
    setRows(filled.length >= 2 ? filled : [...filled, emptyRow('r2')]);
    setOpen(true);
  };
  const [memo, setMemo] = useState('');
  const [reverseOn, setReverseOn] = useState('');
  const [rows, setRows] = useState<DraftRow[]>([emptyRow('r1'), emptyRow('r2')]);
  const [viewing, setViewing] = useState<JournalEntryRow | null>(null);
  // Reverse: asked first, with the date the reversal is posted on.
  const [reversing, setReversing] = useState<JournalEntryRow | null>(null);
  const [reverseDate, setReverseDate] = useState(() => new Date().toISOString().slice(0, 10));
  // Why: required, kept with the reversal and in the audit trail.
  const [reverseReason, setReverseReason] = useState('');
  // A refusal shown in the dialog; a locked period names the first open date to reverse on instead.
  const [reverseError, setReverseError] = useState<{ message: string; firstOpenDate?: string } | null>(null);
  const [reverseBusy, setReverseBusy] = useState(false);
  const templates = useApi(() => api.get<{ templates: JournalTemplateRow[] }>('/api/journal-templates'), []);
  const [tplName, setTplName] = useState<string | null>(null);
  const [tplBusy, setTplBusy] = useState(false);

  const applyTemplate = (t: JournalTemplateRow) => {
    if (t.memo) setMemo(t.memo);
    const filled = t.lines.map((l, i) => ({ ...emptyRow(`t${i}${Date.now()}`), accountId: l.accountId, debit: l.debitPaise, credit: l.creditPaise, description: l.description ?? '', contactId: l.contactId ?? '', costCentreId: l.costCentreId ?? '' }));
    setRows(filled.length >= 2 ? filled : [...filled, emptyRow('r2')]);
    toast.success(`Filled from ${t.name}`, { description: t.withAmounts ? 'Check the date and amounts, then post.' : 'Enter the amounts, then post.' });
  };
  // /accountant/journals?template=<id>, from the templates screen: open the form already filled.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('template');
    const t = id && templates.data?.templates.find((x) => x.id === id);
    if (t) { setOpen(true); applyTemplate(t); window.history.replaceState(null, '', window.location.pathname); }
  }, [templates.data]);
  const saveTemplate = async () => {
    const name = tplName?.trim();
    if (!name) return;
    const lines = rows.filter((r) => r.accountId);
    setTplBusy(true);
    try {
      await api.post('/api/journal-templates', {
        action: 'save', name, memo: memo.trim() || null, withAmounts: balanced,
        lines: lines.map((r) => ({ accountId: r.accountId, debitPaise: r.debit, creditPaise: r.credit, description: r.description || null, contactId: r.contactId || null, costCentreId: r.costCentreId || null })),
      });
      toast.success(`Saved as template ${name}`, { description: balanced ? 'With its amounts.' : 'Accounts only: it did not balance, so the amounts were left out.' });
      setTplName(null);
      templates.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setTplBusy(false);
    }
  };

  const create = useApiAction(journal.create);

  const totalDr = rows.reduce((t, r) => t + r.debit, 0);
  const totalCr = rows.reduce((t, r) => t + r.credit, 0);
  const balanced = totalDr === totalCr && totalDr > 0;

  const accountChoices = (chart.data?.accounts ?? []).map((a) => ({
    value: a.id,
    label: a.name,
    sublabel: `${a.code} · ${a.type}`,
  }));

  const update = (key: string, patch: Partial<DraftRow>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const codeOf = (accountId: string) => chart.data?.accounts.find((a) => a.id === accountId)?.code;
  const centres = useCostCentres();
  const onPnl = (accountId: string) => ['income', 'expense'].includes(chart.data?.accounts.find((a) => a.id === accountId)?.type ?? '');

  const save = async () => {
    if (!memo.trim()) {
      toast.error('Add a narration so the entry can be understood later.');
      return;
    }
    const partyLine = rows.find((r) => [AR_CODE, AP_CODE].includes(codeOf(r.accountId) ?? '') && !r.contactId && (r.debit || r.credit));
    if (partyLine) {
      toast.error('Say whose account it is', { description: 'A line on Receivables or Payables needs the customer or vendor, or it will not show against anyone.' });
      return;
    }
    const payload = {
      date,
      memo: memo.trim(),
      reverseOn: reverseOn || null,
      mode,
      lines: rows
        .filter((r) => r.accountId && (r.debit > 0 || r.credit > 0))
        .map((r) => {
          const [targetType, targetId, balance] = r.againstId.split(':');
          return {
            accountId: r.accountId,
            debitPaise: r.debit,
            creditPaise: r.credit,
            description: r.description || null,
            contactId: r.contactId || null,
            costCentreId: r.costCentreId || null,
            against: r.againstId
              ? [{ targetType, targetId, amountPaise: Math.min(r.debit || r.credit, Number(balance)) }]
              : undefined,
          };
        }),
    };
    if (editing) {
      setSavingEdit(true);
      try {
        const done = await journal.update(editing.id, { ...payload, mode: 'post' });
        toast.success(`Journal #${done.replacedEntryNo} updated`, { description: `Posted as #${done.entryNo}; the old entry was reversed on its own date. The audit trail keeps both.` });
        setOpen(false);
        setEditing(null);
        setRows([emptyRow('r1'), emptyRow('r2')]);
        setMemo('');
        state.refetch();
      } catch (e) {
        toast.error('Not saved', { description: e instanceof Error ? e.message : String(e) });
      } finally { setSavingEdit(false); }
      return;
    }
    const result = await create.run(payload);
    if (!result) {
      if (create.wasQueued()) { setRows([emptyRow('r1'), emptyRow('r2')]); setMemo(''); setOpen(false); return; }
      toast.error(create.error ?? 'The entry was not posted');
      return;
    }
    if (result.held) {
      toast.success(
        result.kind === 'approval' ? `Held for ${result.approverRole ?? 'second-person'} approval`
          : result.kind === 'optional' ? 'Saved as an optional voucher' : `Post-dated: it posts itself on ${dmy(date)}`,
        { description: result.kind === 'approval' ? 'A journal rule covers entries this size. It posts when someone else approves it.' : 'Nothing reaches the books until then.' },
      );
    } else {
      toast.success(`Journal entry #${result.entryNo} posted`);
    }
    setOpen(false);
    setRows([emptyRow('r1'), emptyRow('r2')]);
    setMemo('');
    setReverseOn('');
    setMode('post');
    state.refetch();
    held.refetch();
  };

  const doReverse = async (r: JournalEntryRow, date: string) => {
    if (reverseReason.trim().length < 3) { setReverseError({ message: 'Say why the entry is being reversed. The reason is kept with the reversal and in the audit trail.' }); return; }
    setReverseBusy(true);
    setReverseError(null);
    try {
      const done = await voucherReversals.reverse(r.id, date, reverseReason.trim());
      setReversing(null);
      if (done.held) {
        toast.success(`Reversal of #${r.entryNo} sent for ${done.approverRole} approval`, {
          description: 'A journal approval rule covers this amount. It posts when someone else approves it under Approvals; you cannot approve your own.',
        });
      } else {
        toast.success(`Reversal posted as #${done.entryNo}`, {
          description: `Reversal of #${r.entryNo}. The original stays in the books — nothing is ever deleted.`,
        });
      }
      state.refetch();
      held.refetch();
    } catch (e) {
      // Sent to an admin for approval: the notice says so; the window closes.
      if (sentForApproval(e)) { setReversing(null); return; }
      const firstOpenDate = e instanceof ApiError && e.code === 'period_locked' ? e.details?.firstOpenDate : undefined;
      setReverseError({ message: e instanceof Error ? e.message : String(e), firstOpenDate });
    } finally {
      setReverseBusy(false);
    }
  };

  const columns: Column<JournalEntryRow>[] = [
    { key: 'no', header: 'JE #', sortValue: (r) => r.entryNo, cell: (r) => <span className="font-mono font-medium">#{r.entryNo}</span> },
    { key: 'date', header: 'Date', sortValue: (r) => r.date, cell: (r) => new Date(r.date).toLocaleDateString('en-IN') },
    {
      key: 'memo', header: 'Narration', sortValue: (r) => r.memo ?? '',
      cell: (r) => (
        <div className="flex items-center gap-2">
          <span>{r.memo}</span>
          {r.reversalOf && <Badge variant="outline" className="border-destructive/40 text-[9px]" data-slot="reversal-of">Reversal of #{r.reversalOfRef?.entryNo ?? '?'}</Badge>}
          {r.reversedBy && <Badge variant="outline" className="text-[9px]" data-slot="reversed-by">Reversed by #{r.reversedBy}</Badge>}
          {r.sourceType === 'opening' && <Badge variant="secondary" className="text-[9px]">Opening</Badge>}
          {r.sourceType === 'reclassification' && <Badge variant="secondary" className="text-[9px]">Bulk update</Badge>}
        </div>
      ),
    },
    { key: 'lines', header: 'Lines', align: 'center', sortValue: (r) => r.lines.length, cell: (r) => r.lines.length },
    {
      key: 'amount', header: 'Amount', align: 'right',
      sortValue: (r) => r.totalDebitPaise,
      cell: (r) => <Money value={r.totalDebitPaise} className="font-medium" />,
    },
    {
      key: 'actions', header: '', align: 'right',
      cell: (r) => (
        <div className="flex justify-end gap-1.5">
          <Button size="xs" variant="outline" onClick={(e) => { e.stopPropagation(); setViewing(r); }}>
            View
          </Button>
          {canEdit && !r.reversalOf && !r.reversedBy && REVERSIBLE.has(r.sourceType) && (
            <Button size="xs" variant="outline" className="gap-1" onClick={(e) => { e.stopPropagation(); startEdit(r); }} data-slot="edit-journal">
              <Pencil className="size-3" /> Edit
            </Button>
          )}
          {canDelete && !r.reversalOf && !r.reversedBy && REVERSIBLE.has(r.sourceType) && (
            <Button size="xs" variant="ghost" className="gap-1 text-destructive hover:text-destructive"
              onClick={(e) => { e.stopPropagation(); setDeleteError(null); setDeleting(r); }} data-slot="delete-journal">
              <Trash2 className="size-3" /> Delete
            </Button>
          )}
          {canDelete && !r.reversalOf && !r.reversedBy && REVERSIBLE.has(r.sourceType) && (
            <Button
              size="xs"
              variant="outline"
              className="gap-1"
              disabled={reverseBusy}
              onClick={(e) => { e.stopPropagation(); setReverseDate(new Date().toISOString().slice(0, 10)); setReverseReason(''); setReverseError(null); setReversing(r); }}
              data-slot="reverse-journal"
            >
              <Undo2 className="size-3" /> Reverse
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Manual Journals"
        description="The raw primitive underneath every other screen. Nothing posts unless debits equal credits exactly."
        actions={<>{
          canCreate && (
            <div className="flex gap-2">
            <Button size="sm" variant="outline" asChild className="gap-1.5"><Link href="/accountant/reversed-vouchers" data-slot="open-reversed-vouchers"><History className="size-4" /> Reversed vouchers</Link></Button>
            <Button size="sm" variant="outline" asChild className="gap-1.5"><Link href="/accountant/journal-templates"><LayoutTemplate className="size-4" /> Templates</Link></Button>
            <Dialog open={open} onOpenChange={(v) => { setOpen(v); if (!v && editing) { setEditing(null); setRows([emptyRow('r1'), emptyRow('r2')]); setMemo(''); } }}>
              <DialogTrigger asChild>
                <Button size="sm" className="gap-1.5"><Plus className="size-4" /> New journal</Button>
              </DialogTrigger>
              <DialogContent className="max-w-3xl">
                <DialogHeader>
                  <DialogTitle>{editing ? `Edit journal #${editing.entryNo}` : 'New journal entry'}</DialogTitle>
                  <FoldNav />
                  <DialogDescription>
                    Each line is one-sided — either a debit or a credit. The two columns must agree before this
                    can be saved.
                  </DialogDescription>
                </DialogHeader>

                <div className="grid gap-4 sm:grid-cols-3">
                  <Field label="Date" required>
                    <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
                  </Field>
                  {/* Zoho's Journal#: the entry number the save will give it (query list item 3). Every posting
                      shares the one counter, so the hint under it matters most here. An edit keeps its own. */}
                  <Field label="Journal#">
                    <NextNumberField kind="journal" date={date} existing={editing ? `#${editing.entryNo}` : null} />
                  </Field>
                  <Field label="Narration" required className="sm:col-span-2">
                    <Input
                      value={memo}
                      onChange={(e) => setMemo(e.target.value)}
                      placeholder="What this entry records"
                    />
                  </Field>
                  <Field label="Reverse automatically on" hint="For an accrual or provision; leave blank for an ordinary entry">
                    <Input type="date" value={reverseOn} min={date} onChange={(e) => setReverseOn(e.target.value)} />
                  </Field>
                  <Field label="Save as" className="sm:col-span-2"
                    hint={mode === 'optional' ? 'Kept out of the books until someone posts it' : mode === 'post_dated' ? 'Posts itself on the date above, which must be after today' : 'Posts to the books now'}>
                    <div>
                      <select value={mode} onChange={(e) => setMode(e.target.value as SaveMode)}
                        className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
                        <option value="post">Regular entry</option>
                        <option value="optional">Optional voucher</option>
                        <option value="post_dated">Post-dated voucher</option>
                      </select>
                    </div>
                  </Field>
                </div>

                <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed px-3 py-2 text-sm" data-slot="journal-templates">
                  <LayoutTemplate className="size-4 text-muted-foreground" />
                  <select aria-label="Start from a template" value="" onChange={(e) => { const t = templates.data?.templates.find((x) => x.id === e.target.value); if (t) applyTemplate(t); }}
                    className="h-8 min-w-48 rounded-md border border-input bg-background px-2 text-sm">
                    <option value="">{templates.data?.templates.length ? 'Start from a template…' : 'No templates yet'}</option>
                    {templates.data?.templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                  {tplName === null ? (
                    <Button size="sm" variant="ghost" className="ml-auto" disabled={rows.filter((r) => r.accountId).length < 2} onClick={() => setTplName(memo.trim().slice(0, 150))}>Save as template</Button>
                  ) : (
                    <span className="ml-auto flex items-center gap-2">
                      <Input aria-label="Template name" value={tplName} onChange={(e) => setTplName(e.target.value)} placeholder="Template name" className="h-8 w-56" maxLength={150} />
                      <Button size="sm" disabled={tplBusy || !tplName.trim()} onClick={saveTemplate}>{tplBusy ? 'Saving…' : 'Save'}</Button>
                      <Button size="sm" variant="ghost" onClick={() => setTplName(null)}>Cancel</Button>
                    </span>
                  )}
                </div>

                <div className="overflow-x-auto rounded-lg border thin-scroll">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                        <th className="px-3 py-2 text-left font-semibold">Account</th>
                        <th className="px-3 py-2 text-left font-semibold">Description</th>
                        <th className="px-3 py-2 text-right font-semibold">Debit</th>
                        <th className="px-3 py-2 text-right font-semibold">Credit</th>
                        <th className="w-8" />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={r.key} className="border-b last:border-0">
                          <td className="px-3 py-2">
                            <Combobox
                              options={accountChoices}
                              value={r.accountId}
                              onChange={(v) => update(r.key, { accountId: v, contactId: '', againstId: '', costCentreId: '' })}
                              placeholder="Select account"
                              searchPlaceholder="Search accounts by name or code"
                              showAvatar={false}
                              className="h-8"
                            />
                            {[AR_CODE, AP_CODE].includes(codeOf(r.accountId) ?? '') && (
                              <PartyBits
                                side={codeOf(r.accountId) === AR_CODE ? 'customer' : 'vendor'}
                                row={r}
                                // Settles a document only on the side that reduces what is owed.
                                canSettle={codeOf(r.accountId) === AR_CODE ? r.credit > 0 : r.debit > 0}
                                onChange={(patch) => update(r.key, patch)}
                              />
                            )}
                            {centres.length > 0 && onPnl(r.accountId) && (
                              <CostCentreSelect centres={centres} value={r.costCentreId} onChange={(v) => update(r.key, { costCentreId: v })} className="mt-1 h-7 text-xs" />
                            )}
                          </td>
                          <td className="px-3 py-2">
                            <Input
                              value={r.description}
                              onChange={(e) => update(r.key, { description: e.target.value })}
                              className="h-8 text-xs"
                            />
                          </td>
                          <td className="px-3 py-2">
                            <MoneyInput
                              valuePaise={r.debit}
                              onChangePaise={(p) => update(r.key, { debit: p, credit: p > 0 ? 0 : r.credit })}
                              className="h-8 w-32"
                            />
                          </td>
                          <td className="px-3 py-2">
                            <MoneyInput
                              valuePaise={r.credit}
                              onChangePaise={(p) => update(r.key, { credit: p, debit: p > 0 ? 0 : r.debit })}
                              className="h-8 w-32"
                            />
                          </td>
                          <td className="px-1 py-2">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
                              disabled={rows.length <= 2}
                            >
                              <Trash2 className="size-3.5 text-muted-foreground" />
                            </Button>
                          </td>
                        </tr>
                      ))}
                      <tr className="bg-muted/40 font-semibold">
                        <td className="px-3 py-2" colSpan={2}>Total</td>
                        <td className="px-3 py-2 text-right"><Money value={totalDr} /></td>
                        <td className="px-3 py-2 text-right"><Money value={totalCr} /></td>
                        <td />
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setRows((rs) => [...rs, emptyRow(`r${rs.length + 1}${Date.now()}`)])}
                    className="gap-1.5"
                  >
                    <Plus className="size-3.5" /> Add line
                  </Button>
                  <Badge
                    variant="outline"
                    className={
                      balanced
                        ? 'border-emerald-500/40 text-emerald-700 dark:text-emerald-300'
                        : 'border-amber-500/40 text-amber-700 dark:text-amber-300'
                    }
                  >
                    {balanced
                      ? 'Balanced — ready to post'
                      : `Out of balance by ₹${(Math.abs(totalDr - totalCr) / 100).toLocaleString('en-IN')}`}
                  </Badge>
                </div>

                {create.error && <p className="text-sm text-destructive">{create.error}</p>}

                <DialogFooter>
                  <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
                  <Button onClick={save} disabled={!balanced || create.busy || savingEdit} data-slot="save-journal">
                    {create.busy || savingEdit ? 'Saving…' : editing ? 'Save' : SAVE_LABEL[mode]}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
            </div>
          )
        }<ModuleMenu slug="journals" also={['expense-vouchers']} onRefresh={() => void state.refetch()} /></>
        }
      />

      <Card className="flex items-start gap-3 border-primary/30 bg-primary/5 p-4">
        <BookOpen className="mt-0.5 size-4 shrink-0 text-primary" />
        <p className="text-xs leading-relaxed text-muted-foreground">
          Manual journals are for things no document covers — depreciation, accruals, corrections, year-end
          adjustments. Everywhere else in the app, entries like these are created for you automatically.
        </p>
      </Card>

      {(held.data?.held.length ?? 0) > 0 && (
        <HeldList rows={held.data!.held as HeldJournalWithReversal[]} canAct={canCreate} onChanged={() => { held.refetch(); state.refetch(); }} />
      )}

      <label className="flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground" data-slot="show-reversed">
        <input type="checkbox" checked={showReversed} onChange={(e) => setShowReversed(e.target.checked)} />
        Show reversed entries (edited and deleted journals stay in the ledger as a reversed pair)
      </label>
      <AsyncPage state={state}>
        {(d) => (
          <DataTable
            rows={d.entries}
            columns={columns}
            getRowId={(r) => r.id}
            initialSort={{ key: 'no', dir: 'desc' }}
            dateFilter={{ getDate: (r) => r.date }}
            searchPlaceholder="Search narration…"
            emptyMessage="No manual journals yet."
          />
        )}
      </AsyncPage>

      <Dialog open={!!viewing} onOpenChange={(v) => !v && setViewing(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader><DialogTitle>Journal entry detail</DialogTitle></DialogHeader>
          {viewing && <JournalEntryTable entry={viewing} />}
          {viewing && <Attachments targetType="journal" targetId={viewing.id} canEdit={canCreate} title="Supporting documents" />}
          {viewing && <TagsPanel entity="journal_entry" id={viewing.id} canEdit={canCreate} />}
        </DialogContent>
      </Dialog>
      <Dialog open={!!deleting} onOpenChange={(o) => { if (!o) setDeleting(null); }}>
        <DialogContent data-slot="delete-journal-dialog">
          <DialogHeader>
            <DialogTitle>Delete journal #{deleting?.entryNo}?</DialogTitle>
            <DialogDescription>
              It is reversed on its own date and leaves this list; anything it settled is owed again. The pair stays in the ledger
              and the audit trail keeps a copy, as the law requires. A date in a locked period is refused.
            </DialogDescription>
          </DialogHeader>
          {/* Its entry is reversed, and the reversal says why (Accountant → Reversed Vouchers). */}
          <Input value={deleteReason} onChange={(e) => setDeleteReason(e.target.value)} maxLength={300}
            placeholder="Reason (needed): entered in error" data-slot="delete-journal-reason" />
          {deleteError && <p className="text-sm text-destructive" data-slot="delete-journal-error">{deleteError}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button variant="destructive" disabled={deleteBusy || deleteReason.trim().length < 4} className="gap-1.5" data-slot="confirm-delete-journal"
              onClick={async () => {
                if (!deleting) return;
                setDeleteBusy(true); setDeleteError(null);
                try {
                  await journal.remove(deleting.id, deleteReason.trim()); setDeleteReason('');
                  toast.success(`Journal #${deleting.entryNo} deleted`);
                  setDeleting(null);
                  state.refetch();
                } catch (e) {
                  setDeleteError(e instanceof Error ? e.message : String(e));
                } finally { setDeleteBusy(false); }
              }}>
              {deleteBusy && <Loader2 className="size-3.5 animate-spin" />} Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!reversing} onOpenChange={(o) => !o && setReversing(null)}>
        <DialogContent data-slot="reverse-dialog">
          <DialogHeader>
            <DialogTitle>Reverse journal #{reversing?.entryNo}?</DialogTitle>
            <DialogDescription>
              A mirror entry — every debit a credit, every credit a debit — is posted on the date below as &ldquo;Reversal of #{reversing?.entryNo}&rdquo;,
              and anything this journal settled is owed again. The original stays in the books marked &ldquo;Reversed by&rdquo; the new entry; nothing is
              deleted. A date in a locked period or a closed year is refused. Where a journal approval rule covers the amount, the reversal waits
              for someone else to approve it.
            </DialogDescription>
          </DialogHeader>
          <Field label="Reversal date" required>
            <Input type="date" value={reverseDate} onChange={(e) => { setReverseDate(e.target.value); setReverseError(null); }} data-slot="reverse-date" />
          </Field>
          <Field label="Reason" required hint="Kept with the reversal and in the audit trail">
            <Input value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} placeholder="Why is it being reversed?" maxLength={500} data-slot="reverse-reason" />
          </Field>
          {reverseError && (
            <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive" data-slot="reverse-error">
              <p>{reverseError.message}</p>
              {reverseError.firstOpenDate && (
                <Button size="xs" variant="outline" onClick={() => { setReverseDate(reverseError.firstOpenDate!); setReverseError(null); }} data-slot="use-first-open-date">
                  Use {dmy(reverseError.firstOpenDate)}, the first open date
                </Button>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setReversing(null)}>Cancel</Button>
            <Button variant="destructive" disabled={reverseBusy || !reverseDate} onClick={() => reversing && void doReverse(reversing, reverseDate)} data-slot="confirm-reverse">
              {reverseBusy && <Loader2 className="size-3.5 animate-spin" />} Reverse
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * Entries held out of the books: optional vouchers, post-dated ones waiting for
 * their day, and those a journal rule holds for approval.
 */
function HeldList({ rows, canAct, onChanged }: { rows: HeldJournalWithReversal[]; canAct: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const todayIso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const due = rows.filter((h) => h.kind === 'post_dated' && h.date <= todayIso).length;
  // Post-dated entries and auto-reversals whose date has come: what the scheduler does, by hand.
  const postDue = async () => {
    setBusy('due');
    try {
      const r = await voucherReversals.postDue();
      if (r.failed) toast.error(`${r.posted} posted, ${r.failed} could not post`, { description: r.errors[0] });
      else toast.success(`${r.posted} due entr${r.posted === 1 ? 'y' : 'ies'} posted${r.held ? `, ${r.held} sent for approval` : ''}`);
      onChanged();
    } catch (e) {
      toast.error('Not posted', { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };
  const [opened, setOpened] = useState<string | null>(null);
  const act = async (id: string, fn: () => Promise<{ status: string; entryNo?: number; approverRole?: string }>) => {
    setBusy(id);
    try {
      const r = await fn();
      toast.success(r.status === 'posted' ? `Posted as JE #${r.entryNo}` : r.status === 'approval' ? `Sent for ${r.approverRole} approval` : 'Discarded');
      onChanged();
    } catch (e) {
      toast.error('Not done', { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card className="mb-4 space-y-3 p-4">
      <div className="flex items-center gap-2">
        <Clock className="size-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold">Held out of the books</h3>
        <span className="text-xs text-muted-foreground">Counted in no report until posted</span>
        {canAct && due > 0 && (
          <Button size="xs" variant="outline" className="ml-auto" disabled={busy === 'due'} onClick={() => void postDue()} data-slot="post-due">
            Post {due} due now
          </Button>
        )}
      </div>
      <ul className="divide-y rounded-md border text-sm">
        {rows.map((h) => (
          <li key={h.id} className="px-3 py-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Badge variant={h.kind === 'approval' ? 'secondary' : 'outline'} className="gap-1 text-[10px]">
                {h.kind === 'post_dated' && <CalendarClock className="size-3" />}{KIND_LABEL[h.kind]}
              </Badge>
              <span className="tabular-nums text-muted-foreground">{dmy(h.date)}</span>
              <button type="button" className="font-medium hover:underline" onClick={() => setOpened(opened === h.id ? null : h.id)}>{h.memo}</button>
              {h.reverseOn && <span className="text-xs text-muted-foreground">reverses {dmy(h.reverseOn)}</span>}
              {h.reversesEntryNo && <Badge variant="outline" className="text-[10px]" data-slot="held-reverses">Reverses #{h.reversesEntryNo}</Badge>}
              {h.reason && h.reversesEntryNo && <span className="text-xs text-muted-foreground">Reason: {h.reason}</span>}
              <span className="text-xs text-muted-foreground">by {h.createdBy ?? 'unknown'}</span>
              <Money value={h.totalPaise} className="ml-auto font-medium" />
              {canAct && h.kind !== 'approval' && (
                <Button size="xs" variant="outline" disabled={busy === h.id} onClick={() => void act(h.id, () => heldJournals.post(h.id))}>Post now</Button>
              )}
              {h.kind === 'approval' && (
                <Link href="/approvals" className="text-xs font-medium text-primary hover:underline">Open approvals</Link>
              )}
              {canAct && (
                <Button size="xs" variant="ghost" disabled={busy === h.id} onClick={() => void act(h.id, () => heldJournals.discard(h.id))}>Discard</Button>
              )}
            </div>
            {h.lastError && <p className="mt-1 text-xs text-destructive">Not posted on its date: {h.lastError}</p>}
            {opened === h.id && (
              <table className="mt-2 w-full text-xs">
                <tbody>
                  {h.lines.map((l, i) => (
                    <tr key={i} className="border-t">
                      <td className="py-1 pr-2 font-mono text-muted-foreground">{l.accountCode}</td>
                      <td className="py-1 pr-2">{l.accountName}{l.description ? ` · ${l.description}` : ''}</td>
                      <td className="py-1 text-right">{l.debitPaise ? <Money value={l.debitPaise} /> : ''}</td>
                      <td className="py-1 text-right">{l.creditPaise ? <Money value={l.creditPaise} /> : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/**
 * The party on a Receivables or Payables line, and — on the side that reduces
 * what they owe or are owed — which of their open documents the line settles.
 */
function PartyBits({ side, row, canSettle, onChange }: {
  side: 'customer' | 'vendor';
  row: DraftRow;
  canSettle: boolean;
  onChange: (patch: Partial<DraftRow>) => void;
}) {
  const open = useApi(async () => {
    if (!row.contactId || !canSettle) return [];
    if (side === 'customer') {
      const r = await invoiceApi.list({ customerId: row.contactId, open: true, limit: 200 });
      return r.invoices.map((i) => ({ value: `invoice:${i.id}:${i.balancePaise}`, label: `${i.number} · ₹${(i.balancePaise / 100).toLocaleString('en-IN')} due` }));
    }
    const r = await billApi.list({ vendorId: row.contactId, open: true, limit: 200 });
    return r.bills.map((b) => ({ value: `bill:${b.id}:${b.balancePaise}`, label: `${b.vendorInvoiceNo || b.internalNo} · ₹${(b.balancePaise / 100).toLocaleString('en-IN')} due` }));
  }, [side, row.contactId, canSettle]);

  return (
    <div className="mt-1.5 space-y-1.5">
      <ContactPicker kind={side} value={row.contactId} onChange={(v) => onChange({ contactId: v, againstId: '' })} />
      {canSettle && row.contactId && (
        <Combobox
          options={[{ value: '', label: 'On account — no particular document' }, ...(open.data ?? [])]}
          value={row.againstId}
          onChange={(v) => onChange({ againstId: v })}
          placeholder="Settles…"
          showAvatar={false}
          className="h-8"
        />
      )}
    </div>
  );
}
