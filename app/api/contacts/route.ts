import { z } from 'zod';
import { sql } from 'kysely';
import { db, transaction } from '@/lib/server/db';
import { route, body, query, asId, badRequest, conflict, forbidden } from '@/lib/server/http';
import { hasPermission } from '@/lib/rbac';
import { toPaiseFromSql } from '@/lib/server/money-sql';
import { seal } from '@/lib/server/crypto/fields';
import { bankNumberFor } from '@/lib/server/bank-mask';
import { parseSections } from '@/lib/tax/tds';
import { assertFresh } from '@/lib/server/concurrency';
import { logAudit, auditMeta, snapshot, changesBetween, describeChanges } from '@/lib/server/audit';
import { ZOHO_COLUMNS, zohoFields } from '@/lib/server/services/contact-fields';
import { outstandingBeyondDocuments } from '@/lib/server/services/party-outstanding';
import { stockPosition } from '@/lib/server/reports/stock';
import { addOpeningDocument, booksStartDate } from '@/lib/server/services/opening-balances';
import { ownedBy } from '@/lib/server/own-records';
import { ContactInput, CreateInput, checkGstin, duplicates, sectionsOf, toRow } from '@/lib/server/contact-input';

const ListQuery = z.object({
  kind: z.enum(['customer', 'vendor', 'both', 'all']).optional(),
  search: z.string().optional(),
  /** Include archived rows. Off by default — an archive is meant to hide. */
  archived: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  offset: z.coerce.number().int().min(0).default(0),
});

/**
 * The contact list, with each party's outstanding balance.
 *
 * The balance is aggregated in SQL rather than derived on the client. A
 * customer list is one of the screens people leave open all day, and shipping
 * every invoice to the browser so it can add them up does not scale past the
 * first few hundred.
 */
