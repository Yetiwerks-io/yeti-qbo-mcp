// Handlers for purchase order tools (create, get, edit, send).
//
// A PurchaseOrder is a non-posting transaction: it records what was ordered
// from a vendor and posts nothing to the ledger until it is received into a
// Bill (or an expense/check), at which point QBO links the two through
// LinkedTxn. That is why these tools take no A/P account. The API schema does
// carry an APAccountRef on PurchaseOrder, but on a document that never posts it
// has no effect on the books, and exposing it would invite the belief that
// picking an A/P account here decides where the eventual bill lands — it does
// not; the bill carries its own.
//
// Lines take the same two shapes as a Bill: account-based (category) lines and
// item-based lines with qty × unit price.

import QuickBooks from "node-quickbooks";
import {
  promisify,
  promisifyWrite,
  getAccountCache,
  getClassCache,
  getDepartmentCache,
  getVendorCache,
  resolveAccountRef,
  resolveVendorRef,
  resolveItem,
  resolveCustomerInput,
  toQboRef,
} from "../../client/index.js";
import type { ClassCache, DepartmentCache } from "../../types/index.js";
import {
  validateAmount,
  toCents,
  toDollars,
  formatDollars,
  sumCents,
  outputReport,
  formatUpdateResult,
} from "../../utils/index.js";

type Ref = { value: string; name?: string };
type ToolResult = { content: Array<{ type: string; text: string }> };

const PO_STATUSES = ["Open", "Closed"] as const;
type PoStatus = (typeof PO_STATUSES)[number];

interface ShipAddrInput {
  line1?: string;
  line2?: string;
  line3?: string;
  city?: string;
  country_sub_division_code?: string;
  postal_code?: string;
  country?: string;
}

interface PoLineInput {
  account_name?: string;
  account_id?: string;
  item_name?: string;
  item_id?: string;
  qty?: number;
  unit_price?: number;
  amount?: number;
  description?: string;
  class_name?: string;
  class_id?: string;
  customer_name?: string;
  customer_id?: string;
}

interface PoLineChange extends PoLineInput {
  line_id?: string;
  delete?: boolean;
}

interface PoLine {
  Id?: string;
  LineNum?: number;
  Amount: number;
  Description?: string;
  DetailType: string;
  AccountBasedExpenseLineDetail?: {
    AccountRef: Ref;
    ClassRef?: Ref;
    CustomerRef?: Ref;
    BillableStatus?: string;
  };
  ItemBasedExpenseLineDetail?: {
    ItemRef: Ref;
    Qty?: number;
    UnitPrice?: number;
    ClassRef?: Ref;
    CustomerRef?: Ref;
    BillableStatus?: string;
  };
  [key: string]: unknown;
}

interface PurchaseOrder {
  Id: string;
  SyncToken: string;
  TxnDate?: string;
  DueDate?: string;
  DocNumber?: string;
  PrivateNote?: string;
  Memo?: string;
  POStatus?: string;
  EmailStatus?: string;
  TotalAmt?: number;
  VendorRef: Ref;
  DepartmentRef?: Ref;
  POEmail?: { Address?: string };
  ShipAddr?: Record<string, string | undefined>;
  LinkedTxn?: Array<{ TxnId: string; TxnType: string }>;
  Line?: PoLine[];
}

// --- shared resolution helpers ---

function resolveClassRef(cache: ClassCache, nameOrId: string): { value: string; name: string } {
  const byId = cache.byId.get(nameOrId);
  if (byId) return { value: byId.Id, name: byId.FullyQualifiedName || byId.Name };
  const byName = cache.byName.get(nameOrId.toLowerCase());
  if (byName) return { value: byName.Id, name: byName.FullyQualifiedName || byName.Name };
  const byPartial = cache.items.find(c =>
    (c.FullyQualifiedName || c.Name).toLowerCase().includes(nameOrId.toLowerCase())
  );
  if (byPartial) return { value: byPartial.Id, name: byPartial.FullyQualifiedName || byPartial.Name };
  throw new Error(`Class not found: "${nameOrId}"`);
}

