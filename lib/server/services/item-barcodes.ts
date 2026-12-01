import 'server-only';
import type { Executor } from '../db';
import { CODE_LABEL, codeKey } from '../../barcode';

// ─────────────────────────────────────────────────────────────────────────────
// A pack's barcode belongs to one item: a scan at the counter has to know which
// item it is. A UPC, EAN or ISBN already on another active item is refused,
// compared as a scanner reads it (lib/barcode.ts): a UPC and the same number
// with a leading zero as EAN-13 are one code, and an ISBN-10 is its ISBN-13.
// Inactive items keep their codes but do not block them, because they are not
// scanned. Two items that already share a code (an import, or items saved
// before this check) are not blocked from other edits: the caller passes only
// the codes being changed, and a scan of a shared code asks which item it is.
// ─────────────────────────────────────────────────────────────────────────────

const FIELDS = ['upc', 'ean', 'isbn'] as const;

/** Why these codes cannot go on the item (null for a new item), or null if they can. */
export async function barcodeClash(
  ex: Executor,
  orgId: number,
  itemId: number | null,
  codes: { upc?: string | null; ean?: string | null; isbn?: string | null },
): Promise<string | null> {
  const mine = FIELDS.flatMap((f) => (codes[f] ? [{ code: codes[f]!, key: codeKey(codes[f]!) }] : [])).filter((x) => x.key);
  if (!mine.length) return null;
  let q = ex.selectFrom('items').select(['id', 'name', 'upc', 'ean', 'isbn'])
    .where('org_id', '=', orgId).where('is_archived', '=', 0)
    .where((eb) => eb.or([eb('upc', 'is not', null), eb('ean', 'is not', null), eb('isbn', 'is not', null)]));
  if (itemId) q = q.where('id', '!=', itemId);
  for (const other of await q.execute()) {
    for (const f of FIELDS) {
      const theirs = other[f];
      const hit = theirs ? mine.find((x) => x.key === codeKey(theirs)) : undefined;
      if (hit) {
        return `${hit.code} is already the ${CODE_LABEL[f]} of "${other.name}". A barcode belongs to one item, so a scan knows which item it is.`;
      }
    }
  }
  return null;
}
