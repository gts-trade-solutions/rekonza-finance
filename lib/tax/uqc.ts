// ─────────────────────────────────────────────────────────────────────────────
// GST units of quantity (UQC): the codes GSTR-1's HSN table and the e-invoice
// take, and the way people actually write a unit in a spreadsheet.
//
// Shared by the e-invoice pre-check (lib/server/integrations/gst/preflight.ts)
// and the CSV-to-JSON converter on the invoice list, which runs in the browser.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The official unit-of-quantity codes. An invented one — 'PIECE' instead of
 * 'PCS', 'KG' instead of 'KGS' — is a rejection, and it is the mistake people
 * make when typing a unit by hand rather than picking it.
 */
export const UQC_CODES = new Set([
  'BAG', 'BAL', 'BDL', 'BKL', 'BOU', 'BOX', 'BTL', 'BUN', 'CAN', 'CBM', 'CCM',
  'CMS', 'CTN', 'DOZ', 'DRM', 'GGK', 'GMS', 'GRS', 'GYD', 'KGS', 'KLR', 'KME',
  'MLT', 'MTR', 'MTS', 'NOS', 'PAC', 'PCS', 'PRS', 'QTL', 'ROL', 'SET', 'SQF',
  'SQM', 'SQY', 'TBS', 'TGM', 'THD', 'TON', 'TUB', 'UGS', 'UNT', 'YDS', 'OTH',
]);

/** How a unit is often written, against its code. */
const UQC_WORDS: Record<string, string> = {
  NO: 'NOS', NOS: 'NOS', NUMBER: 'NOS', NUMBERS: 'NOS', EA: 'NOS', EACH: 'NOS',
  PC: 'PCS', PCS: 'PCS', PIECE: 'PCS', PIECES: 'PCS',
  UNIT: 'UNT', UNITS: 'UNT',
  KG: 'KGS', KGS: 'KGS', KILO: 'KGS', KILOS: 'KGS', KILOGRAM: 'KGS', KILOGRAMS: 'KGS',
  G: 'GMS', GM: 'GMS', GMS: 'GMS', GRAM: 'GMS', GRAMS: 'GMS',
  L: 'LTR', LTR: 'LTR', LTRS: 'LTR', LITRE: 'LTR', LITRES: 'LTR', LITER: 'LTR', LITERS: 'LTR',
  ML: 'MLT', MLT: 'MLT', MILLILITRE: 'MLT',
  M: 'MTR', MTR: 'MTR', MTRS: 'MTR', METER: 'MTR', METERS: 'MTR', METRE: 'MTR', METRES: 'MTR',
  CM: 'CMS', CMS: 'CMS', MT: 'MTS', TONNE: 'TON', TONNES: 'TON', TONS: 'TON',
  DOZEN: 'DOZ', DOZ: 'DOZ', PACK: 'PAC', PACKS: 'PAC', PKT: 'PAC', PACKET: 'PAC', PACKETS: 'PAC',
  BOXES: 'BOX', BOTTLE: 'BTL', BOTTLES: 'BTL', CARTON: 'CTN', CARTONS: 'CTN', BAGS: 'BAG',
  ROLL: 'ROL', ROLLS: 'ROL', PAIR: 'PRS', PAIRS: 'PRS', SETS: 'SET', SQFT: 'SQF', SQMTR: 'SQM',
  QUINTAL: 'QTL', OTHERS: 'OTH',
};

/** A unit as written to its UQC code ('pcs' → PCS, 'Kg' → KGS), or null when it is no unit the portal knows. */
export function toUqc(unit: string | null | undefined): string | null {
  const u = (unit ?? '').trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (!u) return null;
  // "PCS-PIECES", as the GST offline tool writes them, starts with the code.
  const head = (unit ?? '').trim().toUpperCase().split(/[-\s]/)[0];
  if (UQC_CODES.has(head)) return head;
  return UQC_CODES.has(u) ? u : UQC_WORDS[u] ?? null;
}

/** Each code in full words, as a person reads it: [one, many]. Shared by the proforma assistant and the prints. */
const UQC_FULL: Record<string, [string, string]> = {
  BAG: ['Bag', 'Bags'], BAL: ['Bale', 'Bales'], BDL: ['Bundle', 'Bundles'], BKL: ['Buckle', 'Buckles'],
  BOU: ['Billion units', 'Billion units'], BOX: ['Box', 'Boxes'], BTL: ['Bottle', 'Bottles'], BUN: ['Bunch', 'Bunches'],
  CAN: ['Can', 'Cans'], CBM: ['Cubic metre', 'Cubic metres'], CCM: ['Cubic centimetre', 'Cubic centimetres'],
  CMS: ['Centimetre', 'Centimetres'], CTN: ['Carton', 'Cartons'], DOZ: ['Dozen', 'Dozens'], DRM: ['Drum', 'Drums'],
  GGK: ['Great gross', 'Great gross'], GMS: ['Gram', 'Grams'], GRS: ['Gross', 'Gross'], GYD: ['Gross yard', 'Gross yards'],
  KGS: ['Kilogram', 'Kilograms'], KLR: ['Kilolitre', 'Kilolitres'], KME: ['Kilometre', 'Kilometres'], LTR: ['Litre', 'Litres'],
  MLT: ['Millilitre', 'Millilitres'], MTR: ['Metre', 'Metres'], MTS: ['Metric tonne', 'Metric tonnes'], NOS: ['Number', 'Numbers'],
  PAC: ['Pack', 'Packs'], PCS: ['Piece', 'Pieces'], PRS: ['Pair', 'Pairs'], QTL: ['Quintal', 'Quintals'], ROL: ['Roll', 'Rolls'],
  SET: ['Set', 'Sets'], SQF: ['Square foot', 'Square feet'], SQM: ['Square metre', 'Square metres'], SQY: ['Square yard', 'Square yards'],
  TBS: ['Tablet', 'Tablets'], TGM: ['Ten grams', 'Ten grams'], THD: ['Thousand', 'Thousands'], TON: ['Tonne', 'Tonnes'],
  TUB: ['Tube', 'Tubes'], UGS: ['US gallon', 'US gallons'], UNT: ['Unit', 'Units'], YDS: ['Yard', 'Yards'],
};

/**
 * A unit in full words, never its code: NOS → "Numbers" (one: "Number"), MTR → "Metres", SET → "Sets".
 * OTH ("others") has no word: ''. A unit the list does not know is given as it was written.
 */
export function uqcWords(unit: string | null | undefined, qty?: number | null): string {
  const raw = (unit ?? '').trim();
  if (!raw) return '';
  const code = toUqc(raw) ?? raw.toUpperCase();
  if (code === 'OTH') return '';
  const full = UQC_FULL[code];
  if (!full) return raw;
  return qty === 1 ? full[0] : full[1];
}

/** A quantity with its unit in full words: "4 Numbers", "1 Set", "2.5 Metres"; a unit with no word, the number alone. */
export function qtyWithUnit(qty: number, unit: string | null | undefined): string {
  const words = uqcWords(unit, qty);
  const n = qty.toLocaleString('en-IN', { maximumFractionDigits: 3 });
  return words ? `${n} ${words}` : n;
}
