// Purchase order tools. Pins the payloads sent to QBO: account and item lines,
// the non-posting header (no APAccountRef), sparse edits that carry the full
// Line array only when lines change, and the send path's recipient handling.

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import {
  handleCreatePurchaseOrder,
  handleGetPurchaseOrder,
  handleEditPurchaseOrder,
  handleSendPurchaseOrder,
} from "../../src/tools/handlers/purchase-order.js";
import { handleDeleteEntity } from "../../src/tools/handlers/delete.js";
import { clearLookupCache } from "../../src/client/cache.js";
import { setOutputMode } from "../../src/utils/output.js";
import { executeTool } from "../../src/tools/index.js";

type Callback<T> = (err: unknown, result: T) => void;

const list = (key: string, items: unknown[]) => ({ QueryResponse: { [key]: items } });

const ACCOUNTS = [
  { Id: "60", Name: "Office Supplies", FullyQualifiedName: "6000 Office Supplies", AcctNum: "6000", AccountType: "Expense" },
  { Id: "33", Name: "Accounts Payable", FullyQualifiedName: "Accounts Payable", AccountType: "Accounts Payable" },
];
const VENDORS = [
  { Id: "20", DisplayName: "Acme Supply Co" },
  { Id: "21", DisplayName: "Northwind Trading" },
];
const CUSTOMERS = [{ Id: "30", DisplayName: "North Cafe" }];
const CLASSES = [{ Id: "7", Name: "Retail", FullyQualifiedName: "Retail" }];
const DEPARTMENTS = [{ Id: "5", Name: "North", FullyQualifiedName: "North" }];
const ITEMS = [{ Id: "80", Name: "Widget", Type: "Inventory", Active: true }];

const STORED_PO = {
  Id: "300",
  SyncToken: "2",
  TxnDate: "2026-03-01",
  DocNumber: "PO-1",
  POStatus: "Open",
  TotalAmt: 150,
  VendorRef: { value: "20", name: "Acme Supply Co" },
  POEmail: { Address: "orders@example.com" },
  ShipAddr: { Line1: "1 Example Way", City: "Springfield", CountrySubDivisionCode: "ST", PostalCode: "00000" },
  Line: [
    {
      Id: "1",
      LineNum: 1,
      Amount: 100,
      DetailType: "AccountBasedExpenseLineDetail",
      AccountBasedExpenseLineDetail: {
        AccountRef: { value: "60", name: "6000 Office Supplies" },
        CustomerRef: { value: "30", name: "North Cafe" },
        BillableStatus: "NotBillable",
      },
    },
    {
      Id: "2",
      LineNum: 2,
      Amount: 50,
      Description: "Widgets",
      DetailType: "ItemBasedExpenseLineDetail",
      ItemBasedExpenseLineDetail: {
        ItemRef: { value: "80", name: "Widget" },
        Qty: 5,
        UnitPrice: 10,
        BillableStatus: "NotBillable",
      },
    },
  ],
};

function fakeClient(stored: Record<string, unknown> = STORED_PO) {
  const created: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];
  const sent: Array<{ id: string; sendTo: string | undefined }> = [];
  const deleted: unknown[] = [];
  const client = {
    findAccounts: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Account", ACCOUNTS)),
    findVendors: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Vendor", VENDORS)),
    findClasses: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Class", CLASSES)),
    findDepartments: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Department", DEPARTMENTS)),
    findCustomers: (criteria: Array<{ field: string; value: string }>, cb: Callback<unknown>) => {
      const want = String(criteria?.[0]?.value ?? "").replace(/%/g, "").toLowerCase();
      cb(null, list("Customer", CUSTOMERS.filter(c => c.DisplayName.toLowerCase().includes(want) || c.Id === want)));
    },
    findItems: (criteria: Array<{ field: string; value: string }>, cb: Callback<unknown>) => {
      const want = String(criteria?.[0]?.value ?? "").replace(/%/g, "").toLowerCase();
      cb(null, list("Item", ITEMS.filter(i => i.Name.toLowerCase().includes(want))));
    },
    getPurchaseOrder: (_id: string, cb: Callback<unknown>) => cb(null, structuredClone(stored)),
    createPurchaseOrder: (po: Record<string, unknown>, cb: Callback<unknown>) => {
      created.push(po);
      cb(null, { Id: "301", DocNumber: "1001", POStatus: "Open" });
    },
    updatePurchaseOrder: (po: Record<string, unknown>, cb: Callback<unknown>) => {
      updated.push(po);
      cb(null, { Id: po.Id, SyncToken: "3" });
    },
    sendPurchaseOrder: (id: string, sendTo: string | undefined, cb: Callback<unknown>) => {
      sent.push({ id, sendTo });
      cb(null, { EmailStatus: "EmailSent" });
    },
    deletePurchaseOrder: (body: unknown, cb: Callback<unknown>) => {
      deleted.push(body);
      cb(null, { status: "Deleted" });
    },
  } as unknown as QuickBooks;
  return { client, created, updated, sent, deleted };
}

