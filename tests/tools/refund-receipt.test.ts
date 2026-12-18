import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { clearLookupCache } from "../../src/client/index.js";
import { setOutputMode } from "../../src/utils/output.js";
import {
  handleCreateRefundReceipt,
  handleEditRefundReceipt,
  handleGetRefundReceipt,
} from "../../src/tools/handlers/refund-receipt.js";
import { executeTool } from "../../src/tools/index.js";
import { fakeSalesClient, storedSalesTxn, textOf } from "./sales-fakes.js";

before(() => setOutputMode("http"));
beforeEach(() => clearLookupCache());

const createArgs = {
  txn_date: "2026-02-01",
  customer_name: "Northwind Trading",
  refund_from_account: "1000",
  payment_method: "check",
  doc_number: "RR-1",
  lines: [{ item_name: "Widget", amount: 25, description: "Returned", class_name: "North" }],
};

const storedRefund = () => storedSalesTxn({
  DepositToAccountRef: { value: "10", name: "Checking" },
  PaymentMethodRef: { value: "1", name: "Cash" },
});

describe("create_refund_receipt", () => {
  it("previews without writing by default", async () => {
    const { client, rec } = fakeSalesClient();
    const text = textOf(await handleCreateRefundReceipt(client, createArgs));
    assert.match(text, /DRAFT - Refund Receipt Preview/);
    assert.match(text, /Refund From: Checking/);
    assert.match(text, /Payment Method: Check/);
    assert.match(text, /Total refund: \$25\.00/);
    assert.equal(rec.created.length, 0);
  });

  it("sends the exact refund receipt payload", async () => {
    const { client, rec } = fakeSalesClient();
    const text = textOf(await handleCreateRefundReceipt(client, { ...createArgs, draft: false }));
    assert.deepEqual(rec.created, [{
      entity: "RefundReceipt",
      body: {
        TxnDate: "2026-02-01",
        CustomerRef: { value: "30", name: "Northwind Trading" },
        DocNumber: "RR-1",
        DepositToAccountRef: { value: "10", name: "Checking" },
        PaymentMethodRef: { value: "2", name: "Check" },
        Line: [{
          Amount: 25,
          DetailType: "SalesItemLineDetail",
          Description: "Returned",
          SalesItemLineDetail: {
            ItemRef: { value: "2", name: "Widget" },
            Qty: 1,
            UnitPrice: 25,
            ClassRef: { value: "200", name: "North" },
          },
        }],
      },
    }]);
    assert.match(text, /Refund Receipt Created!/);
    assert.match(text, /app\/refundreceipt\?txnId=940/);
  });

  it("accepts a credit card account to refund from", async () => {
    const { client, rec } = fakeSalesClient();
    await handleCreateRefundReceipt(client, { ...createArgs, refund_from_account: "Company Card", payment_method: undefined, draft: false });
    assert.deepEqual(rec.created[0].body.DepositToAccountRef, { value: "15", name: "Company Card" });
    assert.equal(rec.created[0].body.PaymentMethodRef, undefined);
  });

  it("refuses to refund out of an income account", async () => {
    const { client, rec } = fakeSalesClient();
    await assert.rejects(
      handleCreateRefundReceipt(client, { ...createArgs, refund_from_account: "4000", draft: false }),
      /Income-type account.*Bank, Credit Card, Other Current Asset/
    );
    assert.equal(rec.created.length, 0);
  });

  it("refuses an unknown payment method", async () => {
    const { client } = fakeSalesClient();
    await assert.rejects(
      handleCreateRefundReceipt(client, { ...createArgs, payment_method: "Barter" }),
      /Payment method not found: "Barter"/
    );
  });

  it("requires refund_from_account in the schema", async () => {
    const { refund_from_account: _omit, ...rest } = createArgs;
    const result = await executeTool("create_refund_receipt", rest);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /refund_from_account/);
  });

  it("warns when QuickBooks drops the line class", async () => {
    const { client } = fakeSalesClient({
      dropClassRefs: true,
      preferences: { AccountingInfoPrefs: { ClassTrackingPerTxn: true, ClassTrackingPerTxnLine: false } },
    });
    const text = textOf(await handleCreateRefundReceipt(client, { ...createArgs, draft: false }));
    assert.match(text, /The transaction was saved — do not retry/);
    assert.match(text, /edit_refund_receipt/);
  });
});

describe("edit_refund_receipt", () => {
  it("previews without writing by default", async () => {
    const { client, rec } = fakeSalesClient({ entities: { RefundReceipt: storedRefund() } });
    const text = textOf(await handleEditRefundReceipt(client, { id: "77", payment_method: "Check" }));
    assert.match(text, /Payment Method: Cash → Check/);
    assert.equal(rec.updated.length, 0);
  });

  it("sends a sparse update with the fresh SyncToken", async () => {
    const { client, rec } = fakeSalesClient({ entities: { RefundReceipt: storedRefund() } });
    await handleEditRefundReceipt(client, {
      id: "77", refund_from_account: "Company Card", memo: "Card refund", draft: false,
    });
    assert.deepEqual(rec.updated[0].body, {
      Id: "77",
      SyncToken: "4",
      sparse: true,
      PrivateNote: "Card refund",
      DepositToAccountRef: { value: "15", name: "Company Card" },
    });
  });
});

describe("get_refund_receipt", () => {
  it("shows the account refunded from", async () => {
    const { client } = fakeSalesClient({ entities: { RefundReceipt: storedRefund() } });
    const text = textOf(await handleGetRefundReceipt(client, { id: "77" }));
    assert.match(text, /Refund From: Checking/);
    assert.match(text, /Payment Method: Cash/);
  });
});
