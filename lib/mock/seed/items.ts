// Seeded items — auto-parts catalogue with genuine HSN codes and one service
// item (SAC). Prices in paise.

import type { Item } from '../../types';
import { ACC } from './accounts';
import { withCheckDigit } from '../../barcode';

/**
 * The demo shop's packs carry EAN-13 barcodes, 890 being India's GS1 prefix,
 * so Scan Item finds them (lib/barcode.ts). Made up for the demo book; each
 * has a correct check digit, as a real pack's would.
 */
const ean = (n: number) => withCheckDigit(`8901234${String(n).padStart(5, '0')}`);

const goods = (
  id: string,
  name: string,
  sku: string,
  hsn: string,
  salePrice: number, // rupees
  purchasePrice: number,
  gstRatePct: number,
  o: Partial<Item> = {},
): Item => ({
  id,
  kind: 'goods',
  name,
  sku,
  hsnSac: hsn,
  uqc: 'NOS',
  salePricePaise: salePrice * 100,
  purchasePricePaise: purchasePrice * 100,
  gstRatePct,
  taxPref: 'taxable',
  saleAccountId: ACC.SALES,
  purchaseAccountId: ACC.PURCHASES,
  isArchived: false,
  trackInventory: true,
  openingStockQty: 40,
  reorderLevel: 10,
  ...o,
});

export const SEED_ITEMS: Item[] = [
  goods('i_brakepad', 'Brake Pad Set – Swift/Baleno', 'BP-SW-101', '8708', 1450, 980, 28, { ean: ean(101), preferredVendorId: 'v_bosch', description: 'Front disc brake pads, set of four, for Maruti Swift and Baleno' }),
  goods('i_clutch', 'Clutch Plate Assembly – i20', 'CL-I20-202', '8708', 3200, 2250, 28, { ean: ean(102), preferredVendorId: 'v_bosch', description: 'Clutch disc and pressure plate assembly for Hyundai i20' }),
  goods('i_airfilter', 'Air Filter – Creta 1.5', 'AF-CR-303', '8421', 520, 340, 18, { ean: ean(103), preferredVendorId: 'v_bosch', description: 'Engine air filter element for Hyundai Creta 1.5' }),
  goods('i_oilfilter', 'Oil Filter – Universal M20', 'OF-UN-404', '8421', 260, 155, 18, { ean: ean(104), preferredVendorId: 'v_bosch', description: 'Spin-on engine oil filter with M20 thread, fits most hatchbacks' }),
  goods('i_sparkplug', 'Spark Plug Iridium (4-pack)', 'SP-IR-505', '8511', 1840, 1290, 28, { ean: ean(105), preferredVendorId: 'v_bosch', description: 'Iridium-tipped spark plugs, pack of four' }),
  goods('i_headlamp', 'Headlamp Assembly LH – Nexon', 'HL-NX-606', '8512', 4650, 3400, 28, { ean: ean(106), preferredVendorId: 'v_lumax', description: 'Left-hand headlamp assembly for Tata Nexon' }),
  goods('i_wiper', 'Wiper Blade Pair 24"/16"', 'WB-2416', '8512', 640, 410, 28, { ean: ean(107), preferredVendorId: 'v_lumax', description: 'Front wiper blades: 24-inch driver side and 16-inch passenger side' }),
  goods('i_battery', 'Battery 35Ah – Amaron', 'BT-AM-35', '8507', 4900, 3950, 28, { ean: ean(108), preferredVendorId: 'v_bosch', description: '35Ah maintenance-free car battery by Amaron' }),
  goods('i_tyre', 'Tyre 185/65 R15 – MRF ZVTV', 'TY-MRF-185', '4011', 5750, 4600, 28, { ean: ean(109), preferredVendorId: 'v_mrf', description: 'Tubeless radial tyre 185/65 R15, MRF ZVTV' }),
  goods('i_shocker', 'Shock Absorber Rear – WagonR', 'SA-WR-707', '8708', 2100, 1500, 28, { ean: ean(110), preferredVendorId: 'v_gabriel', description: 'Rear gas-filled shock absorber for Maruti WagonR' }),
  goods('i_radiator', 'Radiator Assembly – Innova', 'RD-IN-808', '8708', 7800, 5900, 28, { ean: ean(111), preferredVendorId: 'v_bosch', description: 'Aluminium radiator assembly for Toyota Innova' }),
  goods('i_alternator', 'Alternator 90A – Verna', 'AL-VR-909', '8511', 8900, 6800, 28, { ean: ean(112), preferredVendorId: 'v_bosch', description: '90-amp alternator for Hyundai Verna' }),
  goods('i_coolant', 'Coolant Premix 1L', 'CO-1L', '3820', 320, 205, 18, { ean: ean(113), preferredVendorId: 'v_bosch', description: 'Ready-to-use engine coolant, 1 litre' }),
  goods('i_engineoil', 'Engine Oil 5W-30 Synthetic 3.5L', 'EO-5W30', '2710', 1980, 1520, 18, { ean: ean(114), preferredVendorId: 'v_bosch', description: 'Fully synthetic 5W-30 engine oil, 3.5-litre can' }),
  goods('i_greasekit', 'Chassis Grease Kit 500g', 'GK-500', '2710', 240, 150, 18, { ean: ean(115), preferredVendorId: 'v_bosch', description: 'Multi-purpose chassis grease, 500 g tub' }),
  goods('i_beltkit', 'Timing Belt Kit – City', 'TB-CT-111', '4010', 3450, 2500, 28, { ean: ean(116), preferredVendorId: 'v_bosch', description: 'Timing belt with tensioner and idler pulley for Honda City' }),
  goods('i_hornset', 'Horn Set 12V Twin', 'HN-12V', '8512', 780, 520, 28, { ean: ean(117), preferredVendorId: 'v_lumax', description: '12-volt twin-tone horn set with relay and wiring' }),
  goods('i_mirrror', 'Side Mirror Electric RH – Baleno', 'SM-BL-112', '7009', 2350, 1700, 28, { ean: ean(118), preferredVendorId: 'v_lumax', description: 'Right-hand electric side mirror for Maruti Baleno' }),
  goods('i_cabinfilter', 'Cabin AC Filter – Universal', 'CF-UN-113', '8421', 450, 280, 18, { ean: ean(119), preferredVendorId: 'v_bosch', description: 'Cabin air filter for the AC, universal fit' }),
  {
    id: 'i_fitment',
    kind: 'service',
    name: 'Fitment & Labour Charges',
    sku: 'SRV-FIT',
    description: 'Fitting and labour at the workshop, charged per job',
    hsnSac: '998729',
    uqc: 'NOS',
    salePricePaise: 500 * 100,
    purchasePricePaise: 0,
    gstRatePct: 18,
    taxPref: 'taxable',
    saleAccountId: ACC.SERVICE_INCOME,
    purchaseAccountId: ACC.PURCHASES,
    isArchived: false,
    trackInventory: false,
  },
  {
    id: 'i_advisory',
    kind: 'service',
    name: 'Workshop Set-up Advisory (per day)',
    sku: 'SRV-ADV',
    description: 'On-site advice on setting up a workshop, charged per day',
    hsnSac: '998311',
    uqc: 'OTH',
    salePricePaise: 15_000 * 100,
    purchasePricePaise: 0,
    gstRatePct: 18,
    taxPref: 'taxable',
    saleAccountId: ACC.SERVICE_INCOME,
    purchaseAccountId: ACC.PURCHASES,
    isArchived: false,
    trackInventory: false,
  },
];
