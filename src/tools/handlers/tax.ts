// Portions derived from intuit/quickbooks-online-mcp-server (Apache-2.0), modified by Yetiwerks.
// Copyright 2025 Intuit, Inc. Licensed under the Apache License, Version 2.0:
// see third_party/intuit-quickbooks-online-mcp-server/LICENSE and NOTICE.
// Source: https://github.com/intuit/quickbooks-online-mcp-server @ e63ce78
// (src/handlers/get-quickbooks-tax-code.handler.ts, search-quickbooks-tax-codes.handler.ts,
//  get-quickbooks-tax-rate.handler.ts, search-quickbooks-tax-rates.handler.ts,
//  get-quickbooks-tax-agency.handler.ts, search-quickbooks-tax-agencies.handler.ts)
//
// Read-only sales tax tools: tax codes, tax rates, tax agencies.
//
// Changes from the source: the get and search tools merge into one list tool
// per entity with an optional id/name filter, and each resolves what the raw
// entity only references. A tax code's rate list is shown with each rate's
// name, percentage and agency, plus the combined percentage (summed in integer
// ten-thousandths of a percent, so 6.375 + 1.25 is exactly 7.625). A rate
// names its agency. `query` returns bare Id references for all of this.

import QuickBooks from "node-quickbooks";
import { promisify, withRetry } from "../../client/index.js";
import { outputReport } from "../../utils/index.js";

type ToolResult = { content: Array<{ type: string; text: string }> };
type Ref = { value: string; name?: string };

interface QBTaxRateDetail {
  TaxRateRef?: Ref;
  TaxTypeApplicable?: string;
  TaxOrder?: number;
}

interface QBTaxCode {
  Id: string;
  Name: string;
  Description?: string;
  Active?: boolean;
  Taxable?: boolean;
  TaxGroup?: boolean;
  SalesTaxRateList?: { TaxRateDetail?: QBTaxRateDetail[] };
  PurchaseTaxRateList?: { TaxRateDetail?: QBTaxRateDetail[] };
}

interface QBTaxRate {
  Id: string;
  Name: string;
  Description?: string;
  Active?: boolean;
  RateValue?: number;
  AgencyRef?: Ref;
  SpecialTaxType?: string;
  DisplayType?: string;
  EffectiveTaxRate?: Array<{ RateValue?: number; EffectiveDate?: string; EndDate?: string }>;
}

interface QBTaxAgency {
  Id: string;
  DisplayName: string;
  TaxTrackedOnSales?: boolean;
  TaxTrackedOnPurchases?: boolean;
  LastFileDate?: string;
}

export interface TaxListArgs {
  id?: string;
  name?: string;
  include_inactive?: boolean;
}

async function fetchAll<T>(client: QuickBooks, finder: "findTaxCodes" | "findTaxRates" | "findTaxAgencies", key: string): Promise<T[]> {
  const res = await withRetry(() => promisify<unknown>((cb) => client[finder]("MAXRESULTS 1000", cb)));
  return ((res as { QueryResponse?: Record<string, T[]> })?.QueryResponse?.[key] ?? []) as T[];
}

// Percentages are carried as integer ten-thousandths of a percent.
const toTenThousandths = (pct: number) => Math.round(pct * 10_000);
const fmtPct = (tt: number) => `${(tt / 10_000).toFixed(4).replace(/0{1,2}$/, "")}%`;

function filterRows<T extends { Id: string; Active?: boolean }>(
  rows: T[],
  nameOf: (r: T) => string,
  args: TaxListArgs,
  label: string
): T[] {
  if (args.id !== undefined) {
    const hit = rows.filter((r) => r.Id === String(args.id));
    if (hit.length === 0) throw new Error(`${label} ${args.id} not found.`);
    return hit;
  }
  let out = args.include_inactive ? rows : rows.filter((r) => r.Active !== false);
  if (args.name) {
    const needle = args.name.trim().toLowerCase();
    out = out.filter((r) => nameOf(r).toLowerCase().includes(needle));
  }
  return out;
}

