// A/R and A/P aging, parsed rather than rendered.
//
// get_report prints an aging report as QBO lays it out: customers in
// alphabetical order, a string per bucket, cut off at a row cap. That answers
// "show me the aging" but not the questions an aging report is run for — who
// is most overdue, how much of the ledger is past due, which invoices are over
// 90 days — because answering them means adding, sorting and filtering
// hundreds of figures, which a model reading a table does unreliably and a
// truncated table cannot do at all. This module turns the payload into numbers
// so the tool can do that arithmetic in integer cents, and checks its own sum
// against the total row QBO printed.
//
// Bucket columns are read from the payload, never assumed: aging_period and
// num_periods change both how many there are and what they are called.

import { QBReport, QBReportRow } from "../types/index.js";
import {
  ReportColumn,
  collectEntityRows,
  parseReportCents,
  reportAsOf,
  reportColumns,
} from "./entity-rows.js";

export type AgingLedger = "receivables" | "payables";

// ── Summary report ──────────────────────────────────────────────────────────

export interface AgingRow {
  name: string;
  id?: string;
  /** Cents per bucket, in the report's own column order. */
  buckets: number[];
  totalCents: number;
  pastDueCents: number;
}

export interface AgingSummary {
  asOf?: string;
  bucketTitles: string[];
  /** Index into bucketTitles of the not-yet-due column, or null if none. */
  currentIndex: number | null;
  rows: AgingRow[];
  /** Totals over every entity row. */
  totals: { buckets: number[]; totalCents: number; pastDueCents: number };
  /** The report's own total row, as printed — null when it sent none. */
  reported: { buckets: number[]; totalCents: number } | null;
  warnings: string[];
}

const isTotalColumn = (c: ReportColumn) => c.key === "total" || /^total$/i.test(c.title);
const isCurrentColumn = (c: ReportColumn) => c.key === "current" || /^current$/i.test(c.title);

export function parseAgingSummary(report: QBReport): AgingSummary {
  const warnings: string[] = [];
  // Columns[0] is the name column; value cell i sits under column i + 1.
  const valueColumns = reportColumns(report).slice(1);
  let totalIdx: number | null = null;
  valueColumns.forEach((c, i) => {
    if (isTotalColumn(c)) totalIdx = i;
  });
  const bucketIdx = valueColumns.map((_, i) => i).filter(i => i !== totalIdx);
  const bucketTitles = bucketIdx.map(i => valueColumns[i].title || `Column ${i + 1}`);

  let currentIndex: number | null = bucketIdx.findIndex(i => isCurrentColumn(valueColumns[i]));
  if (currentIndex < 0) {
    const loose = bucketTitles.findIndex(t => /current/i.test(t));
    currentIndex = loose >= 0 ? loose : null;
    if (currentIndex === null && bucketTitles.length > 0) {
      warnings.push(
        `No "Current" column in this report; every bucket is counted as past due.`
      );
    }
  }

  const unparsed: string[] = [];
  const cents = (value: string | undefined, where: string) => {
    const parsed = parseReportCents(value);
    if (parsed === null) {
      unparsed.push(`${where}: "${value}"`);
      return 0;
    }
    return parsed;
  };

  const { entities, grandTotal } = collectEntityRows(report);
  const mismatchedRows: string[] = [];
  const rows: AgingRow[] = entities.map(e => {
    const buckets = bucketIdx.map(i => cents(e.cells[i]?.value, e.name));
    const bucketSum = buckets.reduce((a, b) => a + b, 0);
    let totalCents = bucketSum;
    if (totalIdx !== null) {
      totalCents = cents(e.cells[totalIdx]?.value, e.name);
      if (totalCents !== bucketSum) mismatchedRows.push(e.name);
    }
    const pastDueCents = buckets.reduce((sum, b, i) => (i === currentIndex ? sum : sum + b), 0);
    return { name: e.name, id: e.id, buckets, totalCents, pastDueCents };
  });

  const totals = {
    buckets: bucketIdx.map((_, b) => rows.reduce((s, r) => s + r.buckets[b], 0)),
    totalCents: rows.reduce((s, r) => s + r.totalCents, 0),
    pastDueCents: rows.reduce((s, r) => s + r.pastDueCents, 0),
  };

  let reported: AgingSummary["reported"] = null;
  if (grandTotal) {
    reported = {
      buckets: bucketIdx.map(i => cents(grandTotal[i]?.value, "total row")),
      totalCents:
        totalIdx !== null
          ? cents(grandTotal[totalIdx]?.value, "total row")
          : bucketIdx.reduce((s, i) => s + (parseReportCents(grandTotal[i]?.value) ?? 0), 0),
    };
    const off = bucketTitles.filter((_, b) => reported!.buckets[b] !== totals.buckets[b]);
    if (reported.totalCents !== totals.totalCents) off.push("Total");
    if (off.length > 0) {
      warnings.push(
        `Rows do not add up to the report's own total row (${off.join(", ")}). ` +
          `The totals shown are the sum of the rows; check the report in QuickBooks.`
      );
    }
  } else if (rows.length > 0) {
    warnings.push("The report carried no total row, so the sum of the rows could not be checked against it.");
  }

  if (mismatchedRows.length > 0) {
    warnings.push(
      `${mismatchedRows.length} row(s) whose buckets do not sum to their Total column ` +
        `(first: ${mismatchedRows[0]}).`
    );
  }
  if (unparsed.length > 0) {
    warnings.push(`${unparsed.length} cell(s) were not numbers and were read as zero (first: ${unparsed[0]}).`);
  }

  return {
    asOf: reportAsOf(report),
    bucketTitles,
    currentIndex,
    rows,
    totals,
    reported,
    warnings,
  };
}

