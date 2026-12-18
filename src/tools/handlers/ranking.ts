// Handler for get_entity_ranking — customers ranked by sales, vendors by expense.
//
// Both reports are also in get_report's catalog, which prints them
// alphabetically and cuts off at a row cap. This ranks the Total column, so
// "top ten customers" and "how much of revenue is the top ten" are answered
// directly, with the remainder and the reconciliation to the report's own
// total shown rather than left to the reader.

import QuickBooks from "node-quickbooks";
import { promisify, resolveDepartmentId, withRetry } from "../../client/index.js";
import { isHttpMode, outputReport } from "../../utils/index.js";
import { money, parseRanking, percentOf, renderColumns } from "../../reports/index.js";
import { QBReport } from "../../types/index.js";
import { criterion } from "./report.js";

const RANKINGS = {
  customer_sales: { method: "reportCustomerSales", title: "Customers ranked by sales", party: "Customer" },
  vendor_expenses: { method: "reportVendorExpenses", title: "Vendors ranked by expenses", party: "Vendor" },
} as const;

const DEFAULT_TOP = 10;
const TOP_CEILING = 500;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function handleGetEntityRanking(
  client: QuickBooks,
  args: {
    report?: string;
    start_date?: string;
    end_date?: string;
    date_macro?: string;
    accounting_method?: string;
    department?: string;
    roll_up?: boolean;
    top?: number;
    offset?: number;
    include_raw?: boolean;
  }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const {
    report: reportArg, start_date, end_date, date_macro, accounting_method, department,
    roll_up = false, top: topArg, offset: offsetArg, include_raw = false,
  } = args;

  const key = (reportArg ?? "").trim().toLowerCase() as keyof typeof RANKINGS;
  const spec = RANKINGS[key];
  if (!spec) {
    throw new Error(`Invalid report "${reportArg ?? ""}" — expected "customer_sales" or "vendor_expenses".`);
  }
  for (const [name, value] of [["start_date", start_date], ["end_date", end_date]] as const) {
    if (value !== undefined && !DATE.test(value)) {
      throw new Error(`Invalid ${name} "${value}" — expected YYYY-MM-DD.`);
    }
  }
  if (accounting_method !== undefined && accounting_method !== "Accrual" && accounting_method !== "Cash") {
    throw new Error(`Invalid accounting_method "${accounting_method}" — expected "Accrual" or "Cash".`);
  }
  const int = (name: string, value: unknown, min: number) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min) {
      throw new Error(`Invalid ${name} "${value}" — expected an integer of at least ${min}.`);
    }
    return n;
  };
  const top = Math.min(topArg === undefined ? DEFAULT_TOP : int("top", topArg, 1), TOP_CEILING);
  const offset = offsetArg === undefined ? 0 : int("offset", offsetArg, 0);

  const options: Record<string, string> = {};
  if (start_date) options.start_date = start_date;
  if (end_date) options.end_date = end_date;
  if (date_macro) options.date_macro = criterion("date_macro", date_macro);
  if (accounting_method) options.accounting_method = accounting_method;
  if (department) {
    options.department = criterion("department", await resolveDepartmentId(client, department));
  }

  const report = (await withRetry(() =>
    promisify<unknown>((cb) => client[spec.method](options, cb))
  )) as QBReport;
  const ranking = parseRanking(report, roll_up);
  const { entities, totalCents } = ranking;

  const h = report.Header ?? {};
  const lines: string[] = [spec.title];
  if (h.StartPeriod && h.EndPeriod) lines.push(`Period: ${h.StartPeriod} to ${h.EndPeriod}`);
  lines.push(`Basis: ${h.ReportBasis ?? accounting_method ?? "Accrual"}`);
  if (department) lines.push(`Department: ${department}`);
  if (roll_up) lines.push("Sub-customers rolled up into their parent.");
  lines.push("");
  lines.push(`Total ${money(totalCents)} across ${entities.length} ${spec.party.toLowerCase()}(s)`);

  const start = Math.min(offset, entities.length);
  const window = entities.slice(start, start + top);
  const next = start + window.length;
  // Cumulative share counts everything ranked above the window too, so page two
  // continues where page one stopped instead of restarting at zero.
  let cumulative = entities.slice(0, start).reduce((s, e) => s + e.amountCents, 0);

  if (window.length > 0) {
    const rows = window.map((e, i) => {
      cumulative += e.amountCents;
      return [
        `${start + i + 1}. ${e.name}`,
        money(e.amountCents),
        percentOf(e.amountCents, totalCents),
        percentOf(cumulative, totalCents),
      ];
    });
    const below = entities.slice(next);
    if (below.length > 0) {
      const rest = below.reduce((s, e) => s + e.amountCents, 0);
      rows.push([`All others (${below.length})`, money(rest), percentOf(rest, totalCents), ""]);
    }
    lines.push("", ...renderColumns([spec.party, ranking.column, "Share", "Cumulative"], rows));
  } else {
    lines.push("", entities.length === 0 ? "No rows." : `No rows at offset ${start} — the ranking has ${entities.length}.`);
  }
  if (next < entities.length) {
    lines.push(
      "",
      `To see the next ${spec.party.toLowerCase()}s: call again with offset=${next}.` +
        (isHttpMode() ? "" : " The full ranking is also in the file below.")
    );
  }
  const negatives = entities.filter(e => e.amountCents < 0).length;
  if (negatives > 0) {
    lines.push("", `${negatives} ${spec.party.toLowerCase()}(s) net negative for the period (credits exceed charges); they rank last.`);
  }
  if (ranking.warnings.length) lines.push("", ...ranking.warnings.map(w => `Warning: ${w}`));

  const data = {
    report: key,
    column: ranking.column,
    totalCents,
    reportedTotalCents: ranking.reportedTotalCents,
    warnings: ranking.warnings,
    pagination: {
      offset: start,
      limit: top,
      returned: window.length,
      total: entities.length,
      ...(next < entities.length ? { nextOffset: next } : {}),
    },
    entities,
    raw: report,
  };
  return outputReport(`ranking-${key}`, data, lines.join("\n"), { includeRaw: include_raw });
}
