import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  daysBetween,
  groupAgingTxns,
  parseAgingDetail,
  parseAgingSummary,
  parseRanking,
  parseReportCents,
  percentOf,
  sortAgingRows,
} from "../../src/reports/index.js";
import type { QBReport } from "../../src/types/index.js";
import { AP_DETAIL, AR_SUMMARY, CUSTOMER_SALES } from "./aging-fixtures.js";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe("parseReportCents", () => {
  it("reads report strings as exact cents", () => {
    assert.equal(parseReportCents("100.00"), 10000);
    assert.equal(parseReportCents("0.29"), 29); // 0.29 * 100 is 28.999… in floats
    assert.equal(parseReportCents("-50.5"), -5050);
    assert.equal(parseReportCents("1,234.56"), 123456);
    assert.equal(parseReportCents("(10.00)"), -1000);
    assert.equal(parseReportCents("7"), 700);
    assert.equal(parseReportCents("1.005"), 101);
  });

  it("reads a blank cell as zero and text as null", () => {
    assert.equal(parseReportCents(""), 0);
    assert.equal(parseReportCents(undefined), 0);
    assert.equal(parseReportCents("n/a"), null);
    assert.equal(parseReportCents("."), null);
  });
});

describe("percentOf", () => {
  it("rounds to one decimal and survives a zero total", () => {
    assert.equal(percentOf(1, 3), "33.3%");
    assert.equal(percentOf(2, 3), "66.7%");
    assert.equal(percentOf(5, 0), "—");
  });
});

describe("parseAgingSummary", () => {
  const parsed = parseAgingSummary(AR_SUMMARY as QBReport);

  it("takes the bucket titles from the payload and sets Total aside", () => {
    assert.deepEqual(parsed.bucketTitles, ["Current", "1 - 30", "31 - 60", "61 - 90", "91 and over"]);
    assert.equal(parsed.currentIndex, 0);
    assert.equal(parsed.asOf, "2026-06-30");
  });

  it("returns one row per customer, sub-customers named under their parent, subtotals skipped", () => {
    assert.deepEqual(parsed.rows.map(r => r.name), [
      "Acme Supply Co", "Northwind Trading", "Northwind Trading:Harbor Job", "Summit Goods", "Valley Outfitters",
    ]);
    const summit = parsed.rows.find(r => r.name === "Summit Goods")!;
    assert.deepEqual(summit.buckets, [5000, 0, 40000, 0, 0]);
    assert.equal(summit.totalCents, 45000);
    assert.equal(summit.pastDueCents, 40000);
    assert.equal(summit.id, "14");
  });

  it("totals the rows in cents and reconciles them with the report's total row", () => {
    assert.deepEqual(parsed.totals.buckets, [15000, 20000, 40000, 35000, 30000]);
    assert.equal(parsed.totals.totalCents, 140000);
    assert.equal(parsed.totals.pastDueCents, 125000);
    assert.deepEqual(parsed.reported, { buckets: [15000, 20000, 40000, 35000, 30000], totalCents: 140000 });
    assert.deepEqual(parsed.warnings, []);
  });

  it("warns when the rows do not add up to the total row", () => {
    const bad = clone(AR_SUMMARY);
    bad.Rows.Row[4].Summary!.ColData[6].value = "1500.00";
    const result = parseAgingSummary(bad as QBReport);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /do not add up to the report's own total row \(Total\)/);
  });

  it("warns when a row's buckets do not sum to its Total", () => {
    const bad = clone(AR_SUMMARY);
    bad.Rows.Row[0].ColData![6].value = "101.00";
    bad.Rows.Row[4].Summary!.ColData[6].value = "1401.00";
    const result = parseAgingSummary(bad as QBReport);
    assert.ok(result.warnings.some(w => /1 row\(s\) whose buckets do not sum.*Acme Supply Co/.test(w)));
  });

  it("follows the payload when the buckets are not the defaults", () => {
    const custom = {
      Header: { EndPeriod: "2026-06-30" },
      Columns: { Column: [{ ColTitle: "" }, { ColTitle: "Current" }, { ColTitle: "1 - 15" }, { ColTitle: "16 and over" }, { ColTitle: "Total" }] },
      Rows: {
        Row: [
          { ColData: [{ value: "Acme Supply Co" }, { value: "" }, { value: "10.00" }, { value: "20.00" }, { value: "30.00" }] },
          { group: "GrandTotal", Summary: { ColData: [{ value: "TOTAL" }, { value: "" }, { value: "10.00" }, { value: "20.00" }, { value: "30.00" }] } },
        ],
      },
    };
    const result = parseAgingSummary(custom as QBReport);
    assert.deepEqual(result.bucketTitles, ["Current", "1 - 15", "16 and over"]);
    assert.equal(result.totals.pastDueCents, 3000);
    assert.deepEqual(result.warnings, []);
  });

  it("handles a report with no open balances", () => {
    const empty = { Header: { EndPeriod: "2026-06-30" }, Columns: AR_SUMMARY.Columns, Rows: {} };
    const result = parseAgingSummary(empty as QBReport);
    assert.equal(result.rows.length, 0);
    assert.equal(result.totals.totalCents, 0);
    assert.deepEqual(result.warnings, []);
  });
});