function resolveDepartmentRef(cache: DepartmentCache, input: string): { value: string; name: string } {
  const byId = cache.byId.get(input);
  if (byId) return { value: byId.Id, name: byId.FullyQualifiedName || byId.Name };
  const byName = cache.byName.get(input.toLowerCase());
  if (byName) return { value: byName.Id, name: byName.FullyQualifiedName || byName.Name };
  const byPartial = cache.items.find(d =>
    d.FullyQualifiedName?.toLowerCase().includes(input.toLowerCase())
  );
  if (byPartial) return { value: byPartial.Id, name: byPartial.FullyQualifiedName || byPartial.Name };
  throw new Error(`Department not found: "${input}"`);
}

function validatePoStatus(input: string): PoStatus {
  const match = PO_STATUSES.find(s => s.toLowerCase() === input.trim().toLowerCase());
  if (!match) {
    throw new Error(`Invalid po_status: "${input}". Must be one of: ${PO_STATUSES.join(", ")}`);
  }
  return match;
}

function validateEmail(input: string, field: string): string {
  const trimmed = input.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    throw new Error(`${field} "${input}" is not a valid email address`);
  }
  return trimmed;
}

function toShipAddr(input: ShipAddrInput): Record<string, string> {
  const addr: Record<string, string> = {};
  if (input.line1 !== undefined) addr.Line1 = input.line1;
  if (input.line2 !== undefined) addr.Line2 = input.line2;
  if (input.line3 !== undefined) addr.Line3 = input.line3;
  if (input.city !== undefined) addr.City = input.city;
  if (input.country_sub_division_code !== undefined) addr.CountrySubDivisionCode = input.country_sub_division_code;
  if (input.postal_code !== undefined) addr.PostalCode = input.postal_code;
  if (input.country !== undefined) addr.Country = input.country;
  if (Object.keys(addr).length === 0) {
    throw new Error("ship_addr must include at least one address field");
  }
  return addr;
}

function formatAddr(addr: Record<string, string | undefined> | undefined): string {
  if (!addr) return "(none)";
  const cityLine = [addr.City, addr.CountrySubDivisionCode, addr.PostalCode].filter(Boolean).join(" ");
  const parts = [addr.Line1, addr.Line2, addr.Line3, cityLine, addr.Country].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "(none)";
}

/**
 * Work out qty, unit price and amount for an item line, in cents.
 *
 * The amount is the money figure QBO totals, so it is the one held to whole
 * cents. A unit price may need more precision than that (QBO allows it on
 * items), but when the caller gives qty × unit_price the product must still land
 * on a whole cent — otherwise the line total would be silently rounded.
 */
function itemAmounts(
  label: string,
  input: { qty?: number; unit_price?: number; amount?: number },
  fallbackQty = 1,
  fallbackUnitPrice?: number
): { qty: number; unitPrice: number; amountCents: number } {
  const qty = input.qty ?? fallbackQty;
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error(`${label}: qty must be a positive number`);
  }

  if (input.amount !== undefined) {
    const amountCents = validateAmount(input.amount, `${label} amount`);
    if (amountCents < 0) throw new Error(`${label}: amount must not be negative`);
    if (input.unit_price !== undefined) {
      const product = Math.round(input.unit_price * qty * 100);
      if (product !== amountCents) {
        throw new Error(
          `${label}: qty ${qty} × unit_price ${input.unit_price} = $${formatDollars(product)}, ` +
            `which does not match amount $${formatDollars(amountCents)}. Give amount or unit_price, not both.`
        );
      }
      return { qty, unitPrice: input.unit_price, amountCents };
    }
    return { qty, unitPrice: toDollars(amountCents) / qty, amountCents };
  }

  const unitPrice = input.unit_price ?? fallbackUnitPrice;
  if (unitPrice === undefined) {
    throw new Error(`${label}: item lines need amount, or unit_price (qty defaults to 1)`);
  }
  if (!Number.isFinite(unitPrice) || unitPrice < 0) {
    throw new Error(`${label}: unit_price must not be negative`);
  }
  const rawCents = unitPrice * qty * 100;
  const amountCents = Math.round(rawCents);
  if (Math.abs(rawCents - amountCents) > 0.001) {
    throw new Error(
      `${label}: qty ${qty} × unit_price ${unitPrice} is not a whole number of cents. ` +
        `Give the line amount explicitly.`
    );
  }
  return { qty, unitPrice, amountCents };
}

