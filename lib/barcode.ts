// ─────────────────────────────────────────────────────────────────────────────
// Barcodes on items: what a scan finds, and how a code is compared.
//
// A barcode scanner at a counter is a keyboard. It types the code and presses
// Enter, so "scanning" is reading a code and finding the one item that carries
// it. The item then lands on the invoice or bill line with everything it
// brings: its HSN or SAC, its GST rate, its unit and its price.
//
// Zoho Books keeps four product codes beside the SKU (UPC, EAN, ISBN and MPN,
// migration 111), and Settings → Items says which one the scanner reads. The
// default here reads any of them, because a shop rarely knows which symbology
// its packs carry, and a mismatch would look like a broken scanner.
//
// The same number reaches us in more than one shape, and all of them must find
// the item:
//   - a UPC-A (12 digits, American packs) is read by many scanners as EAN-13,
//     with a leading 0, and a GTIN-14 on a carton pads it further: the leading
//     zeros are dropped before comparing;
//   - a book's ISBN-10 is printed as an ISBN-13 barcode (978 + nine digits + a
//     new check digit), so a stored ISBN-10 is compared as its ISBN-13;
//   - people type codes with spaces or dashes ("890-1234-567890") that the
//     scanner never sends.
// ─────────────────────────────────────────────────────────────────────────────

/** Which code the scanner reads, as Settings → Items lets the business choose. */
export type BarcodeField = 'any' | 'sku' | 'upc' | 'ean' | 'isbn' | 'mpn';

export const BARCODE_FIELDS: { value: BarcodeField; label: string; hint: string }[] = [
  { value: 'any', label: 'Any code', hint: 'SKU, UPC, EAN, ISBN or MPN: whichever the item has' },
  { value: 'sku', label: 'SKU', hint: 'Your own stock code, on labels you print' },
  { value: 'upc', label: 'UPC', hint: '12 digits, on American packs' },
  { value: 'ean', label: 'EAN', hint: '13 or 8 digits; Indian packs start 890' },
  { value: 'isbn', label: 'ISBN', hint: 'Books: 978 or 979, then ten digits' },
  { value: 'mpn', label: 'MPN', hint: "The manufacturer's part number" },
];

export const isBarcodeField = (v: unknown): v is BarcodeField =>
  typeof v === 'string' && BARCODE_FIELDS.some((f) => f.value === v);

/** The scanner setting: on by default, reading any code. */
export interface BarcodeSetting { enabled: boolean; field: BarcodeField }
export const DEFAULT_BARCODE: BarcodeSetting = { enabled: true, field: 'any' };

/** What an item offers a scan. */
export interface BarcodeItem {
  id: string;
  name: string;
  sku?: string | null;
  upc?: string | null;
  ean?: string | null;
  isbn?: string | null;
  mpn?: string | null;
}

const CODE_FIELDS = ['sku', 'upc', 'ean', 'isbn', 'mpn'] as const;
export type CodeField = (typeof CODE_FIELDS)[number];

export const CODE_LABEL: Record<CodeField, string> = { sku: 'SKU', upc: 'UPC', ean: 'EAN', isbn: 'ISBN', mpn: 'MPN' };

/**
 * A code as typed or scanned, made comparable: no spaces, dashes or control
 * characters (a GS1 scanner sends a group separator, 0x1D, inside some codes),
 * in capitals.
 */
export function normaliseCode(raw: string): string {
  return String(raw ?? '').replace(/[\s\x00-\x1f\x7f-]+/g, '').toUpperCase();
}

