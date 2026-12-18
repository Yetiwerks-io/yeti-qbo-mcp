// Handler for delete_entity: void, delete or deactivate a QuickBooks record
// behind a two-step, token-confirmed flow.
//
// Step 1 (no confirmation_token) reads the record, describes it and what will
// happen to it, and returns a signed token bound to that exact operation and the
// record's current SyncToken. Step 2 re-reads the record, verifies the token and
// only then writes. Nothing is ever written on a call without a valid token.

import QuickBooks from "node-quickbooks";
import { promisify, promisifyWrite } from "../../client/index.js";
import {
  formatDollars,
  toCents,
  issueConfirmationToken,
  verifyConfirmationToken,
  CONFIRMATION_TTL_MS,
  type ConfirmAction,
} from "../../utils/index.js";

type EntityType =
  | "journal_entry" | "bill" | "invoice" | "deposit" | "sales_receipt" | "expense" | "vendor_credit"
  | "bill_payment" | "payment" | "attachable"
  | "estimate" | "credit_memo" | "refund_receipt" | "purchase_order" | "time_activity"
  | "customer" | "vendor" | "employee" | "item";

/**
 * How a record type can be removed. Which actions it allows follows from which
 * methods are configured, and the default is the first allowed of void, delete,
 * deactivate — so the least destructive operation QBO supports wins. An entry
 * with only `deleteMethod` is a plain delete-only type.
 */
interface EntityConfig {
  getMethod: string;
  label: string;
  formatSummary: (entity: Record<string, unknown>) => string;
  /** `?operation=delete` method, sent a minimal { Id, SyncToken } body. */
  deleteMethod?: string;
  /**
   * Void. "operation": `?operation=void` (invoice), sent { Id, SyncToken }.
   * "sparse": sparse update with `void: true`, which node-quickbooks turns into
   * `?operation=update&include=void`.
   */
  void?: { method: string; style: "operation" | "sparse" };
  /** Name lists: sparse update setting Active=false. */
  deactivateMethod?: string;
}

const money = (v: unknown) => `$${formatDollars(toCents(v as number))}`;
const refName = (ref: unknown, fallback: string) => (ref as Record<string, string> | undefined)?.name || fallback;
const status = (e: Record<string, unknown>) => (e.Active === false ? "inactive" : "active");

