'use client';

// ─────────────────────────────────────────────────────────────────────────────
// The browser's side of the API.
//
// One place that knows how a request is shaped and how a failure is reported,
// so no component ends up parsing an error body of its own. The session travels
// in an httpOnly cookie, which is why every call sets credentials: 'include'
// and no token is ever held in JavaScript — script that cannot read the cookie
// cannot steal the session.
// ─────────────────────────────────────────────────────────────────────────────

import { enqueue, OFFLINE_PATHS } from '../offline/outbox';
import type { Gstr3bHeads, Gstr3bRowKey } from '../gst/gstr3b-layout';
import type { InvoiceReading, PdfImportDoc } from '../imports/pdf-invoices';
import { toastWarnings } from './warnings';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Field-level messages from server-side validation, keyed by field name. */
  readonly details?: Record<string, string>;

  constructor(status: number, message: string, code = 'error', details?: Record<string, string>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** Kept on this device for sending later: not saved yet, and not a failure either. */
  get isQueued(): boolean {
    return this.code === 'queued';
  }

  /** True when the caller should send the user back to sign in. */
  get isAuthFailure(): boolean {
    return this.status === 401;
  }
}

/**
 * Asks the person why they are making a change, for a book that keeps a reason
 * with every change (the server answers 428 reason_required). Set by
 * components/layout/reason-prompt.tsx; null means nobody can be asked.
 */
let askReason: (() => Promise<string | null>) | null = null;
export function setReasonAsker(fn: (() => Promise<string | null>) | null) {
  askReason = fn;
}

/**
 * Tells the person their request went to an admin, when someone who is not an
 * admin undoes posted work or changes a saved invoice (the server answers 409
 * sent_for_approval, having kept the request and told the admins). Set by
 * components/layout/approval-sent-notice.tsx.
 */
export interface ApprovalSent { message: string; action?: string; admins?: string; requestId?: string }
let onApprovalSent: ((a: ApprovalSent) => void) | null = null;
export function setApprovalSentNotice(fn: ((a: ApprovalSent) => void) | null) {
  onApprovalSent = fn;
}
/** The request went to an admin for approval (the notice has said so): a window can simply close. */
export const sentForApproval = (e: unknown): boolean => e instanceof ApiError && e.code === 'sent_for_approval';

interface Options extends Omit<RequestInit, 'body'> {
  body?: unknown;
  /** Query parameters; undefined and null values are dropped. */
  params?: Record<string, string | number | boolean | null | undefined>;
}

async function request<T>(path: string, options: Options = {}): Promise<T> {
  const { body, params, headers, ...rest } = options;

  const url = new URL(path, window.location.origin);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }

  // An everyday entry made with no connection is kept on this device and sent
  // when the connection is back (lib/offline/outbox.ts). The caller is told it
  // was kept, by an error it can recognise, since there is no record yet.
  const queueable = options.method === 'POST' && !!OFFLINE_PATHS[path] && body !== undefined && !(typeof FormData !== 'undefined' && body instanceof FormData);
  const keep = async () => {
    await enqueue(path, body);
    return new ApiError(0, 'Saved on this device. It will be sent when you are back online.', 'queued');
  };
  if (queueable && typeof navigator !== 'undefined' && navigator.onLine === false) throw await keep();

  let res: Response;
  try {
    // A form (a file upload) sets its own content type, with the boundary.
    const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
    res = await fetch(url.toString(), {
      ...rest,
      credentials: 'include',
      headers: isForm ? { ...headers } : { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
  } catch {
    if (queueable) throw await keep();
    // A network failure is not a server error, and saying "something went
    // wrong" would send someone hunting through logs for a dropped wifi signal.
    throw new ApiError(0, 'Could not reach the server. Check your connection and try again.', 'offline');
  }

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const b = (parsed ?? {}) as { error?: string; code?: string; details?: Record<string, string> };
    // The book keeps a reason with every change: ask, and send it again with one.
    const asked = !!(headers as Record<string, string> | undefined)?.['X-Change-Reason'];
    if (res.status === 428 && b.code === 'reason_required' && askReason && !asked) {
      const reason = await askReason();
      if (!reason) throw new ApiError(0, 'Not saved: a reason is needed for this change.', 'reason_cancelled');
      return request<T>(path, { ...options, headers: { ...(headers as Record<string, string> | undefined), 'X-Change-Reason': encodeURIComponent(reason) } });
    }
    // Kept for an admin to approve: say so once, plainly, and let the screen stop where it is.
    if (res.status === 409 && b.code === 'sent_for_approval') {
      onApprovalSent?.({ message: b.error ?? 'Sent to an admin for approval.', action: b.details?.action, admins: b.details?.admins, requestId: b.details?.requestId });
      throw new ApiError(409, b.error || 'Sent to an admin for approval.', 'sent_for_approval', b.details);
    }
    throw new ApiError(
      res.status,
      b.error || `Request failed (${res.status}).`,
      b.code || 'error',
      b.details,
    );
  }

  return parsed as T;
}

export const api = {
  get: <T>(path: string, params?: Options['params']) => request<T>(path, { method: 'GET', params }),
  post: <T>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body }),
  patch: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body }),
  put: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PUT', body }),
  delete: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
};

// ── Typed endpoints ──────────────────────────────────────────────────────────

export interface SessionResponse {
  user: {
    id: string;
    name: string;
    email: string;
    role: 'admin' | 'accountant' | 'sales' | 'staff' | 'viewer';
    branchId: string | null;
    activeBranchId?: string | null;
    /** The book requires two-step sign-in of this user, not yet set up. */
    mfaSetupRequired?: boolean;
    /** The password has expired or was a temporary one: it is changed before anything else. */
    passwordChangeRequired?: boolean;
    /** A custom role's grants, which replace the built-in role's. */
    permissions?: Record<string, ('view' | 'create' | 'edit' | 'approve' | 'void')[]> | null;
    customRoleName?: string | null;
    /** Sees every record of the company; otherwise only what they created (own-records.ts). */
    seesAll?: boolean;
  };
  org: {
    id: string;
    name: string;
    pan: string | null;
    gstRegistrationType: string;
    aatoAbove5Cr: boolean;
    fiscalYearStartMonth: number;
    baseCurrency: string;
    address: string | null;
    email: string | null;
    phone: string | null;
    onboarded: boolean;
    isDemo: boolean;
  } | null;
  branches: {
    id: string;
    name: string;
    gstin: string | null;
    stateCode: string;
    address: string | null;
    /** Both required on every e-invoice and e-way bill, as their own fields. */
    city: string | null;
    pincode: string | null;
    isPrimary: boolean;
  }[];
  /** Set only in the recorded online demo (lib/demo-snapshot.ts), where nothing can be saved. */
  demoSnapshot?: boolean;
}

export interface InvoiceListItem {
  id: string;
  number: string;
  date: string;
  dueDate: string;
  /** Zoho's ORDER NUMBER column. */
  orderNumber?: string | null;
  status: string;
  /** A debit note is kept with the invoices (CGST Act s.34(3)). */
  docKind?: 'invoice' | 'debit_note';
  /** Paid at the counter: a sales receipt. */
  paidAtSale?: boolean;
  supplyType: string;
  supplyKind: string;
  customerId: string;
  customerName: string;
  branchId: string;
  subtotalPaise: number;
  totalPaise: number;
  amountPaidPaise: number;
  balancePaise: number;
  currency?: string;
  /** Owed in the invoice's own currency, when it is not INR. */
  fcBalancePaise?: number | null;
  einvoice: { status: string; irn: string | null };
}

export interface InvoiceJournalLine {
  lineNo: number;
  accountCode: string;
  accountName: string;
  debitPaise: number;
  creditPaise: number;
  description: string | null;
}

export interface InvoiceDetail {
  id: string;
  /** On a shared invoice: the online payment link, while something is owed. */
  payLink?: { url: string; amountPaise: number } | null;
  /** Custom fields ticked to print. */
  printFields?: { label: string; value: string }[];
  docKind?: 'invoice' | 'debit_note';
  /** Paid at the counter, with its receipt: a sales receipt. */
  paidAtSale?: boolean;
  /** A debit note: why, and the invoice it corrects. */
  debitNote?: { reason: string | null; against: { id: string; number: string; date: string } | null } | null;
  /** Priced in another currency: its own figures, and the rate it was booked at. */
  foreign?: { currency: string; rate: number; totalPaise: number; paidPaise: number } | null;
  /** An export: the LUT it went under (IGST nil; none when IGST was paid), and its shipping bill. */
  exportInfo?: { lutArn: string | null; shippingBillNo: string | null; shippingBillDate: string | null; portCode: string | null; countryCode?: string | null } | null;
  /** When, why and by whom it was cancelled; null unless void. Older voids have no reason. */
  voided: { at: string | null; reason: string | null; by: string | null } | null;
  /** Maker and checker: whether a rule holds this document for approval. */
  approval: {
    status: 'none' | 'pending' | 'approved' | 'rejected';
    needed: boolean;
    approverRole: 'admin' | 'accountant' | 'sales' | 'staff' | 'viewer' | null;
    rejectionReason: string | null;
    submittedById: string | null;
  };
  number: string;
  date: string;
  dueDate: string;
  status: string;
  supplyType: string;
  supplyKind: string;
  placeOfSupply: string;
  customer: { id: string; name: string; gstin: string | null; address: string | null; phone?: string | null; email?: string | null };
  branch: { id: string; name: string; gstin: string | null };
  /** The supplier as a tax invoice names it: the organisation, at this branch's registration. */
  seller: {
    name: string;
    tradeName: string | null;
    gstin: string | null;
    pan: string | null;
    address: string | null;
    city: string | null;
    pincode: string | null;
    stateCode: string;
    email: string | null;
    phone: string | null;
    registration: 'regular' | 'composition' | 'unregistered';
    logoUrl: string | null;
    /** The signatory's signature image (Settings → PDF Templates). */
    signatureUrl?: string | null;
    signatoryName: string | null;
    printLanguage: string | null;
    /** How the printed invoice looks (Settings → Invoice print). */
    template?: import('@/lib/print-template').PrintTemplate;
    bank: {
      bankName: string | null; accountHolder: string; accountNumber: string;
      ifsc: string | null; branchName: string | null;
    } | null;
    upi: { id: string; payeeName: string } | null;
  };
  buyer: {
    name: string;
    gstin: string | null;
    address: string | null;
    city: string | null;
    pincode: string | null;
    stateCode: string;
    treatment: string;
  };
  /** Only when goods go somewhere other than the billing address. */
  shipTo: { address: string; city: string | null; pincode: string | null } | null;
  ewayBill: { number: string; validUntil: string | null } | null;
  orderNumber: string | null;
  subject: string | null;
  paymentTerms: string | null;
  /** The template this invoice prints in, when not the one set for invoices (Settings → PDF Templates). */
  printTemplate?: string | null;
  notes: string | null;
  terms: string | null;
  /** Of a voucher type: its print heading, terms, and whether the UPI code and bank details print. */
  voucherType?: { name: string; heading: string | null; terms: string | null; showUpi: boolean; showBank: boolean } | null;
  subtotalPaise: number;
  tax: { cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise: number };
  tcsPaise: number;
  shippingChargePaise: number;
  adjustmentPaise: number;
  adjustmentLabel: string | null;
  roundOffPaise: number;
  /** Under reverse charge (the buyer pays the GST), and a bill of supply. */
  reverseCharge?: boolean;
  billOfSupply?: boolean;
  /** Sold through an e-commerce operator: TCS under s.52, or the operator pays the tax under s.9(5). */
  eco?: { gstin: string; section: '52' | '9_5' } | null;
  totalPaise: number;
  amountPaidPaise: number;
  balancePaise: number;
  lines: {
    id: string;
    itemId: string | null;
    description: string | null;
    /** The catalogue item's name, when the line was picked from it. */
    itemName?: string | null;
    hsnSac: string | null;
    qty: number;
    uqc: string | null;
    ratePaise: number;
    discountPct: number;
    gstRatePct: number;
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    cessPaise: number;
    totalPaise: number;
  }[];
  einvoice: {
    status: string;
    irn: string | null;
    ackNo?: string | null;
    ackDate?: string | null;
    /** The IRP's signed QR, present only while the IRN stands. */
    signedQr?: string | null;
    /** Where the IRN came from: only `production` is a real registration. */
    environment?: 'stand-in' | 'sandbox' | 'production';
    cancelledAt?: string | null;
    /** While the IRN can still be cancelled, when that ends (ISO). */
    cancelUntil?: string | null;
    /** Why the last attempt failed, while it stands failed. */
    errorMessage?: string | null;
    cancelReason?: string | null;
    retry?: QueuedRetry | null;
  };
  payments: { id: string; number: string; date: string; mode: string; amountPaise: number }[];
  journalEntryId: string | null;
  journalLines: InvoiceJournalLine[];
  /** What the Edit form needs to show it exactly as saved. */
  edit?: {
    salespersonId: string | null; costCentreId: string | null; warehouseId: string | null;
    tcsCode: string | null; voucherTypeId: string | null; exchangeRate: number;
    shipTo: { name: string | null; gstin: string | null; address: string | null; city: string | null; pincode: string | null; stateCode: string; thirdParty: boolean } | null;
    exportCountry: string | null; exportCurrency: string | null;
    lines: { id: string; cessRatePct: number; batchId: string | null; sourceLineType: 'sales_order' | 'challan' | null; sourceLineId: string | null; serials: string[] }[];
  };
}

export interface InvoiceListResponse {
  invoices: InvoiceListItem[];
  /** Per-status counts over the same period, ignoring the status filter. */
  statusCounts: Record<string, number>;
  summary: { count: number; totalPaise: number; duePaise: number };
}

export const auth = {
  /** A password alone signs in, or earns a challenge to answer with a two-step code. */
  login: (email: string, password: string) =>
    api.post<{ user: SessionResponse['user'] } | { mfaRequired: true; challenge: string }>('/api/auth/login', { email, password }),
  verifyMfa: (challenge: string, code: string) =>
    api.post<{ user: SessionResponse['user']; usedRecoveryCode: boolean; recoveryLeft: number }>('/api/auth/mfa/verify', { challenge, code }),
  logout: async () => {
    const r = await api.post<{ ok: true }>('/api/auth/logout');
    // Forget the pages and figures kept for reading offline (public/sw.js).
    try { navigator.serviceWorker?.controller?.postMessage('clear'); } catch { /* no worker */ }
    return r;
  },
  me: () => api.get<SessionResponse>('/api/auth/me'),
  register: (input: {
    businessName: string;
    stateCode: string;
    gstin?: string;
    pan?: string;
    name: string;
    email: string;
    phone?: string;
    password: string;
  }) =>
    api.post<{ user: SessionResponse['user']; org: { id: string; name: string } }>(
      '/api/auth/register',
      input,
    ),
  /** One click into the seeded demo book, as one of its four roles. */
  demo: (role: 'admin' | 'accountant' | 'sales' | 'viewer' = 'admin') =>
    api.post<{ user: SessionResponse['user']; org: { id: string; name: string } }>(
      '/api/auth/demo',
      { role },
    ),
};

