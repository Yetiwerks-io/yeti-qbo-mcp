// Shared parsing for the reports whose rows are customers or vendors — the
// aging reports and the sales/expense-by-entity summaries.
//
// The generic renderer (generic.ts) prints these as QBO laid them out, which is
// faithful but inert: alphabetical, string-valued, and cut off at a row cap. The
// dedicated tools need the figures as numbers so they can total, sort, filter
// and reconcile them, and that starts here.

import { QBReport, QBReportColData, QBReportRow } from "../types/index.js";
import { formatDollars } from "../utils/money.js";

/**
 * A report cell as integer cents. Blank is zero — QBO leaves an empty bucket
 * empty rather than printing 0.00. Returns null for text that is not a number
 * at all, so the caller can say so instead of silently counting it as zero.
 *
 * Parsed from the string rather than through parseFloat, which would put a
 * float between the payload and the cent: "0.29" * 100 is 28.999999999999996.
 */
export function parseReportCents(value: string | undefined): number | null {
  let s = (value ?? "").trim().replace(/[,$\s]/g, "");
  if (s === "") return 0;
  let negative = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  }
  const match = /^(\d*)(?:\.(\d*))?$/.exec(s);
  if (!match || (match[1] === "" && !match[2])) return null;
  const fraction = match[2] ?? "";
  let cents = Number(match[1] || "0") * 100 + Number(`${fraction}00`.slice(0, 2));
  if (fraction.length > 2 && Number(fraction[2]) >= 5) cents += 1;
  return negative ? -cents : cents;
}

/** Column descriptor read from the payload: its title and QBO's stable ColKey. */
export interface ReportColumn {
  title: string;
  key: string;
}

export function reportColumns(report: QBReport): ReportColumn[] {
  return (report.Columns?.Column ?? []).map(c => ({
    title: (c.ColTitle ?? "").trim(),
    key: (c.MetaData?.find(m => m.Name === "ColKey")?.Value ?? "").trim(),
  }));
}

/** One customer or vendor row. `cells` are the value cells, label excluded. */
export interface EntityRow {
  name: string;
  id?: string;
  /** Enclosing section labels — the parent customer of a sub-customer. */
  path: string[];
  cells: QBReportColData[];
}

/** A section's own subtotal row, for callers that roll sub-entities up. */
export interface EntitySection {
  name: string;
  id?: string;
  depth: number;
  cells: QBReportColData[];
}

export interface EntityRows {
  entities: EntityRow[];
  /** Top-level sections only (a parent customer with its jobs). */
  sections: EntitySection[];
  /** Value cells of the report's grand-total row, when it has one. */
  grandTotal?: QBReportColData[];
}

function isGrandTotal(row: QBReportRow, depth: number): boolean {
  if (row.group === "GrandTotal") return true;
  // A childless section at the top with only a Summary is how QBO sends a total
  // even when it leaves the group off.
  return depth === 0 && !row.ColData && !(row.Rows?.Row?.length) && !!row.Summary?.ColData;
}

/**
 * Walk the row tree and pull out every entity row. A sub-customer arrives as a
 * leaf inside a section headed by its parent; the parent's own transactions,
 * when it has any, are a leaf in the same section carrying the parent's name.
 * Section subtotals are not entities — counting them would double the parent.
 */
export function collectEntityRows(report: QBReport): EntityRows {
  const out: EntityRows = { entities: [], sections: [] };

  const walk = (rows: QBReportRow[], path: string[]) => {
    for (const row of rows) {
      const depth = path.length;
      if (isGrandTotal(row, depth)) {
        out.grandTotal = (row.Summary?.ColData ?? row.ColData ?? []).slice(1);
        continue;
      }
      const nested = row.Rows?.Row;
      if (nested && nested.length > 0) {
        const head = row.Header?.ColData?.[0];
        const label = (head?.value ?? "").trim();
        if (depth === 0 && row.Summary?.ColData) {
          out.sections.push({ name: label, id: head?.id, depth, cells: row.Summary.ColData.slice(1) });
        }
        if (row.ColData) pushLeaf(row.ColData, path);
        walk(nested, label ? [...path, label] : path);
        continue;
      }
      if (row.ColData) pushLeaf(row.ColData, path);
    }
  };

  const pushLeaf = (cols: QBReportColData[], path: string[]) => {
    const label = (cols[0]?.value ?? "").trim();
    if (!label && cols.slice(1).every(c => !c.value)) return;
    // The parent's own row repeats the section label; "Parent:Parent" would read
    // as a sub-customer of itself.
    const name =
      path.length === 0 ? label
      : label === path[path.length - 1] ? path.join(":")
      : [...path, label].join(":");
    out.entities.push({ name: name || "(no name)", id: cols[0]?.id, path, cells: cols.slice(1) });
  };

  walk(report.Rows?.Row ?? [], []);
  return out;
}

/** The as-of date a point-in-time report declares, if it declares one. */
export function reportAsOf(report: QBReport): string | undefined {
  const header = report.Header ?? {};
  const option = header.Option?.find(o => o.Name === "report_date")?.Value;
  return option || header.EndPeriod || undefined;
}

/** Share of a total as a one-decimal percentage, integer arithmetic until the end. */
export function percentOf(part: number, whole: number): string {
  if (whole === 0) return "—";
  return `${(Math.round((part * 1000) / whole) / 10).toFixed(1)}%`;
}

/** Thousands-separated dollars, for tables a person scans. */
export function money(cents: number): string {
  const plain = formatDollars(Math.abs(cents));
  const [whole, frac] = plain.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${cents < 0 ? "-" : ""}${grouped}.${frac}`;
}

/**
 * A plain aligned table: the first column left-aligned, the rest right-aligned.
 * Separate from generic.ts's renderer, which sizes itself to an unknown report;
 * here the columns are known and already formatted.
 */
export function renderColumns(headings: string[], rows: string[][]): string[] {
  const widths = headings.map((h, i) => Math.max(h.length, ...rows.map(r => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i])))
      .join("  ")
      .trimEnd();
  return [line(headings), ...rows.map(line)];
}