function describeLine(line: PoLine): string {
  const desc = line.Description ? ` "${line.Description}"` : "";
  const amount = `$${formatDollars(toCents(line.Amount))}`;
  if (line.ItemBasedExpenseLineDetail) {
    const d = line.ItemBasedExpenseLineDetail;
    const cls = d.ClassRef ? ` [Class: ${d.ClassRef.name || d.ClassRef.value}]` : "";
    const cust = d.CustomerRef ? ` [Customer: ${d.CustomerRef.name || d.CustomerRef.value}]` : "";
    return `Item: ${d.ItemRef.name || d.ItemRef.value} (Qty ${d.Qty ?? 1} × $${d.UnitPrice ?? line.Amount}) = ${amount}${cls}${cust}${desc}`;
  }
  if (line.AccountBasedExpenseLineDetail) {
    const d = line.AccountBasedExpenseLineDetail;
    const cls = d.ClassRef ? ` [Class: ${d.ClassRef.name || d.ClassRef.value}]` : "";
    const cust = d.CustomerRef ? ` [Customer: ${d.CustomerRef.name || d.CustomerRef.value}]` : "";
    return `${d.AccountRef.name || d.AccountRef.value}: ${amount}${cls}${cust}${desc}`;
  }
  return `${line.DetailType}: ${amount}${desc}`;
}

function linesTotalCents(lines: PoLine[]): number {
  return sumCents(
    lines
      .filter(l => l.AccountBasedExpenseLineDetail || l.ItemBasedExpenseLineDetail)
      .map(l => toCents(l.Amount))
  );
}

interface LineResolvers {
  client: QuickBooks;
  accounts: Awaited<ReturnType<typeof getAccountCache>>;
  classes: ClassCache;
}

// Build a brand-new PO line from tool input. Account lines and item lines are
// mutually exclusive: a line is one or the other in QBO.
async function buildNewLine(r: LineResolvers, input: PoLineInput, label: string): Promise<PoLine> {
  const accountInput = input.account_id ?? input.account_name;
  const itemInput = input.item_id ?? input.item_name;
  if (accountInput && itemInput) {
    throw new Error(`${label}: give either an account or an item, not both`);
  }
  if (!accountInput && !itemInput) {
    throw new Error(`${label}: each line needs account_name/account_id or item_name/item_id`);
  }

  const classInput = input.class_id ?? input.class_name;
  const classRef = classInput ? resolveClassRef(r.classes, classInput) : undefined;
  const customerRef = await resolveCustomerInput(r.client, input, label);

  if (accountInput) {
    if (input.qty !== undefined || input.unit_price !== undefined) {
      throw new Error(`${label}: qty and unit_price apply to item lines only`);
    }
    if (input.amount === undefined) throw new Error(`${label}: account lines need an amount`);
    const amountCents = validateAmount(input.amount, `${label} amount`);
    if (amountCents < 0) throw new Error(`${label}: amount must not be negative`);
    const account = input.account_id
      ? (() => {
          const a = r.accounts.byId.get(input.account_id!);
          if (!a) throw new Error(`${label}: Account not found: "${input.account_id}"`);
          return { value: a.Id, name: a.FullyQualifiedName || a.Name };
        })()
      : toQboRef(resolveAccountRef(r.accounts, input.account_name!));
    return {
      Amount: toDollars(amountCents),
      DetailType: "AccountBasedExpenseLineDetail",
      ...(input.description && { Description: input.description }),
      AccountBasedExpenseLineDetail: {
        AccountRef: account,
        // As on bills: attribute the cost to a customer without queuing it for
        // re-invoicing.
        BillableStatus: "NotBillable",
        ...(classRef && { ClassRef: classRef }),
        ...(customerRef && { CustomerRef: customerRef }),
      },
    };
  }

  const itemRef = await resolveItem(r.client, itemInput!);
  const { qty, unitPrice, amountCents } = itemAmounts(label, input);
  return {
    Amount: toDollars(amountCents),
    DetailType: "ItemBasedExpenseLineDetail",
    ...(input.description && { Description: input.description }),
    ItemBasedExpenseLineDetail: {
      ItemRef: itemRef,
      Qty: qty,
      UnitPrice: unitPrice,
      BillableStatus: "NotBillable",
      ...(classRef && { ClassRef: classRef }),
      ...(customerRef && { CustomerRef: customerRef }),
    },
  };
}

