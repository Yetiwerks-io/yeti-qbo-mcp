import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { clearLookupCache } from "../../src/client/index.js";
import { setOutputMode } from "../../src/utils/output.js";
import {
  handleCreateCreditMemo,
  handleEditCreditMemo,
  handleGetCreditMemo,
} from "../../src/tools/handlers/credit-memo.js";
import { handleDeleteEntity } from "../../src/tools/handlers/delete.js";
import { fakeSalesClient, storedSalesTxn, textOf } from "./sales-fakes.js";

before(() => setOutputMode("http"));
beforeEach(() => clearLookupCache());

const createArgs = {
  txn_date: "2026-02-01",
  customer_id: "30",
  memo: "Returned goods",
  lines: [{ item_id: "2", qty: 2, unit_price: 25, class_id: "201" }],
};

describe("create_credit_memo", () => {
  it("previews without writing by default", async () => {
    const { client, rec } = fakeSalesClient();
    const text = textOf(await handleCreateCreditMemo(client, createArgs));
    assert.match(text, /DRAFT - Credit Memo Preview/);
    assert.match(text, /Customer: Northwind Trading/);
    assert.match(text, /Total credit: \$50\.00/);
    assert.match(text, /does not apply it to an invoice/);
    assert.equal(rec.created.length, 0);
  });

  it("sends the exact credit memo payload", async () => {
    const { client, rec } = fakeSalesClient();
    const text = textOf(await handleCreateCreditMemo(client, { ...createArgs, draft: false }));
    assert.deepEqual(rec.created, [{
      entity: "CreditMemo",
      body: {
        TxnDate: "2026-02-01",
        CustomerRef: { value: "30", name: "Northwind Trading" },
        PrivateNote: "Returned goods",
        Line: [{
          Amount: 50,
          DetailType: "SalesItemLineDetail",
          SalesItemLineDetail: {
            ItemRef: { value: "2", name: "Widget" },
            Qty: 2,
            UnitPrice: 25,
            ClassRef: { value: "201", name: "South" },
          },
        }],
      },
    }]);
    assert.match(text, /Credit Memo Created!/);
    assert.match(text, /app\/creditmemo\?txnId=930/);
    assert.doesNotMatch(text, /WARNING/);
  });

  it("requires a customer", async () => {
    const { client } = fakeSalesClient();
    await assert.rejects(
      handleCreateCreditMemo(client, { txn_date: "2026-02-01", lines: createArgs.lines }),
      /customer_name or customer_id is required for credit memos/
    );
  });

  it("refuses a malformed bill_email before writing", async () => {
    const { client, rec } = fakeSalesClient();
    await assert.rejects(
      handleCreateCreditMemo(client, { ...createArgs, bill_email: "not-an-address", draft: false }),
      /bill_email must be a single email address/
    );
    assert.equal(rec.created.length, 0);
  });

  it("warns when QuickBooks drops the line class", async () => {
    const { client } = fakeSalesClient({ dropClassRefs: true });
    const text = textOf(await handleCreateCreditMemo(client, { ...createArgs, draft: false }));
    assert.match(text, /line 1 \(Widget\): asked for South, saved with no class/);
    assert.match(text, /The transaction was saved — do not retry/);
    assert.match(text, /edit_credit_memo/);
  });
});

describe("edit_credit_memo", () => {
  const entities = { CreditMemo: storedSalesTxn({ RemainingCredit: 100 }) };

  it("previews without writing by default", async () => {
    const { client, rec } = fakeSalesClient({ entities });
    const text = textOf(await handleEditCreditMemo(client, { id: "77", doc_number: "CM-2" }));
    assert.match(text, /DRAFT - Credit Memo Edit Preview/);
    assert.match(text, /Ref no\.: \(none\) → CM-2/);
    assert.equal(rec.updated.length, 0);
  });

  it("sends a sparse update with the fresh SyncToken", async () => {
    const { client, rec } = fakeSalesClient({ entities });
    await handleEditCreditMemo(client, { id: "77", doc_number: "CM-2", department_id: "5", draft: false });
    assert.deepEqual(rec.updated[0].body, {
      Id: "77",
      SyncToken: "4",
      sparse: true,
      DocNumber: "CM-2",
      DepartmentRef: { value: "5", name: "North" },
    });
  });
});

describe("get_credit_memo", () => {
  it("shows the remaining credit", async () => {
    const { client } = fakeSalesClient({ entities: { CreditMemo: storedSalesTxn({ RemainingCredit: 40 }) } });
    assert.match(textOf(await handleGetCreditMemo(client, { id: "77" })), /Remaining credit: \$40\.00/);
  });
});

describe("delete_entity credit_memo", () => {
  it("previews the credit memo without deleting", async () => {
    const { client } = fakeSalesClient({ entities: { CreditMemo: storedSalesTxn({ RemainingCredit: 40 }) } });
    const text = textOf(await handleDeleteEntity(client, { entity_type: "credit_memo", id: "77" }));
    assert.match(text, /Credit Memo #77 — Northwind Trading/);
    assert.match(text, /Remaining credit: \$40\.00/);
    assert.match(text, /will be permanently DELETED/);
    assert.match(text, /confirmation_token: \S+\.\S+/);
  });
});
