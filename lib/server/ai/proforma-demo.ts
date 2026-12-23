import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The proforma assistant on the online demo, which has no database.
//
// scripts/demo-proforma-snapshot.ts records the sample company's customers,
// products, stock and HSN codes through the live assistant's own reads
// (proforma-live.ts); here the same conversation runs on that recording. The
// totals are worked out by the same GST arithmetic the save uses
// (lib/tax/gst.ts), and "Create" says what would have been made: nothing is
// saved and nothing is sent, since the demo is open to anyone.
//
// A proforma turned into the tax invoice is worked out from its lines the same
// way — the one just made in the conversation, or one the sample company had
// open when it was recorded — and named as the next invoice and challan.
//
// A proforma changed (the one just made, or a recorded one) is worked out the
// same way again and keeps its numbers; nothing is saved.
//
// A GSTIN typed on the demo never reaches a paid lookup (the demo is public):
// it is answered from what the number itself says, or, for the two sample
// GSTINs the recording carries, from their sample record, so a visitor can see
// the address fill in.
// ─────────────────────────────────────────────────────────────────────────────

import { computeLineTax, exportPaysIgstByDefault, isExportSupply, lutGap, resolveSupplyType, stateName, sumTax, totalTaxPaise, type ExportProfile } from '../../tax/gst';
import { badRequest } from '../http';
import { roundToRupee } from '../../money';
import type { HsnDigits } from '../../tax/hsn';
import { searchHsnMaster } from '../../tax/hsn-master';
import { gstinFacts } from '../integrations/party-lookup';
import type { GstTreatment, Paise } from '../../types';
import { invoiceTypeLabel, typeOfTreatment, type BotCustomer, type BotLine, type BotPreview, type BotProforma } from '../../ai/proforma-bot';
import { indiaToday } from '../services/held-journals';
import { termsText } from '../../options';
import { taxLabelOf, type CustomerPrices, type PortHsn, type PortItem, type PortLookup, type ProformaPort, type ProformaTax } from './proforma-turn';
import recordingJson from './proforma-demo.json';

export interface ProformaDemoRecording {
  recordedAt: string;
  orgName: string;
  branchStateCode: string;
  hsnDigits: HsnDigits;
  customers: BotCustomer[];
  /** The customers the buttons offer first, most recent first. */
  recent: string[];
  items: (PortItem & { stock: { onHand: number; onOrders: number } | null })[];
  popular: { goods: string[]; service: string[] };
  /** The company's own HSN and SAC codes (Settings → HSN and SAC codes). */
  hsnCodes: (PortHsn & { kind: 'hsn' | 'sac' })[];
  /** The last numbers used, so the demo's proforma (and its invoice and challan) read as the next ones. */
  lastNumbers: { so: string | null; pi: string | null; inv?: string | null; dc?: string | null };
  /** The sample company's proformas still to invoice, with their lines, for turning one into the invoice. */
  proformas?: (BotProforma & { lines: BotLine[] } & ProformaTax & {
    /** Whether the book would let it be changed, and the demo can show it as the book would (recorded). */
    editable?: boolean;
    /** Its payment terms as saved ('' for none), for changing it on the demo. */
    paymentTerms?: string;
  })[];
  /** Sample GST records, for showing the address fill in from a GSTIN. */
  samples: Record<string, PortLookup>;
  /** The customers' price lists, by customer id (only those who have one). */
  terms?: Record<string, CustomerPrices>;
  /** The sample company's LUT and what its exports take (Settings → Organisation). */
  exports?: ExportProfile;
}

const rec = recordingJson as unknown as ProformaDemoRecording;

/** The number after the last one in its series: PI/26-27/0011 → PI/26-27/0012. */
function nextNumber(last: string | null, fallback: string) {
  const m = last?.match(/^(.*?)(\d+)$/);
  return m ? `${m[1]}${String(Number(m[2]) + 1).padStart(m[2].length, '0')}` : fallback;
}

/** A recorded proforma as the conversation takes it: without what only the recording keeps. */
function asRecorded(p: NonNullable<ProformaDemoRecording['proformas']>[number]) {
  const pf = structuredClone(p);
  delete pf.editable;
  return pf;
}