export type AgingSort = "overdue" | "balance" | "name";

/**
 * "Most overdue" is decided oldest bucket first: whoever owes most in the
 * oldest bucket leads, ties fall to the next-oldest, and so on down to the
 * total. A single past-due figure would rank 1,000 a week late above 900 a
 * year late, which is not what anyone chasing a ledger means by overdue.
 */
export function sortAgingRows(rows: AgingRow[], sort: AgingSort, currentIndex: number | null): AgingRow[] {
  const byName = (a: AgingRow, b: AgingRow) => a.name.localeCompare(b.name);
  const copy = [...rows];
  if (sort === "name") return copy.sort(byName);
  if (sort === "balance") return copy.sort((a, b) => b.totalCents - a.totalCents || byName(a, b));
  return copy.sort((a, b) => {
    for (let i = a.buckets.length - 1; i >= 0; i--) {
      if (i === currentIndex) continue;
      const d = (b.buckets[i] ?? 0) - (a.buckets[i] ?? 0);
      if (d !== 0) return d;
    }
    return b.totalCents - a.totalCents || byName(a, b);
  });
}

// ── Detail report ───────────────────────────────────────────────────────────

export interface AgingTxn {
  date: string;
  type: string;
  txnId?: string;
  docNumber: string;
  entity: string;
  entityId?: string;
  dueDate: string;
  amountCents: number;
  openCents: number;
  /** The bucket section QBO filed it under, e.g. "31 - 60 days past due". */
  bucket: string;
  /** Days past due at the as-of date; negative when not yet due; null without a due date. */
  daysPastDue: number | null;
}

export interface AgingDetail {
  asOf?: string;
  txns: AgingTxn[];
  /** Open balance per bucket section, as summed from the rows. */
  bucketTotals: Array<{ bucket: string; openCents: number }>;
  totalOpenCents: number;
  reportedOpenCents: number | null;
  warnings: string[];
}

// ColKeys QBO sends on the detail aging reports, with title fallbacks for a
// payload that omits MetaData. Both the A/R and A/P spellings are listed.
const DETAIL_COLUMNS: Record<string, { keys: string[]; titles: RegExp }> = {
  date: { keys: ["tx_date"], titles: /^date$/i },
  type: { keys: ["txn_type"], titles: /^transaction type$|^type$/i },
  doc: { keys: ["doc_num"], titles: /^num$|^no\.?$/i },
  entity: { keys: ["cust_name", "vend_name", "name"], titles: /^customer$|^vendor$|^name$/i },
  due: { keys: ["due_date"], titles: /^due date$/i },
  amount: { keys: ["subt_neg_amount", "subt_amount", "amount"], titles: /^amount$/i },
  open: { keys: ["subt_neg_open_bal", "subt_open_bal", "open_bal"], titles: /^open bal/i },
};

