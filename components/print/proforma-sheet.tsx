// ─────────────────────────────────────────────────────────────────────────────
// A sales order's proforma invoice in the client's own boxed format, copied
// from their sample: one A4 page inside a single black box, thin ruled cells,
// black ink only, no logo.
//
//   PROFORMA INVOICE
//   Communication Address (the seller)   | INVOICE TYPE, NO, DATE, terms, PAN, REF, Delivery
//   Name & Address of the Customer       | BANK DETAILS
//   Sl.No | part no | HSN Code | Description | QTY | RATE INR | AMOUNT INR
//   … the lines, the space, each tax at its rate, shipping, round off …
//   Amount Chargeable | INR | the total in words | INR 64,900
//   E & O.E
//   Declaration                          | For <seller>, the signature, Authorised Signatory
//   This is a Computer Generated Proforma Invoice
//
// Chosen in Settings → PDF Templates ("Proforma invoices print in"); the Sales
// Order template prints it otherwise (components/print/document-print.tsx).
// Styled inline, so it prints the same wherever it is rendered.
// ─────────────────────────────────────────────────────────────────────────────

import type { CSSProperties, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { indianWords } from '@/lib/billing/words';
import { stateTaxLabel } from '@/lib/tax/gst';
import { qtyWithUnit } from '@/lib/tax/uqc';
import { splitLineText, type PrintDoc, type PrintProforma } from '@/lib/print-doc';
import { addressLines, taxRows } from '@/components/print/zoho-sheet';

const LINE = '1px solid #000';
const FONT = 'Arial, "Helvetica Neue", Helvetica, "Liberation Sans", sans-serif';

/** 55000 rupees as "55,000"; with paise, "55,000.50". Indian grouping. */
export function proformaAmount(paise: number): string {
  const whole = paise % 100 === 0;
  return (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 });
}

