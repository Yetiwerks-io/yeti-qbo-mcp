// Header fields and email sending shared by the customer-facing sales forms
// (estimate, credit memo, refund receipt, and send_invoice). Lines live in
// sales-lines.ts.

import QuickBooks from "node-quickbooks";
import { promisify, promisifyWrite } from "../../client/index.js";
import { buildQboUrl } from "../../utils/index.js";
import { resolveCustomerArg, resolveDepartmentInput, type QboRef } from "./sales-lines.js";

// One address, no spaces or separators. QBO's /send takes a single sendTo.
const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

export function checkEmail(address: string, field: string): void {
  if (!EMAIL.test(address)) {
    throw new Error(`${field} must be a single email address (got "${address}")`);
  }
}

// A type alias rather than an interface so the handler arg types built from
// it stay assignable from the dispatcher's Record<string, unknown>.
export type CommonHeaderArgs = {
  txn_date?: string;
  customer_name?: string;
  customer_id?: string;
  department_name?: string;
  department_id?: string;
  memo?: string;
  customer_memo?: string;
  bill_email?: string;
  doc_number?: string;
};

export interface CommonHeader {
  fields: Record<string, unknown>;
  preview: string[];
  customerRef?: { value: string; name: string };
}

/**
 * The header every sales form shares, resolved for a create: payload fields
 * plus the matching preview lines.
 */
export async function resolveCommonHeader(
  client: QuickBooks,
  args: CommonHeaderArgs,
  opts: { customerRequired: boolean; noun: string }
): Promise<CommonHeader> {
  const { txn_date, customer_name, customer_id, department_name, department_id, memo, customer_memo, bill_email, doc_number } = args;

  if (opts.customerRequired && !customer_name && !customer_id) {
    throw new Error(`Either customer_name or customer_id is required for ${opts.noun}s`);
  }
  if (bill_email) checkEmail(bill_email, "bill_email");

  const customerRef = await resolveCustomerArg(client, customer_name, customer_id);
  const deptInput = department_id || department_name;
  const departmentRef = deptInput ? await resolveDepartmentInput(client, deptInput) : undefined;

  const fields: Record<string, unknown> = {
    ...(txn_date && { TxnDate: txn_date }),
    ...(customerRef && { CustomerRef: customerRef }),
    ...(departmentRef && { DepartmentRef: departmentRef }),
    ...(memo && { PrivateNote: memo }),
    ...(customer_memo && { CustomerMemo: { value: customer_memo } }),
    ...(bill_email && { BillEmail: { Address: bill_email } }),
    ...(doc_number && { DocNumber: doc_number }),
  };

  const preview = [
    `Customer: ${customerRef?.name || "(none)"}`,
    `Date: ${txn_date || "(today)"}`,
    `Ref no.: ${doc_number || "(auto-assign)"}`,
    `Department: ${departmentRef?.name || "(none)"}`,
    `Memo: ${memo || "(none)"}`,
    `Customer Memo: ${customer_memo || "(none)"}`,
    `Bill Email: ${bill_email || "(none)"}`,
  ];

  return { fields, preview, customerRef };
}

export interface StoredSalesForm {
  Id: string;
  SyncToken: string;
  TxnDate?: string;
  DocNumber?: string;
  PrivateNote?: string;
  CustomerRef?: QboRef;
  DepartmentRef?: QboRef;
  CustomerMemo?: { value?: string };
  BillEmail?: { Address?: string };
  TotalAmt?: number;
  EmailStatus?: string;
  Line?: unknown[];
  [key: string]: unknown;
}

const shown = (v: unknown) => (v === undefined || v === null || v === "" ? "(none)" : String(v));

export function changeLine(label: string, before: unknown, after: unknown): string {
  return `  ${label}: ${shown(before)} → ${shown(after)}`;
}

/**
 * Apply the shared header edits to a sparse update body. Returns the
 * before/after preview lines for whatever changed.
 */
export async function applyCommonHeaderEdits(
  client: QuickBooks,
  current: StoredSalesForm,
  args: CommonHeaderArgs,
  updated: Record<string, unknown>
): Promise<string[]> {
  const changes: string[] = [];
  const { txn_date, doc_number, memo, customer_memo, bill_email, customer_name, customer_id, department_name, department_id } = args;

  if (txn_date !== undefined) {
    updated.TxnDate = txn_date;
    changes.push(changeLine("Date", current.TxnDate, txn_date));
  }
  if (doc_number !== undefined) {
    updated.DocNumber = doc_number;
    changes.push(changeLine("Ref no.", current.DocNumber, doc_number));
  }
  if (memo !== undefined) {
    updated.PrivateNote = memo;
    changes.push(changeLine("Memo", current.PrivateNote, memo));
  }
  if (customer_memo !== undefined) {
    updated.CustomerMemo = { value: customer_memo };
    changes.push(changeLine("Customer Memo", current.CustomerMemo?.value, customer_memo));
  }
  if (bill_email !== undefined) {
    checkEmail(bill_email, "bill_email");
    updated.BillEmail = { Address: bill_email };
    changes.push(changeLine("Bill Email", current.BillEmail?.Address, bill_email));
  }
  if (customer_name !== undefined || customer_id !== undefined) {
    const ref = await resolveCustomerArg(client, customer_name, customer_id);
    updated.CustomerRef = ref;
    changes.push(changeLine("Customer", current.CustomerRef?.name || current.CustomerRef?.value, ref?.name));
  }
  const deptInput = department_id ?? department_name;
  if (deptInput !== undefined) {
    const ref = await resolveDepartmentInput(client, deptInput);
    updated.DepartmentRef = ref;
    changes.push(changeLine("Department", current.DepartmentRef?.name || current.DepartmentRef?.value, ref.name));
  }
  return changes;
}

