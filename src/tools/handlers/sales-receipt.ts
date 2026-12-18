// Handlers for sales receipt tools (get, edit)

import QuickBooks from "node-quickbooks";
import {
  promisify,
  promisifyWrite,
  getAccountCache,
  getDepartmentCache,
  resolveCustomer,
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
  type SalesLineInput,
  type SalesLineChange,
  type QboSalesLine,
  type ClassRequest,
} from "./sales-lines.js";

export async function handleCreateSalesReceipt(
  client: QuickBooks,
  args: {
    txn_date: string;
    customer_name?: string;
    customer_id?: string;
    deposit_to_account?: string;
    department_name?: string;
    department_id?: string;
    memo?: string;
    doc_number?: string;
    lines: SalesLineInput[];
    draft?: boolean;
  }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const {
    txn_date, customer_name, customer_id,
    deposit_to_account, department_name, department_id,
    memo, doc_number, lines, draft = true,
  } = args;

  if (!lines || lines.length === 0) {
    throw new Error("At least one line is required");
  }

  // Resolve customer (optional)
  let customerRef: { value: string; name: string } | undefined;
  if (customer_id) {
    customerRef = await resolveCustomer(client, customer_id);
  } else if (customer_name) {
    customerRef = await resolveCustomer(client, customer_name);
  }

  // Resolve deposit account (optional)
  let depositAccountRef: { value: string; name: string } | undefined;
  if (deposit_to_account) {
    const acctCache = await getAccountCache(client);
    depositAccountRef = toQboRef(
      resolveAccountRef(acctCache, deposit_to_account, { label: "Deposit account" })
    );
  }

  // Resolve department (header-level, optional)
  let departmentRef: { value: string; name: string } | undefined;
  const deptInput = department_id || department_name;
  if (deptInput) {
    const deptCache = await getDepartmentCache(client);
    const byId = deptCache.byId.get(deptInput);
    if (byId) {
      departmentRef = { value: byId.Id, name: byId.FullyQualifiedName || byId.Name };
    } else {
      const byName = deptCache.byName.get(deptInput.toLowerCase());
      if (byName) {
        departmentRef = { value: byName.Id, name: byName.FullyQualifiedName || byName.Name };
      } else {
        const byPartial = deptCache.items.find(d =>
          d.FullyQualifiedName?.toLowerCase().includes(deptInput.toLowerCase())
        );
        if (byPartial) {
          departmentRef = { value: byPartial.Id, name: byPartial.FullyQualifiedName || byPartial.Name };
        } else {
          throw new Error(`Department not found: "${deptInput}"`);
        }
      }
    }
  }

  // Resolve lines
  const { resolved: resolvedLines, lines: qboLines, totalCents, classRequests } =
    await buildSalesLines(client, lines);

  // Build QuickBooks SalesReceipt object
  const srObject: Record<string, unknown> = {
    TxnDate: txn_date,
    ...(customerRef && { CustomerRef: customerRef }),
    ...(depositAccountRef && { DepositToAccountRef: depositAccountRef }),
    ...(departmentRef && { DepartmentRef: departmentRef }),
    ...(memo && { PrivateNote: memo }),
    ...(doc_number && { DocNumber: doc_number }),
    Line: qboLines,
  };

  if (draft) {
    const preview = [
      "DRAFT - Sales Receipt Preview",
      "",
      `Customer: ${customerRef?.name || "(none)"}`,
      `Date: ${txn_date}`,
      `Ref no.: ${doc_number || "(auto-assign)"}`,
      `Deposit To: ${depositAccountRef?.name || "(default)"}`,
      `Department: ${departmentRef?.name || "(none)"}`,
      `Memo: ${memo || "(none)"}`,
      `Total: $${formatDollars(totalCents)}`,
      "",
      "Lines:",
      ...formatResolvedLines(resolvedLines),
      "",
      "Set draft=false to create this sales receipt.",
    ].join("\n");

    return {
      content: [{ type: "text", text: preview }],
    };
  }

  // Create the sales receipt
  const result = await promisifyWrite<unknown>((cb) =>
    client.createSalesReceipt(srObject, cb)
  ) as { Id: string; DocNumber?: string };
  const warning = await classDropWarning(client, qboLines, classRequests, result, {
    entityLabel: "sales receipt", editTool: "edit_sales_receipt",
  });

  const qboUrl = buildQboUrl("salesreceipt", "txnId", result.Id);

  const response = [
    "Sales Receipt Created!",
    "",
    `Customer: ${customerRef?.name || "(none)"}`,
    `Ref no.: ${result.DocNumber || "(auto-assigned)"}`,
    `Date: ${txn_date}`,
    `Total: $${formatDollars(totalCents)}`,
    "",
    `View in QuickBooks: ${qboUrl}`,
  ].join("\n");

  return {
    content: [{ type: "text", text: withWarning(response, warning) }],
  };
}