/** "2026-12-23" as "23.12.2026". */
export const proformaDate = (iso: string) => {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}.${m}.${y}`;
};

/** 64900 rupees as "Sixty four thousand nine hundred rupees only"; with paise, "… rupees and fifty paise only". */
export function proformaWords(paise: number): string {
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const rest = abs % 100;
  const raw = `${indianWords(rupees)} rupees${rest ? ` and ${indianWords(rest)} paise` : ''} only`;
  const text = raw.replace(/-/g, ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What INVOICE TYPE reads: the proforma, and what it supplies when it is not a plain sale in India. */
export function proformaType(supply: PrintProforma['supply'] | undefined): string {
  switch (supply) {
    // Written out beside the short form, as the assistant's buttons are (the client reads no short forms).
    case 'b2b': return 'Proforma Invoice (B2B: Business to Business)';
    case 'b2c': return 'Proforma Invoice (B2C: Business to Consumer)';
    case 'bill_of_supply': return 'Proforma Invoice (Bill of Supply)';
    // The words the other prints use (lib/server/services/document-print.ts, supplyFact).
    case 'export_lut': return 'Proforma Invoice (Export under LUT, without IGST)';
    case 'export_with_tax': return 'Proforma Invoice (Export, with IGST paid)';
    case 'sez': return 'Proforma Invoice (To an SEZ unit, without IGST)';
    default: return 'Proforma Invoice';
  }
}

const TAXES = /^(Taxable value|CGST|SGST|UTGST|IGST|Cess)$/i;

/** The rows under the lines, written in the Description column: each tax at its rate, then shipping, adjustment, round off. */
export function proformaTotals(doc: PrintDoc): { label: string; paise: number }[] {
  const stateTax = stateTaxLabel(doc.placeOfSupply ?? '');
  const taxes = doc.taxColumns === 'none'
    ? []
    : taxRows(doc.lines, doc.taxColumns === 'split', doc.taxColumns === 'integrated', stateTax)
      // "CGST (9%)" as the sample writes it: "CGST 9%".
      .map((r) => ({ label: r.label.replace(/\s*\((.+)\)$/, ' $1'), paise: r.paise }));
  const rest = doc.totals.filter((r) => !TAXES.test(r.label)).map((r) => ({ label: r.label === 'Round off' ? 'Round Off' : r.label, paise: r.paise }));
  return [...taxes, ...rest];
}

const cell = (extra?: CSSProperties): CSSProperties => ({ padding: '2px 5px', verticalAlign: 'top', ...extra });

/** Two halves of a band, ruled down the middle. */
function Band({ left, right, last = false }: { left: ReactNode; right: ReactNode; last?: boolean }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', borderBottom: last ? undefined : LINE }}>
      <div style={{ borderRight: LINE, minWidth: 0 }}>{left}</div>
      <div style={{ minWidth: 0 }}>{right}</div>
    </div>
  );
}

/** A ruled label | value table filling its half. */
function Rows({ rows, slot, labelWidth = '42%' }: { rows: { label: string; value: ReactNode; small?: boolean }[]; slot?: string; labelWidth?: string }) {
  return (
    <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }} data-slot={slot}>
      <colgroup><col style={{ width: labelWidth }} /><col /></colgroup>
      <tbody>
        {rows.map((r, i) => (
          <tr key={r.label} style={{ borderBottom: i === rows.length - 1 ? undefined : LINE }} data-slot={slot ? `${slot}-row` : undefined}>
            <td style={cell({ borderRight: LINE, fontWeight: 700 })}>{r.label}</td>
            <td style={cell({ fontSize: r.small ? '8.5px' : undefined, lineHeight: r.small ? 1.3 : undefined, overflowWrap: 'anywhere', whiteSpace: 'pre-line' })}>{r.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** "M/s. NAME", the name bold and underlined; a name kept with its own "M/s." is not given a second. */
const Ms = ({ name }: { name: string }) => (
  <p style={{ fontWeight: 700 }}>M/s. <span style={{ textDecoration: 'underline', textUnderlineOffset: '2px' }}>{name.replace(/^\s*m\s*\/\s*s\b\.?\s*/i, '')}</span></p>
);

export function ProformaSheet({ doc, last = true, className }: { doc: PrintDoc; last?: boolean; className?: string }) {
  const pf = doc.proforma;
  const s = doc.seller;
  const sellerLines = addressLines(s.address, s.city, s.pincode);
  const party = doc.party;
  const partyLines = addressLines(party.address, party.city, party.pincode);
  const bank = pf?.bank ?? null;
  const totals = proformaTotals(doc);
  // The tall space the sample leaves between the lines and the tax, less what the lines take.
  const filler = Math.max(24, 300 - doc.lines.length * 34 - totals.length * 14);

  const col: CSSProperties = { borderRight: LINE };
  const num: CSSProperties = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
  // An empty row that keeps the column rules running down.
  const blank = (key: string, height: number) => (
    <tr key={key} aria-hidden>
      {[0, 1, 2, 3, 4, 5].map((i) => <td key={i} style={{ ...col, height }} />)}
      <td style={{ height }} />
    </tr>
  );

  return (
    <article
      className={cn(
        'print-sheet relative mx-auto w-full max-w-[210mm] bg-white shadow-sm ring-1 ring-black/10 dark:bg-white',
        'print:max-w-none print:shadow-none print:ring-0',
        !last && 'break-after-page',
        className,
      )}
      style={{ color: '#000', fontFamily: FONT, fontSize: '9.5px', lineHeight: 1.4, padding: '24px', backgroundColor: '#fff' }}
      data-slot="proforma-sheet"
      data-layout="proforma-boxed"
    >
      <div style={{ border: LINE }}>
        {/* 1. The title, across the top. */}
        <div style={{ position: 'relative', borderBottom: LINE, padding: '4px 0', textAlign: 'center' }}>
          <h1 style={{ fontSize: '16px', fontWeight: 700, letterSpacing: '0.02em', margin: 0 }} data-slot="proforma-title">PROFORMA INVOICE</h1>
          {doc.tag && (
            <span style={{ position: 'absolute', right: 6, top: 5, border: LINE, padding: '0 4px', fontSize: '9px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}
              data-slot="sheet-stamp">
              {doc.tag}
            </span>
          )}
        </div>

        {/* 2. Who it is from, and the proforma's own facts. */}
        <Band
          left={(
            <div style={{ padding: '4px 6px' }} data-slot="proforma-seller">
              <p style={{ fontWeight: 700 }}>Communication Address :</p>
              <Ms name={s.name} />
              {sellerLines.map((l, i) => <p key={i}>{l}</p>)}
              {s.gstin && <p>GSTIN : {s.gstin}</p>}
              {s.email && <p style={{ overflowWrap: 'anywhere' }}>Email :{s.email}</p>}
            </div>
          )}
          right={(
            <Rows slot="proforma-facts" rows={[
              { label: 'INVOICE TYPE', value: proformaType(pf?.supply) },
              { label: 'INVOICE NO', value: doc.number },
              { label: 'DATE', value: proformaDate(doc.date) },
              { label: 'Mode/Terms of Payment', value: pf?.paymentTerms ?? '', small: true },
              { label: 'PAN No:', value: s.pan ?? '' },
              { label: 'REF:', value: pf?.reference ?? '' },
              { label: 'Delivery :', value: pf?.delivery ?? '' },
            ]} />
          )}
        />

        {/* 3. The customer, and where to pay. */}
        <Band
          left={(
            <div style={{ padding: '4px 6px' }} data-slot="proforma-customer">
              <p style={{ fontWeight: 700 }}>Name &amp; Address of the Customer</p>
              <Ms name={party.name} />
              {partyLines.map((l, i) => <p key={i}>{l}</p>)}
              {party.gstin && <p>GSTIN : {party.gstin}</p>}
            </div>
          )}
          right={(
            <div data-slot="proforma-bank">
              <p style={{ fontWeight: 700, textAlign: 'center', padding: '2px 5px', borderBottom: LINE }}>BANK DETAILS :</p>
              <Rows rows={[
                { label: 'Bank :', value: bank?.bankName ?? '' },
                { label: 'Bank Account No :', value: bank?.accountNumber ?? '' },
                { label: 'Branch :', value: bank?.branchName ?? '' },
                { label: 'IFSC Code', value: bank?.ifsc ?? '' },
              ]} />
            </div>
          )}
        />

        {/* 4. The lines, with the column rules running down to the total. */}
        <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }} data-slot="proforma-lines">
          <colgroup>
            <col style={{ width: '6%' }} /><col style={{ width: '10%' }} /><col style={{ width: '9%' }} />
            <col /><col style={{ width: '11%' }} /><col style={{ width: '10%' }} /><col style={{ width: '12%' }} />
          </colgroup>
          <thead>
            <tr style={{ borderBottom: LINE, fontWeight: 700, textAlign: 'center', verticalAlign: 'middle' }}>
              {['Sl.No', 'part no', 'HSN Code', 'Description', 'QTY', 'RATE\nINR', 'AMOUNT\nINR'].map((h, i) => (
                <th key={h} style={{ ...cell({ verticalAlign: 'middle', whiteSpace: 'pre-line' }), ...(i < 6 ? col : {}) }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {doc.lines.map((l, i) => {
              const { name, details } = splitLineText(l.description, l.itemName);
              return (
                <tr key={i} data-slot="proforma-line">
                  <td style={{ ...cell({ textAlign: 'center' }), ...col }}>{i + 1}</td>
                  <td style={{ ...cell({ overflowWrap: 'anywhere' }), ...col }} data-slot="proforma-part-no">{l.partNo ?? ''}</td>
                  <td style={{ ...cell({ textAlign: 'center' }), ...col }}>{l.hsnSac ?? ''}</td>
                  <td style={{ ...cell({ paddingTop: 3, paddingBottom: 6 }), ...col }}>
                    <p style={{ fontWeight: 700, fontSize: '10px' }}>{name || '—'}</p>
                    {details && <p style={{ fontWeight: 700, fontSize: '8.5px', whiteSpace: 'pre-line', lineHeight: 1.35 }} data-slot="proforma-line-details">{details}</p>}
                    {l.discountPct > 0 && <p style={{ fontSize: '8.5px' }}>Less discount {Number(l.discountPct.toFixed(2))}%</p>}
                  </td>
                  <td style={{ ...cell({ textAlign: 'center' }), ...col }} data-slot="proforma-qty">{l.qty === null ? '' : qtyWithUnit(l.qty, l.uqc)}</td>
                  <td style={{ ...cell(num), ...col }}>{l.ratePaise === null ? '' : proformaAmount(l.ratePaise)}</td>
                  <td style={cell(num)}>{proformaAmount(l.taxablePaise)}</td>
                </tr>
              );
            })}
            {blank('space', filler)}
            {totals.map((t) => (
              <tr key={t.label} data-slot="proforma-tax">
                {[0, 1, 2].map((k) => <td key={k} style={col} />)}
                <td style={{ ...cell({ textAlign: 'right', fontWeight: 700 }), ...col }}>{t.label}</td>
                <td style={col} /><td style={col} />
                <td style={cell(num)}>{proformaAmount(t.paise)}</td>
              </tr>
            ))}
            {blank('after-1', 14)}
            {blank('after-2', 14)}
            {/* 5. The total, in words and in figures. */}
            <tr style={{ borderTop: LINE }} data-slot="proforma-words">
              <td colSpan={2} style={{ ...cell({ verticalAlign: 'middle' }), ...col }}>Amount Chargeable</td>
              <td style={{ ...cell({ textAlign: 'center', fontWeight: 700, verticalAlign: 'middle' }), ...col }}>INR</td>
              <td colSpan={3} style={{ ...cell({ fontWeight: 700, verticalAlign: 'middle' }), ...col }}>{proformaWords(doc.totalPaise)}</td>
              <td style={cell({ ...num, fontWeight: 700, verticalAlign: 'middle' })} data-slot="proforma-total">INR {proformaAmount(doc.totalPaise)}</td>
            </tr>
          </tbody>
        </table>

        {/* 6. Errors and omissions excepted. */}
        <div style={{ borderTop: LINE, padding: '2px 6px' }}>
          <p style={{ fontWeight: 700, fontStyle: 'italic' }}>E &amp; O.E</p>
          {doc.after.map((a) => (
            <p key={a.label} style={{ fontSize: '8.5px' }}>{a.label}: INR {proformaAmount(a.paise)}</p>
          ))}
        </div>

        {/* 7. The declaration, and the signature. */}
        <div style={{ borderTop: LINE }}>
          <Band
            last
            left={(
              <div style={{ padding: '4px 6px' }} data-slot="proforma-declaration">
                <p style={{ fontWeight: 700 }}>Declaration:</p>
                <p>Certified that the particulars given above are true and the amount indicated represents the price actually charged and that there is no flow of additional consideration directly or indirectly from the buyer</p>
              </div>
            )}
            right={(
              <div style={{ padding: '4px 6px', textAlign: 'right', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: 84, height: '100%' }} data-slot="proforma-signature">
                <p style={{ fontWeight: 700 }}>For {s.name}</p>
                <div style={{ minHeight: 40, display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end' }}>
                  {s.signatureUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element -- printed as-is; next/image adds nothing on paper
                    <img src={s.signatureUrl} alt={`Signature for ${s.name}`} style={{ maxHeight: 40, maxWidth: 160, objectFit: 'contain' }} data-slot="proforma-signature-image" />
                  ) : s.signatoryName ? (
                    <p style={{ fontWeight: 700 }} data-slot="proforma-signatory">{s.signatoryName}</p>
                  ) : null}
                </div>
                <p>Authorised Signatory</p>
              </div>
            )}
          />
        </div>

        {/* 8. The last line in the box. */}
        <p style={{ borderTop: LINE, padding: '2px 6px' }} data-slot="proforma-computer-generated">This is a Computer Generated Proforma Invoice</p>
      </div>
    </article>
  );
}