/** The GS1 check digit for the digits before it (EAN-8, UPC-A, EAN-13, GTIN-14). */
function gs1CheckDigit(body: string): number {
  let sum = 0;
  // Weights run 3, 1, 3, 1… from the right-hand end of the body.
  for (let i = 0; i < body.length; i++) {
    const d = body.charCodeAt(body.length - 1 - i) - 48;
    sum += d * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10;
}

/** A GS1 number completed with its check digit: 890123400101 → 8901234001014. */
export function withCheckDigit(body: string): string {
  return `${body}${gs1CheckDigit(body)}`;
}

/**
 * Whether a GS1 number (EAN-8, UPC-A, EAN-13, ISBN-13 or GTIN-14) has the right
 * check digit. Null when the code is not one of those, so a SKU is never
 * "wrong". A wrong last digit is almost always a typing slip: a scanner checks
 * it before it sends anything.
 */
export function gtinCheck(raw: string): boolean | null {
  const c = normaliseCode(raw);
  if (!/^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(c)) return null;
  return gs1CheckDigit(c.slice(0, -1)) === c.charCodeAt(c.length - 1) - 48;
}

/** An ISBN-10 as the ISBN-13 its barcode carries, or null if it is not a valid ISBN-10. */
export function isbn10To13(raw: string): string | null {
  const c = normaliseCode(raw);
  if (!/^\d{9}[\dX]$/.test(c)) return null;
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += (c[i] === 'X' ? 10 : Number(c[i])) * (10 - i);
  if (sum % 11 !== 0) return null;
  const body = `978${c.slice(0, 9)}`;
  return `${body}${gs1CheckDigit(body)}`;
}

/** The form two codes are compared in (see the head of this file). */
export function codeKey(raw: string): string {
  const c = normaliseCode(raw);
  if (!c) return '';
  const isbn = isbn10To13(c);
  if (isbn) return isbn;
  // GS1 numbers: UPC-A, its EAN-13 and GTIN-14 forms, and EAN-8, differ only by leading zeros.
  if (/^\d{8,14}$/.test(c)) return c.replace(/^0+/, '') || '0';
  return c;
}

/** The codes an item is scanned by, under the setting. */
export function codesOf(item: BarcodeItem, field: BarcodeField): { field: CodeField; code: string }[] {
  const fields = field === 'any' ? CODE_FIELDS : [field];
  return fields
    .map((f) => ({ field: f, code: String(item[f] ?? '').trim() }))
    .filter((x) => x.code.length > 0);
}

/**
 * The items a scanned code belongs to: none, one, or (when two items were given
 * the same code before the check on save existed, or by an import) several,
 * for the person to choose from.
 */
export function findByBarcode<T extends BarcodeItem>(items: T[], raw: string, field: BarcodeField = 'any'): T[] {
  const key = codeKey(raw);
  if (!key) return [];
  return items.filter((i) => codesOf(i, field).some((c) => codeKey(c.code) === key));
}

/**
 * Where a code nobody has yet belongs on a new item: the field the scanner
 * reads, if the business chose one; otherwise what the code looks like.
 */
export function fieldForNewCode(raw: string, field: BarcodeField = 'any'): CodeField {
  if (field !== 'any') return field;
  const c = normaliseCode(raw);
  if (/^97[89]\d{10}$/.test(c) || isbn10To13(c)) return 'isbn';
  if (/^\d{12}$/.test(c)) return 'upc';
  if (/^(\d{8}|\d{13}|\d{14})$/.test(c)) return 'ean';
  return 'sku';
}

/** The longest a code may be in each field (migration 111; a SKU may run to 60). */
export const CODE_MAX: Record<CodeField, number> = { sku: 60, upc: 20, ean: 20, isbn: 20, mpn: 40 };

/**
 * Whether keystrokes came from a scanner rather than a person. A scanner types
 * a whole code in a few milliseconds a character; a fast typist needs about
 * a hundred. Used for scanners set up to send no Enter at the end: the code is
 * taken as soon as the burst stops.
 */
export function isScannerBurst(times: number[], minLength = 4, maxGapMs = 35): boolean {
  if (times.length < minLength) return false;
  const span = times[times.length - 1] - times[0];
  return span / (times.length - 1) <= maxGapMs;
}
