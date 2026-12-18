// Handlers for time activity tools (create, get, edit).
//
// A TimeActivity is a timesheet entry: who worked (an employee or a vendor —
// QBO's NameOf says which), on which day, for how long, and optionally for
// which customer and service item. It posts nothing to the ledger by itself.
// Marked Billable, it queues the time to be pulled onto that customer's next
// invoice at HourlyRate; that is the only money it carries.
//
// Duration is given one of two ways, and QBO keeps whichever was used:
//   Hours + Minutes                       a plain duration
//   StartTime + EndTime (+ Break*)        a clocked interval
// The tools accept either, never both, and an edit stays in the mode the entry
// already uses — a sparse update cannot clear the other pair, so switching
// would leave QBO holding both.

import QuickBooks from "node-quickbooks";
import {
  promisify,
  promisifyWrite,
  getClassCache,
  getDepartmentCache,
  resolveEntityRef,
  resolveCustomer,
  resolveItem,
} from "../../client/index.js";
import type { ClassCache, DepartmentCache } from "../../types/index.js";
import {
  validateAmount,
  toCents,
  toDollars,
  formatDollars,
  outputReport,
  formatUpdateResult,
} from "../../utils/index.js";

type Ref = { value: string; name?: string };
type ToolResult = { content: Array<{ type: string; text: string }> };

const USER_BILLABLE_STATUSES = ["Billable", "NotBillable"] as const;
type UserBillableStatus = (typeof USER_BILLABLE_STATUSES)[number];

const MAX_MINUTES = 24 * 60;

interface TimeActivity {
  Id: string;
  SyncToken: string;
  TxnDate?: string;
  NameOf?: "Employee" | "Vendor";
  EmployeeRef?: Ref;
  VendorRef?: Ref;
  CustomerRef?: Ref;
  ItemRef?: Ref;
  ClassRef?: Ref;
  DepartmentRef?: Ref;
  Hours?: number;
  Minutes?: number;
  StartTime?: string;
  EndTime?: string;
  BreakHours?: number;
  BreakMinutes?: number;
  HourlyRate?: number;
  BillableStatus?: string;
  Taxable?: boolean;
  Description?: string;
}

interface WorkerInput {
  employee_name?: string;
  employee_id?: string;
  vendor_name?: string;
  vendor_id?: string;
}

// Plain type aliases (not interfaces) so the registry can cast its
// Record<string, unknown> args to them.
type CreateTimeActivityArgs = {
  employee_name?: string;
  employee_id?: string;
  vendor_name?: string;
  vendor_id?: string;
  txn_date: string;
  customer_name?: string;
  customer_id?: string;
  item_name?: string;
  item_id?: string;
  hours?: number;
  minutes?: number;
  start_time?: string;
  end_time?: string;
  break_hours?: number;
  break_minutes?: number;
  hourly_rate?: number;
  billable_status?: string;
  description?: string;
  class_name?: string;
  class_id?: string;
  department_name?: string;
  department_id?: string;
  draft?: boolean;
};

type EditTimeActivityArgs = {
  employee_name?: string;
  employee_id?: string;
  vendor_name?: string;
  vendor_id?: string;
  id: string;
  txn_date?: string;
  customer_name?: string;
  customer_id?: string;
  item_name?: string;
  item_id?: string;
  hours?: number;
  minutes?: number;
  start_time?: string;
  end_time?: string;
  break_hours?: number;
  break_minutes?: number;
  hourly_rate?: number;
  billable_status?: string;
  description?: string;
  class_name?: string;
  class_id?: string;
  department_name?: string;
  department_id?: string;
  draft?: boolean;
};

// --- validation helpers ---

function validateBillableStatus(input: string): UserBillableStatus {
  const match = USER_BILLABLE_STATUSES.find(s => s.toLowerCase() === input.trim().toLowerCase());
  if (!match) {
    throw new Error(
      `Invalid billable_status: "${input}". Must be one of: ${USER_BILLABLE_STATUSES.join(", ")} ` +
        `(HasBeenBilled is set by QuickBooks when the time is invoiced)`
    );
  }
  return match;
}

