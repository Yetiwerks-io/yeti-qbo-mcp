import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { handleCreateEmployee, handleGetEmployee, handleEditEmployee } from "../../src/tools/handlers/employee.js";
import { clearLookupCache, getEmployeeCache } from "../../src/client/index.js";
import { setOutputMode } from "../../src/utils/output.js";
import { executeTool } from "../../src/tools/index.js";

type Callback<T> = (err: unknown, result: T) => void;

// QuickBooks returns the SSN masked. Sending this string back is the failure
// these tests guard against.
const MASKED_SSN = "XXX-XX-0000";

const STORED = {
  Id: "40",
  SyncToken: "5",
  DisplayName: "Pat Example",
  GivenName: "Pat",
  FamilyName: "Example",
  PrimaryEmailAddr: { Address: "pat@example.com" },
  PrimaryAddr: { Id: "91", Line1: "1 Example Way", City: "Springfield", CountrySubDivisionCode: "ST", PostalCode: "00000" },
  SSN: MASKED_SSN,
  BirthDate: "1990-01-01",
  EmployeeNumber: "E-1",
  HiredDate: "2025-03-01",
  BillableTime: false,
  Active: true,
};

function fakeClient() {
  const created: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];
  let employeeQueries = 0;
  const client = {
    findEmployees: (_c: object, cb: Callback<unknown>) => {
      employeeQueries++;
      cb(null, { QueryResponse: { Employee: [{ Id: "40", DisplayName: "Pat Example" }] } });
    },
    getEmployee: (_id: string, cb: Callback<unknown>) => cb(null, structuredClone(STORED)),
    createEmployee: (v: Record<string, unknown>, cb: Callback<unknown>) => {
      created.push(v);
      cb(null, { Id: "41", SyncToken: "0", DisplayName: "Sam Sample", ...v });
    },
    updateEmployee: (v: Record<string, unknown>, cb: Callback<unknown>) => {
      updated.push(v);
      cb(null, { ...STORED, ...v, SyncToken: "6" });
    },
  } as unknown as QuickBooks;
  return { client, created, updated, employeeQueries: () => employeeQueries };
}

beforeEach(() => clearLookupCache());

describe("create_employee", () => {
  it("previews without writing by default", async () => {
    const { client, created } = fakeClient();
    const text = (await handleCreateEmployee(client, { given_name: "Sam", family_name: "Sample", bill_rate: 75 })).content[0].text;

    assert.match(text, /DRAFT - Employee Preview/);
    assert.match(text, /Given Name: Sam/);
    assert.match(text, /Bill Rate: \$75\.00/);
    assert.equal(created.length, 0);
  });

  it("sends only the fields given", async () => {
    const { client, created } = fakeClient();
    const text = (await handleCreateEmployee(client, {
      given_name: "Sam",
      family_name: "Sample",
      display_name: "Sam Sample",
      email: "sam@example.com",
      phone: "555-0100",
      address: { line1: "2 Example Way", city: "Springfield", state: "ST", postal_code: "00000" },
      employee_number: "E-2",
      hired_date: "2026-01-05",
      billable_time: true,
      bill_rate: 75.5,
      draft: false,
    })).content[0].text;

    assert.deepEqual(created[0], {
      DisplayName: "Sam Sample",
      GivenName: "Sam",
      FamilyName: "Sample",
      PrimaryEmailAddr: { Address: "sam@example.com" },
      PrimaryPhone: { FreeFormNumber: "555-0100" },
      PrimaryAddr: { Line1: "2 Example Way", City: "Springfield", CountrySubDivisionCode: "ST", PostalCode: "00000" },
      EmployeeNumber: "E-2",
      HiredDate: "2026-01-05",
      BillableTime: true,
      BillRate: 75.5,
    });
    assert.match(text, /Employee Created!/);
    assert.match(text, /ID: 41/);
  });

  it("needs a given or family name", async () => {
    const { client, created } = fakeClient();
    await assert.rejects(
      handleCreateEmployee(client, { display_name: "Sam Sample", draft: false }),
      /needs given_name or family_name/
    );
    assert.equal(created.length, 0);
  });

  it("rejects a malformed date and a sub-cent rate", async () => {
    const { client } = fakeClient();
    await assert.rejects(handleCreateEmployee(client, { given_name: "Sam", hired_date: "1/5/2026" }), /hired_date must be YYYY-MM-DD/);
    await assert.rejects(handleCreateEmployee(client, { given_name: "Sam", bill_rate: 10.555 }), /bill_rate \$10\.555 has 3 decimal places/);
  });

  it("refreshes the employee lookup cache so the new name resolves", async () => {
    const { client, employeeQueries } = fakeClient();
    await getEmployeeCache(client);
    await handleCreateEmployee(client, { given_name: "Sam", draft: false });
    await getEmployeeCache(client);
    assert.equal(employeeQueries(), 2);
  });
});

