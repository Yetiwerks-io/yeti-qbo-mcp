// Portions derived from intuit/quickbooks-online-mcp-server (Apache-2.0), modified by Yetiwerks.
// Copyright 2025 Intuit, Inc. Licensed under the Apache License, Version 2.0:
// see third_party/intuit-quickbooks-online-mcp-server/LICENSE and NOTICE.
// Source: https://github.com/intuit/quickbooks-online-mcp-server @ e63ce78
// (src/handlers/search-quickbooks-budgets.handler.ts, src/tools/search-budgets.tool.ts)
//
// list_budgets: read budgets (Budget is read-only in the QBO v3 API).
//
// Changes from the source: instead of dumping the raw BudgetDetail lines, each
// budget is summarized as a total plus per-account and per-period totals, summed
// in integer cents. Filters for id, name, account and inactive budgets. The raw
// lines are opt-in over HTTP (include_raw) and always in the stdio file.

import QuickBooks from "node-quickbooks";
import { promisify, withRetry } from "../../client/index.js";
import { outputReport, toCents, formatDollars, sumCents } from "../../utils/index.js";

type ToolResult = { content: Array<{ type: string; text: string }> };
type Ref = { value: string; name?: string };

interface QBBudgetDetail {
  BudgetDate?: string;
  Amount?: number;
  AccountRef?: Ref;
  ClassRef?: Ref;
  DepartmentRef?: Ref;
  CustomerRef?: Ref;
}

interface QBBudget {
  Id: string;
  Name: string;
  StartDate?: string;
  EndDate?: string;
  BudgetType?: string;
  BudgetEntryType?: string;
  Active?: boolean;
  BudgetDetail?: QBBudgetDetail[];
}

export interface ListBudgetsArgs {
  id?: string;
  name?: string;
  account?: string;
  include_inactive?: boolean;
  include_raw?: boolean;
}

// Accounts listed per budget in the text summary before the rest are folded
// into one line. Totals always cover every account.
const MAX_ACCOUNT_LINES = 40;

const money = (cents: number) => `${cents < 0 ? "-" : ""}$${formatDollars(Math.abs(cents))}`;

export async function handleListBudgets(client: QuickBooks, args: ListBudgetsArgs = {}): Promise<ToolResult> {
  const { id, name, account, include_inactive = false, include_raw = false } = args;
  const res = await withRetry(() => promisify<unknown>((cb) => client.findBudgets("MAXRESULTS 1000", cb)));
  let budgets = (res as { QueryResponse?: { Budget?: QBBudget[] } })?.QueryResponse?.Budget ?? [];

  if (id !== undefined) {
    budgets = budgets.filter((b) => b.Id === String(id));
    if (budgets.length === 0) throw new Error(`Budget ${id} not found.`);
  } else {
    if (!include_inactive) budgets = budgets.filter((b) => b.Active !== false);
    if (name) budgets = budgets.filter((b) => b.Name.toLowerCase().includes(name.trim().toLowerCase()));
  }

  const accountNeedle = account?.trim().toLowerCase();
  const matchesAccount = (d: QBBudgetDetail) =>
    !accountNeedle ||
    d.AccountRef?.value === account?.trim() ||
    (d.AccountRef?.name ?? "").toLowerCase().includes(accountNeedle);

  const summaries = budgets.map((b) => {
    const details = (b.BudgetDetail ?? []).filter(matchesAccount);
    const byAccount = new Map<string, { name: string; cents: number[] }>();
    const byPeriod = new Map<string, number[]>();
    const dimensions = new Set<string>();
    for (const d of details) {
      const cents = toCents(d.Amount ?? 0);
      const key = d.AccountRef?.value ?? "(none)";
      const entry = byAccount.get(key) ?? { name: d.AccountRef?.name ?? `(account ${key})`, cents: [] };
      entry.cents.push(cents);
      byAccount.set(key, entry);
      const period = d.BudgetDate ?? "(undated)";
      byPeriod.set(period, [...(byPeriod.get(period) ?? []), cents]);
      if (d.ClassRef) dimensions.add("class");
      if (d.DepartmentRef) dimensions.add("department");
      if (d.CustomerRef) dimensions.add("customer");
    }
    const accounts = [...byAccount.entries()]
      .map(([accountId, e]) => ({ account_id: accountId, account: e.name, total_cents: sumCents(e.cents) }))
      .sort((a, b) => a.account.localeCompare(b.account));
    const periods = [...byPeriod.entries()]
      .map(([period, c]) => ({ period, total_cents: sumCents(c) }))
      .sort((a, b) => a.period.localeCompare(b.period));
    return {
      id: b.Id,
      name: b.Name,
      active: b.Active !== false,
      type: b.BudgetType ?? null,
      entry_type: b.BudgetEntryType ?? null,
      start: b.StartDate ?? null,
      end: b.EndDate ?? null,
      split_by: [...dimensions],
      detail_lines: details.length,
      total_cents: sumCents(accounts.map((a) => a.total_cents)),
      accounts,
      periods,
    };
  });

  const lines = [`Budgets (${summaries.length})${account ? ` — account filter "${account}"` : ""}`, ""];
  for (const s of summaries) {
    lines.push(
      `${s.name} (Id ${s.id})${s.active ? "" : " INACTIVE"} — ${s.type ?? "?"}, ${s.entry_type ?? "?"}, ${s.start ?? "?"} to ${s.end ?? "?"}` +
        `${s.split_by.length ? `; split by ${s.split_by.join(", ")}` : ""}`
    );
    lines.push(`  Total: ${money(s.total_cents)} over ${s.accounts.length} account(s), ${s.detail_lines} line(s)`);
    for (const a of s.accounts.slice(0, MAX_ACCOUNT_LINES)) lines.push(`    ${a.account}: ${money(a.total_cents)}`);
    if (s.accounts.length > MAX_ACCOUNT_LINES) {
      const rest = s.accounts.slice(MAX_ACCOUNT_LINES);
      lines.push(`    … ${rest.length} more account(s): ${money(sumCents(rest.map((a) => a.total_cents)))} (narrow with account=)`);
    }
    if (s.periods.length > 1) {
      lines.push(`  By period: ${s.periods.map((p) => `${p.period.slice(0, 7)} ${money(p.total_cents)}`).join(", ")}`);
    }
    lines.push("");
  }

  const data = { budgets: summaries, raw: budgets };
  return outputReport("budgets", data, lines.join("\n").trimEnd(), { includeRaw: include_raw });
}