interface ResolvedRate {
  id: string;
  name: string;
  percent: string;
  percentTenThousandths: number | null;
  agency: string | null;
  applies?: string;
}

function resolveRates(
  details: QBTaxRateDetail[] | undefined,
  ratesById: Map<string, QBTaxRate>,
  agenciesById: Map<string, QBTaxAgency>
): ResolvedRate[] {
  return (details ?? [])
    .slice()
    .sort((a, b) => (a.TaxOrder ?? 0) - (b.TaxOrder ?? 0))
    .map((d) => {
      const id = d.TaxRateRef?.value ?? "";
      const rate = ratesById.get(id);
      const tt = rate?.RateValue !== undefined ? toTenThousandths(rate.RateValue) : null;
      const agencyId = rate?.AgencyRef?.value;
      return {
        id,
        name: rate?.Name ?? d.TaxRateRef?.name ?? `(rate ${id})`,
        percent: tt === null ? "(unknown)" : fmtPct(tt),
        percentTenThousandths: tt,
        agency: agencyId ? agenciesById.get(agencyId)?.DisplayName ?? `(agency ${agencyId})` : null,
        ...(d.TaxTypeApplicable && d.TaxTypeApplicable !== "TaxOnAmount" && { applies: d.TaxTypeApplicable }),
      };
    });
}

function combined(rates: ResolvedRate[]): string | null {
  if (rates.length === 0 || rates.some((r) => r.percentTenThousandths === null)) return null;
  // Tax-on-tax compounding is not a plain sum, so say so rather than add.
  if (rates.some((r) => r.applies)) return null;
  return fmtPct(rates.reduce((n, r) => n + (r.percentTenThousandths as number), 0));
}

export async function handleListTaxCodes(client: QuickBooks, args: TaxListArgs = {}): Promise<ToolResult> {
  const [codes, rates, agencies] = await Promise.all([
    fetchAll<QBTaxCode>(client, "findTaxCodes", "TaxCode"),
    fetchAll<QBTaxRate>(client, "findTaxRates", "TaxRate"),
    fetchAll<QBTaxAgency>(client, "findTaxAgencies", "TaxAgency"),
  ]);
  const ratesById = new Map(rates.map((r) => [String(r.Id), r]));
  const agenciesById = new Map(agencies.map((a) => [String(a.Id), a]));
  const rows = filterRows(codes, (c) => c.Name, args, "Tax code");

  const resolved = rows.map((c) => {
    const sales = resolveRates(c.SalesTaxRateList?.TaxRateDetail, ratesById, agenciesById);
    const purchase = resolveRates(c.PurchaseTaxRateList?.TaxRateDetail, ratesById, agenciesById);
    return {
      id: c.Id,
      name: c.Name,
      description: c.Description ?? null,
      active: c.Active !== false,
      taxable: c.Taxable ?? null,
      group: c.TaxGroup ?? false,
      sales_rates: sales,
      sales_combined: combined(sales),
      purchase_rates: purchase,
      purchase_combined: combined(purchase),
    };
  });

  const lines = [`Tax Codes (${resolved.length}${args.include_inactive ? ", including inactive" : ""})`, ""];
  for (const c of resolved) {
    const flags = [c.taxable === false ? "non-taxable" : c.taxable ? "taxable" : null, c.group ? "group" : null, c.active ? null : "INACTIVE"]
      .filter(Boolean)
      .join(", ");
    lines.push(`${c.name} (Id ${c.id})${flags ? ` — ${flags}` : ""}${c.description ? `: ${c.description}` : ""}`);
    for (const [label, list, total] of [["Sales", c.sales_rates, c.sales_combined], ["Purchase", c.purchase_rates, c.purchase_combined]] as const) {
      if (list.length === 0) continue;
      const parts = list.map((r) => `${r.name} ${r.percent}${r.agency ? ` [${r.agency}]` : ""}${r.applies ? ` (${r.applies})` : ""}`);
      lines.push(`  ${label}: ${parts.join(" + ")}${total ? ` = ${total}` : ""}`);
    }
    if (c.sales_rates.length === 0 && c.purchase_rates.length === 0 && c.taxable) {
      lines.push("  (no rate list: with automated sales tax QuickBooks computes the rate per transaction)");
    }
  }
  return outputReport("tax-codes", resolved, lines.join("\n"));
}