// --- create ---

export async function handleCreatePurchaseOrder(
  client: QuickBooks,
  args: {
    vendor_name?: string;
    vendor_id?: string;
    txn_date: string;
    due_date?: string;
    department_name?: string;
    department_id?: string;
    memo?: string;
    vendor_message?: string;
    doc_number?: string;
    po_email?: string;
    ship_addr?: ShipAddrInput;
    lines: PoLineInput[];
    draft?: boolean;
  }
): Promise<ToolResult> {
  const {
    vendor_name, vendor_id, txn_date, due_date, department_name, department_id,
    memo, vendor_message, doc_number, po_email, ship_addr, lines, draft = true,
  } = args;

  if (!lines || lines.length === 0) {
    throw new Error("At least one line is required");
  }
  if (!vendor_id && !vendor_name) {
    throw new Error("Either vendor_name or vendor_id is required");
  }

  const [accounts, departments, vendors, classes] = await Promise.all([
    getAccountCache(client),
    getDepartmentCache(client),
    getVendorCache(client),
    getClassCache(client),
  ]);

  const vendorRef = resolveVendorRef(vendors, (vendor_id ?? vendor_name)!);
  const deptInput = department_id ?? department_name;
  const departmentRef = deptInput ? resolveDepartmentRef(departments, deptInput) : undefined;
  const email = po_email !== undefined ? validateEmail(po_email, "po_email") : undefined;
  const shipAddr = ship_addr ? toShipAddr(ship_addr) : undefined;

  const resolvedLines: PoLine[] = [];
  for (const [i, line] of lines.entries()) {
    resolvedLines.push(await buildNewLine({ client, accounts, classes }, line, `Line ${i + 1}`));
  }
  const totalCents = linesTotalCents(resolvedLines);

  const poObject: Record<string, unknown> = {
    VendorRef: toQboRef(vendorRef),
    TxnDate: txn_date,
    ...(due_date && { DueDate: due_date }),
    ...(departmentRef && { DepartmentRef: departmentRef }),
    ...(memo && { PrivateNote: memo }),
    ...(vendor_message && { Memo: vendor_message }),
    ...(doc_number && { DocNumber: doc_number }),
    ...(email && { POEmail: { Address: email } }),
    ...(shipAddr && { ShipAddr: shipAddr }),
    Line: resolvedLines,
  };

  if (draft) {
    const preview = [
      "DRAFT - Purchase Order Preview",
      "",
      `Vendor: ${vendorRef.name}`,
      `Date: ${txn_date}`,
      `Expected Date: ${due_date || "(none)"}`,
      `PO no.: ${doc_number || "(auto-assign)"}`,
      `Department: ${departmentRef?.name || "(none)"}`,
      `Vendor Email: ${email || "(none)"}`,
      `Ship To: ${formatAddr(shipAddr)}`,
      `Message to vendor: ${vendor_message || "(none)"}`,
      `Memo: ${memo || "(none)"}`,
      `Total: $${formatDollars(totalCents)}`,
      "",
      "Lines:",
      ...resolvedLines.map(l => `  ${describeLine(l)}`),
      "",
      "A purchase order posts nothing to the books until it is received into a bill.",
      "Set draft=false to create this purchase order.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = (await promisifyWrite<unknown>((cb) =>
    client.createPurchaseOrder(poObject, cb)
  )) as { Id: string; DocNumber?: string; POStatus?: string };

  const response = [
    "Purchase Order Created!",
    "",
    `ID: ${result.Id}`,
    `Vendor: ${vendorRef.name}`,
    `PO no.: ${result.DocNumber || "(auto-assigned)"}`,
    `Date: ${txn_date}`,
    `Status: ${result.POStatus || "Open"}`,
    `Total: $${formatDollars(totalCents)}`,
  ].join("\n");
  return { content: [{ type: "text", text: response }] };
}

