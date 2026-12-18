// Time activity tools. Pins the payloads sent to QBO for both duration modes,
// the range checks on hours/minutes and clocked intervals, the billable rules,
// and sparse edits that keep NameOf and the worker ref on every update.

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import {
  handleCreateTimeActivity,
  handleGetTimeActivity,
  handleEditTimeActivity,
} from "../../src/tools/handlers/time-activity.js";
import { handleDeleteEntity } from "../../src/tools/handlers/delete.js";
import { clearLookupCache } from "../../src/client/cache.js";
import { setOutputMode } from "../../src/utils/output.js";
import { executeTool } from "../../src/tools/index.js";

type Callback<T> = (err: unknown, result: T) => void;

const list = (key: string, items: unknown[]) => ({ QueryResponse: { [key]: items } });

const EMPLOYEES = [
  { Id: "40", DisplayName: "Pat Example" },
  { Id: "41", DisplayName: "Sam Example" },
];
const VENDORS = [{ Id: "20", DisplayName: "Acme Supply Co" }];
const CUSTOMERS = [{ Id: "30", DisplayName: "North Cafe" }];
const ITEMS = [{ Id: "80", Name: "Consulting", Type: "Service", Active: true }];
const CLASSES = [{ Id: "7", Name: "Retail", FullyQualifiedName: "Retail" }];
const DEPARTMENTS = [{ Id: "5", Name: "North", FullyQualifiedName: "North" }];

const HOURS_ENTRY = {
  Id: "700",
  SyncToken: "1",
  TxnDate: "2026-03-02",
  NameOf: "Employee",
  EmployeeRef: { value: "40", name: "Pat Example" },
  CustomerRef: { value: "30", name: "North Cafe" },
  ItemRef: { value: "80", name: "Consulting" },
  Hours: 2,
  Minutes: 30,
  HourlyRate: 100,
  BillableStatus: "Billable",
  Description: "Setup",
};

const CLOCKED_ENTRY = {
  Id: "701",
  SyncToken: "4",
  TxnDate: "2026-03-02",
  NameOf: "Vendor",
  VendorRef: { value: "20", name: "Acme Supply Co" },
  StartTime: "2026-03-02T09:00:00-08:00",
  EndTime: "2026-03-02T17:00:00-08:00",
  BreakHours: 0,
  BreakMinutes: 30,
  BillableStatus: "NotBillable",
};

function fakeClient(stored: Record<string, unknown> = HOURS_ENTRY) {
  const created: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];
  const deleted: unknown[] = [];
  const client = {
    findEmployees: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Employee", EMPLOYEES)),
    findVendors: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Vendor", VENDORS)),
    findClasses: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Class", CLASSES)),
    findDepartments: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Department", DEPARTMENTS)),
    findCustomers: (criteria: Array<{ value: string }>, cb: Callback<unknown>) => {
      const want = String(criteria?.[0]?.value ?? "").replace(/%/g, "").toLowerCase();
      cb(null, list("Customer", CUSTOMERS.filter(c => c.DisplayName.toLowerCase().includes(want))));
    },
    findItems: (criteria: Array<{ value: string }>, cb: Callback<unknown>) => {
      const want = String(criteria?.[0]?.value ?? "").replace(/%/g, "").toLowerCase();
      cb(null, list("Item", ITEMS.filter(i => i.Name.toLowerCase().includes(want))));
    },
    getTimeActivity: (_id: string, cb: Callback<unknown>) => cb(null, structuredClone(stored)),
    createTimeActivity: (ta: Record<string, unknown>, cb: Callback<unknown>) => {
      created.push(ta);
      cb(null, { Id: "702", ...ta });
    },
    updateTimeActivity: (ta: Record<string, unknown>, cb: Callback<unknown>) => {
      updated.push(ta);
      cb(null, { Id: ta.Id, SyncToken: String(Number(stored.SyncToken) + 1) });
    },
    deleteTimeActivity: (body: unknown, cb: Callback<unknown>) => {
      deleted.push(body);
      cb(null, { status: "Deleted" });
    },
  } as unknown as QuickBooks;
  return { client, created, updated, deleted };
}

async function reject(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  assert.fail("expected the call to be rejected");
}

const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;

beforeEach(() => clearLookupCache());
before(() => setOutputMode("http"));
after(() => setOutputMode("stdio"));