export async function handleGetSalesReceipt(
  client: QuickBooks,
  args: { id: string }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { id } = args;

  const salesReceipt = await promisify<unknown>((cb) =>
    client.getSalesReceipt(id, cb)
  ) as {
    Id: string;
    SyncToken: string;
    TxnDate: string;
    DocNumber?: string;
    PrivateNote?: string;
    TotalAmt?: number;
    CustomerRef?: { value: string; name?: string };
    DepositToAccountRef?: { value: string; name?: string };
    DepartmentRef?: { value: string; name?: string };
    Line?: Array<{
      Id: string;
      Amount: number;
      Description?: string;
      DetailType: string;
      SalesItemLineDetail?: {
        ItemRef: { value: string; name?: string };
        Qty?: number;
        UnitPrice?: number;
        ItemAccountRef?: { value: string; name?: string };
        ClassRef?: { value: string; name?: string };
        TaxCodeRef?: { value: string; name?: string };
      };
    }>;
  };
  const qboUrl = buildQboUrl("salesreceipt", "txnId", salesReceipt.Id);

  // Format summary
  const lines: string[] = [
    'Sales Receipt',
    '=============',
    `ID: ${salesReceipt.Id}`,
    `SyncToken: ${salesReceipt.SyncToken}`,
    `Customer: ${salesReceipt.CustomerRef?.name || salesReceipt.CustomerRef?.value || '(none)'}`,
    `Date: ${salesReceipt.TxnDate}`,
    `Ref no.: ${salesReceipt.DocNumber || '(none)'}`,
    `Deposit To: ${salesReceipt.DepositToAccountRef?.name || salesReceipt.DepositToAccountRef?.value || '(default)'}`,
    `Department: ${salesReceipt.DepartmentRef?.name || salesReceipt.DepartmentRef?.value || '(none)'}`,
    `Memo: ${salesReceipt.PrivateNote || '(none)'}`,
    `Total: $${(salesReceipt.TotalAmt || 0).toFixed(2)}`,
    '',
    'Lines:',
  ];

  lines.push(...formatStoredLines(salesReceipt.Line as QboSalesLine[] | undefined));

  lines.push('');
  lines.push(`View in QuickBooks: ${qboUrl}`);

  return outputReport(`salesreceipt-${salesReceipt.Id}`, salesReceipt, lines.join('\n'));
}