// --- get ---

export async function handleGetPurchaseOrder(
  client: QuickBooks,
  args: { id: string }
): Promise<ToolResult> {
  const po = (await promisify<unknown>((cb) =>
    client.getPurchaseOrder(args.id, cb)
  )) as PurchaseOrder;

  const lines: string[] = [
    "Purchase Order",
    "==============",
    `ID: ${po.Id}`,
    `SyncToken: ${po.SyncToken}`,
    `Vendor: ${po.VendorRef?.name || po.VendorRef?.value || "(none)"}`,
    `Status: ${po.POStatus || "(unknown)"}`,
    `Date: ${po.TxnDate || "(none)"}`,
    `Expected Date: ${po.DueDate || "(none)"}`,
    `PO no.: ${po.DocNumber || "(none)"}`,
    `Department: ${po.DepartmentRef?.name || po.DepartmentRef?.value || "(none)"}`,
    `Vendor Email: ${po.POEmail?.Address || "(none)"}`,
    `Email Status: ${po.EmailStatus || "(none)"}`,
    `Ship To: ${formatAddr(po.ShipAddr)}`,
    `Message to vendor: ${po.Memo || "(none)"}`,
    `Memo: ${po.PrivateNote || "(none)"}`,
    `Total: $${formatDollars(toCents(po.TotalAmt ?? 0))}`,
  ];

  if (po.LinkedTxn && po.LinkedTxn.length > 0) {
    lines.push("", "Received into:");
    for (const t of po.LinkedTxn) lines.push(`  ${t.TxnType} #${t.TxnId}`);
  }

  lines.push("", "Lines:");
  for (const line of po.Line || []) {
    if (line.AccountBasedExpenseLineDetail || line.ItemBasedExpenseLineDetail) {
      lines.push(`  Line ${line.Id}: ${describeLine(line)}`);
    }
  }

  return outputReport(`purchase-order-${po.Id}`, po, lines.join("\n"));
}

// --- edit ---

