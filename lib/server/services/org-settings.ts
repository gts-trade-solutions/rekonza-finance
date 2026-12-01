import 'server-only';
import { isHsnDigits, type HsnDigits } from '../../tax/hsn';
import { DEFAULT_BARCODE, isBarcodeField, type BarcodeSetting } from '../../barcode';

// ─────────────────────────────────────────────────────────────────────────────
// A book's own policies.
//
// Some rules are the law and apply to everyone. Others are a business's own
// choice: whether a sale that takes a customer past their credit limit is
// stopped or only flagged, whether stock may go below zero, whether a cash
// receipt over the section 269ST limit is refused or warned about, and which
// parts of the app it uses at all. Those live here, in the settings table,
// with defaults that are safe for a business that has not chosen.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import { badRequest } from '../http';
import { isAddressRule } from '../auth/ip-rules';

export type Enforcement = 'off' | 'warn' | 'block';

export interface OrgPolicies {
  /** Parts of the app this book uses. Switched off, they leave the menus. */
  features: {
    inventory: boolean;
    fixedAssets: boolean;
    tdsTcs: boolean;
    ewayBills: boolean;
    approvals: boolean;
    tally: boolean;
    analytics: boolean;
    payroll: boolean;
    /** GST returns, e-invoices and e-way bills: off for a business not registered under GST. */
    gst: boolean;
    multiCurrency: boolean;
    costCentres: boolean;
  };
  /** An invoice taking a customer past their credit limit. */
  creditLimit: Enforcement;
  /** An issue that would take an item's stock below zero. */
  negativeStock: Enforcement;
  /** Cash over the limits of sections 269ST and 40A(3). */
  cashLimits: Enforcement;
  /** A payment, expense or transfer that would take a cash account (Cash in Hand, petty cash) below nil. */
  negativeCash: Enforcement;
  /** Sign a user out after this many minutes without a request. 0 keeps the session's own lifetime. */
  sessionIdleMinutes: number;
  /** Who must sign in with a code from an authenticator app as well as the password. */
  requireMfa: 'off' | 'admins' | 'everyone';
  /** The RBI bank rate: interest to MSME suppliers paid late is three times it (MSMED Act s.16). */
  msmeBankRatePct: number;
  /** Interest charged to customers on overdue invoices, a year, and the days allowed before it starts. */
  overdueInterestPct: number;
  overdueGraceDays: number;
  /** How closing stock is valued: weighted average for the year, or first in, first out (AS 2 allows either). */
  stockValuation: 'average' | 'fifo';
  /** Where from and how many: see auth/sign-in-rules.ts. */
  signIn: { allowedIps: string[]; adminsAnywhere: boolean; maxSessions: number; alertNewDevice: boolean };
  /** Payment reminders: on or off, on which days from the due date, and how they go. See services/reminders.ts. */
  reminders: { enabled: boolean; stages: number[]; channel: 'whatsapp' | 'email' | 'sms' };
  /**
   * Disaster recovery: the most work a disaster may cost (hours since the last
   * backup) and the longest a restore may take (minutes). Measured against the
   * backups and restore drills under Settings → Backups.
   */
  recovery: { rpoHours: number; rtoMinutes: number };
  /** Internal controls an auditor looks for: see services/exceptions.ts and the Controls page. */
  controls: {
    /** Ask why whenever a record is changed or removed, and keep the answer in the audit trail. */
    changeReasons: boolean;
    /** Paying a bill you entered or approved: whoever makes, approves and pays should be different people. */
    segregation: Enforcement;
    /** Send an invoice for its IRN as soon as it is issued, instead of waiting for someone to press Register. */
    autoIrn: boolean;
    /** Invoicing a customer who has something this many days past due; 0 never stops it. */
    creditHoldDays: number;
    creditHold: Enforcement;
    /** Bills falling due within this many days are raised for whoever pays them. */
    billsDueDays: number;
    /** A customer owing more than this share of all receivables is raised as a concentration risk. */
    concentrationPct: number;
    /** Days an exception may sit past its date before it goes to the admins. */
    escalateAfterDays: number;
    /** Post each month's depreciation by itself when the month ends. */
    autoDepreciation: boolean;
    /** Time logged waits for someone else to approve it before it can be billed (services/projects.ts). */
    timesheetApproval: boolean;
    /**
     * Reversing, voiding, deleting or uncategorising posted work by anyone who is
     * not an admin waits for an admin's Approve (services/admin-requests.ts).
     */
    adminApprovalUndo: boolean;
    /** Changing a saved invoice by anyone who is not an admin waits for an admin's Approve. */
    adminApprovalInvoiceEdit: boolean;
  };
  /** Passwords: how long, how often changed, and how many old ones may not come back. */
  password: { minLength: number; expiryDays: number; history: number };
  /**
   * Stock in the ledger. Periodic, as Tally does it: purchases are expensed and
   * stock on hand is worked out for the statements. Perpetual: every sale
   * posts its cost and every purchase of stock goes to the Inventory account,
   * from `from` on. Changed only through services/stock-ledger.ts, which posts
   * the stock already on hand into the ledger when it switches.
   */
  stockAccounting: { method: 'periodic' | 'perpetual'; from: string | null };
  /**
   * HSN and SAC, as Zoho's Settings → Items asks: the least digits every code
   * on an item or invoice must have (4 up to ₹5 crore turnover, 6 above; 8 may
   * always be given). Any properly formed code of that length is accepted.
   */
  hsn: { digits: HsnDigits };
  /**
   * Barcode scanning, beside HSN in Settings → Items: whether invoices, bills
   * and orders offer "Scan Item", and which of the item's codes a scan reads
   * (lib/barcode.ts). On, reading any code, until the business says otherwise.
   */
  barcode: BarcodeSetting;
}

