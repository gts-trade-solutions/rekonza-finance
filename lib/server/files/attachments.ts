import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Attachments on documents: the supplier's bill scan, a signed challan, the
// contract behind a retainer, the company logo.
//
// Each attachment belongs to one record and is seen by whoever may see that
// record. The checks sit here and not in the route, so a later caller cannot
// skip them.
//
// What is accepted is a short list checked against the file's own first bytes,
// not the name or the type the browser claims. A file is served back with the
// type recorded here and never as HTML, so an upload cannot run script in
// someone else's session.
// ─────────────────────────────────────────────────────────────────────────────

import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Executor, Trx } from '../db';
import { badRequest, notFound } from '../http';
import { canSee, CREATOR_COLUMN, ownedBy, ownerScope, type OwnedTable } from '../own-records';
import { assertOwnedRow, creatorOf } from '../own-rows';
import type { Action } from '../../rbac';
import { fileStore } from './store';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** What can carry attachments, the table it lives in and who may see it. */
export const ATTACHABLE = {
  invoice: { table: 'invoices', module: 'sales', label: 'invoice' },
  credit_note: { table: 'credit_notes', module: 'sales', label: 'credit note' },
  estimate: { table: 'estimates', module: 'sales', label: 'estimate' },
  sales_order: { table: 'sales_orders', module: 'sales', label: 'sales order' },
  challan: { table: 'delivery_challans', module: 'sales', label: 'delivery challan' },
  bill: { table: 'bills', module: 'purchases', label: 'bill' },
  expense: { table: 'expenses', module: 'purchases', label: 'expense' },
  vendor_credit: { table: 'vendor_credits', module: 'purchases', label: 'vendor credit' },
  purchase_order: { table: 'purchase_orders', module: 'purchases', label: 'purchase order' },
  payment: { table: 'payments', module: 'banking', label: 'payment' },
  journal: { table: 'journal_entries', module: 'accountant', label: 'journal entry' },
  contact: { table: 'contacts', module: 'sales', label: 'contact' },
  // An item's picture (migration 099) and any spec sheets kept with it.
  item: { table: 'items', module: 'sales', label: 'item' },
  // The certificate as downloaded from TRACES, or as a customer sent it.
  tds_certificate: { table: 'tds_certificates', module: 'gst', label: 'TDS certificate' },
  organization: { table: 'organizations', module: 'settings', label: 'company' },
  goods_receipt: { table: 'goods_receipts', module: 'purchases', label: 'goods receipt' },
  payment_batch: { table: 'payment_batches', module: 'purchases', label: 'payment batch' },
  fixed_asset: { table: 'fixed_assets', module: 'accountant', label: 'fixed asset' },
  // An employee's papers are as private as their salary.
  employee: { table: 'employees', module: 'payroll', label: 'employee' },
  payroll_run: { table: 'payroll_runs', module: 'payroll', label: 'payroll month' },
  // The bills behind an expense claim, and the proofs behind a tax declaration.
  reimbursement_claim: { table: 'reimbursement_claims', module: 'payroll', label: 'expense claim' },
  tax_declaration: { table: 'tax_declarations', module: 'payroll', label: 'investment declaration' },
  // The document library: contracts, agreements, certificates, licences.
  document: { table: 'documents', module: 'accountant', label: 'document' },
  // The statement file a bank import was read from (Documents → Bank statements).
  bank_import: { table: 'bank_statement_imports', module: 'banking', label: 'bank statement' },
  // The Documents inbox: uploaded, not yet attached to anything. Held against
  // the organisation itself until it is moved to a transaction (moveAttachment).
  inbox: { table: 'organizations', module: 'accountant', label: 'documents inbox' },
} as const;

// ── Whose files a person sees (own-records.ts) ──────────────────────────────
//
// Someone who sees only their own records sees a file when they uploaded it,
// or when it hangs on a record of theirs (an admin may attach the signed copy
// to the salesperson's invoice). A file on someone else's document, or in the
// Documents inbox from someone else, is "not found" to them. The company's
// logo and the papers kept with an item or a contact belong to the masters,
// which everyone shares, so those stay shared.

/** Kinds of attachment everyone in the company sees: the logo, an item's picture and papers, a contact's papers. */
const SHARED_FILES = new Set<string>(['organization', 'item', 'contact']);