describe("sortAgingRows", () => {
  const { rows, currentIndex } = parseAgingSummary(AR_SUMMARY as QBReport);

  it("puts the largest amount in the oldest bucket first", () => {
    assert.deepEqual(sortAgingRows(rows, "overdue", currentIndex).map(r => r.name), [
      "Northwind Trading:Harbor Job", // 91+
      "Valley Outfitters", // 61-90
      "Summit Goods", // 31-60
      "Northwind Trading", // 1-30
      "Acme Supply Co", // current only
    ]);
  });

  it("sorts by balance and by name", () => {
    assert.deepEqual(sortAgingRows(rows, "balance", currentIndex).map(r => r.totalCents), [45000, 35000, 30000, 20000, 10000]);
    assert.equal(sortAgingRows(rows, "name", currentIndex)[0].name, "Acme Supply Co");
  });
});

describe("parseAgingDetail", () => {
  const parsed = parseAgingDetail(AP_DETAIL as QBReport);

  it("reads each open item with its bucket and days past due", () => {
    assert.equal(parsed.txns.length, 4);
    const old = parsed.txns.find(t => t.docNumber === "B-4")!;
    assert.deepEqual(old, {
      date: "2026-02-01",
      type: "Bill",
      txnId: "204",
      docNumber: "B-4",
      entity: "Northwind Trading",
      entityId: "32",
      dueDate: "2026-03-03",
      amountCents: 40000,
      openCents: 40000,
      bucket: "91 or more days past due",
      daysPastDue: 119,
    });
    assert.equal(parsed.txns.find(t => t.docNumber === "B-1")!.daysPastDue, -20);
  });

  it("totals open balance per bucket and reconciles with the total row", () => {
    assert.equal(parsed.totalOpenCents, 75000);
    assert.equal(parsed.reportedOpenCents, 75000);
    assert.deepEqual(parsed.bucketTotals, [
      { bucket: "Current", openCents: 10000 },
      { bucket: "1 - 30 days past due", openCents: 25000 },
      { bucket: "91 or more days past due", openCents: 40000 },
    ]);
    assert.deepEqual(parsed.warnings, []);
  });

  it("measures days from the date it is given", () => {
    const later = parseAgingDetail(AP_DETAIL as QBReport, "2026-07-30");
    assert.equal(later.txns.find(t => t.docNumber === "B-1")!.daysPastDue, 10);
  });

  it("warns when items do not add up to the total row or a section subtotal", () => {
    const bad = clone(AP_DETAIL);
    (bad.Rows.Row[1] as { Rows: { Row: Array<{ ColData: Array<{ value: string }> }> } }).Rows.Row[0].ColData[6].value = "210.00";
    const result = parseAgingDetail(bad as QBReport);
    assert.ok(result.warnings.some(w => /total open balance/.test(w)));
    assert.ok(result.warnings.some(w => /1 - 30 days past due/.test(w)));
  });

  it("falls back to column titles when the payload has no ColKey metadata", () => {
    const bare = clone(AP_DETAIL);
    for (const c of bare.Columns.Column) delete (c as { MetaData?: unknown }).MetaData;
    const result = parseAgingDetail(bare as QBReport);
    assert.equal(result.totalOpenCents, 75000);
    assert.equal(result.txns[0].entity, "Acme Supply Co");
  });

  it("groups by vendor, most overdue first", () => {
    const groups = groupAgingTxns(parsed.txns);
    assert.deepEqual(groups.map(g => [g.entity, g.openCents, g.maxDaysPastDue]), [
      ["Northwind Trading", 60000, 119],
      ["Acme Supply Co", 15000, 6],
    ]);
    assert.deepEqual(groups[0].txns.map(t => t.docNumber), ["B-4", "B-2"]);
  });
});