async function reject(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  assert.fail("expected the call to be rejected");
}

const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;

beforeEach(() => clearLookupCache());
before(() => setOutputMode("http"));
after(() => setOutputMode("stdio"));

describe("create_purchase_order", () => {
  const base = { vendor_name: "Acme Supply Co", txn_date: "2026-03-01" };

  it("previews without writing by default", async () => {
    const { client, created } = fakeClient();
    const out = text(await handleCreatePurchaseOrder(client, {
      ...base, lines: [{ account_name: "6000", amount: 100 }],
    }));
    assert.match(out, /DRAFT - Purchase Order Preview/);
    assert.match(out, /Vendor: Acme Supply Co/);
    assert.match(out, /Total: \$100\.00/);
    assert.equal(created.length, 0);
  });

  it("sends account and item lines in QBO's shapes, with no A/P account", async () => {
    const { client, created } = fakeClient();
    await handleCreatePurchaseOrder(client, {
      ...base,
      draft: false,
      due_date: "2026-03-15",
      department_name: "North",
      memo: "internal",
      vendor_message: "Please ship by the 15th",
      doc_number: "PO-9",
      po_email: "orders@example.com",
      ship_addr: { line1: "1 Example Way", city: "Springfield", country_sub_division_code: "ST", postal_code: "00000" },
      lines: [
        { account_name: "Office Supplies", amount: 100, class_name: "Retail", customer_name: "North Cafe" },
        { item_name: "Widget", qty: 3, unit_price: 12.5, description: "Blue" },
      ],
    });

    assert.equal(created.length, 1);
    assert.deepEqual(created[0], {
      VendorRef: { value: "20", name: "Acme Supply Co" },
      TxnDate: "2026-03-01",
      DueDate: "2026-03-15",
      DepartmentRef: { value: "5", name: "North" },
      PrivateNote: "internal",
      Memo: "Please ship by the 15th",
      DocNumber: "PO-9",
      POEmail: { Address: "orders@example.com" },
      ShipAddr: { Line1: "1 Example Way", City: "Springfield", CountrySubDivisionCode: "ST", PostalCode: "00000" },
      Line: [
        {
          Amount: 100,
          DetailType: "AccountBasedExpenseLineDetail",
          AccountBasedExpenseLineDetail: {
            AccountRef: { value: "60", name: "6000 Office Supplies" },
            BillableStatus: "NotBillable",
            ClassRef: { value: "7", name: "Retail" },
            CustomerRef: { value: "30", name: "North Cafe" },
          },
        },
        {
          Amount: 37.5,
          DetailType: "ItemBasedExpenseLineDetail",
          Description: "Blue",
          ItemBasedExpenseLineDetail: {
            ItemRef: { value: "80", name: "Widget" },
            Qty: 3,
            UnitPrice: 12.5,
            BillableStatus: "NotBillable",
          },
        },
      ],
    });
    assert.ok(!("APAccountRef" in created[0]));
  });

  it("derives the unit price from amount and qty", async () => {
    const { client, created } = fakeClient();
    await handleCreatePurchaseOrder(client, {
      ...base, draft: false, lines: [{ item_name: "Widget", qty: 4, amount: 100 }],
    });
    const line = (created[0].Line as Array<Record<string, any>>)[0];
    assert.equal(line.Amount, 100);
    assert.equal(line.ItemBasedExpenseLineDetail.UnitPrice, 25);
  });

  it("refuses a qty × unit price that is not a whole number of cents", async () => {
    const { client } = fakeClient();
    const msg = await reject(() => handleCreatePurchaseOrder(client, {
      ...base, lines: [{ item_name: "Widget", qty: 3, unit_price: 0.333 }],
    }));
    assert.match(msg, /not a whole number of cents/);
  });

  it("refuses an amount that disagrees with qty × unit price", async () => {
    const { client } = fakeClient();
    const msg = await reject(() => handleCreatePurchaseOrder(client, {
      ...base, lines: [{ item_name: "Widget", qty: 2, unit_price: 10, amount: 25 }],
    }));
    assert.match(msg, /does not match amount \$25\.00/);
  });

  it("refuses a line that is both an account and an item line", async () => {
    const { client } = fakeClient();
    const msg = await reject(() => handleCreatePurchaseOrder(client, {
      ...base, lines: [{ account_name: "6000", item_name: "Widget", amount: 10 }],
    }));
    assert.match(msg, /either an account or an item/);
  });

  it("refuses an account line without an amount, and qty on an account line", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleCreatePurchaseOrder(client, {
      ...base, lines: [{ account_name: "6000" }],
    })), /account lines need an amount/);
    assert.match(await reject(() => handleCreatePurchaseOrder(client, {
      ...base, lines: [{ account_name: "6000", amount: 10, qty: 2 }],
    })), /item lines only/);
  });

  it("refuses sub-cent amounts, missing vendor, no lines, and a bad email", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleCreatePurchaseOrder(client, {
      ...base, lines: [{ account_name: "6000", amount: 10.001 }],
    })), /decimal places/);
    assert.match(await reject(() => handleCreatePurchaseOrder(client, {
      txn_date: "2026-03-01", lines: [{ account_name: "6000", amount: 10 }],
    })), /vendor_name or vendor_id/);
    assert.match(await reject(() => handleCreatePurchaseOrder(client, { ...base, lines: [] })), /At least one line/);
    assert.match(await reject(() => handleCreatePurchaseOrder(client, {
      ...base, po_email: "not-an-email", lines: [{ account_name: "6000", amount: 10 }],
    })), /not a valid email/);
  });
});

