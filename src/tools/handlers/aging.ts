// Handler for get_aging — A/R and A/P aging with the arithmetic done.
//
// The same four reports are reachable through get_report, which prints them as
// QBO lays them out. This tool parses them instead (src/reports/aging.ts) so it
// can answer what an aging is run for: totals and share per bucket, total past
// due, entities ranked by how overdue they are, filters, and on the detail
// report each open item's days past due.

import QuickBooks from "node-quickbooks";
import {
  promisify,
  resolveCustomer,
  resolveDepartmentId,
  resolveVendor,
  withRetry,
} from "../../client/index.js";
import { isHttpMode, outputReport, toCents } from "../../utils/index.js";
import {
  AgingLedger,
  AgingRow,
  AgingSort,
  AgingTxn,
  groupAgingTxns,
  money,
  parseAgingDetail,
  parseAgingSummary,
  percentOf,
  renderColumns,
  sortAgingRows,
} from "../../reports/index.js";
import { QBReport } from "../../types/index.js";
import { criterion } from "./report.js";

// Rows printed in the summary text before the continuation hint. The text is
// what reaches the model in both transports, so it is bounded in both; stdio
// also writes every row to the file.
const SUMMARY_DEFAULT_LIMIT = 50;
const DETAIL_DEFAULT_LIMIT = 100;
const LIMIT_CEILING = 1000;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

interface AgingArgs {
  ledger?: string;
  detail?: boolean;
  report_date?: string;
  aging_method?: string;
  aging_period?: number;
  num_periods?: number;
  past_due?: number;
  customer?: string;
  vendor?: string;
  department?: string;
  min_balance?: number;
  only_past_due?: boolean;
  min_days_overdue?: number;
  sort?: string;
  offset?: number;
  limit?: number;
  include_raw?: boolean;
}

