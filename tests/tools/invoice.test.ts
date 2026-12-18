// create_invoice / edit_invoice / get_invoice payloads.
//
// These pin the request bodies sent to QuickBooks so the shared sales-line
// module (sales-lines.ts) can't drift an existing tool's payload.

import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { clearLookupCache } from "../../src/client/index.js";
import { setOutputMode } from "../../src/utils/output.js";
import {
  handleCreateInvoice,
  handleEditInvoice,
  handleGetInvoice,
  handleSendInvoice,
} from "../../src/tools/handlers/invoice.js";
import { fakeSalesClient, storedSalesTxn, textOf } from "./sales-fakes.js";

before(() => setOutputMode("http"));
beforeEach(() => clearLookupCache());

const base = {
  txn_date: "2026-02-01",
  customer_name: "Northwind Trading",
  lines: [
    { item_name: "Services", amount: 100, description: "Consulting" },
    { item_name: "Widget", qty: 3, unit_price: 25 },
  ],
};

describe("create_invoice", () => {
  it("previews without writing by default", async () => {
    const { client, rec } = fakeSalesClient();
    const text = textOf(await handleCreateInvoice(client, base));
    assert.match(text, /DRAFT - Invoice Preview/);
    assert.match(text, /Customer: Northwind Trading/);
    assert.match(text, /Total: \$175\.00/);
    assert.match(text, /Services: Qty 1 × \$100\.00 = \$100\.00 "Consulting"/);
    assert.match(text, /Widget: Qty 3 × \$25\.00 = \$75\.00/);
    assert.equal(rec.created.length, 0);
  });

  it("sends the exact invoice payload", async () => {
    const { client, rec } = fakeSalesClient();
    await handleCreateInvoice(client, {
      ...base,
      due_date: "2026-03-01",
      department_name: "North",
      sales_term_ref: "net 30",
      memo: "internal",
      customer_memo: "Thanks",
      bill_email: "ap@example.com",
      allow_online_ach_payment: true,
      doc_number: "INV-1",
      draft: false,
    });
    assert.deepEqual(rec.created[0], {
      entity: "Invoice",
      body: {
        TxnDate: "2026-02-01",
        CustomerRef: { value: "30", name: "Northwind Trading" },
        DueDate: "2026-03-01",
        DepartmentRef: { value: "5", name: "North" },
        SalesTermRef: { value: "3", name: "Net 30" },
        PrivateNote: "internal",
        CustomerMemo: { value: "Thanks" },
        BillEmail: { Address: "ap@example.com" },
        AllowOnlineACHPayment: true,
        DocNumber: "INV-1",
        Line: [
          {
            Amount: 100,
            DetailType: "SalesItemLineDetail",
            Description: "Consulting",
            SalesItemLineDetail: { ItemRef: { value: "1", name: "Services" }, Qty: 1, UnitPrice: 100 },
          },
          {
            Amount: 75,
            DetailType: "SalesItemLineDetail",
            SalesItemLineDetail: { ItemRef: { value: "2", name: "Widget" }, Qty: 3, UnitPrice: 25 },
          },
        ],
      },
    });
  });

  it("requires a customer", async () => {
    const { client } = fakeSalesClient();
    await assert.rejects(
      handleCreateInvoice(client, { txn_date: "2026-02-01", lines: base.lines }),
      /customer_name or customer_id is required/
    );
  });

  it("requires amount or qty and unit_price on each line", async () => {
    const { client } = fakeSalesClient();
    await assert.rejects(
      handleCreateInvoice(client, { ...base, lines: [{ item_name: "Services", qty: 2 }] }),
      /requires amount, or both qty and unit_price/
    );
  });
});

