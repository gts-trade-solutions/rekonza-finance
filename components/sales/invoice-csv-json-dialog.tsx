'use client';

// Invoices → ⋯ → Convert CSV to JSON (lib/imports/invoice-csv-json.ts).
//
// A CSV of invoices made somewhere else becomes the GST portal's GSTR-1 file,
// the IRP's e-invoice bulk-upload file, or plain JSON. Everything happens in
// the browser: the books are not touched, and the online demo, which saves
// nothing, converts as well as the live site does.

import { useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Download, FileJson, FileSpreadsheet, Upload, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Field } from '@/components/shared/form-bits';
import { downloadCsv, downloadJson } from '@/components/shared/report-shell';
import { downloadZip } from '@/lib/xlsx';
import { useAppStore } from '@/lib/store';
import { formatINR } from '@/lib/money';
import { TEXT_FILE_TYPES } from '@/lib/delimited';
import { readGrid } from '@/lib/imports/read-file';
import { GST_STATES } from '@/lib/tax/gst';
import {
  csvJsonTemplateRows, einvoiceGaps, isEinvoiceable, monthsOf, readInvoiceCsv, toEinvoice, toGstr1, toPlainJson,
  type CustomerHint, type Seller,
} from '@/lib/imports/invoice-csv-json';

type Output = 'gstr1' | 'einvoice' | 'plain';

const OUTPUTS: { value: Output; title: string; text: string }[] = [
  { value: 'gstr1', title: 'GST portal JSON (GSTR-1)', text: 'One month’s return: B2B, B2CL, B2CS, exports, nil-rated, notes, HSN and documents issued. On gst.gov.in: Returns → GSTR-1 → Prepare Offline → Upload.' },
  { value: 'einvoice', title: 'E-invoice JSON (IRP bulk upload)', text: 'Each B2B, SEZ and export document as the IRP’s INV-01, in one file for the e-invoice portal’s bulk upload. Sales to consumers are not e-invoiced.' },
  { value: 'plain', title: 'Plain JSON', text: 'The invoices with their lines and every amount, for another program, or to bring into Rekonza later through Settings → Import.' },
];

const monthLabel = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const rowsLabel = (rows: number[]) => (rows.length === 0 ? '' : rows.length === 1 ? `Row ${rows[0]}` : `Rows ${rows[0]}–${rows[rows.length - 1]}`);
const PREVIEW_CHARS = 6000;