function wholeNumber(value: number, field: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be a whole number from ${min} to ${max} (got ${value})`);
  }
  return value;
}

// Hours/minutes are a duration on one day: whole hours 0–24, minutes 0–59,
// more than zero in total and no more than 24:00.
function validateDuration(hours: number, minutes: number): number {
  wholeNumber(hours, "hours", 0, 24);
  wholeNumber(minutes, "minutes", 0, 59);
  const total = hours * 60 + minutes;
  if (total === 0) throw new Error("Duration must be more than zero (hours and minutes are both 0)");
  if (total > MAX_MINUTES) throw new Error(`Duration ${hours}h ${minutes}m exceeds 24 hours`);
  return total;
}

// QBO wants a full ISO 8601 date-time with an offset ("2026-03-02T09:00:00-08:00").
// Without an offset QBO would read the time in its own zone, which is how a
// shift lands on the wrong day.
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;

function parseDateTime(value: string, field: string): number {
  if (!DATETIME.test(value)) {
    throw new Error(
      `${field} "${value}" must be an ISO 8601 date-time with a UTC offset, e.g. 2026-03-02T09:00:00-08:00`
    );
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`${field} "${value}" is not a valid date-time`);
  return ms;
}

// Returns the worked minutes for a clocked interval, after the break.
function validateInterval(
  start: string,
  end: string,
  breakHours = 0,
  breakMinutes = 0
): number {
  const startMs = parseDateTime(start, "start_time");
  const endMs = parseDateTime(end, "end_time");
  if (endMs <= startMs) throw new Error(`end_time ${end} is not after start_time ${start}`);
  const span = (endMs - startMs) / 60000;
  if (!Number.isInteger(span)) throw new Error("start_time and end_time must be whole minutes apart");
  if (span > MAX_MINUTES) throw new Error("start_time to end_time spans more than 24 hours");
  wholeNumber(breakHours, "break_hours", 0, 24);
  wholeNumber(breakMinutes, "break_minutes", 0, 59);
  const brk = breakHours * 60 + breakMinutes;
  if (brk >= span) throw new Error(`Break (${breakHours}h ${breakMinutes}m) is not shorter than the interval`);
  return span - brk;
}

function formatMinutes(total: number): string {
  return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, "0")}m`;
}

// Billable value is rate × time. It is shown, never sent: QBO computes the
// invoice amount itself when the time is billed. Rounded half-up to the cent.
function billableCents(rateCents: number, minutes: number): number {
  return Math.round((rateCents * minutes) / 60);
}

function resolveClassRef(cache: ClassCache, nameOrId: string): { value: string; name: string } {
  const byId = cache.byId.get(nameOrId);
  if (byId) return { value: byId.Id, name: byId.FullyQualifiedName || byId.Name };
  const byName = cache.byName.get(nameOrId.toLowerCase());
  if (byName) return { value: byName.Id, name: byName.FullyQualifiedName || byName.Name };
  const byPartial = cache.items.find(c =>
    (c.FullyQualifiedName || c.Name).toLowerCase().includes(nameOrId.toLowerCase())
  );
  if (byPartial) return { value: byPartial.Id, name: byPartial.FullyQualifiedName || byPartial.Name };
  throw new Error(`Class not found: "${nameOrId}"`);
}

function resolveDepartmentRef(cache: DepartmentCache, input: string): { value: string; name: string } {
  const byId = cache.byId.get(input);
  if (byId) return { value: byId.Id, name: byId.FullyQualifiedName || byId.Name };
  const byName = cache.byName.get(input.toLowerCase());
  if (byName) return { value: byName.Id, name: byName.FullyQualifiedName || byName.Name };
  const byPartial = cache.items.find(d =>
    d.FullyQualifiedName?.toLowerCase().includes(input.toLowerCase())
  );
  if (byPartial) return { value: byPartial.Id, name: byPartial.FullyQualifiedName || byPartial.Name };
  throw new Error(`Department not found: "${input}"`);
}

