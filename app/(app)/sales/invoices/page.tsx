'use client';

// The invoice list, served by the API rather than the local store.
//
// Filtering and totals happen in SQL. The demo held every invoice in memory
// because there were thirty of them; a real book has tens of thousands, and
// shipping them all to the browser to filter would be slow long before it was
// wrong. The date range and status tab go to the server as query parameters,
// and the summary tiles come back describing the same filtered set — so the
// figures above the table always describe the table.

import { NewSplitButton } from '@/components/shared/new-split-button';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { useMemo, useState } from 'react';
import { Download, FileCheck2, FileCode2, FileJson, Mail, Plus, Receipt, Send } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { PaymentSummary } from '@/components/shared/payment-summary';
import { PageHeader } from '@/components/shared/page-header';
import { ModuleMenu } from '@/components/shared/module-menu';
import { DataTable, type Column } from '@/components/shared/data-table';
import { BulkPrintButton } from '@/components/shared/document-menu';
import { SavedViews } from '@/components/shared/saved-views';
import { Money } from '@/components/shared/money';
import { InvoiceStatus } from '@/components/shared/invoice-status';
import { EInvoiceMark } from '@/components/shared/einvoice-mark';
import { EmptyState } from '@/components/shared/empty-state';
import { InvoiceCsvJsonDialog } from '@/components/sales/invoice-csv-json-dialog';
import { AsyncPage, LoadingRows, Refreshing } from '@/components/shared/async-state';
import { usePermission } from '@/lib/store/hooks';
import { ALL_TIME, type RangeValue } from '@/lib/date-range';
import { formatINRCompact, toRupees } from '@/lib/money';
import { downloadCsv, downloadJson } from '@/components/shared/report-shell';
import { api, gst, invoices as invoiceApi, type InvoiceListItem, type InvoiceListResponse } from '@/lib/api/client';
import { useApi, useApiAction } from '@/lib/api/use-api';
import { useAssistantMade } from '@/components/ai/credits-provider';

// Three statuses an issued invoice can have; drafts and cancelled ones apart.
const FILTERS = ['all', 'unpaid', 'partially_paid', 'paid', 'draft', 'void'] as const;

const TAB_LABEL: Record<(typeof FILTERS)[number], string> = {
  all: 'All',
  unpaid: 'Unpaid',
  partially_paid: 'Partially paid',
  paid: 'Paid',
  draft: 'Drafts',
  void: 'Cancelled',
};

const SUPPLY_SHORT: Record<string, string> = {
  intra: 'CGST+SGST',
  inter: 'IGST',
  export_lut: 'Export · IGST nil (LUT)',
  export_with_tax: 'Export · IGST paid',
  sez: 'SEZ',
  nil_or_exempt: 'Nil / exempt',
};

