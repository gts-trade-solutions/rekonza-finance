'use client';

// Expenses, from the database.
//
// This page fetches its own accounts and bank accounts rather than reading the
// store's. Those two collections are still the seeded local ones, because the
// ledger and banking screens have not migrated and their rows reference the old
// ids — so a page that needs the server's ids asks for them directly.

import { FoldNav } from '@/components/layout/nav-state';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Loader2, Plus, Receipt, Tags, Wallet } from 'lucide-react';
import { DeleteButton, EditButton } from '@/components/shared/row-actions';
import { TagsPanel } from '@/components/shared/tags-panel';
import { CustomFieldsPanel } from '@/components/shared/custom-fields-panel';
import { toast } from 'sonner';
import { toastWarnings } from '@/lib/api/warnings';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Combobox } from '@/components/ui/combobox';
import { ContactPicker } from '@/components/forms/quick-create';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from '@/components/ui/dialog';
import { PageHeader } from '@/components/shared/page-header';
import { ModuleMenu } from '@/components/shared/module-menu';
import { DataTable, type Column } from '@/components/shared/data-table';
import { Money } from '@/components/shared/money';
import { EmptyState } from '@/components/shared/empty-state';
import { AsyncPage, LoadingRows, Refreshing } from '@/components/shared/async-state';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { NextNumberField } from '@/components/forms/next-number-field';
import { usePermission } from '@/lib/store/hooks';
import { useSession } from '@/components/layout/session-provider';
import { ALL_TIME, type RangeValue } from '@/lib/date-range';
import { today } from '@/lib/selectors';
import { formatINRCompact } from '@/lib/money';
import { GST_RATES } from '@/lib/tax/gst';
import { api, expenses as expenseApi, projects, type ExpenseListItem } from '@/lib/api/client';
import { useApi, useApiAction } from '@/lib/api/use-api';
import { CostCentrePicker } from '@/components/forms/cost-centre-picker';

interface ExpenseMasters {
  accounts: { id: string; code: string; name: string; type: string }[];
  bankAccounts: { id: string; name: string; kind: string }[];
  contacts: { id: string; kind: string; displayName: string }[];
}

const BLANK = {
  accountId: '',
  vendorId: '',
  paidThroughId: '',
  amount: 0,
  gst: 18,
  notes: '',
  reference: '',
  billable: false,
  billTo: '',
  projectId: '',
  // A journey claimed by the kilometre: distance times the rate, no GST.
  mileage: false,
  km: 0,
  ratePerKm: 0,
  itcEligibility: 'eligible' as 'eligible' | 'ineligible' | 'capital_goods',
  // Zoho asks the date; today unless changed.
  date: '',
};