function locateColumns(columns: ReportColumn[]): Record<string, number> {
  const found: Record<string, number> = {};
  for (const [field, spec] of Object.entries(DETAIL_COLUMNS)) {
    let idx = columns.findIndex(c => spec.keys.includes(c.key));
    if (idx < 0) idx = columns.findIndex(c => spec.titles.test(c.title));
    if (idx >= 0) found[field] = idx;
  }
  return found;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whole days from `from` to `to`, both YYYY-MM-DD; null if either is not a date. */
export function daysBetween(from: string, to: string): number | null {
  const a = DATE.exec(from);
  const b = DATE.exec(to);
  if (!a || !b) return null;
  const ms = Date.UTC(+b[1], +b[2] - 1, +b[3]) - Date.UTC(+a[1], +a[2] - 1, +a[3]);
  return Math.round(ms / 86_400_000);
}

/**
 * @param agedAsOf the date days-past-due is measured from. The caller knows it
 *   better than the payload does: with aging_method "Current" QBO ages to today
 *   whatever report_date says.
 */
export function parseAgingDetail(report: QBReport, agedAsOf?: string): AgingDetail {
  const warnings: string[] = [];
  const columns = reportColumns(report);
  const col = locateColumns(columns);
  const asOf = agedAsOf ?? reportAsOf(report);

  if (col.open === undefined) {
    warnings.push("No Open Balance column found in this report; open amounts are read as zero.");
  }
  if (col.due === undefined) {
    warnings.push("No Due Date column found in this report; days past due cannot be computed.");
  }

  const unparsed: string[] = [];
  const cents = (value: string | undefined) => {
    const parsed = parseReportCents(value);
    if (parsed === null) {
      unparsed.push(String(value));
      return 0;
    }
    return parsed;
  };

  const txns: AgingTxn[] = [];
  const bucketTotals: AgingDetail["bucketTotals"] = [];
  let reportedOpenCents: number | null = null;
  const sectionMismatches: string[] = [];

  const cell = (cols: QBReportRow["ColData"], field: string) =>
    col[field] === undefined ? undefined : cols?.[col[field]];

  const walk = (rows: QBReportRow[], bucket: string, depth: number) => {
    for (const row of rows) {
      const nested = row.Rows?.Row;
      if (row.group === "GrandTotal" || (depth === 0 && !row.ColData && !nested?.length && row.Summary)) {
        const open = cell(row.Summary?.ColData ?? row.ColData, "open")?.value;
        reportedOpenCents = parseReportCents(open) ?? null;
        continue;
      }
      if (nested && nested.length > 0) {
        const label = (row.Header?.ColData?.[0]?.value ?? "").trim() || bucket;
        const before = txns.reduce((s, t) => s + t.openCents, 0);
        walk(nested, label, depth + 1);
        const sum = txns.reduce((s, t) => s + t.openCents, 0) - before;
        if (depth === 0) bucketTotals.push({ bucket: label, openCents: sum });
        const printed = parseReportCents(cell(row.Summary?.ColData, "open")?.value);
        if (row.Summary && printed !== null && printed !== sum) sectionMismatches.push(label);
        continue;
      }
      const cols = row.ColData;
      if (!cols || cols.every(c => !c.value)) continue;
      const typeCell = cell(cols, "type");
      const entityCell = cell(cols, "entity");
      const dueDate = (cell(cols, "due")?.value ?? "").trim();
      const days = asOf && dueDate ? daysBetween(dueDate, asOf) : null;
      txns.push({
        date: (cell(cols, "date")?.value ?? "").trim(),
        type: (typeCell?.value ?? "").trim(),
        txnId: typeCell?.id,
        docNumber: (cell(cols, "doc")?.value ?? "").trim(),
        entity: (entityCell?.value ?? "").trim() || "(no name)",
        entityId: entityCell?.id,
        dueDate,
        amountCents: cents(cell(cols, "amount")?.value),
        openCents: cents(cell(cols, "open")?.value),
        bucket,
        daysPastDue: days,
      });
    }
  };
  walk(report.Rows?.Row ?? [], "", 0);

  const totalOpenCents = txns.reduce((s, t) => s + t.openCents, 0);
  if (reportedOpenCents !== null && reportedOpenCents !== totalOpenCents) {
    warnings.push(
      `Transactions do not add up to the report's own total open balance. ` +
        `The totals shown are the sum of the rows; check the report in QuickBooks.`
    );
  } else if (reportedOpenCents === null && txns.length > 0) {
    warnings.push("The report carried no total row, so the sum of the rows could not be checked against it.");
  }
  if (sectionMismatches.length > 0) {
    warnings.push(`Section subtotals that do not match their rows: ${sectionMismatches.join(", ")}.`);
  }
  if (unparsed.length > 0) {
    warnings.push(`${unparsed.length} amount(s) were not numbers and were read as zero (first: "${unparsed[0]}").`);
  }

  return { asOf, txns, bucketTotals, totalOpenCents, reportedOpenCents, warnings };
}

export interface AgingEntityGroup {
  entity: string;
  entityId?: string;
  openCents: number;
  /** Oldest item's days past due; null when none of its items has a due date. */
  maxDaysPastDue: number | null;
  txns: AgingTxn[];
}

/** Group by customer/vendor, most overdue first, and each group's items oldest first. */
export function groupAgingTxns(txns: AgingTxn[]): AgingEntityGroup[] {
  const groups = new Map<string, AgingEntityGroup>();
  for (const t of txns) {
    const key = t.entityId ? `id:${t.entityId}` : `name:${t.entity}`;
    let g = groups.get(key);
    if (!g) {
      g = { entity: t.entity, entityId: t.entityId, openCents: 0, maxDaysPastDue: null, txns: [] };
      groups.set(key, g);
    }
    g.txns.push(t);
    g.openCents += t.openCents;
    if (t.daysPastDue !== null && (g.maxDaysPastDue === null || t.daysPastDue > g.maxDaysPastDue)) {
      g.maxDaysPastDue = t.daysPastDue;
    }
  }
  const age = (d: number | null) => (d === null ? -Infinity : d);
  const list = [...groups.values()];
  for (const g of list) {
    g.txns.sort((a, b) => age(b.daysPastDue) - age(a.daysPastDue) || b.openCents - a.openCents);
  }
  return list.sort(
    (a, b) =>
      age(b.maxDaysPastDue) - age(a.maxDaysPastDue) ||
      b.openCents - a.openCents ||
      a.entity.localeCompare(b.entity)
  );
}