export default function InvoicesPage() {
  const router = useRouter();
  const canCreate = usePermission('sales', 'create');
  const canEdit = usePermission('sales', 'edit');

  const [filter, setFilter] = useState<string>('all');
  const [range, setRange] = useState<RangeValue>(() => ({ ...ALL_TIME, mode: 'all' }));
  // ⋯ → Convert CSV to JSON: invoices made elsewhere, as GSTR-1, e-invoice or plain JSON.
  const [csvJson, setCsvJson] = useState(false);

  // The GST portal's GSTR-1 JSON for one month: the month the list is on, or the one the person
  // names when the list shows all dates. Built on the server from every invoice and note of the
  // month, rate by rate, as GST → GSTR-1 → Export builds it (the same file).
  const exportGstJson = async () => {
    const inView = range.mode === 'all' ? '' : range.from.slice(0, 7);
    const thisMonth = new Date().toISOString().slice(0, 7);
    const month = inView && inView === range.to.slice(0, 7) ? inView : window.prompt('Which month, as YYYY-MM? The GST portal takes one month at a time.', inView || thisMonth);
    if (!month) return;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) { toast.error('Give the month as YYYY-MM, for example 2026-11.'); return; }
    try {
      downloadJson(`GSTR1-${month}.json`, await gst.gstr1File(month));
      toast.success(`GST JSON for ${month} downloaded`, { description: 'Every invoice and note of the month, in the GST portal format (GSTR-1). On gst.gov.in: Returns → GSTR-1 → Prepare Offline → Upload. The full return, with its tables and tie-out, is under GST & Taxes → GSTR-1.' });
    } catch (e) {
      toast.error('Could not build the GST JSON', { description: e instanceof Error ? e.message : String(e) });
    }
  };

  // Refetched whenever the filter or the period changes, because both are
  // applied by the database rather than in the browser; and after the proforma
  // assistant makes an invoice from the panel.
  const made = useAssistantMade();
  const state = useApi<InvoiceListResponse>(
    () =>
      invoiceApi.list({
        status: filter === 'all' ? undefined : filter,
        from: range.mode === 'all' ? undefined : range.from,
        to: range.mode === 'all' ? undefined : range.to,
        limit: 500,
      }),
    [filter, range.from, range.to, range.mode, made],
  );

  // Zoho's payment summary describes everything still owed, whatever view the
  // list is showing, so it reads every open invoice on its own.
  const open = useApi(() => invoiceApi.list({ open: true, limit: 500 }), [made]);

  const send = useApiAction(invoiceApi.send);
  const mail = useApi(() => api.get<{ configured: boolean }>('/api/email'), []);

  // Tab counts come back with the data, over the same period and ignoring the
  // status filter. A second request for them could land out of order and show
  // counts for a period the table is no longer displaying.
  const tabs = useMemo(() => {
    const counts = state.data?.statusCounts ?? {};
    return FILTERS.map((f) => ({
      value: f,
      label: TAB_LABEL[f],
      count: counts[f] ?? 0,
    })).filter((t) => ['all', 'unpaid', 'partially_paid', 'paid'].includes(t.value) || t.count > 0);
  }, [state.data]);

  // Zoho's columns, in Zoho's order: DATE | INVOICE# | ORDER NUMBER | CUSTOMER NAME |
  // STATUS | DUE DATE | AMOUNT | BALANCE DUE. Rekonza's Supply stays under Customize Columns.
  const day = (d: string) => new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  const columns: Column<InvoiceListItem>[] = [
    { key: 'date', header: 'Date', sortValue: (r) => r.date, cell: (r) => day(r.date) },
    {
      key: 'number',
      header: 'Invoice#',
      sortValue: (r) => r.number,
      cell: (r) => (
        <div className="flex items-center gap-1.5">
          <span className="font-medium text-link">{r.number}</span>
          <EInvoiceMark einvoice={{ status: r.einvoice.status as never, irn: r.einvoice.irn ?? undefined }} />
        </div>
      ),
    },
    { key: 'order', header: 'Order Number', sortValue: (r) => r.orderNumber ?? '', cell: (r) => r.orderNumber ?? '' },
    { key: 'customer', header: 'Customer Name', sortValue: (r) => r.customerName, cell: (r) => r.customerName },
    { key: 'status', header: 'Status', sortValue: (r) => r.status, cell: (r) => <InvoiceStatus status={r.status} dueDate={r.dueDate} balancePaise={r.balancePaise} /> },
    { key: 'due', header: 'Due Date', sortValue: (r) => r.dueDate, cell: (r) => day(r.dueDate) },
    { key: 'total', header: 'Amount', align: 'right', sortValue: (r) => r.totalPaise, cell: (r) => <Money value={r.totalPaise} /> },
    {
      key: 'supply',
      header: 'Supply',
      defaultHidden: true,
      sortValue: (r) => r.supplyType,
      cell: (r) => (
        <span className="text-xs uppercase text-muted-foreground">
          {SUPPLY_SHORT[r.supplyType] ?? r.supplyType.replaceAll('_', ' ')}
        </span>
      ),
    },
    {
      key: 'balance',
      header: 'Balance Due',
      align: 'right',
      sortValue: (r) => r.balancePaise,
      cell: (r) => (
        <Money
          value={r.balancePaise}
          className={r.balancePaise > 0 ? 'font-medium' : 'text-muted-foreground'}
        />
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Invoices"
        description="Every approved invoice posts a balanced journal entry the moment it is created."
        actions={<>{
          <>
            <Refreshing active={state.refreshing} />
            <SavedViews list="invoices" current={{ status: filter, range }} onApply={(v) => { setFilter(String(v.status ?? 'all')); if (v.range) setRange(v.range as RangeValue); }} />
            {canCreate && (
              <NewSplitButton href="/sales/invoices/new" more={[
                { label: 'New Invoice', href: '/sales/invoices/new' },
                { label: 'New Bill Of Supply', href: '/sales/invoices/new?type=bill-of-supply' },
                { label: 'New Recurring Invoice', href: '/sales/recurring?new=1' },
                { label: 'New Credit Note', href: '/sales/credit-notes/new' },
              ]} />
            )}
          </>
        }<ModuleMenu slug="invoices" onRefresh={() => void state.refetch()}>
          {/* The client (2026-11-28): "convert all the data to export JSON format here, GST connected".
              The month's invoices, credit and debit notes as the GST portal's GSTR-1 JSON, from the list itself. */}
          <DropdownMenuItem onClick={() => void exportGstJson()} data-slot="module-gst-json"><FileJson className="mr-2 size-4 text-primary" /> GST JSON (GSTR-1, portal upload)</DropdownMenuItem>
          {/* The client (2026-12-21): "csv convert to json option for invoices". A CSV of invoices from another
              program becomes the GSTR-1 file, the e-invoice bulk file or plain JSON, in the browser; nothing is saved. */}
          <DropdownMenuItem onClick={() => setCsvJson(true)} data-slot="module-csv-json"><FileCode2 className="mr-2 size-4 text-primary" /> Convert CSV to JSON</DropdownMenuItem>
          {/* Zoho's ⋯ → Preferences: Invoice Preferences. */}
          <DropdownMenuItem onClick={() => router.push('/settings/preferences/invoices')} data-slot="module-preferences">Preferences</DropdownMenuItem>
        </ModuleMenu></>
        }
      />
      {csvJson && <InvoiceCsvJsonDialog open onOpenChange={setCsvJson} />}

      <AsyncPage state={state} loading={<LoadingRows rows={8} />}>
        {(data) => {
          const awaitingIrn = data.invoices.filter(
            (i) => i.einvoice.status === 'pending' || i.einvoice.status === 'failed',
          ).length;

          return data.summary.count === 0 && range.mode === 'all' && filter === 'all' ? (
            <EmptyState
              icon={Receipt}
              title="No invoices yet"
              description="Create your first invoice — GST is worked out automatically from the customer's state."
              action={
                canCreate && (
                  <Button asChild>
                    <Link href="/sales/invoices/new">New invoice</Link>
                  </Button>
                )
              }
            />
          ) : (
            <>
              <PaymentSummary
                side="receivables"
                docs={open.data?.invoices ?? null}
                extra={[
                  { label: 'Invoices in view', value: `${data.summary.count} · ${formatINRCompact(data.summary.totalPaise)}` },
                  { label: 'Awaiting IRN', value: String(awaitingIrn), tone: awaitingIrn > 0 ? 'warning' : undefined },
                ]}
              />

              <DataTable
                rows={data.invoices}
                columns={columns}
                getRowId={(r) => r.id}
                onRowClick={(r) => router.push(`/sales/invoices/${r.id}`)}
                searchPlaceholder="Search invoice no. or customer…"
                initialSort={{ key: 'date', dir: 'desc' }}
                tabs={tabs}
                activeTab={filter}
                onTabChange={setFilter}
                dateFilter={{ getDate: (r) => r.date, value: range, onChange: setRange }}
                selectable={canEdit}
                bulkActions={(selected, clear) => (
                  <>
                    <BulkPrintButton kind="invoice" ids={selected.map((r) => r.id)} />
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={send.busy}
                      onClick={async () => {
                        // Sequential on purpose: each send posts the invoice if
                        // it was still a draft, and firing them together would
                        // have several transactions contending for one counter.
                        let sent = 0;
                        for (const inv of selected) {
                          if (await send.run(inv.id)) sent++;
                        }
                        if (sent) toast.success(`${sent} invoice(s) marked sent`);
                        if (send.error) toast.error(send.error);
                        clear();
                        await state.refetch();
                      }}
                      className="gap-1"
                    >
                      <Send className="size-3" /> Send
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={async () => {
                        const pending = selected.filter(
                          (i) => i.einvoice.status === 'pending' || i.einvoice.status === 'failed',
                        );
                        if (!pending.length) { toast.info('Those invoices already carry an IRN, or do not need one'); clear(); return; }
                        // One at a time: the IRP takes them in order, and a refusal for one should not stop the rest.
                        let done = 0; let live = true; const refused: string[] = [];
                        for (const inv of pending) {
                          try { const r = await gst.submitEinvoice(inv.id); done++; live = live && r.live; } catch (e) { refused.push(`${inv.number}: ${e instanceof Error ? e.message : String(e)}`); }
                        }
                        if (done) toast.success(`${done} IRN${done === 1 ? '' : 's'} registered`, { description: live ? undefined : 'Through the built-in stand-in: nothing was filed with the government portal.' });
                        if (refused.length) toast.error(`${refused.length} refused`, { description: refused.slice(0, 3).join(' · ') });
                        clear();
                        await state.refetch();
                      }}
                      className="gap-1"
                    >
                      <FileCheck2 className="size-3" /> Submit to IRP
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        downloadCsv('invoices.csv', [
                          ['Invoice', 'Customer', 'Date', 'Due', 'Status', 'Total', 'Balance'],
                          ...selected.map((i) => [
                            i.number, i.customerName, i.date, i.dueDate, i.status,
                            toRupees(i.totalPaise), toRupees(i.balancePaise),
                          ]),
                        ]);
                        clear();
                      }}
                      className="gap-1"
                    >
                      <Download className="size-3" /> Export
                    </Button>
                    {mail.data?.configured && (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={async () => {
                          const issued = selected.filter((i) => i.status !== 'draft' && i.status !== 'void');
                          let sent = 0; const failed: string[] = [];
                          for (const inv of issued) {
                            try { await api.post('/api/email', { kind: 'invoice', invoiceId: inv.id }); sent++; } catch (e) { failed.push(`${inv.number}: ${e instanceof Error ? e.message : String(e)}`); }
                          }
                          if (sent) toast.success(`${sent} invoice(s) emailed`, { description: 'Each to the people at the customer marked to receive documents.' });
                          if (failed.length) toast.error(`${failed.length} not sent`, { description: failed.slice(0, 3).join(' · ') });
                          clear();
                          await state.refetch();
                        }}
                        className="gap-1"
                        data-slot="bulk-email"
                      >
                        <Mail className="size-3" /> Email
                      </Button>
                    )}
                  </>
                )}
              />
            </>
          );
        }}
      </AsyncPage>
    </>
  );
}
