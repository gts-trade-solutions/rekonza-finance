'use client';

// ─────────────────────────────────────────────────────────────────────────────
// Scanning items onto a document, with a counter scanner or a camera.
//
// A USB or Bluetooth barcode scanner types the code and presses Enter, so the
// "Scan Item" box is an input that keeps the focus: scan pack after pack and
// each one lands on the lines, a second scan of the same pack adding one to its
// quantity, as Zoho's Scan Item does. Scanners set up to send no Enter are
// caught too: a code that arrives faster than anyone types is taken when the
// burst stops (lib/barcode.ts, isScannerBurst).
//
// Without a scanner (a phone, a laptop) the camera reads the code instead. The
// browser's own BarcodeDetector is used where there is one (Chrome on Android
// and macOS); elsewhere (Chrome on Windows, Safari) the ZXing reader, loaded
// only when the camera is opened, so nobody else downloads it.
//
// What a scan finds is the item, and with it everything the item carries: its
// HSN or SAC, GST rate, unit and price. Each caller decides what "adding" means
// for its own lines; this file only finds the item and reports what happened.
// ─────────────────────────────────────────────────────────────────────────────

import { useEffect, useRef, useState } from 'react';
import { Camera, CheckCircle2, CircleAlert, Loader2, Plus, ScanBarcode, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { useAppStore } from '@/lib/store';
import { CODE_LABEL, findByBarcode, isScannerBurst, normaliseCode } from '@/lib/barcode';
import type { Item } from '@/lib/types';
import { cn } from '@/lib/utils';

/** Symbologies a pack, a book or a printed label carries. */
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'code_93', 'itf', 'codabar', 'qr_code', 'data_matrix'];

/** Why the camera could not start, in words a shop can act on. */
function cameraProblem(e: unknown): string {
  const name = e instanceof DOMException ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'The camera was not allowed. Allow it for this site (the camera icon in the address bar), then open the camera again.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera was found on this device.';
  if (name === 'NotReadableError') return 'The camera is in use by another app. Close that app and try again.';
  return 'The camera could not be started on this device.';
}

/**
 * Reads barcodes through the camera. `continuous` keeps reading (pack after
 * pack onto an invoice); otherwise the first code read closes it. A pack held
 * in front of the lens is read once, not ten times a second.
 */