export default function ExpensesPage() {
  const canCreate = usePermission('purchases', 'create');
  const session = useSession();

  const [range, setRange] = useState<RangeValue>(() => ({ ...ALL_TIME, mode: 'all' }));
  const [open, setOpen] = useState(false);
  const [f, setF] = useState(BLANK);
  const [costCentreId, setCostCentreId] = useState('');
  const [tagging, setTagging] = useState<ExpenseListItem | null>(null);
  // Zoho's Edit and Delete on an expense.
  const canEdit = usePermission('purchases', 'edit');
  const canDelete = usePermission('purchases', 'void');
  const [editing, setEditing] = useState<{ id: string; number: string } | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [deleting, setDeleting] = useState<ExpenseListItem | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteReason, setDeleteReason] = useState('');
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // ?edit=<id>: arrived from a ledger row's ⋯ → Edit — that expense opens for editing.
  const editParam = useSearchParams().get('edit');
  const [editOpened, setEditOpened] = useState(false);
  useEffect(() => {
    if (!editParam || editOpened) return;
    setEditOpened(true);
    void startEdit({ id: editParam } as ExpenseListItem);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editParam, editOpened]);
  const startEdit = async (r: ExpenseListItem) => {
    try {
      const e = await expenseApi.get(r.id);
      setEditing({ id: e.id, number: e.number });
      setF({
        ...BLANK,
        accountId: e.accountId, vendorId: e.vendorId ?? '', paidThroughId: e.paidThroughBankAccountId,
        amount: e.mileage ? 0 : e.amountPaise, gst: e.gstRatePct, notes: e.notes ?? '', reference: e.reference ?? '',
        billable: e.isBillable, billTo: e.billableCustomerId ?? '', projectId: e.projectId ?? '',
        mileage: !!e.mileage, km: e.mileage?.km ?? 0, ratePerKm: e.mileage?.ratePaise ?? 0,
        itcEligibility: e.itcEligibility, date: e.date,
      });
      setCostCentreId(e.costCentreId ?? '');
      setOpen(true);
    } catch (err) {
      toast.error('That expense could not be loaded', { description: err instanceof Error ? err.message : String(err) });
    }
  };

  const state = useApi(
    () =>
      expenseApi.list({
        from: range.mode === 'all' ? undefined : range.from,
        to: range.mode === 'all' ? undefined : range.to,
        limit: 500,
      }),
    [range.from, range.to, range.mode],
  );

  const masters = useApi<ExpenseMasters>(() => api.get<ExpenseMasters>('/api/masters'), []);
  const create = useApiAction(expenseApi.create);
  const projectList = useApi(() => (open ? projects.list({ status: 'active' }) : Promise.resolve({ projects: [] })), [open]);
  const projectOptions = useMemo(() => (projectList.data?.projects ?? []).map((p) => ({ value: p.id, label: p.name, sublabel: p.customerName })), [projectList.data]);

  const options = useMemo(() => {
    const m = masters.data;
    return {
      expenseAccounts: (m?.accounts ?? [])
        .filter((a) => a.type === 'expense')
        .map((a) => ({ value: a.id, label: a.name, sublabel: a.code })),
      banks: (m?.bankAccounts ?? []).map((b) => ({ value: b.id, label: b.name, sublabel: b.kind })),
      vendors: (m?.contacts ?? [])
        .filter((c) => c.kind === 'vendor' || c.kind === 'both')
        .map((c) => ({ value: c.id, label: c.displayName })),
    };
  }, [masters.data]);

  const save = async () => {
    const amount = f.mileage ? Math.round(f.km * f.ratePerKm) : f.amount;
    if (f.billable && !f.billTo && !f.projectId) {
      toast.error('Say which customer it is re-charged to, or the project it is for.');
      return;
    }
    if (!f.accountId || amount <= 0 || !f.paidThroughId) {
      toast.error('Pick a category, an account it was paid from, and an amount.');
      return;
    }

    const payload = {
      branchId: session.user.branchId ?? session.branches[0]?.id,
      date: f.date || today(),
      accountId: f.accountId,
      paidThroughBankAccountId: f.paidThroughId,
      // What was entered is what was actually paid; the server extracts the GST
      // inside it rather than adding tax on top.
      amountPaise: f.mileage ? 0 : f.amount,
      gstRatePct: f.mileage ? 0 : f.gst,
      mileage: f.mileage ? { km: f.km, ratePaise: f.ratePerKm } : undefined,
      vendorId: f.vendorId || undefined,
      itcEligibility: f.itcEligibility,
      isBillable: f.billable,
      billableCustomerId: f.billable && !f.projectId ? f.billTo || undefined : undefined,
      projectId: f.projectId || undefined,
      reference: f.reference || undefined,
      notes: f.notes || undefined,
      costCentreId: costCentreId || undefined,
    };
    if (editing) {
      setSavingEdit(true);
      try {
        const done = await expenseApi.update(editing.id, payload);
        toast.success(`Expense ${done.number} updated`, { description: 'Its entry was reversed and posted again; the audit trail keeps the old version.' });
        setOpen(false);
        setEditing(null);
        setF({ ...BLANK, paidThroughId: f.paidThroughId });
        await state.refetch();
      } catch (err) {
        toast.error('Not saved', { description: err instanceof Error ? err.message : String(err) });
      } finally { setSavingEdit(false); }
      return;
    }
    const created = await create.run(payload);

    if (!created) {
      if (create.wasQueued()) { setOpen(false); setF(BLANK); return; }
      toast.error(create.error ?? 'Could not record the expense.');
      return;
    }

    toastWarnings(created);
    toast.success(`Expense ${created.number} recorded`, {
      description:
        f.itcEligibility === 'eligible' && f.gst > 0
          ? 'Posted with the input credit claimed.'
          : 'Posted with the tax folded into the cost.',
    });
    setOpen(false);
    setF({ ...BLANK, paidThroughId: f.paidThroughId });
    await state.refetch();
  };

  const columns: Column<ExpenseListItem>[] = [
    { key: 'number', header: 'Expense #', sortValue: (r) => r.number, cell: (r) => <span className="font-medium">{r.number}</span> },
    {
      key: 'date',
      header: 'Date',
      sortValue: (r) => r.date,
      cell: (r) => new Date(r.date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: '2-digit' }),
    },
    {
      key: 'category',
      header: 'Category',
      sortValue: (r) => r.accountName,
      cell: (r) => (
        <span>
          <span className="font-mono text-xs text-muted-foreground">{r.accountCode}</span> {r.accountName}
        </span>
      ),
    },
    {
      key: 'notes',
      header: 'Description',
      sortValue: (r) => r.notes ?? '',
      cell: (r) => <span className="text-sm text-muted-foreground">{r.notes ?? '—'}</span>,
    },
    { key: 'paid', header: 'Paid through', sortValue: (r) => r.paidThrough, cell: (r) => r.paidThrough },
    {
      key: 'itc',
      header: 'Input credit',
      sortValue: (r) => r.itcEligibility,
      cell: (r) =>
        r.taxPaise > 0 ? (
          <Badge
            variant="outline"
            className={`text-[10px] ${r.itcEligibility === 'ineligible' ? 'border-amber-500/40 text-amber-600 dark:text-amber-400' : ''}`}
          >
            {r.itcEligibility === 'eligible' ? 'Claimed' : r.itcEligibility === 'ineligible' ? 'In cost' : 'Capital'}
          </Badge>
        ) : (
          <span className="text-xs text-muted-foreground">No GST</span>
        ),
    },
    { key: 'total', header: 'Total paid', align: 'right', sortValue: (r) => r.totalPaise, cell: (r) => <Money value={r.totalPaise} /> },
    { key: 'tags', header: '', sortValue: () => 0, cell: (r) => <Button size="icon-sm" variant="ghost" aria-label={`Tags and details for ${r.number}`} onClick={() => setTagging(r)}><Tags className="size-3.5" /></Button> },
    {
      key: 'change', header: '', align: 'right', sortValue: () => 0,
      cell: (r) => (
        // The words beside the icons: the client looks for "Edit" and "Delete".
        <div className="flex justify-end gap-1">
          {canEdit && <EditButton onClick={() => void startEdit(r)} slot="edit-expense" title={`Edit ${r.number}`} />}
          {canDelete && <DeleteButton onClick={() => { setDeleteError(null); setDeleting(r); }} slot="delete-expense" title={`Delete ${r.number}`} />}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Expenses"
        description="Money already spent, with no supplier bill to settle later — it posts and closes in one step."
        actions={<>{
          <>
            <Refreshing active={state.refreshing} />
            {canCreate && (
              <Dialog open={open} onOpenChange={(v) => { setOpen(v); if (!v && editing) { setEditing(null); setF({ ...BLANK, paidThroughId: f.paidThroughId }); } }}>
                <DialogTrigger asChild>
                  <Button size="sm" className="gap-1.5"><Plus className="size-4" /> New expense</Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader><DialogTitle>{editing ? `Edit expense ${editing.number}` : 'Record expense'}</DialogTitle></DialogHeader>
                  <FoldNav />
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Date" required>
                      <Input type="date" value={f.date || today()} onChange={(e) => setF({ ...f, date: e.target.value })} data-slot="expense-date" />
                    </Field>
                    {/* Expense#: the number the save will give it (query list item 3); an edit keeps its own. */}
                    <Field label="Expense#">
                      <NextNumberField kind="expense" date={f.date || today()} existing={editing ? editing.number : null} />
                    </Field>
                    <label className="flex items-center justify-between gap-3 rounded-md border p-3 text-sm sm:col-span-2">
                      <span>Mileage<span className="block text-xs text-muted-foreground">A journey claimed by the kilometre: the distance times the rate, with no GST.</span></span>
                      <Switch checked={f.mileage} onCheckedChange={(v) => setF({ ...f, mileage: v })} data-slot="mileage-switch" />
                    </label>
                    <Field label="Category" required className="sm:col-span-2">
                      <Combobox
                        options={options.expenseAccounts}
                        value={f.accountId}
                        onChange={(v) => setF({ ...f, accountId: v })}
                        placeholder="Select expense account"
                        searchPlaceholder="Search accounts by name or code"
                        showAvatar={false}
                      />
                    </Field>
                    {f.mileage ? (
                      <>
                        <Field label="Distance (km)" required>
                          <Input type="number" min={0} step="0.1" value={f.km || ''} onChange={(e) => setF({ ...f, km: Number(e.target.value) || 0 })} />
                        </Field>
                        <Field label="Rate a km" required hint={f.km && f.ratePerKm ? `Comes to ₹${(Math.round(f.km * f.ratePerKm) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : undefined}>
                          <MoneyInput valuePaise={f.ratePerKm} onChangePaise={(p) => setF({ ...f, ratePerKm: p })} />
                        </Field>
                      </>
                    ) : (
                    <Field label="Amount paid" required hint="Including GST — the tax is extracted from it">
                      <MoneyInput valuePaise={f.amount} onChangePaise={(p) => setF({ ...f, amount: p })} />
                    </Field>
                    )}
                    {!f.mileage && <Field label="GST rate">
                      <Combobox
                        options={GST_RATES.map((r) => ({ value: String(r), label: `${r}%` }))}
                        value={String(f.gst)}
                        onChange={(v) => setF({ ...f, gst: Number(v) })}
                        showAvatar={false}
                        searchPlaceholder="Rate"
                      />
                    </Field>}
                    <CostCentrePicker value={costCentreId} onChange={setCostCentreId} />
                    <Field label="Paid through" required>
                      <Combobox
                        options={options.banks}
                        value={f.paidThroughId}
                        onChange={(v) => setF({ ...f, paidThroughId: v })}
                        placeholder="Select account"
                        searchPlaceholder="Search accounts"
                        showAvatar={false}
                      />
                    </Field>
                    <Field label="Vendor" hint="Optional">
                      <ContactPicker
                        kind="vendor"
                        value={f.vendorId}
                        onChange={(v) => setF({ ...f, vendorId: v })}
                        placeholder="None"
                        canCreate={canCreate}
                      />
                    </Field>
                    <Field
                      label="Input credit"
                      className="sm:col-span-2"
                      hint="Credit on some things is blocked outright, and then the tax is part of the cost"
                    >
                      <Combobox
                        options={[
                          { value: 'eligible', label: 'Claimable' },
                          { value: 'ineligible', label: 'Blocked — Section 17(5)' },
                          { value: 'capital_goods', label: 'Capital goods' },
                        ]}
                        value={f.itcEligibility}
                        onChange={(v) => setF({ ...f, itcEligibility: v as typeof f.itcEligibility })}
                        showAvatar={false}
                      />
                    </Field>
                    <Field label="Description" className="sm:col-span-2">
                      <Input
                        value={f.notes}
                        onChange={(e) => setF({ ...f, notes: e.target.value })}
                        placeholder="What the expense was for"
                      />
                    </Field>
                    <div className="flex items-center justify-between gap-3 rounded-md border p-3 sm:col-span-2">
                      <div>
                        <p className="text-sm font-medium">Billable to a customer</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          Offered on the customer&rsquo;s next invoice, or billed with its project.
                        </p>
                      </div>
                      <Switch checked={f.billable} onCheckedChange={(v) => setF({ ...f, billable: v })} />
                    </div>
                    <Field label="Project" hint={f.billable ? 'Re-charged to the project’s customer when it is billed' : 'Optional: a cost of the project'}>
                      <Combobox options={projectOptions} value={f.projectId} onChange={(v) => setF({ ...f, projectId: v })} placeholder="None" showAvatar={false} clearable />
                    </Field>
                    {f.billable && !f.projectId && (
                      <Field label="Re-charge to" required>
                        <ContactPicker kind="customer" value={f.billTo} onChange={(v) => setF({ ...f, billTo: v })} placeholder="Customer" canCreate={canCreate} />
                      </Field>
                    )}
                  </div>
                  {create.error && <p className="text-sm text-destructive">{create.error}</p>}
                  <DialogFooter>
                    <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
                    <Button onClick={save} disabled={create.busy || savingEdit} data-slot="save-expense">
                      {create.busy || savingEdit ? 'Saving…' : editing ? 'Save' : 'Record expense'}
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            )}
          </>
        }<ModuleMenu slug="expenses" also={['expense-vouchers']} onRefresh={() => void state.refetch()} /></>
        }
      />

      <AsyncPage state={state} loading={<LoadingRows rows={6} />}>
        {(data) =>
          data.summary.count === 0 && range.mode === 'all' ? (
            <EmptyState
              icon={Receipt}
              title="No expenses yet"
              description="Record what you have already paid for — fuel, rent, utilities."
            />
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <Card className="p-4">
                  <p className="text-xs text-muted-foreground">Expenses</p>
                  <p className="mt-1.5 tabular text-2xl font-semibold">{data.summary.count}</p>
                </Card>
                <Card className="flex items-start justify-between gap-3 p-4">
                  <div>
                    <p className="text-xs text-muted-foreground">Total paid</p>
                    <p className="mt-1.5 tabular text-2xl font-semibold">
                      {formatINRCompact(data.summary.totalPaise)}
                    </p>
                  </div>
                  <Wallet className="size-5 text-muted-foreground" />
                </Card>
              </div>

              <DataTable
                rows={data.expenses}
                columns={columns}
                getRowId={(r) => r.id}
                initialSort={{ key: 'date', dir: 'desc' }}
                searchPlaceholder="Search description or category…"
                dateFilter={{ getDate: (r) => r.date, value: range, onChange: setRange }}
              />
            </>
          )
        }
      </AsyncPage>
      <Dialog open={!!deleting} onOpenChange={(o) => { if (!o) setDeleting(null); }}>
        <DialogContent data-slot="delete-expense-dialog">
          <DialogHeader>
            <DialogTitle>Delete expense {deleting?.number}?</DialogTitle>
            <DialogDescription>It is removed and its entry is reversed in the ledger. The audit trail keeps a copy of it as it was.</DialogDescription>
          </DialogHeader>
          {/* Its entry is reversed, and the reversal says why (Accountant → Reversed Vouchers). */}
          <Input value={deleteReason} onChange={(e) => setDeleteReason(e.target.value)} maxLength={300}
            placeholder="Reason (needed): entered in error" data-slot="delete-expense-reason" />
          {deleteError && <p className="text-sm text-destructive" data-slot="delete-expense-error">{deleteError}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button variant="destructive" disabled={deleteBusy || deleteReason.trim().length < 4} className="gap-1.5" data-slot="confirm-delete-expense"
              onClick={async () => {
                if (!deleting) return;
                setDeleteBusy(true); setDeleteError(null);
                try {
                  await expenseApi.remove(deleting.id, deleteReason.trim()); setDeleteReason('');
                  toast.success(`Expense ${deleting.number} deleted`);
                  setDeleting(null);
                  await state.refetch();
                } catch (err) {
                  setDeleteError(err instanceof Error ? err.message : String(err));
                } finally { setDeleteBusy(false); }
              }}>
              {deleteBusy && <Loader2 className="size-3.5 animate-spin" />} Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!tagging} onOpenChange={(o) => !o && setTagging(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader><DialogTitle>{tagging?.number}: tags and details</DialogTitle></DialogHeader>
          {tagging && <TagsPanel entity="expense" id={tagging.id} canEdit={canCreate} />}
          {tagging && <CustomFieldsPanel entity="expense" id={tagging.id} canEdit={canCreate} />}
          {tagging && <p className="text-xs text-muted-foreground">Reporting tags and custom fields for expenses are set up under Settings.</p>}
        </DialogContent>
      </Dialog>
    </>
  );
}
