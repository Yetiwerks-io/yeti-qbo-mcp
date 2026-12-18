// The shared sales-line behaviour: class on lines, the dropped-class warning,
// and repricing an existing line. Exercised through invoice and sales receipt,
// which both build their lines with sales-lines.ts.

import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { clearLookupCache } from "../../src/client/index.js";
import { setOutputMode } from "../../src/utils/output.js";
import { handleCreateInvoice, handleEditInvoice } from "../../src/tools/handlers/invoice.js";
import { handleCreateSalesReceipt } from "../../src/tools/handlers/sales-receipt.js";
import { classTrackingExplanation } from "../../src/tools/handlers/sales-lines.js";
import { fakeSalesClient, storedSalesTxn, textOf } from "./sales-fakes.js";

before(() => setOutputMode("http"));
beforeEach(() => clearLookupCache());

const invoiceArgs = {
  txn_date: "2026-02-01",
  customer_name: "Northwind Trading",
  lines: [
    { item_name: "Services", amount: 100 },
    { item_name: "Widget", amount: 50, class_name: "South" },
  ],
};

describe("line class", () => {
  it("resolves a class by name and puts ClassRef on the line", async () => {
    const { client, rec } = fakeSalesClient();
    const preview = textOf(await handleCreateInvoice(client, invoiceArgs));
    assert.match(preview, /Widget: Qty 1 × \$50\.00 = \$50\.00 \[Class: South\]/);
    assert.equal(rec.created.length, 0);

    await handleCreateInvoice(client, { ...invoiceArgs, draft: false });
    const lines = rec.created[0].body.Line as Array<{ SalesItemLineDetail: Record<string, unknown> }>;
    assert.equal(lines[0].SalesItemLineDetail.ClassRef, undefined);
    assert.deepEqual(lines[1].SalesItemLineDetail.ClassRef, { value: "201", name: "South" });
  });

  it("accepts a class id", async () => {
    const { client, rec } = fakeSalesClient();
    await handleCreateSalesReceipt(client, {
      txn_date: "2026-02-01",
      lines: [{ item_name: "Services", amount: 10, class_id: "200" }],
      draft: false,
    });
    const lines = rec.created[0].body.Line as Array<{ SalesItemLineDetail: Record<string, unknown> }>;
    assert.deepEqual(lines[0].SalesItemLineDetail.ClassRef, { value: "200", name: "North" });
  });

  it("resolves a line's item_id on a cold cache", async () => {
    const { client, rec } = fakeSalesClient();
    await handleCreateInvoice(client, { ...invoiceArgs, lines: [{ item_id: "2", amount: 5 }], draft: false });
    const lines = rec.created[0].body.Line as Array<{ SalesItemLineDetail: Record<string, unknown> }>;
    assert.deepEqual(lines[0].SalesItemLineDetail.ItemRef, { value: "2", name: "Widget" });
  });

  it("refuses an unknown class before writing", async () => {
    const { client, rec } = fakeSalesClient();
    await assert.rejects(
      handleCreateInvoice(client, { ...invoiceArgs, lines: [{ item_name: "Services", amount: 1, class_name: "East" }], draft: false }),
      /Class not found: "East"/
    );
    assert.equal(rec.created.length, 0);
  });

  it("says nothing and skips preferences when QuickBooks keeps the class", async () => {
    const { client, rec } = fakeSalesClient();
    const text = textOf(await handleCreateInvoice(client, { ...invoiceArgs, draft: false }));
    assert.doesNotMatch(text, /WARNING/);
    assert.equal(rec.preferenceReads, 0);
  });

  it("warns when QuickBooks drops the class, and says not to retry", async () => {
    const { client, rec } = fakeSalesClient({
      dropClassRefs: true,
      preferences: { AccountingInfoPrefs: { ClassTrackingPerTxn: true, ClassTrackingPerTxnLine: false } },
    });
    const text = textOf(await handleCreateInvoice(client, { ...invoiceArgs, draft: false }));
    assert.match(text, /^WARNING: QuickBooks did not keep the class/);
    assert.match(text, /line 2 \(Widget\): asked for South, saved with no class/);
    assert.match(text, /The transaction was saved — do not retry/);
    assert.match(text, /invoice 900/);
    assert.match(text, /one class to the entire transaction/);
    assert.match(text, /Invoice Created!/);
    assert.equal(rec.created.length, 1);
  });

  it("falls back to a generic reason when preferences can't be read", async () => {
    const { client } = fakeSalesClient({ dropClassRefs: true, preferencesError: true });
    const text = textOf(await handleCreateInvoice(client, { ...invoiceArgs, draft: false }));
    assert.match(text, /The transaction was saved — do not retry/);
    assert.match(text, /may be off for this company/);
  });

  it("warns on an edit that sets a class QuickBooks then drops", async () => {
    const { client, rec } = fakeSalesClient({
      entities: { Invoice: storedSalesTxn() },
      dropClassRefs: true,
      preferences: { AccountingInfoPrefs: { ClassTrackingPerTxn: false, ClassTrackingPerTxnLine: false } },
    });
    const text = textOf(await handleEditInvoice(client, {
      id: "77",
      lines: [{ line_id: "1", class_name: "North" }, { item_name: "Widget", amount: 5, class_id: "201" }],
      draft: false,
    }));
    const sent = rec.updated[0].body.Line as Array<{ SalesItemLineDetail?: Record<string, unknown> }>;
    assert.deepEqual(sent[0].SalesItemLineDetail!.ClassRef, { value: "200", name: "North" });
    assert.deepEqual(sent[2].SalesItemLineDetail!.ClassRef, { value: "201", name: "South" });
    assert.match(text, /line 1: asked for North, saved with no class/);
    assert.match(text, /new line 1 \(Widget\): asked for South, saved with no class/);
    assert.match(text, /Class tracking is turned off/);
    assert.match(text, /updated successfully/);
  });

  it("explains only the configurations that explain a drop", () => {
    assert.equal(classTrackingExplanation({ AccountingInfoPrefs: { ClassTrackingPerTxnLine: true } }), undefined);
    assert.equal(classTrackingExplanation(undefined), undefined);
    assert.match(
      classTrackingExplanation({ Preferences: { AccountingInfoPrefs: { ClassTrackingPerTxn: true } } })!,
      /entire transaction/
    );
  });
});