export const GET = route(
  async ({ orgId, req, role }) => {
    const q = query(req, ListQuery);

    let base = db.selectFrom('contacts').where('org_id', '=', orgId);
    if (!q.archived) base = base.where('is_archived', '=', 0);
    if (q.kind && q.kind !== 'all') {
      // A contact marked "both" is a customer *and* a vendor, so it belongs in
      // either list. Filtering on equality alone would hide it from both.
      base = q.kind === 'both'
        ? base.where('kind', '=', 'both')
        : base.where('kind', 'in', [q.kind, 'both']);
    }
    if (q.search) {
      const term = `%${q.search}%`;
      base = base.where((eb) =>
        eb.or([
          eb('display_name', 'like', term),
          eb('gstin', 'like', term),
          eb('email', 'like', term),
          eb('phone', 'like', term),
        ]),
      );
    }

    const rows = await base
      .select([
        'id', 'kind', 'display_name', 'legal_name', 'gstin', 'pan', 'gst_treatment', 'state_code',
        'email', 'phone', 'payment_terms', 'credit_limit', 'owner_user_id', 'is_msme', 'msme_udyam_no',
        'msme_category', 'msme_activity', 'msme_agreement_days', 'bank_account_name', 'bank_account_no', 'bank_ifsc', 'bank_name', 'currency', 'price_list_id',
        'tds_applicable', 'tds_section', 'billing_address', 'shipping_address', 'notes', 'is_archived', 'updated_at', 'bill_wise',
        'constitution', 'gst_status', 'gst_registered_on', 'cin', 'incorporated_on', 'country', 'supplies',
        'contact_type', 'salutation', 'first_name', 'last_name', 'mobile', 'language', 'website', 'twitter', 'facebook', 'skype',
        'department', 'designation', 'tax_preference', 'tax_exemption_reason', 'created_at', 'opening_balance',
        'billing_attention', 'billing_street2', 'billing_city', 'billing_state', 'billing_pincode', 'billing_country', 'billing_phone', 'billing_fax',
        'shipping_attention', 'shipping_street2', 'shipping_city', 'shipping_state', 'shipping_pincode', 'shipping_country', 'shipping_phone', 'shipping_fax',
        'business_legal_name', 'business_trade_name', 'linked_contact_id',
      ])
      .orderBy('display_name')
      .limit(q.limit)
      .offset(q.offset)
      .execute();

    const ids = rows.map((r) => r.id);

    // Receivable and payable per party, straight off the documents. Drafts and
    // voids are excluded: neither is a debt.
    const [receivable, payable] = ids.length
      ? await Promise.all([
          db
            .selectFrom('invoices')
            .select([
              'customer_id as id',
              sql<string>`COALESCE(SUM(total - amount_paid), 0)`.as('due'),
              sql<string>`COUNT(*)`.as('n'),
            ])
            .where('org_id', '=', orgId)
            .where('customer_id', 'in', ids)
            .where('status', 'not in', ['draft', 'void'])
            .groupBy('customer_id')
            .execute(),
          // What this person owes on the bills they recorded, when they see only their own (own-records.ts).
          ownedBy(db
            .selectFrom('bills')
            .select([
              'vendor_id as id',
              sql<string>`COALESCE(SUM(total - amount_paid), 0)`.as('due'),
              sql<string>`COUNT(*)`.as('n'),
            ]), 'created_by_user_id')
            .where('org_id', '=', orgId)
            .where('vendor_id', 'in', ids)
            .where('status', 'not in', ['draft', 'void'])
            .groupBy('vendor_id')
            .execute(),
        ])
      : [[], []];

    const arBy = new Map(receivable.map((r) => [r.id, r]));
    const apBy = new Map(payable.map((r) => [r.id, r]));

    // Zoho's "Unused Credits": money a party has paid or been credited that no
    // document has taken yet (an advance, a credit note or vendor credit still
    // open). Overdue: an issued invoice or bill past its due date and unpaid.
    // Portal: a customer's portal link that is neither revoked nor expired.
    const today = new Date().toISOString().slice(0, 10);
    const [unusedPay, unusedCn, unusedVc, overdueAr, overdueAp, portal] = ids.length
      ? await Promise.all([
          // Each figure from the person's own documents when they see only their own (own-records.ts).
          ownedBy(db.selectFrom('payments').select(['contact_id as id', 'kind', sql<string>`COALESCE(SUM(unapplied_amount), 0)`.as('amt')]), 'created_by_user_id')
            .where('org_id', '=', orgId).where('contact_id', 'in', ids).where('status', '<>', 'void').groupBy(['contact_id', 'kind']).execute(),
          db.selectFrom('credit_notes').select(['customer_id as id', sql<string>`COALESCE(SUM(total - applied_amount), 0)`.as('amt')])
            .where('org_id', '=', orgId).where('customer_id', 'in', ids).where('status', '=', 'open').groupBy('customer_id').execute(),
          ownedBy(db.selectFrom('vendor_credits').select(['vendor_id as id', sql<string>`COALESCE(SUM(total - applied_amount), 0)`.as('amt')]), 'created_by_user_id')
            .where('org_id', '=', orgId).where('vendor_id', 'in', ids).where('status', '=', 'open').groupBy('vendor_id').execute(),
          db.selectFrom('invoices').select('customer_id as id').distinct()
            .where('org_id', '=', orgId).where('customer_id', 'in', ids).where('status', 'not in', ['draft', 'void'])
            .where('due_date', '<', today).where(sql<boolean>`total > amount_paid`).execute(),
          ownedBy(db.selectFrom('bills').select('vendor_id as id').distinct(), 'created_by_user_id')
            .where('org_id', '=', orgId).where('vendor_id', 'in', ids).where('status', 'not in', ['draft', 'void'])
            .where('due_date', '<', today).where(sql<boolean>`total > amount_paid`).execute(),
          db.selectFrom('portal_access').select('contact_id as id').distinct()
            .where('org_id', '=', orgId).where('contact_id', 'in', ids).where('side', '=', 'customer')
            .where('revoked_at', 'is', null).where('expires_at', '>', new Date()).execute(),
        ])
      : [[], [], [], [], [], []];
    const payUnused = new Map(unusedPay.map((r) => [`${r.id}:${r.kind}`, toPaiseFromSql(r.amt)]));
    const cnUnused = new Map(unusedCn.map((r) => [r.id, toPaiseFromSql(r.amt)]));
    const vcUnused = new Map(unusedVc.map((r) => [r.id, toPaiseFromSql(r.amt)]));
    const overdueC = new Set(overdueAr.map((r) => r.id));
    const overdueV = new Set(overdueAp.map((r) => r.id));
    const portalOn = new Set(portal.map((r) => r.id));
    // Zoho's "Duplicate Customers": the same GSTIN, the same PAN, or the same name in letters and digits.
    const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const count = (vals: (string | null)[]) => vals.reduce((m, v) => (v ? m.set(v, (m.get(v) ?? 0) + 1) : m), new Map<string, number>());
    const byGstin = count(rows.map((r) => r.gstin));
    const byPan = count(rows.map((r) => r.pan));
    const byName = count(rows.map((r) => key(r.display_name)));
    const duplicate = (r: (typeof rows)[number]) => (r.gstin && byGstin.get(r.gstin)! > 1) || (r.pan && byPan.get(r.pan)! > 1) || byName.get(key(r.display_name))! > 1;
    // Opening bills and journals (a Tally import's vouchers among them) owe too.
    const beyond = await outstandingBeyondDocuments(db, orgId, ids);
    // Zoho's "Vendors - Reorder Items": a vendor that is the preferred vendor of
    // an item at or below its reorder level. Worked out for a vendor list only.
    const reorderVendors = new Set<number>();
    if (q.kind === 'vendor' && ids.length) {
      const watched = await db.selectFrom('items').select(['id', 'preferred_vendor_id', 'reorder_level'])
        .where('org_id', '=', orgId).where('preferred_vendor_id', 'in', ids).where('reorder_level', 'is not', null).where('is_archived', '=', 0).execute();
      if (watched.length) {
        const position = await stockPosition(db, orgId, new Date().toISOString().slice(0, 10));
        const qty = new Map(position.lines.map((l) => [l.itemId, l.qty]));
        for (const w of watched) if ((qty.get(String(w.id)) ?? 0) <= Number(w.reorder_level)) reorderVendors.add(Number(w.preferred_vendor_id));
      }
    }

    return {
      contacts: rows.map((c) => ({
        id: asId(c.id),
        kind: c.kind,
        displayName: c.display_name,
        legalName: c.legal_name,
        gstin: c.gstin,
        pan: c.pan,
        gstTreatment: c.gst_treatment,
        stateCode: c.state_code,
        email: c.email,
        phone: c.phone,
        paymentTerms: c.payment_terms,
        creditLimitPaise: toPaiseFromSql(c.credit_limit),
        ownerUserId: c.owner_user_id ? asId(c.owner_user_id) : null,
        billWise: !!c.bill_wise,
        isMsme: !!c.is_msme,
        msmeUdyamNo: c.msme_udyam_no,
        msmeCategory: c.msme_category,
        msmeActivity: c.msme_activity,
        msmeAgreementDays: c.msme_agreement_days,
        bankAccountName: c.bank_account_name,
        bankAccountNo: bankNumberFor(role, c.bank_account_no),
        bankIfsc: c.bank_ifsc,
        updatedAt: new Date(c.updated_at).toISOString(),
        currency: c.currency,
        priceListId: c.price_list_id ? String(c.price_list_id) : null,
        bankName: c.bank_name,
        tdsApplicable: !!c.tds_applicable,
        // The first is the default a bill takes; a contact may have several.
        tdsSection: parseSections(c.tds_section)[0] ?? null,
        tdsSections: parseSections(c.tds_section),
        constitution: c.constitution,
        gstStatus: c.gst_status,
        gstRegisteredOn: c.gst_registered_on ? String(c.gst_registered_on).slice(0, 10) : null,
        cin: c.cin,
        incorporatedOn: c.incorporated_on ? String(c.incorporated_on).slice(0, 10) : null,
        country: c.country,
        supplies: c.supplies,
        billingAddress: c.billing_address,
        shippingAddress: c.shipping_address,
        notes: c.notes,
        isArchived: !!c.is_archived,
        receivablePaise: toPaiseFromSql(arBy.get(c.id)?.due ?? '0') + (beyond.get(c.id)?.receivablePaise ?? 0),
        payablePaise: toPaiseFromSql(apBy.get(c.id)?.due ?? '0') + (beyond.get(c.id)?.payablePaise ?? 0),
        invoiceCount: Number(arBy.get(c.id)?.n ?? 0),
        billCount: Number(apBy.get(c.id)?.n ?? 0),
        unusedCreditsPaise: (payUnused.get(`${c.id}:received`) ?? 0) + (cnUnused.get(c.id) ?? 0),
        vendorUnusedCreditsPaise: (payUnused.get(`${c.id}:made`) ?? 0) + (vcUnused.get(c.id) ?? 0),
        overdue: overdueC.has(c.id),
        vendorOverdue: overdueV.has(c.id),
        reorder: reorderVendors.has(c.id),
        portalEnabled: portalOn.has(c.id),
        duplicate: duplicate(c),
        createdAt: new Date(c.created_at).toISOString(),
        openingBalancePaise: toPaiseFromSql(c.opening_balance),
        ...zohoFields(c),
        linkedContactId: c.linked_contact_id ? asId(c.linked_contact_id) : null,
      })),
    };
  },
  { permission: { module: 'sales', action: 'view' } },
);