describe("daysBetween", () => {
  it("counts calendar days across a month end and rejects non-dates", () => {
    assert.equal(daysBetween("2026-01-31", "2026-03-01"), 29);
    assert.equal(daysBetween("2026-03-01", "2026-03-01"), 0);
    assert.equal(daysBetween("", "2026-03-01"), null);
  });
});

describe("parseRanking", () => {
  it("ranks each customer and sub-customer by the Total column", () => {
    const r = parseRanking(CUSTOMER_SALES as QBReport);
    assert.deepEqual(r.entities.map(e => [e.name, e.amountCents]), [
      ["Summit Goods", 50000],
      ["Acme Supply Co", 20000],
      ["Northwind Trading:Harbor Job", 15000],
      ["Northwind Trading", 10000],
      ["Valley Outfitters", -5000],
    ]);
    assert.equal(r.totalCents, 90000);
    assert.equal(r.reportedTotalCents, 90000);
    assert.deepEqual(r.warnings, []);
  });

  it("rolls sub-customers into their parent when asked", () => {
    const r = parseRanking(CUSTOMER_SALES as QBReport, true);
    assert.deepEqual(r.entities.map(e => [e.name, e.amountCents]), [
      ["Summit Goods", 50000],
      ["Northwind Trading", 25000],
      ["Acme Supply Co", 20000],
      ["Valley Outfitters", -5000],
    ]);
    assert.equal(r.totalCents, 90000);
  });

  it("ranks on the Total column of a report summarized by period", () => {
    const monthly = {
      Columns: { Column: [{ ColTitle: "" }, { ColTitle: "Jan 2026" }, { ColTitle: "Feb 2026" }, { ColTitle: "Total" }] },
      Rows: {
        Row: [
          { ColData: [{ value: "Acme Supply Co" }, { value: "90.00" }, { value: "" }, { value: "90.00" }] },
          { ColData: [{ value: "Summit Goods" }, { value: "10.00" }, { value: "100.00" }, { value: "110.00" }] },
          { group: "GrandTotal", Summary: { ColData: [{ value: "TOTAL" }, { value: "100.00" }, { value: "100.00" }, { value: "200.00" }] } },
        ],
      },
    };
    const r = parseRanking(monthly as QBReport);
    assert.equal(r.column, "Total");
    assert.equal(r.entities[0].name, "Summit Goods");
    assert.deepEqual(r.warnings, []);
  });

  it("warns when the rows do not reconcile", () => {
    const bad = clone(CUSTOMER_SALES);
    bad.Rows.Row[4].Summary!.ColData[1].value = "901.00";
    assert.match(parseRanking(bad as QBReport).warnings[0], /do not add up/);
  });
});
