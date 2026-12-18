// Ranking customers by sales and vendors by expense.
//
// QBO's Sales by Customer and Expenses by Vendor summaries list every entity
// alphabetically. get_report renders that faithfully, but "who are my top ten
// customers, and how concentrated is revenue?" is then a sort-and-divide over
// however many rows there are — unreliable for a model reading a table, and
// impossible once the table is cut off at its row cap with the biggest name
// past the cut. This parses the Total column into cents and ranks it.

import { QBReport } from "../types/index.js";
import { collectEntityRows, parseReportCents, reportColumns } from "./entity-rows.js";

export interface RankedEntity {
  name: string;
  id?: string;
  amountCents: number;
}

export interface Ranking {
  /** Every entity, largest first. */
  entities: RankedEntity[];
  totalCents: number;
  reportedTotalCents: number | null;
  /** Title of the column ranked on. */
  column: string;
  warnings: string[];
}

/**
 * @param rollUp rank a parent customer as one line, its sub-customers folded
 *   into the section subtotal QBO already prints, rather than each job alone.
 */
export function parseRanking(report: QBReport, rollUp = false): Ranking {
  const warnings: string[] = [];
  const valueColumns = reportColumns(report).slice(1);
  // Rank on the Total column. A report summarized by period has a column per
  // month and the total last; a plain one has a single column.
  let idx = valueColumns.findIndex(c => c.key === "total" || /^total$/i.test(c.title));
  if (idx < 0) idx = Math.max(0, valueColumns.length - 1);
  const column = valueColumns[idx]?.title || "Total";

  let unparsed = 0;
  const cents = (value: string | undefined) => {
    const parsed = parseReportCents(value);
    if (parsed === null) {
      unparsed++;
      return 0;
    }
    return parsed;
  };

  const { entities, sections, grandTotal } = collectEntityRows(report);
  let ranked: RankedEntity[];
  if (rollUp) {
    const rolled = new Set(sections.map(s => s.name));
    ranked = [
      ...sections.map(s => ({ name: s.name, id: s.id, amountCents: cents(s.cells[idx]?.value) })),
      ...entities
        .filter(e => e.path.length === 0 || !rolled.has(e.path[0]))
        .map(e => ({ name: e.name, id: e.id, amountCents: cents(e.cells[idx]?.value) })),
    ];
  } else {
    ranked = entities.map(e => ({ name: e.name, id: e.id, amountCents: cents(e.cells[idx]?.value) }));
  }
  ranked.sort((a, b) => b.amountCents - a.amountCents || a.name.localeCompare(b.name));

  const totalCents = ranked.reduce((s, e) => s + e.amountCents, 0);
  const reportedTotalCents = grandTotal ? parseReportCents(grandTotal[idx]?.value) : null;
  if (reportedTotalCents !== null && reportedTotalCents !== totalCents) {
    warnings.push(
      `Rows do not add up to the report's own total row. ` +
        `The total shown is the sum of the rows; check the report in QuickBooks.`
    );
  } else if (reportedTotalCents === null && ranked.length > 0) {
    warnings.push("The report carried no total row, so the sum of the rows could not be checked against it.");
  }
  if (unparsed > 0) warnings.push(`${unparsed} cell(s) were not numbers and were read as zero.`);

  return { entities: ranked, totalCents, reportedTotalCents, column, warnings };
}
