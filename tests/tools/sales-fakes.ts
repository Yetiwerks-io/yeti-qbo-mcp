// A fake node-quickbooks client for the sales-form handlers (invoice, sales
// receipt, estimate, credit memo, refund receipt).
//
// Every finder answers from invented fixtures; every reader returns a fresh
// copy of the seeded entity; every writer records its payload and answers with
// what QuickBooks would plausibly echo back. Nothing here reaches the network.

import type QuickBooks from "node-quickbooks";

type Callback<T> = (err: unknown, result: T) => void;
type Criteria = Array<{ field: string; value: unknown; operator: string }>;

export const ITEMS = [
  { Id: "1", Name: "Services", Type: "Service" },
  { Id: "2", Name: "Widget", Type: "NonInventory" },
];

export const CUSTOMERS = [
  { Id: "30", DisplayName: "Northwind Trading", Active: true },
  { Id: "31", DisplayName: "Acme Supply Co", Active: true },
];

export const CLASSES = [
  { Id: "200", Name: "North", FullyQualifiedName: "North" },
  { Id: "201", Name: "South", FullyQualifiedName: "South" },
];

export const DEPARTMENTS = [
  { Id: "5", Name: "North", FullyQualifiedName: "North" },
];

export const ACCOUNTS = [
  { Id: "10", Name: "Checking", FullyQualifiedName: "Checking", AcctNum: "1000", AccountType: "Bank" },
  { Id: "13", Name: "Sales", FullyQualifiedName: "Sales", AcctNum: "4000", AccountType: "Income" },
  { Id: "15", Name: "Company Card", FullyQualifiedName: "Company Card", AcctNum: "2100", AccountType: "Credit Card" },
];

export const TERMS = [
  { Id: "3", Name: "Net 30" },
];

export const PAYMENT_METHODS = [
  { Id: "1", Name: "Cash" },
  { Id: "2", Name: "Check" },
];

export interface FakeOptions {
  // Entities the get* readers return, keyed by QBO entity name ("Invoice").
  entities?: Record<string, Record<string, unknown>>;
  // Drop every ClassRef from what create*/update* echo back, the way QBO does
  // when class tracking per line is off.
  dropClassRefs?: boolean;
  preferences?: unknown;
  preferencesError?: boolean;
}

export interface Recorded {
  created: Array<{ entity: string; body: Record<string, unknown> }>;
  updated: Array<{ entity: string; body: Record<string, unknown> }>;
  sent: Array<{ entity: string; id: string; sendTo: unknown }>;
  preferenceReads: number;
}

const list = <T>(key: string, rows: T[]) => ({ QueryResponse: { [key]: rows } });

function matchName(criteria: Criteria, rows: Array<{ Id: string }>, nameKey: string) {
  const name = criteria.find((c) => c.field === nameKey);
  const id = criteria.find((c) => c.field === "Id");
  if (id) return rows.filter((r) => r.Id === String(id.value));
  if (!name) return rows;
  const value = String(name.value);
  if (name.operator === "LIKE") {
    const needle = value.replace(/%/g, "").toLowerCase();
    return rows.filter((r) => String((r as Record<string, unknown>)[nameKey]).toLowerCase().includes(needle));
  }
  return rows.filter((r) => String((r as Record<string, unknown>)[nameKey]).toLowerCase() === value.toLowerCase());
}

function stripClassRefs(body: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(body);
  for (const line of (copy.Line as Array<Record<string, unknown>> | undefined) ?? []) {
    const detail = line.SalesItemLineDetail as Record<string, unknown> | undefined;
    if (detail) delete detail.ClassRef;
  }
  return copy;
}

// QBO answers a create with the saved entity: the request plus server fields,
// and an Id on every line.
function echoCreate(body: Record<string, unknown>, id: string): Record<string, unknown> {
  const saved = structuredClone(body);
  (saved.Line as Array<Record<string, unknown>> | undefined)?.forEach((line, i) => {
    line.Id = String(i + 1);
  });
  return { ...saved, Id: id, SyncToken: "0", DocNumber: (body.DocNumber as string) ?? "1001" };
}