export async function handleEditPurchaseOrder(
  client: QuickBooks,
  args: {
    id: string;
    vendor_name?: string;
    txn_date?: string;
    due_date?: string;
    memo?: string;
    vendor_message?: string;
    doc_number?: string;
    department_name?: string;
    po_status?: string;
    po_email?: string;
    ship_addr?: ShipAddrInput;
    lines?: PoLineChange[];
    draft?: boolean;
  }
): Promise<ToolResult> {
  const {
    id, vendor_name, txn_date, due_date, memo, vendor_message, doc_number,
    department_name, po_status, po_email, ship_addr, lines: lineChanges, draft = true,
  } = args;

  // Validate the cheap things before any API call.
  const status = po_status !== undefined ? validatePoStatus(po_status) : undefined;
  const email = po_email !== undefined ? validateEmail(po_email, "po_email") : undefined;
  const shipAddr = ship_addr ? toShipAddr(ship_addr) : undefined;

  const current = (await promisify<unknown>((cb) =>
    client.getPurchaseOrder(id, cb)
  )) as PurchaseOrder;

  // Always sparse; a full update nulls every writable field left out of the
  // payload. VendorRef rides along on every update, as it must on a Bill — the
  // two share the vendor-document shape and sending it is harmless.
  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
    VendorRef: current.VendorRef,
  };
  const changes: string[] = [];

  if (vendor_name !== undefined) {
    const vendorRef = toQboRef(resolveVendorRef(await getVendorCache(client), vendor_name));
    updated.VendorRef = vendorRef;
    changes.push(`Vendor: ${current.VendorRef?.name || current.VendorRef?.value} → ${vendorRef.name}`);
  }
  if (txn_date !== undefined) {
    updated.TxnDate = txn_date;
    changes.push(`Date: ${current.TxnDate || "(none)"} → ${txn_date}`);
  }
  if (due_date !== undefined) {
    updated.DueDate = due_date;
    changes.push(`Expected Date: ${current.DueDate || "(none)"} → ${due_date}`);
  }
  if (memo !== undefined) {
    updated.PrivateNote = memo;
    changes.push(`Memo: ${current.PrivateNote || "(none)"} → ${memo || "(none)"}`);
  }
  if (vendor_message !== undefined) {
    updated.Memo = vendor_message;
    changes.push(`Message to vendor: ${current.Memo || "(none)"} → ${vendor_message || "(none)"}`);
  }
  if (doc_number !== undefined) {
    updated.DocNumber = doc_number;
    changes.push(`PO no.: ${current.DocNumber || "(none)"} → ${doc_number}`);
  }
  if (department_name !== undefined) {
    const dept = resolveDepartmentRef(await getDepartmentCache(client), department_name);
    updated.DepartmentRef = dept;
    changes.push(`Department: ${current.DepartmentRef?.name || "(none)"} → ${dept.name}`);
  }
  if (status !== undefined) {
    updated.POStatus = status;
    changes.push(`Status: ${current.POStatus || "(unknown)"} → ${status}`);
  }
  if (email !== undefined) {
    updated.POEmail = { Address: email };
    changes.push(`Vendor Email: ${current.POEmail?.Address || "(none)"} → ${email}`);
  }
  if (shipAddr !== undefined) {
    // ShipAddr is replaced as a unit: a sparse update does not merge inside a
    // nested object, so an address field left out here is cleared.
    updated.ShipAddr = shipAddr;
    changes.push(`Ship To: ${formatAddr(current.ShipAddr)} → ${formatAddr(shipAddr)}`);
  }

  const beforeLines = current.Line || [];
  let afterLines: PoLine[] | undefined;

  if (lineChanges && lineChanges.length > 0) {
    const [accounts, classes] = await Promise.all([getAccountCache(client), getClassCache(client)]);
    const resolvers: LineResolvers = { client, accounts, classes };

    // A sparse update that carries Line replaces the whole array, so seed with
    // every existing line (minus the read-only LineNum) and edit in place.
    const finalLines: PoLine[] = beforeLines.map(line => {
      const { LineNum: _ignored, ...rest } = line;
      return rest as PoLine;
    });

    for (const [i, change] of lineChanges.entries()) {
      if (!change.line_id) {
        if (change.delete) throw new Error(`Line change ${i + 1}: delete needs a line_id`);
        finalLines.push(await buildNewLine(resolvers, change, `New line ${i + 1}`));
        continue;
      }

      const index = finalLines.findIndex(l => l.Id === change.line_id);
      if (index === -1) throw new Error(`Line ID ${change.line_id} not found in purchase order ${id}`);

      if (change.delete) {
        finalLines.splice(index, 1);
        continue;
      }

      const label = `Line ${change.line_id}`;
      const line = { ...finalLines[index] };
      const classInput = change.class_id ?? change.class_name;
      const classRef = classInput !== undefined ? resolveClassRef(classes, classInput) : undefined;
      const customerRef = await resolveCustomerInput(client, change, label);

      if (line.ItemBasedExpenseLineDetail) {
        if (change.account_name !== undefined || change.account_id !== undefined) {
          throw new Error(`${label} is an item line; delete it and add an account line instead`);
        }
        const detail = { ...line.ItemBasedExpenseLineDetail };
        if (change.item_name !== undefined || change.item_id !== undefined) {
          detail.ItemRef = await resolveItem(client, (change.item_id ?? change.item_name)!);
        }
        if (change.qty !== undefined || change.unit_price !== undefined || change.amount !== undefined) {
          // A changed qty with no new price keeps the unit price and moves the
          // amount; a changed amount alone keeps the qty and moves the price.
          const keepPrice = change.amount === undefined ? detail.UnitPrice ?? line.Amount : undefined;
          const { qty, unitPrice, amountCents } = itemAmounts(label, change, detail.Qty ?? 1, keepPrice);
          detail.Qty = qty;
          detail.UnitPrice = unitPrice;
          line.Amount = toDollars(amountCents);
        }
        if (classRef) detail.ClassRef = classRef;
        if (customerRef === null) delete detail.CustomerRef;
        else if (customerRef) {
          detail.CustomerRef = customerRef;
          detail.BillableStatus = detail.BillableStatus ?? "NotBillable";
        }
        line.ItemBasedExpenseLineDetail = detail;
      } else if (line.AccountBasedExpenseLineDetail) {
        if (change.item_name !== undefined || change.item_id !== undefined) {
          throw new Error(`${label} is an account line; delete it and add an item line instead`);
        }
        if (change.qty !== undefined || change.unit_price !== undefined) {
          throw new Error(`${label}: qty and unit_price apply to item lines only`);
        }
        const detail = { ...line.AccountBasedExpenseLineDetail };
        if (change.account_name !== undefined || change.account_id !== undefined) {
          if (change.account_id !== undefined) {
            const a = accounts.byId.get(change.account_id);
            if (!a) throw new Error(`${label}: Account not found: "${change.account_id}"`);
            detail.AccountRef = { value: a.Id, name: a.FullyQualifiedName || a.Name };
          } else {
            detail.AccountRef = toQboRef(resolveAccountRef(accounts, change.account_name!));
          }
        }
        if (change.amount !== undefined) {
          const cents = validateAmount(change.amount, `${label} amount`);
          if (cents < 0) throw new Error(`${label}: amount must not be negative`);
          line.Amount = toDollars(cents);
        }
        if (classRef) detail.ClassRef = classRef;
        if (customerRef === null) delete detail.CustomerRef;
        else if (customerRef) {
          detail.CustomerRef = customerRef;
          detail.BillableStatus = detail.BillableStatus ?? "NotBillable";
        }
        line.AccountBasedExpenseLineDetail = detail;
      } else {
        throw new Error(`${label} is a ${line.DetailType} line, which this tool does not edit`);
      }

      if (change.description !== undefined) line.Description = change.description;
      finalLines[index] = line;
    }

    if (finalLines.filter(l => l.AccountBasedExpenseLineDetail || l.ItemBasedExpenseLineDetail).length === 0) {
      throw new Error("A purchase order must keep at least one line");
    }

    updated.Line = finalLines;
    afterLines = finalLines;
  }

  if (changes.length === 0 && !afterLines) {
    throw new Error("No changes given — pass at least one field to update");
  }

  if (draft) {
    const preview: string[] = [
      "DRAFT - Purchase Order Edit Preview",
      "",
      `ID: ${id}`,
      `SyncToken: ${current.SyncToken}`,
      `Vendor: ${current.VendorRef?.name || current.VendorRef?.value}`,
      `Status: ${current.POStatus || "(unknown)"}`,
    ];
    if (changes.length > 0) {
      preview.push("", "Changes:", ...changes.map(c => `  ${c}`));
    }
    if (afterLines) {
      preview.push("", "Lines before:");
      for (const l of beforeLines) {
        if (l.AccountBasedExpenseLineDetail || l.ItemBasedExpenseLineDetail) {
          preview.push(`  Line ${l.Id}: ${describeLine(l)}`);
        }
      }
      preview.push("", "Lines after:");
      for (const l of afterLines) {
        if (l.AccountBasedExpenseLineDetail || l.ItemBasedExpenseLineDetail) {
          preview.push(`  ${l.Id ? `Line ${l.Id}` : "New"}: ${describeLine(l)}`);
        }
      }
      preview.push(
        "",
        `Total: $${formatDollars(linesTotalCents(beforeLines))} → $${formatDollars(linesTotalCents(afterLines))}`
      );
    }
    if (current.LinkedTxn && current.LinkedTxn.length > 0) {
      preview.push(
        "",
        `Note: this purchase order has already been received into ` +
          `${current.LinkedTxn.map(t => `${t.TxnType} #${t.TxnId}`).join(", ")}. ` +
          `Editing it does not change those transactions.`
      );
    }
    preview.push("", "Set draft=false to apply these changes.");
    return { content: [{ type: "text", text: preview.join("\n") }] };
  }

  const result = (await promisifyWrite<unknown>((cb) =>
    client.updatePurchaseOrder(updated, cb)
  )) as { Id: string; SyncToken: string };

  // No confirmed app route for purchase orders yet (see utils/urls.ts), so the
  // result carries no deep link rather than a guessed one.
  const text = formatUpdateResult("Purchase Order", id, current.SyncToken, result.SyncToken, "")
    .split("\n")
    .filter(l => !l.startsWith("View in QuickBooks"))
    .join("\n");
  return { content: [{ type: "text", text }] };
}

