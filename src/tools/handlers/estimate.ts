// Handlers for estimate tools (create, get, edit, send)

import QuickBooks from "node-quickbooks";
import { promisify, promisifyWrite } from "../../client/index.js";
import { buildQboUrl, formatDollars, outputReport, formatUpdateResult } from "../../utils/index.js";
import {
  buildSalesLines,
  applySalesLineChanges,
  formatResolvedLines,
  formatUpdatedLines,
  formatStoredLines,
  classDropWarning,
  withWarning,
  type SalesLineInput,
  type SalesLineChange,
  type QboSalesLine,
  type ClassRequest,
} from "./sales-lines.js";
import {
  resolveCommonHeader,
  applyCommonHeaderEdits,
  changeLine,
  sendSalesForm,
  type CommonHeaderArgs,
  type StoredSalesForm,
} from "./sales-form.js";

// The statuses a caller may set. QBO also reports "Converted" once an estimate
// is turned into an invoice, but that comes from the link, not from an update.
const TXN_STATUSES = ["Pending", "Accepted", "Closed", "Rejected"] as const;

function normalizeTxnStatus(input: string): string {
  const match = TXN_STATUSES.find(s => s.toLowerCase() === input.trim().toLowerCase());
  if (!match) {
    throw new Error(`Invalid txn_status "${input}". Must be one of: ${TXN_STATUSES.join(", ")}`);
  }
  return match;
}

interface StoredEstimate extends StoredSalesForm {
  ExpirationDate?: string;
  TxnStatus?: string;
  AcceptedBy?: string;
  AcceptedDate?: string;
  LinkedTxn?: Array<{ TxnId: string; TxnType: string }>;
}

const URL_PATH = "estimate";

type CreateEstimateArgs = CommonHeaderArgs & {
  txn_date: string;
  expiration_date?: string;
  txn_status?: string;
  lines: SalesLineInput[];
  draft?: boolean;
};

type EditEstimateArgs = CommonHeaderArgs & {
  id: string;
  expiration_date?: string;
  txn_status?: string;
  lines?: SalesLineChange[];
  draft?: boolean;
};

