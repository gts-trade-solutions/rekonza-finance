import { db } from '@/lib/server/db';
import { route, notFound } from '@/lib/server/http';
import { documentLinkTarget, openShareLink } from '@/lib/server/services/sharing';
import { invoiceDetail } from '@/lib/server/services/invoice-detail';
import { runDetail } from '@/lib/server/payroll/payroll';
import { livePaymentLink } from '@/lib/server/services/payment-links';
import { forOutside, printableDocument } from '@/lib/server/services/document-print';
import { isPrintKind } from '@/lib/print-doc';
import { inlineOrgImages } from '@/lib/server/files/attachments';

// A shared invoice or other document, for whoever holds the link: what is
// printed on it and no more. The ledger entry, the payments and the approval
// trail stay inside.

export const GET = route(
  async ({ params }) => {
    const opened = await openShareLink(db, params.token ?? '');
    if (!opened) throw notFound('This link has expired or been withdrawn. Ask the sender for a new one.');
    // A payslip: that one employee's line, and nothing about anyone else.
    if (opened.docType === 'payslip') {
      const run = await runDetail(db, opened.orgId, opened.docId);
      const line = run.lines.find((l) => l.employeeId === String(opened.subId));
      if (!line || run.status === 'draft') throw notFound('This payslip is no longer available.');
      return { kind: 'payslip', run: { ...run, lines: [{ ...line, bankAccountNo: line.bankAccountNo ? `XXXX${line.bankAccountNo.slice(-4)}` : null }] } };
    }
    // A quote, an order, a receipt … (lib/print-doc.ts): its printed copy.
    if (opened.docType === 'document') {
      const target = documentLinkTarget(opened.docKind);
      if (!isPrintKind(target.kind)) throw notFound('This link has expired or been withdrawn. Ask the sender for a new one.');
      const doc = await printableDocument(db, opened.orgId, target.kind, opened.docId, { proforma: target.proforma });
      if (doc.tag === 'Cancelled') throw notFound('This document was cancelled.');
      // The logo and the signature travel with it: the holder of a link has no session for /api/files.
      const outside = forOutside(doc);
      return { kind: 'document', doc: { ...outside, seller: await inlineOrgImages(db, opened.orgId, outside.seller) } };
    }
    const inv = await invoiceDetail(opened.orgId, opened.docId);
    if (inv.status === 'draft' || inv.status === 'void') throw notFound('This invoice is no longer available.');
    const shown: Partial<typeof inv> = { ...inv, seller: await inlineOrgImages(db, opened.orgId, inv.seller) };
    for (const inside of ['journalLines', 'journalEntryId', 'payments', 'approval'] as const) delete shown[inside];
    // A live payment link, while something is still owed: the page shows a Pay button.
    const payLink = inv.balancePaise > 0 ? await livePaymentLink(db, opened.orgId, opened.docId) : null;
    return { kind: 'invoice', ...shown, payLink };
  },
  { public: true },
);