/** The day before a yyyy-mm-dd date. */
function dayBefore(d: string) {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
}
const UpdateInput = ContactInput.partial().extend({
  id: z.string(),
  isArchived: z.boolean().optional(),
  /** The record's updatedAt as it was read: the edit is refused if it has changed since. */
  expectedUpdatedAt: z.string().optional(),
});


export const POST = route(
  async ({ orgId, user, branchId, req }) => {
    const input = await body(req, CreateInput);
    checkGstin(input);
    const warnings = await duplicates(orgId, input);

    const id = await transaction(async (trx) => {
      const inserted = await trx
        .insertInto('contacts')
        .values({ org_id: orgId, ...toRow(input) })
        .executeTakeFirstOrThrow();
      const id = Number(inserted.insertId);
      if (input.openingBalancePaise) {
        const before = dayBefore((await booksStartDate(trx, orgId)).date);
        await addOpeningDocument(trx, orgId, user.userId, {
          branchId, contactId: id, kind: input.kind === 'vendor' ? 'payable' : 'receivable', refNo: 'Opening Balance',
          docDate: before, dueDate: before, amountPaise: input.openingBalancePaise, notes: 'Entered with the contact',
        });
      }
      return id;
    });
    await logAudit({
      orgId,
      actorUserId: user.userId,
      actorName: user.name,
      action: 'create',
      targetType: 'contact',
      targetId: id,
      targetLabel: input.displayName,
      detail: `Added ${input.kind} ${input.displayName}`,
      ...auditMeta(req),
    });

    return { id: asId(id), displayName: input.displayName, warnings };
  },
  { permission: { module: 'sales', action: 'create' } },
);