export async function handleEditSalesReceipt(
  client: QuickBooks,
  args: {
    id: string;
    txn_date?: string;
    memo?: string;
    customer_name?: string;
    deposit_to_account?: string;
    department_name?: string;
    lines?: SalesLineChange[];
    draft?: boolean;
  }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { id, txn_date, memo, customer_name, deposit_to_account, department_name, lines: lineChanges, draft = true } = args;

  // Fetch current SalesReceipt
  const current = await promisify<unknown>((cb) =>
    client.getSalesReceipt(id, cb)
  ) as {
    Id: string;
    SyncToken: string;
    TxnDate: string;
    DocNumber?: string;
    PrivateNote?: string;
    CustomerRef?: { value: string; name?: string };
    DepositToAccountRef?: { value: string; name?: string };
    DepartmentRef?: { value: string; name?: string };
    Line: Array<{
      Id: string;
      Amount: number;
      Description?: string;
      DetailType: string;
      SalesItemLineDetail?: {
        ItemRef: { value: string; name?: string };
        Qty?: number;
        UnitPrice?: number;
        ItemAccountRef?: { value: string; name?: string };
        ClassRef?: { value: string; name?: string };
        TaxCodeRef?: { value: string; name?: string };
      };
    }>;
  };

  // Always sparse. A full update nulls every writable field absent from the
  // payload, which silently cleared CustomerRef on any line edit. Sparse also
  // handles line changes (including deletion) provided the complete Line array
  // is sent. See docs/quickbooks-api-limitations.md.
  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
  };

  if (txn_date !== undefined) updated.TxnDate = txn_date;
  if (memo !== undefined) updated.PrivateNote = memo;

  // Resolve customer if provided
  if (customer_name !== undefined) {
    updated.CustomerRef = await resolveCustomer(client, customer_name);
  }

  // Resolve deposit_to_account if provided (needs account cache)
  if (deposit_to_account !== undefined) {
    const acctCache = await getAccountCache(client);
    updated.DepositToAccountRef = toQboRef(
      resolveAccountRef(acctCache, deposit_to_account, { label: "Deposit account" })
    );
  }

  // Resolve header-level department if provided
  if (department_name !== undefined) {
    const deptCache = await getDepartmentCache(client);
    let match = deptCache.byName.get(department_name.toLowerCase());
    if (!match) match = deptCache.items.find(d =>
      d.FullyQualifiedName?.toLowerCase().includes(department_name.toLowerCase())
    );
    if (!match) throw new Error(`Department not found: "${department_name}"`);
    updated.DepartmentRef = { value: match.Id, name: match.FullyQualifiedName || match.Name };
  }

  // Process line changes if provided
  let classRequests: ClassRequest[] = [];
  if (lineChanges && lineChanges.length > 0) {
    const applied = await applySalesLineChanges(client, current.Line as QboSalesLine[], lineChanges, "sales receipt");
    updated.Line = applied.lines;
    classRequests = applied.classRequests;
  }

  const qboUrl = buildQboUrl("salesreceipt", "txnId", id);

  if (draft) {
    const previewLines: string[] = [
      'DRAFT - Sales Receipt Edit Preview',
      '',
      `ID: ${id}`,
      `SyncToken: ${current.SyncToken}`,
      '',
      'Changes:',
    ];

    if (txn_date !== undefined) previewLines.push(`  Date: ${current.TxnDate} → ${txn_date}`);
    if (memo !== undefined) previewLines.push(`  Memo: ${current.PrivateNote || '(none)'} → ${memo}`);
    if (customer_name !== undefined) {
      const newCust = (updated.CustomerRef as { name?: string })?.name || customer_name;
      previewLines.push(`  Customer: ${current.CustomerRef?.name || '(none)'} → ${newCust}`);
    }
    if (deposit_to_account !== undefined) {
      const newAcct = (updated.DepositToAccountRef as { name?: string })?.name || deposit_to_account;
      previewLines.push(`  Deposit To: ${current.DepositToAccountRef?.name || '(default)'} → ${newAcct}`);
    }
    if (department_name !== undefined) {
      const newDept = (updated.DepartmentRef as { name?: string })?.name || department_name;
      previewLines.push(`  Department: ${current.DepartmentRef?.name || '(none)'} → ${newDept}`);
    }

    if (updated.Line) {
      previewLines.push('');
      previewLines.push('Updated Lines:');
      previewLines.push(...formatUpdatedLines(updated.Line as QboSalesLine[]));
    }

    previewLines.push('');
    previewLines.push('Set draft=false to apply these changes.');

    return {
      content: [{ type: "text", text: previewLines.join('\n') }],
    };
  }

  const result = await promisifyWrite<unknown>((cb) =>
    client.updateSalesReceipt(updated, cb)
  ) as { Id: string; SyncToken: string };
  const warning = await classDropWarning(client, (updated.Line as QboSalesLine[]) ?? [], classRequests, result, {
    entityLabel: "sales receipt", editTool: "edit_sales_receipt",
  });

  return {
    content: [{ type: "text", text: withWarning(formatUpdateResult("Sales Receipt", id, current.SyncToken, result.SyncToken, qboUrl), warning) }],
  };
}