export function demoPort(recording: ProformaDemoRecording = rec): ProformaPort {
  const byId = new Map(recording.customers.map((c) => [c.id!, c]));
  const items = recording.items;
  const short = (c: BotCustomer) => ({ id: c.id!, name: c.name, legalName: c.legalName, tradeName: c.tradeName, gstin: c.gstin, city: c.city, stateCode: c.stateCode, treatment: c.treatment });
  const today = indiaToday();
  const exportProfile = recording.exports ?? null;
  const gap = lutGap(exportProfile, today);

  function preview(st: Parameters<ProformaPort['preview']>[0]): BotPreview {
    const c = st.customer!;
    const pos = c.stateCode ?? recording.branchStateCode;
    // As the save refuses it (services/sales-documents.ts): a bill of supply has no taxed line.
    const bos = st.invoiceType === 'bos';
    if (bos && st.lines.some((l) => l.gstRatePct > 0)) {
      throw badRequest('A bill of supply carries no tax: every line must be exempt, nil-rated or non-GST (0%). Make it a tax invoice for taxable goods.');
    }
    // An export pays IGST as chosen, or by default; under the LUT only while one is in force.
    const exportWithTax = isExportSupply(c.treatment, pos)
      ? (st.exportWithTax === null ? exportPaysIgstByDefault(exportProfile, today) : st.exportWithTax || !!gap)
      : undefined;
    const supplyType = resolveSupplyType({ branchStateCode: recording.branchStateCode, placeOfSupply: pos, customerTreatment: c.treatment as GstTreatment, exportWithTax });
    const lines = st.lines.map((l) => {
      const t = computeLineTax({ ratePaise: l.ratePaise as Paise, qty: l.qty, discountPct: l.discountPct, gstRatePct: l.gstRatePct, supplyType });
      const gross = Math.round(l.ratePaise * l.qty);
      return { l, t, gross };
    });
    const tax = sumTax(lines.map((x) => x.t.tax));
    const { rounded, roundOff } = roundToRupee((tax.taxablePaise + totalTaxPaise(tax)) as Paise);
    return {
      customerName: c.legalName || c.name,
      gstin: c.gstin,
      address: [c.address, [c.city, c.pincode].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null,
      placeOfSupply: `${pos} - ${stateName(pos)}`,
      taxLabel: taxLabelOf(supplyType, pos, bos),
      typeLabel: invoiceTypeLabel(bos ? 'bos' : st.invoiceType ?? typeOfTreatment(c.treatment), supplyType),
      paymentTerms: st.paymentTerms?.trim() ? termsText(st.paymentTerms.trim()) : null,
      lines: lines.map(({ l, t, gross }) => ({
        name: l.name, details: l.details ?? null, hsnSac: l.hsnSac, qty: l.qty, uqc: l.uqc, ratePaise: l.ratePaise, discountPct: l.discountPct,
        discountPaise: gross - t.taxable, taxablePaise: t.taxable, gstRatePct: l.gstRatePct, taxPaise: t.total - t.taxable,
        totalPaise: t.total, isNew: !l.itemId && !l.free,
      })),
      subtotalPaise: tax.taxablePaise, cgstPaise: tax.cgstPaise, sgstPaise: tax.sgstPaise, igstPaise: tax.igstPaise, cessPaise: tax.cessPaise,
      // A recorded proforma being changed keeps its own date.
      roundOffPaise: roundOff, totalPaise: rounded,
      date: (st.editOf && recording.proformas?.find((x) => x.salesOrderId === st.editOf!.salesOrderId)?.proformaDate) || today,
      adds: [...(c.id ? [] : [`${c.name} as a new customer`]), ...st.lines.filter((l) => !l.itemId && !l.free).map((l) => `${l.name} as a new product`)],
    };
  }

  return {
    demo: true,
    // Nothing is saved on the demo: a new customer's details are asked here, not on the form.
    newCustomerForm: false,
    today,
    orgName: recording.orgName,
    branchStateCode: recording.branchStateCode,
    hsnDigits: recording.hsnDigits,
    mailReady: false,
    exports: { lutArn: exportProfile?.lutArn ?? null, lutGap: gap, defaultWithTax: exportPaysIgstByDefault(exportProfile, today) },
    async customers() {
      return recording.customers.map(short);
    },
    async recentCustomers() {
      return recording.recent.map((id) => byId.get(id)).filter((c): c is BotCustomer => !!c).map(short);
    },
    async customer(id) {
      const c = byId.get(id);
      return c ? structuredClone(c) : null;
    },
    async customerByGstin(gstin) {
      const c = recording.customers.find((x) => x.gstin === gstin);
      return c ? short(c) : null;
    },
    async lookupGstin(gstin) {
      const sample = recording.samples[gstin];
      if (sample) return structuredClone(sample);
      const f = gstinFacts(gstin);
      return { ...f, source: 'number', notice: undefined };
    },
    async items(kind) {
      return items.filter((i) => i.kind === kind);
    },
    async popularItems(kind) {
      const order = recording.popular[kind];
      return order.map((id) => items.find((i) => i.id === id)).filter((i): i is (typeof items)[number] => !!i).slice(0, 8);
    },
    async item(id) {
      return items.find((i) => i.id === id) ?? null;
    },
    async customerPrices(customerId) {
      return recording.terms?.[customerId] ?? null;
    },
    async stock(itemId) {
      return items.find((i) => i.id === itemId)?.stock ?? null;
    },
    async hsn(query, kind) {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const want = kind === 'goods' ? 'hsn' : 'sac';
      const words = q.split(/\s+/).filter((w) => w.length >= 2);
      const own = recording.hsnCodes.filter((h) => h.kind === want && (/^\d+$/.test(q) ? h.code.startsWith(q) : words.every((w) => h.description.toLowerCase().includes(w))));
      const master = searchHsnMaster(query, { kind, digits: recording.hsnDigits, limit: 8 })
        .map((h) => ({ code: h.code, description: h.description, ratePct: h.ratePct, uqc: null }));
      const seen = new Set(own.map((h) => h.code));
      return [...own, ...master.filter((h) => !seen.has(h.code))].slice(0, 8);
    },
    async preview(st) {
      return preview(st);
    },
    async create(st) {
      const p = preview(st);
      return {
        salesOrderId: 'demo',
        salesOrderNumber: nextNumber(recording.lastNumbers.so, 'SO/26-27/0001'),
        // No proforma yet in the sample company: the first in the PI series, written like its orders' numbers.
        proformaNumber: nextNumber(
          recording.lastNumbers.pi,
          recording.lastNumbers.so?.replace(/^[A-Za-z]+/, 'PI').replace(/\d+$/, (d) => '1'.padStart(d.length, '0')) ?? 'PI/26-27/0001',
        ),
        totalPaise: p.totalPaise,
        addedCustomer: !st.customer?.id,
        addedItems: st.lines.filter((l) => !l.itemId && !l.free).map((l) => l.name),
      };
    },
    async send(st) {
      return { done: [], problems: [`Nothing is sent from the online demo. On your own company it goes ${sentWhere(st)}, with a link to view and download it.`], links: [] };
    },

    // ── A proforma turned into the tax invoice: worked out from its lines, nothing saved ──
    canInvoice: true,
    async openProformas() {
      return (recording.proformas ?? []).map((p) => ({
        salesOrderId: p.salesOrderId, salesOrderNumber: p.salesOrderNumber, proformaNumber: p.proformaNumber, proformaDate: p.proformaDate,
        customerId: p.customerId, customerName: p.customerName, totalPaise: p.totalPaise, partlyInvoiced: p.partlyInvoiced,
      }));
    },
    async proforma(id) {
      const p = recording.proformas?.find((x) => x.salesOrderId === id);
      return p ? asRecorded(p) : null;
    },
    async invoicePreview(st) {
      const goods = st.lines.some((l) => l.kind === 'goods');
      const p = preview(st);
      return {
        ...p,
        title: st.invoiceType === 'bos' ? 'Bill of supply' : 'Tax invoice',
        dueDate: null,
        adds: [],
        notes: [
          ...(goods ? ['The goods go on a new delivery challan, made with the invoice.'] : []),
          'The sales order is marked Ready for delivery.',
        ],
      };
    },
    async makeInvoice(st) {
      const p = preview(st);
      const goods = st.lines.some((l) => l.kind === 'goods');
      const fy = recording.lastNumbers.so?.match(/\/(\d{2}-\d{2})\//)?.[1] ?? '26-27';
      return {
        invoiceId: 'demo',
        invoiceNumber: nextNumber(recording.lastNumbers.inv ?? null, `INV/${fy}/0001`),
        totalPaise: p.totalPaise,
        heldForApproval: false,
        challanId: goods ? 'demo' : null,
        challanNumber: goods ? nextNumber(recording.lastNumbers.dc ?? null, `DC/${fy}/0001`) : null,
      };
    },
    async sendInvoice(st) {
      return { done: [], problems: [`Nothing is sent from the online demo. On your own company the invoice goes ${sentWhere(st)}, with a link to view, download and pay it.`], links: [] };
    },

    // ── A proforma changed: worked out again, its numbers kept, nothing saved ──
    canEdit: true,
    changeReasons: false,
    editLocked: null,
    async editableProformas() {
      const editable = new Set((recording.proformas ?? []).filter((x) => x.editable !== false).map((x) => x.salesOrderId));
      return (await this.openProformas()).filter((p) => !p.partlyInvoiced && editable.has(p.salesOrderId));
    },
    async proformaToEdit(id) {
      const p = recording.proformas?.find((x) => x.salesOrderId === id);
      if (!p || p.partlyInvoiced || p.editable === false) return null;
      return asRecorded(p);
    },
    async update(st) {
      const e = st.editOf;
      if (!e) throw badRequest('Pick the proforma to change first.');
      const p = preview(st);
      return {
        salesOrderId: e.salesOrderId, salesOrderNumber: e.salesOrderNumber, proformaNumber: e.proformaNumber, totalPaise: p.totalPaise,
        addedCustomer: !st.customer?.id,
        addedItems: st.lines.filter((l) => !l.itemId && !l.free).map((l) => l.name),
      };
    },
  };
}

function sentWhere(st: { sendBy: string | null; email: string | null; phone: string | null }) {
  return [
    st.sendBy === 'email' || st.sendBy === 'both' ? `by email to ${st.email}` : null,
    st.sendBy === 'whatsapp' || st.sendBy === 'both' ? `on WhatsApp to ${st.phone}` : null,
  ].filter(Boolean).join(' and ');
}