describe("get_purchase_order", () => {
  it("shows status, ship-to, receipts and lines with their ids", async () => {
    const { client } = fakeClient({
      ...STORED_PO,
      LinkedTxn: [{ TxnId: "900", TxnType: "Bill" }],
    });
    const out = text(await handleGetPurchaseOrder(client, { id: "300" }));
    assert.match(out, /Status: Open/);
    assert.match(out, /SyncToken: 2/);
    assert.match(out, /Ship To: 1 Example Way, Springfield ST 00000/);
    assert.match(out, /Received into:\n  Bill #900/);
    assert.match(out, /Line 1: 6000 Office Supplies: \$100\.00 \[Customer: North Cafe\]/);
    assert.match(out, /Line 2: Item: Widget \(Qty 5 × \$10\) = \$50\.00/);
  });
});

describe("edit_purchase_order", () => {
  it("sends a sparse header-only update with VendorRef and no Line", async () => {
    const { client, updated } = fakeClient();
    const out = text(await handleEditPurchaseOrder(client, {
      id: "300", draft: false, po_status: "closed", memo: "done",
    }));
    assert.deepEqual(updated[0], {
      Id: "300",
      SyncToken: "2",
      sparse: true,
      VendorRef: { value: "20", name: "Acme Supply Co" },
      PrivateNote: "done",
      POStatus: "Closed",
    });
    assert.match(out, /updated successfully/);
    assert.doesNotMatch(out, /View in QuickBooks/);
  });

  it("previews without writing and shows the status change", async () => {
    const { client, updated } = fakeClient();
    const out = text(await handleEditPurchaseOrder(client, { id: "300", po_status: "Closed" }));
    assert.match(out, /Status: Open → Closed/);
    assert.equal(updated.length, 0);
  });

  it("refuses an unknown status before reading anything", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleEditPurchaseOrder(client, { id: "300", po_status: "Pending" })), /Must be one of: Open, Closed/);
  });

  it("refuses an edit with nothing to change", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleEditPurchaseOrder(client, { id: "300" })), /No changes/);
  });

  it("sends the complete Line array, preserving untouched lines and stripping LineNum", async () => {
    const { client, updated } = fakeClient();
    await handleEditPurchaseOrder(client, {
      id: "300", draft: false,
      lines: [
        { line_id: "2", qty: 8 },
        { account_name: "6000", amount: 20, description: "Toner" },
      ],
    });
    const lines = updated[0].Line as Array<Record<string, any>>;
    assert.equal(lines.length, 3);
    // Untouched line 1 rides along unchanged, customer included.
    assert.deepEqual(lines[0], {
      Id: "1",
      Amount: 100,
      DetailType: "AccountBasedExpenseLineDetail",
      AccountBasedExpenseLineDetail: {
        AccountRef: { value: "60", name: "6000 Office Supplies" },
        CustomerRef: { value: "30", name: "North Cafe" },
        BillableStatus: "NotBillable",
      },
    });
    // qty change keeps the unit price and moves the amount.
    assert.equal(lines[1].Amount, 80);
    assert.equal(lines[1].ItemBasedExpenseLineDetail.Qty, 8);
    assert.equal(lines[1].ItemBasedExpenseLineDetail.UnitPrice, 10);
    assert.ok(lines.every(l => !("LineNum" in l)));
    assert.equal(lines[2].Amount, 20);
    assert.equal(lines[2].Description, "Toner");
  });

  it("an amount change on an item line keeps qty and moves the unit price", async () => {
    const { client, updated } = fakeClient();
    await handleEditPurchaseOrder(client, { id: "300", draft: false, lines: [{ line_id: "2", amount: 60 }] });
    const line = (updated[0].Line as Array<Record<string, any>>)[1];
    assert.equal(line.Amount, 60);
    assert.equal(line.ItemBasedExpenseLineDetail.Qty, 5);
    assert.equal(line.ItemBasedExpenseLineDetail.UnitPrice, 12);
  });

  it("deletes a line and clears a customer on request", async () => {
    const { client, updated } = fakeClient();
    await handleEditPurchaseOrder(client, {
      id: "300", draft: false,
      lines: [{ line_id: "2", delete: true }, { line_id: "1", customer_name: "" }],
    });
    const lines = updated[0].Line as Array<Record<string, any>>;
    assert.deepEqual(lines.map(l => l.Id), ["1"]);
    assert.ok(!("CustomerRef" in lines[0].AccountBasedExpenseLineDetail));
  });

  it("shows lines before and after, with the total change", async () => {
    const { client } = fakeClient();
    const out = text(await handleEditPurchaseOrder(client, { id: "300", lines: [{ line_id: "2", delete: true }] }));
    assert.match(out, /Lines before:\n  Line 1: .*\n  Line 2: Item: Widget/);
    assert.match(out, /Lines after:\n  Line 1: [^\n]*\n\nTotal: \$150\.00 → \$100\.00/);
  });

  it("refuses to delete the last line, an unknown line, and type-crossing changes", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleEditPurchaseOrder(client, {
      id: "300", lines: [{ line_id: "1", delete: true }, { line_id: "2", delete: true }],
    })), /at least one line/);
    assert.match(await reject(() => handleEditPurchaseOrder(client, {
      id: "300", lines: [{ line_id: "99", amount: 1 }],
    })), /Line ID 99 not found/);
    assert.match(await reject(() => handleEditPurchaseOrder(client, {
      id: "300", lines: [{ line_id: "1", item_name: "Widget" }],
    })), /is an account line/);
    assert.match(await reject(() => handleEditPurchaseOrder(client, {
      id: "300", lines: [{ line_id: "2", account_name: "6000" }],
    })), /is an item line/);
  });

  it("warns when the PO has already been received into a bill", async () => {
    const { client } = fakeClient({ ...STORED_PO, LinkedTxn: [{ TxnId: "900", TxnType: "Bill" }] });
    const out = text(await handleEditPurchaseOrder(client, { id: "300", memo: "x" }));
    assert.match(out, /already been received into Bill #900/);
  });
});