describe("create_time_activity", () => {
  const base = { employee_name: "Pat Example", txn_date: "2026-03-02" };

  it("previews without writing by default, with the billable value", async () => {
    const { client, created } = fakeClient();
    const out = text(await handleCreateTimeActivity(client, {
      ...base, hours: 1, minutes: 30, customer_name: "North Cafe",
      billable_status: "Billable", hourly_rate: 85,
    }));
    assert.match(out, /DRAFT - Time Activity Preview/);
    assert.match(out, /Employee: Pat Example/);
    assert.match(out, /Time: 1h 30m/);
    assert.match(out, /Billable value: \$127\.50/);
    assert.equal(created.length, 0);
  });

  it("sends an hours entry for an employee in QBO's shape", async () => {
    const { client, created } = fakeClient();
    await handleCreateTimeActivity(client, {
      ...base, draft: false, hours: 2, minutes: 15,
      customer_name: "North Cafe", item_name: "Consulting", billable_status: "billable",
      hourly_rate: 100, description: "Setup", class_name: "Retail", department_name: "North",
    });
    assert.deepEqual(created[0], {
      NameOf: "Employee",
      EmployeeRef: { value: "40", name: "Pat Example" },
      TxnDate: "2026-03-02",
      CustomerRef: { value: "30", name: "North Cafe" },
      ItemRef: { value: "80", name: "Consulting" },
      ClassRef: { value: "7", name: "Retail" },
      DepartmentRef: { value: "5", name: "North" },
      Hours: 2,
      Minutes: 15,
      BillableStatus: "Billable",
      HourlyRate: 100,
      Description: "Setup",
    });
  });

  it("sends a clocked entry for a vendor, defaulting to NotBillable", async () => {
    const { client, created } = fakeClient();
    await handleCreateTimeActivity(client, {
      vendor_name: "Acme Supply Co", txn_date: "2026-03-02", draft: false,
      start_time: "2026-03-02T09:00:00-08:00", end_time: "2026-03-02T12:00:00-08:00", break_minutes: 15,
    });
    assert.deepEqual(created[0], {
      NameOf: "Vendor",
      VendorRef: { value: "20", name: "Acme Supply Co" },
      TxnDate: "2026-03-02",
      StartTime: "2026-03-02T09:00:00-08:00",
      EndTime: "2026-03-02T12:00:00-08:00",
      BreakMinutes: 15,
      BillableStatus: "NotBillable",
    });
  });

  it("validates hours and minutes ranges", async () => {
    const { client } = fakeClient();
    for (const [args, pattern] of [
      [{ minutes: 60 }, /minutes must be a whole number from 0 to 59/],
      [{ minutes: -1 }, /minutes must be a whole number/],
      [{ hours: 1.5 }, /hours must be a whole number/],
      [{ hours: 25 }, /hours must be a whole number from 0 to 24/],
      [{ hours: 24, minutes: 1 }, /exceeds 24 hours/],
      [{ hours: 0, minutes: 0 }, /more than zero/],
    ] as const) {
      assert.match(await reject(() => handleCreateTimeActivity(client, { ...base, ...args })), pattern);
    }
  });

  it("validates clocked intervals", async () => {
    const { client } = fakeClient();
    const t = (s: string) => `2026-03-02T${s}:00-08:00`;
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      ...base, start_time: "2026-03-02T09:00:00", end_time: t("10:00"),
    })), /UTC offset/);
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      ...base, start_time: t("10:00"), end_time: t("09:00"),
    })), /not after start_time/);
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      ...base, start_time: t("09:00"), end_time: t("10:00"), break_hours: 1,
    })), /not shorter than the interval/);
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      ...base, start_time: t("09:00"),
    })), /given together/);
  });

  it("refuses mixed or missing duration modes", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      ...base, hours: 1, start_time: "2026-03-02T09:00:00Z", end_time: "2026-03-02T10:00:00Z",
    })), /not both/);
    assert.match(await reject(() => handleCreateTimeActivity(client, base)), /needs a duration/);
    assert.match(await reject(() => handleCreateTimeActivity(client, { ...base, hours: 1, break_minutes: 10 })), /apply only with start_time/);
  });

  it("enforces the billable rules", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      ...base, hours: 1, billable_status: "Billable",
    })), /needs a customer/);
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      ...base, hours: 1, hourly_rate: 50,
    })), /applies only when billable_status is Billable/);
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      ...base, hours: 1, billable_status: "HasBeenBilled",
    })), /set by QuickBooks/);
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      ...base, hours: 1, customer_name: "North Cafe", billable_status: "Billable", hourly_rate: 10.005,
    })), /decimal places/);
  });

  it("needs exactly one worker", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleCreateTimeActivity(client, { txn_date: "2026-03-02", hours: 1 })), /needs a worker/);
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      ...base, vendor_name: "Acme Supply Co", hours: 1,
    })), /not both/);
    assert.match(await reject(() => handleCreateTimeActivity(client, {
      employee_name: "Nobody", txn_date: "2026-03-02", hours: 1,
    })), /Employee not found/);
  });
});

describe("get_time_activity", () => {
  it("summarises an hours entry with its billable value", async () => {
    const { client } = fakeClient();
    const out = text(await handleGetTimeActivity(client, { id: "700" }));
    assert.match(out, /Employee: Pat Example/);
    assert.match(out, /Time: 2h 30m/);
    assert.match(out, /Billable value: \$250\.00/);
    assert.match(out, /SyncToken: 1/);
  });

  it("summarises a clocked vendor entry net of the break", async () => {
    const { client } = fakeClient(CLOCKED_ENTRY);
    const out = text(await handleGetTimeActivity(client, { id: "701" }));
    assert.match(out, /Vendor: Acme Supply Co/);
    assert.match(out, /break 0h 30m \(7h 30m\)/);
  });
});