/** The record type an attachment hangs on, when that record has an owner. */
function ownedTarget(type: AttachableType): OwnedTable | null {
  const table = ATTACHABLE[type].table;
  return table in CREATOR_COLUMN ? (table as OwnedTable) : null;
}

/** Whether the current request may see this file (no throw). */
export async function canSeeFile(
  ex: Executor, orgId: number,
  row: { attached_to_type: string | null; attached_to_id: number | null; uploaded_by_user_id: number | null },
): Promise<boolean> {
  if (ownerScope() === null || canSee(row.uploaded_by_user_id)) return true;
  if (row.attached_to_type && SHARED_FILES.has(row.attached_to_type)) return true;
  const table = row.attached_to_type && row.attached_to_type in ATTACHABLE ? ownedTarget(row.attached_to_type as AttachableType) : null;
  if (!table || row.attached_to_id == null) return false;
  const creator = await creatorOf(ex, table, orgId, Number(row.attached_to_id));
  return creator !== undefined && canSee(creator);
}

/**
 * The same rule as canSeeFile, as a SQL condition on a files row aliased `f`,
 * for lists (the Documents library). "1 = 1" when the request sees all.
 */
export function visibleFilesSql() {
  const scope = ownerScope();
  if (scope === null) return sql<boolean>`1 = 1`;
  const onOwn = (Object.keys(ATTACHABLE) as AttachableType[]).flatMap((t) => {
    const table = ownedTarget(t);
    if (!table) return [];
    return [sql`(f.attached_to_type = ${t} AND EXISTS (SELECT 1 FROM ${sql.table(table)} t WHERE t.id = f.attached_to_id AND t.${sql.raw(CREATOR_COLUMN[table])} = ${scope}))`];
  });
  return sql<boolean>`(f.uploaded_by_user_id = ${scope} OR f.attached_to_type IN (${sql.join([...SHARED_FILES])}) OR ${sql.join(onOwn, sql` OR `)})`;
}

/** Types whose target is the organisation row itself. */
const ORG_LEVEL = new Set<string>(['organization', 'inbox']);

export type AttachableType = keyof typeof ATTACHABLE;
export const ATTACHABLE_TYPES = Object.keys(ATTACHABLE) as [AttachableType, ...AttachableType[]];

/** Who may do what with a record's attachments: see them, or add and remove them. */
export function attachmentPermission(type: AttachableType, intent: 'read' | 'write'): { module: string; action: Action } {
  return { module: ATTACHABLE[type].module, action: intent === 'read' ? 'view' : 'edit' };
}

interface Kind { contentType: string; ext: string; test: (b: Buffer) => boolean }

