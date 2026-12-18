import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { handleGetEntityRanking } from "../../src/tools/handlers/ranking.js";
import { setOutputMode } from "../../src/utils/output.js";
import { CUSTOMER_SALES } from "../reports/aging-fixtures.js";

before(() => setOutputMode("http"));

type Callback<T> = (err: unknown, result: T) => void;

function fakeClient(report: unknown = CUSTOMER_SALES) {
  const seen: Record<string, Record<string, string>> = {};
  const stub = (method: string) => (options: Record<string, string>, cb: Callback<unknown>) => {
    seen[method] = options;
    cb(null, report);
  };
  const client = {
    reportCustomerSales: stub("reportCustomerSales"),
    reportVendorExpenses: stub("reportVendorExpenses"),
  } as unknown as QuickBooks;
  return { client, seen };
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

describe("handleGetEntityRanking", () => {
  it("passes the period and basis through to the report", async () => {
    const { client, seen } = fakeClient();
    await handleGetEntityRanking(client, {
      report: "customer_sales", start_date: "2026-01-01", end_date: "2026-06-30", accounting_method: "Cash",
    });
    assert.deepEqual(seen.reportCustomerSales, {
      start_date: "2026-01-01", end_date: "2026-06-30", accounting_method: "Cash",
    });
  });

  it("ranks with share, cumulative share and an all-others line", async () => {
    const { client } = fakeClient();
    const t = text(await handleGetEntityRanking(client, { report: "customer_sales", top: 2 }));
    assert.match(t, /^Customers ranked by sales/);
    assert.match(t, /Basis: Accrual/);
    assert.match(t, /Total 900\.00 across 5 customer\(s\)/);
    assert.match(t, /1\. Summit Goods\s+500\.00\s+55\.6%\s+55\.6%/);
    assert.match(t, /2\. Acme Supply Co\s+200\.00\s+22\.2%\s+77\.8%/);
    assert.match(t, /All others \(3\)\s+200\.00\s+22\.2%/);
    assert.match(t, /call again with offset=2\./);
    assert.match(t, /1 customer\(s\) net negative/);
    assert.doesNotMatch(t, /Warning/);
  });

  it("continues cumulative share from the previous page", async () => {
    const { client } = fakeClient();
    const t = text(await handleGetEntityRanking(client, { report: "customer_sales", top: 1, offset: 1 }));
    assert.match(t, /2\. Acme Supply Co\s+200\.00\s+22\.2%\s+77\.8%/);
  });

  it("rolls sub-customers up when asked", async () => {
    const { client } = fakeClient();
    const t = text(await handleGetEntityRanking(client, { report: "customer_sales", roll_up: true }));
    assert.match(t, /2\. Northwind Trading\s+250\.00/);
    assert.doesNotMatch(t, /Harbor Job/);
  });

  it("runs the vendor report", async () => {
    const { client, seen } = fakeClient();
    const t = text(await handleGetEntityRanking(client, { report: "vendor_expenses", date_macro: "Last Month" }));
    assert.deepEqual(seen.reportVendorExpenses, { date_macro: "Last Month" });
    assert.match(t, /^Vendors ranked by expenses/);
  });

  it("surfaces a reconciliation failure", async () => {
    const bad = JSON.parse(JSON.stringify(CUSTOMER_SALES));
    bad.Rows.Row[4].Summary.ColData[1].value = "950.00";
    const { client } = fakeClient(bad);
    assert.match(text(await handleGetEntityRanking(client, { report: "customer_sales" })), /Warning: Rows do not add up/);
  });

  it("withholds the payload unless include_raw", async () => {
    const { client } = fakeClient();
    assert.equal((await handleGetEntityRanking(client, { report: "customer_sales" })).content.length, 1);
    const raw = await handleGetEntityRanking(client, { report: "customer_sales", include_raw: true });
    const data = JSON.parse(raw.content[1].text);
    assert.equal(data.totalCents, 90000);
    assert.equal(data.entities.length, 5);
  });

  for (const [args, pattern] of [
    [{}, /Invalid report ""/],
    [{ report: "item_sales" }, /Invalid report "item_sales"/],
    [{ report: "customer_sales", accounting_method: "cash basis" }, /Invalid accounting_method/],
    [{ report: "customer_sales", start_date: "2026-1-1" }, /Invalid start_date/],
    [{ report: "customer_sales", top: 0 }, /Invalid top/],
    [{ report: "customer_sales", date_macro: "Last Month&x=1" }, /report criteria may contain only/],
  ] as Array<[Record<string, unknown>, RegExp]>) {
    it(`rejects ${JSON.stringify(args)}`, async () => {
      const { client, seen } = fakeClient();
      assert.match(
        await reject(() => handleGetEntityRanking(client, args as Parameters<typeof handleGetEntityRanking>[1])),
        pattern
      );
      assert.deepEqual(seen, {});
    });
  }
});
