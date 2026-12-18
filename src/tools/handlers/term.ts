// Portions derived from intuit/quickbooks-online-mcp-server (Apache-2.0), modified by Yetiwerks.
// Copyright 2025 Intuit, Inc. Licensed under the Apache License, Version 2.0:
// see third_party/intuit-quickbooks-online-mcp-server/LICENSE and NOTICE.
// Source: https://github.com/intuit/quickbooks-online-mcp-server @ e63ce78
// (src/handlers/create-quickbooks-term.handler.ts, update-quickbooks-term.handler.ts)
//
// Handlers for payment term tools (create, edit). Read terms with `query`.
//
// Changes from the source: writes preview by default (draft); the edit fetches
// the current SyncToken instead of taking one from the caller; field ranges and
// the STANDARD / DATE_DRIVEN split are checked before anything is sent; a name
// already in use is refused up front; the edit previews before/after.

import QuickBooks from "node-quickbooks";
import { promisify, promisifyWrite, withRetry } from "../../client/index.js";
import { formatUpdateResult } from "../../utils/index.js";

type ToolResult = { content: Array<{ type: string; text: string }> };

const TERM_TYPES = ["STANDARD", "DATE_DRIVEN"] as const;
type TermType = (typeof TERM_TYPES)[number];

// QBO caps a term name at 31 characters.
const MAX_NAME = 31;

// Type aliases, not interfaces: the dispatcher casts from Record<string, unknown>.
export type TermFields = {
  name?: string;
  due_days?: number;
  discount_percent?: number;
  discount_days?: number;
  day_of_month_due?: number;
  due_next_month_days?: number;
  discount_day_of_month?: number;
};

export type CreateTermArgs = TermFields & { name: string; type?: string; draft?: boolean };
export type EditTermArgs = TermFields & { id: string; active?: boolean; draft?: boolean };

interface QBTerm {
  Id: string;
  SyncToken: string;
  Name: string;
  Type?: TermType;
  Active?: boolean;
  DueDays?: number;
  DiscountPercent?: number;
  DiscountDays?: number;
  DayOfMonthDue?: number;
  DueNextMonthDays?: number;
  DiscountDayOfMonth?: number;
}

const STANDARD_FIELDS = ["due_days", "discount_days"] as const;
const DATE_DRIVEN_FIELDS = ["day_of_month_due", "due_next_month_days", "discount_day_of_month"] as const;