// --- send ---

export async function handleSendPurchaseOrder(
  client: QuickBooks,
  args: { id: string; send_to?: string; draft?: boolean }
): Promise<ToolResult> {
  const { id, send_to, draft = true } = args;
  const override = send_to !== undefined ? validateEmail(send_to, "send_to") : undefined;

  const po = (await promisify<unknown>((cb) =>
    client.getPurchaseOrder(id, cb)
  )) as PurchaseOrder;

  const recipient = override ?? po.POEmail?.Address;
  if (!recipient) {
    throw new Error(
      `Purchase order ${id} has no vendor email (POEmail). Pass send_to, or set po_email with edit_purchase_order.`
    );
  }

  const summary = [
    `Purchase Order ${po.Id} (PO no. ${po.DocNumber || "(none)"})`,
    `Vendor: ${po.VendorRef?.name || po.VendorRef?.value}`,
    `Total: $${formatDollars(toCents(po.TotalAmt ?? 0))}`,
    `Status: ${po.POStatus || "(unknown)"}`,
    `Send to: ${recipient}${override ? " (override)" : " (POEmail on the purchase order)"}`,
    `Previously: ${po.EmailStatus || "(not sent)"}`,
  ];

  if (draft) {
    return {
      content: [{
        type: "text",
        text: [
          "DRAFT - Send Purchase Order Preview",
          "",
          ...summary,
          "",
          "This emails the purchase order from QuickBooks and cannot be recalled.",
          "Set draft=false to send it.",
        ].join("\n"),
      }],
    };
  }

  // node-quickbooks appends send_to to the URL as-is, so encode it here; an
  // address with "+" would otherwise reach QBO as a space.
  const result = (await promisifyWrite<unknown>((cb) =>
    client.sendPurchaseOrder(id, override ? encodeURIComponent(override) : undefined, cb)
  )) as { EmailStatus?: string; DeliveryInfo?: { DeliveryTime?: string } };

  return {
    content: [{
      type: "text",
      text: [
        "Purchase Order Sent!",
        "",
        ...summary.slice(0, 2),
        `Sent to: ${recipient}`,
        `Email status: ${result?.EmailStatus || "(not reported)"}`,
        ...(result?.DeliveryInfo?.DeliveryTime ? [`Delivered: ${result.DeliveryInfo.DeliveryTime}`] : []),
      ].join("\n"),
    }],
  };
}