export async function handleListTaxRates(client: QuickBooks, args: TaxListArgs = {}): Promise<ToolResult> {
  const [rates, agencies] = await Promise.all([
    fetchAll<QBTaxRate>(client, "findTaxRates", "TaxRate"),
    fetchAll<QBTaxAgency>(client, "findTaxAgencies", "TaxAgency"),
  ]);
  const agenciesById = new Map(agencies.map((a) => [String(a.Id), a]));
  const rows = filterRows(rates, (r) => r.Name, args, "Tax rate");

  const resolved = rows.map((r) => {
    const agencyId = r.AgencyRef?.value;
    return {
      id: r.Id,
      name: r.Name,
      description: r.Description ?? null,
      active: r.Active !== false,
      percent: r.RateValue !== undefined ? fmtPct(toTenThousandths(r.RateValue)) : null,
      agency: agencyId ? agenciesById.get(agencyId)?.DisplayName ?? `(agency ${agencyId})` : null,
      agency_id: agencyId ?? null,
      special_type: r.SpecialTaxType && r.SpecialTaxType !== "NONE" ? r.SpecialTaxType : null,
      effective: (r.EffectiveTaxRate ?? []).map((e) => ({
        percent: e.RateValue !== undefined ? fmtPct(toTenThousandths(e.RateValue)) : null,
        from: e.EffectiveDate ?? null,
        to: e.EndDate ?? null,
      })),
    };
  });

  const lines = [`Tax Rates (${resolved.length}${args.include_inactive ? ", including inactive" : ""})`, ""];
  for (const r of resolved) {
    lines.push(
      `${r.name} (Id ${r.id}): ${r.percent ?? "(no rate)"}${r.agency ? ` — ${r.agency}` : ""}` +
        `${r.special_type ? ` [${r.special_type}]` : ""}${r.active ? "" : " INACTIVE"}`
    );
    if (r.effective.length > 1) {
      for (const e of r.effective) lines.push(`  ${e.percent ?? "?"} from ${e.from ?? "?"}${e.to ? ` to ${e.to}` : ""}`);
    }
  }
  return outputReport("tax-rates", resolved, lines.join("\n"));
}

export async function handleListTaxAgencies(client: QuickBooks, args: Omit<TaxListArgs, "include_inactive"> = {}): Promise<ToolResult> {
  const agencies = await fetchAll<QBTaxAgency>(client, "findTaxAgencies", "TaxAgency");
  const rows = filterRows(agencies, (a) => a.DisplayName, { ...args, include_inactive: true }, "Tax agency");
  const resolved = rows.map((a) => ({
    id: a.Id,
    name: a.DisplayName,
    tracked_on_sales: a.TaxTrackedOnSales ?? null,
    tracked_on_purchases: a.TaxTrackedOnPurchases ?? null,
    last_file_date: a.LastFileDate ?? null,
  }));
  const lines = [`Tax Agencies (${resolved.length})`, ""];
  for (const a of resolved) {
    const tracked = [a.tracked_on_sales ? "sales" : null, a.tracked_on_purchases ? "purchases" : null].filter(Boolean).join(" and ");
    lines.push(`${a.name} (Id ${a.id})${tracked ? ` — tracks tax on ${tracked}` : ""}${a.last_file_date ? `; last filed ${a.last_file_date}` : ""}`);
  }
  return outputReport("tax-agencies", resolved, lines.join("\n"));
}