describe("edit_time_activity", () => {
  it("sends a sparse update carrying NameOf and the worker ref", async () => {
    const { client, updated } = fakeClient();
    const out = text(await handleEditTimeActivity(client, { id: "700", draft: false, minutes: 45 }));
    assert.deepEqual(updated[0], {
      Id: "700",
      SyncToken: "1",
      sparse: true,
      NameOf: "Employee",
      EmployeeRef: { value: "40", name: "Pat Example" },
      Hours: 2,
      Minutes: 45,
    });
    assert.match(out, /updated successfully/);
  });

  it("previews before → after without writing", async () => {
    const { client, updated } = fakeClient();
    const out = text(await handleEditTimeActivity(client, { id: "700", hours: 3, hourly_rate: 120 }));
    assert.match(out, /Time: 2h 30m → 3h 30m/);
    assert.match(out, /Hourly rate: \$100\.00 → \$120\.00/);
    assert.match(out, /Billable value after edit: \$420\.00/);
    assert.equal(updated.length, 0);
  });

  it("validates the merged duration, not just the field given", async () => {
    const { client } = fakeClient({ ...HOURS_ENTRY, Hours: 24, Minutes: 0 });
    assert.match(await reject(() => handleEditTimeActivity(client, { id: "700", minutes: 30 })), /exceeds 24 hours/);
  });

  it("keeps the entry in its duration mode", async () => {
    const hours = fakeClient();
    assert.match(await reject(() => handleEditTimeActivity(hours.client, {
      id: "700", start_time: "2026-03-02T09:00:00Z",
    })), /recorded as hours\/minutes/);
    const clocked = fakeClient(CLOCKED_ENTRY);
    assert.match(await reject(() => handleEditTimeActivity(clocked.client, { id: "701", hours: 1 })), /recorded as start\/end/);
  });

  it("edits a clocked entry's end time against its stored start and break", async () => {
    const { client, updated } = fakeClient(CLOCKED_ENTRY);
    await handleEditTimeActivity(client, { id: "701", draft: false, end_time: "2026-03-02T18:00:00-08:00" });
    assert.deepEqual(updated[0], {
      Id: "701",
      SyncToken: "4",
      sparse: true,
      NameOf: "Vendor",
      VendorRef: { value: "20", name: "Acme Supply Co" },
      StartTime: "2026-03-02T09:00:00-08:00",
      EndTime: "2026-03-02T18:00:00-08:00",
    });
  });

  it("changes the worker within a kind but not across kinds", async () => {
    const { client, updated } = fakeClient();
    await handleEditTimeActivity(client, { id: "700", draft: false, employee_name: "Sam Example" });
    assert.deepEqual(updated[0].EmployeeRef, { value: "41", name: "Sam Example" });
    assert.match(await reject(() => handleEditTimeActivity(client, {
      id: "700", vendor_name: "Acme Supply Co",
    })), /cannot be moved to a vendor/);
  });

  it("enforces billable rules against the stored entry", async () => {
    const clocked = fakeClient(CLOCKED_ENTRY);
    assert.match(await reject(() => handleEditTimeActivity(clocked.client, {
      id: "701", billable_status: "Billable",
    })), /needs a customer/);
    assert.match(await reject(() => handleEditTimeActivity(clocked.client, {
      id: "701", hourly_rate: 50,
    })), /applies only when billable_status is Billable/);
    const billed = fakeClient({ ...HOURS_ENTRY, BillableStatus: "HasBeenBilled" });
    assert.match(await reject(() => handleEditTimeActivity(billed.client, {
      id: "700", billable_status: "NotBillable",
    })), /already been billed/);
  });

  it("refuses clearing the customer and an empty edit", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleEditTimeActivity(client, { id: "700", customer_name: "" })), /not supported/);
    assert.match(await reject(() => handleEditTimeActivity(client, { id: "700" })), /No changes/);
  });
});

describe("delete_entity time_activity", () => {
  it("previews, then deletes with the minimal body", async () => {
    const { client, deleted } = fakeClient();
    const preview = text(await handleDeleteEntity(client, { entity_type: "time_activity", id: "700" }));
    assert.match(preview, /Time Activity #700 — Pat Example/);
    assert.match(preview, /Time: 2h 30m/);
    assert.equal(deleted.length, 0);
    const token = /confirmation_token: (\S+)/.exec(preview)?.[1];
    assert.ok(token, "preview carries a confirmation_token");
    await handleDeleteEntity(client, { entity_type: "time_activity", id: "700", confirmation_token: token });
    assert.deepEqual(deleted, [{ Id: "700", SyncToken: "1" }]);
  });
});

describe("time activity schemas", () => {
  it("reject an unknown key before any handler runs", async () => {
    const result = await executeTool("create_time_activity", { txn_date: "2026-03-02", hours: 1, seconds: 5 });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Invalid arguments/);
  });
});