export const PATCH = route(
  async ({ orgId, user, req }) => {
    const input = await body(req, UpdateInput);
    const id = Number(input.id);

    const existing = await db
      .selectFrom('contacts')
      .select(['id', 'display_name', 'gstin', 'pan', 'state_code', 'gst_treatment', 'country'])
      .where('id', '=', id)
      .where('org_id', '=', orgId)
      .executeTakeFirst();
    if (!existing) throw badRequest('That contact does not exist.');

    // Validate the merged shape, not the patch: a partial update that changes
    // only the state code still has to agree with the GSTIN already on file.
    // A GSTIN or PAN sent empty is being cleared, not left as it was.
    const merged = <T>(sent: T | null | undefined, kept: T | null) => (sent === undefined ? kept : sent) ?? undefined;
    checkGstin({
      gstin: merged(input.gstin, existing.gstin),
      stateCode: input.stateCode ?? existing.state_code,
      gstTreatment: (input.gstTreatment ?? existing.gst_treatment) as never,
      pan: merged(input.pan, existing.pan),
      country: merged(input.country, existing.country),
      // Only what the edit sends: a number already on file is left as it was.
      email: input.email, phone: input.phone, mobile: input.mobile,
      billingPincode: input.billingPincode, shippingPincode: input.shippingPincode,
    });
    // Only what the edit changes is checked against the others: the party
    // already on file is not its own duplicate.
    const warnings = await duplicates(orgId, {
      gstin: input.gstin && input.gstin !== existing.gstin ? input.gstin : null,
      pan: input.pan && input.pan !== existing.pan ? input.pan : null,
      displayName: input.displayName && input.displayName !== existing.display_name ? input.displayName : undefined,
    }, id);

    const patch: Record<string, unknown> = {};
    const set = <K extends string>(col: K, v: unknown) => {
      if (v !== undefined) patch[col] = v;
    };
    set('kind', input.kind);
    set('display_name', input.displayName);
    set('legal_name', input.legalName);
    set('gstin', input.gstin);
    set('pan', input.pan);
    set('gst_treatment', input.gstTreatment);
    set('state_code', input.stateCode);
    set('email', input.email);
    set('phone', input.phone);
    set('payment_terms', input.paymentTerms);
    set('credit_limit', input.creditLimitPaise === undefined ? undefined : (input.creditLimitPaise / 100).toFixed(4));
    set('bill_wise', input.billWise === undefined ? undefined : input.billWise ? 1 : 0);
    set('is_msme', input.isMsme === undefined ? undefined : input.isMsme ? 1 : 0);
    set('msme_udyam_no', input.msmeUdyamNo);
    set('msme_category', input.msmeCategory);
    set('msme_activity', input.msmeActivity);
    set('msme_agreement_days', input.msmeAgreementDays);
    set('bank_account_name', input.bankAccountName);
    set('bank_account_no', input.bankAccountNo === undefined ? undefined : seal(input.bankAccountNo));
    set('bank_ifsc', input.bankIfsc);
    set('bank_name', input.bankName);
    set('currency', input.currency);
    set('price_list_id', input.priceListId);
    const sections = sectionsOf(input);
    set('tds_applicable', sections === undefined ? undefined : sections ? 1 : 0);
    set('tds_section', sections);
    set('constitution', input.constitution);
    set('gst_status', input.gstStatus);
    set('gst_registered_on', input.gstRegisteredOn);
    set('cin', input.cin);
    set('incorporated_on', input.incorporatedOn);
    set('country', input.country);
    set('supplies', input.supplies);
    set('billing_address', input.billingAddress);
    set('shipping_address', input.shippingAddress);
    set('notes', input.notes);
    set('owner_user_id', input.ownerUserId);
    set('is_archived', input.isArchived === undefined ? undefined : input.isArchived ? 1 : 0);
    for (const [k, col] of Object.entries(ZOHO_COLUMNS)) set(col, (input as Record<string, unknown>)[k]);

    if (input.isArchived) {
      // Archiving a party with money outstanding hides a debt somebody still
      // has to chase or settle. The row stays; the archive is refused.
      const [ar, ap] = await Promise.all([
        db.selectFrom('invoices')
          .select(sql<string>`COALESCE(SUM(total - amount_paid), 0)`.as('due'))
          .where('org_id', '=', orgId).where('customer_id', '=', id)
          .where('status', 'not in', ['draft', 'void']).executeTakeFirst(),
        db.selectFrom('bills')
          .select(sql<string>`COALESCE(SUM(total - amount_paid), 0)`.as('due'))
          .where('org_id', '=', orgId).where('vendor_id', '=', id)
          .where('status', 'not in', ['draft', 'void']).executeTakeFirst(),
      ]);
      const open = toPaiseFromSql(ar?.due ?? '0') + toPaiseFromSql(ap?.due ?? '0');
      if (open > 0) {
        throw conflict(
          `${existing.display_name} still has an open balance. Settle or write it off before archiving.`,
        );
      }
    }

    await assertFresh(db, 'contacts', orgId, id, input.expectedUpdatedAt, existing.display_name);
    const before = await snapshot(db, 'contacts', orgId, id, Object.keys(patch));
    if (Object.keys(patch).length) {
      await db.updateTable('contacts').set(patch).where('id', '=', id).where('org_id', '=', orgId).execute();
    }
    const changes = changesBetween(before, patch);

    await logAudit({
      orgId,
      actorUserId: user.userId,
      actorName: user.name,
      action: 'update',
      targetType: 'contact',
      targetId: id,
      targetLabel: existing.display_name,
      detail: `${input.isArchived ? 'Archived' : 'Updated'} ${existing.display_name}: ${describeChanges(changes)}`,
      payload: { changes },
      ...auditMeta(req),
    });

    return { id: asId(id), warnings };
  },
  { permission: { module: 'sales', action: 'edit' } },
);