// Exactly one of employee/vendor. Resolution goes through the shared entity
// resolver so employees and vendors match the way every other tool matches them.
async function resolveWorker(
  client: QuickBooks,
  input: WorkerInput
): Promise<{ kind: "Employee" | "Vendor"; ref: { value: string; name: string } } | undefined> {
  const employee = input.employee_id ?? input.employee_name;
  const vendor = input.vendor_id ?? input.vendor_name;
  if (employee !== undefined && vendor !== undefined) {
    throw new Error("Give an employee or a vendor, not both");
  }
  if (employee !== undefined) {
    const { value, name } = await resolveEntityRef(client, employee, "Employee");
    return { kind: "Employee", ref: { value, name } };
  }
  if (vendor !== undefined) {
    const { value, name } = await resolveEntityRef(client, vendor, "Vendor");
    return { kind: "Vendor", ref: { value, name } };
  }
  return undefined;
}

function workerOf(ta: TimeActivity): { kind: string; ref?: Ref } {
  return ta.NameOf === "Vendor"
    ? { kind: "Vendor", ref: ta.VendorRef }
    : { kind: "Employee", ref: ta.EmployeeRef };
}

function durationOf(ta: TimeActivity): { minutes?: number; text: string } {
  if (ta.StartTime && ta.EndTime) {
    const span = (Date.parse(ta.EndTime) - Date.parse(ta.StartTime)) / 60000;
    const brk = (ta.BreakHours ?? 0) * 60 + (ta.BreakMinutes ?? 0);
    const minutes = Number.isFinite(span) ? span - brk : undefined;
    const brkText = brk > 0 ? `, break ${formatMinutes(brk)}` : "";
    return {
      minutes,
      text: `${ta.StartTime} → ${ta.EndTime}${brkText}${minutes !== undefined ? ` (${formatMinutes(minutes)})` : ""}`,
    };
  }
  const minutes = (ta.Hours ?? 0) * 60 + (ta.Minutes ?? 0);
  return { minutes, text: formatMinutes(minutes) };
}

function refName(ref: Ref | undefined): string {
  return ref ? ref.name || ref.value : "(none)";
}

// --- create ---

