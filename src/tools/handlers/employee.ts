// Handlers for employee tools (create, get, edit).
//
// Employees matter to the books as payees (expenses, journal entry lines) and
// as the people time and billable rates hang off. This covers the name-list
// record only; payroll setup stays in QuickBooks Payroll.
//
// Tax identifiers: QuickBooks returns the employee SSN masked ("XXX-XX-1234").
// Echoing that string back on an update would ask QuickBooks to store the mask,
// so these tools never accept, send, or display an SSN. Edits are sparse and
// carry only the fields that were passed, never the fetched record.

import QuickBooks from "node-quickbooks";
import { promisify, promisifyWrite, invalidateLookupCache } from "../../client/index.js";
import { outputReport, formatUpdateResult, validateAmount, toDollars, formatDollars } from "../../utils/index.js";
import { toQBAddress, formatAddress } from "./vendor.js";
import type { AddressInput, QBAddress } from "./vendor.js";

interface QBEmployee {
  Id: string;
  SyncToken: string;
  DisplayName?: string;
  GivenName?: string;
  FamilyName?: string;
  PrimaryEmailAddr?: { Address?: string };
  PrimaryPhone?: { FreeFormNumber?: string };
  PrimaryAddr?: QBAddress;
  EmployeeNumber?: string;
  HiredDate?: string;
  ReleasedDate?: string;
  BillableTime?: boolean;
  BillRate?: number;
  Active?: boolean;
  SSN?: string;
  [key: string]: unknown;
}

type EmployeeFields = {
  display_name?: string;
  given_name?: string;
  family_name?: string;
  email?: string;
  phone?: string;
  address?: AddressInput;
  employee_number?: string;
  hired_date?: string;
  released_date?: string;
  billable_time?: boolean;
  bill_rate?: number;
};

// Type aliases, not interfaces: the dispatcher casts from Record<string, unknown>.
export type CreateEmployeeArgs = EmployeeFields & { draft?: boolean };
export type EditEmployeeArgs = EmployeeFields & { id: string; active?: boolean; draft?: boolean };

type ToolResult = { content: Array<{ type: string; text: string }> };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Fields never echoed into tool output. SSN is masked by QuickBooks anyway;
// BirthDate is personal data no bookkeeping question needs in context.
const WITHHELD_FIELDS = ["SSN", "BirthDate"] as const;

function checkDate(value: string, field: string): string {
  if (!DATE_RE.test(value)) throw new Error(`${field} must be YYYY-MM-DD, got "${value}"`);
  return value;
}

/**
 * Map tool fields onto Employee properties. Only fields that were passed are
 * set, so the same object serves a create and a sparse update. The address is
 * merged over `currentAddr` (the stored PrimaryAddr on an edit).
 */
function buildEmployeeFields(f: EmployeeFields, currentAddr?: QBAddress): Record<string, unknown> {
  const v: Record<string, unknown> = {};
  if (f.display_name !== undefined) v.DisplayName = f.display_name;
  if (f.given_name !== undefined) v.GivenName = f.given_name;
  if (f.family_name !== undefined) v.FamilyName = f.family_name;
  if (f.email !== undefined) v.PrimaryEmailAddr = { Address: f.email };
  if (f.phone !== undefined) v.PrimaryPhone = { FreeFormNumber: f.phone };
  if (f.address !== undefined) v.PrimaryAddr = { ...(currentAddr ?? {}), ...toQBAddress(f.address) };
  if (f.employee_number !== undefined) v.EmployeeNumber = f.employee_number;
  if (f.hired_date !== undefined) v.HiredDate = checkDate(f.hired_date, "hired_date");
  if (f.released_date !== undefined) v.ReleasedDate = checkDate(f.released_date, "released_date");
  if (f.billable_time !== undefined) v.BillableTime = f.billable_time;
  if (f.bill_rate !== undefined) {
    if (typeof f.bill_rate !== "number" || f.bill_rate < 0) throw new Error("bill_rate must be a non-negative number");
    v.BillRate = toDollars(validateAmount(f.bill_rate, "bill_rate"));
  }
  return v;
}

/**
 * One "Label: value" line per property present on `v`. A property that is
 * present but null/empty (the stored value on an edit preview) shows "(none)".
 */