const ENTITY_CONFIG: Record<EntityType, EntityConfig> = {
  journal_entry: {
    getMethod: "getJournalEntry",
    deleteMethod: "deleteJournalEntry",
    label: "Journal Entry",
    formatSummary: (e) => {
      const lines = [`Journal Entry #${e.Id}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DocNumber) lines.push(`  Journal no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  bill: {
    getMethod: "getBill",
    deleteMethod: "deleteBill",
    label: "Bill",
    formatSummary: (e) => {
      const vendor = (e.VendorRef as Record<string, string>)?.name || "(no vendor)";
      const lines = [`Bill #${e.Id} — ${vendor}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DueDate) lines.push(`  Due: ${e.DueDate}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  invoice: {
    getMethod: "getInvoice",
    deleteMethod: "deleteInvoice",
    void: { method: "voidInvoice", style: "operation" },
    label: "Invoice",
    formatSummary: (e) => {
      const customer = (e.CustomerRef as Record<string, string>)?.name || "(no customer)";
      const lines = [`Invoice #${e.Id} — ${customer}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DueDate) lines.push(`  Due: ${e.DueDate}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.Balance != null) lines.push(`  Balance: $${formatDollars(toCents(e.Balance as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  estimate: {
    getMethod: "getEstimate",
    deleteMethod: "deleteEstimate",
    label: "Estimate",
    formatSummary: (e) => {
      const customer = (e.CustomerRef as Record<string, string>)?.name || "(no customer)";
      const lines = [`Estimate #${e.Id} — ${customer}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.TxnStatus) lines.push(`  Status: ${e.TxnStatus}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  credit_memo: {
    getMethod: "getCreditMemo",
    deleteMethod: "deleteCreditMemo",
    label: "Credit Memo",
    formatSummary: (e) => {
      const customer = (e.CustomerRef as Record<string, string>)?.name || "(no customer)";
      const lines = [`Credit Memo #${e.Id} — ${customer}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.RemainingCredit != null) lines.push(`  Remaining credit: $${formatDollars(toCents(e.RemainingCredit as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  refund_receipt: {
    getMethod: "getRefundReceipt",
    deleteMethod: "deleteRefundReceipt",
    void: { method: "updateRefundReceipt", style: "sparse" },
    label: "Refund Receipt",
    formatSummary: (e) => {
      const customer = (e.CustomerRef as Record<string, string>)?.name || "(no customer)";
      const lines = [`Refund Receipt #${e.Id} — ${customer}`];
      lines.push(`  Date: ${e.TxnDate}`);
      const account = (e.DepositToAccountRef as Record<string, string>)?.name;
      if (account) lines.push(`  Refunded from: ${account}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  deposit: {
    getMethod: "getDeposit",
    deleteMethod: "deleteDeposit",
    label: "Deposit",
    formatSummary: (e) => {
      const acct = (e.DepositToAccountRef as Record<string, string>)?.name || "(unknown account)";
      const lines = [`Deposit #${e.Id} — to ${acct}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  sales_receipt: {
    getMethod: "getSalesReceipt",
    deleteMethod: "deleteSalesReceipt",
    void: { method: "updateSalesReceipt", style: "sparse" },
    label: "Sales Receipt",
    formatSummary: (e) => {
      const customer = (e.CustomerRef as Record<string, string>)?.name || "(no customer)";
      const lines = [`Sales Receipt #${e.Id} — ${customer}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  expense: {
    getMethod: "getPurchase",
    deleteMethod: "deletePurchase",
    label: "Expense",
    formatSummary: (e) => {
      const payee = (e.EntityRef as Record<string, string>)?.name || "(no payee)";
      const lines = [`Expense #${e.Id} — ${payee}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.PaymentType) lines.push(`  Payment type: ${e.PaymentType}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  bill_payment: {
    getMethod: "getBillPayment",
    deleteMethod: "deleteBillPayment",
    void: { method: "updateBillPayment", style: "sparse" },
    label: "Bill Payment",
    formatSummary: (e) => {
      const vendor = (e.VendorRef as Record<string, string>)?.name || "(no vendor)";
      const lines = [`Bill Payment #${e.Id} — ${vendor}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.PayType) lines.push(`  Pay type: ${e.PayType}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  vendor_credit: {
    getMethod: "getVendorCredit",
    deleteMethod: "deleteVendorCredit",
    label: "Vendor Credit",
    formatSummary: (e) => {
      const vendor = (e.VendorRef as Record<string, string>)?.name || "(no vendor)";
      const lines = [`Vendor Credit #${e.Id} — ${vendor}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  purchase_order: {
    getMethod: "getPurchaseOrder",
    deleteMethod: "deletePurchaseOrder",
    label: "Purchase Order",
    formatSummary: (e) => {
      const vendor = (e.VendorRef as Record<string, string>)?.name || "(no vendor)";
      const lines = [`Purchase Order #${e.Id} — ${vendor}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.POStatus) lines.push(`  Status: ${e.POStatus}`);
      if (e.DocNumber) lines.push(`  PO no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      const linked = e.LinkedTxn as Array<{ TxnType: string; TxnId: string }> | undefined;
      if (linked && linked.length > 0) {
        lines.push(`  Received into: ${linked.map(t => `${t.TxnType} #${t.TxnId}`).join(", ")}`);
      }
      return lines.join("\n");
    },
  },
  time_activity: {
    getMethod: "getTimeActivity",
    deleteMethod: "deleteTimeActivity",
    label: "Time Activity",
    formatSummary: (e) => {
      const isVendor = e.NameOf === "Vendor";
      const who = ((isVendor ? e.VendorRef : e.EmployeeRef) as Record<string, string>)?.name || "(no worker)";
      const lines = [`Time Activity #${e.Id} — ${who}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.StartTime && e.EndTime) lines.push(`  Time: ${e.StartTime} → ${e.EndTime}`);
      else lines.push(`  Time: ${e.Hours ?? 0}h ${String(e.Minutes ?? 0).padStart(2, "0")}m`);
      const customer = (e.CustomerRef as Record<string, string>)?.name;
      if (customer) lines.push(`  Customer: ${customer}`);
      if (e.BillableStatus) lines.push(`  Billable: ${e.BillableStatus}`);
      if (e.Description) lines.push(`  Description: ${e.Description}`);
      return lines.join("\n");
    },
  },
  attachable: {
    getMethod: "getAttachable",
    deleteMethod: "deleteAttachable",
    label: "Attachment",
    formatSummary: (e) => {
      const linkedEntity = (e.AttachableRef as Array<{ EntityRef?: { type?: string; value?: string } }>)?.[0]?.EntityRef;
      const linked = linkedEntity?.type && linkedEntity?.value ? `linked to ${linkedEntity.type} #${linkedEntity.value}` : "(not linked to any entity)";
      return `Attachment "${e.FileName}" — ${linked}`;
    },
  },
  payment: {
    getMethod: "getPayment",
    deleteMethod: "deletePayment",
    void: { method: "updatePayment", style: "sparse" },
    label: "Payment",
    formatSummary: (e) => {
      const lines = [`Payment #${e.Id} — ${refName(e.CustomerRef, "(no customer)")}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.PaymentRefNum) lines.push(`  Ref no.: ${e.PaymentRefNum}`);
      if (e.TotalAmt != null) lines.push(`  Total: ${money(e.TotalAmt)}`);
      if (e.UnappliedAmt != null) lines.push(`  Unapplied: ${money(e.UnappliedAmt)}`);
      const applied = ((e.Line as Array<{ LinkedTxn?: unknown[] }>) ?? []).reduce((n, l) => n + (l.LinkedTxn?.length ?? 0), 0);
      if (applied > 0) lines.push(`  Applied to: ${applied} transaction(s)`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  customer: {
    getMethod: "getCustomer",
    deactivateMethod: "updateCustomer",
    label: "Customer",
    formatSummary: (e) => {
      const lines = [`Customer #${e.Id} — ${e.DisplayName}`];
      if (e.Job === true && e.ParentRef) lines.push(`  Sub-customer of: ${refName(e.ParentRef, "(unknown)")}`);
      if (e.CompanyName) lines.push(`  Company: ${e.CompanyName}`);
      if (e.Balance != null) lines.push(`  Open balance: ${money(e.Balance)}`);
      lines.push(`  Status: ${status(e)}`);
      return lines.join("\n");
    },
  },
  vendor: {
    getMethod: "getVendor",
    deactivateMethod: "updateVendor",
    label: "Vendor",
    formatSummary: (e) => {
      const lines = [`Vendor #${e.Id} — ${e.DisplayName}`];
      if (e.CompanyName) lines.push(`  Company: ${e.CompanyName}`);
      if (e.Balance != null) lines.push(`  Open balance: ${money(e.Balance)}`);
      lines.push(`  Status: ${status(e)}`);
      return lines.join("\n");
    },
  },
  employee: {
    getMethod: "getEmployee",
    deactivateMethod: "updateEmployee",
    label: "Employee",
    formatSummary: (e) => {
      const lines = [`Employee #${e.Id} — ${e.DisplayName}`];
      lines.push(`  Status: ${status(e)}`);
      return lines.join("\n");
    },
  },
  item: {
    getMethod: "getItem",
    deactivateMethod: "updateItem",
    label: "Item",
    formatSummary: (e) => {
      const name = e.FullyQualifiedName || e.Name;
      const lines = [`Item #${e.Id} — ${name}`];
      if (e.Type) lines.push(`  Type: ${e.Type}`);
      if (e.UnitPrice != null) lines.push(`  Price: ${money(e.UnitPrice)}`);
      if (e.QtyOnHand != null) lines.push(`  Qty on hand: ${e.QtyOnHand}`);
      lines.push(`  Status: ${status(e)}`);
      return lines.join("\n");
    },
  },
};

const VALID_TYPES = Object.keys(ENTITY_CONFIG).join(", ");
const ACTIONS: readonly ConfirmAction[] = ["void", "delete", "deactivate"];

/** Actions a record type supports, least destructive first; [0] is the default. */
export function allowedActions(config: EntityConfig): ConfirmAction[] {
  const out: ConfirmAction[] = [];
  if (config.void) out.push("void");
  if (config.deleteMethod) out.push("delete");
  if (config.deactivateMethod) out.push("deactivate");
  return out;
}

/** What each action does, for the preview. */
const OUTCOME: Record<ConfirmAction, string> = {
  void: "VOIDED (amounts zeroed, record kept)",
  delete: "permanently DELETED",
  deactivate: "made INACTIVE (reversible)",
};

const DONE: Record<ConfirmAction, string> = {
  void: "Voided",
  delete: "Deleted",
  deactivate: "Deactivated",
};

/**
 * The body QBO wants for `?operation=delete`: the Id and the SyncToken, nothing
 * else.
 *
 * This has to be built by hand because node-quickbooks' `delete` branches on its
 * argument. Given an object it posts that object as-is; given a bare id string
 * it re-reads the entity and posts the *whole* entity back. The echoed body is
 * what breaks the delete: a read includes read-only JAXB extension blocks (a
 * Purchase carries `PurchaseEx`, whose entries name `javax.xml.bind` scopes) that
 * QBO emits but refuses to accept as input, so the round trip fails validation
 * with an HTTP 400. Sending the minimal object avoids the echo entirely, and
 * does so for every entity type — the extension blocks differ per entity but the
 * hazard does not.
 *
 * The same minimal base is used for voids and deactivations: `?operation=void`
 * has the same object-vs-id branch in node-quickbooks, and the sparse updates
 * only add the flag they change.
 */
function buildDeleteBody(entity: Record<string, unknown> | undefined, id: string, label: string): { Id: string; SyncToken: string } {
  const entityId = entity?.Id != null ? String(entity.Id).trim() : "";
  if (!entityId) {
    throw new Error(`Could not load ${label} #${id} — QuickBooks returned no Id for it. Nothing was changed.`);
  }
  return { Id: entityId, SyncToken: normalizeSyncToken(entity) };
}

/**
 * A SyncToken is mandatory on every write. QBO always returns one on a read, but
 * if it ever comes back blank, "0" (the value a newly created entity carries) is
 * the safe guess: a stale token is rejected outright with a fault, so a wrong
 * guess fails loudly rather than changing anything unexpected.
 */
function normalizeSyncToken(entity: Record<string, unknown> | undefined): string {
  const raw = entity?.SyncToken;
  return raw != null && String(raw).trim() !== "" ? String(raw).trim() : "0";
}

/** The exact request body for each action. */
function buildActionBody(
  action: ConfirmAction,
  config: EntityConfig,
  entity: Record<string, unknown>,
  id: string
): { method: string; body: Record<string, unknown> } {
  const base = buildDeleteBody(entity, id, config.label);
  switch (action) {
    case "delete":
      return { method: config.deleteMethod!, body: base };
    case "void":
      return config.void!.style === "operation"
        ? { method: config.void!.method, body: base }
        : { method: config.void!.method, body: { ...base, sparse: true, void: true } };
    case "deactivate":
      return { method: config.deactivateMethod!, body: { ...base, sparse: true, Active: false } };
  }
}

const RETRY_HINT = "Nothing was changed. Call delete_entity again without confirmation_token for a fresh preview and token.";

export async function handleDeleteEntity(
  client: QuickBooks,
  args: { entity_type: string; id: string; action?: string; confirmation_token?: string; confirm?: boolean }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { entity_type, id, confirmation_token, confirm = false } = args;

  const config = ENTITY_CONFIG[entity_type as EntityType];
  if (!config) {
    throw new Error(`Invalid entity_type "${entity_type}". Must be one of: ${VALID_TYPES}`);
  }

  const allowed = allowedActions(config);
  const action = (args.action ?? allowed[0]) as ConfirmAction;
  if (!ACTIONS.includes(action)) {
    throw new Error(`Invalid action "${args.action}". Must be one of: ${ACTIONS.join(", ")}`);
  }
  if (!allowed.includes(action)) {
    throw new Error(
      `A ${config.label.toLowerCase()} cannot be handled with action "${action}". Allowed for ${entity_type}: ${allowed.join(", ")}.`
    );
  }

  const hasToken = typeof confirmation_token === "string" && confirmation_token.trim() !== "";

  // Both steps read the record fresh: step 1 to describe it and bind the token
  // to its SyncToken, step 2 to prove it has not changed since.
  const entity = await promisify<Record<string, unknown>>((cb) =>
    (client as any)[config.getMethod](id, cb)
  );
  if (!entity || typeof entity !== "object") {
    throw new Error(`${config.label} #${id} not found. Nothing was changed.`);
  }

  const target = {
    entityType: entity_type,
    id: String(id),
    action,
    syncToken: normalizeSyncToken(entity),
    realmId: (client as { realmId?: string }).realmId ?? "",
  };

  if (!hasToken) {
    const summary = config.formatSummary(entity);
    const parts: string[] = [];
    if (confirm) {
      parts.push(
        "Nothing was changed. delete_entity no longer acts on confirm=true alone: it now needs the " +
          "confirmation_token from this preview, passed back on a second call.\n"
      );
    }
    parts.push(summary, "");

    if (action === "deactivate" && entity?.Active === false) {
      parts.push(`This ${config.label.toLowerCase()} is already inactive. Nothing to do; no confirmation_token issued.`);
      return { content: [{ type: "text", text: parts.join("\n") }] };
    }

    // Fail before issuing a token if the record cannot be addressed at all.
    buildDeleteBody(entity, id, config.label);

    const issued = issueConfirmationToken(target);
    const others = allowed.filter((a) => a !== action);
    parts.push(`Action: ${action} — this ${config.label.toLowerCase()} will be ${OUTCOME[action]}.`);
    if (others.length > 0) {
      parts.push(`Also allowed: ${others.map((a) => `action="${a}" (${OUTCOME[a]})`).join("; ")}.`);
    }
    parts.push(
      "",
      `confirmation_token: ${issued.token}`,
      `Expires: ${new Date(issued.expiresAt).toISOString()} (${CONFIRMATION_TTL_MS / 60000} minutes, single use).`,
      "",
      "Nothing has been changed yet. Show this preview to the user; only if they agree, call delete_entity again " +
        `with the same entity_type, id${args.action ? " and action" : ""}, plus confirmation_token.`
    );
    return { content: [{ type: "text", text: parts.join("\n") }] };
  }

  const verdict = verifyConfirmationToken(confirmation_token, target);
  if (!verdict.ok) {
    throw new Error(`Refused: ${verdict.message} ${RETRY_HINT}`);
  }

  const { method, body } = buildActionBody(action, config, entity, id);
  await promisifyWrite<unknown>((cb) => (client as any)[method](body, cb));

  const tail = action === "deactivate" ? " It can be reactivated by setting it active again." : "";
  return {
    content: [{
      type: "text",
      text: `${DONE[action]} ${config.label} #${id}.${tail}`,
    }],
  };
}


