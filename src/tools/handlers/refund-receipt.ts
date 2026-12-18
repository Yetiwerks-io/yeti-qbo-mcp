// Handlers for refund receipt tools (create, get, edit)
//
// A refund receipt is the reverse of a sales receipt: the customer is paid back
// on the spot, out of DepositToAccountRef (the account the money leaves).

import QuickBooks from "node-quickbooks";
import {
  promisify,
  promisifyWrite,
  getAccountCache,
  resolveAccountRef,
  toQboRef,
} from "../../client/index.js";
import { buildQboUrl, formatDollars, outputReport, formatUpdateResult } from "../../utils/index.js";
import {
  buildSalesLines,
  applySalesLineChanges,
  formatResolvedLines,
  formatUpdatedLines,
  formatStoredLines,
  classDropWarning,
  withWarning,
  type QboRef,
  type SalesLineInput,
  type SalesLineChange,
  type QboSalesLine,
  type ClassRequest,
} from "./sales-lines.js";
import {
  resolveCommonHeader,
  applyCommonHeaderEdits,
  changeLine,
  type CommonHeaderArgs,
  type StoredSalesForm,
} from "./sales-form.js";
import { resolvePaymentMethod } from "./payment.js";

interface StoredRefundReceipt extends StoredSalesForm {
  DepositToAccountRef?: QboRef;
  PaymentMethodRef?: QboRef;
  PaymentRefNum?: string;
  Balance?: number;
}

type CreateRefundReceiptArgs = CommonHeaderArgs & {
  txn_date: string;
  refund_from_account: string;
  payment_method?: string;
  lines: SalesLineInput[];
  draft?: boolean;
};

type EditRefundReceiptArgs = CommonHeaderArgs & {
  id: string;
  refund_from_account?: string;
  payment_method?: string;
  lines?: SalesLineChange[];
  draft?: boolean;
};

const URL_PATH = "refundreceipt";
const LABELS = { entityLabel: "refund receipt", editTool: "edit_refund_receipt" };

// Accounts money can be refunded out of.
const REFUND_ACCOUNT_TYPES = ["Bank", "Credit Card", "Other Current Asset"];

/**
 * The account the refund is paid from. Matched like every other account input
 * (number, exact name, then partial), then held to the types a refund can come
 * out of, so a loose match can't quietly book the refund against an income or
 * expense account.
 */
async function resolveRefundAccount(client: QuickBooks, input: string): Promise<{ value: string; name: string }> {
  const cache = await getAccountCache(client);
  const ref = resolveAccountRef(cache, input, { label: "Refund-from account" });
  const type = cache.byId.get(ref.value)?.AccountType;
  if (!type || !REFUND_ACCOUNT_TYPES.includes(type)) {
    throw new Error(
      `Refund-from account "${ref.name}" is a ${type ?? "unknown"}-type account. ` +
      `A refund must come out of a ${REFUND_ACCOUNT_TYPES.join(", ")} account.`
    );
  }
  return toQboRef(ref);
}