export const DEFAULT_CONTROLS: OrgPolicies['controls'] = {
  changeReasons: false,
  segregation: 'warn',
  autoIrn: true,
  creditHoldDays: 90,
  creditHold: 'warn',
  billsDueDays: 7,
  concentrationPct: 25,
  escalateAfterDays: 3,
  autoDepreciation: false,
  timesheetApproval: false,
  // On from the start (the client, 2026-11-28): only people who are not admins are asked,
  // so a book with one admin and nobody else never sees it.
  adminApprovalUndo: true,
  adminApprovalInvoiceEdit: true,
};

export const DEFAULT_POLICIES: OrgPolicies = {
  features: { inventory: true, fixedAssets: true, tdsTcs: true, ewayBills: true, approvals: true, tally: true, analytics: true, payroll: true, gst: true, multiCurrency: true, costCentres: true },
  creditLimit: 'warn',
  negativeStock: 'warn',
  cashLimits: 'warn',
  negativeCash: 'warn',
  sessionIdleMinutes: 0,
  requireMfa: 'off',
  msmeBankRatePct: 5.5,
  overdueInterestPct: 18,
  overdueGraceDays: 0,
  stockValuation: 'average',
  signIn: { allowedIps: [], adminsAnywhere: true, maxSessions: 0, alertNewDevice: true },
  reminders: { enabled: false, stages: [-3, 0, 15, 30, 60, 90], channel: 'whatsapp' },
  recovery: { rpoHours: 24, rtoMinutes: 240 },
  controls: DEFAULT_CONTROLS,
  password: { minLength: 8, expiryDays: 0, history: 0 },
  stockAccounting: { method: 'periodic', from: null },
  hsn: { digits: 4 },
  barcode: DEFAULT_BARCODE,
};