export function InvoiceCsvJsonDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const org = useAppStore((s) => s.org);
  const branch = useAppStore((s) => s.branches.find((b) => b.id === s.activeBranchId) ?? s.branches.find((b) => b.isPrimary) ?? s.branches[0]);
  const contacts = useAppStore((s) => s.contacts);

  const [file, setFile] = useState<File | null>(null);
  const [grid, setGrid] = useState<unknown[][] | null>(null);
  const [reading, setReading] = useState(false);
  const [output, setOutput] = useState<Output>('gstr1');
  const [month, setMonth] = useState<string>('');
  const [seller, setSeller] = useState<Seller>(() => ({
    gstin: branch?.gstin ?? '', legalName: org?.name ?? '', address: branch?.address ?? '', city: branch?.city ?? '', pincode: branch?.pincode ?? '',
    stateCode: branch?.gstin?.slice(0, 2) || branch?.stateCode || '33',
  }));
  const input = useRef<HTMLInputElement>(null);

  // The seller's state decides CGST + SGST against IGST: from its GSTIN when it has one.
  const sellerState = /^\d{2}/.test(seller.gstin) ? seller.gstin.slice(0, 2) : seller.stateCode;
  const customers = useMemo<CustomerHint[]>(() => contacts.filter((c) => c.kind !== 'vendor').map((c) => ({
    name: c.displayName, gstin: c.gstin, stateCode: c.billingAddress?.stateCode || c.stateCode || null,
    address: c.billingAddress?.line1 || null, city: c.billingAddress?.city || null, pincode: c.billingAddress?.pincode || null,
  })), [contacts]);

  const result = useMemo(() => (grid ? readInvoiceCsv(grid, { sellerState, customers }) : null), [grid, sellerState, customers]);
  const months = useMemo(() => (result ? monthsOf(result.docs) : []), [result]);
  const chosenMonth = month && (month === 'each' || months.some((m) => m.month === month)) ? month : months[0]?.month ?? '';
  const sellerFull: Seller = { ...seller, gstin: seller.gstin.trim().toUpperCase(), stateCode: sellerState };
  const einvoiceDocs = useMemo(() => (result ? result.docs.filter(isEinvoiceable) : []), [result]);

  const build = (): { name: string; data: unknown } | { zip: [string, string][]; name: string } | null => {
    if (!result?.docs.length) return null;
    const base = (file?.name ?? 'invoices').replace(/\.[^.]+$/, '');
    if (output === 'gstr1') {
      if (chosenMonth === 'each') {
        return { name: `GSTR1-${base}.zip`, zip: months.map((m) => [`GSTR1-${m.month}.json`, JSON.stringify(toGstr1(result.docs, { gstin: sellerFull.gstin, month: m.month }), null, 2)]) };
      }
      return { name: `GSTR1-${chosenMonth}.json`, data: toGstr1(result.docs, { gstin: sellerFull.gstin, month: chosenMonth }) };
    }
    if (output === 'einvoice') return { name: `einvoices-${base}.json`, data: einvoiceDocs.map((d) => toEinvoice(d, sellerFull)) };
    return { name: `${base}.json`, data: toPlainJson(result.docs, { source: file?.name ?? '', seller: sellerFull }) };
  };

  // What the file will hold, shown before it is downloaded. Built again on each change: it is quick.
  const preview = useMemo(() => {
    try {
      const b = build();
      if (!b) return '';
      const text = 'zip' in b ? b.zip.map(([n, t]) => `// ${n}\n${t}`).join('\n\n') : JSON.stringify(b.data, null, 2);
      return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}\n…` : text;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, output, chosenMonth, seller]);

  const choose = async (f: File | undefined) => {
    if (!f) return;
    setReading(true);
    try {
      const { grid: g } = await readGrid(f, 'invoices', 'auto', 'utf-8', { keepEmptyLines: true });
      setFile(f);
      setGrid(g);
      setMonth('');
    } catch (e) {
      toast.error('Could not read that file', { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setReading(false);
      if (input.current) input.current.value = '';
    }
  };

  const download = () => {
    const b = build();
    if (!b) return;
    if ('zip' in b) downloadZip(b.name, b.zip);
    else downloadJson(b.name, b.data);
    const what = output === 'gstr1' ? (chosenMonth === 'each' ? `GSTR-1 for ${months.length} months` : `GSTR-1 for ${monthLabel(chosenMonth)}`)
      : output === 'einvoice' ? `${einvoiceDocs.length} e-invoice${einvoiceDocs.length === 1 ? '' : 's'}` : `${result?.docs.length ?? 0} documents`;
    toast.success(`${what} downloaded`, { description: b.name });
  };

  const reset = () => { setFile(null); setGrid(null); setMonth(''); };
  const counts = result ? {
    inv: result.docs.filter((d) => d.kind === 'INV').length,
    crn: result.docs.filter((d) => d.kind === 'CRN').length,
    dbn: result.docs.filter((d) => d.kind === 'DBN').length,
    cancelled: result.docs.filter((d) => d.cancelled).length,
  } : null;
  const totals = result?.docs.filter((d) => !d.cancelled).reduce((t, d) => {
    const sign = d.kind === 'CRN' ? -1 : 1;
    return { taxable: t.taxable + sign * d.taxablePaise, tax: t.tax + sign * (d.cgstPaise + d.sgstPaise + d.igstPaise + d.cessPaise), value: t.value + sign * d.totalPaise };
  }, { taxable: 0, tax: 0, value: 0 });
  const warned = result?.docs.filter((d) => d.warnings.length) ?? [];
  const gaps = output === 'einvoice' ? einvoiceDocs.map((d) => ({ d, gaps: einvoiceGaps(d, sellerFull) })).filter((x) => x.gaps.length) : [];
  const unused = result?.headings.filter((h) => h.heading && !h.key).map((h) => h.heading) ?? [];
  const canDownload = !!result?.docs.length && (output !== 'einvoice' || einvoiceDocs.length > 0) && (output !== 'gstr1' || !!chosenMonth);

  return (
    <Dialog open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) reset(); }}>
      <DialogContent className="max-h-[92vh] max-w-3xl overflow-y-auto" data-slot="csv-json-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><FileJson className="size-5 text-primary" /> Convert CSV to JSON</DialogTitle>
          <DialogDescription>
            Turn a CSV of invoices into JSON for the GST portal, the e-invoice portal or another program. One row per line; rows with the same invoice number make one invoice. Nothing is saved in your books.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-2">
          <input ref={input} type="file" className="hidden" accept={`${TEXT_FILE_TYPES},.xlsx,.xls`} onChange={(e) => void choose(e.target.files?.[0])} data-slot="csv-json-file" />
          <Button onClick={() => input.current?.click()} disabled={reading} className="gap-1.5">
            <Upload className="size-4" /> {reading ? 'Reading…' : file ? 'Choose another file' : 'Choose CSV file'}
          </Button>
          <Button variant="outline" className="gap-1.5" onClick={() => downloadCsv('invoices-csv-to-json-template.csv', csvJsonTemplateRows(sellerState))} data-slot="csv-json-template">
            <FileSpreadsheet className="size-4" /> CSV template
          </Button>
          {file && <span className="text-sm text-muted-foreground" data-slot="csv-json-name">{file.name}</span>}
        </div>
        <p className="-mt-1 text-xs text-muted-foreground">
          CSV, tab or pipe separated text, or Excel. Headings are matched by name: Rekonza’s template, Zoho Books’ invoice export and the GST offline tool’s B2B sheet are read as they are.
        </p>

        {result && counts && totals && (
          <div className="space-y-3" data-slot="csv-json-result">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Tile label="Rows read" value={String(result.rowCount)} />
              <Tile label="Documents" value={`${result.docs.length}`} sub={[counts.inv && `${counts.inv} invoice${counts.inv === 1 ? '' : 's'}`, counts.crn && `${counts.crn} credit`, counts.dbn && `${counts.dbn} debit`, counts.cancelled && `${counts.cancelled} cancelled`].filter(Boolean).join(' · ')} />
              <Tile label="Taxable value" value={formatINR(totals.taxable)} sub={`GST ${formatINR(totals.tax)}`} />
              <Tile label="Invoice value" value={formatINR(totals.value)} sub={months.length ? months.map((m) => monthLabel(m.month)).join(', ') : ''} />
            </div>

            {result.filledFromCustomers > 0 && (
              <p className="text-xs text-muted-foreground">{result.filledFromCustomers} document{result.filledFromCustomers === 1 ? '' : 's'} took the customer’s GSTIN or address from your customer list, where the file left it out.</p>
            )}

            {result.problems.length > 0 && (
              <Panel tone="bad" title={`Left out: ${result.problems.length}`} slot="csv-json-problems">
                {result.problems.slice(0, 50).map((p, i) => (
                  <li key={i}><span className="font-medium">{[rowsLabel(p.rows), p.number].filter(Boolean).join(' · ')}</span>{p.rows.length || p.number ? ': ' : ''}{p.message}</li>
                ))}
                {result.problems.length > 50 && <li>…and {result.problems.length - 50} more.</li>}
              </Panel>
            )}

            {warned.length > 0 && (
              <Panel tone="warn" title={`To check: ${warned.length}`} slot="csv-json-warnings">
                {warned.slice(0, 30).map((d) => <li key={`${d.kind}${d.number}`}><span className="font-medium">{d.number}</span>: {d.warnings.join(' ')}</li>)}
                {warned.length > 30 && <li>…and {warned.length - 30} more.</li>}
              </Panel>
            )}

            {result.docs.length > 0 && (
              <>
                <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Convert to">
                  {OUTPUTS.map((o) => (
                    <button key={o.value} type="button" role="radio" aria-checked={output === o.value} onClick={() => setOutput(o.value)} data-slot={`csv-json-out-${o.value}`}
                      className={`rounded-md border p-3 text-left text-sm transition-colors ${output === o.value ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'hover:bg-muted/50'}`}>
                      <div className="font-medium">{o.title}</div>
                      <div className="mt-1 text-xs text-muted-foreground">{o.text}</div>
                    </button>
                  ))}
                </div>

                {output === 'gstr1' && (
                  <div className="flex flex-wrap items-end gap-3">
                    <Field label="Month" className="w-64">
                      <Select value={chosenMonth} onValueChange={setMonth}>
                        <SelectTrigger data-slot="csv-json-month"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {months.map((m) => <SelectItem key={m.month} value={m.month}>{monthLabel(m.month)} · {m.count} document{m.count === 1 ? '' : 's'}</SelectItem>)}
                          {months.length > 1 && <SelectItem value="each">Each month, one file each (.zip)</SelectItem>}
                        </SelectContent>
                      </Select>
                    </Field>
                    <p className="pb-2 text-xs text-muted-foreground">The portal takes one month at a time. A credit note goes in the month it is dated.</p>
                  </div>
                )}

                {output === 'einvoice' && (
                  <p className="text-sm text-muted-foreground" data-slot="csv-json-einvoice-count">
                    {einvoiceDocs.length} of {result.docs.length} document{result.docs.length === 1 ? '' : 's'} {einvoiceDocs.length === 1 ? 'is' : 'are'} e-invoiced (a buyer with a GSTIN, SEZ or export).
                    {result.docs.length > einvoiceDocs.length && ` ${result.docs.length - einvoiceDocs.length} left out: sales to consumers, and cancelled documents.`}
                  </p>
                )}
                {gaps.length > 0 && (
                  <Panel tone="warn" title={`The IRP will refuse ${gaps.length} as they are`} slot="csv-json-gaps">
                    {gaps.slice(0, 30).map(({ d, gaps: g }) => <li key={d.number}><span className="font-medium">{d.number}</span>: needs {g.join(', ')}.</li>)}
                  </Panel>
                )}

                {(output === 'gstr1' && !sellerFull.gstin) && (
                  <Panel tone="warn" title="Your GSTIN" slot="csv-json-no-gstin"><li>The GSTR-1 file names the GSTIN it is filed for: fill it in below.</li></Panel>
                )}

                <details className="rounded-md border p-3 text-sm" open={output !== 'plain' && (!sellerFull.gstin || (output === 'einvoice' && !sellerFull.address))}>
                  <summary className="cursor-pointer font-medium">Your details {sellerFull.gstin ? `· ${sellerFull.gstin}` : ''}</summary>
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    <Field label="GSTIN"><Input value={seller.gstin} onChange={(e) => setSeller({ ...seller, gstin: e.target.value.toUpperCase() })} placeholder="33AAAAA0000A1Z5" data-slot="csv-json-seller-gstin" /></Field>
                    <Field label="Legal name"><Input value={seller.legalName} onChange={(e) => setSeller({ ...seller, legalName: e.target.value })} /></Field>
                    <Field label="Address" className="sm:col-span-2"><Input value={seller.address} onChange={(e) => setSeller({ ...seller, address: e.target.value })} /></Field>
                    <Field label="City"><Input value={seller.city} onChange={(e) => setSeller({ ...seller, city: e.target.value })} /></Field>
                    <Field label="PIN code"><Input value={seller.pincode} onChange={(e) => setSeller({ ...seller, pincode: e.target.value.replace(/\D/g, '').slice(0, 6) })} /></Field>
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    Your state, {GST_STATES[sellerState] ?? sellerState}, decides CGST + SGST or IGST where the file gives no tax amounts. Taken from {branch?.name ?? 'your branch'}; a change here is for this file only.
                  </p>
                </details>

                <details className="rounded-md border p-3 text-sm">
                  <summary className="cursor-pointer font-medium">Columns read ({result.headings.filter((h) => h.key).length}){unused.length ? ` · not used: ${unused.length}` : ''}</summary>
                  <ul className="mt-2 grid gap-x-4 gap-y-0.5 text-xs sm:grid-cols-2">
                    {result.headings.filter((h) => h.heading).map((h, i) => (
                      <li key={i} className={h.key ? '' : 'text-muted-foreground'}>{h.heading} {h.key ? <>→ <span className="font-mono">{h.key}</span></> : '(not used)'}</li>
                    ))}
                  </ul>
                </details>

                <div>
                  <div className="mb-1 text-xs font-medium text-muted-foreground">Preview</div>
                  <pre className="max-h-64 overflow-auto rounded-md bg-muted p-3 text-[11px] leading-snug" data-slot="csv-json-preview">{preview}</pre>
                </div>
              </>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
          <Button onClick={download} disabled={!canDownload} className="gap-1.5" data-slot="csv-json-download">
            <Download className="size-4" /> Download {output === 'gstr1' && chosenMonth === 'each' ? 'ZIP' : 'JSON'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-md border p-2.5">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="mt-0.5 font-semibold tabular-nums">{value}</div>
      {sub && <div className="mt-0.5 truncate text-[11px] text-muted-foreground" title={sub}>{sub}</div>}
    </div>
  );
}

function Panel({ tone, title, slot, children }: { tone: 'bad' | 'warn'; title: string; slot: string; children: ReactNode }) {
  const Icon = tone === 'bad' ? XCircle : AlertTriangle;
  return (
    <div className={`rounded-md border p-3 text-sm ${tone === 'bad' ? 'border-red-200 bg-red-50 text-red-900' : 'border-amber-200 bg-amber-50 text-amber-900'}`} data-slot={slot}>
      <div className="mb-1 flex items-center gap-1.5 font-medium"><Icon className="size-4" /> {title}</div>
      <ul className="max-h-40 list-disc space-y-0.5 overflow-auto pl-5 text-xs">{children}</ul>
    </div>
  );
}