describe("edit_invoice", () => {
  const entities = { Invoice: storedSalesTxn() };

  it("previews without writing by default", async () => {
    const { client, rec } = fakeSalesClient({ entities });
    const text = textOf(await handleEditInvoice(client, { id: "77", memo: "New memo" }));
    assert.match(text, /DRAFT - Invoice Edit Preview/);
    assert.match(text, /Memo: Original memo → New memo/);
    assert.equal(rec.updated.length, 0);
  });

  it("sends only the changed header fields with the fresh SyncToken", async () => {
    const { client, rec } = fakeSalesClient({ entities });
    const text = textOf(await handleEditInvoice(client, { id: "77", memo: "New memo", draft: false }));
    assert.deepEqual(rec.updated[0].body, { Id: "77", SyncToken: "4", sparse: true, PrivateNote: "New memo" });
    assert.match(text, /updated successfully/);
  });

  it("reprices a qty-1 line, appends a new line, and keeps the rest", async () => {
    const { client, rec } = fakeSalesClient({ entities });
    await handleEditInvoice(client, {
      id: "77",
      lines: [
        { line_id: "1", amount: 120 },
        { item_name: "Widget", amount: 30, description: "Extra" },
      ],
      draft: false,
    });
    assert.deepEqual(rec.updated[0].body, {
      Id: "77",
      SyncToken: "4",
      sparse: true,
      Line: [
        {
          Id: "1",
          Amount: 120,
          DetailType: "SalesItemLineDetail",
          Description: "Consulting",
          SalesItemLineDetail: { ItemRef: { value: "1", name: "Services" }, Qty: 1, UnitPrice: 120 },
        },
        { Amount: 100, DetailType: "SubTotalLineDetail", SubTotalLineDetail: {} },
        {
          DetailType: "SalesItemLineDetail",
          Amount: 30,
          Description: "Extra",
          SalesItemLineDetail: { ItemRef: { value: "2", name: "Widget" }, Qty: 1, UnitPrice: 30 },
        },
      ],
    });
  });

  it("deletes a line by id", async () => {
    const { client, rec } = fakeSalesClient({ entities });
    await handleEditInvoice(client, { id: "77", lines: [{ line_id: "1", delete: true }], draft: false });
    const sent = rec.updated[0].body.Line as Array<{ Id?: string; DetailType: string }>;
    assert.deepEqual(sent.map((l) => l.DetailType), ["SubTotalLineDetail"]);
  });

  it("refuses an unknown line id", async () => {
    const { client } = fakeSalesClient({ entities });
    await assert.rejects(
      handleEditInvoice(client, { id: "77", lines: [{ line_id: "9", amount: 1 }] }),
      /Line ID 9 not found in invoice/
    );
  });
});

describe("get_invoice", () => {
  it("summarizes the lines", async () => {
    const { client } = fakeSalesClient({ entities: { Invoice: storedSalesTxn() } });
    const text = textOf(await handleGetInvoice(client, { id: "77" }));
    assert.match(text, /Line 1: Services \(Qty: 1 × \$100\.00\) = \$100\.00 "Consulting"/);
    assert.match(text, /SubTotal: \$100\.00/);
  });
});

describe("send_invoice", () => {
  const entities = {
    Invoice: storedSalesTxn({ BillEmail: { Address: "ap@example.com" }, DueDate: "2026-03-01", Balance: 100, EmailStatus: "NeedToSend" }),
  };

  it("previews the recipient and summary and never sends on draft", async () => {
    const { client, rec } = fakeSalesClient({ entities });
    const text = textOf(await handleSendInvoice(client, { id: "77", send_to: "billing@example.com" }));
    assert.match(text, /DRAFT - Send Invoice Preview/);
    assert.match(text, /Recipient: billing@example\.com \(override\)/);
    assert.match(text, /Due Date: 2026-03-01/);
    assert.match(text, /Balance: \$100\.00/);
    assert.equal(rec.sent.length, 0);
  });

  it("sends through sendInvoicePdf when draft=false", async () => {
    const { client, rec } = fakeSalesClient({ entities });
    const text = textOf(await handleSendInvoice(client, { id: "77", send_to: "billing@example.com", draft: false }));
    assert.deepEqual(rec.sent, [{ entity: "Invoice", id: "77", sendTo: "billing%40example.com" }]);
    assert.match(text, /Invoice 77 emailed to billing@example\.com/);
  });

  it("refuses an invoice already emailed unless allow_resend", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Invoice: { ...entities.Invoice, EmailStatus: "EmailSent" } } });
    await assert.rejects(handleSendInvoice(client, { id: "77", draft: false }), /already emailed/);
    assert.equal(rec.sent.length, 0);
  });
});
