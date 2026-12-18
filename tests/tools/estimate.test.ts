import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { clearLookupCache } from "../../src/client/index.js";
import { setOutputMode } from "../../src/utils/output.js";
import {
  handleCreateEstimate,
  handleEditEstimate,
  handleGetEstimate,
  handleSendEstimate,
} from "../../src/tools/handlers/estimate.js";
import { executeTool } from "../../src/tools/index.js";
import { fakeSalesClient, storedSalesTxn, textOf } from "./sales-fakes.js";

before(() => setOutputMode("http"));
beforeEach(() => clearLookupCache());

const createArgs = {
  txn_date: "2026-02-01",
  customer_name: "Northwind Trading",
  expiration_date: "2026-03-01",
  txn_status: "accepted",
  doc_number: "EST-1",
  memo: "internal",
  customer_memo: "Valid 30 days",
  bill_email: "ap@example.com",
  department_name: "North",
  lines: [
    { item_name: "Services", qty: 2, unit_price: 50, description: "Setup", class_name: "North" },
  ],
};

const storedEstimate = () => storedSalesTxn({
  TxnStatus: "Pending",
  ExpirationDate: "2026-02-15",
  BillEmail: { Address: "ap@example.com" },
  EmailStatus: "NotSet",
  DocNumber: "EST-7",
});

describe("create_estimate", () => {
  it("previews without writing by default", async () => {
    const { client, rec } = fakeSalesClient();
    const text = textOf(await handleCreateEstimate(client, createArgs));
    assert.match(text, /DRAFT - Estimate Preview/);
    assert.match(text, /Customer: Northwind Trading/);
    assert.match(text, /Expiration Date: 2026-03-01/);
    assert.match(text, /Status: Accepted/);
    assert.match(text, /Total: \$100\.00/);
    assert.match(text, /Services: Qty 2 × \$50\.00 = \$100\.00 \[Class: North\] "Setup"/);
    assert.equal(rec.created.length, 0);
  });

  it("sends the exact estimate payload", async () => {
    const { client, rec } = fakeSalesClient();
    const text = textOf(await handleCreateEstimate(client, { ...createArgs, draft: false }));
    assert.deepEqual(rec.created, [{
      entity: "Estimate",
      body: {
        TxnDate: "2026-02-01",
        CustomerRef: { value: "30", name: "Northwind Trading" },
        DepartmentRef: { value: "5", name: "North" },
        PrivateNote: "internal",
        CustomerMemo: { value: "Valid 30 days" },
        BillEmail: { Address: "ap@example.com" },
        DocNumber: "EST-1",
        ExpirationDate: "2026-03-01",
        TxnStatus: "Accepted",
        Line: [{
          Amount: 100,
          DetailType: "SalesItemLineDetail",
          Description: "Setup",
          SalesItemLineDetail: {
            ItemRef: { value: "1", name: "Services" },
            Qty: 2,
            UnitPrice: 50,
            ClassRef: { value: "200", name: "North" },
          },
        }],
      },
    }]);
    assert.match(text, /Estimate Created!/);
    assert.match(text, /ID: 920/);
    assert.match(text, /app\/estimate\?txnId=920/);
  });

  it("requires a customer", async () => {
    const { client } = fakeSalesClient();
    await assert.rejects(
      handleCreateEstimate(client, { txn_date: "2026-02-01", lines: createArgs.lines }),
      /customer_name or customer_id is required for estimates/
    );
  });

  it("refuses an unknown status before writing", async () => {
    const { client, rec } = fakeSalesClient();
    await assert.rejects(
      handleCreateEstimate(client, { ...createArgs, txn_status: "Converted", draft: false }),
      /Invalid txn_status "Converted"/
    );
    assert.equal(rec.created.length, 0);
  });

  it("warns, after saving, when QuickBooks drops a line class", async () => {
    const { client, rec } = fakeSalesClient({
      dropClassRefs: true,
      preferences: { AccountingInfoPrefs: { ClassTrackingPerTxn: false, ClassTrackingPerTxnLine: false } },
    });
    const text = textOf(await handleCreateEstimate(client, { ...createArgs, draft: false }));
    assert.equal(rec.created.length, 1);
    assert.match(text, /line 1 \(Services\): asked for North, saved with no class/);
    assert.match(text, /The transaction was saved — do not retry/);
    assert.match(text, /edit_estimate/);
  });
});