export async function handleCreateRefundReceipt(
  client: QuickBooks,
  args: CreateRefundReceiptArgs
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { txn_date, refund_from_account, payment_method, lines, draft = true } = args;

  if (!refund_from_account) {
    throw new Error("refund_from_account is required: the bank or card account the refund is paid from");
  }
  const accountRef = await resolveRefundAccount(client, refund_from_account);
  const methodRef = payment_method ? await resolvePaymentMethod(client, payment_method) : undefined;
  const header = await resolveCommonHeader(client, args, { customerRequired: false, noun: "refund receipt" });
  const built = await buildSalesLines(client, lines);

  const refund: Record<string, unknown> = {
    ...header.fields,
    DepositToAccountRef: accountRef,
    ...(methodRef && { PaymentMethodRef: methodRef }),
    Line: built.lines,
  };

  if (draft) {
    const preview = [
      "DRAFT - Refund Receipt Preview",
      "",
      ...header.preview,
      `Refund From: ${accountRef.name}`,
      `Payment Method: ${methodRef?.name || "(none)"}`,
      `Total refund: $${formatDollars(built.totalCents)}`,
      "",
      "Lines:",
      ...formatResolvedLines(built.resolved),
      "",
      "Set draft=false to create this refund receipt.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = await promisifyWrite<unknown>((cb) =>
    client.createRefundReceipt(refund, cb)
  ) as { Id: string; DocNumber?: string };
  const warning = await classDropWarning(client, built.lines, built.classRequests, result, LABELS);

  const response = [
    "Refund Receipt Created!",
    "",
    `ID: ${result.Id}`,
    `Customer: ${header.customerRef?.name || "(none)"}`,
    `Ref no.: ${result.DocNumber || "(auto-assigned)"}`,
    `Date: ${txn_date}`,
    `Refund From: ${accountRef.name}`,
    `Total refund: $${formatDollars(built.totalCents)}`,
    "",
    `View in QuickBooks: ${buildQboUrl(URL_PATH, "txnId", result.Id)}`,
  ].join("\n");

  return { content: [{ type: "text", text: withWarning(response, warning) }] };
}

export async function handleGetRefundReceipt(
  client: QuickBooks,
  args: { id: string }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const refund = await promisify<unknown>((cb) =>
    client.getRefundReceipt(args.id, cb)
  ) as StoredRefundReceipt;

  const lines: string[] = [
    "Refund Receipt",
    "==============",
    `ID: ${refund.Id}`,
    `SyncToken: ${refund.SyncToken}`,
    `Customer: ${refund.CustomerRef?.name || refund.CustomerRef?.value || "(none)"}`,
    `Date: ${refund.TxnDate}`,
    `Ref no.: ${refund.DocNumber || "(none)"}`,
    `Refund From: ${refund.DepositToAccountRef?.name || refund.DepositToAccountRef?.value || "(none)"}`,
    `Payment Method: ${refund.PaymentMethodRef?.name || refund.PaymentMethodRef?.value || "(none)"}`,
    `Department: ${refund.DepartmentRef?.name || refund.DepartmentRef?.value || "(none)"}`,
    `Memo: ${refund.PrivateNote || "(none)"}`,
    `Customer Memo: ${refund.CustomerMemo?.value || "(none)"}`,
    `Total: $${(refund.TotalAmt || 0).toFixed(2)}`,
    "",
    "Lines:",
    ...formatStoredLines(refund.Line as QboSalesLine[] | undefined),
    "",
    `View in QuickBooks: ${buildQboUrl(URL_PATH, "txnId", refund.Id)}`,
  ];

  return outputReport(`refundreceipt-${refund.Id}`, refund, lines.join("\n"));
}

export async function handleEditRefundReceipt(
  client: QuickBooks,
  args: EditRefundReceiptArgs
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { id, refund_from_account, payment_method, lines: lineChanges, draft = true } = args;

  const current = await promisify<unknown>((cb) =>
    client.getRefundReceipt(id, cb)
  ) as StoredRefundReceipt;

  // Sparse against the SyncToken just read; lines, when touched, go whole.
  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
  };

  const changes = await applyCommonHeaderEdits(client, current, args, updated);
  if (refund_from_account !== undefined) {
    const ref = await resolveRefundAccount(client, refund_from_account);
    updated.DepositToAccountRef = ref;
    changes.push(changeLine("Refund From", current.DepositToAccountRef?.name || current.DepositToAccountRef?.value, ref.name));
  }
  if (payment_method !== undefined) {
    const ref = await resolvePaymentMethod(client, payment_method);
    updated.PaymentMethodRef = ref;
    changes.push(changeLine("Payment Method", current.PaymentMethodRef?.name || current.PaymentMethodRef?.value, ref.name));
  }

  let classRequests: ClassRequest[] = [];
  if (lineChanges && lineChanges.length > 0) {
    const applied = await applySalesLineChanges(client, current.Line as QboSalesLine[], lineChanges, "refund receipt");
    updated.Line = applied.lines;
    classRequests = applied.classRequests;
  }

  const qboUrl = buildQboUrl(URL_PATH, "txnId", id);

  if (draft) {
    const preview = [
      "DRAFT - Refund Receipt Edit Preview",
      "",
      `ID: ${id}`,
      `SyncToken: ${current.SyncToken}`,
      "",
      "Changes:",
      ...changes,
      ...(updated.Line ? ["", "Updated Lines:", ...formatUpdatedLines(updated.Line as QboSalesLine[])] : []),
      "",
      "Set draft=false to apply these changes.",
    ];
    return { content: [{ type: "text", text: preview.join("\n") }] };
  }

  const result = await promisifyWrite<unknown>((cb) =>
    client.updateRefundReceipt(updated, cb)
  ) as { Id: string; SyncToken: string };
  const warning = await classDropWarning(client, (updated.Line as QboSalesLine[]) ?? [], classRequests, result, LABELS);

  return {
    content: [{ type: "text", text: withWarning(formatUpdateResult("Refund Receipt", id, current.SyncToken, result.SyncToken, qboUrl), warning) }],
  };
}