function positiveInt(name: string, value: unknown, min: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`Invalid ${name} "${value}" — expected an integer of at least ${min}.`);
  }
  return n;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function handleGetAging(
  client: QuickBooks,
  args: AgingArgs
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const {
    ledger: ledgerArg, detail = false, report_date, aging_method, aging_period, num_periods,
    past_due, customer, vendor, department, min_balance, only_past_due = false,
    min_days_overdue, sort: sortArg, offset: offsetArg, limit: limitArg, include_raw = false,
  } = args;

  // validateToolArguments checks keys, not enums or types, so all of it is here.
  const ledgerKey = (ledgerArg ?? "").trim().toLowerCase();
  const ledger: AgingLedger | undefined =
    ledgerKey === "receivables" || ledgerKey === "ar" ? "receivables"
    : ledgerKey === "payables" || ledgerKey === "ap" ? "payables"
    : undefined;
  if (!ledger) {
    throw new Error(`Invalid ledger "${ledgerArg ?? ""}" — expected "receivables" or "payables".`);
  }
  const ar = ledger === "receivables";
  const party = ar ? "Customer" : "Vendor";

  if (customer && !ar) throw new Error(`customer filters the receivables aging — use vendor for payables.`);
  if (vendor && ar) throw new Error(`vendor filters the payables aging — use customer for receivables.`);
  if (report_date !== undefined && !DATE.test(report_date)) {
    throw new Error(`Invalid report_date "${report_date}" — expected YYYY-MM-DD.`);
  }
  if (aging_method !== undefined && aging_method !== "Report_Date" && aging_method !== "Current") {
    throw new Error(`Invalid aging_method "${aging_method}" — expected "Report_Date" or "Current".`);
  }
  const sort = (sortArg ?? "overdue") as AgingSort;
  if (!["overdue", "balance", "name"].includes(sort)) {
    throw new Error(`Invalid sort "${sortArg}" — expected "overdue", "balance" or "name".`);
  }
  if (min_days_overdue !== undefined && !detail) {
    throw new Error(`min_days_overdue applies to the detail aging — set detail: true.`);
  }
  if (sortArg !== undefined && detail) {
    throw new Error(`sort applies to the summary aging; the detail aging is always grouped most overdue first.`);
  }
  let minBalanceCents: number | undefined;
  if (min_balance !== undefined) {
    const n = Number(min_balance);
    if (!Number.isFinite(n)) throw new Error(`Invalid min_balance "${min_balance}" — expected a number.`);
    minBalanceCents = toCents(n);
  }
  const minDays = min_days_overdue === undefined ? undefined : positiveInt("min_days_overdue", min_days_overdue, 0);
  const offset = offsetArg === undefined ? 0 : positiveInt("offset", offsetArg, 0);
  const limit = Math.min(
    limitArg === undefined ? (detail ? DETAIL_DEFAULT_LIMIT : SUMMARY_DEFAULT_LIMIT) : positiveInt("limit", limitArg, 1),
    LIMIT_CEILING
  );

  const options: Record<string, string> = {};
  if (report_date) options.report_date = report_date;
  if (aging_method) options.aging_method = aging_method;
  if (aging_period !== undefined) options.aging_period = String(positiveInt("aging_period", aging_period, 1));
  if (num_periods !== undefined) options.num_periods = String(positiveInt("num_periods", num_periods, 1));
  if (past_due !== undefined) options.past_due = String(positiveInt("past_due", past_due, 0));
  if (department) {
    options.department = criterion("department", await resolveDepartmentId(client, department));
  }
  let filteredTo: string | undefined;
  if (customer) {
    const ref = await resolveCustomer(client, customer);
    options.customer = ref.value;
    filteredTo = ref.name;
  }
  if (vendor) {
    const ref = await resolveVendor(client, vendor);
    options.vendor = ref.value;
    filteredTo = ref.name;
  }

  const method = ar
    ? detail ? "reportAgedReceivableDetail" : "reportAgedReceivables"
    : detail ? "reportAgedPayableDetail" : "reportAgedPayables";
  const report = (await withRetry(() =>
    promisify<unknown>((cb) => client[method](options, cb))
  )) as QBReport;

  const title = `${ar ? "A/R" : "A/P"} Aging ${detail ? "Detail" : "Summary"}`;
  const header: string[] = [title];
  const filters: string[] = [];
  if (filteredTo) filters.push(`${party.toLowerCase()} ${filteredTo}`);
  if (department) filters.push(`department ${department}`);
  if (minBalanceCents !== undefined) filters.push(`balance >= ${money(minBalanceCents)}`);
  if (only_past_due) filters.push("past due only");
  if (minDays !== undefined) filters.push(`${minDays}+ days past due`);
  if (past_due !== undefined) filters.push(`QuickBooks past_due=${past_due}`);

  // Over HTTP the only way past the window is another call; in stdio the file
  // below already holds every row.
  const more = (next: number, unit: string) =>
    `To fetch more: call again with offset=${next}.` +
    (isHttpMode() ? "" : ` Every ${unit} is also in the file below.`);

  if (!detail) {
    const parsed = parseAgingSummary(report);
    const asOf = parsed.asOf ?? report_date ?? today();
    header.push(`As of: ${asOf}${aging_method ? ` (aging method ${aging_method})` : ""}`);
    if (filters.length) header.push(`Filters: ${filters.join(", ")}`);

    const selected = sortAgingRows(
      parsed.rows.filter(
        r =>
          (minBalanceCents === undefined || r.totalCents >= minBalanceCents) &&
          (!only_past_due || r.pastDueCents > 0)
      ),
      sort,
      parsed.currentIndex
    );
    const { bucketTitles, totals } = parsed;

    const lines = [...header, ""];
    const bucketLine = bucketTitles
      .map((t, i) => `${t} ${money(totals.buckets[i])} (${percentOf(totals.buckets[i], totals.totalCents)})`)
      .join(" | ");
    lines.push(`Totals: ${bucketLine}`);
    lines.push(
      `Total ${money(totals.totalCents)} | Past due ${money(totals.pastDueCents)} ` +
        `(${percentOf(totals.pastDueCents, totals.totalCents)})`
    );
    const pastDueCount = parsed.rows.filter(r => r.pastDueCents > 0).length;
    lines.push(`${party}s with a balance: ${parsed.rows.length} (${pastDueCount} past due)`);

    if (selected.length !== parsed.rows.length) {
      const selTotal = selected.reduce((s, r) => s + r.totalCents, 0);
      const selPast = selected.reduce((s, r) => s + r.pastDueCents, 0);
      lines.push(
        `Selected: ${selected.length} ${party.toLowerCase()}(s), total ${money(selTotal)}, ` +
          `past due ${money(selPast)} (${percentOf(selTotal, totals.totalCents)} of the ledger)`
      );
    }

    const start = Math.min(offset, selected.length);
    const window = selected.slice(start, start + limit);
    const next = start + window.length;
    if (window.length > 0) {
      lines.push("");
      lines.push(
        ...renderColumns(
          [party, ...bucketTitles, "Total", "Past due"],
          window.map((r: AgingRow) => [
            r.name,
            ...r.buckets.map(b => (b === 0 ? "" : money(b))),
            money(r.totalCents),
            r.pastDueCents === 0 ? "" : money(r.pastDueCents),
          ])
        )
      );
    } else if (selected.length === 0) {
      lines.push("", parsed.rows.length === 0 ? "No open balances." : "No rows match the filters.");
    } else {
      lines.push("", `No rows at offset ${start} — the selection has ${selected.length}.`);
    }
    if (window.length > 0 && window.length < selected.length) {
      lines.push("", `Showing ${start + 1}-${next} of ${selected.length} (sorted by ${sort}).`);
      if (next < selected.length) lines.push(more(next, "row"));
    }
    if (parsed.warnings.length) lines.push("", ...parsed.warnings.map(w => `Warning: ${w}`));

    const data = {
      ledger,
      asOf,
      agingMethod: aging_method ?? "Report_Date",
      buckets: bucketTitles,
      totals: {
        bucketsCents: totals.buckets,
        totalCents: totals.totalCents,
        pastDueCents: totals.pastDueCents,
        bucketPercent: totals.buckets.map(b => percentOf(b, totals.totalCents)),
      },
      reportedTotals: parsed.reported,
      warnings: parsed.warnings,
      pagination: {
        offset: start,
        limit,
        returned: window.length,
        total: selected.length,
        ...(next < selected.length ? { nextOffset: next } : {}),
      },
      // stdio: the file is free, so it carries every selected row. HTTP only
      // sends this object when include_raw asks for it.
      rows: selected,
      raw: report,
    };
    return outputReport(`aging-${ledger}`, data, lines.join("\n"), { includeRaw: include_raw });
  }

  // ── Detail ────────────────────────────────────────────────────────────────
  // With aging_method "Current" QBO ages to today whatever report_date says.
  const agedTo = aging_method === "Current" ? today() : report_date;
  const parsed = parseAgingDetail(report, agedTo);
  const asOf = parsed.asOf ?? today();
  header.push(`As of: ${asOf}${aging_method ? ` (aging method ${aging_method})` : ""}`);
  if (filters.length) header.push(`Filters: ${filters.join(", ")}`);

  const keptTxns = parsed.txns.filter(t => {
    if (minDays !== undefined && (t.daysPastDue === null || t.daysPastDue < minDays)) return false;
    if (only_past_due && !isPastDue(t)) return false;
    return true;
  });
  const groups = groupAgingTxns(keptTxns).filter(
    g => minBalanceCents === undefined || g.openCents >= minBalanceCents
  );
  const ordered = groups.flatMap(g => g.txns);
  const selectedOpen = groups.reduce((s, g) => s + g.openCents, 0);
  const pastDueOpen = parsed.txns
    .filter(isPastDue)
    .reduce((s, t) => s + t.openCents, 0);

  const lines = [...header, ""];
  lines.push(
    `Total open ${money(parsed.totalOpenCents)} across ${parsed.txns.length} item(s) | ` +
      `Past due ${money(pastDueOpen)} (${percentOf(pastDueOpen, parsed.totalOpenCents)})`
  );
  if (parsed.bucketTotals.length) {
    lines.push(
      "By bucket: " +
        parsed.bucketTotals
          .map(b => `${b.bucket} ${money(b.openCents)} (${percentOf(b.openCents, parsed.totalOpenCents)})`)
          .join(" | ")
    );
  }
  if (ordered.length !== parsed.txns.length) {
    lines.push(
      `Selected: ${ordered.length} item(s) for ${groups.length} ${party.toLowerCase()}(s), ` +
        `open ${money(selectedOpen)} (${percentOf(selectedOpen, parsed.totalOpenCents)} of the ledger)`
    );
  }

  // Window on items in group order. A group split across pages repeats its
  // heading on the next page, marked as continued.
  const start = Math.min(offset, ordered.length);
  const window = ordered.slice(start, start + limit);
  const next = start + window.length;
  if (window.length > 0) {
    const inWindow = new Set(window);
    for (const g of groups) {
      const shown = g.txns.filter(t => inWindow.has(t));
      if (shown.length === 0) continue;
      const continued = shown[0] !== g.txns[0] ? " (continued)" : "";
      const oldest = g.maxDaysPastDue === null ? "" : `, oldest ${describeDays(g.maxDaysPastDue)}`;
      lines.push("", `${g.entity}${continued} — open ${money(g.openCents)}, ${g.txns.length} item(s)${oldest}`);
      lines.push(
        ...renderColumns(
          ["  Date", "Type", "Num", "Due", "Days past due", "Amount", "Open"],
          shown.map(t => [
            `  ${t.date}`,
            t.type,
            t.docNumber,
            t.dueDate,
            t.daysPastDue === null ? "" : t.daysPastDue > 0 ? String(t.daysPastDue) : "not due",
            money(t.amountCents),
            money(t.openCents),
          ])
        )
      );
    }
  } else if (ordered.length === 0) {
    lines.push("", parsed.txns.length === 0 ? "No open items." : "No items match the filters.");
  } else {
    lines.push("", `No items at offset ${start} — the selection has ${ordered.length}.`);
  }
  if (window.length > 0 && window.length < ordered.length) {
    lines.push("", `Showing items ${start + 1}-${next} of ${ordered.length}.`);
    if (next < ordered.length) lines.push(more(next, "item"));
  }
  if (parsed.warnings.length) lines.push("", ...parsed.warnings.map(w => `Warning: ${w}`));

  const data = {
    ledger,
    asOf,
    agingMethod: aging_method ?? "Report_Date",
    totals: {
      openCents: parsed.totalOpenCents,
      pastDueCents: pastDueOpen,
      byBucket: parsed.bucketTotals,
      selectedOpenCents: selectedOpen,
    },
    reportedOpenCents: parsed.reportedOpenCents,
    warnings: parsed.warnings,
    pagination: {
      offset: start,
      limit,
      returned: window.length,
      total: ordered.length,
      ...(next < ordered.length ? { nextOffset: next } : {}),
    },
    groups,
    raw: report,
  };
  return outputReport(`aging-${ledger}-detail`, data, lines.join("\n"), { includeRaw: include_raw });
}

// An item with no due date (an unapplied payment or credit, typically) has no
// days to count, so QBO's own bucket decides: anything outside Current is late.
function isPastDue(t: AgingTxn): boolean {
  if (t.daysPastDue !== null) return t.daysPastDue > 0;
  return t.bucket !== "" && !/^current$/i.test(t.bucket);
}

function describeDays(days: number): string {
  return days > 0 ? `${days} days past due` : "not yet due";
}