function describe(v: Record<string, unknown>): string[] {
  const q = v as Partial<QBEmployee>;
  const show = (x: string | undefined | null) => (x === undefined || x === null || x === "" ? "(none)" : x);
  const rows: Array<[string, string, () => string]> = [
    ["DisplayName", "Display Name", () => show(q.DisplayName)],
    ["GivenName", "Given Name", () => show(q.GivenName)],
    ["FamilyName", "Family Name", () => show(q.FamilyName)],
    ["PrimaryEmailAddr", "Email", () => show(q.PrimaryEmailAddr?.Address)],
    ["PrimaryPhone", "Phone", () => show(q.PrimaryPhone?.FreeFormNumber)],
    ["PrimaryAddr", "Address", () => formatAddress(q.PrimaryAddr ?? undefined)],
    ["EmployeeNumber", "Employee Number", () => show(q.EmployeeNumber)],
    ["HiredDate", "Hired", () => show(q.HiredDate)],
    ["ReleasedDate", "Released", () => show(q.ReleasedDate)],
    ["BillableTime", "Billable Time", () => String(q.BillableTime ?? false)],
    ["BillRate", "Bill Rate", () => (q.BillRate === undefined || q.BillRate === null ? "(none)" : `$${formatDollars(Math.round(q.BillRate * 100))}`)],
    ["Active", "Active", () => String(q.Active ?? true)],
  ];
  return rows.filter(([key]) => key in v).map(([, label, fmt]) => `${label}: ${fmt()}`);
}

function withoutWithheld(e: QBEmployee): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...e };
  for (const key of WITHHELD_FIELDS) delete copy[key];
  return copy;
}

export async function handleCreateEmployee(client: QuickBooks, args: CreateEmployeeArgs): Promise<ToolResult> {
  const { draft = true, ...fields } = args;
  // QuickBooks builds the display name from the name parts, and needs at least
  // one of them to do it.
  if (!fields.given_name?.trim() && !fields.family_name?.trim()) {
    throw new Error("An employee needs given_name or family_name (or both).");
  }
  const employeeObj = buildEmployeeFields(fields);

  if (draft) {
    const preview = [
      "DRAFT - Employee Preview",
      "",
      ...describe(employeeObj),
      "",
      "Set draft=false to create this employee.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = await promisifyWrite<unknown>((cb) => client.createEmployee(employeeObj, cb)) as QBEmployee;
  invalidateLookupCache("employee");

  const text = [
    "Employee Created!",
    "",
    `ID: ${result.Id}`,
    `Display Name: ${result.DisplayName ?? [result.GivenName, result.FamilyName].filter(Boolean).join(" ")}`,
  ].join("\n");
  return { content: [{ type: "text", text }] };
}

export async function handleGetEmployee(client: QuickBooks, args: { id: string }): Promise<ToolResult> {
  const employee = await promisify<unknown>((cb) => client.getEmployee(args.id, cb)) as QBEmployee;

  const lines = [
    "Employee",
    "========",
    `ID: ${employee.Id}`,
    `SyncToken: ${employee.SyncToken}`,
    ...describe({
      DisplayName: employee.DisplayName,
      GivenName: employee.GivenName,
      FamilyName: employee.FamilyName,
      PrimaryEmailAddr: employee.PrimaryEmailAddr,
      PrimaryPhone: employee.PrimaryPhone,
      PrimaryAddr: employee.PrimaryAddr,
      EmployeeNumber: employee.EmployeeNumber,
      HiredDate: employee.HiredDate,
      ReleasedDate: employee.ReleasedDate,
      BillableTime: employee.BillableTime,
      BillRate: employee.BillRate,
      Active: employee.Active,
    }),
  ];

  return outputReport(`employee-${employee.Id}`, withoutWithheld(employee), lines.join("\n"));
}

export async function handleEditEmployee(client: QuickBooks, args: EditEmployeeArgs): Promise<ToolResult> {
  const { id, active, draft = true, ...fields } = args;

  // Fetch fresh for the SyncToken and the stored address. Nothing else from the
  // fetched record goes back into the payload: in particular not the masked SSN.
  const current = await promisify<unknown>((cb) => client.getEmployee(id, cb)) as QBEmployee;

  const changes = buildEmployeeFields(fields, current.PrimaryAddr);
  if (active !== undefined) changes.Active = active;

  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
    ...changes,
  };

  if (draft) {
    const stored = current as Record<string, unknown>;
    const before = describe(Object.fromEntries(Object.keys(changes).map((k) => [k, stored[k] ?? null])));
    const after = describe(changes);
    const preview = [
      "DRAFT - Employee Edit Preview",
      "",
      `ID: ${current.Id} (${current.DisplayName ?? "no display name"})`,
      `SyncToken: ${current.SyncToken}`,
      "",
      "Before:",
      ...before.map((l) => `  ${l}`),
      "After:",
      ...after.map((l) => `  ${l}`),
      "",
      "Fields not listed are left unchanged. Set draft=false to apply.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = await promisifyWrite<unknown>((cb) => client.updateEmployee(updated, cb)) as QBEmployee;
  invalidateLookupCache("employee");

  return {
    content: [{ type: "text", text: formatUpdateResult("Employee", current.Id, current.SyncToken, result.SyncToken) }],
  };
}