function checkInt(name: string, v: number | undefined, min: number, max: number): void {
  if (v === undefined) return;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max} (got ${v}).`);
  }
}

function checkName(name: string | undefined): void {
  if (name === undefined) return;
  const trimmed = name.trim();
  if (!trimmed) throw new Error("name must not be empty.");
  if (trimmed.length > MAX_NAME) throw new Error(`name must be at most ${MAX_NAME} characters (got ${trimmed.length}).`);
}

/** Range and shape checks shared by create and edit. `type` is the term's (resulting) type. */
function validateFields(f: TermFields, type: TermType): void {
  checkName(f.name);
  checkInt("due_days", f.due_days, 0, 999);
  checkInt("discount_days", f.discount_days, 0, 999);
  checkInt("day_of_month_due", f.day_of_month_due, 1, 31);
  checkInt("due_next_month_days", f.due_next_month_days, 0, 31);
  checkInt("discount_day_of_month", f.discount_day_of_month, 1, 31);
  if (f.discount_percent !== undefined) {
    const p = f.discount_percent;
    if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 100 || Math.round(p * 100) !== p * 100) {
      throw new Error(`discount_percent must be 0-100 with at most 2 decimals (got ${p}).`);
    }
  }
  const wrong = type === "STANDARD" ? DATE_DRIVEN_FIELDS : STANDARD_FIELDS;
  const misplaced = wrong.filter((k) => f[k] !== undefined);
  if (misplaced.length > 0) {
    throw new Error(
      `${misplaced.join(", ")} ${misplaced.length === 1 ? "does" : "do"} not apply to a ${type} term. ` +
        (type === "STANDARD"
          ? "A STANDARD term is due a number of days after the invoice date (due_days, discount_days)."
          : "A DATE_DRIVEN term is due on a day of the month (day_of_month_due, due_next_month_days, discount_day_of_month).")
    );
  }
  if (f.discount_percent !== undefined && f.discount_percent > 0) {
    const hasWhen = type === "STANDARD" ? f.discount_days !== undefined : f.discount_day_of_month !== undefined;
    if (!hasWhen) {
      throw new Error(
        type === "STANDARD"
          ? "discount_percent needs discount_days (how many days the early-payment discount is available)."
          : "discount_percent needs discount_day_of_month (the day the early-payment discount ends)."
      );
    }
  }
  if (type === "STANDARD" && f.due_days !== undefined && f.discount_days !== undefined && f.discount_days > f.due_days) {
    throw new Error(`discount_days (${f.discount_days}) cannot be later than due_days (${f.due_days}).`);
  }
}

function toQbFields(f: TermFields): Record<string, unknown> {
  const t: Record<string, unknown> = {};
  if (f.name !== undefined) t.Name = f.name.trim();
  if (f.due_days !== undefined) t.DueDays = f.due_days;
  if (f.discount_percent !== undefined) t.DiscountPercent = f.discount_percent;
  if (f.discount_days !== undefined) t.DiscountDays = f.discount_days;
  if (f.day_of_month_due !== undefined) t.DayOfMonthDue = f.day_of_month_due;
  if (f.due_next_month_days !== undefined) t.DueNextMonthDays = f.due_next_month_days;
  if (f.discount_day_of_month !== undefined) t.DiscountDayOfMonth = f.discount_day_of_month;
  return t;
}

function describe(t: Record<string, unknown>): string[] {
  const show = (v: unknown) => (v === undefined || v === null || v === "" ? "(none)" : String(v));
  const rows: Array<[string, string, (v: unknown) => string]> = [
    ["Name", "Name", show],
    ["Type", "Type", show],
    ["DueDays", "Due in (days)", show],
    ["DayOfMonthDue", "Due on day of month", show],
    ["DueNextMonthDays", "Roll to next month if issued within (days of due date)", show],
    ["DiscountPercent", "Early-payment discount (%)", show],
    ["DiscountDays", "Discount if paid within (days)", show],
    ["DiscountDayOfMonth", "Discount if paid by day of month", show],
    ["Active", "Active", (v) => String(v ?? true)],
  ];
  return rows.filter(([k]) => k in t).map(([k, label, fmt]) => `${label}: ${fmt(t[k])}`);
}

async function fetchTerms(client: QuickBooks): Promise<QBTerm[]> {
  const res = await withRetry(() => promisify<unknown>((cb) => client.findTerms("MAXRESULTS 1000", cb)));
  return (res as { QueryResponse?: { Term?: QBTerm[] } })?.QueryResponse?.Term ?? [];
}

async function refuseDuplicateName(client: QuickBooks, name: string, selfId?: string): Promise<void> {
  const wanted = name.trim().toLowerCase();
  const clash = (await fetchTerms(client)).find((t) => t.Name.trim().toLowerCase() === wanted && t.Id !== selfId);
  if (clash) {
    throw new Error(`A term named "${clash.Name}" already exists (Id ${clash.Id}${clash.Active === false ? ", inactive" : ""}).`);
  }
}

export async function handleCreateTerm(client: QuickBooks, args: CreateTermArgs): Promise<ToolResult> {
  const { draft = true, type: rawType, ...fields } = args;
  if (!fields.name) throw new Error(`Missing required parameter "name".`);
  const type = (rawType ?? "STANDARD").toUpperCase() as TermType;
  if (!TERM_TYPES.includes(type)) {
    throw new Error(`Invalid type "${rawType}". Must be one of: ${TERM_TYPES.join(", ")}`);
  }
  validateFields(fields, type);
  if (type === "STANDARD" && fields.due_days === undefined) {
    throw new Error("A STANDARD term needs due_days (0 for due on receipt).");
  }
  if (type === "DATE_DRIVEN" && fields.day_of_month_due === undefined) {
    throw new Error("A DATE_DRIVEN term needs day_of_month_due.");
  }
  await refuseDuplicateName(client, fields.name);

  const term = { ...toQbFields(fields), Type: type };

  if (draft) {
    return {
      content: [{
        type: "text",
        text: ["DRAFT - Term Preview", "", ...describe(term), "", "Set draft=false to create this term."].join("\n"),
      }],
    };
  }

  const created = (await promisifyWrite<unknown>((cb) => client.createTerm(term, cb))) as QBTerm;
  return {
    content: [{
      type: "text",
      text: ["Term Created!", "", `ID: ${created.Id}`, ...describe(created as unknown as Record<string, unknown>)].join("\n"),
    }],
  };
}

export async function handleEditTerm(client: QuickBooks, args: EditTermArgs): Promise<ToolResult> {
  const { id, active, draft = true, ...fields } = args;
  const current = (await withRetry(() => promisify<unknown>((cb) => client.getTerm(id, cb)))) as QBTerm;
  const type: TermType = current.Type === "DATE_DRIVEN" ? "DATE_DRIVEN" : "STANDARD";

  validateFields(fields, type);
  // Cross-field rules are checked against the values the term will end up with.
  const merged: TermFields = {
    due_days: fields.due_days ?? current.DueDays,
    discount_days: fields.discount_days ?? current.DiscountDays,
  };
  if (type === "STANDARD" && merged.due_days !== undefined && merged.discount_days !== undefined && merged.discount_days > merged.due_days) {
    throw new Error(`discount_days (${merged.discount_days}) cannot be later than due_days (${merged.due_days}).`);
  }
  if (fields.name !== undefined) await refuseDuplicateName(client, fields.name, current.Id);

  const changes = toQbFields(fields);
  if (active !== undefined) changes.Active = active;
  if (Object.keys(changes).length === 0) {
    throw new Error("Nothing to change: pass at least one field to edit.");
  }

  if (draft) {
    const stored = current as unknown as Record<string, unknown>;
    const before = describe(Object.fromEntries(Object.keys(changes).map((k) => [k, stored[k] ?? null])));
    return {
      content: [{
        type: "text",
        text: [
          "DRAFT - Term Edit Preview",
          "",
          `ID: ${current.Id} (${current.Name}, ${type})`,
          `SyncToken: ${current.SyncToken}`,
          "",
          "Before:",
          ...before.map((l) => `  ${l}`),
          "After:",
          ...describe(changes).map((l) => `  ${l}`),
          "",
          "Fields not listed are left unchanged. Set draft=false to apply.",
        ].join("\n"),
      }],
    };
  }

  const result = (await promisifyWrite<unknown>((cb) =>
    client.updateTerm({ Id: current.Id, SyncToken: current.SyncToken, sparse: true, ...changes }, cb)
  )) as QBTerm;
  return {
    content: [{ type: "text", text: formatUpdateResult("Term", current.Id, current.SyncToken, result.SyncToken) }],
  };
}
