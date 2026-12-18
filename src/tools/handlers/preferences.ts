// Portions derived from intuit/quickbooks-online-mcp-server (Apache-2.0), modified by Yetiwerks.
// Copyright 2025 Intuit, Inc. Licensed under the Apache License, Version 2.0:
// see third_party/intuit-quickbooks-online-mcp-server/LICENSE and NOTICE.
// Source: https://github.com/intuit/quickbooks-online-mcp-server @ e63ce78
// (src/handlers/get-quickbooks-preferences.handler.ts, src/tools/get-preferences.tool.ts)
//
// get_preferences: the company settings that change how other tools behave.
//
// Changes from the source: the source returns the whole Preferences object as
// JSON. This summarizes the settings a bookkeeper (or another tool) actually
// needs: book close date, report basis (cash/accrual), class and location
// tracking (per transaction vs per line, which decides whether line classes
// stick), fiscal year, sales tax, multicurrency, custom numbering. It can narrow
// to one section, and the raw object is opt-in over HTTP.

import QuickBooks from "node-quickbooks";
import { promisify, withRetry } from "../../client/index.js";
import { outputReport } from "../../utils/index.js";

type ToolResult = { content: Array<{ type: string; text: string }> };
type Prefs = Record<string, Record<string, unknown> | undefined>;

export const PREFERENCE_SECTIONS = {
  accounting: "AccountingInfoPrefs",
  reports: "ReportPrefs",
  sales_forms: "SalesFormsPrefs",
  purchases: "VendorAndPurchasesPrefs",
  products: "ProductAndServicesPrefs",
  time_tracking: "TimeTrackingPrefs",
  tax: "TaxPrefs",
  currency: "CurrencyPrefs",
  email_messages: "EmailMessagesPrefs",
  other: "OtherPrefs",
} as const;
type Section = keyof typeof PREFERENCE_SECTIONS;

export interface GetPreferencesArgs {
  section?: string;
  include_raw?: boolean;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const yesNo = (v: unknown) => (v === true ? "yes" : v === false ? "no" : "(not set)");
const val = (v: unknown) => (v === undefined || v === null || v === "" ? "(not set)" : typeof v === "object" ? JSON.stringify(v) : String(v));
const ref = (v: unknown) => {
  const r = v as { value?: string; name?: string } | undefined;
  return r?.name ?? r?.value ?? "(not set)";
};

function keySettings(p: Prefs): string[] {
  const acct = p.AccountingInfoPrefs ?? {};
  const report = p.ReportPrefs ?? {};
  const sales = p.SalesFormsPrefs ?? {};
  const purch = p.VendorAndPurchasesPrefs ?? {};
  const tax = p.TaxPrefs ?? {};
  const cur = p.CurrencyPrefs ?? {};
  const time = p.TimeTrackingPrefs ?? {};

  const perLine = acct.ClassTrackingPerTxnLine === true;
  const perTxn = acct.ClassTrackingPerTxn === true;
  const classTracking = perLine ? "per line" : perTxn ? "per transaction (line classes are ignored)" : "off";
  const fy = typeof acct.FirstMonthOfFiscalYear === "string" ? acct.FirstMonthOfFiscalYear : undefined;

  return [
    `Book close date: ${val(acct.BookCloseDate)}`,
    `Report basis: ${val(report.ReportBasis)}`,
    `Fiscal year starts: ${fy ? (MONTHS.find((m) => m.toLowerCase() === fy.toLowerCase()) ?? fy) : "(not set)"}`,
    `Class tracking: ${classTracking}`,
    `Location/department tracking: ${yesNo(acct.TrackDepartments)}${acct.DepartmentTerminology ? ` (called "${acct.DepartmentTerminology}")` : ""}`,
    `Account numbers shown: ${yesNo(acct.UseAccountNumbers)}`,
    `Custom transaction numbers: ${yesNo(sales.CustomTxnNumbers)}`,
    `Default sales terms: ${ref(sales.DefaultTerms)}; default purchase terms: ${ref(purch.DefaultTerms)}`,
    `Billable expense tracking: ${yesNo(purch.BillableExpenseTracking)}; track expenses by customer: ${yesNo(purch.TrackingByCustomer)}`,
    `Sales tax: ${yesNo(tax.UsingSalesTax)}${tax.PartnerTaxEnabled === true ? " (automated sales tax)" : ""}`,
    `Multicurrency: ${yesNo(cur.MultiCurrencyEnabled)}; home currency: ${ref(cur.HomeCurrency)}`,
    `Time tracking bills customers: ${yesNo(time.BillCustomers)}`,
  ];
}

function sectionLines(name: string, section: Record<string, unknown> | undefined): string[] {
  if (!section) return [`${name}: (not present)`];
  const out = [`${name}:`];
  for (const [k, v] of Object.entries(section)) {
    if (k === "NameValue" && Array.isArray(v)) {
      for (const nv of v as Array<{ Name?: string; Value?: string }>) out.push(`  ${nv.Name}: ${nv.Value}`);
    } else {
      out.push(`  ${k}: ${val(v)}`);
    }
  }
  return out;
}

export async function handleGetPreferences(client: QuickBooks, args: GetPreferencesArgs = {}): Promise<ToolResult> {
  const { section, include_raw = false } = args;
  if (section !== undefined && !(section in PREFERENCE_SECTIONS)) {
    throw new Error(`Invalid section "${section}". Must be one of: ${Object.keys(PREFERENCE_SECTIONS).join(", ")}`);
  }
  const prefs = (await withRetry(() => promisify<unknown>((cb) => client.getPreferences(cb)))) as Prefs;

  if (section) {
    const key = PREFERENCE_SECTIONS[section as Section];
    const data = prefs[key] ?? null;
    return outputReport(`preferences-${section}`, data, sectionLines(key, prefs[key]).join("\n"), { includeRaw: include_raw });
  }

  const lines = [
    "Company Preferences — key settings",
    "",
    ...keySettings(prefs),
    "",
    `Sections (pass section= for one in full): ${Object.keys(PREFERENCE_SECTIONS).join(", ")}`,
  ];
  return outputReport("preferences", prefs, lines.join("\n"), { includeRaw: include_raw });
}