describe("edit_estimate", () => {
  it("previews without writing by default", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Estimate: storedEstimate() } });
    const text = textOf(await handleEditEstimate(client, { id: "77", txn_status: "Rejected", expiration_date: "2026-04-01" }));
    assert.match(text, /DRAFT - Estimate Edit Preview/);
    assert.match(text, /Status: Pending → Rejected/);
    assert.match(text, /Expiration Date: 2026-02-15 → 2026-04-01/);
    assert.equal(rec.updated.length, 0);
  });

  it("sends a sparse update with the fresh SyncToken", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Estimate: storedEstimate() } });
    const text = textOf(await handleEditEstimate(client, {
      id: "77", txn_status: "closed", customer_memo: "Updated", customer_id: "31", draft: false,
    }));
    assert.deepEqual(rec.updated, [{
      entity: "Estimate",
      body: {
        Id: "77",
        SyncToken: "4",
        sparse: true,
        CustomerMemo: { value: "Updated" },
        CustomerRef: { value: "31", name: "Acme Supply Co" },
        TxnStatus: "Closed",
      },
    }]);
    assert.match(text, /Estimate 77 updated successfully/);
    assert.match(text, /New SyncToken: 5/);
  });

  it("sends the whole Line array when a line changes", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Estimate: storedEstimate() } });
    await handleEditEstimate(client, { id: "77", lines: [{ line_id: "1", qty: 3 }], draft: false });
    const lines = rec.updated[0].body.Line as Array<Record<string, unknown>>;
    assert.equal(lines.length, 2);
    assert.equal(lines[0].Amount, 300);
    assert.equal(lines[0].LineNum, undefined);
    assert.equal(lines[1].DetailType, "SubTotalLineDetail");
  });
});

describe("get_estimate", () => {
  it("summarizes status, expiration and lines", async () => {
    const { client } = fakeSalesClient({ entities: { Estimate: storedEstimate() } });
    const text = textOf(await handleGetEstimate(client, { id: "77" }));
    assert.match(text, /Status: Pending/);
    assert.match(text, /Expiration Date: 2026-02-15/);
    assert.match(text, /Line 1: Services \(Qty: 1 × \$100\.00\) = \$100\.00/);
  });
});

describe("send_estimate", () => {
  it("previews the recipient and never sends on draft", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Estimate: storedEstimate() } });
    const text = textOf(await handleSendEstimate(client, { id: "77" }));
    assert.match(text, /DRAFT - Send Estimate Preview/);
    assert.match(text, /Recipient: ap@example\.com \(Bill Email on file\)/);
    assert.match(text, /Ref no\.: EST-7/);
    assert.match(text, /Total: \$100\.00/);
    assert.equal(rec.sent.length, 0);
  });

  it("sends to the Bill Email when draft=false", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Estimate: storedEstimate() } });
    const text = textOf(await handleSendEstimate(client, { id: "77", draft: false }));
    assert.deepEqual(rec.sent, [{ entity: "Estimate", id: "77", sendTo: undefined }]);
    assert.match(text, /Estimate 77 emailed to ap@example\.com/);
    assert.match(text, /Email status: EmailSent/);
  });

  it("URL-encodes an override address", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Estimate: storedEstimate() } });
    await handleSendEstimate(client, { id: "77", send_to: "pat+quotes@example.com", draft: false });
    assert.equal(rec.sent[0].sendTo, "pat%2Bquotes%40example.com");
  });

  it("refuses when there is no recipient", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Estimate: storedSalesTxn() } });
    await assert.rejects(handleSendEstimate(client, { id: "77", draft: false }), /no Bill Email.*Nothing was sent/);
    assert.equal(rec.sent.length, 0);
  });

  it("refuses a resend unless allow_resend is set", async () => {
    const sent = { Estimate: { ...storedEstimate(), EmailStatus: "EmailSent" } };
    const first = fakeSalesClient({ entities: sent });
    assert.match(textOf(await handleSendEstimate(first.client, { id: "77" })), /already emailed/);
    await assert.rejects(handleSendEstimate(first.client, { id: "77", draft: false }), /already emailed.*Nothing was sent/);
    assert.equal(first.rec.sent.length, 0);

    await handleSendEstimate(first.client, { id: "77", allow_resend: true, draft: false });
    assert.equal(first.rec.sent.length, 1);
  });

  it("refuses a malformed address before reading anything", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Estimate: storedEstimate() } });
    await assert.rejects(handleSendEstimate(client, { id: "77", send_to: "a@example.com, b@example.com", draft: false }), /single email address/);
    assert.equal(rec.sent.length, 0);
  });
});

describe("estimate tool schemas", () => {
  it("rejects an unknown line key before dispatch", async () => {
    const result = await executeTool("create_estimate", {
      txn_date: "2026-02-01", customer_name: "Northwind Trading", lines: [{ item_name: "Services", amount: 1, klass: "North" }],
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /klass/);
  });
});