// The driver hands JSON columns back already parsed, so a stored "block" arrives
// as the bare string block; a driver that does not parse them sends the text.
function parsed(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

const SCOPE = 'policy';
// stockAccounting is not here: switching it posts stock into the ledger, so only
// services/stock-ledger.ts writes it.
const KEYS = ['features', 'creditLimit', 'negativeStock', 'cashLimits', 'negativeCash', 'sessionIdleMinutes', 'requireMfa', 'msmeBankRatePct', 'overdueInterestPct', 'overdueGraceDays', 'stockValuation', 'signIn', 'reminders', 'recovery', 'controls', 'password', 'hsn', 'barcode'] as const;
const ENFORCEMENTS = ['off', 'warn', 'block'];

export async function getPolicies(ex: Executor, orgId: number): Promise<OrgPolicies> {
  const rows = await ex.selectFrom('settings').select(['setting_key', 'value'])
    .where('org_id', '=', orgId).where('scope', '=', SCOPE).execute();
  const out: OrgPolicies = structuredClone(DEFAULT_POLICIES);
  for (const r of rows) {
    const v = parsed(r.value);
    switch (r.setting_key) {
      case 'features': out.features = { ...out.features, ...(v as Partial<OrgPolicies['features']>) }; break;
      case 'creditLimit': case 'negativeStock': case 'cashLimits': case 'negativeCash':
        if (['off', 'warn', 'block'].includes(v as string)) out[r.setting_key] = v as Enforcement;
        break;
      case 'sessionIdleMinutes': out.sessionIdleMinutes = Number(v) || 0; break;
      case 'requireMfa': if (v === 'admins' || v === 'everyone' || v === 'off') out.requireMfa = v; break;
      case 'msmeBankRatePct': out.msmeBankRatePct = Number(v) || DEFAULT_POLICIES.msmeBankRatePct; break;
      case 'overdueInterestPct': out.overdueInterestPct = Number(v) || 0; break;
      case 'overdueGraceDays': out.overdueGraceDays = Number(v) || 0; break;
      case 'stockValuation': if (v === 'fifo' || v === 'average') out.stockValuation = v; break;
      case 'signIn': out.signIn = { ...out.signIn, ...(v as Partial<OrgPolicies['signIn']>) }; break;
      case 'reminders': out.reminders = { ...out.reminders, ...(v as Partial<OrgPolicies['reminders']>) }; break;
      case 'recovery': out.recovery = { ...out.recovery, ...(v as Partial<OrgPolicies['recovery']>) }; break;
      case 'controls': out.controls = { ...out.controls, ...(v as Partial<OrgPolicies['controls']>) }; break;
      case 'password': out.password = { ...out.password, ...(v as Partial<OrgPolicies['password']>) }; break;
      case 'stockAccounting': out.stockAccounting = { ...out.stockAccounting, ...(v as Partial<OrgPolicies['stockAccounting']>) }; break;
      case 'hsn': {
        const d = Number((v as { digits?: unknown } | null)?.digits);
        if (isHsnDigits(d)) out.hsn = { digits: d };
        break;
      }
      case 'barcode': {
        const b = (v ?? {}) as Partial<BarcodeSetting>;
        out.barcode = {
          enabled: typeof b.enabled === 'boolean' ? b.enabled : DEFAULT_BARCODE.enabled,
          field: isBarcodeField(b.field) ? b.field : DEFAULT_BARCODE.field,
        };
        break;
      }
    }
  }
  return out;
}

export async function setPolicies(trx: Trx, orgId: number, userId: number | null, patch: Partial<OrgPolicies>): Promise<OrgPolicies> {
  const current = await getPolicies(trx, orgId);
  for (const key of KEYS) {
    if (patch[key] === undefined) continue;
    let value: unknown = patch[key];
    if (key === 'features') value = { ...current.features, ...(patch.features ?? {}) };
    if (key === 'recovery') {
      const r = { ...current.recovery, ...(patch.recovery ?? {}) };
      if (!(Number.isInteger(r.rpoHours) && r.rpoHours >= 1 && r.rpoHours <= 168)) throw badRequest('The recovery point is 1 to 168 hours.');
      if (!(Number.isInteger(r.rtoMinutes) && r.rtoMinutes >= 5 && r.rtoMinutes <= 7 * 24 * 60)) throw badRequest('The recovery time is 5 minutes to 7 days.');
      value = r;
    }
    if (key === 'reminders') {
      const r = { ...current.reminders, ...(patch.reminders ?? {}) };
      r.stages = [...new Set(r.stages.map(Number))].sort((a, b) => a - b);
      if (r.stages.some((s) => !Number.isInteger(s) || s < -30 || s > 180) || r.stages.length > 8) {
        throw badRequest('Reminder days are whole days from the due date, -30 to 180, at most eight of them.');
      }
      if (!['whatsapp', 'email', 'sms'].includes(r.channel)) throw badRequest('Reminders go by WhatsApp, email or SMS.');
      value = r;
    }
    if (key === 'signIn') {
      const s = { ...current.signIn, ...(patch.signIn ?? {}) };
      s.allowedIps = s.allowedIps.map((r) => r.trim()).filter(Boolean);
      const bad = s.allowedIps.find((r) => !isAddressRule(r));
      if (bad) throw badRequest(`${bad} is not an address or range. Use 203.0.113.7, 203.0.113.0/24 or 192.168.1.*.`);
      if (s.allowedIps.length > 50) throw badRequest('At most fifty addresses or ranges.');
      if (!(Number.isInteger(s.maxSessions) && s.maxSessions >= 0 && s.maxSessions <= 20)) throw badRequest('Sessions a person may keep open: 0 (no limit) to 20.');
      value = s;
    }
    if (key === 'controls') {
      const c = { ...current.controls, ...(patch.controls ?? {}) };
      if (!ENFORCEMENTS.includes(c.segregation) || !ENFORCEMENTS.includes(c.creditHold)) throw badRequest('A control is off, warns or blocks.');
      const whole = (n: number, lo: number, hi: number) => Number.isInteger(n) && n >= lo && n <= hi;
      if (!whole(c.creditHoldDays, 0, 365)) throw badRequest('Credit hold is 0 (never) to 365 days past due.');
      if (!whole(c.billsDueDays, 0, 60)) throw badRequest('Bills are raised 0 to 60 days before they fall due.');
      if (!(c.concentrationPct >= 5 && c.concentrationPct <= 100)) throw badRequest('Customer concentration is a share of receivables, 5 to 100 per cent.');
      if (!whole(c.escalateAfterDays, 1, 60)) throw badRequest('Escalation is 1 to 60 days after an exception falls due.');
      value = c;
    }
    if (key === 'password') {
      const p = { ...current.password, ...(patch.password ?? {}) };
      if (!(Number.isInteger(p.minLength) && p.minLength >= 8 && p.minLength <= 64)) throw badRequest('A password is at least 8 characters; the minimum may go up to 64.');
      if (!(Number.isInteger(p.expiryDays) && p.expiryDays >= 0 && p.expiryDays <= 365)) throw badRequest('Passwords expire after 0 (never) to 365 days.');
      if (!(Number.isInteger(p.history) && p.history >= 0 && p.history <= 24)) throw badRequest('Remember 0 to 24 old passwords.');
      // Passwords set before the book had an expiry rule have no date: their
      // clock starts now, rather than every one of them expiring at once.
      if (p.expiryDays > 0) {
        await trx.updateTable('users').set({ password_changed_at: new Date() })
          .where('org_id', '=', orgId).where('password_changed_at', 'is', null).execute();
      }
      value = p;
    }
    if (key === 'hsn') {
      const d = Number((patch.hsn as { digits?: unknown } | undefined)?.digits);
      if (!isHsnDigits(d)) throw badRequest('HSN codes are printed with 4, 6 or 8 digits.');
      value = { digits: d };
    }
    if (key === 'barcode') {
      const b = { ...current.barcode, ...(patch.barcode ?? {}) };
      if (typeof b.enabled !== 'boolean') throw badRequest('Barcode scanning is on or off.');
      if (!isBarcodeField(b.field)) throw badRequest('A scan reads the SKU, UPC, EAN, ISBN or MPN, or any of them.');
      value = { enabled: b.enabled, field: b.field };
    }
    if (key === 'sessionIdleMinutes') {
      const n = Number(value);
      if (!(Number.isInteger(n) && n >= 0 && n <= 24 * 60)) throw badRequest('Idle sign-out is between 0 (off) and 1440 minutes.');
    }
    if (key === 'requireMfa' && !['off', 'admins', 'everyone'].includes(String(value))) throw badRequest('Require two-step sign-in of nobody, admins or everyone.');
    if (key === 'overdueInterestPct' && !(Number(value) >= 0 && Number(value) <= 60)) throw badRequest('Interest is a yearly percentage between 0 and 60.');
    if (key === 'overdueGraceDays' && !(Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) <= 365)) throw badRequest('Grace days are between 0 and 365.');
    if (key === 'msmeBankRatePct') {
      const n = Number(value);
      if (!(n > 0 && n < 20)) throw badRequest('The bank rate is a percentage, such as 5.5.');
    }
    await trx.insertInto('settings').values({
      org_id: orgId, scope: SCOPE, setting_key: key, value: JSON.stringify(value), updated_by_user_id: userId,
    }).onDuplicateKeyUpdate({ value: JSON.stringify(value), updated_by_user_id: userId }).execute();
  }
  return getPolicies(trx, orgId);
}

/**
 * Apply a policy to a problem: nothing when it is off, a warning to show the
 * user when it warns, and a refusal when it blocks.
 */
export function enforce(policy: Enforcement, message: string, warnings: string[], refuse: (m: string) => Error) {
  if (policy === 'off') return;
  if (policy === 'block') throw refuse(message);
  warnings.push(message);
}