describe("send_purchase_order", () => {
  it("previews the stored recipient without sending", async () => {
    const { client, sent } = fakeClient();
    const out = text(await handleSendPurchaseOrder(client, { id: "300" }));
    assert.match(out, /DRAFT/);
    assert.match(out, /Send to: orders@example\.com \(POEmail/);
    assert.equal(sent.length, 0);
  });

  it("sends to the stored address with no override", async () => {
    const { client, sent } = fakeClient();
    const out = text(await handleSendPurchaseOrder(client, { id: "300", draft: false }));
    assert.deepEqual(sent, [{ id: "300", sendTo: undefined }]);
    assert.match(out, /EmailSent/);
  });

  it("URL-encodes an override address", async () => {
    const { client, sent } = fakeClient();
    await handleSendPurchaseOrder(client, { id: "300", draft: false, send_to: "a+b@example.com" });
    assert.deepEqual(sent, [{ id: "300", sendTo: "a%2Bb%40example.com" }]);
  });

  it("refuses when there is nowhere to send it", async () => {
    const { POEmail: _drop, ...noEmail } = STORED_PO;
    const { client } = fakeClient(noEmail);
    assert.match(await reject(() => handleSendPurchaseOrder(client, { id: "300" })), /no vendor email/);
  });
});

describe("delete_entity purchase_order", () => {
  it("previews, then deletes with the minimal body", async () => {
    const { client, deleted } = fakeClient();
    const preview = text(await handleDeleteEntity(client, { entity_type: "purchase_order", id: "300" }));
    assert.match(preview, /Purchase Order #300 — Acme Supply Co/);
    assert.equal(deleted.length, 0);
    // confirm=true alone no longer acts; the preview's token is required.
    await handleDeleteEntity(client, { entity_type: "purchase_order", id: "300", confirm: true });
    assert.equal(deleted.length, 0);
    const token = /confirmation_token: (\S+)/.exec(preview)?.[1];
    assert.ok(token, "preview carries a confirmation_token");
    await handleDeleteEntity(client, { entity_type: "purchase_order", id: "300", confirmation_token: token });
    assert.deepEqual(deleted, [{ Id: "300", SyncToken: "2" }]);
  });
});

describe("purchase order schemas", () => {
  it("reject an unknown line key before any handler runs", async () => {
    const result = await executeTool("create_purchase_order", {
      txn_date: "2026-03-01", lines: [{ account_name: "6000", amount: 1, ap_account: "x" }],
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Invalid arguments/);
  });
});
