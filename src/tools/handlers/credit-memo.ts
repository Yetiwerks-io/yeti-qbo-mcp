// Handlers for credit memo tools (create, get, edit)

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
  type CommonHeaderArgs,
  type StoredSalesForm,
} from "./sales-form.js";

interface StoredCreditMemo extends StoredSalesForm {
  Balance?: number;
  RemainingCredit?: number;
}

type CreateCreditMemoArgs = CommonHeaderArgs & {
  txn_date: string;
  lines: SalesLineInput[];
  draft?: boolean;
};

type EditCreditMemoArgs = CommonHeaderArgs & {
  id: string;
  lines?: SalesLineChange[];
  draft?: boolean;
};

const URL_PATH = "creditmemo";
const LABELS = { entityLabel: "credit memo", editTool: "edit_credit_memo" };

export async function handleCreateCreditMemo(
  client: QuickBooks,
  args: CreateCreditMemoArgs
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { txn_date, lines, draft = true } = args;

  const header = await resolveCommonHeader(client, args, { customerRequired: true, noun: "credit memo" });
  const built = await buildSalesLines(client, lines);

  const creditMemo: Record<string, unknown> = {
    ...header.fields,
    Line: built.lines,
  };

  if (draft) {
    const preview = [
      "DRAFT - Credit Memo Preview",
      "",
      ...header.preview,
      `Total credit: $${formatDollars(built.totalCents)}`,
      "",
      "Lines:",
      ...formatResolvedLines(built.resolved),
      "",
      "Creating the credit does not apply it to an invoice; it stays open on the customer's account until applied.",
      "Set draft=false to create this credit memo.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = await promisifyWrite<unknown>((cb) =>
    client.createCreditMemo(creditMemo, cb)
  ) as { Id: string; DocNumber?: string };
  const warning = await classDropWarning(client, built.lines, built.classRequests, result, LABELS);

  const response = [
    "Credit Memo Created!",
    "",
    `ID: ${result.Id}`,
    `Customer: ${header.customerRef?.name}`,
    `Ref no.: ${result.DocNumber || "(auto-assigned)"}`,
    `Date: ${txn_date}`,
    `Total credit: $${formatDollars(built.totalCents)}`,
    "",
    `View in QuickBooks: ${buildQboUrl(URL_PATH, "txnId", result.Id)}`,
  ].join("\n");

  return { content: [{ type: "text", text: withWarning(response, warning) }] };
}

export async function handleGetCreditMemo(
  client: QuickBooks,
  args: { id: string }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const memo = await promisify<unknown>((cb) =>
    client.getCreditMemo(args.id, cb)
  ) as StoredCreditMemo;

  const lines: string[] = [
    "Credit Memo",
    "===========",
    `ID: ${memo.Id}`,
    `SyncToken: ${memo.SyncToken}`,
    `Customer: ${memo.CustomerRef?.name || memo.CustomerRef?.value || "(none)"}`,
    `Date: ${memo.TxnDate}`,
    `Ref no.: ${memo.DocNumber || "(none)"}`,
    `Department: ${memo.DepartmentRef?.name || memo.DepartmentRef?.value || "(none)"}`,
    `Memo: ${memo.PrivateNote || "(none)"}`,
    `Customer Memo: ${memo.CustomerMemo?.value || "(none)"}`,
    `Bill Email: ${memo.BillEmail?.Address || "(none)"}`,
    `Email Status: ${memo.EmailStatus || "(none)"}`,
    `Total: $${(memo.TotalAmt || 0).toFixed(2)}`,
    `Remaining credit: $${(memo.RemainingCredit ?? memo.Balance ?? 0).toFixed(2)}`,
    "",
    "Lines:",
    ...formatStoredLines(memo.Line as QboSalesLine[] | undefined),
    "",
    `View in QuickBooks: ${buildQboUrl(URL_PATH, "txnId", memo.Id)}`,
  ];

  return outputReport(`creditmemo-${memo.Id}`, memo, lines.join("\n"));
}

export async function handleEditCreditMemo(
  client: QuickBooks,
  args: EditCreditMemoArgs
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { id, lines: lineChanges, draft = true } = args;

  const current = await promisify<unknown>((cb) =>
    client.getCreditMemo(id, cb)
  ) as StoredCreditMemo;

  // Sparse against the SyncToken just read; lines, when touched, go whole.
  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
  };

  const changes = await applyCommonHeaderEdits(client, current, args, updated);

  let classRequests: ClassRequest[] = [];
  if (lineChanges && lineChanges.length > 0) {
    const applied = await applySalesLineChanges(client, current.Line as QboSalesLine[], lineChanges, "credit memo");
    updated.Line = applied.lines;
    classRequests = applied.classRequests;
  }

  const qboUrl = buildQboUrl(URL_PATH, "txnId", id);

  if (draft) {
    const preview = [
      "DRAFT - Credit Memo Edit Preview",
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
    client.updateCreditMemo(updated, cb)
  ) as { Id: string; SyncToken: string };
  const warning = await classDropWarning(client, (updated.Line as QboSalesLine[]) ?? [], classRequests, result, LABELS);

  return {
    content: [{ type: "text", text: withWarning(formatUpdateResult("Credit Memo", id, current.SyncToken, result.SyncToken, qboUrl), warning) }],
  };
}
