import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, badRequest } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { getPolicies, setPolicies } from '@/lib/server/services/org-settings';

// The book's own policies: which parts of the app it uses, and how firmly the
// credit-limit, stock and cash rules are applied. See org-settings.ts.

// Read by everyone signed in: the menus need the feature switches.
//
// Two of them are not switches of their own but follow the book's statutory
// settings (Settings → Statutory): GSTR-7 shows only for a GST TDS deductor
// (CGST Act s.51) and GSTR-8 only for an e-commerce operator (s.52). They are
// sent as plain false when off, because the menu takes a missing key as on.
export const GET = route(async ({ orgId }) => {
  const [policies, roles] = await Promise.all([
    getPolicies(db, orgId),
    db.selectFrom('organizations').select(['gst_tds_deductor', 'gst_eco_operator']).where('id', '=', orgId).executeTakeFirst(),
  ]);
  return { ...policies, features: { ...policies.features, gstTds: !!roles?.gst_tds_deductor, gstEco: !!roles?.gst_eco_operator } };
});

const Enforcement = z.enum(['off', 'warn', 'block']);
const Input = z.object({
  features: z.object({
    inventory: z.boolean(), fixedAssets: z.boolean(), tdsTcs: z.boolean(), ewayBills: z.boolean(),
    approvals: z.boolean(), tally: z.boolean(), analytics: z.boolean(), payroll: z.boolean(),
    gst: z.boolean(), multiCurrency: z.boolean(), costCentres: z.boolean(),
  }).partial().optional(),
  creditLimit: Enforcement.optional(),
  negativeStock: Enforcement.optional(),
  cashLimits: Enforcement.optional(),
  negativeCash: Enforcement.optional(),
  sessionIdleMinutes: z.number().int().min(0).max(1440).optional(),
  msmeBankRatePct: z.number().gt(0).lt(20).optional(),
  overdueInterestPct: z.number().min(0).max(60).optional(),
  overdueGraceDays: z.number().int().min(0).max(365).optional(),
  stockValuation: z.enum(['average', 'fifo']).optional(),
  requireMfa: z.enum(['off', 'admins', 'everyone']).optional(),
  recovery: z.object({ rpoHours: z.number().int().min(1).max(168).optional(), rtoMinutes: z.number().int().min(5).max(10_080).optional() }).optional(),
  reminders: z.object({
    enabled: z.boolean().optional(),
    stages: z.array(z.number().int().min(-30).max(180)).max(8).optional(),
    channel: z.enum(['whatsapp', 'email', 'sms']).optional(),
  }).optional(),
  signIn: z.object({
    allowedIps: z.array(z.string().max(50)).max(50).optional(),
    adminsAnywhere: z.boolean().optional(),
    maxSessions: z.number().int().min(0).max(20).optional(),
    alertNewDevice: z.boolean().optional(),
  }).optional(),
  controls: z.object({
    changeReasons: z.boolean(),
    segregation: Enforcement,
    autoIrn: z.boolean(),
    creditHoldDays: z.number().int().min(0).max(365),
    creditHold: Enforcement,
    billsDueDays: z.number().int().min(0).max(60),
    concentrationPct: z.number().min(5).max(100),
    escalateAfterDays: z.number().int().min(1).max(60),
    autoDepreciation: z.boolean(),
    timesheetApproval: z.boolean(),
    adminApprovalUndo: z.boolean(),
    adminApprovalInvoiceEdit: z.boolean(),
  }).partial().optional(),
  hsn: z.object({ digits: z.union([z.literal(4), z.literal(6), z.literal(8)]) }).optional(),
  barcode: z.object({ enabled: z.boolean(), field: z.enum(['any', 'sku', 'upc', 'ean', 'isbn', 'mpn']) }).partial().optional(),
  password: z.object({
    minLength: z.number().int().min(8).max(64),
    expiryDays: z.number().int().min(0).max(365),
    history: z.number().int().min(0).max(24),
  }).partial().optional(),
});

export const PUT = route(
  async ({ orgId, user, req }) => {
    const input = await body(req, Input);
    // Requiring it of others while not using it oneself would lock the admin
    // out of everything but the setup page on their next click.
    if (input.requireMfa && input.requireMfa !== 'off') {
      const me = await db.selectFrom('users').select('mfa_enabled_at').where('id', '=', user.userId).executeTakeFirstOrThrow();
      if (!me.mfa_enabled_at) throw badRequest('Turn on two-step sign-in for yourself first (Settings → Sign-ins).');
    }
    return transaction(async (trx) => {
      const before = await getPolicies(trx, orgId);
      const after = await setPolicies(trx, orgId, user.userId, input as never);
      await logAudit({
        trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'update',
        targetType: 'organization', targetId: orgId, targetLabel: 'Policies',
        detail: `Policies changed: ${Object.keys(input).join(', ')}`, payload: { changes: { before, after } }, ...auditMeta(req),
      });
      return after;
    });
  },
  { permission: { module: 'settings', action: 'edit' } },
);