export async function handleCreateTimeActivity(
  client: QuickBooks,
  args: CreateTimeActivityArgs
): Promise<ToolResult> {
  const {
    txn_date, customer_name, customer_id, item_name, item_id,
    hours, minutes, start_time, end_time, break_hours, break_minutes,
    hourly_rate, billable_status, description,
    class_name, class_id, department_name, department_id, draft = true,
  } = args;

  // --- validate everything that needs no API call first ---
  const usesDuration = hours !== undefined || minutes !== undefined;
  const usesInterval = start_time !== undefined || end_time !== undefined;
  if (usesDuration && usesInterval) {
    throw new Error("Give hours/minutes or start_time/end_time, not both");
  }
  if (!usesDuration && !usesInterval) {
    throw new Error("A time activity needs a duration: hours/minutes, or start_time and end_time");
  }
  if (!usesInterval && (break_hours !== undefined || break_minutes !== undefined)) {
    throw new Error("break_hours/break_minutes apply only with start_time/end_time");
  }

  let workedMinutes: number;
  if (usesDuration) {
    workedMinutes = validateDuration(hours ?? 0, minutes ?? 0);
  } else {
    if (start_time === undefined || end_time === undefined) {
      throw new Error("start_time and end_time must be given together");
    }
    workedMinutes = validateInterval(start_time, end_time, break_hours, break_minutes);
  }

  const status: UserBillableStatus = billable_status !== undefined
    ? validateBillableStatus(billable_status)
    : "NotBillable";
  const customerInput = customer_id ?? customer_name;
  if (status === "Billable" && !customerInput) {
    throw new Error("Billable time needs a customer (customer_name or customer_id)");
  }
  let rateCents: number | undefined;
  if (hourly_rate !== undefined) {
    if (status !== "Billable") {
      throw new Error("hourly_rate is the billing rate and applies only when billable_status is Billable");
    }
    rateCents = validateAmount(hourly_rate, "hourly_rate");
    if (rateCents < 0) throw new Error("hourly_rate must not be negative");
  }

  // --- resolve names ---
  const worker = await resolveWorker(client, args);
  if (!worker) {
    throw new Error("A time activity needs a worker: employee_name/employee_id or vendor_name/vendor_id");
  }
  const customerRef = customerInput ? await resolveCustomer(client, customerInput) : undefined;
  const itemInput = item_id ?? item_name;
  const itemRef = itemInput ? await resolveItem(client, itemInput) : undefined;
  const classInput = class_id ?? class_name;
  const classRef = classInput ? resolveClassRef(await getClassCache(client), classInput) : undefined;
  const deptInput = department_id ?? department_name;
  const departmentRef = deptInput ? resolveDepartmentRef(await getDepartmentCache(client), deptInput) : undefined;

  const taObject: Record<string, unknown> = {
    NameOf: worker.kind,
    ...(worker.kind === "Employee" ? { EmployeeRef: worker.ref } : { VendorRef: worker.ref }),
    TxnDate: txn_date,
    ...(customerRef && { CustomerRef: customerRef }),
    ...(itemRef && { ItemRef: itemRef }),
    ...(classRef && { ClassRef: classRef }),
    ...(departmentRef && { DepartmentRef: departmentRef }),
    ...(usesDuration
      ? { Hours: hours ?? 0, Minutes: minutes ?? 0 }
      : {
          StartTime: start_time,
          EndTime: end_time,
          ...(break_hours !== undefined && { BreakHours: break_hours }),
          ...(break_minutes !== undefined && { BreakMinutes: break_minutes }),
        }),
    BillableStatus: status,
    ...(rateCents !== undefined && { HourlyRate: toDollars(rateCents) }),
    ...(description && { Description: description }),
  };

  const durationText = usesDuration
    ? formatMinutes(workedMinutes)
    : `${start_time} → ${end_time}${break_hours || break_minutes ? `, break ${formatMinutes((break_hours ?? 0) * 60 + (break_minutes ?? 0))}` : ""} (${formatMinutes(workedMinutes)})`;

  if (draft) {
    const preview = [
      "DRAFT - Time Activity Preview",
      "",
      `${worker.kind}: ${worker.ref.name}`,
      `Date: ${txn_date}`,
      `Time: ${durationText}`,
      `Customer: ${customerRef?.name || "(none)"}`,
      `Service item: ${itemRef?.name || "(none)"}`,
      `Class: ${classRef?.name || "(none)"}`,
      `Department: ${departmentRef?.name || "(none)"}`,
      `Billable: ${status}`,
      ...(rateCents !== undefined
        ? [
            `Hourly rate: $${formatDollars(rateCents)}`,
            `Billable value: $${formatDollars(billableCents(rateCents, workedMinutes))} (QuickBooks computes the invoiced amount)`,
          ]
        : []),
      `Description: ${description || "(none)"}`,
      "",
      "Set draft=false to record this time.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = (await promisifyWrite<unknown>((cb) =>
    client.createTimeActivity(taObject, cb)
  )) as { Id: string };

  return {
    content: [{
      type: "text",
      text: [
        "Time Activity Recorded!",
        "",
        `ID: ${result.Id}`,
        `${worker.kind}: ${worker.ref.name}`,
        `Date: ${txn_date}`,
        `Time: ${durationText}`,
        `Customer: ${customerRef?.name || "(none)"}`,
        `Billable: ${status}`,
      ].join("\n"),
    }],
  };
}

// --- get ---

export async function handleGetTimeActivity(
  client: QuickBooks,
  args: { id: string }
): Promise<ToolResult> {
  const ta = (await promisify<unknown>((cb) =>
    client.getTimeActivity(args.id, cb)
  )) as TimeActivity;

  const worker = workerOf(ta);
  const duration = durationOf(ta);
  const lines = [
    "Time Activity",
    "=============",
    `ID: ${ta.Id}`,
    `SyncToken: ${ta.SyncToken}`,
    `${worker.kind}: ${refName(worker.ref)}`,
    `Date: ${ta.TxnDate || "(none)"}`,
    `Time: ${duration.text}`,
    `Customer: ${refName(ta.CustomerRef)}`,
    `Service item: ${refName(ta.ItemRef)}`,
    `Class: ${refName(ta.ClassRef)}`,
    `Department: ${refName(ta.DepartmentRef)}`,
    `Billable: ${ta.BillableStatus || "(not set)"}`,
  ];
  if (ta.HourlyRate !== undefined) {
    const rateCents = toCents(ta.HourlyRate);
    lines.push(`Hourly rate: $${formatDollars(rateCents)}`);
    if (duration.minutes !== undefined && ta.BillableStatus !== "NotBillable") {
      lines.push(`Billable value: $${formatDollars(billableCents(rateCents, duration.minutes))}`);
    }
  }
  lines.push(`Description: ${ta.Description || "(none)"}`);

  return outputReport(`time-activity-${ta.Id}`, ta, lines.join("\n"));
}