/**
 * Delete a customer or vendor that was never used, as Zoho's "Delete" does.
 * Its own contact persons, extra addresses and portal links go with it; any
 * document, payment, journal line or other record that names it keeps it, and
 * the answer says to mark it inactive instead.
 */
export const DELETE = route(
  async ({ orgId, user, role, req }) => {
    const { id: raw } = query(req, z.object({ id: z.string() }));
    const id = Number(raw);
    const existing = await db.selectFrom('contacts').select(['id', 'display_name', 'kind'])
      .where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
    if (!existing) throw badRequest('That contact does not exist.');
    const needs = existing.kind === 'both' ? ['sales', 'purchases'] : [existing.kind === 'vendor' ? 'purchases' : 'sales'];
    if (!needs.every((m) => hasPermission(role, m, 'void'))) throw forbidden('You cannot delete this contact.');
    const posted = await db.selectFrom('journal_lines').select(sql<string>`COUNT(*)`.as('n'))
      .where('org_id', '=', orgId).where('contact_id', '=', id).executeTakeFirst();
    if (Number(posted?.n ?? 0) > 0) {
      throw conflict(`${existing.display_name} has entries in the books, so it cannot be deleted. Mark it as inactive instead.`);
    }
    try {
      await transaction(async (trx) => {
        await trx.deleteFrom('contact_persons').where('org_id', '=', orgId).where('contact_id', '=', id).execute();
        await trx.deleteFrom('contact_addresses').where('org_id', '=', orgId).where('contact_id', '=', id).execute();
        await trx.deleteFrom('portal_access').where('org_id', '=', orgId).where('contact_id', '=', id).execute();
        await trx.deleteFrom('contacts').where('id', '=', id).where('org_id', '=', orgId).execute();
        await logAudit({
          trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'void', targetType: 'contact', targetId: id,
          targetLabel: existing.display_name, detail: `Deleted unused ${existing.kind} ${existing.display_name}`, ...auditMeta(req),
        });
      });
    } catch (e) {
      // A document, payment or other record still names it (a foreign key refused the delete).
      if ((e as { code?: string }).code === 'ER_ROW_IS_REFERENCED_2') {
        throw conflict(`${existing.display_name} is still used on documents or other records, so it cannot be deleted. Mark it as inactive instead.`);
      }
      throw e;
    }
    return { id: asId(id) };
  },
  { permission: { module: 'sales', action: 'view' } },
);
