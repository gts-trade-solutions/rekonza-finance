import 'server-only';

// One invoice as the screen and the printed copy show it: its lines, its
// payments, its e-invoice and the journal entry behind it. Read by the invoice
// route and by a shared link, which has no session to read it with.

import { sql } from 'kysely';
import { db } from '../db';
import { asId, notFound } from '../http';
import { toPaiseFromSql } from '../money-sql';
import { ruleFor } from './approvals';
import { getValues } from './custom-fields';
import { readTemplate } from '../../print-template';
import { registrationOn } from './statutory';
import { environmentOf } from '../integrations/gst';
import { irnCancelOpenUntil } from '../../tax/einvoice';
import { queuedRetries } from '../jobs/queue';
import { assertOwnedRow, pendingForMe } from '../own-rows';

/** One invoice with its lines, its payments, and the journal entry behind it. */
export async function invoiceDetail(orgId: number, id: number) {
  // Someone who sees only their own records opens only their own invoices,
  // unless it waits for their approval (own-rows.ts). A shared link has no
  // session, so it is not narrowed: the link itself is the permission.
  await assertOwnedRow(db, 'invoices', orgId, id, 'invoice', { unless: () => pendingForMe(db, orgId, 'invoice', id) });
  const inv = await db
    .selectFrom('invoices')
    .innerJoin('contacts', 'contacts.id', 'invoices.customer_id')
    .innerJoin('branches', 'branches.id', 'invoices.branch_id')
    .innerJoin('organizations', 'organizations.id', 'invoices.org_id')
    .select([
      'invoices.id', 'invoices.number', 'invoices.invoice_date', 'invoices.due_date',
      'invoices.status', 'invoices.place_of_supply', 'invoices.supply_type',
      'invoices.supply_kind', 'invoices.subtotal', 'invoices.cgst', 'invoices.sgst',
      'invoices.igst', 'invoices.cess', 'invoices.tcs', 'invoices.shipping_charge',
      'invoices.adjustment', 'invoices.adjustment_label', 'invoices.round_off', 'invoices.reverse_charge', 'invoices.bill_of_supply', 'invoices.eco_gstin', 'invoices.eco_section',
      'invoices.total', 'invoices.amount_paid', 'invoices.order_number',
      'invoices.subject', 'invoices.payment_terms', 'invoices.print_template', 'invoices.notes', 'invoices.terms',
      'invoices.journal_entry_id', 'invoices.customer_id', 'invoices.branch_id',
      'invoices.doc_kind', 'invoices.against_invoice_id', 'invoices.note_reason', 'invoices.paid_at_sale',
      'invoices.created_at', 'invoices.eway_bill_no',
      'invoices.export_lut_arn', 'invoices.export_shipping_bill_no', 'invoices.export_shipping_bill_date', 'invoices.export_port_code',
      'invoices.export_country',
      sql<string | null>`(SELECT JSON_OBJECT('name', vt.name, 'heading', vt.print_heading, 'terms', vt.print_terms, 'showUpi', vt.print_show_upi, 'showBank', vt.print_show_bank) FROM voucher_types vt WHERE vt.id = invoices.voucher_type_id)`.as('voucher_print'),
      'invoices.approval_status', 'invoices.rejection_reason', 'invoices.submitted_by_user_id',
      'invoices.voided_at', 'invoices.void_reason',
      'invoices.currency', 'invoices.exchange_rate', 'invoices.fc_total', 'invoices.fc_amount_paid',
      sql<string | null>`(SELECT u.name FROM users u WHERE u.id = invoices.voided_by_user_id)`.as('voided_by_name'),
      'contacts.display_name as customer_name', 'contacts.gstin as customer_gstin', 'contacts.phone as customer_phone', 'contacts.email as customer_email',
      // Zoho's Street 1 and Street 2, printed as one line.
      sql<string | null>`NULLIF(CONCAT_WS(', ', NULLIF(contacts.billing_address, ''), NULLIF(contacts.billing_street2, '')), '')`.as('customer_address'),
      // The rest is what Rule 46 asks a tax invoice to carry.
      'contacts.legal_name as customer_legal_name', 'contacts.state_code as customer_state',
      'contacts.billing_city as customer_city', 'contacts.billing_pincode as customer_pincode',
      sql<string | null>`NULLIF(CONCAT_WS(', ', NULLIF(contacts.shipping_address, ''), NULLIF(contacts.shipping_street2, '')), '')`.as('ship_address'), 'contacts.shipping_city as ship_city',
      'contacts.shipping_pincode as ship_pincode', 'contacts.gst_treatment as customer_treatment',
      'branches.name as branch_name', 'branches.gstin as branch_gstin',
      'branches.address as branch_address', 'branches.city as branch_city',
      'branches.pincode as branch_pincode', 'branches.state_code as branch_state',
      'organizations.name as org_name', 'organizations.legal_name as org_legal_name',
      'organizations.pan as org_pan', 'organizations.email as org_email',
      'organizations.phone as org_phone', 'organizations.gst_registration_type as org_registration',
      // Not required by law; what makes an invoice easy to pay.
      'organizations.logo_file_id as org_logo_file_id', 'organizations.signature_file_id as org_signature_file_id', 'organizations.print_bank_account_id',
      'organizations.upi_id as org_upi_id', 'organizations.upi_payee_name as org_upi_payee',
      'organizations.print_upi_qr as org_print_upi_qr', 'organizations.signatory_name as org_signatory', 'organizations.print_language as org_print_language', 'organizations.print_template as org_print_template',
    ])
    .where('invoices.id', '=', id)
    .where('invoices.org_id', '=', orgId)
    .executeTakeFirst();

  if (!inv) throw notFound('Invoice not found.');

  const [lines, mark, payments, entry, ewb, bank] = await Promise.all([
    // A line picked from the catalogue stores the item, not its words; the
    // item's name stands in so no document shows a line with no description.
    db
      .selectFrom('invoice_lines')
      .leftJoin('items', 'items.id', 'invoice_lines.item_id')
      .selectAll('invoice_lines')
      .select('items.name as item_name')
      .where('invoice_lines.invoice_id', '=', id)
      .orderBy('invoice_lines.line_no')
      .execute(),
    db.selectFrom('einvoices').selectAll().where('invoice_id', '=', id).executeTakeFirst(),
    db
      .selectFrom('payment_allocations')
      .innerJoin('payments', 'payments.id', 'payment_allocations.payment_id')
      .select([
        'payments.id', 'payments.number', 'payments.payment_date', 'payments.mode',
        'payment_allocations.amount',
      ])
      .where('payment_allocations.target_type', '=', 'invoice')
      .where('payment_allocations.target_id', '=', id)
      .where('payments.status', '<>', 'void')
      .execute(),
    inv.journal_entry_id
      ? db
          .selectFrom('journal_lines')
          .innerJoin('accounts', 'accounts.id', 'journal_lines.account_id')
          .select([
            'journal_lines.line_no', 'journal_lines.debit', 'journal_lines.credit',
            'journal_lines.description', 'accounts.code', 'accounts.name',
          ])
          .where('journal_lines.entry_id', '=', inv.journal_entry_id)
          .orderBy('journal_lines.line_no')
          .execute()
      : Promise.resolve([]),
    // An expired bill still names the movement the goods made, so it prints.
    db
      .selectFrom('eway_bills')
      .select(['eway_bill_no', 'valid_until'])
      .where('invoice_id', '=', id)
      .where('org_id', '=', orgId)
      .where('status', 'in', ['generated', 'expired'])
      .orderBy('id', 'desc')
      .executeTakeFirst(),
    inv.print_bank_account_id
      ? db
          .selectFrom('bank_accounts')
          .select(['bank_name', 'account_holder', 'account_number', 'ifsc', 'branch_name'])
          .where('id', '=', inv.print_bank_account_id)
          .where('org_id', '=', orgId)
          .executeTakeFirst()
      : Promise.resolve(undefined),
  ]);

  const retry =
    mark && (mark.status === 'pending' || mark.status === 'failed')
      ? (await queuedRetries(db, orgId, 'einvoice.register')).get(`invoice:${id}`) ?? null
      : null;

  // A delivery address is printed only when it differs from the billing one;
  // Rule 46 asks for it where goods go somewhere other than the recipient.
  const shipAddress = inv.ship_address?.trim() ?? '';
  const shipDiffers =
    shipAddress !== '' && shipAddress.toLowerCase() !== (inv.customer_address ?? '').trim().toLowerCase();
  const ewbNo = ewb?.eway_bill_no ?? inv.eway_bill_no;

  const p = toPaiseFromSql;
  const rule = await ruleFor(db, orgId, 'invoice', p(inv.total));
  // A debit note names the invoice it corrects, by number and date (Rule 53(1A)).
  const against = inv.against_invoice_id
    ? await db.selectFrom('invoices').select(['id', 'number', 'invoice_date']).where('id', '=', inv.against_invoice_id).where('org_id', '=', orgId).executeTakeFirst()
    : null;
  // What the Edit form needs to show the invoice exactly as it was saved (PUT /api/invoices/[id]).
  const [raw, serialRows] = await Promise.all([
    db.selectFrom('invoices').select([
      'salesperson_id', 'cost_centre_id', 'warehouse_id', 'tcs_code', 'voucher_type_id',
      'ship_to_name', 'ship_to_gstin', 'ship_to_address', 'ship_to_city', 'ship_to_pincode', 'ship_to_state_code', 'ship_to_third_party',
      'export_country', 'export_currency',
    ]).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirstOrThrow(),
    db.selectFrom('serial_moves').innerJoin('item_serials', 'item_serials.id', 'serial_moves.serial_id')
      .select(['serial_moves.line_id', 'item_serials.serial_no'])
      .where('serial_moves.org_id', '=', orgId).where('serial_moves.doc_type', '=', 'invoice').where('serial_moves.doc_id', '=', id)
      .orderBy('serial_moves.id').execute(),
  ]);
  const edit = {
    salespersonId: raw.salesperson_id ? asId(raw.salesperson_id) : null,
    costCentreId: raw.cost_centre_id ? asId(raw.cost_centre_id) : null,
    warehouseId: raw.warehouse_id ? asId(raw.warehouse_id) : null,
    tcsCode: raw.tcs_code,
    voucherTypeId: raw.voucher_type_id ? asId(raw.voucher_type_id) : null,
    exchangeRate: Number(inv.exchange_rate) || 1,
    shipTo: raw.ship_to_state_code ? {
      name: raw.ship_to_name, gstin: raw.ship_to_gstin, address: raw.ship_to_address, city: raw.ship_to_city,
      pincode: raw.ship_to_pincode, stateCode: raw.ship_to_state_code, thirdParty: !!raw.ship_to_third_party,
    } : null,
    exportCountry: raw.export_country,
    exportCurrency: raw.export_currency,
    lines: lines.map((l) => ({
      id: asId(l.id),
      cessRatePct: Number(l.cess_rate_pct ?? 0),
      batchId: l.batch_id ? asId(l.batch_id) : null,
      sourceLineType: (l.source_line_type as 'sales_order' | 'challan' | null) ?? null,
      sourceLineId: l.source_line_id ? asId(l.source_line_id) : null,
      serials: serialRows.filter((r) => r.line_id === l.id).map((r) => r.serial_no),
    })),
  };

  return {
    id: asId(inv.id),
    number: inv.number,
    docKind: inv.doc_kind,
    paidAtSale: !!inv.paid_at_sale,
    debitNote: inv.doc_kind === 'debit_note'
      ? { reason: inv.note_reason, against: against ? { id: asId(against.id), number: against.number, date: String(against.invoice_date).slice(0, 10) } : null }
      : null,
    approval: {
      status: inv.approval_status,
      // A draft a rule catches cannot be posted until someone approves it.
      needed: !!rule && inv.approval_status !== 'approved',
      approverRole: rule?.approverRole ?? null,
      rejectionReason: inv.rejection_reason,
      submittedById: inv.submitted_by_user_id ? asId(inv.submitted_by_user_id) : null,
    },
    date: inv.invoice_date,
    dueDate: inv.due_date,
    status: inv.status,
    foreign: inv.currency !== 'INR' ? {
      currency: inv.currency, rate: Number(inv.exchange_rate),
      totalPaise: toPaiseFromSql(inv.fc_total ?? '0'), paidPaise: toPaiseFromSql(inv.fc_amount_paid),
    } : null,
    voided: inv.status === 'void' ? { at: inv.voided_at, reason: inv.void_reason, by: inv.voided_by_name } : null,
    placeOfSupply: inv.place_of_supply,
    supplyType: inv.supply_type,
    supplyKind: inv.supply_kind,
    // An export: the LUT it went under (IGST nil), or none when IGST was paid, and its shipping bill.
    exportInfo: inv.supply_type === 'export_lut' || inv.supply_type === 'export_with_tax' ? {
      lutArn: inv.export_lut_arn,
      shippingBillNo: inv.export_shipping_bill_no,
      shippingBillDate: inv.export_shipping_bill_date ? String(inv.export_shipping_bill_date).slice(0, 10) : null,
      portCode: inv.export_port_code,
      countryCode: inv.export_country,
    } : null,
    customer: {
      id: asId(inv.customer_id),
      name: inv.customer_name,
      gstin: inv.customer_gstin,
      address: inv.customer_address,
      phone: inv.customer_phone,
      email: inv.customer_email,
    },
    branch: { id: asId(inv.branch_id), name: inv.branch_name, gstin: inv.branch_gstin },
    seller: {
      name: inv.org_legal_name || inv.org_name,
      tradeName: inv.org_legal_name && inv.org_legal_name !== inv.org_name ? inv.org_name : null,
      gstin: inv.branch_gstin,
      pan: inv.org_pan,
      address: inv.branch_address,
      city: inv.branch_city,
      pincode: inv.branch_pincode,
      stateCode: inv.branch_state,
      email: inv.org_email,
      phone: inv.org_phone,
      // The type in force on the invoice's own date: a later change of
      // registration does not turn an old bill of supply into a tax invoice.
      registration: await registrationOn(db, orgId, String(inv.invoice_date).slice(0, 10)),
      logoUrl: inv.org_logo_file_id ? `/api/files/${inv.org_logo_file_id}` : null,
      signatureUrl: inv.org_signature_file_id ? `/api/files/${inv.org_signature_file_id}` : null,
      signatoryName: inv.org_signatory,
      /** The second language the book prints invoices in, if any. */
      printLanguage: inv.org_print_language,
      template: readTemplate(inv.org_print_template),
      // Printed only when the full number is held; four digits pay no one.
      bank: bank?.account_number
        ? {
            bankName: bank.bank_name,
            accountHolder: bank.account_holder || inv.org_legal_name || inv.org_name,
            accountNumber: bank.account_number,
            ifsc: bank.ifsc,
            branchName: bank.branch_name,
          }
        : null,
      upi: inv.org_upi_id && inv.org_print_upi_qr
        ? { id: inv.org_upi_id, payeeName: inv.org_upi_payee || inv.org_name }
        : null,
    },
    buyer: {
      name: inv.customer_legal_name || inv.customer_name,
      gstin: inv.customer_gstin,
      address: inv.customer_address,
      city: inv.customer_city,
      pincode: inv.customer_pincode,
      stateCode: inv.customer_state,
      treatment: inv.customer_treatment,
    },
    shipTo: shipDiffers ? { address: shipAddress, city: inv.ship_city, pincode: inv.ship_pincode } : null,
    ewayBill: ewbNo ? { number: ewbNo, validUntil: ewb?.valid_until ?? null } : null,
    orderNumber: inv.order_number,
    // Custom fields ticked to print (Settings → Custom fields).
    printFields: (await getValues(db, orgId, 'invoice', inv.id))
      .filter((f) => f.showOnPdf && f.value)
      .map((f) => ({ label: f.label, value: f.type === 'checkbox' ? (f.value === 'true' ? 'Yes' : 'No') : f.value! })),
    subject: inv.subject,
    paymentTerms: inv.payment_terms,
    /** The template this invoice prints in, when not the one set for invoices. */
    printTemplate: inv.print_template ?? null,
    notes: inv.notes,
    terms: inv.terms,
    // The voucher type's own print format, when the invoice is of one.
    voucherType: (() => {
      const v = inv.voucher_print ? (typeof inv.voucher_print === 'string' ? JSON.parse(inv.voucher_print) : inv.voucher_print) as { name: string; heading: string | null; terms: string | null; showUpi: number; showBank: number } : null;
      return v ? { name: v.name, heading: v.heading, terms: v.terms, showUpi: !!v.showUpi, showBank: !!v.showBank } : null;
    })(),
    subtotalPaise: p(inv.subtotal),
    tax: { cgstPaise: p(inv.cgst), sgstPaise: p(inv.sgst), igstPaise: p(inv.igst), cessPaise: p(inv.cess) },
    tcsPaise: p(inv.tcs),
    shippingChargePaise: p(inv.shipping_charge),
    adjustmentPaise: p(inv.adjustment),
    adjustmentLabel: inv.adjustment_label,
    roundOffPaise: p(inv.round_off),
    /** Under reverse charge (the buyer pays the GST), and a bill of supply (migration 124). */
    reverseCharge: Number(inv.reverse_charge ?? 0) === 1,
    billOfSupply: Number(inv.bill_of_supply ?? 0) === 1,
    /** Sold through an e-commerce operator (migration 133). */
    eco: inv.eco_gstin ? { gstin: inv.eco_gstin, section: (inv.eco_section ?? '52') as '52' | '9_5' } : null,
    totalPaise: p(inv.total),
    amountPaidPaise: p(inv.amount_paid),
    balancePaise: p(inv.total) - p(inv.amount_paid),
    createdAt: inv.created_at,
    lines: lines.map((l) => ({
      id: asId(l.id),
      itemId: l.item_id ? asId(l.item_id) : null,
      description: l.description?.trim() || l.item_name || null,
      itemName: l.item_name ?? null,
      hsnSac: l.hsn_sac,
      qty: Number(l.qty),
      uqc: l.uqc,
      ratePaise: p(l.rate),
      discountPct: Number(l.discount_pct),
      gstRatePct: Number(l.gst_rate_pct),
      taxablePaise: p(l.taxable),
      cgstPaise: p(l.cgst),
      sgstPaise: p(l.sgst),
      igstPaise: p(l.igst),
      cessPaise: p(l.cess),
      totalPaise: p(l.line_total),
    })),
    einvoice: mark
      ? {
          status: mark.status,
          irn: mark.irn,
          ackNo: mark.ack_no,
          ackDate: mark.ack_date,
          // Printable only while the IRN stands. A cancelled one must never
          // reach paper looking as if it were still valid.
          signedQr: mark.status === 'submitted' ? mark.signed_qr_payload : null,
          environment: environmentOf(mark.provider ?? 'fake'),
          cancelledAt: mark.cancelled_at,
          cancelUntil: mark.status === 'submitted' ? irnCancelOpenUntil(mark.ack_date ?? mark.updated_at) : null,
          errorMessage: mark.status === 'failed' ? mark.error_message : null,
          cancelReason: mark.cancel_reason,
          retry,
        }
      : { status: 'not_applicable', irn: null },
    edit,
    payments: payments.map((pay) => ({
      id: asId(pay.id),
      number: pay.number,
      date: pay.payment_date,
      mode: pay.mode,
      amountPaise: p(pay.amount),
    })),
    // The proof: what this document did to the books.
    journalEntryId: inv.journal_entry_id ? asId(inv.journal_entry_id) : null,
    journalLines: entry.map((l) => ({
      lineNo: l.line_no,
      accountCode: l.code,
      accountName: l.name,
      debitPaise: p(l.debit),
      creditPaise: p(l.credit),
      description: l.description,
    })),
  };
}
