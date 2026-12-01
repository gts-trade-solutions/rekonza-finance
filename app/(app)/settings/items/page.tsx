'use client';

// ─────────────────────────────────────────────────────────────────────────────
// Settings → Items, as Zoho Books has it for India: how many digits an HSN code
// or SAC must have. Zoho's note is the law's: up to ₹5 crore aggregate turnover
// at least four, above it at least six; eight may always be given. Any properly
// formed code of that length is accepted on items and invoices (lib/tax/hsn.ts);
// the saved codes list only offers suggestions with their rates.
//
// Beside it, barcode scanning: whether invoices, bills and orders offer Scan
// Item, and which of the item's codes a scan reads (lib/barcode.ts), with a box
// to try the counter's scanner before the first sale.
// ─────────────────────────────────────────────────────────────────────────────

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Info, ScanBarcode } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/shared/page-header';
import { AsyncPage } from '@/components/shared/async-state';
import { SettingsNav } from '@/components/settings/all-settings';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';
import { usePermission } from '@/lib/store/hooks';
import { checkHsnCode, hsnHeadingLabel, HSN_DIGIT_CHOICES, legalMinimumDigits, type HsnDigits } from '@/lib/tax/hsn';
import { cn } from '@/lib/utils';
import { BARCODE_FIELDS, CODE_LABEL, DEFAULT_BARCODE, codesOf, findByBarcode, normaliseCode, type BarcodeField, type BarcodeSetting } from '@/lib/barcode';
import { CameraCodeButton } from '@/components/forms/barcode-scan';

const LABEL: Record<HsnDigits, string> = {
  4: '4-digit HSN code',
  6: '6-digit HSN code',
  8: '8-digit HSN code',
};
const NOTE: Record<HsnDigits, string> = {
  4: 'For businesses with aggregate turnover up to ₹5 crore in the previous year.',
  6: 'Required for businesses with aggregate turnover above ₹5 crore in the previous year.',
  8: 'The full tariff code, which exports and imports use.',
};

export default function ItemSettingsPage() {
  const state = useApi(() => api.get<{ hsn: { digits: HsnDigits }; barcode?: BarcodeSetting }>('/api/settings/policies'), []);
  return (
    <div className="-mx-6 -mb-6 -mt-5 flex min-h-[calc(100vh-75px)]" data-slot="settings-frame">
      <SettingsNav href="/settings/items" />
      <div className="settings-page min-w-0 flex-1 space-y-5 px-6 pb-6 pt-5">
        <PageHeader title="Items" description="HSN Code or SAC: how many digits every code on your items and invoices must have; and barcode scanning." />
        <AsyncPage state={state}>
          {(d) => (
            <>
              <HsnSetting digits={d.hsn?.digits ?? 4} onSaved={() => void state.refetch()} />
              <BarcodeSettingCard setting={d.barcode ?? DEFAULT_BARCODE} onSaved={() => void state.refetch()} />
            </>
          )}
        </AsyncPage>
      </div>
    </div>
  );
}