const starts = (b: Buffer, ...bytes: number[]) => bytes.every((x, i) => b[i] === x);
const KINDS: Kind[] = [
  { contentType: 'application/pdf', ext: '.pdf', test: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  { contentType: 'image/png', ext: '.png', test: (b) => starts(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) },
  { contentType: 'image/jpeg', ext: '.jpg', test: (b) => starts(b, 0xff, 0xd8, 0xff) },
  {
    contentType: 'image/webp', ext: '.webp',
    test: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  },
];
// Office files are zip archives; the name says which one.
const ZIP_KINDS: Record<string, string> = {
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

/** What a file really is, from its first bytes. Null when it is not accepted. */
export function sniff(bytes: Buffer, filename: string): { contentType: string; ext: string } | null {
  const k = KINDS.find((x) => x.test(bytes));
  if (k) return { contentType: k.contentType, ext: k.ext };
  const ext = (/\.[a-z0-9]+$/i.exec(filename)?.[0] ?? '').toLowerCase();
  if (ZIP_KINDS[ext] && starts(bytes, 0x50, 0x4b, 0x03, 0x04)) return { contentType: ZIP_KINDS[ext], ext };
  if (ext === '.csv' || ext === '.txt') {
    // Text only: no NUL bytes in the first 8 KB.
    if (!bytes.subarray(0, 8192).includes(0)) return { contentType: ext === '.csv' ? 'text/csv' : 'text/plain', ext };
  }
  // Bank statement files, kept as the import read them. Text, and served as
  // plain text or JSON for download — never as markup a browser would run.
  if (STATEMENT_EXT.has(ext) && !bytes.subarray(0, 8192).includes(0)) {
    return { contentType: ext === '.json' ? 'application/json' : 'text/plain', ext };
  }
  return null;
}

const STATEMENT_EXT = new Set(['.tsv', '.ofx', '.qfx', '.qif', '.xml', '.sta', '.940', '.mt940', '.json']);

export const ACCEPTED_DESCRIPTION = 'PDF, PNG, JPEG, WebP, Excel (.xlsx), Word (.docx), CSV, text or a bank statement file';

async function assertTarget(ex: Executor, orgId: number, type: AttachableType, id: number) {
  const { table, label } = ATTACHABLE[type];
  const idCol = 'id';
  const orgCol = ORG_LEVEL.has(type) ? 'id' : 'org_id';
  const row = await ex
    .selectFrom(table as 'invoices')
    .select('id')
    .where(idCol, '=', id)
    .where(orgCol as 'org_id', '=', orgId)
    .executeTakeFirst();
  if (!row) throw notFound(`That ${label} was not found.`);
}

export interface AttachmentView {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  uploadedBy: string | null;
  uploadedAt: string;
}

const view = (r: {
  id: number; filename: string; content_type: string; size_bytes: number | string;
  uploaded_by: string | null; created_at: Date | string;
}): AttachmentView => ({
  id: String(r.id),
  filename: r.filename,
  contentType: r.content_type,
  sizeBytes: Number(r.size_bytes),
  uploadedBy: r.uploaded_by,
  uploadedAt: new Date(r.created_at).toISOString(),
});

export async function listAttachments(ex: Executor, orgId: number, type: AttachableType, id: number) {
  // Someone else's record answers "not found"; on a record with no owner (the
  // Documents inbox, an employee) they see only what they uploaded.
  const table = ownedTarget(type);
  if (table) await assertOwnedRow(ex, table, orgId, id, ATTACHABLE[type].label);
  const rows = await ex
    .selectFrom('files as f')
    .$call((qb) => (table || SHARED_FILES.has(type) ? qb : ownedBy(qb, 'f.uploaded_by_user_id')))
    .leftJoin('users as u', 'u.id', 'f.uploaded_by_user_id')
    .select(['f.id', 'f.filename', 'f.content_type', 'f.size_bytes', 'f.created_at', 'u.name as uploaded_by'])
    .where('f.org_id', '=', orgId)
    .where('f.attached_to_type', '=', type)
    .where('f.attached_to_id', '=', id)
    .where('f.deleted_at', 'is', null)
    .orderBy('f.created_at')
    .orderBy('f.id')
    .execute();
  return rows.map(view);
}

/**
 * Store a file and attach it. The bytes are written first and the row second;
 * if the row fails the bytes are removed, so the store never holds a file the
 * index does not know about.
 */
export async function attachFile(
  trx: Trx, orgId: number, userId: number | null,
  input: { type: AttachableType; targetId: number; filename: string; bytes: Buffer; folder?: string | null },
): Promise<AttachmentView> {
  if (input.bytes.length === 0) throw badRequest('That file is empty.');
  if (input.bytes.length > MAX_FILE_BYTES) {
    throw badRequest(`Files can be up to ${MAX_FILE_BYTES / 1024 / 1024} MB. This one is ${(input.bytes.length / 1024 / 1024).toFixed(1)} MB.`);
  }
  const kind = sniff(input.bytes, input.filename);
  if (!kind) throw badRequest(`That kind of file is not accepted. Attach a ${ACCEPTED_DESCRIPTION} file.`);
  await assertTarget(trx, orgId, input.type, input.targetId);
  // Only one's own record takes one's files (own-records.ts).
  const owned = ownedTarget(input.type);
  if (owned) await assertOwnedRow(trx, owned, orgId, input.targetId, ATTACHABLE[input.type].label);

  const now = new Date();
  const key = `${orgId}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}${kind.ext}`;
  const filename = input.filename.replace(/[\\/\r\n"]/g, '_').slice(0, 255) || `attachment${kind.ext}`;

  await fileStore().put(key, input.bytes);
  try {
    const id = Number((await trx.insertInto('files').values({
      org_id: orgId,
      storage_key: key,
      filename,
      content_type: kind.contentType,
      size_bytes: input.bytes.length,
      checksum_sha256: createHash('sha256').update(input.bytes).digest('hex'),
      attached_to_type: input.type,
      attached_to_id: input.targetId,
      folder: input.folder?.trim().slice(0, 100) || null,
      uploaded_by_user_id: userId,
    }).executeTakeFirstOrThrow()).insertId);
    const [row] = (await listAttachments(trx, orgId, input.type, input.targetId)).filter((a) => a.id === String(id));
    return row;
  } catch (err) {
    await fileStore().remove(key).catch(() => {});
    throw err;
  }
}

export async function attachmentRow(ex: Executor, orgId: number, fileId: number) {
  const row = await ex
    .selectFrom('files')
    .selectAll()
    .where('id', '=', fileId)
    .where('org_id', '=', orgId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!row || !row.attached_to_type || !(row.attached_to_type in ATTACHABLE)) throw notFound('That file was not found.');
  // Someone else's file is "not found", as another company's is.
  if (!(await canSeeFile(ex, orgId, row))) throw notFound('That file was not found.');
  return { ...row, type: row.attached_to_type as AttachableType };
}

/** Inlined up to this size; a bigger logo is left off a shared copy rather than slowing it down. */
const INLINE_IMAGE_BYTES = 1024 * 1024;

/**
 * The business's logo and signature, for a document opened from a link or the
 * portal: /api/files needs a session, which neither has, so each image the
 * organisation uploaded travels inside the document as a data: URL. Anything
 * else (not the organisation's, not an image, too big, gone) prints without it.
 */
export async function inlineOrgImages<S extends { logoUrl: string | null; signatureUrl?: string | null }>(ex: Executor, orgId: number, seller: S): Promise<S> {
  const inline = async (url: string | null | undefined) => {
    const id = /^\/api\/files\/(\d+)$/.exec(url ?? '')?.[1];
    if (!id) return url ?? null;
    try {
      const { row, bytes } = await readAttachment(ex, orgId, Number(id));
      if (row.type !== 'organization' || !/^image\/(png|jpeg|webp)$/.test(row.content_type) || bytes.length > INLINE_IMAGE_BYTES) return null;
      return `data:${row.content_type};base64,${Buffer.from(bytes).toString('base64')}`;
    } catch {
      return null;
    }
  };
  const [logoUrl, signatureUrl] = await Promise.all([inline(seller.logoUrl), inline(seller.signatureUrl)]);
  return { ...seller, logoUrl, ...(seller.signatureUrl === undefined ? {} : { signatureUrl }) };
}

export async function readAttachment(ex: Executor, orgId: number, fileId: number) {
  const row = await attachmentRow(ex, orgId, fileId);
  // A row whose bytes are gone from storage (a copied database, a lost disk) is a missing file, not a server fault.
  const bytes = await fileStore().get(row.storage_key).catch((e: unknown) => {
    if ((e as { code?: string })?.code === 'ENOENT' || /no such file|not found|ENOENT/i.test(String((e as Error)?.message ?? e))) {
      throw notFound(`The stored copy of ${row.filename} is missing. Upload it again.`);
    }
    throw e;
  });
  return { row, bytes };
}

/**
 * Move a file to another record: from the Documents inbox to the bill it
 * turned out to be, say. The bytes and the row stay; only what the file
 * belongs to changes. The caller checks the user may see the file where it
 * is and change the record it goes to.
 */
export async function moveAttachment(trx: Trx, orgId: number, fileId: number, to: { type: AttachableType; targetId: number }) {
  const row = await attachmentRow(trx, orgId, fileId);
  await assertTarget(trx, orgId, to.type, to.targetId);
  // Moved only onto one's own record (own-records.ts).
  const owned = ownedTarget(to.type);
  if (owned) await assertOwnedRow(trx, owned, orgId, to.targetId, ATTACHABLE[to.type].label);
  await trx.updateTable('files').set({ attached_to_type: to.type, attached_to_id: to.targetId })
    .where('id', '=', fileId).where('org_id', '=', orgId).execute();
  return row;
}

/** Take an attachment off its record. The bytes stay, as evidence. */
export async function removeAttachment(trx: Trx, orgId: number, userId: number | null, fileId: number) {
  const row = await attachmentRow(trx, orgId, fileId);
  await trx.updateTable('files')
    .set({ deleted_at: new Date(), deleted_by_user_id: userId })
    .where('id', '=', fileId)
    .execute();
  if (row.type === 'organization') {
    await trx.updateTable('organizations').set({ logo_file_id: null })
      .where('id', '=', orgId).where('logo_file_id', '=', fileId).execute();
    await trx.updateTable('organizations').set({ signature_file_id: null })
      .where('id', '=', orgId).where('signature_file_id', '=', fileId).execute();
  }
  return row;
}