describe("get_employee", () => {
  afterEach(() => setOutputMode("stdio"));

  it("withholds the SSN and birth date from text and data", async () => {
    setOutputMode("http");
    const { client } = fakeClient();
    const result = await handleGetEmployee(client, { id: "40" });
    const all = result.content.map((c) => c.text).join("\n");

    assert.match(all, /SyncToken: 5/);
    assert.match(all, /Address: 1 Example Way, Springfield, ST 00000/);
    assert.match(all, /Hired: 2025-03-01/);
    assert.doesNotMatch(all, /XXX-XX/);
    assert.doesNotMatch(all, /SSN/);
    assert.doesNotMatch(all, /1990-01-01/);
  });
});

describe("edit_employee", () => {
  it("sends a sparse update without the stored SSN or any untouched field", async () => {
    const { client, updated } = fakeClient();
    const text = (await handleEditEmployee(client, { id: "40", bill_rate: 80, billable_time: true, draft: false })).content[0].text;

    assert.deepEqual(updated[0], {
      Id: "40",
      SyncToken: "5",
      sparse: true,
      BillableTime: true,
      BillRate: 80,
    });
    assert.doesNotMatch(JSON.stringify(updated[0]), /XXX-XX/);
    assert.match(text, /Employee 40 updated successfully/);
  });

  it("merges a partial address over the stored one", async () => {
    const { client, updated } = fakeClient();
    await handleEditEmployee(client, { id: "40", address: { postal_code: "11111" }, draft: false });

    assert.deepEqual(updated[0].PrimaryAddr, {
      Id: "91", Line1: "1 Example Way", City: "Springfield", CountrySubDivisionCode: "ST", PostalCode: "11111",
    });
    assert.equal("SSN" in updated[0], false);
  });

  it("records a release date and deactivates", async () => {
    const { client, updated } = fakeClient();
    await handleEditEmployee(client, { id: "40", released_date: "2026-06-30", active: false, draft: false });
    assert.deepEqual(updated[0], { Id: "40", SyncToken: "5", sparse: true, ReleasedDate: "2026-06-30", Active: false });
  });

  it("previews before and after without writing", async () => {
    const { client, updated } = fakeClient();
    const text = (await handleEditEmployee(client, { id: "40", phone: "555-0199", employee_number: "E-9" })).content[0].text;

    assert.equal(updated.length, 0);
    assert.match(text, /DRAFT - Employee Edit Preview/);
    assert.match(text, /ID: 40 \(Pat Example\)/);
    assert.match(text, /Before:\n {2}Phone: \(none\)\n {2}Employee Number: E-1\nAfter:\n {2}Phone: 555-0199\n {2}Employee Number: E-9/);
    assert.doesNotMatch(text, /XXX-XX/);
  });
});

describe("employee tools — argument validation", () => {
  it("refuses an ssn parameter", async () => {
    const result = await executeTool("edit_employee", { id: "40", ssn: "000-00-0000" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Unknown parameter "ssn"/);
  });

  it("refuses an edit with nothing to change", async () => {
    const result = await executeTool("edit_employee", { id: "40", draft: false });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /no fields to change/);
  });
});