function HsnSetting({ digits, onSaved }: { digits: HsnDigits; onSaved: () => void }) {
  const canEdit = usePermission('settings', 'edit');
  const above5Cr = useAppStore((s) => s.org?.aatoAbove5Cr ?? false);
  const legal = legalMinimumDigits(above5Cr);
  const [pick, setPick] = useState<HsnDigits>(digits);
  const [busy, setBusy] = useState(false);
  const [trial, setTrial] = useState('');
  useEffect(() => setPick(digits), [digits]);
  const check = trial.trim() ? checkHsnCode(trial, { digits: pick }) : null;

  const save = async () => {
    setBusy(true);
    try {
      await api.put('/api/settings/policies', { hsn: { digits: pick } });
      toast.success(`HSN codes now need at least ${pick} digits`);
      onSaved();
    } catch (e) {
      toast.error('Not saved', { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-3xl space-y-5">
      <Card className="space-y-4 p-5" data-slot="hsn-setting">
        <div>
          <h3 className="text-sm font-semibold">HSN Code or SAC</h3>
          <p className="mt-1 text-[13px] text-muted-foreground">Select the number of digits for the HSN code or SAC on your items and transactions.</p>
        </div>
        <div className="space-y-2" role="radiogroup" aria-label="Number of digits for HSN code">
          {HSN_DIGIT_CHOICES.map((n) => (
            <label key={n} className={cn('flex cursor-pointer items-start gap-3 rounded-[3px] border p-3', pick === n ? 'border-primary bg-primary/5' : 'hover:bg-row-hover')} data-slot={`hsn-digits-${n}`}>
              <input type="radio" name="hsn-digits" className="mt-0.5 accent-primary" checked={pick === n} disabled={!canEdit} onChange={() => setPick(n)} />
              <span>
                <span className="block text-[13.5px] font-medium">{LABEL[n]}</span>
                <span className="block text-[12.5px] text-muted-foreground">{NOTE[n]}</span>
              </span>
            </label>
          ))}
        </div>
        <p className="flex items-start gap-2 rounded-[3px] bg-muted/50 p-3 text-[12.5px] text-muted-foreground" data-slot="hsn-legal-note">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>
            As per GST notification 78/2020, businesses with aggregate turnover up to ₹5 crore must mention at least a 4-digit HSN code,
            and businesses above ₹5 crore at least a 6-digit code, on their tax invoices. SAC for services are six digits and begin with 99.
            {pick < legal && <strong className="block pt-1 text-destructive">Your organisation is marked above ₹5 crore turnover (Settings → Statutory details), so 6 digits are required.</strong>}
          </span>
        </p>
        {canEdit && (
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void save()} disabled={busy || pick === digits} data-slot="hsn-digits-save">Save</Button>
            {pick !== digits && <Button size="sm" variant="ghost" onClick={() => setPick(digits)}>Cancel</Button>}
          </div>
        )}
      </Card>

      <Card className="space-y-3 p-5" data-slot="hsn-validate">
        <h3 className="text-sm font-semibold">Validate HSN/SAC</h3>
        <p className="text-[13px] text-muted-foreground">Check a code before you use it: its format, its length against the setting above, and the chapter or service heading it falls under.</p>
        <div className="flex flex-wrap items-center gap-3">
          <Input value={trial} onChange={(e) => setTrial(e.target.value.replace(/\D/g, '').slice(0, 8))} placeholder="72142090" className="h-9 w-48 font-mono" aria-label="Code to validate" />
          {check && (
            <span className={cn('text-[13px]', check.ok ? 'text-emerald-700' : 'text-destructive')} data-slot={check.ok ? 'hsn-trial-valid' : 'hsn-trial-invalid'}>
              {check.ok ? `Valid ${check.kind === 'sac' ? 'SAC' : 'HSN'} · ${hsnHeadingLabel(trial) ?? check.heading}` : check.problem}
            </span>
          )}
        </div>
      </Card>

      <Card className="flex flex-wrap items-center gap-4 p-5">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">Saved HSN and SAC codes</h3>
          <p className="mt-1 text-[12.5px] text-muted-foreground">Codes you use often, with their GST rate and cess: picking one fills the rate on items and invoice lines. Any other valid code can still be typed.</p>
        </div>
        <Button variant="outline" size="sm" asChild><Link href="/settings/hsn-codes">Manage saved codes</Link></Button>
      </Card>
    </div>
  );
}

/**
 * Barcode scanning: Zoho's "scan items using" choice, plus a box to try a scan.
 * Saved with the other item policies; the forms read it from the masters.
 */
function BarcodeSettingCard({ setting, onSaved }: { setting: BarcodeSetting; onSaved: () => void }) {
  const canEdit = usePermission('settings', 'edit');
  const items = useAppStore((s) => s.items);
  const [enabled, setEnabled] = useState(setting.enabled);
  const [field, setField] = useState<BarcodeField>(setting.field);
  const [busy, setBusy] = useState(false);
  const [trial, setTrial] = useState('');
  const [tried, setTried] = useState<string | null>(null);
  useEffect(() => { setEnabled(setting.enabled); setField(setting.field); }, [setting.enabled, setting.field]);
  const dirty = enabled !== setting.enabled || field !== setting.field;
  const active = items.filter((i) => !i.isArchived);
  const hits = tried ? findByBarcode(active, tried, field) : [];
  const coded = active.filter((i) => codesOf(i, field).length > 0).length;

  const save = async () => {
    setBusy(true);
    try {
      const next = { enabled, field };
      await api.put('/api/settings/policies', { barcode: next });
      // The open forms read the setting from the store: they follow at once.
      useAppStore.setState({ barcode: next });
      toast.success(enabled ? `Scans now read ${field === 'any' ? 'any of the item codes' : `the ${CODE_LABEL[field]}`}` : 'Barcode scanning is off');
      onSaved();
    } catch (e) {
      toast.error('Not saved', { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const tryCode = (raw: string) => {
    const c = normaliseCode(raw);
    setTried(c || null);
    setTrial('');
  };

  return (
    <div className="max-w-3xl">
      <Card className="space-y-4 p-5" data-slot="barcode-setting">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold"><ScanBarcode className="size-4 text-primary" /> Barcode scanning</h3>
          <p className="mt-1 text-[13px] text-muted-foreground">
            Scan Item on invoices, bills, quotes, orders, challans and goods receipts, with a USB or Bluetooth scanner or the camera of a phone or laptop.
            Each scan adds the item with its HSN or SAC, GST rate and price; scanning it again adds one to the quantity.
          </p>
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-[13.5px]" data-slot="barcode-enabled">
          <input type="checkbox" className="accent-primary" checked={enabled} disabled={!canEdit} onChange={(e) => setEnabled(e.target.checked)} />
          Enable barcode scanning
        </label>
        <div className={cn('space-y-2', !enabled && 'pointer-events-none opacity-50')} role="radiogroup" aria-label="Scan items using">
          <p className="text-[13px] font-medium">Scan items using</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {BARCODE_FIELDS.map((f) => (
              <label key={f.value} className={cn('flex cursor-pointer items-start gap-3 rounded-[3px] border p-3', field === f.value ? 'border-primary bg-primary/5' : 'hover:bg-row-hover')} data-slot={`barcode-field-${f.value}`}>
                <input type="radio" name="barcode-field" className="mt-0.5 accent-primary" checked={field === f.value} disabled={!canEdit || !enabled} onChange={() => setField(f.value)} />
                <span>
                  <span className="block text-[13.5px] font-medium">{f.label}</span>
                  <span className="block text-[12.5px] text-muted-foreground">{f.hint}</span>
                </span>
              </label>
            ))}
          </div>
          <p className="text-[12.5px] text-muted-foreground" data-slot="barcode-coverage">
            {coded} of {active.length} active items carry {field === 'any' ? 'a code' : `a ${CODE_LABEL[field]}`} a scan can find.
            Codes are entered on each item (Sales → Items), or saved when a new pack is scanned.
          </p>
        </div>
        {canEdit && (
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void save()} disabled={busy || !dirty} data-slot="barcode-save">Save</Button>
            {dirty && <Button size="sm" variant="ghost" onClick={() => { setEnabled(setting.enabled); setField(setting.field); }}>Cancel</Button>}
          </div>
        )}

        <div className="space-y-2 border-t pt-4" data-slot="barcode-try">
          <p className="text-[13px] font-medium">Try a scan</p>
          <p className="text-[12.5px] text-muted-foreground">Click the box and scan a pack, or type a code and press Enter, to see which item it finds.</p>
          <div className="flex items-center gap-2">
            <Input
              value={trial}
              onChange={(e) => setTrial(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && trial.trim()) { e.preventDefault(); tryCode(trial); } }}
              placeholder="8901234567890"
              className="h-9 w-64 font-mono"
              aria-label="Code to try"
              data-slot="barcode-try-input"
            />
            <CameraCodeButton onCode={tryCode} className="size-9" />
          </div>
          {tried && (
            <p className={cn('text-[13px]', hits.length === 1 ? 'text-emerald-700' : hits.length ? 'text-amber-800' : 'text-destructive')} data-slot="barcode-try-result">
              {hits.length === 1
                ? `${tried} → ${hits[0].name} · ${hits[0].kind === 'service' ? 'SAC' : 'HSN'} ${hits[0].hsnSac || '—'} · GST ${hits[0].gstRatePct}%`
                : hits.length
                  ? `${tried} is on ${hits.length} items (${hits.map((h) => h.name).join(', ')}): a scan will ask which one.`
                  : `No item has ${tried}${field === 'any' ? '' : ` as its ${CODE_LABEL[field]}`}. Add it to the item under Sales → Items.`}
            </p>
          )}
        </div>
      </Card>
    </div>
  );
}