export function CameraScanDialog({
  open,
  onOpenChange,
  onCode,
  continuous = false,
  title = 'Scan with the camera',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCode: (code: string) => void;
  continuous?: boolean;
  title?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [status, setStatus] = useState<'starting' | 'scanning' | 'error'>('starting');
  const [problem, setProblem] = useState<string | null>(null);
  const [last, setLast] = useState<string | null>(null);
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;
  const closeRef = useRef(onOpenChange);
  closeRef.current = onOpenChange;

  useEffect(() => {
    if (!open) return;
    setStatus('starting');
    setProblem(null);
    setLast(null);
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controls: { stop: () => void } | null = null;
    const recent = new Map<string, number>();
    let attached: HTMLVideoElement | null = null;

    const deliver = (raw: string) => {
      const code = normaliseCode(raw);
      if (!code || stopped) return;
      const now = Date.now();
      if (now - (recent.get(code) ?? 0) < 2500) return;
      recent.set(code, now);
      setLast(code);
      onCodeRef.current(code);
      if (!continuous) {
        stopped = true;
        closeRef.current(false);
      }
    };

    void (async () => {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setProblem('The camera can be used only on the secure (https) address of this site, in a browser that allows it.');
        setStatus('error');
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
      } catch (e) {
        setProblem(cameraProblem(e));
        setStatus('error');
        return;
      }
      // The dialog's video may still be mounting (it opens in a portal); and the
      // dialog may have been closed while the browser asked for permission.
      for (let i = 0; i < 40 && !videoRef.current && !stopped; i++) await new Promise((r) => setTimeout(r, 50));
      const video = videoRef.current;
      if (stopped || !video) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      video.srcObject = stream;
      attached = video;
      video.muted = true;
      video.setAttribute('playsinline', 'true');
      await video.play().catch(() => undefined);
      if (stopped) return;
      setStatus('scanning');

      type Detector = { detect: (v: HTMLVideoElement) => Promise<{ rawValue: string }[]> };
      const Native = (globalThis as unknown as {
        BarcodeDetector?: { new (o: { formats: string[] }): Detector; getSupportedFormats(): Promise<string[]> };
      }).BarcodeDetector;
      let supported: string[] = [];
      if (Native) supported = await Native.getSupportedFormats().catch(() => []);
      const wanted = supported.filter((f) => FORMATS.includes(f));
      if (Native && wanted.length) {
        const detector = new Native({ formats: wanted });
        const tick = async () => {
          if (stopped) return;
          if (video.readyState >= 2) {
            try {
              for (const b of await detector.detect(video)) deliver(b.rawValue);
            } catch { /* a frame that could not be read; the next one may */ }
          }
          timer = setTimeout(() => void tick(), 120);
        };
        void tick();
        return;
      }
      try {
        const { BrowserMultiFormatReader } = await import('@zxing/browser');
        if (stopped) return;
        const reader = new BrowserMultiFormatReader(undefined, { delayBetweenScanAttempts: 120, delayBetweenScanSuccess: 600 });
        const c = await reader.decodeFromVideoElement(video, (result) => {
          if (result) deliver(result.getText());
        });
        if (stopped) c.stop(); else controls = c;
      } catch {
        setProblem('The barcode reader could not be loaded. Check the connection and open the camera again.');
        setStatus('error');
      }
    })();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      controls?.stop();
      stream?.getTracks().forEach((t) => t.stop());
      if (attached) attached.srcObject = null;
    };
  }, [open, continuous]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-slot="camera-scan">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Hold the barcode inside the frame, about a hand&apos;s width from the lens.
            {continuous ? ' Each pack read is added; scan the next one or press Done.' : ''}
          </DialogDescription>
        </DialogHeader>
        <div className="relative aspect-[4/3] overflow-hidden rounded-md bg-black">
          <video ref={videoRef} className="size-full object-cover" playsInline muted data-slot="camera-video" />
          {status === 'scanning' && (
            <div className="pointer-events-none absolute inset-x-[12%] top-1/2 h-[38%] -translate-y-1/2 rounded border-2 border-white/80">
              <div className="absolute inset-x-2 top-1/2 h-0.5 -translate-y-1/2 bg-red-500/80" />
            </div>
          )}
          {status === 'starting' && (
            <div className="absolute inset-0 grid place-items-center text-sm text-white/80">
              <span className="flex items-center gap-2"><Loader2 className="size-4 animate-spin" /> Starting the camera…</span>
            </div>
          )}
          {status === 'error' && (
            <div className="absolute inset-0 grid place-items-center p-6 text-center text-sm text-white" data-slot="camera-problem">
              {problem}
            </div>
          )}
        </div>
        {last && (
          <p className="font-mono text-[12px] text-muted-foreground" data-slot="camera-last">Read {last}</p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{continuous ? 'Done' : 'Cancel'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A camera button for one code field: the first code read fills it. */
export function CameraCodeButton({ onCode, label = 'Scan with the camera', className }: {
  onCode: (code: string) => void;
  label?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={label}
        aria-label={label}
        data-slot="camera-code-button"
        className={cn('grid size-8 shrink-0 place-items-center rounded border border-input text-muted-foreground transition-colors hover:bg-accent hover:text-foreground', className)}
      >
        <Camera className="size-3.5" />
      </button>
      <CameraScanDialog open={open} onOpenChange={setOpen} onCode={onCode} title={label} />
    </>
  );
}

type Outcome =
  | { tone: 'ok'; text: string }
  | { tone: 'error'; text: string; code?: string }
  | { tone: 'pick'; text: string; choices: Item[] };

/**
 * "Scan Item": a button that opens a scan box under a document's lines.
 *
 * `onItem` adds the item to the caller's lines and says what it did ("quantity
 * 2"). `refuse` names why an item may not go on this document (a purchase-only
 * item on an invoice); `onUnknown` offers to create an item with the code.
 */
export function ScanItemBar({
  onItem,
  refuse,
  onUnknown,
  className,
  defaultOpen = false,
}: {
  onItem: (item: Item) => string | void;
  refuse?: (item: Item) => string | null;
  onUnknown?: (code: string) => void;
  className?: string;
  defaultOpen?: boolean;
}) {
  const items = useAppStore((s) => s.items);
  const setting = useAppStore((s) => s.barcode);
  const [open, setOpen] = useState(defaultOpen);
  const [value, setValue] = useState('');
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [camera, setCamera] = useState(false);
  const [count, setCount] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const times = useRef<number[]>([]);
  const burstTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(burstTimer.current), []);

  if (setting && !setting.enabled) return null;
  const field = setting?.field ?? 'any';

  const take = (item: Item) => {
    const why = refuse?.(item);
    if (why) {
      setOutcome({ tone: 'error', text: why });
      return;
    }
    const note = onItem(item);
    setCount((n) => n + 1);
    const parts = [
      `Added ${item.name}`,
      item.hsnSac ? `${item.kind === 'service' ? 'SAC' : 'HSN'} ${item.hsnSac}` : 'no HSN on the item',
      `GST ${item.gstRatePct}%`,
      note || '',
    ].filter(Boolean);
    setOutcome({ tone: 'ok', text: parts.join(' · ') });
  };

  const scan = (raw: string) => {
    clearTimeout(burstTimer.current);
    times.current = [];
    const code = normaliseCode(raw);
    setValue('');
    if (!code) return;
    const hits = findByBarcode(items.filter((i) => !i.isArchived), code, field);
    if (hits.length === 1) take(hits[0]);
    else if (hits.length > 1) {
      setOutcome({ tone: 'pick', text: `${hits.length} items carry ${code}. Pick the one scanned:`, choices: hits });
    } else {
      setOutcome({
        tone: 'error',
        code,
        text: field === 'any'
          ? `No item has the code ${code}.`
          : `No item has ${code} as its ${CODE_LABEL[field]} (Settings → Items says scans read the ${CODE_LABEL[field]}).`,
      });
    }
    inputRef.current?.focus();
  };

  if (!open) {
    return (
      <Button
        type="button" variant="ghost" size="sm" className={cn('gap-1.5 text-primary', className)}
        onClick={() => { setOpen(true); setOutcome(null); }} data-slot="scan-item-open"
      >
        <ScanBarcode className="size-3.5" /> Scan Item
      </Button>
    );
  }

  return (
    <div className={cn('w-full rounded-md border border-primary/30 bg-primary/5 p-2', className)} data-slot="scan-item-bar">
      <div className="flex items-center gap-2">
        <ScanBarcode className="size-4 shrink-0 text-primary" />
        <Input
          ref={inputRef}
          autoFocus
          value={value}
          onChange={(e) => {
            const v = e.target.value;
            const now = performance.now();
            // One more character typed: part of a burst. Anything else (a paste, a deletion) starts over.
            times.current = v.length === value.length + 1 ? [...times.current, now] : [now];
            setValue(v);
            clearTimeout(burstTimer.current);
            burstTimer.current = setTimeout(() => {
              if (isScannerBurst(times.current) && inputRef.current?.value === v) scan(v);
            }, 120);
          }}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === 'Tab') && value.trim()) {
              e.preventDefault();
              scan(value);
            }
            if (e.key === 'Escape') setOpen(false);
          }}
          placeholder="Scan a barcode, or type the code and press Enter"
          aria-label="Scan a barcode"
          autoComplete="off"
          spellCheck={false}
          className="h-8 bg-surface font-mono text-sm"
          data-slot="scan-item-input"
        />
        <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5" onClick={() => setCamera(true)} data-slot="scan-item-camera">
          <Camera className="size-3.5" /> Camera
        </Button>
        <button
          type="button" aria-label="Close the scan box" onClick={() => setOpen(false)}
          className="grid size-8 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>
      <div className="mt-1.5 min-h-5 pl-6 text-[12px]" aria-live="polite">
        {!outcome && (
          <span className="text-muted-foreground">
            Each scan adds the item with its HSN, GST rate and price; scanning it again adds one to the quantity.
          </span>
        )}
        {outcome?.tone === 'ok' && (
          <span className="flex items-center gap-1.5 text-emerald-700" data-slot="scan-item-ok">
            <CheckCircle2 className="size-3.5 shrink-0" /> {outcome.text}
            {count > 1 && <span className="text-muted-foreground">({count} scanned)</span>}
          </span>
        )}
        {outcome?.tone === 'error' && (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-destructive" data-slot="scan-item-error">
            <CircleAlert className="size-3.5 shrink-0" /> {outcome.text}
            {outcome.code && onUnknown && (
              <Button
                type="button" variant="outline" size="sm" className="h-6 gap-1 px-2 text-[11px]"
                onClick={() => onUnknown(outcome.code!)} data-slot="scan-item-new"
              >
                <Plus className="size-3" /> New item with this code
              </Button>
            )}
          </span>
        )}
        {outcome?.tone === 'pick' && (
          <span className="flex flex-wrap items-center gap-1.5 text-amber-800" data-slot="scan-item-pick">
            {outcome.text}
            {outcome.choices.map((i) => (
              <button
                key={i.id} type="button"
                onClick={() => { take(i); inputRef.current?.focus(); }}
                className="rounded border border-amber-300 bg-surface px-1.5 py-0.5 text-foreground hover:bg-accent"
              >
                {i.name}{i.sku ? ` · ${i.sku}` : ''}
              </button>
            ))}
          </span>
        )}
      </div>
      <CameraScanDialog
        open={camera}
        onOpenChange={(o) => { setCamera(o); if (!o) setTimeout(() => inputRef.current?.focus(), 0); }}
        onCode={scan}
        continuous
        title="Scan items with the camera"
      />
    </div>
  );
}

/** Why an item may not go on a document of this side and supply kind, or null. */
export function refuseOnDocument(
  item: Item,
  side: 'sale' | 'purchase',
  supplyKind: 'goods' | 'service' | 'both' = 'both',
): string | null {
  if (side === 'sale' && item.itemType === 'purchases') return `${item.name} is a purchase-only item, so it is not sold (Sales → Items).`;
  if (side === 'purchase' && item.itemType === 'sales') return `${item.name} is a sales-only item, so it is not bought (Sales → Items).`;
  if (supplyKind === 'goods' && item.kind === 'service') return `This document is for goods, and ${item.name} is a service.`;
  if (supplyKind === 'service' && item.kind === 'goods') return `This document is for services, and ${item.name} is goods.`;
  return null;
}
