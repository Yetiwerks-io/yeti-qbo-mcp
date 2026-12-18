// create_sales_receipt / edit_sales_receipt payloads, pinned so the shared
// sales-line module can't drift them.

import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { clearLookupCache } from "../../src/client/index.js";
import { setOutputMode } from "../../src/utils/output.js";
import {
  handleCreateSalesReceipt,
  handleEditSalesReceipt,
} from "../../src/tools/handlers/sales-receipt.js";
import { fakeSalesClient, storedSalesTxn, textOf } from "./sales-fakes.js";

before(() => setOutputMode("http"));
beforeEach(() => clearLookupCache());

describe("create_sales_receipt", () => {
  const args = {
    txn_date: "2026-02-01",
    customer_name: "Northwind Trading",
    deposit_to_account: "1000",
    department_name: "North",
    memo: "internal",
    doc_number: "SR-1",
    lines: [{ item_name: "Widget", qty: 2, unit_price: 50, description: "Two" }],
  };

  it("previews without writing by default", async () => {
    const { client, rec } = fakeSalesClient();
    const text = textOf(await handleCreateSalesReceipt(client, args));
    assert.match(text, /DRAFT - Sales Receipt Preview/);
    assert.match(text, /Deposit To: Checking/);
    assert.match(text, /Widget: Qty 2 × \$50\.00 = \$100\.00 "Two"/);
    assert.equal(rec.created.length, 0);
  });

  it("sends the exact sales receipt payload", async () => {
    const { client, rec } = fakeSalesClient();
    await handleCreateSalesReceipt(client, { ...args, draft: false });
    assert.deepEqual(rec.created[0].body, {
      TxnDate: "2026-02-01",
      CustomerRef: { value: "30", name: "Northwind Trading" },
      DepositToAccountRef: { value: "10", name: "Checking" },
      DepartmentRef: { value: "5", name: "North" },
      PrivateNote: "internal",
      DocNumber: "SR-1",
      Line: [
        {
          Amount: 100,
          DetailType: "SalesItemLineDetail",
          Description: "Two",
          SalesItemLineDetail: { ItemRef: { value: "2", name: "Widget" }, Qty: 2, UnitPrice: 50 },
        },
      ],
    });
  });
});

describe("edit_sales_receipt", () => {
  const entities = { SalesReceipt: storedSalesTxn() };

  it("previews without writing by default", async () => {
    const { client, rec } = fakeSalesClient({ entities });
    const text = textOf(await handleEditSalesReceipt(client, { id: "77", lines: [{ line_id: "1", description: "Changed" }] }));
    assert.match(text, /DRAFT - Sales Receipt Edit Preview/);
    assert.match(text, /Services: \$100\.00 "Changed"/);
    assert.equal(rec.updated.length, 0);
  });

  it("sends a sparse update with the fresh SyncToken", async () => {
    const { client, rec } = fakeSalesClient({ entities });
    await handleEditSalesReceipt(client, { id: "77", txn_date: "2026-02-02", deposit_to_account: "Checking", draft: false });
    assert.deepEqual(rec.updated[0].body, {
      Id: "77",
      SyncToken: "4",
      sparse: true,
      TxnDate: "2026-02-02",
      DepositToAccountRef: { value: "10", name: "Checking" },
    });
  });
});