// ---------------------------------------------------------------------------
// Emailing a form
// ---------------------------------------------------------------------------

export interface SendableForm {
  label: string;          // "Estimate"
  getMethod: string;      // "getEstimate"
  sendMethod: string;     // "sendEstimatePdf"
  urlPath: string;        // app route, "estimate"
  // Extra summary lines for the preview (expiration, due date, balance...).
  summarize?: (e: StoredSalesForm) => string[];
}

/**
 * Email a sales form's PDF through QBO's /send endpoint.
 *
 * QBO does not deduplicate sends: every call emails the customer again. So the
 * form is read first, and one whose EmailStatus is already EmailSent is
 * refused unless allow_resend is set. The read also turns a missing recipient
 * into a clear error rather than a QBO validation fault, and lets the draft
 * preview show exactly who would get it.
 */
export async function sendSalesForm(
  client: QuickBooks,
  form: SendableForm,
  args: { id: string; send_to?: string; allow_resend?: boolean; draft?: boolean }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { id, send_to, allow_resend = false, draft = true } = args;
  if (send_to !== undefined) checkEmail(send_to, "send_to");

  const current = await promisify<unknown>((cb) =>
    (client as unknown as Record<string, (id: string, cb: unknown) => void>)[form.getMethod](id, cb)
  ) as StoredSalesForm;

  const recipient = send_to || current.BillEmail?.Address;
  if (!recipient) {
    throw new Error(
      `${form.label} ${id} has no Bill Email, so there is no one to send it to. Nothing was sent. Pass send_to.`
    );
  }
  const alreadySent = current.EmailStatus === "EmailSent";
  const qboUrl = buildQboUrl(form.urlPath, "txnId", id);

  if (draft) {
    const preview = [
      `DRAFT - Send ${form.label} Preview`,
      "",
      `${form.label} ID: ${id}`,
      `Customer: ${current.CustomerRef?.name || current.CustomerRef?.value || "(none)"}`,
      `Ref no.: ${current.DocNumber || "(none)"}`,
      `Date: ${current.TxnDate || "(none)"}`,
      ...(form.summarize ? form.summarize(current) : []),
      `Total: $${(current.TotalAmt ?? 0).toFixed(2)}`,
      "",
      `Recipient: ${recipient}${send_to ? " (override)" : " (Bill Email on file)"}`,
      ...(send_to && send_to !== current.BillEmail?.Address
        ? [`QuickBooks may record ${send_to} as this ${form.label.toLowerCase()}'s Bill Email.`]
        : []),
      `Email status: ${current.EmailStatus || "(unknown)"}`,
      ...(alreadySent
        ? [`This ${form.label.toLowerCase()} was already emailed. Sending again emails the customer a second copy${allow_resend ? "." : "; pass allow_resend=true only if that is intended."}`]
        : []),
      "",
      `Set draft=false to email this ${form.label.toLowerCase()}.`,
      `View in QuickBooks: ${qboUrl}`,
    ];
    return { content: [{ type: "text", text: preview.join("\n") }] };
  }

  if (alreadySent && !allow_resend) {
    throw new Error(
      `${form.label} ${id} was already emailed (EmailStatus EmailSent). Nothing was sent. ` +
      `QuickBooks would email the customer again; pass allow_resend=true only if that is intended.`
    );
  }

  // node-quickbooks appends sendTo to the query string as-is, so encode it
  // here: an unencoded "+" in an address would arrive as a space.
  const send = (client as unknown as Record<string, (...a: unknown[]) => void>)[form.sendMethod].bind(client);
  const result = await promisifyWrite<unknown>((cb) =>
    send_to ? send(id, encodeURIComponent(send_to), cb) : send(id, cb)
  ) as StoredSalesForm | undefined;

  return {
    content: [{
      type: "text",
      text: [
        `${form.label} ${id} emailed to ${recipient}.`,
        `Email status: ${result?.EmailStatus || "(not reported)"}`,
        `View in QuickBooks: ${qboUrl}`,
      ].join("\n"),
    }],
  };
}