export async function handleCreateEstimate(
  client: QuickBooks,
  args: CreateEstimateArgs
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { txn_date, expiration_date, txn_status, lines, draft = true } = args;

  const status = txn_status !== undefined ? normalizeTxnStatus(txn_status) : undefined;
  const header = await resolveCommonHeader(client, args, { customerRequired: true, noun: "estimate" });
  const built = await buildSalesLines(client, lines);

  const estimate: Record<string, unknown> = {
    ...header.fields,
    ...(expiration_date && { ExpirationDate: expiration_date }),
    ...(status && { TxnStatus: status }),
    Line: built.lines,
  };

  if (draft) {
    const preview = [
      "DRAFT - Estimate Preview",
      "",
      ...header.preview,
      `Expiration Date: ${expiration_date || "(none)"}`,
      `Status: ${status || "(QuickBooks default, Pending)"}`,
      `Total: $${formatDollars(built.totalCents)}`,
      "",
      "Lines:",
      ...formatResolvedLines(built.resolved),
      "",
      "Set draft=false to create this estimate.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = await promisifyWrite<unknown>((cb) =>
    client.createEstimate(estimate, cb)
  ) as { Id: string; DocNumber?: string; TxnStatus?: string };
  const warning = await classDropWarning(client, built.lines, built.classRequests, result, {
    entityLabel: "estimate", editTool: "edit_estimate",
  });

  const response = [
    "Estimate Created!",
    "",
    `ID: ${result.Id}`,
    `Customer: ${header.customerRef?.name}`,
    `Ref no.: ${result.DocNumber || "(auto-assigned)"}`,
    `Date: ${txn_date}`,
    `Status: ${result.TxnStatus || status || "(not reported)"}`,
    `Total: $${formatDollars(built.totalCents)}`,
    "",
    `View in QuickBooks: ${buildQboUrl(URL_PATH, "txnId", result.Id)}`,
  ].join("\n");

  return { content: [{ type: "text", text: withWarning(response, warning) }] };
}

export async function handleGetEstimate(
  client: QuickBooks,
  args: { id: string }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const estimate = await promisify<unknown>((cb) =>
    client.getEstimate(args.id, cb)
  ) as StoredEstimate;

  const lines: string[] = [
    "Estimate",
    "========",
    `ID: ${estimate.Id}`,
    `SyncToken: ${estimate.SyncToken}`,
    `Customer: ${estimate.CustomerRef?.name || estimate.CustomerRef?.value || "(none)"}`,
    `Date: ${estimate.TxnDate}`,
    `Expiration Date: ${estimate.ExpirationDate || "(none)"}`,
    `Status: ${estimate.TxnStatus || "(none)"}`,
    ...(estimate.AcceptedBy || estimate.AcceptedDate
      ? [`Accepted: ${[estimate.AcceptedBy, estimate.AcceptedDate].filter(Boolean).join(" on ")}`]
      : []),
    `Ref no.: ${estimate.DocNumber || "(none)"}`,
    `Department: ${estimate.DepartmentRef?.name || estimate.DepartmentRef?.value || "(none)"}`,
    `Memo: ${estimate.PrivateNote || "(none)"}`,
    `Customer Memo: ${estimate.CustomerMemo?.value || "(none)"}`,
    `Bill Email: ${estimate.BillEmail?.Address || "(none)"}`,
    `Email Status: ${estimate.EmailStatus || "(none)"}`,
    `Total: $${(estimate.TotalAmt || 0).toFixed(2)}`,
  ];

  if (estimate.LinkedTxn && estimate.LinkedTxn.length > 0) {
    lines.push("", "Linked Transactions:");
    for (const linked of estimate.LinkedTxn) lines.push(`  ${linked.TxnType} #${linked.TxnId}`);
  }

  lines.push("", "Lines:", ...formatStoredLines(estimate.Line as QboSalesLine[] | undefined));
  lines.push("", `View in QuickBooks: ${buildQboUrl(URL_PATH, "txnId", estimate.Id)}`);

  return outputReport(`estimate-${estimate.Id}`, estimate, lines.join("\n"));
}

export async function handleEditEstimate(
  client: QuickBooks,
  args: EditEstimateArgs
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { id, expiration_date, txn_status, lines: lineChanges, draft = true } = args;
  const status = txn_status !== undefined ? normalizeTxnStatus(txn_status) : undefined;

  const current = await promisify<unknown>((cb) =>
    client.getEstimate(id, cb)
  ) as StoredEstimate;

  // Sparse: only what changed, against the SyncToken just read. Lines, when
  // touched, go as the complete array — QBO replaces them wholesale.
  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
  };

  const changes = await applyCommonHeaderEdits(client, current, args, updated);
  if (expiration_date !== undefined) {
    updated.ExpirationDate = expiration_date;
    changes.push(changeLine("Expiration Date", current.ExpirationDate, expiration_date));
  }
  if (status !== undefined) {
    updated.TxnStatus = status;
    changes.push(changeLine("Status", current.TxnStatus, status));
  }

  let classRequests: ClassRequest[] = [];
  if (lineChanges && lineChanges.length > 0) {
    const applied = await applySalesLineChanges(client, current.Line as QboSalesLine[], lineChanges, "estimate");
    updated.Line = applied.lines;
    classRequests = applied.classRequests;
  }

  const qboUrl = buildQboUrl(URL_PATH, "txnId", id);

  if (draft) {
    const preview = [
      "DRAFT - Estimate Edit Preview",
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
    client.updateEstimate(updated, cb)
  ) as { Id: string; SyncToken: string };
  const warning = await classDropWarning(client, (updated.Line as QboSalesLine[]) ?? [], classRequests, result, {
    entityLabel: "estimate", editTool: "edit_estimate",
  });

  return {
    content: [{ type: "text", text: withWarning(formatUpdateResult("Estimate", id, current.SyncToken, result.SyncToken, qboUrl), warning) }],
  };
}

export async function handleSendEstimate(
  client: QuickBooks,
  args: { id: string; send_to?: string; allow_resend?: boolean; draft?: boolean }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  return sendSalesForm(client, {
    label: "Estimate",
    getMethod: "getEstimate",
    sendMethod: "sendEstimatePdf",
    urlPath: URL_PATH,
    summarize: (e) => {
      const est = e as StoredEstimate;
      return [
        `Expiration Date: ${est.ExpirationDate || "(none)"}`,
        `Status: ${est.TxnStatus || "(none)"}`,
      ];
    },
  }, args);
}