// --- edit ---

export async function handleEditTimeActivity(
  client: QuickBooks,
  args: EditTimeActivityArgs
): Promise<ToolResult> {
  const {
    id, txn_date, customer_name, customer_id, item_name, item_id,
    hours, minutes, start_time, end_time, break_hours, break_minutes,
    hourly_rate, billable_status, description,
    class_name, class_id, department_name, department_id, draft = true,
  } = args;

  const usesDuration = hours !== undefined || minutes !== undefined;
  const usesInterval =
    start_time !== undefined || end_time !== undefined ||
    break_hours !== undefined || break_minutes !== undefined;
  if (usesDuration && usesInterval) {
    throw new Error("Give hours/minutes or start_time/end_time, not both");
  }
  const newStatus = billable_status !== undefined ? validateBillableStatus(billable_status) : undefined;

  const current = (await promisify<unknown>((cb) =>
    client.getTimeActivity(id, cb)
  )) as TimeActivity;

  const currentWorker = workerOf(current);
  const currentIsInterval = Boolean(current.StartTime && current.EndTime);

  // Sparse, with NameOf and the worker ref on every update — the TimeActivity
  // counterpart of Bill's required VendorRef.
  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
    NameOf: current.NameOf ?? "Employee",
    ...(currentWorker.kind === "Vendor"
      ? { VendorRef: current.VendorRef }
      : { EmployeeRef: current.EmployeeRef }),
  };
  const changes: string[] = [];

  const worker = await resolveWorker(client, args);
  if (worker) {
    // Switching kinds would leave the old ref on the record — a sparse update
    // has no way to remove it.
    if (worker.kind !== currentWorker.kind) {
      throw new Error(
        `This entry is for a ${currentWorker.kind.toLowerCase()}; it cannot be moved to a ` +
          `${worker.kind.toLowerCase()}. Delete it and record a new one instead.`
      );
    }
    updated[worker.kind === "Employee" ? "EmployeeRef" : "VendorRef"] = worker.ref;
    changes.push(`${worker.kind}: ${refName(currentWorker.ref)} → ${worker.ref.name}`);
  }

  if (txn_date !== undefined) {
    updated.TxnDate = txn_date;
    changes.push(`Date: ${current.TxnDate || "(none)"} → ${txn_date}`);
  }

  const before = durationOf(current);
  let workedMinutes = before.minutes;
  if (usesDuration) {
    if (currentIsInterval) {
      throw new Error(
        "This entry is recorded as start/end times; edit start_time/end_time instead of hours/minutes"
      );
    }
    const h = hours ?? current.Hours ?? 0;
    const m = minutes ?? current.Minutes ?? 0;
    workedMinutes = validateDuration(h, m);
    updated.Hours = h;
    updated.Minutes = m;
    changes.push(`Time: ${before.text} → ${formatMinutes(workedMinutes)}`);
  } else if (usesInterval) {
    if (!currentIsInterval) {
      throw new Error(
        "This entry is recorded as hours/minutes; edit hours/minutes instead of start/end times"
      );
    }
    const s = start_time ?? current.StartTime!;
    const e = end_time ?? current.EndTime!;
    const bh = break_hours ?? current.BreakHours ?? 0;
    const bm = break_minutes ?? current.BreakMinutes ?? 0;
    workedMinutes = validateInterval(s, e, bh, bm);
    updated.StartTime = s;
    updated.EndTime = e;
    if (break_hours !== undefined || break_minutes !== undefined) {
      updated.BreakHours = bh;
      updated.BreakMinutes = bm;
    }
    changes.push(`Time: ${before.text} → ${s} → ${e}${bh || bm ? `, break ${formatMinutes(bh * 60 + bm)}` : ""} (${formatMinutes(workedMinutes)})`);
  }

  const customerInput = customer_id ?? customer_name;
  let customerRef: Ref | undefined = current.CustomerRef;
  if (customerInput !== undefined) {
    if (customerInput.trim() === "") {
      // A sparse update cannot remove a ref by omission, and there is no
      // documented way to null one; refuse rather than appear to succeed.
      throw new Error("Clearing the customer is not supported; set a different customer or delete the entry");
    }
    customerRef = await resolveCustomer(client, customerInput);
    updated.CustomerRef = customerRef;
    changes.push(`Customer: ${refName(current.CustomerRef)} → ${customerRef.name}`);
  }

  const effectiveStatus = newStatus ?? current.BillableStatus;
  if (newStatus !== undefined) {
    if (current.BillableStatus === "HasBeenBilled") {
      throw new Error(
        "This time has already been billed on an invoice; its billable status cannot be changed here"
      );
    }
    updated.BillableStatus = newStatus;
    changes.push(`Billable: ${current.BillableStatus || "(not set)"} → ${newStatus}`);
  }
  if (newStatus === "Billable" && !customerRef) {
    throw new Error("Billable time needs a customer (customer_name or customer_id)");
  }

  let rateCents: number | undefined = current.HourlyRate !== undefined ? toCents(current.HourlyRate) : undefined;
  if (hourly_rate !== undefined) {
    if (effectiveStatus !== "Billable") {
      throw new Error("hourly_rate is the billing rate and applies only when billable_status is Billable");
    }
    rateCents = validateAmount(hourly_rate, "hourly_rate");
    if (rateCents < 0) throw new Error("hourly_rate must not be negative");
    updated.HourlyRate = toDollars(rateCents);
    changes.push(
      `Hourly rate: ${current.HourlyRate !== undefined ? `$${formatDollars(toCents(current.HourlyRate))}` : "(none)"} → $${formatDollars(rateCents)}`
    );
  }

  const itemInput = item_id ?? item_name;
  if (itemInput !== undefined) {
    const itemRef = await resolveItem(client, itemInput);
    updated.ItemRef = itemRef;
    changes.push(`Service item: ${refName(current.ItemRef)} → ${itemRef.name}`);
  }
  const classInput = class_id ?? class_name;
  if (classInput !== undefined) {
    const classRef = resolveClassRef(await getClassCache(client), classInput);
    updated.ClassRef = classRef;
    changes.push(`Class: ${refName(current.ClassRef)} → ${classRef.name}`);
  }
  const deptInput = department_id ?? department_name;
  if (deptInput !== undefined) {
    const deptRef = resolveDepartmentRef(await getDepartmentCache(client), deptInput);
    updated.DepartmentRef = deptRef;
    changes.push(`Department: ${refName(current.DepartmentRef)} → ${deptRef.name}`);
  }
  if (description !== undefined) {
    updated.Description = description;
    changes.push(`Description: ${current.Description || "(none)"} → ${description || "(none)"}`);
  }

  if (changes.length === 0) {
    throw new Error("No changes given — pass at least one field to update");
  }

  if (draft) {
    const preview = [
      "DRAFT - Time Activity Edit Preview",
      "",
      `ID: ${id}`,
      `SyncToken: ${current.SyncToken}`,
      `${currentWorker.kind}: ${refName(currentWorker.ref)}`,
      "",
      "Changes:",
      ...changes.map(c => `  ${c}`),
    ];
    if (effectiveStatus === "Billable" && rateCents !== undefined && workedMinutes !== undefined) {
      preview.push("", `Billable value after edit: $${formatDollars(billableCents(rateCents, workedMinutes))}`);
    }
    if (current.BillableStatus === "HasBeenBilled") {
      preview.push(
        "",
        "Note: this time has already been billed. Editing it does not change the invoice it is on."
      );
    }
    preview.push("", "Set draft=false to apply these changes.");
    return { content: [{ type: "text", text: preview.join("\n") }] };
  }

  const result = (await promisifyWrite<unknown>((cb) =>
    client.updateTimeActivity(updated, cb)
  )) as { Id: string; SyncToken: string };

  // No confirmed app route for time activities (see utils/urls.ts), so no
  // deep link rather than a guessed one.
  const text = formatUpdateResult("Time Activity", id, current.SyncToken, result.SyncToken, "")
    .split("\n")
    .filter(l => !l.startsWith("View in QuickBooks"))
    .join("\n");
  return { content: [{ type: "text", text }] };
}