describe("repricing an existing line", () => {
  const stored = storedSalesTxn({
    Line: [
      {
        Id: "1",
        Amount: 75,
        DetailType: "SalesItemLineDetail",
        SalesItemLineDetail: { ItemRef: { value: "2", name: "Widget" }, Qty: 3, UnitPrice: 25 },
      },
      { Id: "2", Amount: -5, DetailType: "DiscountLineDetail", DiscountLineDetail: { PercentBased: false } },
    ],
  });

  const lineOf = (body: Record<string, unknown>, i = 0) =>
    (body.Line as Array<{ Amount: number; SalesItemLineDetail: Record<string, unknown> }>)[i];

  it("keeps the unit price when only qty changes", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Invoice: stored } });
    await handleEditInvoice(client, { id: "77", lines: [{ line_id: "1", qty: 4 }], draft: false });
    const line = lineOf(rec.updated[0].body);
    assert.equal(line.Amount, 100);
    assert.equal(line.SalesItemLineDetail.Qty, 4);
    assert.equal(line.SalesItemLineDetail.UnitPrice, 25);
  });

  it("recomputes the unit price when the amount changes on a multi-qty line", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Invoice: stored } });
    await handleEditInvoice(client, { id: "77", lines: [{ line_id: "1", amount: 90 }], draft: false });
    const line = lineOf(rec.updated[0].body);
    assert.equal(line.Amount, 90);
    assert.equal(line.SalesItemLineDetail.Qty, 3);
    assert.equal(line.SalesItemLineDetail.UnitPrice, 30);
  });

  it("changes the item on an existing line", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Invoice: stored } });
    await handleEditInvoice(client, { id: "77", lines: [{ line_id: "1", item_name: "Services" }], draft: false });
    assert.deepEqual(lineOf(rec.updated[0].body).SalesItemLineDetail.ItemRef, { value: "1", name: "Services" });
  });

  it("refuses amount and unit price that disagree", async () => {
    const { client } = fakeSalesClient({ entities: { Invoice: stored } });
    await assert.rejects(
      handleEditInvoice(client, { id: "77", lines: [{ line_id: "1", qty: 2, unit_price: 10, amount: 25 }] }),
      /does not equal qty 2 × unit_price \$10\.00/
    );
  });

  it("refuses to rewrite a non-item line but lets it be deleted", async () => {
    const { client, rec } = fakeSalesClient({ entities: { Invoice: stored } });
    await assert.rejects(
      handleEditInvoice(client, { id: "77", lines: [{ line_id: "2", amount: -10 }] }),
      /Line 2 is a DiscountLineDetail line/
    );
    await handleEditInvoice(client, { id: "77", lines: [{ line_id: "2", delete: true }], draft: false });
    assert.equal((rec.updated[0].body.Line as unknown[]).length, 1);
  });

  it("refuses a non-positive qty", async () => {
    const { client } = fakeSalesClient();
    await assert.rejects(
      handleCreateInvoice(client, { ...invoiceArgs, lines: [{ item_name: "Widget", qty: 0, unit_price: 5 }] }),
      /qty must be a positive number/
    );
  });
});
