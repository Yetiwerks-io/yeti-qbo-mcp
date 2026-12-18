import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { handleGetAging } from "../../src/tools/handlers/aging.js";
import { setOutputMode } from "../../src/utils/output.js";
import { clearLookupCache } from "../../src/client/cache.js";
import { AP_DETAIL, AR_SUMMARY } from "../reports/aging-fixtures.js";

before(() => setOutputMode("http"));

type Callback<T> = (err: unknown, result: T) => void;

// Records the criteria each report method received, so the tests can pin the
// query QBO would have been sent.
function fakeClient(report: unknown = AR_SUMMARY) {
  const seen: Record<string, Record<string, string>> = {};
  const stub = (method: string) => (options: Record<string, string>, cb: Callback<unknown>) => {
    seen[method] = options;
    cb(null, report);
  };
  const client = {
    reportAgedReceivables: stub("reportAgedReceivables"),
    reportAgedReceivableDetail: stub("reportAgedReceivableDetail"),
    reportAgedPayables: stub("reportAgedPayables"),
    reportAgedPayableDetail: stub("reportAgedPayableDetail"),
    findCustomers: (_c: unknown, cb: Callback<unknown>) =>
      cb(null, { QueryResponse: { Customer: [{ Id: "14", DisplayName: "Summit Goods", Active: true }] } }),
    findVendors: (_c: unknown, cb: Callback<unknown>) =>
      cb(null, { QueryResponse: { Vendor: [{ Id: "32", DisplayName: "Northwind Trading", Active: true }] } }),
    findDepartments: (_c: unknown, cb: Callback<unknown>) =>
      cb(null, { QueryResponse: { Department: [{ Id: "3", Name: "North", FullyQualifiedName: "North", Active: true }] } }),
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
const tableNames = (t: string, names: string[]) =>
  t.split("\n").map(l => names.find(n => l.startsWith(n))).filter(Boolean);

describe("handleGetAging — summary", () => {
  it("runs the receivables summary with the aging criteria QBO takes", async () => {
    const { client, seen } = fakeClient();
    await handleGetAging(client, {
      ledger: "receivables", report_date: "2026-06-30", aging_method: "Current",
      aging_period: 15, num_periods: 6, past_due: 10,
    });
    assert.deepEqual(seen.reportAgedReceivables, {
      report_date: "2026-06-30", aging_method: "Current", aging_period: "15", num_periods: "6", past_due: "10",
    });
  });

  it("prints bucket totals with share, total past due, and rows most overdue first", async () => {
    const { client } = fakeClient();
    const t = text(await handleGetAging(client, { ledger: "receivables" }));
    assert.match(t, /^A\/R Aging Summary/);
    assert.match(t, /As of: 2026-06-30/);
    assert.match(t, /Current 150\.00 \(10\.7%\) \| 1 - 30 200\.00 \(14\.3%\) \| 31 - 60 400\.00 \(28\.6%\)/);
    assert.match(t, /Total 1,400\.00 \| Past due 1,250\.00 \(89\.3%\)/);
    assert.match(t, /Customers with a balance: 5 \(4 past due\)/);
    const names = ["Northwind Trading:Harbor Job", "Valley Outfitters", "Summit Goods", "Northwind Trading", "Acme Supply Co"];
    assert.deepEqual(tableNames(t, names), names);
    assert.doesNotMatch(t, /Warning/);
  });

  it("filters by min_balance and only_past_due, keeping the ledger totals whole", async () => {
    const { client } = fakeClient();
    const t = text(await handleGetAging(client, { ledger: "receivables", min_balance: 300, only_past_due: true, sort: "balance" }));
    assert.match(t, /Total 1,400\.00/);
    assert.match(t, /Selected: 3 customer\(s\), total 1,100\.00, past due 1,050\.00 \(78\.6% of the ledger\)/);
    assert.deepEqual(
      tableNames(t, ["Summit Goods", "Valley Outfitters", "Northwind Trading:Harbor Job", "Acme Supply Co"]),
      ["Summit Goods", "Valley Outfitters", "Northwind Trading:Harbor Job"]
    );
  });

  it("windows the rows with a continuation offset and totals over everything", async () => {
    const { client } = fakeClient();
    const first = text(await handleGetAging(client, { ledger: "receivables", limit: 2 }));
    assert.match(first, /Showing 1-2 of 5 \(sorted by overdue\)/);
    assert.match(first, /call again with offset=2\./);
    assert.doesNotMatch(first, /file below/);
    assert.match(first, /Total 1,400\.00/);
    const last = text(await handleGetAging(client, { ledger: "receivables", limit: 2, offset: 4 }));
    assert.match(last, /Showing 5-5 of 5/);
    assert.doesNotMatch(last, /offset=/);
  });

  it("resolves a customer name to its id for QBO", async () => {
    clearLookupCache();
    const { client, seen } = fakeClient();
    const t = text(await handleGetAging(client, { ledger: "receivables", customer: "Summit Goods" }));
    assert.equal(seen.reportAgedReceivables.customer, "14");
    assert.match(t, /Filters: customer Summit Goods/);
  });

  it("surfaces a reconciliation failure as a warning", async () => {
    const bad = JSON.parse(JSON.stringify(AR_SUMMARY));
    bad.Rows.Row[4].Summary.ColData[1].value = "999.00";
    const { client } = fakeClient(bad);
    const t = text(await handleGetAging(client, { ledger: "receivables" }));
    assert.match(t, /Warning: Rows do not add up to the report's own total row \(Current\)/);
  });

  it("withholds the payload unless include_raw, then sends rows in cents plus the report", async () => {
    const { client } = fakeClient();
    assert.equal((await handleGetAging(client, { ledger: "receivables" })).content.length, 1);
    const raw = await handleGetAging(client, { ledger: "receivables", include_raw: true });
    assert.equal(raw.content.length, 2);
    const data = JSON.parse(raw.content[1].text);
    assert.equal(data.totals.totalCents, 140000);
    assert.deepEqual(data.totals.bucketPercent, ["10.7%", "14.3%", "28.6%", "25.0%", "21.4%"]);
    assert.equal(data.rows[0].pastDueCents, 30000);
    assert.equal(data.raw.Header.ReportName, "AgedReceivables");
  });

  it("names the file in stdio mode, where every row is written", async () => {
    setOutputMode("stdio");
    try {
      const { client } = fakeClient();
      const t = text(await handleGetAging(client, { ledger: "receivables", limit: 1 }));
      assert.match(t, /offset=1\. Every row is also in the file below\./);
      assert.match(t, /Full data: \//);
    } finally {
      setOutputMode("http");
    }
  });
});

describe("handleGetAging — detail", () => {
  it("runs the payables detail and groups open bills by vendor, most overdue first", async () => {
    const { client, seen } = fakeClient(AP_DETAIL);
    const t = text(await handleGetAging(client, { ledger: "payables", detail: true, report_date: "2026-06-30" }));
    assert.deepEqual(seen.reportAgedPayableDetail, { report_date: "2026-06-30" });
    assert.match(t, /^A\/P Aging Detail/);
    assert.match(t, /Total open 750\.00 across 4 item\(s\) \| Past due 650\.00 \(86\.7%\)/);
    assert.match(t, /By bucket: Current 100\.00 \(13\.3%\) \| 1 - 30 days past due 250\.00/);
    const northwind = t.indexOf("Northwind Trading — open 600.00, 2 item(s), oldest 119 days past due");
    const acme = t.indexOf("Acme Supply Co — open 150.00, 2 item(s), oldest 6 days past due");
    assert.ok(northwind > 0 && acme > northwind);
    assert.match(t, /2026-02-01\s+Bill\s+B-4\s+2026-03-03\s+119\s+400\.00\s+400\.00/);
    assert.match(t, /2026-06-20\s+Bill\s+B-1\s+2026-07-20\s+not due\s+100\.00\s+100\.00/);
  });

  it("counts an item with no due date as past due by the bucket QBO filed it in", async () => {
    const withCredit = JSON.parse(JSON.stringify(AP_DETAIL));
    withCredit.Rows.Row[2].Rows.Row.push({
      type: "Data",
      ColData: [
        { value: "2026-02-10" }, { value: "Vendor Credit", id: "205" }, { value: "" },
        { value: "Northwind Trading", id: "32" }, { value: "" }, { value: "-100.00" }, { value: "-100.00" },
      ],
    });
    withCredit.Rows.Row[2].Summary.ColData[6].value = "300.00";
    withCredit.Rows.Row[3].Summary.ColData[6].value = "650.00";
    const { client } = fakeClient(withCredit);
    const t = text(await handleGetAging(client, { ledger: "payables", detail: true }));
    assert.match(t, /Total open 650\.00 across 5 item\(s\) \| Past due 550\.00/);
    assert.doesNotMatch(t, /Warning/);
  });

  it("keeps items at least min_days_overdue past due", async () => {
    const { client } = fakeClient(AP_DETAIL);
    const t = text(await handleGetAging(client, { ledger: "payables", detail: true, min_days_overdue: 10 }));
    assert.match(t, /Selected: 2 item\(s\) for 1 vendor\(s\), open 600\.00 \(80\.0% of the ledger\)/);
    assert.doesNotMatch(t, /Acme Supply Co/);
  });

  it("marks a vendor split across a page boundary as continued", async () => {
    const { client } = fakeClient(AP_DETAIL);
    const t = text(await handleGetAging(client, { ledger: "payables", detail: true, offset: 1, limit: 2 }));
    assert.match(t, /Northwind Trading \(continued\)/);
    assert.match(t, /Showing items 2-3 of 4\./);
    assert.match(t, /offset=3/);
  });

  it("resolves a vendor for the payables ledger", async () => {
    clearLookupCache();
    const { client, seen } = fakeClient(AP_DETAIL);
    await handleGetAging(client, { ledger: "ap", detail: true, vendor: "Northwind Trading", department: "North" });
    assert.deepEqual(seen.reportAgedPayableDetail, { vendor: "32", department: "3" });
  });
});

describe("handleGetAging — inputs nothing else validates", () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{}, /Invalid ledger ""/],
    [{ ledger: "sideways" }, /Invalid ledger "sideways"/],
    [{ ledger: "payables", customer: "Summit Goods" }, /use vendor for payables/],
    [{ ledger: "receivables", vendor: "Northwind Trading" }, /use customer for receivables/],
    [{ ledger: "receivables", report_date: "06/30/2026" }, /Invalid report_date/],
    [{ ledger: "receivables", aging_method: "Due_Date" }, /Invalid aging_method/],
    [{ ledger: "receivables", sort: "age" }, /Invalid sort/],
    [{ ledger: "receivables", min_days_overdue: 30 }, /set detail: true/],
    [{ ledger: "receivables", detail: true, sort: "balance" }, /sort applies to the summary/],
    [{ ledger: "receivables", aging_period: 0 }, /Invalid aging_period/],
    [{ ledger: "receivables", num_periods: 2.5 }, /Invalid num_periods/],
    [{ ledger: "receivables", limit: 0 }, /Invalid limit/],
    [{ ledger: "receivables", offset: -1 }, /Invalid offset/],
    [{ ledger: "receivables", min_balance: "lots" }, /Invalid min_balance/],
  ];
  for (const [args, pattern] of cases) {
    it(`rejects ${JSON.stringify(args)}`, async () => {
      const { client, seen } = fakeClient();
      const message = await reject(() => handleGetAging(client, args as Parameters<typeof handleGetAging>[1]));
      assert.match(message, pattern);
      assert.deepEqual(seen, {}, "no report is run for a rejected call");
    });
  }
});
