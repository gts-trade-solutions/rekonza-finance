'use client';

// The authorised signatory's signature, as an image, beside "Print the
// Authorized Signature line" in Settings → PDF Templates. One file, as the
// logo is: a new one replaces the old (POST /api/files with targetType
// 'organization' and role 'signature', migration 143). It prints above
// "Authorised Signatory" on the boxed proforma invoice and in the templates'
// signature block.

import { useRef, useState } from 'react';
import { Loader2, PenLine, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { files } from '@/lib/api/client';

export function SignatureUpload({ orgId, signatureFileId, canEdit, onChanged }: {
  orgId: string; signatureFileId: string | null; canEdit: boolean; onChanged: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const upload = async (picked: FileList | null) => {
    const file = picked?.[0];
    if (!file) return;
    if (!/\.(png|jpe?g|webp)$/i.test(file.name)) {
      toast.error('Choose a PNG, JPG or WebP image.');
      return;
    }
    setBusy(true);
    try {
      await files.upload('organization', orgId, file, 'signature');
      toast.success(signatureFileId ? 'Signature replaced' : 'Signature added. It prints above “Authorised Signatory”.');
      onChanged();
    } catch (e) {
      toast.error('Could not use that file', { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };
  const remove = async () => {
    if (!signatureFileId) return;
    setBusy(true);
    try {
      await files.remove(signatureFileId);
      toast.success('Signature removed');
      onChanged();
    } catch (e) {
      toast.error('Could not remove it', { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-start gap-4" data-slot="signature-upload">
      <input ref={input} type="file" accept=".png,.jpg,.jpeg,.webp" className="hidden" onChange={(e) => void upload(e.target.files)} data-slot="signature-file" />
      <button
        type="button"
        disabled={!canEdit || busy}
        onClick={() => input.current?.click()}
        className="flex h-[72px] w-[200px] shrink-0 items-center justify-center rounded-[4px] border border-dashed border-[#c9c9c9] bg-white p-2 text-center transition-colors hover:border-primary disabled:cursor-default"
        aria-label={signatureFileId ? 'Replace the signature image' : 'Upload a signature image'}
      >
        {signatureFileId ? (
          // eslint-disable-next-line @next/next/no-img-element -- an uploaded file served by the API
          <img src={files.url(signatureFileId)} alt="Signature" className="max-h-full max-w-full object-contain" data-slot="signature-preview" />
        ) : (
          <span className="flex flex-col items-center gap-1 text-[12.5px] text-muted-foreground">
            {busy ? <Loader2 className="size-4 animate-spin" /> : <PenLine className="size-4" />}
            Upload a Signature Image
          </span>
        )}
      </button>
      <div className="max-w-sm space-y-1.5 text-[12px] leading-relaxed text-muted-foreground">
        <p>A scan of the signature on a white or clear background, about 300 × 80 pixels. It prints above “Authorised Signatory” on proforma invoices, and in the templates&apos; signature block while the line is on.</p>
        <p>PNG, JPG or WebP, up to 1 MB.</p>
        {canEdit && signatureFileId && (
          <div className="flex gap-2 pt-0.5">
            <Button size="sm" variant="outline" className="gap-1.5" disabled={busy} onClick={() => input.current?.click()} data-slot="signature-replace">
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : <PenLine className="size-3.5" />} Replace
            </Button>
            <Button size="sm" variant="ghost" className="gap-1.5 text-destructive hover:text-destructive" disabled={busy} onClick={() => void remove()} data-slot="signature-remove">
              <Trash2 className="size-3.5" /> Remove
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