export const invoices = {
  list: (params?: {
    from?: string; to?: string; status?: string; customerId?: string;
    open?: boolean; search?: string; limit?: number; offset?: number;
    kind?: 'invoice' | 'debit_note' | 'receipt';
  }) => api.get<InvoiceListResponse>('/api/invoices', params),
  get: (id: string) => api.get<InvoiceDetail>(`/api/invoices/${id}`),
  create: (input: unknown) =>
    api.post<{ id: string; number: string; totalPaise: number; journalEntryId: string | null }>(
      '/api/invoices',
      input,
    ),
  send: (id: string) => api.post<{ id: string; status: string }>(`/api/invoices/${id}`, { action: 'send' }),
  void: (id: string, reason?: string) =>
    api.post<{ id: string; status: string }>(`/api/invoices/${id}`, { action: 'void', reason }),
  /** Write off what is left as a bad debt. */
  writeOff: (id: string, reason: string, amountPaise?: number) =>
    api.post<{ id: string; journalEntryId: string }>(`/api/invoices/${id}`, { action: 'write-off', reason, amountPaise }),
  /** The PDF template this one invoice prints in; null follows Settings → PDF Templates. */
  setTemplate: (id: string, template: string | null) =>
    api.post<{ id: string; template: string | null }>(`/api/invoices/${id}`, { action: 'template', template }),
  /** Zoho's Edit: a draft or an issued invoice, rewritten in place. */
  update: (id: string, input: unknown) =>
    api.put<{ id: string; number: string; totalPaise: number; journalEntryId: string | null; warnings?: string[] }>(`/api/invoices/${id}`, input),
  /** Zoho's Delete: while nothing is received against it. */
  remove: (id: string, reason?: string) =>
    api.delete<{ deleted: true; number: string }>(`/api/invoices/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
};

export interface BillListItem {
  currency?: string;
  /** Owed in the bill's own currency, when it is not INR. */
  fcBalancePaise?: number | null;
  id: string;
  internalNo: string;
  vendorInvoiceNo: string;
  date: string;
  dueDate: string;
  status: string;
  isRcm: boolean;
  vendorId: string;
  vendorName: string;
  isMsme: boolean;
  subtotalPaise: number;
  totalPaise: number;
  amountPaidPaise: number;
  balancePaise: number;
  tdsPaise: number;
  tdsSection: string | null;
}

export interface BillListResponse {
  bills: BillListItem[];
  summary: { count: number; totalPaise: number; duePaise: number };
}

export interface BillDetail {
  id: string;
  /** When, why and by whom it was cancelled; null unless void. Older voids have no reason. */
  voided: { at: string | null; reason: string | null; by: string | null } | null;
  /** Maker and checker: whether a rule holds this document for approval. */
  approval: {
    status: 'none' | 'pending' | 'approved' | 'rejected';
    needed: boolean;
    approverRole: 'admin' | 'accountant' | 'sales' | 'staff' | 'viewer' | null;
    rejectionReason: string | null;
    submittedById: string | null;
  };
  internalNo: string;
  vendorInvoiceNo: string;
  date: string;
  dueDate: string;
  status: string;
  /** How the bill compares with the order and receipt note it came from. */
  match: {
    status: 'not_required' | 'matched' | 'exception' | 'accepted';
    note: string | null;
    acceptedAt: string | null;
    poId: string | null;
    grnId: string | null;
  };
  isRcm: boolean;
  /** The buyer's own invoice for reverse charge from an unregistered supplier. */
  selfInvoiceNo: string | null;
  placeOfSupply: string;
  supplyType: string;
  vendor: { id: string; name: string; gstin: string | null; address: string | null; isMsme: boolean };
  branch: { id: string; name: string; gstin: string | null };
  notes: string | null;
  subtotalPaise: number;
  tax: { cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise: number };
  tdsPaise: number;
  tdsSection: string | null;
  roundOffPaise: number;
  totalPaise: number;
  amountPaidPaise: number;
  balancePaise: number;
  lines: {
    id: string; itemId?: string | null; itemName?: string | null; accountId?: string | null; accountName: string | null; description: string | null; hsnSac: string | null;
    qty: number; uqc: string | null; ratePaise: number; discountPct: number; gstRatePct: number;
    taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number;
    totalPaise: number; itcEligibility: string;
    /** For Edit: the line as entered. */
    cessRatePct?: number;
    sourceLineType?: 'purchase_order' | 'goods_receipt' | null;
    sourceLineId?: string | null;
    /** In the bill's own currency, for one priced in another. */
    ratePaiseFc?: number | null;
    batch?: { batchNo: string; mfgDate: string | null; expiryDate: string | null } | null;
    serials?: string[];
  }[];
  payments: { id: string; number: string; date: string; mode: string; amountPaise: number }[];
  journalEntryId: string | null;
  journalLines: InvoiceJournalLine[];
  /** For Edit: what the form needs that the record does not show. */
  edit?: { costCentreId: string | null; warehouseId: string | null; currency: string; exchangeRate: number };
}

export interface ExpenseListItem {
  id: string;
  number: string;
  date: string;
  accountId: string;
  accountName: string;
  accountCode: string;
  paidThrough: string;
  vendorName: string | null;
  reference: string | null;
  notes: string | null;
  status: string;
  itcEligibility: string;
  isBillable: boolean;
  /** A journey claimed by the kilometre. */
  mileageKm?: number | null;
  /** Raised by a recurring profile. */
  recurring?: boolean;
  projectId?: string | null;
  /** A billable expense already re-charged on an invoice. */
  billed?: boolean;
  amountPaise: number;
  taxPaise: number;
  totalPaise: number;
}

export const bills = {
  list: (params?: {
    from?: string; to?: string; status?: string; vendorId?: string;
    open?: boolean; search?: string; limit?: number; offset?: number;
  }) => api.get<BillListResponse>('/api/bills', params),
  get: (id: string) => api.get<BillDetail>(`/api/bills/${id}`),
  create: (input: unknown) =>
    api.post<{ id: string; internalNo: string; totalPaise: number; journalEntryId: string | null }>(
      '/api/bills',
      input,
    ),
  void: (id: string, reason?: string) =>
    api.post<{ id: string; status: string }>(`/api/bills/${id}`, { action: 'void', reason }),
  /** Zoho's Edit: the bill written again in place (PUT /api/bills/[id]). */
  update: (id: string, input: unknown) =>
    api.put<{ id: string; internalNo: string; totalPaise: number; journalEntryId: string | null; warnings?: string[] }>(`/api/bills/${id}`, input),
  /** Zoho's Delete: reversed, kept in deleted documents. */
  remove: (id: string, reason?: string | null) =>
    api.delete<{ deleted: true; number: string }>(`/api/bills/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
};

/** A vendor credit as it was entered: what its Edit window opens with. */
export interface VendorCreditForEdit {
  id: string; number: string; status: string; branchId: string; vendorId: string; date: string; reason: string;
  againstBillId: string | null; againstBillNo: string | null; againstBillRef: string | null;
  amountPaise: number; gstRatePct: number; itcClaimed: boolean; totalPaise: number; appliedPaise: number;
  /** Goods sent back, line by line (migration 131). */
  lines?: { itemId: string | null; itemName: string | null; billLineId: string | null; description: string | null; hsnSac: string | null;
    qty: number; uqc: string | null; ratePaise: number; gstRatePct: number; taxablePaise: number; stockCostPaise: number | null }[];
}

/** Zoho's Edit and Delete on a vendor credit (services/purchase-changes.ts). */
export const vendorCredits = {
  get: (id: string) => api.get<VendorCreditForEdit>(`/api/vendor-credits/${id}`),
  update: (id: string, input: {
    branchId: string; vendorId: string; date: string; reason: string; againstBillId: string | null;
    amountPaise: number; gstRatePct: number; itcClaimed: boolean;
    lines?: { itemId: string | null; billLineId: string | null; qty: number; ratePaise: number; gstRatePct: number; description?: string | null; hsnSac?: string | null }[];
  }) => api.put<{ id: string; number: string; totalPaise: number; journalEntryId: string | null }>(`/api/vendor-credits/${id}`, input),
  remove: (id: string, reason?: string | null) =>
    api.delete<{ deleted: true; number: string }>(`/api/vendor-credits/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
};

/** A receipt note with its lines as entered: what its Edit window opens with. */
export interface GoodsReceiptForEdit {
  id: string; number: string; status: string; branchId: string; vendorId: string; warehouseId: string | null; date: string;
  vendorChallanNo: string | null; notes: string | null; sourcePoId: string | null;
  lines: {
    poLineId: string | null; itemId: string | null; description: string | null; hsnSac: string | null; qty: number; uqc: string | null;
    ratePaise: number; gstRatePct: number; batch: { batchNo: string; mfgDate: string | null; expiryDate: string | null } | null; serials: string[];
  }[];
}

/** Zoho's Edit and Delete on a goods receipt, while nothing on it is billed. */
export const goodsReceipts = {
  get: (id: string) => api.get<GoodsReceiptForEdit>(`/api/goods-receipts/${id}`),
  update: (id: string, input: unknown) => api.put<{ id: string; number: string; totalPaise: number }>(`/api/goods-receipts/${id}`, input),
  remove: (id: string, reason?: string | null) =>
    api.delete<{ deleted: true; number: string }>(`/api/goods-receipts/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
};

/** A purchase order as saved, for its Edit window (GET /api/purchase-orders/[id]). */
export interface PurchaseOrderForEdit {
  id: string; number: string; status: string; branchId: string; vendorId: string; date: string; expectedDate: string | null;
  notes: string | null; totalPaise: number; vendorResponse: 'accepted' | 'declined' | null;
  lines: { itemId: string | null; description: string | null; hsnSac: string | null; qty: number; uqc: string | null; ratePaise: number; discountPct: number; gstRatePct: number }[];
}

/** Zoho Books' Edit and Delete on a purchase order, while nothing on it is received or billed. */
export const purchaseOrders = {
  get: (id: string) => api.get<PurchaseOrderForEdit>(`/api/purchase-orders/${id}`),
  update: (id: string, input: unknown) => api.put<{ id: string; number: string; totalPaise: number }>(`/api/purchase-orders/${id}`, input),
  remove: (id: string, reason?: string | null) =>
    api.delete<{ deleted: true; number: string }>(`/api/purchase-orders/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
};

export const expenses = {
  /** One expense as saved, for its Edit form. */
  get: (id: string) => api.get<ExpenseDetail>(`/api/expenses/${id}`),
  /** Zoho's Edit: its entry reversed and recorded again in place. */
  update: (id: string, input: unknown) => api.put<{ id: string; number: string; totalPaise: number }>(`/api/expenses/${id}`, input),
  /** Zoho's Delete: its entry reversed, the record kept. */
  remove: (id: string, reason?: string) => api.delete<{ deleted: true; number: string }>(`/api/expenses/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
  list: (params?: { from?: string; to?: string; accountId?: string; limit?: number }) =>
    api.get<{ expenses: ExpenseListItem[]; summary: { count: number; totalPaise: number } }>(
      '/api/expenses',
      params,
    ),
  create: (input: unknown) =>
    api.post<{ id: string; number: string; totalPaise: number; journalEntryId: string }>(
      '/api/expenses',
      input,
    ),
};

export interface PaymentListItem {
  id: string;
  number: string;
  kind: 'received' | 'made';
  date: string;
  mode: string;
  status: string;
  contactId: string;
  contactName: string;
  bankName: string;
  /** Zoho's BRANCH, TYPE (Invoice Payment, Customer Advance, Retainer Payment) and INVOICE# columns. */
  branchName?: string;
  type?: string;
  documentNumbers?: string[];
  reference: string | null;
  amountPaise: number;
  tdsPaise: number;
  bankChargesPaise: number;
  unappliedPaise: number;
  allocationCount: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface PaymentListResponse {
  payments: PaymentListItem[];
  summary: { count: number; totalPaise: number; unappliedPaise: number };
}

export const payments = {
  /** Zoho's Edit on a receipt or payment made: taken off what it paid, reversed, recorded again in place. */
  update: (id: string, input: unknown) => api.put<{ id: string; number: string; unappliedPaise: number }>(`/api/payments/${id}`, input),
  /** Zoho's Delete: what it paid is owed again. */
  remove: (id: string, reason?: string) => api.delete<{ deleted: true; number: string }>(`/api/payments/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
  /** Zoho's Refund: money given back from what the payment left unused. */
  refund: (id: string, input: { date: string; amountPaise: number; bankAccountId?: string | null; mode?: string | null; reference?: string | null }) =>
    api.post<{ journalEntryId: number; refundedPaise: number; unappliedPaise: number }>(`/api/payments/${id}`, { action: 'refund', ...input }),
  deleteRefund: (id: string, refundId: string) => api.post<{ unappliedPaise: number }>(`/api/payments/${id}`, { action: 'delete-refund', refundId }),
  list: (params?: {
    kind?: 'received' | 'made'; from?: string; to?: string;
    contactId?: string; limit?: number; offset?: number;
  }) => api.get<PaymentListResponse>('/api/payments', params),
  create: (input: unknown) =>
    api.post<{ id: string; number: string; unappliedPaise: number; journalEntryId: string }>(
      '/api/payments',
      input,
    ),
  get: (id: string) => api.get<PaymentDetail>(`/api/payments/${id}`),
  /** Set money on account against documents raised since. */
  apply: (paymentId: string, date: string, allocations: { targetType: 'invoice' | 'bill' | 'retainer' | 'opening'; targetId: string; amountPaise: number }[]) =>
    api.patch<{ unappliedPaise: number }>('/api/payments', { action: 'apply', paymentId, date, allocations }),
  unapply: (allocationId: string) =>
    api.patch<{ unappliedPaise: number }>('/api/payments', { action: 'unapply', allocationId }),
  /** Reverse a payment entered by mistake; what it settled is owed again. */
  void: (paymentId: string, reason: string) =>
    api.patch<{ ok: true }>('/api/payments', { action: 'void', paymentId, reason }),
};

/** A retainer invoice as Zoho's form and record have it (migration 122, /api/retainers). */
export interface RetainerDetail {
  id: string; number: string; status: string; date: string; branchId: string;
  customerId: string; customerName: string; reference: string | null;
  projectId: string | null; projectName: string | null;
  lines: { description: string; amountPaise: number }[]; notes: string | null; terms: string | null;
  totalPaise: number; paidPaise: number; appliedPaise: number; balancePaise: number;
  refundedPaise: number; unappliedPaise: number;
  refunds: { entryId: string; date: string; amountPaise: number; memo: string | null }[];
  journalEntryId: string | null; changeable: boolean;
}
export interface RetainerSave {
  branchId: string; customerId: string; date: string; reference?: string | null; projectId?: string | null;
  lines: { description: string; amountPaise: number }[]; notes?: string | null; terms?: string | null; status?: 'draft' | 'sent';
}
export const retainers = {
  get: (id: string) => api.get<RetainerDetail>(`/api/retainers/${id}`),
  create: (input: RetainerSave) => api.post<{ id: string; number: string; totalPaise: number }>('/api/retainers', input),
  update: (id: string, input: RetainerSave) => api.put<{ id: string; number: string; totalPaise: number }>(`/api/retainers/${id}`, input),
  remove: (id: string, reason?: string) => api.delete<{ deleted: true; number: string }>(`/api/retainers/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
};

export interface PaymentDetail {
  id: string;
  number: string;
  kind: 'received' | 'made';
  date: string;
  status: 'cleared' | 'void';
  contactId: string;
  contactName: string;
  amountPaise: number;
  tdsPaise: number;
  unappliedPaise: number;
  advanceGst: { ratePct: number; advancePaise: number; taxPaise: number } | null;
  mode?: string;
  reference?: string | null;
  bankAccountId?: string | null;
  branchId?: string;
  bankChargesPaise?: number;
  notes?: string | null;
  currency?: string;
  fcAmountPaise?: number | null;
  bankName?: string | null;
  /** The record's View Journal, and the refunds taken from what it left unused (Zoho's Refund). */
  journalEntryId?: string | null;
  refunds?: { id: string; date: string; amountPaise: number; memo: string | null }[];
  allocations: {
    id: string; targetType: string; targetId: string; number: string; amountPaise: number; appliedOn: string | null;
    foreignAmountPaise?: number | null; dueDate?: string | null;
  }[];
}

// ── Masters ──────────────────────────────────────────────────────────────────

export interface ContactRow {
  id: string;
  kind: 'customer' | 'vendor' | 'both';
  displayName: string;
  /** As read: an edit sends it back and is refused if the contact changed since. */
  updatedAt?: string;
  legalName: string | null;
  gstin: string | null;
  pan: string | null;
  gstTreatment: string;
  stateCode: string;
  email: string | null;
  phone: string | null;
  paymentTerms: string | null;
  creditLimitPaise: number;
  /** Who chases their overdue invoices: exceptions about this customer go to them. */
  ownerUserId?: string | null;
  /** Off: payments settle the oldest open documents first, with no bills named. */
  billWise?: boolean;
  isMsme: boolean;
  msmeUdyamNo: string | null;
  msmeCategory: 'micro' | 'small' | 'medium' | null;
  msmeActivity: 'manufacturing' | 'services' | 'trading' | null;
  /** Credit period agreed in writing (≤ 45); null when there is none, which means 15 days. */
  msmeAgreementDays: number | null;
  bankAccountName: string | null;
  bankAccountNo: string | null;
  bankIfsc: string | null;
  bankName: string | null;
  /** The currency they are invoiced or billed in; INR for most. */
  currency?: string;
  /** The price list a customer is charged from. */
  priceListId?: string | null;
  tdsApplicable: boolean;
  /** The default section; tdsSections has every one, this first. */
  tdsSection: string | null;
  tdsSections?: string[];
  /** From the GSTIN and the CIN, or typed: kind of business, GST status and date, company number and incorporation date. */
  constitution?: string | null;
  gstStatus?: string | null;
  gstRegisteredOn?: string | null;
  cin?: string | null;
  incorporatedOn?: string | null;
  /** An international party's country (ISO code). */
  country?: string | null;
  /** What a customer buys: goods, services or both. */
  supplies?: 'goods' | 'service' | 'both';
  billingAddress: string | null;
  shippingAddress: string | null;
  notes: string | null;
  isArchived: boolean;
  receivablePaise: number;
  payablePaise: number;
  invoiceCount: number;
  billCount: number;
  // Zoho's columns and views (the contacts list).
  unusedCreditsPaise?: number;
  vendorUnusedCreditsPaise?: number;
  overdue?: boolean;
  vendorOverdue?: boolean;
  /** Zoho's "Vendors - Reorder Items": the preferred vendor of an item at or below its reorder level. */
  reorder?: boolean;
  portalEnabled?: boolean;
  duplicate?: boolean;
  createdAt?: string;
  openingBalancePaise?: number;
  // Zoho's customer and vendor fields (migration 112).
  contactType?: 'business' | 'individual' | null;
  salutation?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  mobile?: string | null;
  language?: string | null;
  website?: string | null;
  twitter?: string | null;
  facebook?: string | null;
  skype?: string | null;
  department?: string | null;
  designation?: string | null;
  taxPreference?: 'taxable' | 'exempt' | null;
  taxExemptionReason?: string | null;
  billingAttention?: string | null;
  billingStreet2?: string | null;
  billingCity?: string | null;
  billingState?: string | null;
  billingPincode?: string | null;
  billingCountry?: string | null;
  billingPhone?: string | null;
  billingFax?: string | null;
  shippingAttention?: string | null;
  shippingStreet2?: string | null;
  shippingCity?: string | null;
  shippingState?: string | null;
  shippingPincode?: string | null;
  shippingCountry?: string | null;
  shippingPhone?: string | null;
  shippingFax?: string | null;
  // Migration 113: the registered names under the GSTIN, and Zoho's "Link to Vendor".
  businessLegalName?: string | null;
  businessTradeName?: string | null;
  linkedContactId?: string | null;
}

export interface ItemRow {
  id: string;
  kind: 'goods' | 'service';
  origin?: 'local' | 'imported';
  name: string;
  sku: string | null;
  hsnSac: string | null;
  uqc: string;
  salePricePaise: number;
  purchasePricePaise: number;
  gstRatePct: number;
  taxPref: string;
  description: string | null;
  trackInventory: boolean;
  reorderLevel: number | null;
  openingStockQty: number | null;
  openingStockRatePaise: number | null;
  isArchived: boolean;
  trackBatches?: boolean;
  mrpPaise: number | null;
  standardCostPaise: number | null;
  altUqc: string | null;
  altFactor: number | null;
  minLevel: number | null;
  trackSerials: boolean;
  stockGroupId: string | null;
  valuationMethod: 'average' | 'fifo' | null;
  /** Sold as a set: its components (services/kits.ts). */
  isKit?: boolean;
  /** Its picture: an attachment on the item, at /api/files/<id>. */
  imageFileId?: string | null;
  kitComponents?: { itemId: string; qty: number }[];
  /** A variant of an item group, and which one. */
  itemGroupId?: string | null;
  variant?: Record<string, string> | null;
  updatedAt: string;
  createdAt?: string;
  /** Zoho's Sales / Purchase Information ticks. */
  itemType?: 'sales' | 'purchases' | 'sales_and_purchases';
  isDigitalService?: boolean;
  upc?: string | null;
  ean?: string | null;
  isbn?: string | null;
  mpn?: string | null;
  purchaseDescription?: string | null;
  saleAccountId?: string | null;
  purchaseAccountId?: string | null;
  preferredVendorId?: string | null;
  createdSource?: 'user' | 'import';
  qtySold: number;
  soldValuePaise: number;
  marginPaise: number;
}

export interface HsnCodeRow {
  id: string;
  code: string;
  kind: 'hsn' | 'sac';
  description: string;
  gstRatePct: number;
  cessRatePct: number;
  /** Rates by the date they took effect, oldest first. Empty when never changed. */
  rates: { effectiveFrom: string; gstRatePct: number; cessRatePct: number; note: string | null }[];
  uqc: string | null;
  isActive: boolean;
  itemCount: number;
  lineCount: number;
}

export interface ContactStatementDoc {
  id: string;
  number: string;
  vendorInvoiceNo?: string;
  date: string;
  dueDate: string;
  status: string;
  subtotalPaise: number;
  totalPaise: number;
  amountPaidPaise: number;
  balancePaise: number;
}

export interface ContactStatementPayment {
  id: string;
  number: string;
  kind: 'received' | 'made';
  date: string;
  mode: string;
  status: string;
  reference: string | null;
  bankName: string;
  amountPaise: number;
  tdsPaise: number;
  unappliedPaise: number;
}

export interface ContactDetail {
  contact: Omit<ContactRow, 'receivablePaise' | 'payablePaise' | 'invoiceCount' | 'billCount'> & {
    mergedIntoId?: string | null;
    /** The other side of the same business (Zoho's "Link to Vendor"), and what is open with it. */
    linked?: { id: string; displayName: string; kind: 'customer' | 'vendor' | 'both'; isArchived: boolean; receivablePaise: number; payablePaise: number } | null;
    /** "Name [ 25.000000% Markup ]", as Zoho shows a price list. */
    priceListLabel?: string | null;
  };
  invoices: ContactStatementDoc[];
  bills: ContactStatementDoc[];
  payments: ContactStatementPayment[];
  summary: {
    invoicedPaise: number;
    billedPaise: number;
    receivablePaise: number;
    payablePaise: number;
    receivedPaise: number;
    paidPaise: number;
    unusedCreditsPaise?: number;
    vendorUnusedCreditsPaise?: number;
  };
}

/** A statement of account (lib/server/reports/party-statement.ts). */
export interface PartyStatement {
  side: 'customer' | 'vendor';
  from: string;
  to: string;
  party: {
    id: string; name: string; legalName: string | null; gstin: string | null; stateCode: string | null;
    address: string | null; email: string | null; phone: string | null;
  };
  org: { name: string; legalName: string | null; gstin: string | null; address: string | null; email: string | null; phone: string | null };
  openingPaise: number;
  chargesPaise: number;
  paymentsPaise: number;
  closingPaise: number;
  lines: {
    date: string; kind: string; number: string; detail: string | null; sourceType: string; sourceId: string | null;
    chargePaise: number; paymentPaise: number; balancePaise: number;
  }[];
}

export const contacts = {
  get: (id: string) => api.get<ContactDetail>(`/api/contacts/${id}`),
  statement: (id: string, params: { side: 'customer' | 'vendor'; from: string; to: string; filter?: 'all' | 'outstanding' }) =>
    api.get<PartyStatement>(`/api/contacts/${id}/statement`, params.filter === 'outstanding' ? params : { side: params.side, from: params.from, to: params.to }),
  /** Zoho's "Link to Vendor": a customer and a vendor that are the same business. */
  link: (id: string, otherId: string) => api.post<{ id: string; linkedContactId: string }>(`/api/contacts/${encodeURIComponent(id)}/link`, { otherId }),
  unlink: (id: string) => api.delete<{ id: string }>(`/api/contacts/${encodeURIComponent(id)}/link`),
  list: (params?: { kind?: 'customer' | 'vendor' | 'both' | 'all'; search?: string; archived?: boolean; limit?: number }) =>
    api.get<{ contacts: ContactRow[] }>('/api/contacts', params),
  // A possible duplicate (same PAN or name) is saved but flagged: shown as it comes back.
  create: (input: unknown) => api.post<{ id: string; displayName: string; warnings?: string[] }>('/api/contacts', input).then((r) => (toastWarnings(r), r)),
  update: (input: unknown) => api.patch<{ id: string; warnings?: string[] }>('/api/contacts', input).then((r) => (toastWarnings(r), r)),
  archive: (id: string) => api.patch<{ id: string }>('/api/contacts', { id, isArchived: true }),
  /** Deletes a contact never used; one that was is refused, to be marked inactive instead. */
  remove: (id: string) => api.delete<{ id: string }>(`/api/contacts?id=${encodeURIComponent(id)}`),
};

/** One item's page (Zoho's item overview): the master, with its stock when it is kept in stock. */
export interface ItemDetail {
  item: ItemRow;
  /** Goods kept in stock: on hand, promised on open sales orders, free to sell. Value is null when costs are hidden. */
  stock: { onHand: number; valuePaise: number | null; committed: number; available: number } | null;
  stockGroupName: string | null;
  components: { itemId: string; name: string; uqc: string; qty: number }[];
  saleAccount: { id: string; code: string; name: string } | null;
  purchaseAccount: { id: string; code: string; name: string } | null;
  preferredVendor: { id: string; name: string } | null;
  /** Price lists that name this item, with its rate on each (Zoho's "Associated Price Lists"). */
  priceLists: { id: string; name: string; ratePaise: number; isActive: boolean }[];
  /** Its reporting tags (Zoho's "Reporting Tags"), as tag and option. */
  tags: { tagId: string; tag: string; option: string }[];
}

export type ItemTxKind =
  | 'estimate' | 'sales_order' | 'invoice' | 'debit_note' | 'challan' | 'credit_note' | 'recurring_invoice'
  | 'purchase_order' | 'bill';

/** A document line an item is on (its Transactions tab). */
export interface ItemTxRow {
  kind: ItemTxKind;
  id: string;
  date: string;
  number: string;
  party: string;
  qty: number;
  ratePaise: number;
  amountPaise: number;
  status: string;
}

/** One change in an item's edit log (its History tab). */
export interface ItemHistoryEntry {
  id: string;
  at: string;
  actor: string | null;
  action: string;
  detail: string | null;
  changes: { field: string; from: string; to: string }[];
}

export const items = {
  list: (params?: { kind?: 'goods' | 'service' | 'all'; search?: string; archived?: boolean; limit?: number }) =>
    api.get<{ items: ItemRow[] }>('/api/items', params),
  get: (id: string) => api.get<ItemDetail>(`/api/items/${encodeURIComponent(id)}`),
  transactions: (id: string) => api.get<{ purchases: boolean; rows: ItemTxRow[] }>(`/api/items/${encodeURIComponent(id)}/transactions`),
  history: (id: string) => api.get<{ entries: ItemHistoryEntry[] }>(`/api/items/${encodeURIComponent(id)}/history`),
  create: (input: unknown) => api.post<{ id: string; name: string }>('/api/items', input),
  update: (input: unknown) => api.patch<{ id: string }>('/api/items', input),
  archive: (id: string) => api.patch<{ id: string }>('/api/items', { id, isArchived: true }),
  /** Deletes an item that was never used; one that was is refused, to be marked inactive instead. */
  remove: (id: string) => api.delete<{ id: string }>(`/api/items/${encodeURIComponent(id)}`),
};

// ── TDS returns ──────────────────────────────────────────────────────────────

export interface TdsDeducteeRow {
  docId: string; docNumber: string; date: string; partyId: string; partyName: string; pan: string | null;
  section: string; sectionLabel: string; amountPaise: number; taxPaise: number; ratePct: number; month: string;
  /** A: lower or nil under a certificate. C: higher rate for want of a working PAN. */
  lowerCertificateNo?: string | null; remark?: 'A' | 'C' | null;
}

export interface TdsCertificateRow {
  contactId: string; contactName: string; pan: string | null; taxPaise: number; coveredPaise: number;
  status: 'done' | 'partial' | 'due' | 'overdue';
  certificates: { id: string; certificateNo: string; issuedOn: string; taxPaise: number; fileId: string | null }[];
}

export interface TdsCertificatesResponse {
  fy: number; quarter: 1 | 2 | 3 | 4; form: string; dueDate: string;
  issued: TdsCertificateRow[]; received: TdsCertificateRow[];
}

export interface TdsLowerCertificate {
  id: string; contactId: string; contactName: string; pan: string | null; sectionCode: string; certificateNo: string;
  ratePct: number; validFrom: string; validTo: string; limitPaise: number | null; usedPaise: number;
  cancelled: boolean; notes: string | null;
}

export interface TdsDeducteePan {
  id: string; name: string; pan: string | null; panStatus: 'unverified' | 'operative' | 'inoperative';
  checkedOn: string | null; section: string | null;
}

export const tdsCertificates = {
  quarter: (fy: number, quarter: number) =>
    api.get<TdsCertificatesResponse>('/api/tds-certificates', { view: 'certificates', fy, quarter }),
  lower: () => api.get<{ certificates: TdsLowerCertificate[] }>('/api/tds-certificates', { view: 'lower' }),
  pans: () => api.get<{ deductees: TdsDeducteePan[] }>('/api/tds-certificates', { view: 'pans' }),
  addLower: (input: {
    contactId: string; sectionCode: string; certificateNo: string; ratePct: number;
    validFrom: string; validTo: string; limitPaise: number | null; notes?: string | null;
  }) => api.post<{ id: string }>('/api/tds-certificates', { action: 'lower-add', ...input }),
  cancelLower: (id: string) => api.post<{ ok: true }>('/api/tds-certificates', { action: 'lower-cancel', id }),
  record: (input: {
    direction: 'issued' | 'received'; contactId: string; fy: number; quarter: number;
    certificateNo: string; issuedOn: string; taxPaise: number; notes?: string | null;
  }) => api.post<{ id: string }>('/api/tds-certificates', { action: 'certificate', ...input }),
  setPan: (contactId: string, status: 'operative' | 'inoperative' | 'unverified', checkedOn: string) =>
    api.post<{ ok: true }>('/api/tds-certificates', { action: 'pan-status', contactId, status, checkedOn }),
};

export interface TdsMonthDeposit {
  month: string; deductedPaise: number; depositedPaise: number; dueDate: string; daysLate: number;
  status: 'paid' | 'short' | 'unpaid' | 'nothing_due';
  challans: { id: string; date: string; bsrCode: string; serial: string; taxPaise: number }[];
}

export interface TdsQuarterResponse {
  fy: number;
  quarter: 1 | 2 | 3 | 4;
  from: string;
  to: string;
  tan: string | null;
  deductor: {
    type: string | null;
    responsible: { name: string | null; designation: string | null; pan: string | null; mobile: string | null; email: string | null };
  };
  returnDueDate: string;
  forms: { form: string; kind: 'resident' | 'non_resident' | 'tcs'; rows: TdsDeducteeRow[]; totalTaxPaise: number }[];
  deposits: { tds: TdsMonthDeposit[]; tcs: TdsMonthDeposit[] };
  issues: { level: 'error' | 'warning'; message: string }[];
  challans: {
    id: string; kind: 'tds' | 'tcs'; forMonth: string; date: string; bsrCode: string; serial: string;
    taxPaise: number; interestPaise: number; feePaise: number; totalPaise: number; bankName: string | null; notes: string | null;
  }[];
}

export const tdsReturns = {
  get: (fy: number, quarter: number) => api.get<TdsQuarterResponse>('/api/tds-returns', { fy, quarter }),
  recordChallan: (input: unknown) => api.post<{ id: string; journalEntryId: string }>('/api/tds-returns', input),
};

// ── Tax rates ────────────────────────────────────────────────────────────────
//
// TDS and TCS by the date each rate took effect. `shipped` means the book still
// uses the rates that came with the software and has not changed any.

export interface TdsRateRow {
  id: string | null;
  code: string;
  actRef: string | null;
  nature: string;
  effectiveFrom: string;
  rateIndividualPct: number;
  rateOtherPct: number;
  rateNoPanPct: number;
  thresholdSinglePaise: number | null;
  thresholdAnnualPaise: number | null;
  onExcessOnly: boolean;
  sourceUrl: string | null;
  verified: boolean;
  verifiedAt: string | null;
}

export interface TcsRateRow {
  id: string | null;
  code: string;
  actRef: string | null;
  nature: string;
  effectiveFrom: string;
  ratePct: number;
  rateNoPanPct: number;
  thresholdPaise: number | null;
  sourceUrl: string | null;
  verified: boolean;
  verifiedAt: string | null;
}

export interface TaxRatesResponse {
  tds: TdsRateRow[];
  tcs: TcsRateRow[];
  shipped: boolean;
  tdsOn?: TdsRateRow[];
  tcsOn?: TcsRateRow[];
}

export const taxRates = {
  get: (date?: string) => api.get<TaxRatesResponse>('/api/tax-rates', date ? { date } : undefined),
  save: (input: unknown) => api.put<{ ok: true }>('/api/tax-rates', input),
  verify: (input: { kind: 'tds' | 'tcs'; code: string; effectiveFrom: string }) =>
    api.post<{ ok: true }>('/api/tax-rates', input),
  remove: (input: { kind: 'tds' | 'tcs'; code: string; effectiveFrom: string }) =>
    api.delete<{ ok: true }>(
      `/api/tax-rates?kind=${input.kind}&code=${encodeURIComponent(input.code)}&effectiveFrom=${input.effectiveFrom}`,
    ),
};

export const hsnCodes = {
  list: (params?: { kind?: 'hsn' | 'sac' | 'all'; prefix?: string; search?: string; activeOnly?: boolean }) =>
    api.get<{ hsnCodes: HsnCodeRow[] }>('/api/hsn-codes', params),
  create: (input: unknown) => api.post<{ id: string; code: string; kind: string }>('/api/hsn-codes', input),
  update: (input: unknown) => api.patch<{ id: string }>('/api/hsn-codes', input),
  remove: (id: string) => api.delete<{ id: string }>(`/api/hsn-codes?id=${encodeURIComponent(id)}`),
  addRate: (input: { hsnCodeId: string; effectiveFrom: string; gstRatePct: number; cessRatePct: number; note?: string | null }) =>
    api.post<{ hsnCodeId: string }>('/api/hsn-codes/rates', input),
  removeRate: (hsnCodeId: string, effectiveFrom: string) =>
    api.delete<{ hsnCodeId: string }>(
      `/api/hsn-codes/rates?hsnCodeId=${encodeURIComponent(hsnCodeId)}&effectiveFrom=${effectiveFrom}`,
    ),
};

// ── Sales documents ──────────────────────────────────────────────────────────
//
// The five documents around an invoice. Estimates, orders and challans post
// nothing; credit notes and retainers post real entries.

export type SalesDocKind = 'estimate' | 'sales-order' | 'challan' | 'credit-note' | 'retainer';

export interface SalesDocRow {
  id: string;
  number: string;
  /** Zoho's Reference# (migration 120). */
  reference?: string | null;
  createdAt?: string | null;
  date: string;
  status: string;
  customerId: string;
  customerName: string;
  subtotalPaise: number;
  totalPaise: number;
  /** Invoiced-so-far on an order, applied-so-far on a credit note or retainer. */
  appliedPaise: number | null;
  /** Cash the customer has settled. Only retainers carry one. */
  paidPaise: number | null;
  /** The second string this kind carries: a reason, a purpose, a description. */
  detail: string | null;
  linkedId: string | null;
  /** A credit note's invoice, by its number. */
  linkedNumber?: string | null;
  expiry: string | null;
  /** Challans and orders: the products on it. */
  items?: { name: string; qty: number; uqc: string | null }[];
  /** Challans and orders: the invoices raised from it. */
  invoices?: { id: string; number: string }[];
  /** A challan: the order it was delivered against. */
  salesOrder?: { id: string; number: string } | null;
  /** An order: where it has got to before the invoice. */
  stage?: 'order' | 'proforma' | 'in_process' | 'ready';
  proformaNumber?: string | null;
  /** An order's: how far its invoices are paid (Zoho's PAYMENT column). */
  payment?: 'paid' | 'partially_paid' | 'unpaid' | null;
}

export interface SalesDocListResponse {
  kind: SalesDocKind;
  documents: SalesDocRow[];
  statusCounts: Record<string, number>;
  summary: { count: number; totalPaise: number; openPaise: number };
}

/** Sales documents Zoho lets you edit and delete from their lists. */
export type EditableSalesKind = 'estimate' | 'sales-order' | 'challan' | 'credit-note';

/** A quote, order, challan or credit note: as saved (for Edit) and as its record shows it (services/sales-doc-record.ts). */
export interface EditableSalesDoc {
  kind?: EditableSalesKind;
  id: string; number: string; status: string; date: string | null;
  branchId: string; customerId: string; customerName?: string | null; placeOfSupply: string | null; supplyType?: string | null; notes: string | null;
  terms?: string | null; referenceNumber?: string | null;
  salespersonId?: string | null; salespersonName?: string | null; projectId?: string | null; projectName?: string | null;
  paymentTerms?: string | null; deliveryMethod?: string | null;
  expiryDate: string | null; expectedShipDate: string | null; challanType: string | null; reason: string | null;
  againstInvoiceId: string | null; warehouseId: string | null; appliedPaise: number;
  stage?: string | null; proformaNumber?: string | null;
  subtotalPaise?: number; cgstPaise?: number; sgstPaise?: number; igstPaise?: number; cessPaise?: number; totalPaise?: number;
  invoicedPaise?: number; balancePaise?: number | null; journalEntryId?: string | null;
  createdAt?: string | null; createdByName?: string | null;
  convertedTo?: { type: string; id: string; number: string } | null;
  sourceEstimate?: { id: string; number: string } | null;
  salesOrder?: { id: string; number: string } | null;
  againstInvoice?: { id: string; number: string } | null;
  invoices?: { id: string; number: string }[];
  challans?: { id: string; number: string }[];
  /** A sales order's purchase orders; a quote's automatic retainer invoices. */
  purchaseOrders?: { id: string; number: string }[];
  retainers?: { id: string; number: string }[];
  /** Zoho's Shipping Charges and Adjustment (migration 124). */
  shippingChargePaise?: number; adjustmentPaise?: number; adjustmentLabel?: string | null;
  /** Reverse charge (quotes and orders): the buyer pays the GST. */
  reverseCharge?: boolean;
  /** A sales order made as a bill of supply: no GST, and its invoice a bill of supply too. */
  billOfSupply?: boolean;
  retainerPct?: number | null;
  lines: {
    lineId?: string; accountId?: string | null;
    itemId: string | null; itemName?: string | null; sku?: string | null; description: string | null; hsnSac: string | null;
    qty: number; uqc: string | null; ratePaise: number; discountPct: number; gstRatePct: number; amountPaise?: number;
    qtyInvoiced?: number; qtyDelivered?: number; qtyCancelled?: number;
  }[];
  /** A credit note's approval (status review 7): none, pending, approved or rejected. */
  approvalStatus?: string | null;
  rejectionReason?: string | null;
}

export interface ExpenseDetail {
  id: string; number: string; date: string; status: string;
  branchId: string; costCentreId: string | null; accountId: string; paidThroughBankAccountId: string;
  vendorId: string | null; amountPaise: number; gstRatePct: number; itcEligibility: 'eligible' | 'ineligible' | 'capital_goods';
  isBillable: boolean; billableCustomerId: string | null; projectId: string | null; reference: string | null; notes: string | null;
  mileage: { km: number; ratePaise: number } | null; billedInvoiceId: string | null; journalEntryId: string | null;
}

/** Zoho's module Preferences (Quotes, Sales Orders, Invoices, Delivery Challans, Credit Notes). */
export type DocPrefType = 'estimate' | 'sales_order' | 'invoice' | 'challan' | 'credit_note';
export interface DocPreferences {
  type: DocPrefType; notes: string | null; terms: string | null;
  settings: { allowEditAfterSending: boolean; onQuoteAccepted?: 'nothing' | 'invoice' | 'sales_order' };
}
export const docPreferences = {
  get: (type: DocPrefType) => api.get<DocPreferences>('/api/settings/document-preferences', { type }),
  save: (input: { type: DocPrefType; notes?: string | null; terms?: string | null; settings?: Partial<DocPreferences['settings']> }) =>
    api.put<DocPreferences>('/api/settings/document-preferences', input),
};

export const salesDocuments = {
  /** A quote, order, challan or credit note as saved, for its Edit dialog. */
  getOne: (kind: EditableSalesKind, id: string) => api.get<EditableSalesDoc>(`/api/sales-documents/${kind}/${id}`),
  /** Zoho's Edit: rewritten in place, same number. */
  update: (kind: EditableSalesKind, id: string, input: unknown) =>
    api.put<{ id: string; number: string; totalPaise: number }>(`/api/sales-documents/${kind}/${id}`, input),
  /** Zoho's Delete. */
  remove: (kind: EditableSalesKind, id: string, reason?: string) =>
    api.delete<{ deleted: true; number: string }>(`/api/sales-documents/${kind}/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
  list: (kind: SalesDocKind, params?: { from?: string; to?: string; status?: string; customerId?: string; search?: string; limit?: number }) =>
    api.get<SalesDocListResponse>('/api/sales-documents', { kind, ...params }),
  create: (input: unknown) =>
    api.post<{ id: string; number: string; totalPaise: number; journalEntryId: string | null; heldForApproval?: boolean; warnings?: string[] }>(
      '/api/sales-documents',
      input,
    ).then((r) => (toastWarnings(r), r)),
  convert: (kind: 'estimate' | 'sales-order', id: string, date: string, dueDate: string, status?: 'draft' | 'approved') =>
    api.patch<{ invoiceId: string; number: string; totalPaise: number; heldForApproval?: boolean }>('/api/sales-documents', {
      action: 'convert', kind, id, date, dueDate, status,
    }),
  /** Quotation → Sales Order. */
  toOrder: (id: string, date: string) =>
    api.patch<{ salesOrderId: string; number: string; totalPaise: number }>('/api/sales-documents', { action: 'to-order', id, date }),
  setStatus: (kind: SalesDocKind, id: string, status: string) =>
    api.patch<{ id: string; status: string }>('/api/sales-documents', {
      action: 'set-status', kind, id, status,
    }),
  /** A draft credit note, posted (Zoho's Convert to Open). */
  openCreditNote: (id: string) =>
    api.patch<{ id: string; number: string; status: string }>('/api/sales-documents', { action: 'open-credit-note', id }),
  /** Zoho's sales order Cancel Items: lines and quantities, or everything left when none are given. */
  cancelItems: (id: string, lines?: { lineId: string; qty: number }[]) =>
    api.patch<{ cancelled: number; status: string }>('/api/sales-documents', { action: 'cancel-items', id, lines }),
  /** Zoho's sales order Convert to Purchase Order. */
  toPurchaseOrder: (id: string, input: { vendorId: string; date: string; expectedDate?: string | null; lineIds?: string[] }) =>
    api.patch<{ purchaseOrderId: string; number: string; totalPaise: number; skipped: number }>('/api/sales-documents', { action: 'to-purchase-order', id, ...input }),
  /** Zoho's quote Create Project. */
  createProject: (id: string, input: { name?: string | null; billingMethod?: 'fixed' | 'project_hours' | 'task_hours' | 'staff_hours'; ratePaise?: number }) =>
    api.patch<{ projectId: string; name: string }>('/api/sales-documents', { action: 'create-project', id, ...input }),
  applyRetainer: (id: string, invoiceId: string, amountPaise?: number) =>
    api.patch<{ appliedPaise: number; journalEntryId: string }>('/api/sales-documents', {
      action: 'apply-retainer', id, invoiceId, amountPaise,
    }),
  refundCreditNote: (id: string, bankAccountId: string, date: string, amountPaise?: number, reference?: string) =>
    api.patch<{ refundedPaise: number; journalEntryId: string }>('/api/sales-documents', {
      action: 'refund-credit-note', id, bankAccountId, date, amountPaise, reference,
    }),
  /** Zoho's "Apply to Invoices": what is left on the credit note, set against open invoices. */
  applyCreditNote: (id: string, date: string, allocations: { invoiceId: string; amountPaise: number }[]) =>
    api.patch<{ appliedPaise: number; status: string }>('/api/sales-documents', { action: 'apply-credit-note', id, date, allocations }),
  voidCreditNote: (id: string, reason?: string) =>
    api.patch<{ id: string; status: string }>('/api/sales-documents', {
      action: 'void-credit-note', id, reason,
    }),
};

// ── Purchase documents ───────────────────────────────────────────────────────

export type PurchaseDocKind = 'purchase-order' | 'vendor-credit';

export interface PurchaseDocRow {
  id: string;
  number: string;
  date: string;
  status: string;
  vendorId: string;
  vendorName: string;
  isMsme: boolean;
  subtotalPaise: number;
  totalPaise: number;
  /** Billed-so-far on an order, applied-so-far on a credit. */
  appliedPaise: number;
  expected: string | null;
  reason: string | null;
  linkedId: string | null;
  /** On an order: the vendor's answer from the portal, if they gave one. */
  vendorResponse?: 'accepted' | 'declined' | null;
  vendorResponseNote?: string | null;
}

export interface PurchaseDocListResponse {
  kind: PurchaseDocKind;
  documents: PurchaseDocRow[];
  statusCounts: Record<string, number>;
  summary: { count: number; totalPaise: number; openPaise: number };
}

export const purchaseDocuments = {
  list: (kind: PurchaseDocKind, params?: { from?: string; to?: string; status?: string; vendorId?: string; search?: string; limit?: number }) =>
    api.get<PurchaseDocListResponse>('/api/purchase-documents', { kind, ...params }),
  create: (input: unknown) =>
    api.post<{ id: string; number: string; totalPaise: number; journalEntryId: string | null }>(
      '/api/purchase-documents',
      input,
    ),
  convert: (id: string, vendorInvoiceNo: string, date: string, dueDate: string) =>
    api.patch<{ billId: string; internalNo: string; totalPaise: number }>('/api/purchase-documents', {
      action: 'convert', id, vendorInvoiceNo, date, dueDate,
    }),
  setStatus: (id: string, status: 'open' | 'closed' | 'cancelled') =>
    api.patch<{ id: string; status: string }>('/api/purchase-documents', {
      action: 'set-status', id, status,
    }),
  refundVendorCredit: (id: string, bankAccountId: string, date: string, amountPaise?: number, reference?: string) =>
    api.patch<{ refundedPaise: number; journalEntryId: string }>('/api/purchase-documents', {
      action: 'refund-vendor-credit', id, bankAccountId, date, amountPaise, reference,
    }),
  voidVendorCredit: (id: string, reason?: string) =>
    api.patch<{ id: string; status: string }>('/api/purchase-documents', {
      action: 'void-vendor-credit', id, reason,
    }),
};

// ── Chart of accounts ────────────────────────────────────────────────────────

export interface AccountRow {
  id: string;
  code: string;
  name: string;
  type: 'asset' | 'liability' | 'equity' | 'income' | 'expense';
  subtype: string | null;
  parentId: string | null;
  description: string | null;
  isSystem: boolean;
  isActive: boolean;
  debitPaise: number;
  creditPaise: number;
  /** Signed in the account's own direction: positive means a normal balance. */
  balancePaise: number;
  lineCount: number;
}

// ── Fixed assets ─────────────────────────────────────────────────────────────

export interface AssetClassRow {
  id: string; name: string; accountId: string; accountName: string; method: 'slm' | 'wdv';
  usefulLifeYears: number; residualPct: number; itBlock: string; itRatePct: number; isIntangible: boolean;
}

export interface AssetRegisterRow {
  id: string; tagNo: string; name: string; classId: string; className: string; branchId: string;
  status: 'cwip' | 'in_use' | 'disposed'; acquiredOn: string; putToUseOn: string | null; disposedOn: string | null;
  location: string | null; custodian: string | null; serialNo: string | null;
  costPaise: number; accumulatedPaise: number; netPaise: number; itcClaimedPaise: number;
  insuranceExpiry: string | null; amcExpiry: string | null; lastVerifiedOn: string | null; flags: string[];
}

export interface AssetDetail {
  asset: {
    id: string; tagNo: string; name: string; description: string | null; serialNo: string | null; location: string | null;
    custodian: string | null; hsnSac: string | null; status: 'cwip' | 'in_use' | 'disposed'; branchId: string;
    acquiredOn: string; putToUseOn: string | null; disposedOn: string | null; disposalKind: 'sold' | 'scrapped' | null;
    disposalValuePaise: number | null; insurancePolicyNo: string | null; insuranceExpiry: string | null;
    amcVendor: string | null; amcExpiry: string | null; notes: string | null; itcClaimedPaise: number;
    className: string; method: 'slm' | 'wdv'; usefulLifeYears: number; residualValuePaise: number | null; residualPct: number;
    openingAccumulatedPaise: number; vendorName: string | null; billNo: string | null; invoiceNo: string | null;
  };
  costs: { id: string; date: string; amountPaise: number; kind: string; description: string | null }[];
  depreciation: { id: string; from: string; to: string; days: number; amountPaise: number; disposal: boolean }[];
  verifications: { id: string; date: string; found: boolean; condition: string | null; location: string | null; notes: string | null; by: string | null }[];
}

export interface DepreciationRunRow {
  id: string; branchId: string | null; branchName: string | null; from: string; to: string;
  totalPaise: number; reversed: boolean; entryId: string | null;
}

export interface ItBlockRow {
  block: string; ratePct: number; openingPaise: number; additionsFullPaise: number; additionsHalfPaise: number;
  salesPaise: number; depreciationPaise: number; closingPaise: number; shortTermGainPaise: number;
}

export const fixedAssets = {
  register: (asOf?: string) =>
    api.get<{ asOf: string; assets: AssetRegisterRow[]; classes: AssetClassRow[] }>('/api/fixed-assets', { view: 'register', asOf }),
  get: (id: string) => api.get<AssetDetail>('/api/fixed-assets', { view: 'asset', id }),
  runs: () => api.get<{ runs: DepreciationRunRow[]; next: { branchId: string; branchName: string; from: string | null }[] }>(
    '/api/fixed-assets', { view: 'runs' }),
  preview: (branchId: string, to: string) => api.get<{
    branchId: number; from: string; to: string; totalPaise: number;
    lines: { assetId: string; tag: string; name: string; from: string; days: number; amountPaise: number }[];
  }>('/api/fixed-assets', { view: 'preview', branchId, to }),
  it: (fy: number) => api.get<{ fy: number; blocks: ItBlockRow[] }>('/api/fixed-assets', { view: 'it', fy }),
  saleAdvice: (id: string, date: string) =>
    api.get<{ itcClaimedPaise: number; minimumTaxPaise: number }>('/api/fixed-assets', { view: 'sale-advice', id, date }),
  act: <T = { ok: true }>(input: Record<string, unknown>) => api.post<T>('/api/fixed-assets', input),
};

export const accounts = {
  list: (params?: { type?: string; search?: string; inactive?: boolean; asOf?: string }) =>
    api.get<{ accounts: AccountRow[] }>('/api/accounts', params),
  create: (input: unknown) => api.post<{ id: string; code: string; name: string }>('/api/accounts', input),
  update: (input: unknown) => api.patch<{ id: string }>('/api/accounts', input),
  remove: (id: string) => api.delete<{ id: string }>(`/api/accounts?id=${encodeURIComponent(id)}`),
};

// ── Audit trail ──────────────────────────────────────────────────────────────

export interface AuditEventRow {
  id: string;
  at: string;
  actorUserId: string | null;
  actorName: string;
  action: string;
  targetType: string;
  targetId: string | null;
  targetLabel: string;
  detail: string;
  /** Why, as the person who made the change said. */
  reason: string | null;
  ip: string | null;
  /** For an edit: each field that changed, with its old and new value. */
  changes: Record<string, { from: unknown; to: unknown }> | null;
}

export interface AuditResponse {
  events: AuditEventRow[];
  targetTypes: { value: string; count: number }[];
  total: number;
  /** The database refuses edits and deletes of the trail and the journal. */
  databaseProtected: boolean;
}

export const audit = {
  list: (params?: {
    targetType?: string; action?: string; actorUserId?: string;
    from?: string; to?: string; search?: string; limit?: number; offset?: number;
  }) => api.get<AuditResponse>('/api/audit', params),
  /** Every row the filters find, for the export dialog: header first; IP addresses only with pii. */
  exportRows: (params: { targetType?: string; action?: string; from?: string; to?: string; search?: string; pii?: boolean }) =>
    api.get<{ header: string[]; rows: string[][]; truncated: boolean }>('/api/audit/export', { ...params, pii: params.pii === false ? '0' : '1' }),
};

// ── Period locks ─────────────────────────────────────────────────────────────

export interface TransactionLockRow {
  module: 'sales' | 'purchases' | 'banking' | 'accountant';
  id: string | null;
  lockedUpto: string | null;
  reason: string | null;
  lockedBy: string | null;
  updatedAt: string | null;
  protectedEntries: number;
}

export const transactionLocks = {
  list: () => api.get<{ locks: TransactionLockRow[] }>('/api/transaction-locks'),
  set: (module: string, lockedUpto: string | null, reason?: string | null) =>
    api.put<{ module: string; lockedUpto: string | null }>('/api/transaction-locks', {
      module, lockedUpto, reason,
    }),
};

// ── Budgets ──────────────────────────────────────────────────────────────────

export interface BudgetRow {
  id: string;
  accountId: string;
  code: string;
  name: string;
  type: string;
  budgetPaise: number;
  actualPaise: number;
  /** Budget less actual: what is left of the year's budget. */
  variancePaise: number;
  pct: number;
  notes: string | null;
  /** The budget spread over the days gone, to the as-at date. */
  budgetToDatePaise: number;
  /** Against the budget to date, plus being good (under on spending, over on income). */
  varianceToDatePaise: number;
  variancePct: number;
  favourable: boolean;
  months: { month: string; budgetPaise: number; actualPaise: number; variancePaise: number }[];
}

export interface BudgetResponse {
  fy: string;
  from: string;
  to: string;
  asOf: string;
  /** How far through the financial year the comparison runs. */
  elapsedPct: number;
  branchId: string | null;
  costCentreId: string | null;
  months: string[];
  rows: BudgetRow[];
  totals: { budgetPaise: number; actualPaise: number; budgetToDatePaise: number; varianceToDatePaise: number };
}

export const budgets = {
  list: (params?: { fy?: string; asOf?: string; branchId?: string; costCentreId?: string }) => api.get<BudgetResponse>('/api/budgets', params),
  set: (fy: string, entries: { accountId: string; amountPaise: number; notes?: string | null }[]) =>
    api.put<{ fy: string; updated: number }>('/api/budgets', { fy, entries }),
};

// ── Period close ─────────────────────────────────────────────────────────────

export interface PeriodCheck {
  id: string;
  label: string;
  detail: string;
  count: number;
  href: string;
  blocking: boolean;
}

export interface PeriodCloseResponse {
  from: string;
  to: string;
  checks: PeriodCheck[];
  passed: number;
  blockers: number;
}

export const periodClose = {
  status: (from: string, to: string) =>
    api.get<PeriodCloseResponse>('/api/period-close', { from, to }),
};

// ── Recurring journals ───────────────────────────────────────────────────────

export interface RecurringJournalRow {
  id: string;
  name: string;
  frequency: 'monthly' | 'quarterly' | 'yearly';
  nextRun: string;
  endDate: string | null;
  debitAccountId: string;
  debitCode: string;
  debitName: string;
  creditAccountId: string;
  creditCode: string;
  creditName: string;
  amountPaise: number;
  memo: string | null;
  isActive: boolean;
  /** Run by the scheduler on its dates. */
  autoRun: boolean;
  /** What stopped the scheduler last time, if anything. */
  lastError: string | null;
  lastPostedAt: string | null;
  isDue: boolean;
}

export const recurringJournals = {
  list: () => api.get<{ profiles: RecurringJournalRow[] }>('/api/recurring-journals'),
  create: (input: unknown) => api.post<{ id: string; name: string }>('/api/recurring-journals', input),
  run: (id: string, date?: string) =>
    api.patch<{ id: string; entryId: string; entryNo: number; postedOn: string }>(
      '/api/recurring-journals',
      { action: 'run', id, date },
    ),
  toggle: (id: string, isActive: boolean) =>
    api.patch<{ id: string; isActive: boolean }>('/api/recurring-journals', {
      action: 'toggle', id, isActive,
    }),
  /** Let the scheduler run it on its dates, or keep it to Run now. */
  auto: (id: string, autoRun: boolean) => api.patch<{ id: string }>('/api/recurring-journals', { action: 'auto', id, autoRun }),
  remove: (id: string) => api.delete<{ id: string }>(`/api/recurring-journals?id=${encodeURIComponent(id)}`),
};

// ── MSME tracker ─────────────────────────────────────────────────────────────

export interface MsmeBillRow {
  billId: string;
  internalNo: string;
  vendorInvoiceNo: string;
  vendorId: string;
  vendorName: string;
  udyamNo: string | null;
  date: string;
  /** The last day to pay without losing the deduction. */
  deadline: string;
  /** 15 without a written agreement; the agreed period otherwise, at most 45. */
  limitDays: number;
  writtenAgreement: boolean;
  categoryKnown: boolean;
  age: number;
  daysLeft: number;
  balancePaise: number;
  totalPaise: number;
  risk: 'breached' | 'critical' | 'safe';
}

export interface MsmeTrackerResponse {
  asOf: string;
  items: MsmeBillRow[];
  summary: {
    breached: number;
    critical: number;
    safe: number;
    atRiskPaise: number;
    totalOwedPaise: number;
    noAgreement: number;
    categoryUnknown: number;
  };
}

export interface MsmeDisallowanceResponse {
  fy: string; yearEnd: string; asOf: string; provisional: boolean;
  rows: {
    billId: string; internalNo: string; vendorName: string; date: string; deadline: string;
    owedAtYearEndPaise: number; paidInTimePaise: number; disallowedPaise: number; stillOwedPaise: number;
  }[];
  totalDisallowedPaise: number;
  allowedThisYear: { billId: string; internalNo: string; vendorName: string; paidPaise: number }[];
  totalAllowedThisYearPaise: number;
}

export interface Msme1Response {
  halfEnd: string; period: string; dueBy: string; totalPaise: number;
  rows: {
    vendorId: string; vendorName: string; pan: string | null; udyamNo: string | null; amountDuePaise: number;
    bills: { internalNo: string; date: string; dueFrom: string; amountPaise: number }[];
  }[];
}

export const msmeTracker = {
  list: () => api.get<MsmeTrackerResponse>('/api/msme-tracker'),
  disallowance: (fy?: number) => api.get<MsmeDisallowanceResponse>('/api/msme-tracker', { view: 'disallowance', fy }),
  msme1: (halfEnd?: string) => api.get<Msme1Response>('/api/msme-tracker', { view: 'msme1', halfEnd }),
};

// ── GST ──────────────────────────────────────────────────────────────────────

export interface Gstr1Row {
  id: string;
  number: string;
  date: string;
  customerName: string;
  gstin: string | null;
  placeOfSupply: string;
  supplyType: string;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
  totalPaise: number;
  reason?: string;
  /** C for a credit note, D for a debit note. */
  noteType?: 'C' | 'D';
  againstNumber?: string | null;
  againstDate?: string | null;
  irnStatus?: string;
  /** Reported with rchrg Y: the recipient pays the GST. */
  reverseCharge?: boolean;
}

export interface Gstr1Response {
  view: 'gstr1';
  period: { month: string; from: string; to: string };
  gstin: string | null;
  b2b: Gstr1Row[];
  b2cl: Gstr1Row[];
  b2cs: Gstr1Row[];
  exports: Gstr1Row[];
  creditNotes: Gstr1Row[];
  hsn: { code: string; description: string | null; uqc: string; qty: number; taxablePaise: number; taxPaise: number }[];
  totals: { taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise: number };
  documentSummary: { from: string; to: string; total: number; cancelled: number };
  issues: { level: 'error' | 'warning'; message: string }[];
  invoiceCount: number;
}

export interface Gstr3bResponse {
  view: 'gstr3b';
  period: { month: string; from: string; to: string };
  gstin: string | null;
  /** Net of credit notes issued in the month. */
  outward: { taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise: number };
  /** GST on advances for services, already inside outward: paid on arrival, taken back when applied. */
  advances: { receivedTaxPaise: number; adjustedTaxPaise: number };
  inwardRcm: { taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise: number };
  itc: {
    cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise: number;
    blockedPaise: number; reversedPaise: number;
    reversedRule42Paise?: number; reversedRule37Paise?: number; reclaimedPaise?: number; importsPaise?: number;
  };
  setOff: {
    head: 'IGST' | 'CGST' | 'SGST' | 'CESS';
    liabilityPaise: number;
    /** Owed under reverse charge: always cash, never credit. */
    rcmPaise: number;
    creditUsedPaise: number;
    cashPaise: number;
  }[];
  totalCashPaise: number;
}

type TaxHead = 'IGST' | 'CGST' | 'SGST' | 'CESS';

/** GSTR-3B table by table, as the portal lays it out (lib/server/gst/gstr3b-form.ts). */
export interface Gstr3bFormResponse {
  view: 'gstr3b-form';
  period: { key: string; label: string; from: string; to: string; months: string[]; quarterly: boolean };
  gstin: string | null;
  legalName: string;
  tradeName: string | null;
  rows: Record<Gstr3bRowKey, Gstr3bHeads & { count: number }>;
  interState: Record<'unregistered' | 'composition' | 'uin', { pos: string; taxablePaise: number; igstPaise: number }[]>;
  itcAvailable: Gstr3bHeads;
  itcReversed: Gstr3bHeads;
  itcNet: Gstr3bHeads;
  inward: { gst: { inter: number; intra: number }; nonGst: { inter: number; intra: number } };
  interestLateFee: { interest: Gstr3bHeads; lateFee: Gstr3bHeads; daysLate: number; basis: string };
  payment: {
    kind: 'forward' | 'rcm'; head: TaxHead; payablePaise: number; itc: Record<TaxHead, number>;
    cashPaise: number; interestPaise: number; lateFeePaise: number;
  }[];
  totals: { liabilityPaise: number; itcUsedPaise: number; cashPaise: number; interestPaise: number; lateFeePaise: number; payablePaise: number };
  creditCarriedForward: Record<TaxHead, number>;
  status: { filed: boolean; filedOn: string | null; arn: string | null; filedBy: string | null; dueDate: string; overdue: boolean };
  notes: string[];
}

export interface Gstr3bDocRow extends Gstr3bHeads {
  row: Gstr3bRowKey;
  docType: string;
  docId: string | null;
  number: string;
  date: string;
  party: string | null;
  gstin: string | null;
  pos: string | null;
  inter: boolean;
  recipient?: 'unregistered' | 'composition' | 'uin' | null;
  href: string | null;
  note?: string;
}

/** A retry the app queued after the portal did not answer: when, and which try of how many. */
export interface QueuedRetry {
  at: string;
  attempt: number;
  of: number;
}

export interface EinvoiceRow {
  id: string;
  invoiceId: string;
  number: string;
  date: string;
  customerName: string;
  gstin: string | null;
  totalPaise: number;
  status: string;
  irn: string | null;
  ackNo: string | null;
  ackDate: string | null;
  /** While the IRN can still be cancelled, when that ends (ISO); otherwise null. */
  cancelUntil: string | null;
  /** A retry queued after the portal did not answer. */
  retry: QueuedRetry | null;
  errorMessage: string | null;
  attempts: number;
  daysLeft: number;
}

/** How far a registration is from registering invoices with the real portal. */
export interface PortalReadinessStep {
  key: 'server' | 'details' | 'credentials' | 'login' | 'first_irn';
  done: boolean;
  todo: string[];
}

export interface BranchPortalReadiness {
  branchId: string;
  name: string;
  gstin: string | null;
  provider: string;
  providerLabel: string;
  environment: 'stand-in' | 'sandbox' | 'production';
  steps: PortalReadinessStep[];
  realIrns: number;
  lastVerifiedAt: string | null;
  lastError: string | null;
}

export interface PortalReadiness {
  connected: boolean;
  filing: boolean;
  branches: BranchPortalReadiness[];
}

export interface EwayBillRow {
  id: string | null;
  /**
   * Goods move on two kinds of document, and only one of them is a sale. A
   * challan covers job work, branch transfers and goods out on approval — no
   * invoice, no revenue, and still a lorry that has to be declared.
   */
  docKind: 'invoice' | 'challan' | 'credit_note';
  docId: string;
  /** Null on a challan row. Use `docKind` and `docId` to address the document. */
  invoiceId: string | null;
  number: string;
  date: string;
  customerName: string;
  placeOfSupply: string;
  totalPaise: number;
  ewayBillNo: string | null;
  status: string;
  vehicleNo: string | null;
  transporterName: string | null;
  distanceKm: number | null;
  /** ISO. Validity runs to midnight of the last day. */
  validUntil: string | null;
  /** ISO, once generated. */
  generatedAt: string | null;
  transportMode: 'road' | 'rail' | 'air' | 'ship';
  extendedCount: number;
  /** Why the last attempt failed, while it stands failed. */
  errorMessage: string | null;
  /** While the bill can still be cancelled, when that ends (ISO). */
  cancelUntil: string | null;
  /** Whether validity can be extended right now, and if not, why. */
  extension: { allowed: boolean; reason: string } | null;
  /** Whether the vehicle can be changed now: generated and not expired. */
  changeable: boolean;
  /** A retry queued after the portal did not answer. */
  retry: QueuedRetry | null;
  /**
   * Whether a bill is actually required, after the state's own threshold and
   * the no-threshold cases. A row can be listed and not required.
   */
  required: boolean;
  requirementReason: string;
  /** Reasons one cannot be generated even though it is needed. */
  blockers: string[];
}

export interface EwayBillCheckResponse {
  label: string;
  assessment: {
    required: boolean;
    reason: string;
    thresholdPaise: number | null;
    blockers: string[];
    warnings: string[];
  };
  missing: string[];
  existingNo: string | null;
  provider: string;
  live: boolean;
}

export interface EinvoicePreviewResponse {
  invoiceId: string;
  number: string;
  payload: unknown;
  preflight: {
    ok: boolean;
    errors: { field: string; message: string; severity: string }[];
    warnings: { field: string; message: string; severity: string }[];
  };
  provider: string;
  live: boolean;
  connected: boolean;
}

export interface ItcMatchRow {
  id: string | null;
  vendorGstin: string;
  vendorName: string | null;
  recipientGstin: string | null;
  docType: 'invoice' | 'credit_note' | 'debit_note' | 'isd' | 'isd_credit' | 'bill_of_entry';
  invoiceNo: string;
  invoiceDate: string;
  portalTaxPaise: number;
  booksTaxPaise: number;
  differencePaise: number;
  matchStatus: 'matched' | 'mismatch' | 'missing_in_books' | 'missing_in_portal';
  billId: string | null;
  billNo: string | null;
  itcAvailable: boolean;
  isReverseCharge: boolean;
  /** Null: no action in IMS, which the portal deems accepted. */
  imsAction: 'accepted' | 'rejected' | 'pending' | null;
  imsNote: string | null;
}

export const gstr2b = {
  /** The parsed contents of the GSTR-2B JSON file downloaded from the portal. */
  import: (file: unknown) =>
    api.post<{ inserted: number; updated: number; skipped: string[]; returnPeriod: string; gstin: string; layout?: '2B' | '2A'; generatedOn?: string | null; byType?: Record<string, number> }>(
      '/api/gst/gstr2b', { action: 'import', file },
    ),
  ims: (ids: string[], imsAction: 'accepted' | 'rejected' | 'pending' | null, note?: string) =>
    api.post<{ updated: number }>('/api/gst/gstr2b', { action: 'ims', ids, imsAction, note }),
};

export interface TdsResponse {
  view: 'tds';
  from: string;
  to: string;
  deducted: {
    section: string; vendorName: string; vendorId: string; pan: string | null;
    billCount: number; taxablePaise: number; tdsPaise: number; ratePct: number;
  }[];
  deductedTotalPaise: number;
  withheldByCustomersPaise: number;
  withheldRows: {
    paymentId: string; number: string; date: string;
    customerName: string; tdsPaise: number; amountPaise: number;
  }[];
}

export interface TaxHeadsRow {
  taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise: number;
}

export interface IffResponse {
  view: 'iff';
  period: { month: string; from: string; to: string };
  gstin: string | null;
  b2b: Gstr1Row[];
  cdnr: Gstr1Row[];
  totals: { b2b: TaxHeadsRow; cdnr: TaxHeadsRow; debitNotes: TaxHeadsRow };
  issues: { level: 'error' | 'warning'; message: string }[];
}

export interface HsnSummaryRow {
  code: string; uqc: string; qty: number; ratePct: number;
  taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise: number;
}

export interface Gstr9Response {
  view: 'gstr9';
  fy: string;
  from: string;
  to: string;
  gstin: string | null;
  table4: {
    b2c: TaxHeadsRow; b2b: TaxHeadsRow; exportsWithTax: TaxHeadsRow; sezWithTax: TaxHeadsRow; advances: TaxHeadsRow;
    rcmInward: TaxHeadsRow; creditNotes: TaxHeadsRow; debitNotes: TaxHeadsRow; total: TaxHeadsRow;
  };
  table5: { exportsLut: number; sezLut: number; exemptOrNil: number; creditNotes: number; total: number };
  table6: {
    inputs: TaxHeadsRow; capitalGoods: TaxHeadsRow; inputServices: TaxHeadsRow;
    rcmUnregistered: TaxHeadsRow; rcmRegistered: TaxHeadsRow; imports: TaxHeadsRow; total: TaxHeadsRow;
  };
  table7: { vendorCreditsPaise: number };
  table8: { asPer2b: TaxHeadsRow; asPerBooks: TaxHeadsRow; difference: TaxHeadsRow };
  table9: { head: 'IGST' | 'CGST' | 'SGST' | 'CESS'; payablePaise: number; paidThroughItcPaise: number; paidInCashPaise: number }[];
  table17: HsnSummaryRow[];
  table18: HsnSummaryRow[];
  notes: string[];
}

export interface Gstr9cLine { ref: string; label: string; paise: number; source: 'books' | 'return' | 'preparer' | 'total' }
export interface Gstr9cReason { source: string; label: string; paise: number }

export interface Gstr9cResponse {
  view: 'gstr9c';
  fy: string; from: string; to: string; gstin: string | null;
  table5: Gstr9cLine[];
  table6: Gstr9cReason[];
  table7: Gstr9cLine[];
  table9: {
    byRate: { ratePct: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise: number }[];
    heads: { head: 'IGST' | 'CGST' | 'SGST' | 'CESS'; booksPaise: number; returnPaise: number; unreconciledPaise: number }[];
    outsideDocuments: Gstr9cReason[];
  };
  table12: Gstr9cLine[];
  table14: { accountId: string; code: string; name: string; itcPaise: number }[];
  unreconciled: { turnoverPaise: number; taxableTurnoverPaise: number; taxPaise: number; itcPaise: number };
  notes: string[];
}

export const gst = {
  gstr1: (period: string, branchId?: string) =>
    api.get<Gstr1Response>('/api/gst', { view: 'gstr1', period, branchId }),
  gstr3b: (period: string, branchId?: string) =>
    api.get<Gstr3bResponse>('/api/gst', { view: 'gstr3b', period, branchId }),
  /** `ret` is a month (yyyy-mm) or, for a quarterly filer, a quarter (yyyy-Qn). */
  gstr3bForm: (ret: string, branchId?: string) =>
    api.get<Gstr3bFormResponse>('/api/gst', { view: 'gstr3b-form', ret, branchId }),
  gstr3bDocs: (ret: string, row: string, extra: { recipient?: string; pos?: string; branchId?: string } = {}) =>
    api.get<{ row: string; documents: Gstr3bDocRow[] }>('/api/gst', { view: 'gstr3b-docs', ret, row, ...extra }),
  /** The return in the GSTN's own JSON schema. */
  gstr3bFile: (ret: string, branchId?: string) =>
    api.get<Record<string, unknown>>('/api/gst', { view: 'gstr3b-file', ret, branchId }),
  iff: (period: string, branchId?: string) => api.get<IffResponse>('/api/gst', { view: 'iff', period, branchId }),
  /** The file the portal's Prepare offline → Upload takes, built from the invoice lines. */
  gstr1File: (period: string, scope: 'gstr1' | 'iff' = 'gstr1', branchId?: string) =>
    api.get<Record<string, unknown>>('/api/gst', { view: 'gstr1-file', period, scope, branchId }),
  /** `fy` is the year the financial year starts in: 2026 for 2026-27. */
  gstr9: (fy: number, branchId?: string) => api.get<Gstr9Response>('/api/gst', { view: 'gstr9', fy, branchId }),
  /** The reconciliation statement: the books beside GSTR-9. */
  gstr9c: (fy: number, branchId?: string) => api.get<Gstr9cResponse>('/api/gst', { view: 'gstr9c', fy, branchId }),
  einvoices: (status?: string) =>
    api.get<{ einvoices: EinvoiceRow[]; statusCounts: Record<string, number>; portal: PortalReadiness }>('/api/gst', {
      view: 'einvoices', status,
    }),
  ewayBills: () => api.get<{ ewayBills: EwayBillRow[] }>('/api/gst', { view: 'eway-bills' }),
  itc: (period: string) =>
    api.get<{ period: string; rows: ItcMatchRow[]; summary: Record<string, number> & { atRiskPaise: number } }>(
      '/api/gst',
      { view: 'itc', period },
    ),
  tds: (from?: string, to?: string) => api.get<TdsResponse>('/api/gst', { view: 'tds', from, to }),
  /** Build and check an invoice without submitting it — costs no attempt. */
  einvoicePreview: (invoiceId: string) =>
    api.get<EinvoicePreviewResponse>('/api/gst', { view: 'einvoice-preview', invoiceId }),
  ewayCheck: (doc: { docKind: 'invoice' | 'challan' | 'credit_note'; docId: string }) =>
    api.get<EwayBillCheckResponse>('/api/gst', {
      view: 'eway-check',
      invoiceId: doc.docKind === 'invoice' ? doc.docId : undefined,
      challanId: doc.docKind === 'challan' ? doc.docId : undefined,
      creditNoteId: doc.docKind === 'credit_note' ? doc.docId : undefined,
    }),
  submitEinvoice: (invoiceId: string) =>
    api.post<{
      irn: string;
      ackNo: string;
      status: string;
      provider: string;
      /** False when nothing was actually filed with any portal. */
      live: boolean;
      warnings: string[];
      /** Set when the portal issued an e-way bill from the same call. */
      ewayBillNo: string | null;
    }>('/api/gst', { action: 'submit-einvoice', invoiceId }),
  /** Cancel an IRN within 24 hours of issue. The invoice is voided with it. */
  cancelEinvoice: (invoiceId: string, reason: '1' | '2' | '3' | '4', remark: string) =>
    api.post<{ irn: string; cancelledAt: string; provider: string; live: boolean; recovered: boolean }>(
      '/api/gst',
      { action: 'cancel-einvoice', invoiceId, reason, remark },
    ),
  generateEwayBill: (input: {
    /** Exactly one of these. A challan moves goods just as an invoice does. */
    invoiceId?: string;
    challanId?: string;
    /** Goods coming back on a sales return. */
    creditNoteId?: string;
    vehicleNo?: string | null;
    transporterId?: string | null;
    transporterName?: string | null;
    transportDocNo?: string | null;
    transportDocDate?: string | null;
    distanceKm?: number | null;
    transportMode?: 'road' | 'rail' | 'air' | 'ship';
    isOverDimensional?: boolean;
  }) =>
    api.post<{
      ewayBillNo: string;
      status: string;
      /** yyyy-mm-dd HH:mm:ss. Runs to midnight of the last day. */
      validUntil: string;
      provider: string;
      live: boolean;
      assessment: { required: boolean; reason: string };
    }>('/api/gst', { action: 'generate-eway-bill', ...input }),
  /** A new vehicle for a bill still valid: Part B again. The expiry does not move. */
  changeEwayVehicle: (input: {
    ewayBillId: string;
    vehicleNo?: string | null;
    transportMode?: 'road' | 'rail' | 'air' | 'ship';
    transportDocNo?: string | null;
    transportDocDate?: string | null;
    fromPlace: string;
    reason: '1' | '2' | '3' | '4';
    remark?: string;
  }) =>
    api.post<{
      ewayBillNo: string;
      vehicleNo: string | null;
      validUntil: string | null;
      extendedCount: number;
      provider: string;
      live: boolean;
    }>('/api/gst', { action: 'update-eway-vehicle', ...input }),
  /** More time, only in the 8 hours either side of expiry. */
  extendEwayBill: (input: {
    ewayBillId: string;
    remainingDistanceKm: number;
    fromPlace: string;
    fromPincode: string;
    reason: '1' | '2' | '4' | '5' | '99';
    remark?: string;
    consignment: 'in_movement' | 'in_transit';
    vehicleNo?: string | null;
  }) =>
    api.post<{
      ewayBillNo: string;
      vehicleNo: string | null;
      validUntil: string;
      extendedCount: number;
      provider: string;
      live: boolean;
    }>('/api/gst', { action: 'extend-eway-bill', ...input }),
  /** Within 24 hours of generation. The document itself is not touched. */
  cancelEwayBill: (ewayBillId: string, reason: '1' | '2' | '3' | '4', remark: string) =>
    api.post<{ ewayBillNo: string; cancelledAt: string; provider: string; live: boolean; recovered: boolean }>(
      '/api/gst',
      { action: 'cancel-eway-bill', ewayBillId, reason, remark },
    ),
};

// ── Recurring invoices ───────────────────────────────────────────────────────

export interface RecurringInvoiceRow {
  id: string;
  name: string;
  customerId: string;
  customerName: string;
  frequency: 'weekly' | 'monthly' | 'quarterly' | 'yearly';
  startDate: string;
  endDate: string | null;
  nextRun: string;
  paymentTerms: string | null;
  autoSend: boolean;
  isActive: boolean;
  /** Run by the scheduler on its dates. */
  autoRun: boolean;
  /** What stopped the scheduler last time, if anything. */
  lastError: string | null;
  lastGeneratedAt: string | null;
  lineCount: number;
  taxablePaise: number;
  totalPaise: number;
  isDue: boolean;
  /** Zoho's FREQUENCY and STATUS (migration 123). */
  every?: number;
  repeatLabel?: string;
  status?: 'active' | 'stopped' | 'expired';
}

/** One profile as its record and Edit form have it (/api/recurring-invoices/[id]). */
export interface RecurringProfileDetail {
  id: string; name: string; orderNumber: string | null; branchId: string;
  /** Zoho's Entity type, the totals' Shipping Charges and adjustment, and the Rounding Off Preference (migration 126). */
  entityType: 'invoice' | 'bill_of_supply';
  shippingChargePaise: number; adjustmentPaise: number; adjustmentLabel: string; roundOff: 'none' | 'whole';
  subTotalPaise: number; taxPaise: number; roundOffPaise: number;
  customerId: string; customerName: string; customerEmail: string | null;
  salespersonId: string | null; salespersonName: string | null;
  frequency: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly'; every: number; repeatLabel: string;
  startDate: string; endDate: string | null; nextRun: string | null; lastGeneratedAt: string | null;
  paymentTerms: string | null;
  lines: { itemId: number | null; description: string | null; qty: number; ratePaise: number; gstRatePct: number; hsnSac: string | null; discountPct?: number }[];
  notes: string | null; terms: string | null;
  priceListId: string | null; priceListName: string | null;
  projects: { id: string; name: string }[];
  paymentLink: boolean;
  createAsDraft: boolean; autoSend: boolean; autoRun: boolean; isActive: boolean; lastError: string | null;
  status: 'active' | 'stopped' | 'expired';
  amountPaise: number; remainingCycles: number | null;
  invoices: { id: string; number: string; date: string; status: string; totalPaise: number; balancePaise: number }[];
  unpaidPaise: number;
  activities: { at: string; actor: string | null; action: string; detail: string | null }[];
}

export const recurringInvoices = {
  list: () => api.get<{ profiles: RecurringInvoiceRow[] }>('/api/recurring-invoices'),
  create: (input: unknown) => api.post<{ id: string; name: string }>('/api/recurring-invoices', input),
  get: (id: string) => api.get<RecurringProfileDetail>(`/api/recurring-invoices/${id}`),
  /** Zoho's Edit: the profile's terms change from the next invoice on. */
  update: (id: string, input: unknown) => api.put<{ id: string }>(`/api/recurring-invoices/${id}`, input),
  run: (id: string, date?: string) =>
    api.patch<{ id: string; invoiceId: string; number: string; totalPaise: number; autoSent: boolean }>(
      '/api/recurring-invoices',
      { action: 'run', id, date },
    ),
  toggle: (id: string, isActive: boolean) =>
    api.patch<{ id: string; isActive: boolean }>('/api/recurring-invoices', {
      action: 'toggle', id, isActive,
    }),
  /** Let the scheduler run it on its dates, or keep it to Run now. */
  auto: (id: string, autoRun: boolean) => api.patch<{ id: string }>('/api/recurring-invoices', { action: 'auto', id, autoRun }),
  remove: (id: string) => api.delete<{ id: string }>(`/api/recurring-invoices?id=${encodeURIComponent(id)}`),
};

// ── Custom fields, contact persons, comments ────────────────────────────────

export type CustomFieldEntity = 'contact' | 'item' | 'invoice' | 'estimate' | 'sales_order' | 'bill' | 'purchase_order' | 'expense' | 'project';
export interface CustomFieldDefinition {
  id: string; entity: CustomFieldEntity; label: string; key: string; type: 'text' | 'number' | 'date' | 'select' | 'checkbox';
  options: string[]; required: boolean; showOnPdf: boolean; order: number; isActive: boolean;
}
export interface CustomFieldValue {
  fieldId: string; key: string; label: string; type: CustomFieldDefinition['type']; options: string[];
  required: boolean; showOnPdf: boolean; value: string | null;
}
export const customFields = {
  list: (entity?: CustomFieldEntity) => api.get<{ fields: CustomFieldDefinition[] }>('/api/custom-fields', entity ? { entity } : undefined),
  save: (input: unknown) => api.post<{ id: string }>('/api/custom-fields', input),
  values: (entity: CustomFieldEntity, id: string) => api.get<{ values: CustomFieldValue[] }>('/api/custom-fields/values', { entity, id }),
  setValues: (entity: CustomFieldEntity, id: string, values: Record<string, string | null>) => api.put<{ ok: true }>('/api/custom-fields/values', { entity, id, values }),
};

export interface ContactPerson {
  id: string | null; salutation: string | null; name: string; email: string | null; phone: string | null;
  designation: string | null; department: string | null; isPrimary: boolean; receivesDocuments: boolean;
  /** Zoho's first and last name and mobile; `name` is the whole of it. */
  firstName?: string | null; lastName?: string | null; mobile?: string | null;
}

export type ContactTxKind =
  | 'invoice' | 'payment_received' | 'estimate' | 'retainer_invoice' | 'sales_order' | 'challan' | 'recurring_invoice'
  | 'expense' | 'recurring_expense' | 'project' | 'journal' | 'bill' | 'credit_note'
  | 'payment_made' | 'purchase_order' | 'vendor_credit' | 'recurring_bill';
export interface ContactTxRow {
  kind: ContactTxKind; id: string; date: string | null; number: string; ref: string | null;
  amountPaise: number; balancePaise: number | null; status: string;
  /** The "Status:" filter options this row falls under, lower-cased (services/contact-activity.ts). */
  filters: string[];
  extra?: Record<string, string | number | null>;
}
export type IncomePeriod = 'this_fy' | 'prev_fy' | 'last_12' | 'last_6';
/** A customer's or vendor's record beyond the master: Transactions, the Income chart, Mails. */
export const contactActivity = {
  transactions: (id: string, side: 'customer' | 'vendor') =>
    api.get<{ rows: ContactTxRow[] }>(`/api/contacts/${encodeURIComponent(id)}/activity`, { view: 'transactions', side }),
  income: (id: string, side: 'customer' | 'vendor', period: IncomePeriod, basis: 'accrual' | 'cash') =>
    api.get<{ months: { month: string; amountPaise: number }[] }>(`/api/contacts/${encodeURIComponent(id)}/activity`, { view: 'income', side, period, basis }),
  mails: (id: string) =>
    api.get<{ mails: { id: string; at: string; to: string; subject: string; status: string; docType: string | null; docId: string | null }[] }>(`/api/contacts/${encodeURIComponent(id)}/activity`, { view: 'mails' }),
};
export const contactPersons = {
  list: (contactId: string) => api.get<{ persons: ContactPerson[] }>(`/api/contacts/${contactId}/persons`),
  save: (contactId: string, persons: ContactPerson[]) => api.put<{ ok: true }>(`/api/contacts/${contactId}/persons`, { persons }),
};

export type CommentTarget = 'invoice' | 'estimate' | 'sales_order' | 'credit_note' | 'challan' | 'contact' | 'bill' | 'purchase_order' | 'expense' | 'vendor_credit' | 'payment' | 'journal_entry' | 'project';
export const comments = {
  list: (targetType: CommentTarget, targetId: string) => api.get<{
    comments: { id: string; author: string; body: string; at: string }[];
    history: { id: string; action: string; actor: string | null; detail: string | null; reason: string | null; at: string }[];
  }>('/api/comments', { targetType, targetId }),
  add: (targetType: CommentTarget, targetId: string, text: string) => api.post<{ id: string }>('/api/comments', { targetType, targetId, body: text }),
};

// ── Projects and timesheets (services/projects.ts) ───────────────────────────

export type BillingMethod = 'fixed' | 'project_hours' | 'task_hours' | 'staff_hours';

export interface ProjectFigures {
  loggedMinutes: number; billableMinutes: number; unbilledMinutes: number;
  billedPaise: number; timeCostPaise: number; expenseCostPaise: number; profitPaise: number;
}

export interface ProjectRow extends ProjectFigures {
  id: string; name: string; code: string | null; customerId: string; customerName: string;
  billingMethod: BillingMethod; ratePaise: number; fixedAmountPaise: number; budgetHours: number | null;
  status: 'active' | 'completed' | 'archived'; startDate: string | null; endDate: string | null;
}

export interface TimeEntryRow {
  id: string; date: string; minutes: number; notes: string | null; billable: boolean;
  userId: string; userName: string; taskName: string | null; invoiceId: string | null; invoiceNumber: string | null;
  projectId?: string; projectName?: string; customerName?: string; taskId?: string | null;
  /** With timesheet approval on: waiting, approved, or turned back; null when logged while it was off. */
  approvalStatus?: 'pending' | 'approved' | 'rejected' | null; approvalNote?: string | null; approvedBy?: string | null;
}

/** A person's running timer (app/api/time-entries/timer). */
export interface RunningTimer { id: string; projectId: string; projectName: string; taskId: string | null; taskName: string | null; notes: string | null; billable: boolean; startedAt: string }

export interface ProjectDetail {
  project: {
    id: string; name: string; code: string | null; description: string | null; customerId: string; customerName: string;
    billingMethod: BillingMethod; ratePaise: number; fixedAmountPaise: number; budgetHours: number | null; budgetAmountPaise: number | null;
    sacCode: string | null; gstRatePct: number; status: 'active' | 'completed' | 'archived'; startDate: string | null; endDate: string | null;
  };
  tasks: { id: string; name: string; ratePaise: number; billable: boolean; isActive: boolean }[];
  users: { userId: string; name: string; ratePaise: number; costRatePaise: number }[];
  entries: TimeEntryRow[];
  expenses: { id: string; number: string; date: string; notes: string | null; totalPaise: number; billable: boolean; billed: boolean; status: string }[];
  invoices: { id: string; number: string; date: string; status: string; subtotalPaise: number; totalPaise: number }[];
  figures: ProjectFigures;
  unbilled: {
    method: BillingMethod;
    time: { label: string; minutes: number; ratePaise: number; amountPaise: number; entries: number }[];
    expenses: { id: string; number: string; date: string; notes: string | null; amountPaise: number }[];
    fixed: { feePaise: number; billedPaise: number; leftPaise: number } | null;
    totalPaise: number;
  };
}

export const projects = {
  list: (params?: { status?: 'active' | 'completed' | 'archived' | 'all'; customerId?: string }) =>
    api.get<{ projects: ProjectRow[] }>('/api/projects', params),
  get: (id: string) => api.get<ProjectDetail>(`/api/projects/${id}`),
  save: (input: unknown) => api.post<{ id: string }>('/api/projects', input),
  bill: (id: string, input: { date: string; dueDate: string; through?: string; includeExpenses?: boolean; fixedPaise?: number; status?: 'draft' | 'approved' }) =>
    api.post<{ invoiceId: string; number: string; totalPaise: number; hoursBilled: number; warnings?: string[] }>(`/api/projects/${id}`, { action: 'bill', ...input }),
  setStatus: (id: string, status: 'active' | 'completed' | 'archived') => api.post<{ id: string }>(`/api/projects/${id}`, { action: 'status', status }),
};

export const timeEntries = {
  list: (params?: { from?: string; to?: string; projectId?: string; userId?: string; mine?: boolean; approvals?: boolean }) =>
    api.get<{ entries: TimeEntryRow[]; ownOnly: boolean; approvalOn: boolean; canApprove: boolean }>('/api/time-entries', params),
  timer: () => api.get<{ timer: RunningTimer | null }>('/api/time-entries/timer'),
  startTimer: (input: { projectId: string; taskId?: string | null; notes?: string | null; billable?: boolean }) =>
    api.post<{ timer: RunningTimer }>('/api/time-entries/timer', { action: 'start', ...input }),
  stopTimer: (notes?: string | null) => api.post<{ entryId: string | null; minutes: number }>('/api/time-entries/timer', { action: 'stop', notes }),
  discardTimer: () => api.post<{ entryId: null; minutes: 0 }>('/api/time-entries/timer', { action: 'discard' }),
  decide: (ids: string[], decision: 'approved' | 'rejected', note?: string | null) =>
    api.post<{ count: number }>('/api/time-entries/approve', { ids, decision, note }),
  log: (input: { projectId: string; taskId?: string | null; userId?: string | null; date: string; minutes: number; notes?: string | null; billable?: boolean }) =>
    api.post<{ id: string }>('/api/time-entries', input),
  remove: (id: string) => api.delete<{ id: string }>(`/api/time-entries?id=${encodeURIComponent(id)}`),
};

/** A recurring bill or expense profile (app/api/recurring-purchases). */
export interface RecurringPurchaseRow {
  id: string;
  kind: 'bill' | 'expense';
  name: string;
  vendorId: string | null;
  vendorName: string | null;
  paidThrough: string | null;
  frequency: string;
  startDate: string;
  endDate: string | null;
  nextRun: string;
  dueDays: number;
  autoRun: boolean;
  isActive: boolean;
  lastGeneratedAt: string | null;
  lastError: string | null;
  totalPaise: number;
  isDue: boolean;
  /** For Edit: a bill profile's lines, an expense profile's expense, as written. */
  lines: { itemId: string | null; accountId: string | null; description: string | null; qty: number; ratePaise: number; gstRatePct: number; hsnSac: string | null }[] | null;
  expense: { accountId: string; amountPaise: number; gstRatePct: number; itcEligibility: 'eligible' | 'ineligible' | 'capital_goods'; notes: string | null; paidThroughBankAccountId: string | null } | null;
}

export const recurringPurchases = {
  list: () => api.get<{ profiles: RecurringPurchaseRow[] }>('/api/recurring-purchases'),
  create: (input: unknown) => api.post<{ id: string; name: string }>('/api/recurring-purchases', input),
  run: (id: string, date?: string) =>
    api.patch<{ id: string; kind: 'bill' | 'expense'; docId: string; number: string; totalPaise: number }>('/api/recurring-purchases', { action: 'run', id, date }),
  toggle: (id: string, isActive: boolean) => api.patch<{ id: string }>('/api/recurring-purchases', { action: 'toggle', id, isActive }),
  auto: (id: string, autoRun: boolean) => api.patch<{ id: string }>('/api/recurring-purchases', { action: 'auto', id, autoRun }),
  update: (id: string, input: unknown) => api.put<{ id: string; name: string; nextRun: string }>(`/api/recurring-purchases/${id}`, input),
  remove: (id: string, reason?: string | null) =>
    api.delete<{ deleted: true; name: string }>(`/api/recurring-purchases/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
};

// ── Inventory ────────────────────────────────────────────────────────────────

export interface StockRow {
  itemId: string;
  name: string;
  sku: string | null;
  uqc: string;
  openingQty: number;
  boughtQty: number;
  soldQty: number;
  /** Taken back on credit notes. */
  returnedQty: number;
  adjustedQty: number;
  /** Sent back to suppliers on vendor credits with goods. */
  sentBackQty?: number;
  qty: number;
  reorderLevel: number;
  minLevel: number;
  altUqc: string | null;
  altFactor: number | null;
  unitCostPaise: number;
  valuePaise: number;
  standardCostPaise: number | null;
  varianceValuePaise: number | null;
  stockGroupId: string | null;
  valuation: 'average' | 'fifo';
}

export interface StockResponse {
  view: 'stock';
  asOf: string;
  items: StockRow[];
  summary: {
    totalValuePaise: number;
    lowStock: number;
    belowMinimum: number;
    outOfStock: number;
    negative: number;
    tracked: number;
  };
}

export interface StockAdjustmentRow {
  id: string;
  date: string;
  itemId: string;
  itemName: string;
  sku: string | null;
  uqc: string;
  qtyDelta: number;
  reason: string;
  notes: string | null;
  warehouseName: string | null;
  userName: string | null;
  valuePaise: number;
  journalEntryId: string | null;
}

export interface WarehouseRow {
  id: string;
  name: string;
  code: string | null;
  address: string | null;
  branchId: string | null;
  branchName: string | null;
  isPrimary: boolean;
  isActive: boolean;
}

export const inventory = {
  stock: () => api.get<StockResponse>('/api/inventory', { view: 'stock' }),
  adjustments: (itemId?: string) =>
    api.get<{ adjustments: StockAdjustmentRow[] }>('/api/inventory', { view: 'adjustments', itemId }),
  warehouses: () => api.get<{ warehouses: WarehouseRow[] }>('/api/inventory', { view: 'warehouses' }),
  adjust: (input: unknown) =>
    api.post<{ id: string; valuePaise: number; journalEntryId: string | null }>('/api/inventory', input),
  createWarehouse: (input: unknown) => api.put<{ id: string; name: string }>('/api/inventory', input),
};

// ── Reports ──────────────────────────────────────────────────────────────────

export interface AccountBalanceRow {
  accountId: string;
  code: string;
  name: string;
  type: 'asset' | 'liability' | 'equity' | 'income' | 'expense';
  subtype: string | null;
  debitPaise: number;
  creditPaise: number;
  /** Signed in the account's own direction: positive means a normal balance. */
  balancePaise: number;
}

export interface TrialBalanceReport {
  report: 'trial-balance';
  asOf: string;
  rows: (AccountBalanceRow & { debitSide: number; creditSide: number })[];
  totalDebit: number;
  totalCredit: number;
  balanced: boolean;
}

export interface ProfitAndLossReport {
  report: 'profit-and-loss';
  incomeRows: AccountBalanceRow[];
  expenseRows: AccountBalanceRow[];
  totalIncome: number;
  totalExpense: number;
  openingStockPaise: number;
  closingStockPaise: number;
  costOfGoodsSoldPaise: number;
  grossProfit: number;
  netProfit: number;
  from: string;
  to: string;
}

export interface BalanceSheetReport {
  report: 'balance-sheet';
  assetRows: AccountBalanceRow[];
  liabilityRows: AccountBalanceRow[];
  equityRows: AccountBalanceRow[];
  totalAssets: number;
  totalLiabilities: number;
  totalEquity: number;
  closingStockPaise: number;
  priorYearsEarnings: number;
  currentPeriodEarnings: number;
  fyStart: string;
  balanced: boolean;
  asOf: string;
}

export interface GeneralLedgerReport {
  report: 'general-ledger';
  account: { id: string; code: string; name: string; type: string };
  from: string;
  to: string;
  openingPaise: number;
  closingPaise: number;
  /** Lines left out because the entry was undone on its own date (shown again with showReversed). */
  hiddenReversed?: number;
  lines: {
    entryId: string; entryNo: number; date: string; memo: string | null;
    description: string | null; sourceType: string; sourceId: string | null; debitPaise: number;
    creditPaise: number; runningPaise: number; contactName: string | null;
    reversalOf?: { entryId: string; entryNo: number } | null;
    reversedBy?: { entryId: string; entryNo: number } | null;
  }[];
}

export interface AgeingReport {
  report: 'ar-ageing' | 'ap-ageing';
  asOf: string;
  side: 'receivable' | 'payable';
  rows: { contactId: string; name: string; buckets: Record<string, number>; totalPaise: number }[];
  totals: Record<string, number>;
  grandTotalPaise: number;
}

export const AGEING_BUCKETS = ['Current', '1–15', '16–30', '31–45', '46–60', '60+'] as const;

// ── Analysis reports ─────────────────────────────────────────────────────────
//
// The statements above say what the books hold. These say what that means —
// who owes what, which items sell, how fast money arrives. Every one is an
// aggregate over the same journal and documents, so none can contradict a
// statement.

interface Period { from: string; to: string }

export interface PartyBalanceRow {
  contactId: string;
  name: string;
  gstin: string | null;
  isMsme: boolean;
  invoicedPaise: number;
  receivedPaise: number;
  outstandingPaise: number;
  documentCount: number;
}

export interface SalesByRow {
  key: string;
  name: string;
  /** GSTIN for a party, SKU for an item, email for a salesperson. */
  detail: string | null;
  taxablePaise: number;
  taxPaise: number;
  totalPaise: number;
  qty: number;
  count: number;
}

export interface PartyBalancesReport extends Period {
  report: 'customer-balances' | 'vendor-balances';
  rows: PartyBalanceRow[];
}

export interface SalesByReport extends Period {
  report: 'sales-by-customer' | 'sales-by-item' | 'sales-by-salesperson' | 'purchases-by-vendor';
  rows: SalesByRow[];
}

export interface ExpensesByCategoryReport extends Period {
  report: 'expenses-by-category';
  rows: { accountId: string; code: string; name: string; amountPaise: number; count: number }[];
}

export interface AccountTypeSummaryReport {
  report: 'account-type-summary';
  asOf: string;
  rows: {
    type: string; accounts: number; totalAccounts: number;
    debitPaise: number; creditPaise: number; netPaise: number;
  }[];
}

/** Sources and applications of funds (lib/server/reports/fund-flow.ts). */
export interface FundFlowReport {
  from: string; to: string;
  sources: { label: string; amountPaise: number }[];
  applications: { label: string; amountPaise: number }[];
  totalSourcesPaise: number; totalApplicationsPaise: number;
  operations: { profitPaise: number; depreciationPaise: number; lossOnSalePaise: number; totalPaise: number };
  workingCapital: { lines: { label: string; openingPaise: number; closingPaise: number; increasePaise: number; decreasePaise: number }[]; openingPaise: number; closingPaise: number; changePaise: number };
  balanced: boolean;
}

export interface CashFlowReport extends Period {
  report: 'cash-flow';
  openingPaise: number;
  closingPaise: number;
  operatingPaise: number;
  investingPaise: number;
  financingPaise: number;
  rows: { label: string; group: string; amountPaise: number }[];
}

export interface BusinessRatiosReport extends Period {
  report: 'business-ratios';
  ratios: {
    key: string; label: string; value: number;
    unit: 'pct' | 'ratio' | 'days'; explain: string; good: boolean | null;
  }[];
}

export interface MovementOfEquityReport extends Period {
  report: 'movement-of-equity';
  opening: number;
  closing: number;
  rows: { label: string; amountPaise: number }[];
}

export interface RefundHistoryReport extends Period {
  report: 'refund-history';
  rows: {
    id: string; direction: 'out' | 'in'; date: string; number: string;
    party: string; reason: string; againstNumber: string | null;
    amountPaise: number; bankName: string | null;
  }[];
}

export interface TimeToGetPaidReport extends Period {
  report: 'time-to-get-paid';
  rows: {
    invoiceId: string; number: string; customer: string; date: string;
    dueDate: string; settledOn: string; days: number; vsTerms: number; totalPaise: number;
  }[];
  averageDays: number;
  onTimePct: number;
}

export interface ScheduleIIILine {
  key: string;
  group?: string;
  label: string;
  currentPaise: number;
  previousPaise: number;
  accounts: { accountId: string; code: string; name: string; currentPaise: number; previousPaise: number }[];
}

export interface ScheduleIIIAgeing {
  buckets: string[];
  rows: { category: string; amounts: number[]; totalPaise: number }[];
  totalPaise: number;
}

export interface ScheduleIIIBalanceSheetReport {
  report: 'schedule-iii-balance-sheet';
  asOf: string;
  previousAsOf: string;
  equityAndLiabilities: ScheduleIIILine[];
  assets: ScheduleIIILine[];
  /** Missing from replies recorded before 2026-11-25. */
  fyStart?: string;
  totals: { equityAndLiabilities: [number, number]; assets: [number, number] };
  msmePayablesPaise: number;
  receivablesAgeing: ScheduleIIIAgeing;
  payablesAgeing: ScheduleIIIAgeing;
  balanced: boolean;
}

export interface ScheduleIIIProfitAndLossReport {
  report: 'schedule-iii-profit-and-loss';
  from: string;
  to: string;
  previous: { from: string; to: string };
  income: ScheduleIIILine[];
  expenses: ScheduleIIILine[];
  totalIncome: [number, number];
  totalExpenses: [number, number];
  profitBeforeTax: [number, number];
  profitForThePeriod: [number, number];
}

/** A category of a grouped statement (lib/server/reports/statement-groups.ts). */
export interface StatementGroup {
  key: string;
  label: string;
  lines: { accountId: string; code: string; name: string; amountPaise: number; computed?: boolean }[];
  groups?: StatementGroup[];
  totalPaise: number;
}

export interface GroupedProfitAndLossReport {
  from: string;
  to: string;
  operatingIncome: StatementGroup;
  costOfGoodsSold: StatementGroup;
  grossProfitPaise: number;
  operatingExpense: StatementGroup;
  operatingProfitPaise: number;
  nonOperatingIncome: StatementGroup;
  nonOperatingExpense: StatementGroup;
  netProfitPaise: number;
  openingStockPaise: number;
  closingStockPaise: number;
}

export interface GroupedBalanceSheetReport {
  asOf: string;
  fyStart: string;
  assets: StatementGroup;
  liabilities: StatementGroup;
  equities: StatementGroup;
  totalLiabilitiesAndEquitiesPaise: number;
  balanced: boolean;
}

export const reports = {
  /** Grouped by category as Zoho Books groups them; the horizontal layout reads the same. */
  // basis: Zoho's "Report basis" — accrual (the default) or cash, counted when paid.
  groupedProfitAndLoss: (from: string, to: string, branchId?: string, basis?: 'accrual' | 'cash') =>
    api.get<GroupedProfitAndLossReport>('/api/reports', { report: 'profit-and-loss-grouped', from, to, branchId, basis }),
  groupedBalanceSheet: (to: string, branchId?: string, basis?: 'accrual' | 'cash') =>
    api.get<GroupedBalanceSheetReport>('/api/reports', { report: 'balance-sheet-grouped', to, branchId, basis }),
  scheduleIIIBalanceSheet: (to: string, branchId?: string, basis?: 'accrual' | 'cash') =>
    api.get<ScheduleIIIBalanceSheetReport>('/api/reports', { report: 'schedule-iii-balance-sheet', to, branchId, basis }),
  scheduleIIIProfitAndLoss: (from: string, to: string, branchId?: string, basis?: 'accrual' | 'cash') =>
    api.get<ScheduleIIIProfitAndLossReport>('/api/reports', { report: 'schedule-iii-profit-and-loss', from, to, branchId, basis }),
  trialBalance: (to: string, branchId?: string, basis?: 'accrual' | 'cash') =>
    api.get<TrialBalanceReport>('/api/reports', { report: 'trial-balance', to, branchId, basis }),
  profitAndLoss: (from: string, to: string, branchId?: string, basis?: 'accrual' | 'cash') =>
    api.get<ProfitAndLossReport>('/api/reports', { report: 'profit-and-loss', from, to, branchId, basis }),
  balanceSheet: (to: string, branchId?: string, basis?: 'accrual' | 'cash') =>
    api.get<BalanceSheetReport>('/api/reports', { report: 'balance-sheet', to, branchId, basis }),
  generalLedger: (accountId: string, from: string, to: string, showReversed = false) =>
    api.get<GeneralLedgerReport>('/api/reports', { report: 'general-ledger', accountId, from, to, ...(showReversed ? { showReversed: '1' } : {}) }),
  ageing: (side: 'ar' | 'ap', to: string) =>
    api.get<AgeingReport>('/api/reports', { report: side === 'ar' ? 'ar-ageing' : 'ap-ageing', to }),

  partyBalances: (side: 'customer' | 'vendor', from: string, to: string) =>
    api.get<PartyBalancesReport>('/api/reports', {
      report: side === 'customer' ? 'customer-balances' : 'vendor-balances', from, to,
    }),
  salesBy: (by: 'customer' | 'item' | 'salesperson', from: string, to: string) =>
    api.get<SalesByReport>('/api/reports', { report: `sales-by-${by}`, from, to }),
  purchasesByVendor: (from: string, to: string) =>
    api.get<SalesByReport>('/api/reports', { report: 'purchases-by-vendor', from, to }),
  expensesByCategory: (from: string, to: string) =>
    api.get<ExpensesByCategoryReport>('/api/reports', { report: 'expenses-by-category', from, to }),
  accountTypeSummary: (from: string, to: string) =>
    api.get<AccountTypeSummaryReport>('/api/reports', { report: 'account-type-summary', from, to }),
  cashFlow: (from: string, to: string) =>
    api.get<CashFlowReport>('/api/reports', { report: 'cash-flow', from, to }),
  fundFlow: (from: string, to: string) =>
    api.get<FundFlowReport>('/api/reports', { report: 'fund-flow', from, to }),
  businessRatios: (from: string, to: string) =>
    api.get<BusinessRatiosReport>('/api/reports', { report: 'business-ratios', from, to }),
  movementOfEquity: (from: string, to: string) =>
    api.get<MovementOfEquityReport>('/api/reports', { report: 'movement-of-equity', from, to }),
  timeToGetPaid: (from: string, to: string) =>
    api.get<TimeToGetPaidReport>('/api/reports', { report: 'time-to-get-paid', from, to }),
  refundHistory: (from: string, to: string) =>
    api.get<RefundHistoryReport>('/api/reports', { report: 'refund-history', from, to }),
  portalActivities: (from: string, to: string) =>
    api.get<PortalActivitiesReport>('/api/reports', { report: 'portal-activities', from, to }),
};

export interface PortalActivitiesReport extends Period {
  report: 'portal-activities';
  rows: {
    id: string; contactId: string; contact: string; side: 'customer' | 'vendor'; action: string;
    targetType: string | null; targetId: string | null; detail: string | null; at: string;
  }[];
}

export interface JournalLineRow {
  lineNo: number;
  accountId: string;
  accountCode: string;
  accountName: string;
  description: string | null;
  contactName: string | null;
  contactId?: string | null;
  costCentreId?: string | null;
  debitPaise: number;
  creditPaise: number;
}

export interface JournalEntryRow {
  id: string;
  entryNo: number;
  date: string;
  memo: string | null;
  sourceType: string;
  sourceId: string | null;
  reversalOf: string | null;
  /** The entry number of this entry's reversal, once reversed. */
  reversedBy?: number | null;
  /** The same links with entry id and number (a report row's View / Edit / Delete reads them). */
  reversalOfRef?: { entryId: string; entryNo: number } | null;
  reversedByRef?: { entryId: string; entryNo: number } | null;
  totalDebitPaise: number;
  totalCreditPaise: number;
  postedAt: string;
  lines: JournalLineRow[];
}

export interface JournalResponse {
  entries: JournalEntryRow[];
  summary: { count: number; totalDebitPaise: number };
}

export const journal = {
  list: (params?: {
    entryId?: string; from?: string; to?: string; sourceType?: string;
    accountId?: string; search?: string; limit?: number; offset?: number;
    /** '1' leaves out reversed entries and their reversals (edited or deleted journals). */
    hideReversed?: '1' | '0';
  }) => api.get<JournalResponse>('/api/journal', params),
  create: (input: unknown) =>
    api.post<
      | { held: false; id: string; entryNo: number; totalDebitPaise: number }
      | { held: true; heldId: string; kind: HeldJournalKind; approverRole: ApproverRole | null }
    >('/api/journal', input),
  reverse: (entryId: string, memo?: string, date?: string) =>
    api.patch<{ id: string; entryNo: number }>('/api/journal', { entryId, memo, date }),
  /** Zoho's Edit on a manual journal: reversed on its date and posted again as corrected. */
  update: (entryId: string, input: unknown) =>
    api.put<{ id: string; entryNo: number; replacedEntryNo: number }>(`/api/journal/${entryId}`, input),
  /** Zoho's Delete: reversed on its date, the record kept. */
  remove: (entryId: string, reason?: string) =>
    api.delete<{ deleted: true; entryNo: number }>(`/api/journal/${entryId}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
};

/** A journal kept to fill the journal form again (/api/journal-templates). */
export interface JournalTemplateRow {
  id: string; name: string; memo: string | null; withAmounts: boolean; totalPaise: number; createdBy: string | null; updatedAt: string;
  lines: { accountId: string; accountName: string; accountCode: string; debitPaise: number; creditPaise: number; description: string | null; contactId: string | null; costCentreId: string | null }[];
}

export type HeldJournalKind = 'optional' | 'post_dated' | 'approval';

export interface HeldJournalRow {
  id: string;
  kind: HeldJournalKind;
  date: string;
  memo: string;
  reverseOn: string | null;
  totalPaise: number;
  createdBy: string | null;
  createdById: string | null;
  createdAt: string;
  /** What stopped the scheduler posting it, if anything. */
  lastError: string | null;
  lines: { accountId: string; accountCode: string; accountName: string; debitPaise: number; creditPaise: number; description: string | null }[];
}

/** Journals held out of the books: optional, post-dated, or waiting for approval. */
export const heldJournals = {
  list: () => api.get<{ held: HeldJournalRow[] }>('/api/held-journals'),
  post: (id: string) => api.post<{ id: string; status: 'posted' | 'approval'; entryNo?: number; approverRole?: ApproverRole }>('/api/held-journals', { action: 'post', id }),
  discard: (id: string, reason?: string) => api.post<{ id: string; status: 'discarded' }>('/api/held-journals', { action: 'discard', id, reason }),
};

export const masters = {
  load: (params?: { date?: string; branchId?: string }) =>
    api.get<Record<string, never[]> & { nextInvoiceNumber: string | null }>('/api/masters', params),
};

// ── Navigation and search ────────────────────────────────────────────────────

export interface NavCounts {
  einvoicePending: number;
  unmatched: number;
  msmeRisk: number;
  complianceDue: number;
  /** Open exceptions waiting on this person (on anyone, for a manager). */
  exceptions: number;
}

export const navCounts = {
  load: () => api.get<NavCounts>('/api/nav-counts'),
};

export interface SearchResponse {
  invoices: {
    id: string; number: string; party: string; date: string;
    totalPaise: number; status: string;
  }[];
  bills: {
    id: string; number: string; vendorNumber: string | null; party: string;
    date: string; totalPaise: number; status: string;
  }[];
  payments: {
    id: string; number: string; kind: 'received' | 'made'; party: string;
    date: string; totalPaise: number; reference: string | null;
  }[];
  expenses: {
    id: string; number: string; party: string; date: string;
    totalPaise: number; notes: string | null;
  }[];
}

export const search = {
  run: (q: string) => api.get<SearchResponse>('/api/search', { q }),
};

// ── Attachments ──────────────────────────────────────────────────────────────

export type AttachableType =
  | 'invoice' | 'credit_note' | 'estimate' | 'sales_order' | 'challan' | 'bill' | 'expense'
  | 'vendor_credit' | 'purchase_order' | 'payment' | 'journal' | 'contact' | 'organization' | 'tds_certificate'
  | 'goods_receipt' | 'payment_batch' | 'fixed_asset' | 'employee' | 'payroll_run' | 'reimbursement_claim' | 'tax_declaration'
  | 'document' | 'bank_import' | 'inbox';

export interface Attachment {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  uploadedBy: string | null;
  uploadedAt: string;
}

export const files = {
  list: (targetType: AttachableType, targetId: string) =>
    api.get<{ attachments: Attachment[] }>('/api/files', { targetType, targetId }),
  /** role: what the file is to its record — 'signature' for the organisation's signature image. */
  upload: (targetType: AttachableType, targetId: string, file: File, role?: 'image' | 'signature') => {
    const form = new FormData();
    form.set('targetType', targetType);
    form.set('targetId', targetId);
    form.set('file', file);
    if (role) form.set('role', role);
    return api.post<{ attachment: Attachment }>('/api/files', form);
  },
  remove: (id: string) => api.delete<{ ok: true }>(`/api/files/${id}`),
  /** Where the browser opens or downloads the file. */
  url: (id: string, download = false) => `/api/files/${id}${download ? '?download=1' : ''}`,
};

// ── Invoice print settings ───────────────────────────────────────────────────

export interface InvoicePrintSettings {
  logoFileId: string | null;
  bankAccountId: string | null;
  upiId: string | null;
  upiPayeeName: string | null;
  showUpiQr: boolean;
  defaultTerms: string | null;
  defaultNotes: string | null;
  signatoryName: string | null;
  printLanguage: string | null;
  template?: import('@/lib/print-template').PrintTemplate;
  orgId: string;
  orgName: string;
  bankAccounts: {
    id: string; name: string; bankName: string | null; last4: string | null;
    accountNumber: string | null; accountHolder: string | null; ifsc: string | null; branchName: string | null;
  }[];
}

export interface InvoicePrintInput {
  bankAccountId: string | null;
  bank: { accountNumber: string; accountHolder: string | null; ifsc: string; branchName: string | null } | null;
  upiId: string | null;
  upiPayeeName: string | null;
  showUpiQr: boolean;
  defaultTerms: string | null;
  defaultNotes: string | null;
  signatoryName: string | null;
  printLanguage?: string | null;
  template?: import('@/lib/print-template').PrintTemplate;
}

export const invoicePrint = {
  get: () => api.get<InvoicePrintSettings>('/api/settings/invoice-print'),
  save: (input: InvoicePrintInput) => api.put<{ ok: true }>('/api/settings/invoice-print', input),
};

/** Settings → PDF Templates: the template each document prints in, and the business as it prints. */
export interface PdfTemplateSettings {
  template: import('@/lib/print-template').PrintTemplate;
  business: {
    orgId: string; name: string; logoUrl: string | null; logoFileId: string | null;
    address: string | null; city: string | null; pincode: string | null; stateCode: string | null;
    gstin: string | null; pan: string | null; email: string | null; phone: string | null; signatoryName: string | null;
    /** The signatory's signature image (migration 143). */
    signatureUrl: string | null; signatureFileId: string | null;
  };
}

export const pdfTemplates = {
  get: () => api.get<PdfTemplateSettings>('/api/settings/templates'),
  save: (template: import('@/lib/print-template').PrintTemplate) =>
    api.put<{ template: import('@/lib/print-template').PrintTemplate }>('/api/settings/templates', { template }),
};

// ── Opening balances ─────────────────────────────────────────────────────────

export interface OpeningDocumentRow {
  id: string;
  contactId: string;
  contactName: string;
  kind: 'receivable' | 'payable';
  refNo: string;
  docDate: string;
  dueDate: string;
  amountPaise: number;
  amountPaidPaise: number;
  balancePaise: number;
  status: string;
}

export interface OpeningSummaryResponse {
  startDate: string;
  startDateSet: boolean;
  accounts: {
    accountId: string; code: string; name: string; type: string; netPaise: number; lockedReason: string | null;
  }[];
  receivablesPaise: number;
  payablesPaise: number;
  stockPaise: number;
  equityBalancePaise: number;
  differencePaise: number;
  documents: OpeningDocumentRow[];
}

export const openingBalances = {
  summary: () => api.get<OpeningSummaryResponse>('/api/opening-balances'),
  documents: (params: { contactId?: string; kind?: 'receivable' | 'payable'; open?: boolean }) =>
    api.get<{ documents: OpeningDocumentRow[] }>('/api/opening-balances', { view: 'documents', ...params, open: params.open ? '1' : undefined }),
  setStartDate: (date: string) => api.post<{ ok: true }>('/api/opening-balances', { action: 'start-date', date }),
  setAccounts: (lines: { accountId: string; netPaise: number }[]) =>
    api.post<{ changed: number; entryId: string | null }>('/api/opening-balances', { action: 'accounts', lines }),
  addDocument: (input: {
    contactId: string; kind: 'receivable' | 'payable'; refNo: string; docDate: string; dueDate: string;
    amountPaise: number; notes?: string | null;
  }) => api.post<{ id: string }>('/api/opening-balances', { action: 'document', ...input }),
  voidDocument: (id: string, reason?: string) =>
    api.post<{ ok: true }>('/api/opening-balances', { action: 'void-document', id, reason }),
};

// ── Order flow ───────────────────────────────────────────────────────────────

export type OrderDoc = 'sales_order' | 'challan' | 'purchase_order' | 'goods_receipt';

export interface OrderLine {
  id: string;
  lineNo: number;
  description: string | null;
  uqc: string | null;
  qty: number;
  ratePaise: number;
  /** Left to invoice (sales) or bill (purchases). */
  toInvoice: number;
  /** Left to deliver (sales order) or receive (purchase order). */
  toMove: number | null;
}

export interface LinePick { lineId: string; qty: number; ratePaise?: number }

export interface GoodsReceiptRow {
  id: string;
  number: string;
  date: string;
  status: 'open' | 'partially_billed' | 'billed' | 'cancelled';
  totalPaise: number;
  vendorChallanNo: string | null;
  vendorId: string;
  vendorName: string;
  poId: string | null;
  poNumber: string | null;
}

type MatchResult = { status: 'matched' | 'exception'; note: string | null };
/** A bill or invoice an approval rule caught is saved as a draft, submitted for approval. */
type Held = { heldForApproval: boolean };

export const orderFlow = {
  lines: (doc: OrderDoc, id: string) => api.get<{ lines: OrderLine[] }>('/api/order-lines', { doc, id }),
  invoiceSalesOrder: (id: string, input: { date: string; dueDate: string; lines?: LinePick[] }) =>
    api.patch<{ invoiceId: string; number: string; heldForApproval: boolean }>('/api/sales-documents', { action: 'convert', kind: 'sales-order', id, ...input }),
  invoiceChallan: (id: string, input: { date: string; dueDate: string; lines?: LinePick[] }) =>
    api.patch<{ invoiceId: string; number: string; heldForApproval: boolean }>('/api/sales-documents', { action: 'convert', kind: 'challan', id, ...input }),
  /** Order → Proforma → Work in process → Ready for delivery, which raises the invoice and its challan. */
  stage: (id: string, stage: 'order' | 'proforma' | 'in_process' | 'ready', date: string) =>
    api.patch<{
      stage: string; proformaNumber?: string; proformaDate?: string;
      invoice?: { id: string; number: string; heldForApproval: boolean } | null;
      challan?: { id: string; number: string } | null; closedChallans?: { id: string; number: string }[]; openChallans?: number;
    }>('/api/sales-documents', { action: 'stage', id, stage, date }),
  deliver: (id: string, input: { date: string; challanType?: 'supply_on_approval' | 'liquid_gas' | 'other'; lines?: LinePick[] }) =>
    api.patch<{ challanId: string; number: string }>('/api/sales-documents', { action: 'deliver', id, ...input }),
  receive: (poId: string, input: { date: string; vendorChallanNo?: string | null; lines?: LinePick[] }) =>
    api.patch<{ receiptId: string; number: string }>('/api/purchase-documents', { action: 'receive', id: poId, ...input }),
  billPurchaseOrder: (poId: string, input: { vendorInvoiceNo: string; date: string; dueDate: string; lines?: LinePick[] }) =>
    api.patch<{ billId: string; internalNo: string; match: MatchResult } & Held>('/api/purchase-documents', { action: 'convert', id: poId, ...input }),
  receipts: (params?: { status?: string; vendorId?: string }) =>
    api.get<{ receipts: GoodsReceiptRow[] }>('/api/goods-receipts', params),
  billReceipt: (grnId: string, input: { vendorInvoiceNo: string; date: string; dueDate: string; lines?: LinePick[] }) =>
    api.patch<{ billId: string; internalNo: string; match: MatchResult } & Held>('/api/goods-receipts', { action: 'bill', id: grnId, ...input }),
  cancelReceipt: (grnId: string, reason?: string) =>
    api.patch<{ ok: true }>('/api/goods-receipts', { action: 'cancel', id: grnId, reason }),
  acceptBill: (billId: string, reason: string) =>
    api.post<{ id: string }>(`/api/bills/${billId}`, { action: 'accept-match', reason }),
};

// ── Approvals ────────────────────────────────────────────────────────────────

export type ApprovalDoc = 'invoice' | 'bill' | 'journal' | 'payment_batch' | 'credit_note';
export type ApproverRole = 'admin' | 'accountant' | 'sales' | 'staff';

export interface ApprovalRule {
  id: string;
  documentType: ApprovalDoc;
  thresholdPaise: number;
  approverRole: ApproverRole;
  isActive: boolean;
}

export interface PendingApproval {
  documentType: ApprovalDoc;
  id: string;
  number: string;
  partyName: string;
  date: string;
  totalPaise: number;
  submittedBy: string | null;
  submittedAt: string | null;
  approverRole: ApproverRole | null;
  canApprove: boolean;
}

export const approvals = {
  overview: () => api.get<{
    rules: ApprovalRule[]; pending: PendingApproval[]; canEditRules: boolean;
    recent: { documentType: ApprovalDoc; id: string; number: string; action: 'submitted' | 'approved' | 'rejected'; note: string | null; by: string | null; at: string }[];
  }>('/api/approvals'),
  history: (doc: ApprovalDoc, id: string) =>
    api.get<{ history: { action: string; note: string | null; by: string | null; at: string }[] }>('/api/approvals', { doc, id }),
  saveRule: (rule: Omit<ApprovalRule, 'id'> & { id?: string | null }) => api.post<{ id: string }>('/api/approvals', { action: 'save-rule', ...rule }),
  deleteRule: (id: string) => api.post<{ id: string }>('/api/approvals', { action: 'delete-rule', id }),
  submit: (doc: ApprovalDoc, id: string) => api.post<{ ok: true }>('/api/approvals', { action: 'submit', doc, id }),
  approve: (doc: ApprovalDoc, id: string, note?: string) => api.post<{ ok: true }>('/api/approvals', { action: 'approve', doc, id, note }),
  reject: (doc: ApprovalDoc, id: string, reason: string) => api.post<{ ok: true }>('/api/approvals', { action: 'reject', doc, id, reason }),
};

// ── Imports ──────────────────────────────────────────────────────────────────

export interface ImportOutcome {
  kind: string;
  label?: string;
  rows: number;
  created: number;
  skipped: number;
  errors: ImportRowError[];
  notes: string[];
  valid?: number;
  duplicates?: number;
  skippedRows?: ImportRowError[];
}

/** One row's problem: its line in the file, the field and its value, and why (status review 7). */
export interface ImportRowError { row: number; message: string; field?: string; value?: string; duplicate?: boolean }

export interface ImportResponse { committed: boolean; outcomes: ImportOutcome[]; batchId?: string | null }

export const imports = {
  rows: (kind: string, rows: Record<string, unknown>[], opts: {
    dryRun: boolean; onDuplicate?: 'skip' | 'error';
    /** Keep everything or nothing, or keep the rows that passed (status review 7). */
    mode?: 'all' | 'valid_only'; module?: string; fileName?: string; fileFormat?: string;
  }) =>
    api.post<ImportResponse>('/api/imports', { source: 'rows', kind, rows, ...opts }),
  tallyXml: (xml: string, dryRun: boolean) => api.post<ImportResponse>('/api/imports', { source: 'tally-xml', xml, dryRun }),
  /** QuickBooks' lists and transactions, each file read into rows by the browser. */
  quickBooks: (files: { name: string; rows: string[][] }[], dateOrder: 'auto' | 'dmy' | 'mdy', dryRun: boolean) =>
    api.post<ImportResponse>('/api/imports', { source: 'quickbooks', files, dateOrder, dryRun }),
  /** One invoice read from a PDF or a photo by the AI; nothing is saved. */
  readPdfInvoice: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return api.post<InvoiceReading>('/api/imports/pdf', form);
  },
  /** The checked invoices: new parties, sales invoices and supplier bills, all or nothing. */
  pdfInvoices: (docs: PdfImportDoc[], dryRun: boolean) => api.post<ImportResponse>('/api/imports', { source: 'pdf-invoices', docs, dryRun }),
  /** Masters, vouchers, or both, from one or more files Tally exported. */
  tallyFiles: (files: string[], dryRun: boolean, asDocuments = true) => api.post<ImportResponse>('/api/imports', { source: 'tally-xml', files, dryRun, asDocuments }),
  tallyCompany: (companyId: string, dryRun: boolean) =>
    api.post<ImportResponse>('/api/imports', { source: 'tally-company', companyId, dryRun }),
  /** A connected company's vouchers: as invoices, bills, notes and payments (the rest journal entries), or all as journal entries. */
  tallyVouchers: (companyId: string, from: string | null, to: string | null, dryRun: boolean, asDocuments = true) =>
    api.post<ImportResponse>('/api/imports', { source: 'tally-vouchers', companyId, from, to, dryRun, asDocuments }),
};

// ── Status review 7, builder A: audit trail integrity and export ─────────────

export interface AuditChainHead { headHash: string; headSeq: number; verifiedAt: string | null; verifiedOk: boolean | null }

export interface AuditListResponse extends AuditResponse {
  /** Everyone in the trail, for the User filter. */
  actors: { id: string; name: string; count: number }[];
  chain: AuditChainHead;
}

export interface AuditExportResponse {
  header: string[];
  rows: string[][];
  /** Each row's instant (ISO), so a spreadsheet carries a real date and time. */
  instants: string[];
  truncated: boolean;
  company: string;
  /** The filters in words, for the file's heading. */
  filters: string[];
  chain: { headHash: string; headSeq: number };
}

export interface AuditChainStatus {
  ok: boolean; sealed: number; checked: number; unsealed: number;
  problems: { seq: number; auditId: number; kind: 'changed' | 'missing' | 'broken'; detail: string }[];
  headHash: string; headSeq: number; verifiedAt: string;
}

export const auditTrail = {
  list: (params?: {
    targetType?: string; action?: string; actorUserId?: string;
    from?: string; to?: string; search?: string; limit?: number; offset?: number;
  }) => api.get<AuditListResponse>('/api/audit', params),
  exportRows: (params: { targetType?: string; action?: string; actorUserId?: string; from?: string; to?: string; search?: string; pii?: boolean; format?: string }) =>
    api.get<AuditExportResponse>('/api/audit/export', { ...params, pii: params.pii === false ? '0' : '1' }),
  verify: () => api.get<AuditChainStatus>('/api/audit/verify'),
};

// ── Status review 7, builder A: voucher reversals ───────────────────────────

/** A held entry with what it reverses, when it is a reversal waiting for approval or for its date. */
export type HeldJournalWithReversal = HeldJournalRow & { reversesEntryId?: string | null; reversesEntryNo?: number | null; reason?: string | null };

export interface ReversalPairRow {
  entryId: string; entryNo: number; entryDate: string; memo: string | null; sourceType: string; sourceId: string | null;
  reversalId: string | null; reversalNo: number | null; reversalDate: string | null;
  amountPaise: number; reason: string | null; requestedBy: string | null; approvedBy: string | null;
  kind: 'manual' | 'approved' | 'scheduled' | 'document' | 'waiting_approval' | 'scheduled_pending';
  heldId: string | null;
}

export const voucherReversals = {
  /** Reverse an entry on a date, for a reason: posted, or held for a second person under a journal approval rule. */
  reverse: (entryId: string, date: string, reason: string) =>
    api.patch<{ held: false; id: string; entryNo: number } | { held: true; heldId: string; approverRole: ApproverRole }>('/api/journal', { entryId, date, reason }),
  register: (params?: { from?: string; to?: string }) => api.get<{ pairs: ReversalPairRow[] }>('/api/journal/reversals', params),
  /** Post every post-dated entry and auto-reversal whose date has come. */
  postDue: () => api.post<{ posted: number; held: number; failed: number; errors: string[] }>('/api/held-journals', { action: 'post-due' }),
};

// ── Status review 7, builder A: budgets by period, Budget vs Actuals ────────

export type BudgetPeriodKind = 'monthly' | 'quarterly' | 'half_yearly' | 'yearly';
export type BudgetColumnMode = 'month' | 'quarter' | 'half' | 'year';

export interface BudgetPlanSummary {
  id: string; name: string; fyLabel: string; period: BudgetPeriodKind;
  branchId: string | null; branchName: string | null; costCentreId: string | null; costCentreName: string | null; projectId: string | null; projectName: string | null;
  includeBalanceSheet: boolean; isPrimary: boolean; notes: string | null; accounts: number; incomePaise: number; expensePaise: number; updatedAt: string;
}
export interface BudgetPlanDetail extends BudgetPlanSummary {
  periods: { no: number; label: string; from: string; to: string }[];
  lines: { accountId: string; code: string; name: string; type: AccountRow['type']; amountsPaise: number[] }[];
}
export interface BudgetVarianceCell { budgetPaise: number; actualPaise: number; variancePaise: number; variancePct: number | null; favourable: boolean | null; flagged: boolean }
export interface BudgetVarianceRow { accountId: string; code: string; name: string; type: AccountRow['type']; budgeted: boolean; computed?: boolean; cells: BudgetVarianceCell[]; total: BudgetVarianceCell }
export interface BudgetVarianceReport {
  plan: BudgetPlanDetail;
  columns: { key: string; label: string; from: string; to: string }[];
  upto: string; thresholdPct: number;
  sections: { key: string; label: string; rows: BudgetVarianceRow[]; total: { cells: BudgetVarianceCell[]; total: BudgetVarianceCell } }[];
  summary: { key: string; label: string; cells: BudgetVarianceCell[]; total: BudgetVarianceCell }[];
  notes: string[];
}
export interface CostCentreBudgetRow {
  costCentreId: string; code: string; name: string; planId: string | null; planName: string | null;
  income: BudgetVarianceCell; expense: BudgetVarianceCell; net: BudgetVarianceCell;
}

export const budgetPlans = {
  list: (fy?: string) => api.get<{ plans: BudgetPlanSummary[]; years: string[] }>('/api/budget-plans', fy ? { fy } : undefined),
  get: (id: string) => api.get<BudgetPlanDetail>(`/api/budget-plans/${id}`),
  save: (input: {
    id?: string | null; name: string; fyLabel: string; period: BudgetPeriodKind; branchId?: string | null; costCentreId?: string | null; projectId?: string | null;
    includeBalanceSheet?: boolean; isPrimary?: boolean; notes?: string | null; lines: { accountId: string; amountsPaise: number[] }[];
  }) => api.post<{ id: string }>('/api/budget-plans', { action: 'save', ...input }),
  clone: (id: string, name: string, fyLabel?: string, adjustPct?: number) => api.post<{ id: string }>('/api/budget-plans', { action: 'clone', id, name, fyLabel, adjustPct }),
  fill: (input: { fyLabel: string; period: BudgetPeriodKind; accountIds: string[]; adjustPct?: number; branchId?: string | null; costCentreId?: string | null; projectId?: string | null }) =>
    api.get<{ sourceFy: string; lines: { accountId: string; amountsPaise: number[] }[] }>('/api/budget-plans/fill', {
      fyLabel: input.fyLabel, period: input.period, accountIds: input.accountIds.join(','), adjustPct: input.adjustPct ?? 0,
      branchId: input.branchId ?? undefined, costCentreId: input.costCentreId ?? undefined, projectId: input.projectId ?? undefined,
    }),
  remove: (id: string, reason?: string | null) => api.delete<{ deleted: true }>(`/api/budget-plans/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
  variance: (id: string, params?: { columns?: BudgetColumnMode; upto?: string; threshold?: number }) => api.get<BudgetVarianceReport>(`/api/budget-plans/${id}/variance`, params),
  costing: (fy: string, upto?: string) => api.get<{ fy: string; from: string; to: string; centres: CostCentreBudgetRow[] }>('/api/budget-plans/costing', { fy, ...(upto ? { upto } : {}) }),
};

// ── Status review 7, builder A: Customize Report and custom reports ─────────

export type CustomReportKind = 'profit-and-loss' | 'balance-sheet' | 'trial-balance' | 'general-ledger' | 'account-transactions' | 'cash-flow';
export interface CustomReportFilter {
  branchId?: string | null; costCentreIds?: string[]; projectIds?: string[]; tagOptionIds?: string[]; contactIds?: string[]; accountIds?: string[];
  accountTypes?: ('asset' | 'liability' | 'equity' | 'income' | 'expense')[];
}
export interface CustomReportSpec {
  report: CustomReportKind; from: string; to: string; basis?: 'accrual' | 'cash';
  reportBy?: 'total' | 'month' | 'quarter' | 'year'; compareMode?: 'none' | 'previous_period' | 'previous_year'; compareCount?: number;
  accounts?: 'all' | 'non_zero' | 'with_txns'; filter?: CustomReportFilter; accountId?: string | null;
  /** Show/Hide columns: kept with a saved report, read by the screen only. */
  columns?: Record<string, boolean>;
}
export interface CustomReportRow { accountId: string; code: string; name: string; type?: string; computed?: boolean; values: number[]; debit?: number[]; credit?: number[] }
export interface CustomReportData {
  spec: CustomReportSpec;
  columns: { key: string; label: string; from: string; to: string }[];
  sections: { key: string; label: string; depth: number; rows: CustomReportRow[]; totals: number[]; headingOnly?: boolean }[];
  results: { key: string; label: string; values: number[] }[];
  lines?: { date: string; entryId: string; entryNo: number; account?: string; accountCode?: string; description: string; contact: string | null; sourceType: string; sourceId: string | null; debitPaise: number; creditPaise: number; runningPaise?: number }[];
  opening?: number; closing?: number; account?: { id: string; code: string; name: string; type: string } | null; truncated?: boolean;
  applied: string[]; notes: string[]; balanced: boolean[] | null; cannotBalance: boolean;
}
export interface SavedCustomReport { id: string; report: CustomReportKind; name: string; shared: boolean; mine: boolean; owner: string | null; createdAt: string; spec: CustomReportSpec }

/** The spec as the server reads it: ids as numbers, the screen's column choices left out. */
const specForServer = (s: CustomReportSpec) => {
  const n = (l?: string[]) => (l ?? []).map(Number).filter((x) => x > 0);
  const f = s.filter ?? {};
  return JSON.stringify({
    report: s.report, from: s.from, to: s.to, basis: s.basis, reportBy: s.reportBy, compareMode: s.compareMode, compareCount: s.compareCount, accounts: s.accounts, accountId: s.accountId ?? null,
    filter: { branchId: f.branchId ? Number(f.branchId) : null, costCentreIds: n(f.costCentreIds), projectIds: n(f.projectIds), tagOptionIds: n(f.tagOptionIds), contactIds: n(f.contactIds), accountIds: n(f.accountIds), accountTypes: f.accountTypes ?? [] },
  });
};

export const customReports = {
  run: (spec: CustomReportSpec) => api.get<CustomReportData>('/api/reports/custom', { spec: specForServer(spec) }),
  list: () => api.get<{ reports: SavedCustomReport[] }>('/api/custom-reports'),
  get: (id: string) => api.get<{ reports: SavedCustomReport[] }>('/api/custom-reports', { id }),
  save: (report: CustomReportKind, name: string, shared: boolean, spec: CustomReportSpec) => api.post<{ id: string }>('/api/custom-reports', { report, name, shared, spec }),
  update: (id: string, patch: { name?: string; shared?: boolean; spec?: CustomReportSpec }) => api.patch<{ id: string }>('/api/custom-reports', { id, ...patch }),
  remove: (id: string, reason?: string | null) => api.delete<{ deleted: true }>(`/api/custom-reports?id=${id}${reason ? `&reason=${encodeURIComponent(reason)}` : ''}`),
};

// ── Status review 7, builder A: consolidation ───────────────────────────────

export interface ConsolidatedRowData { code: string; name: string; by: Record<string, number>; elimination: number; total: number; computed?: boolean }
export interface ConsolidatedSum { by: Record<string, number>; elimination: number; total: number }
export interface ConsolidatedReport {
  from: string; to: string; fyStart: string;
  companies: { orgId: string; name: string; pan: string | null; included: boolean }[];
  group: { id: string; parentOrgId: string; parentName: string; name: string; members: { orgId: string; name: string; ownershipPct: number; acquiredOn: string | null; investmentAccountId: string | null; investmentAccountName: string | null }[] } | null;
  interCompany: { fromOrgId: string; fromName: string; toOrgId: string; toName: string; receivablePaise: number; counterpartPayablePaise: number; salesPaise: number; counterpartPurchasesPaise: number; balanceDifferencePaise: number; tradeDifferencePaise: number }[];
  income: ConsolidatedRowData[]; expenses: ConsolidatedRowData[]; assets: ConsolidatedRowData[]; liabilities: ConsolidatedRowData[]; equity: ConsolidatedRowData[];
  totalIncome: ConsolidatedSum; totalExpense: ConsolidatedSum; netProfit: ConsolidatedSum; totalAssets: ConsolidatedSum; totalLiabilities: ConsolidatedSum; totalEquity: ConsolidatedSum;
  profitAttributable: { ownersPaise: number; nciPaise: number };
  unrealisedProfit: { closing: { sellerOrgId: string; sellerName: string; buyerOrgId: string; buyerName: string; item: string; qtyHeld: number; unitPricePaise: number; sellerUnitCostPaise: number | null; profitPaise: number; basis: 'item' | 'margin'; note: string | null }[]; closingPaise: number; openingPaise: number; yearStartPaise: number; chargePaise: number };
  investments: { subsidiaryOrgId: string; subsidiary: string; ownershipPct: number; investmentPaise: number; shareCapitalPaise: number; preAcquisitionPaise: number; goodwillPaise: number; capitalReservePaise: number; identified: boolean; note: string | null }[];
  nci: { orgId: string; name: string; pct: number; profitSharePaise: number; netAssetsSharePaise: number }[];
  trialBalance: { rows: ConsolidatedRowData[]; debit: ConsolidatedSum; credit: ConsolidatedSum };
  check: {
    companies: { orgId: string; name: string; income: number; netProfit: number; assets: number; liabilitiesAndEquity: number; balanced: boolean; tbBalanced: boolean }[];
    eliminations: { income: number; netProfit: number; assets: number; liabilitiesAndEquity: number };
    group: { income: number; netProfit: number; assets: number; liabilitiesAndEquity: number; nciPaise: number; balanced: boolean };
  };
  notes: string[];
  unreconciledPaise: number;
}
export interface ConsolidationSetup {
  group: ConsolidatedReport['group'];
  companies: { orgId: string; name: string; pan: string | null; canEdit: boolean; contacts: { id: string; name: string; kind: string; groupCompanyOrgId: string | null }[]; assetAccounts: { id: string; code: string; name: string }[] }[];
}

export const consolidation = {
  report: (from: string, to: string, orgIds?: string[]) => api.get<ConsolidatedReport>('/api/reports/consolidated', { from, to, ...(orgIds?.length ? { orgIds: orgIds.join(',') } : {}) }),
  setup: (orgIds?: string[]) => api.get<ConsolidationSetup>('/api/reports/consolidated/setup', orgIds?.length ? { orgIds: orgIds.join(',') } : undefined),
  saveSetup: (input: { parentOrgId: string; name: string; members: { orgId: string; ownershipPct: number; acquiredOn: string | null; investmentAccountId: string | null }[]; links: { orgId: string; contactId: string; counterpartOrgId: string | null }[] }) =>
    api.put<{ id: string }>('/api/reports/consolidated/setup', input),
  ledger: (orgId: string, code: string, from: string, to: string) =>
    api.get<{ company: string; account: { code: string; name: string; type: string } | null; openingPaise: number; closingPaise: number; lines: { entryId: string; entryNo: number; date: string; memo: string | null; description: string | null; sourceType: string; debitPaise: number; creditPaise: number; runningPaise: number; contactName: string | null }[] }>(
      '/api/reports/consolidated/ledger', { orgId, code, from, to }),
};

// ── Status review 7, builder B: stock valuation vs ledger, FIFO layers ──────

export interface StockRecLine {
  itemId: string; name: string; sku: string | null; uqc: string; valuation: 'average' | 'fifo'; qty: number;
  valuationPaise: number; ledgerPaise: number | null; variancePaise: number; reasons: string[];
}
export interface StockReconciliationResponse {
  asOf: string; method: 'perpetual' | 'periodic'; perpetualFrom: string | null; lines: StockRecLine[];
  unassigned: { amountPaise: number; entries: { entryId: string; entryNo: number; date: string; memo: string | null; amountPaise: number }[] };
  totals: { valuationPaise: number; ledgerPaise: number; variancePaise: number; inStatementsPaise: number };
  proof: { from: string; openingStockPaise: number; directCostsPaise: number; closingStockPaise: number; costOfGoodsSoldPaise: number; cogsAccountPaise: number };
  notes: string[];
}
export interface ItemLayersResponse {
  asOf: string; itemId: string; valuation: 'average' | 'fifo'; qty: number; valuePaise: number;
  layers: { date: string; source: 'bill' | 'production'; documentId: string | null; document: string; party: string | null;
    receivedQty: number; returnedQty: number; qty: number; onHandQty: number; ratePaise: number; valuePaise: number }[];
  olderQty: number; olderRatePaise: number; olderValuePaise: number;
}
export const stockReconciliation = {
  get: (asOf?: string) => api.get<StockReconciliationResponse>('/api/reports/stock-reconciliation', asOf ? { asOf } : undefined),
  /** The existing true-up: Inventory brought into line with the valuation at a date. */
  bringIntoLine: (asOf: string) => api.post<{ asOf: string; movedPaise: number }>('/api/settings/stock-accounting', { action: 'true_up', asOf }),
  layers: (itemId: string, asOf?: string) => api.get<ItemLayersResponse>(`/api/items/${encodeURIComponent(itemId)}/layers`, asOf ? { asOf } : undefined),
};

// ── Status review 7, builder B: the Possible duplicate bills register ───────

export interface DuplicateDocView { type: 'bill' | 'expense' | 'goods_receipt' | 'invoice'; id: string; number: string; reference: string | null; party: string; date: string; totalPaise: number; status: string; href: string }
export interface DuplicateReviewRow {
  id: string; status: 'open' | 'cleared' | 'confirmed'; why: string; enteredReason: string | null; enteredBy: string | null; createdAt: string;
  reviewedBy: string | null; reviewedAt: string | null; reviewNote: string | null; doc: DuplicateDocView; twin: DuplicateDocView;
}
export const duplicateReviews = {
  list: (status?: 'open' | 'cleared' | 'confirmed' | 'all') =>
    api.get<{ counts: Record<'open' | 'cleared' | 'confirmed', number>; rows: DuplicateReviewRow[] }>('/api/duplicate-reviews', status ? { status } : undefined),
  review: (id: string, action: 'clear' | 'confirm' | 'reopen', note?: string) => api.post<{ id: number; status: string }>('/api/duplicate-reviews', { action, id, note }),
  scan: () => api.post<{ added: number }>('/api/duplicate-reviews', { action: 'scan' }),
};

// ── Status review 7, builder B: import history ──────────────────────────────

export interface ImportBatchRow {
  id: string; module: string; kind: string; fileName: string | null; fileFormat: string | null; mode: 'all' | 'valid_only';
  rowsTotal: number; imported: number; skipped: number; failed: number; note: string | null; status: 'imported' | 'undone';
  by: string | null; at: string; undoneBy: string | null; undoneAt: string | null; undoable: boolean;
}
export const importHistory = {
  list: (module?: string) => api.get<{ batches: ImportBatchRow[] }>('/api/imports/history', module ? { module } : undefined),
  get: (id: string) => api.get<ImportBatchRow & { errors: ImportRowError[]; createdCounts: Record<string, number> }>(`/api/imports/history/${id}`),
  setNote: (id: string, note: string | null) => api.patch<{ id: string }>(`/api/imports/history/${id}`, { note }),
  undo: (id: string) => api.delete<{ undone: true; deleted: Record<string, number> }>(`/api/imports/history/${id}`),
};

// ── Status review 7, builder B: bulk payments and bank upload files ─────────

export const bulkPayments = {
  record: (input: {
    side: 'received' | 'made'; date: string; mode: string; bankAccountId: string; reference?: string | null;
    rows: { docId: string; amountPaise: number; tdsPaise?: number; reference?: string | null }[];
  }) => api.post<{ payments: { partyId: string; partyName: string; paymentId: string; number: string; amountPaise: number; tdsPaise: number; documents: number }[] }>('/api/payments/bulk', input),
};
export type BankUploadFormat = 'generic' | 'hdfc' | 'icici' | 'sbi' | 'axis';
export const BANK_UPLOAD_FORMATS: { id: BankUploadFormat; label: string; verified: boolean }[] = [
  { id: 'generic', label: 'NEFT / RTGS / IMPS (generic CSV)', verified: true },
  { id: 'hdfc', label: 'HDFC Bank ENet', verified: false },
  { id: 'icici', label: 'ICICI Bank CIB', verified: false },
  { id: 'sbi', label: 'SBI CINB', verified: false },
  { id: 'axis', label: 'Axis Bank CIB', verified: false },
];
export const batchBank = {
  file: (id: string, format: BankUploadFormat) => api.post<{ fileName: string; text: string; mime: string; number: string; bankName: string; debitAccountMissing: boolean; transfers: number; format: { id: string; label: string; verified: boolean; note: string } }>('/api/payment-batches', { action: 'bank-file', id, format }),
  reply: (id: string, grid: (string | number | null)[][]) => api.post<{
    paid: { vendorId: string; paymentId: string; number: string; amountPaise: number; utr: string | null }[];
    failed: { vendorId: string; beneficiary: string; amountPaise: number; reason: string }[];
    unmatched: { row: number; why: string }[];
  }>('/api/payment-batches', { action: 'bank-reply', id, grid }),
};

// ── Status review 7, item 9: the asset disposal workflow ────────────────────
// (app/api/fixed-assets: disposals report, Schedule III note, preview, approval)

export interface AssetDisposalRecord {
  id: string; status: 'pending' | 'posted' | 'undone' | 'rejected'; date: string; kind: 'sold' | 'scrapped'; via: 'invoice' | 'bank' | 'none';
  salePaise: number; gstPaise: number; costPaise: number; accumulatedPaise: number; catchUpPaise: number; gainPaise: number;
  invoiceId: string | null; invoiceNo: string | null; bankName: string | null; entryId: string | null; depreciationEntryId: string | null;
  reason: string | null; requestedBy: string | null; undoReason: string | null; undoneBy: string | null; undoneAt: string | null; rejectedReason: string | null;
}
export type AssetDetailFull = AssetDetail & { disposals: AssetDisposalRecord[] };

export interface DisposalReportRow {
  id: string; disposalId: string; tagNo: string; name: string; className: string; acquiredOn: string; disposedOn: string;
  kind: 'sold' | 'scrapped' | null; via: 'invoice' | 'bank' | 'none';
  costPaise: number; accumulatedPaise: number; catchUpPaise: number; writtenDownPaise: number; proceedsPaise: number; gstPaise: number; gainPaise: number;
  invoiceId: string | null; invoiceNumber: string | null; buyer: string | null; bankName: string | null;
  entryId: string | null; depreciationEntryId: string | null; partOf: string | null; reason: string | null;
}
export interface PendingDisposal {
  id: string; assetId: string; tagNo: string; name: string; date: string; kind: 'sold' | 'scrapped'; proceedsVia: string;
  salePaise: number; gstRatePct: number | null; partCostPaise: number | null; reason: string | null; buyer: string | null;
  requestedBy: string | null; requestedById: string | null; requestedAt: string;
}
export interface DisposalsReportData {
  from: string; to: string; rows: DisposalReportRow[];
  totals: { costPaise: number; accumulatedPaise: number; writtenDownPaise: number; proceedsPaise: number; gstPaise: number; gainPaise: number };
  ledger: { profitPaise: number; lossPaise: number; netGainPaise: number; fromDisposalsPaise: number; otherPaise: number;
    other: { entryId: string; entryNo: number; date: string; memo: string | null; amountPaise: number }[] };
  ties: boolean; differencePaise: number;
  undone: { disposalId: string; assetId: string; tagNo: string; name: string; disposedOn: string; undoneAt: string; by: string | null; reason: string | null }[];
  pending: PendingDisposal[];
}
export interface AssetScheduleRow {
  key: string; label: string; accountId: string | null; accountName: string | null;
  grossOpeningPaise: number; additionsPaise: number; disposalsPaise: number; grossClosingPaise: number;
  depOpeningPaise: number; depForYearPaise: number; depOnDisposalsPaise: number; depClosingPaise: number;
  netOpeningPaise: number; netClosingPaise: number;
}
export interface AssetScheduleData {
  from: string; to: string; rows: AssetScheduleRow[]; total: AssetScheduleRow;
  cwip: { openingPaise: number; additionsPaise: number; capitalisedPaise: number; closingPaise: number };
  ties: { label: string; registerPaise: number; ledgerPaise: number; differencePaise: number; accountId: string | null }[];
}
export interface DisposalPreview {
  costPaise: number; chargedPaise: number; catchUpPaise: number; catchUpFrom: string | null; catchUpTo: string;
  accumulatedPaise: number; writtenDownPaise: number; salePaise: number; gainPaise: number; lastRunTo: string | null; problems: string[];
  lines: { entry: number; account: string; debitPaise: number; creditPaise: number }[];
}

export const assetDisposals = {
  asset: (id: string) => api.get<AssetDetailFull>('/api/fixed-assets', { view: 'asset', id }),
  report: (from: string, to: string) => api.get<DisposalsReportData>('/api/fixed-assets', { view: 'disposals', from, to }),
  schedule: (fy: number) => api.get<AssetScheduleData>('/api/fixed-assets', { view: 'schedule', fy }),
  preview: (id: string, p: { date: string; salePaise?: number; partCostPaise?: number; via?: string }) =>
    api.get<DisposalPreview>('/api/fixed-assets', { view: 'disposal-preview', id, ...p }),
  approval: () => api.get<{ isActive: boolean; thresholdPaise: number; approverRole: string }>('/api/fixed-assets', { view: 'approval' }),
};

// ── Status review 7, item 10: payroll statutory reports ─────────────────────
// (app/api/payroll/statutory?view=…, app/api/payroll/salary-tds, app/api/payroll/runs/[id]/payments)

export interface StatTie { registerPaise: number; importedPaise: number; ledgerPostedPaise: number; paidPaise: number; ledgerPaidPaise: number; ok: boolean }
export interface PfReportData {
  rows: { month: string; employeeId: string; code: string; name: string; uan: string | null; grossPaise: number; epfWagesPaise: number; epsWagesPaise: number;
    edliWagesPaise: number; eePaise: number; epsPaise: number; erDiffPaise: number; adminPaise: number; edliPaise: number; ncpDays: number; totalPaise: number }[];
  ecr: { month: string; text: string; members: number; missing: string[]; challan: { ac1Paise: number; ac2Paise: number; ac10Paise: number; ac21Paise: number } }[];
  totalPaise: number; tie: StatTie;
}
export interface EsiReportData {
  rows: { month: string; employeeId: string; code: string; name: string; ipNumber: string | null; paidDays: number; wagesPaise: number; eePaise: number; erPaise: number; reasonCode: number; lastWorkingDay: string }[];
  uploads: { month: string; rows: (string | number)[][]; missing: string[] }[];
  totalPaise: number; tie: StatTie;
}
export interface PtReportData {
  byState: { stateCode: string; state: string; basis: string | null; hasRule: boolean; ptPaise: number;
    months: { month: string; employees: number; grossPaise: number; ptPaise: number; slabs: { ratePaise: number; count: number; grossPaise: number }[] }[];
    employees: { employeeId: string; code: string; name: string; months: number; grossPaise: number; ptPaise: number }[] }[];
  rows: { month: string; employeeId: string; code: string; name: string; state: string; grossPaise: number; ptPaise: number }[];
  totalPaise: number; tie: StatTie;
}
export interface LwfReportData {
  periods: { stateCode: string; state: string; month: string; period: string; employees: number; eePaise: number; erPaise: number }[];
  rows: { month: string; employeeId: string; code: string; name: string; state: string; eePaise: number; erPaise: number }[];
  totalPaise: number; tie: StatTie;
}
export interface SalaryChallanRow {
  id: string; forMonth: string; date: string; bsrCode: string; serial: string; taxPaise: number; surchargePaise: number; cessPaise: number;
  interestPaise: number; feePaise: number; totalPaise: number; bankAccountId: string; bank: string | null; entryId: string | null; notes: string | null; linkedPaise: number;
}
export interface TdsReportData {
  rows: { month: string; employeeId: string; code: string; name: string; grossPaise: number; tdsPaise: number; depositedPaise: number; challans: string[] }[];
  totalPaise: number; tie: StatTie;
  months: { month: string; deductedPaise: number; depositedPaise: number; linkedPaise: number; balancePaise: number; dueDate: string; late: boolean; status: string; challans: SalaryChallanRow[] }[];
}
export interface Form16Year {
  form: string; fyStart: number; assessmentYear: string;
  employee: { id: string; code: string; name: string; pan: string | null; designation: string | null; regime: 'new' | 'old'; from: string; to: string };
  grossPaise: number; hraExemptPaise: number; standardDeductionPaise: number; professionalTaxPaise: number; incomeFromSalaryPaise: number;
  chapterVIA: { section: string; amountPaise: number }[]; chapterVIAPaise: number; taxablePaise: number; slabTaxPaise: number; rebatePaise: number;
  surchargePaise: number; cessPaise: number; taxPaise: number; deductedPaise: number; balancePaise: number;
}
export interface Form24QData {
  fy: number; quarter: number; months: string[]; form: string; returnDueDate: string; receipt: { receiptNo: string; filedOn: string | null } | null;
  deductor: { name: string; tan: string | null; pan: string | null; address: string | null; type: string | null;
    responsible: { name: string | null; designation: string | null; pan: string | null; mobile: string | null; email: string | null } };
  challans: (SalaryChallanRow & { deductees: { employeeId: string; code: string; name: string; pan: string | null; month: string; paymentDate: string | null; amountPaidPaise: number; tdsPaise: number; depositedPaise: number; deductedOn: string | null }[] })[];
  unlinked: { employeeId: string; code: string; name: string; pan: string | null; month: string; tdsPaise: number; linkedPaise: number }[];
  totals: { paidPaise: number; deductedPaise: number; depositedPaise: number; linkedPaise: number };
  annexureII: Form16Year[] | null;
  issues: { level: 'error' | 'warning'; message: string }[];
}
export interface SalaryPaymentsData {
  month: string; status: string; netPaise: number; paidPaise: number;
  rows: { employeeId: string; code: string; name: string; netPaise: number; paidPaise: number; unpaidPaise: number;
    bankAccountName: string | null; bankAccountNo: string | null; bankIfsc: string | null;
    payments: { id: string; paidOn: string; amountPaise: number; bank: string; reference: string | null; entryId: string; reversed: boolean; reverseReason: string | null }[] }[];
}

export const payrollStatutory = {
  pf: (from: string, to: string) => api.get<PfReportData>('/api/payroll/statutory', { view: 'pf', from, to }),
  esi: (from: string, to: string) => api.get<EsiReportData>('/api/payroll/statutory', { view: 'esi', from, to }),
  pt: (from: string, to: string) => api.get<PtReportData>('/api/payroll/statutory', { view: 'pt', from, to }),
  lwf: (from: string, to: string) => api.get<LwfReportData>('/api/payroll/statutory', { view: 'lwf', from, to }),
  tds: (from: string, to: string) => api.get<TdsReportData>('/api/payroll/statutory', { view: 'tds', from, to }),
  form24q: (fy: number, quarter: number) => api.get<Form24QData>('/api/payroll/salary-tds', { view: '24q', fy, quarter }),
  payments: (runId: string) => api.get<SalaryPaymentsData>(`/api/payroll/runs/${runId}/payments`),
  bankFile: (runId: string, bankAccountId: string, date: string) => api.get<{ columns: string[]; rows: string[][]; totalPaise: number; missing: string[] }>(
    `/api/payroll/runs/${runId}/payments`, { view: 'bank-file', bankAccountId, date }),
  pay: (runId: string, input: { bankAccountId: string; date: string; employeeIds: string[] | null; reference?: string | null }) =>
    api.post<{ paidPaise: number; employees: number; fullyPaid: boolean }>(`/api/payroll/runs/${runId}/payments`, { action: 'pay', ...input }),
  reversePayment: (runId: string, paymentId: string, reason: string | null) =>
    api.post(`/api/payroll/runs/${runId}/payments`, { action: 'reverse', paymentId, reason }),
};

// ── Status review 7, item 14: the integration check and payroll imports ─────

export interface IntegrationCheckLine { label: string; code: string | null; accountId: string | null; registerPaise: number; ledgerPaise: number; differencePaise: number }
export interface IntegrationCheckData {
  from: string; to: string; monthEnd: string;
  payroll: {
    ok: boolean;
    runs: { kind: 'run' | 'import'; id: string; month: string; status: string; label: string; employees: number; components: { label: string; amountPaise: number }[]; lines: IntegrationCheckLine[]; entryIds: string[]; ok: boolean }[];
    liabilities: { code: string; label: string; accountId: string | null; postedPaise: number; settledPaise: number; subledgerPaise: number; ledgerPaise: number; settlementsPaise: number;
      otherPaise: number; differencePaise: number; ok: boolean; other: { entryId: string; entryNo: number; date: string; source: string; memo: string | null; amountPaise: number }[] }[];
    /** Runs counted on the payroll side post on or before this day: the same basis as the ledger. */
    postedThrough: string;
    /** Documents dated after To, on neither side: timing, not a difference. */
    timing: { kind: 'run' | 'import' | 'statutory_payment' | 'tds_challan' | 'salary_payment'; label: string; date: string; amountPaise: number; href: string | null }[];
  };
  inventory: {
    asOf: string; method: 'perpetual' | 'periodic'; perpetualFrom: string | null; stockValuePaise: number; ledgerPaise: number; differencePaise: number;
    status: 'pass' | 'pass_periodic' | 'difference'; itemCount: number; lastTrueUp: string | null; inventoryAccountId: string | null;
    movements: { sourceType: string; entries: number; amountPaise: number }[];
    items: { itemId: string; name: string; sku: string | null; qty: number; valuePaise: number; atTrueUpPaise: number; movedPaise: number }[];
  };
  external: {
    payrollImport: { month: string; source: string | null; at: string | null; status: string } | null;
    tallySync: { company: string; lastSyncedAt: string | null; lastError: string | null; inventory: boolean }[];
    tallyVoucherImport: { at: string | null; vouchers: number } | null;
    tallyExport: { kind: string; at: string | null; vouchers: number; ledgers: number; from: string | null; to: string | null } | null;
    tallyFileImport: { at: string | null; detail: string | null } | null;
  };
}
export interface PayrollImportRow {
  code: string; name: string; department?: string | null; basicPaise?: number; hraPaise?: number; otherPaise?: number; grossPaise: number;
  pfEmployeePaise?: number; pfEmployerPaise?: number; esiEmployeePaise?: number; esiEmployerPaise?: number; ptPaise?: number;
  lwfEmployeePaise?: number; lwfEmployerPaise?: number; tdsPaise?: number; advancePaise?: number; netPaise: number;
}
export interface PayrollImportResult {
  posted: boolean; importId: string | null; problems: { row: number; code: string; message: string }[];
  totals: { employees: number; basicPaise: number; hraPaise: number; otherPaise: number; grossPaise: number; pfPaise: number; esiPaise: number; ptPaise: number; lwfPaise: number; tdsPaise: number; advancesPaise: number; netPaise: number; employerPaise: number };
}
export interface PayrollImportListRow {
  id: string; month: string; sourceSystem: string | null; fileName: string | null; employees: number; status: 'posted' | 'reversed';
  grossPaise: number; employerPaise: number; pfPaise: number; esiPaise: number; ptPaise: number; lwfPaise: number; tdsPaise: number; advancesPaise: number; netPaise: number;
  entryId: string | null; reverseReason: string | null; by: string | null; at: string;
}

export const integration = {
  check: (from: string, to: string) => api.get<IntegrationCheckData>('/api/integration-check', { from, to }),
  imports: () => api.get<{ imports: PayrollImportListRow[] }>('/api/payroll/imports'),
  importRegister: (input: { month: string; sourceSystem?: string | null; fileName?: string | null; rows: PayrollImportRow[]; dryRun: boolean; paidFromBankAccountId?: string | null; paidOn?: string | null }) =>
    api.post<PayrollImportResult>('/api/payroll/imports', input),
};

// ── GSTR-7 and GSTR-8 (status review 7) ──────────────────────────────────────
// GST withheld by this book: TDS as a deductor (CGST Act s.51, GSTR-7) and TCS
// as an e-commerce operator (s.52, GSTR-8). See app/api/gst/withholding.

export interface WithholdingHeadsRow { igstPaise: number; cgstPaise: number; sgstPaise: number }
export interface WithholdingPaymentRow extends WithholdingHeadsRow {
  id: string; returnType: 'GSTR7' | 'GSTR8'; period: string; paidOn: string; cpin: string | null;
  bankAccountId: string | null; bankName: string | null; interestPaise: number; lateFeePaise: number; totalPaise: number;
  journalEntryId: string | null; notes: string | null;
}
export interface WithholdingInterest {
  dueDate: string; daysLate: number; interest: WithholdingHeadsRow; lateFee: { cgstPaise: number; sgstPaise: number }; basis: string;
}
export interface WithholdingRole { on: boolean; gstin: string | null; ownGstin: boolean; legalName: string; tradeName: string | null; stateCode: string }
export interface WithholdingFiling { on: string; reference: string | null; by: string | null }

export interface Gstr7DeductionRow extends WithholdingHeadsRow {
  id: string; date: string; vendorId: string; vendorName: string; deducteeGstin: string;
  billId: string | null; billNo: string | null; vendorInvoiceNo: string | null;
  contractRef: string | null; contractValuePaise: number; taxablePaise: number; totalPaise: number;
  certificateNo: string | null; notes: string | null; amended: boolean;
}
export interface Gstr7DeducteeRow extends WithholdingHeadsRow { gstin: string; name: string; count: number; taxablePaise: number; totalPaise: number; certificateNo: string | null }
export interface Gstr7AmendmentRow extends WithholdingHeadsRow {
  deductionId: string; date: string; originalMonth: string; vendorName: string;
  originalGstin: string; originalTaxablePaise: number; originalTaxPaise: number; gstin: string; taxablePaise: number; deltaPaise: number;
}
export interface PendingTdsBillRow {
  billId: string; billNo: string; vendorInvoiceNo: string; billDate: string; vendorId: string; vendorName: string; gstin: string;
  placeOfSupply: string; taxablePaise: number; taxPaise: number; totalPaise: number; outstandingPaise: number;
  preview: WithholdingHeadsRow & { applies: boolean; reason: string; totalPaise: number };
}
export interface Gstr7Response {
  view: 'gstr7';
  period: { month: string; from: string; to: string; label: string };
  role: WithholdingRole; dueDate: string; filing: WithholdingFiling | null;
  deductions: Gstr7DeductionRow[]; table3: Gstr7DeducteeRow[]; table4: Gstr7AmendmentRow[];
  table5: { payable: WithholdingHeadsRow; paid: WithholdingHeadsRow; balance: WithholdingHeadsRow };
  table6: WithholdingInterest; payment: WithholdingPaymentRow | null; pending: PendingTdsBillRow[];
  tieOut: { ledgerWithheldPaise: number; returnWithheldPaise: number; differencePaise: number; otherPaise: number; paymentsPaise: number; closingBalancePaise: number };
  totals: { taxablePaise: number; taxPaise: number; deductees: number };
  notes: string[];
}
export interface Gstr7aResponse {
  view: 'gstr7a'; certificateNo: string | null; month: string; monthLabel: string;
  deductor: { gstin: string | null; legalName: string; tradeName: string | null; address: string | null; email: string | null; phone: string | null };
  deductee: { gstin: string; legalName: string; tradeName: string | null; address: string | null; stateCode: string };
  lines: (WithholdingHeadsRow & { id: string; date: string; contractRef: string | null; contractValuePaise: number; billNo: string | null; vendorInvoiceNo: string | null; billDate: string | null; taxablePaise: number })[];
  totals: WithholdingHeadsRow & { taxablePaise: number; taxPaise: number };
  paid: { on: string; cpin: string | null } | null;
  filed: WithholdingFiling | null;
}
export interface TdsPreview extends WithholdingHeadsRow {
  /** Why it cannot be deducted as it stands; the figures are then left out. */
  problem: string | null;
  vendorName: string; deducteeGstin: string; taxablePaise: number; contractValuePaise: number; placeOfSupply: string;
  applies: boolean; inter: boolean; reason: string; ratePct: number; totalPaise: number; billOutstandingPaise: number | null;
}

export interface EcoSupplyRow extends WithholdingHeadsRow {
  id: string; date: string; section: '52' | '9_5'; supplierId: string; supplierName: string; supplierGstin: string;
  placeOfSupply: string; inter: boolean;
  grossRegisteredPaise: number; returnsRegisteredPaise: number; grossUnregisteredPaise: number; returnsUnregisteredPaise: number;
  netPaise: number; ratePct: number; totalPaise: number; notes: string | null; amended: boolean;
}
export interface Gstr8SupplierRow extends WithholdingHeadsRow {
  gstin: string; name: string; supRPaise: number; retsupRPaise: number; supUPaise: number; retsupUPaise: number; netPaise: number; totalPaise: number;
}
export interface EcoAmendValues extends WithholdingHeadsRow { gstin: string; valuePaise: number; supR?: number; retsupR?: number; supU?: number; retsupU?: number }
export interface Gstr8AmendmentRow { supplyId: string; date: string; originalMonth: string; supplierName: string; original: EcoAmendValues; amended: EcoAmendValues; deltaPaise: number }
export interface Gstr8Response {
  view: 'gstr8';
  period: { month: string; from: string; to: string; label: string };
  role: WithholdingRole; dueDate: string; ratePct: number; filing: WithholdingFiling | null;
  supplies: EcoSupplyRow[]; table3: Gstr8SupplierRow[]; table4: Gstr8AmendmentRow[];
  table5: { payable: WithholdingHeadsRow; paid: WithholdingHeadsRow; balance: WithholdingHeadsRow };
  table6: WithholdingInterest; payment: WithholdingPaymentRow | null;
  section95: WithholdingHeadsRow & { count: number; netPaise: number };
  tieOut: { ledgerCollectedPaise: number; returnCollectedPaise: number; differencePaise: number; otherPaise: number; paymentsPaise: number; closingBalancePaise: number };
  totals: { netPaise: number; taxPaise: number; suppliers: number };
  notes: string[];
}

export interface GstTdsDeductionBody {
  billId?: string | null; vendorId?: string | null; deductionDate: string; contractRef?: string | null;
  contractValuePaise?: number | null; taxablePaise?: number | null; placeOfSupply?: string | null; notes?: string | null;
}
export interface EcoSupplyBody {
  supplierId: string; entryDate: string; section: '52' | '9_5'; placeOfSupply: string;
  grossRegisteredPaise: number; returnsRegisteredPaise: number; grossUnregisteredPaise: number; returnsUnregisteredPaise: number;
  gstRatePct?: number | null; notes?: string | null;
}
export interface WithholdingPaymentBody {
  returnType: 'GSTR7' | 'GSTR8'; period: string; paidOn: string; cpin?: string | null; bankAccountId: string;
  igstPaise: number; cgstPaise: number; sgstPaise: number; interestPaise?: number; lateFeePaise?: number; notes?: string | null;
}

const WH = '/api/gst/withholding';
const whReason = (reason?: string | null) => (reason?.trim() ? `&reason=${encodeURIComponent(reason.trim())}` : '');
export const withholding = {
  gstr7: (period: string) => api.get<Gstr7Response>(WH, { view: 'gstr7', period }),
  gstr7File: (period: string) => api.get<Record<string, unknown>>(WH, { view: 'gstr7-file', period }),
  gstr7a: (period: string, gstin: string) => api.get<Gstr7aResponse>(WH, { view: 'gstr7a', period, gstin }),
  tdsPreview: (q: { billId?: string; vendorId?: string; date: string; contractValuePaise?: number; taxablePaise?: number; pos?: string }) =>
    api.get<TdsPreview>(WH, { view: 'tds-preview', ...q }),
  deduct: (b: GstTdsDeductionBody) => api.post<{ id: number; totalPaise: number }>(WH, { action: 'tds-deduct', ...b }),
  updateDeduction: (id: string, b: GstTdsDeductionBody) => api.put(WH, { kind: 'tds', id, ...b }),
  deleteDeduction: (id: string, reason?: string | null) => api.delete(`${WH}?kind=tds&id=${id}${whReason(reason)}`),
  amendDeduction: (id: string, b: { date: string; deducteeGstin?: string | null; taxablePaise: number; placeOfSupply?: string | null; notes?: string | null }) =>
    api.post(WH, { action: 'tds-amend', id, ...b }),
  undoDeductionAmendment: (id: string, month: string, reason?: string | null) => api.delete(`${WH}?kind=tds-amendment&id=${id}&month=${month}${whReason(reason)}`),
  setCertificate: (period: string, gstin: string, certificateNo: string | null) => api.post(WH, { action: 'certificate', period, gstin, certificateNo }),
  gstr8: (period: string) => api.get<Gstr8Response>(WH, { view: 'gstr8', period }),
  gstr8File: (period: string) => api.get<Record<string, unknown>>(WH, { view: 'gstr8-file', period }),
  addSupply: (b: EcoSupplyBody) => api.post<{ id: number; totalPaise: number }>(WH, { action: 'eco-supply', ...b }),
  updateSupply: (id: string, b: EcoSupplyBody) => api.put(WH, { kind: 'eco', id, ...b }),
  deleteSupply: (id: string, reason?: string | null) => api.delete(`${WH}?kind=eco&id=${id}${whReason(reason)}`),
  amendSupply: (id: string, b: { date: string; supplierGstin?: string | null; grossRegisteredPaise: number; returnsRegisteredPaise: number; grossUnregisteredPaise: number; returnsUnregisteredPaise: number; notes?: string | null }) =>
    api.post(WH, { action: 'eco-amend', id, ...b }),
  undoSupplyAmendment: (id: string, month: string, reason?: string | null) => api.delete(`${WH}?kind=eco-amendment&id=${id}&month=${month}${whReason(reason)}`),
  pay: (b: WithholdingPaymentBody) => api.post<{ id: number; totalPaise: number }>(WH, { action: 'payment', ...b }),
  updatePayment: (id: string, b: WithholdingPaymentBody) => api.put(WH, { kind: 'payment', id, ...b }),
  deletePayment: (id: string, reason?: string | null) => api.delete(`${WH}?kind=payment&id=${id}${whReason(reason)}`),
};

// ── GSTR-9 (status review 7) ─────────────────────────────────────────────────
// The annual return, tables 4 to 19, from /api/gst/annual (lib/server/gst/gstr9.ts).

export type Gstr9Annual = import('../gst/gstr9-types').Gstr9 & { view: 'gstr9' };
export type Gstr9AnnualInputs = import('../gst/gstr9-types').Gstr9Inputs;
export type Gstr9AnnualHeads = import('../gst/gstr9-types').TaxHeads;
export type Gstr9AnnualHsnRow = import('../gst/gstr9-types').HsnSummaryRow;

export const gstr9Annual = {
  /** `fy` is the year the financial year starts in: 2025 for 2025-26. */
  get: (fy: number, branchId?: string) => api.get<Gstr9Annual>('/api/gst/annual', { view: 'gstr9', fy, branchId }),
  /** The file the portal's offline tool takes, in the GSTN's own schema. */
  file: (fy: number, branchId?: string) => api.get<Record<string, unknown>>('/api/gst/annual', { view: 'gstr9-file', fy, branchId }),
  inputs: (fy: number) => api.get<{ fy: number; inputs: Gstr9AnnualInputs }>('/api/gst/annual', { view: 'gstr9-inputs', fy }),
  saveInputs: (fy: number, inputs: Gstr9AnnualInputs) => api.put<{ fy: number; inputs: Gstr9AnnualInputs }>('/api/gst/annual', { fy, inputs }),
  deleteInputs: (fy: number) => api.delete<{ fy: number; deleted: true }>(`/api/gst/annual?fy=${fy}`),
};

// ── GST return filing reports (status review 7, item 11) ─────────────────────
// GSTR-1 table by table with its tie-out, GSTR-3B's checks and its payment,
// the GSTR-1 vs 3B vs books reconciliation, GSTR-2B claim decisions, and the
// filed mark of any return (/api/gst/returns, /api/gst/filing, /api/gst/gstr2b).

export type Gstr1ReportView = import('../server/gst/gstr1-report').Gstr1Report;
export type Gstr1DocRowView = import('../server/gst/gstr1-report').Gstr1DocRow;
export type Gstr3bChecksView = import('../server/gst/gstr3b-checks').Gstr3bChecks;
export type ReconciliationView = Awaited<ReturnType<typeof import('../server/gst/gstr3b-checks').reconciliation>>;
export type Gstr3bPaymentView = import('../server/gst/gstr3b-payment').Gstr3bPaymentView;
export type Gstr3bSettlementView = Awaited<ReturnType<typeof import('../server/gst/gstr3b-payment').gstr3bSettlement>>;
export type ClaimShiftView = import('../server/gst/itc-claims').ClaimShift;

const GR = '/api/gst/returns';
export const gstReturns = {
  gstr1Report: (period: string) => api.get<Gstr1ReportView>(GR, { view: 'gstr1-report', period }),
  gstr3bChecks: (ret: string) => api.get<Gstr3bChecksView>(GR, { view: 'gstr3b-checks', ret }),
  gstr3bPayment: (ret: string) => api.get<{ recorded: Gstr3bPaymentView | null; settlement: Gstr3bSettlementView }>(GR, { view: 'gstr3b-payment', ret }),
  recordPayment: (b: { period: string; paidOn: string; cpin?: string | null; bankAccountId?: string | null; notes?: string | null }) =>
    api.post<{ id: number; journalEntryId: number }>(GR, { action: 'gstr3b-payment', ...b }),
  updatePayment: (id: string, b: { period: string; paidOn: string; cpin?: string | null; bankAccountId?: string | null; notes?: string | null }) =>
    api.put<{ id: number }>(`${GR}?id=${id}`, b),
  deletePayment: (id: string, reason?: string | null) => api.delete(`${GR}?id=${id}${reason?.trim() ? `&reason=${encodeURIComponent(reason.trim())}` : ''}`),
  reconciliation: (fy: number) => api.get<ReconciliationView>(GR, { view: 'reconciliation', fy }),
  itcClaims: (period: string) => api.get<{ period: string; shifts: ClaimShiftView[]; decisions: { billId: string; number: string; vendorInvoiceNo: string | null; billDate: string; party: string; gstin: string | null; decision: 'accept' | 'defer' | 'claim_later'; claimPeriod: string | null; note: string | null; by: string | null; taxPaise: number }[] }>(GR, { view: 'itc-claims', period }),
  setClaim: (b: { billIds: string[]; decision: 'accept' | 'defer' | 'claim_later'; claimPeriod?: string | null; note?: string | null }) =>
    api.post<{ changed: number; bills: string[] }>('/api/gst/gstr2b', { action: 'claim', ...b }),
};

// ── Admin approval of undoing or changing posted work ───────────────────────

export interface AdminRequestRow {
  id: string; kind: 'undo' | 'invoice_edit'; label: string; status: 'pending' | 'approved' | 'rejected' | 'done' | 'failed' | 'withdrawn';
  requestedBy: string; requestedById: string; reason: string | null; at: string;
  decidedBy: string | null; decidedAt: string | null; note: string | null; result: string | null;
}
export const adminRequests = {
  list: () => api.get<{ requests: AdminRequestRow[]; isAdmin: boolean }>('/api/admin-requests'),
  decide: (id: string, decision: 'approve' | 'reject', note?: string) =>
    api.post<{ status: string; message: string | null }>('/api/admin-requests', { action: decision, id, note: note ?? null }),
  withdraw: (id: string) => api.post<{ ok: true }>('/api/admin-requests', { action: 'withdraw', id }),
};