export function fakeSalesClient(opts: FakeOptions = {}) {
  const rec: Recorded = { created: [], updated: [], sent: [], preferenceReads: 0 };
  const entities = opts.entities ?? {};

  const read = (entity: string) => (_id: string, cb: Callback<unknown>) => {
    const e = entities[entity];
    if (!e) return cb(new Error(`${entity} not found`), null);
    cb(null, structuredClone(e));
  };

  const create = (entity: string, newId: string) => (body: Record<string, unknown>, cb: Callback<unknown>) => {
    rec.created.push({ entity, body: structuredClone(body) });
    const saved = echoCreate(body, newId);
    cb(null, opts.dropClassRefs ? stripClassRefs(saved) : saved);
  };

  const update = (entity: string) => (body: Record<string, unknown>, cb: Callback<unknown>) => {
    rec.updated.push({ entity, body: structuredClone(body) });
    const current = entities[entity] ?? {};
    const merged: Record<string, unknown> = { ...structuredClone(current), ...structuredClone(body) };
    // New lines come back with Ids, as QBO assigns them.
    let next = 100;
    (merged.Line as Array<Record<string, unknown>> | undefined)?.forEach((line) => {
      if (line.Id === undefined) line.Id = String(next++);
    });
    merged.SyncToken = String(Number(current.SyncToken ?? 0) + 1);
    delete merged.sparse;
    cb(null, opts.dropClassRefs ? stripClassRefs(merged) : merged);
  };

  const send = (entity: string) => (id: string, sendTo: unknown, cb?: Callback<unknown>) => {
    const callback = (typeof sendTo === "function" ? sendTo : cb) as Callback<unknown>;
    rec.sent.push({ entity, id, sendTo: typeof sendTo === "function" ? undefined : sendTo });
    callback(null, { ...structuredClone(entities[entity] ?? {}), EmailStatus: "EmailSent" });
  };

  const client = {
    findItems: (criteria: Criteria, cb: Callback<unknown>) => cb(null, list("Item", matchName(criteria, ITEMS, "Name"))),
    findCustomers: (criteria: Criteria, cb: Callback<unknown>) =>
      cb(null, list("Customer", matchName(criteria, CUSTOMERS, "DisplayName"))),
    findClasses: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Class", CLASSES)),
    findDepartments: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Department", DEPARTMENTS)),
    findAccounts: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Account", ACCOUNTS)),
    findTerms: (cb: Callback<unknown>) => cb(null, list("Term", TERMS)),
    findPaymentMethods: (cb: Callback<unknown>) => cb(null, list("PaymentMethod", PAYMENT_METHODS)),
    getPreferences: (cb: Callback<unknown>) => {
      rec.preferenceReads++;
      if (opts.preferencesError) return cb(new Error("preferences unavailable"), null);
      cb(null, opts.preferences ?? {});
    },

    getInvoice: read("Invoice"),
    createInvoice: create("Invoice", "900"),
    updateInvoice: update("Invoice"),
    sendInvoicePdf: send("Invoice"),

    getSalesReceipt: read("SalesReceipt"),
    createSalesReceipt: create("SalesReceipt", "910"),
    updateSalesReceipt: update("SalesReceipt"),

    getEstimate: read("Estimate"),
    createEstimate: create("Estimate", "920"),
    updateEstimate: update("Estimate"),
    sendEstimatePdf: send("Estimate"),

    getCreditMemo: read("CreditMemo"),
    createCreditMemo: create("CreditMemo", "930"),
    updateCreditMemo: update("CreditMemo"),

    getRefundReceipt: read("RefundReceipt"),
    createRefundReceipt: create("RefundReceipt", "940"),
    updateRefundReceipt: update("RefundReceipt"),
  } as unknown as QuickBooks;

  return { client, rec };
}

// A stored sales transaction with one item line, for the edit tests.
export function storedSalesTxn(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    Id: "77",
    SyncToken: "4",
    TxnDate: "2026-01-15",
    CustomerRef: { value: "30", name: "Northwind Trading" },
    PrivateNote: "Original memo",
    TotalAmt: 100,
    Line: [
      {
        Id: "1",
        LineNum: 1,
        Amount: 100,
        DetailType: "SalesItemLineDetail",
        Description: "Consulting",
        SalesItemLineDetail: {
          ItemRef: { value: "1", name: "Services" },
          Qty: 1,
          UnitPrice: 100,
        },
      },
      { Amount: 100, DetailType: "SubTotalLineDetail", SubTotalLineDetail: {} },
    ],
    ...extra,
  };
}

export const textOf = (r: { content: Array<{ text: string }> }) => r.content[0].text;
