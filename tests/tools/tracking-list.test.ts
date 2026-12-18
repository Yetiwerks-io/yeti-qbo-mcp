import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import {
  handleCreateClass,
  handleEditClass,
  handleCreateDepartment,
  handleEditDepartment,
} from "../../src/tools/handlers/tracking-list.js";
import {
  clearLookupCache,
  getClassCache,
  getDepartmentCache,
  resolveClassRef,
  resolveDepartmentRef,
} from "../../src/client/index.js";
import { executeTool } from "../../src/tools/index.js";

type Callback<T> = (err: unknown, result: T) => void;

const CLASSES = [
  { Id: "1", Name: "North", FullyQualifiedName: "North" },
  { Id: "2", Name: "Retail", FullyQualifiedName: "North:Retail", SubClass: true, ParentRef: { value: "1" } },
  { Id: "3", Name: "South", FullyQualifiedName: "South" },
];

const DEPARTMENTS = [
  { Id: "10", Name: "North", FullyQualifiedName: "North" },
  { Id: "11", Name: "Annex", FullyQualifiedName: "North:Annex", SubDepartment: true, ParentRef: { value: "10" } },
];

function fakeClient() {
  const created: Array<[string, Record<string, unknown>]> = [];
  const updated: Array<[string, Record<string, unknown>]> = [];
  let classQueries = 0;
  const record = (list: typeof CLASSES | typeof DEPARTMENTS, id: string) => ({
    ...structuredClone(list.find((x) => x.Id === id)!),
    SyncToken: "4",
    Active: true,
  });
  const client = {
    findClasses: (_c: unknown, cb: Callback<unknown>) => {
      classQueries++;
      cb(null, { QueryResponse: { Class: CLASSES } });
    },
    findDepartments: (_c: unknown, cb: Callback<unknown>) => cb(null, { QueryResponse: { Department: DEPARTMENTS } }),
    getClass: (id: string, cb: Callback<unknown>) => cb(null, record(CLASSES, id)),
    getDepartment: (id: string, cb: Callback<unknown>) => cb(null, record(DEPARTMENTS, id)),
    createClass: (v: Record<string, unknown>, cb: Callback<unknown>) => {
      created.push(["Class", v]);
      cb(null, { Id: "50", SyncToken: "0", ...v });
    },
    createDepartment: (v: Record<string, unknown>, cb: Callback<unknown>) => {
      created.push(["Department", v]);
      cb(null, { Id: "60", SyncToken: "0", ...v });
    },
    updateClass: (v: Record<string, unknown>, cb: Callback<unknown>) => {
      updated.push(["Class", v]);
      cb(null, { ...v, SyncToken: "5" });
    },
    updateDepartment: (v: Record<string, unknown>, cb: Callback<unknown>) => {
      updated.push(["Department", v]);
      cb(null, { ...v, SyncToken: "5" });
    },
  } as unknown as QuickBooks;
  return { client, created, updated, classQueries: () => classQueries };
}

beforeEach(() => clearLookupCache());

describe("resolveClassRef / resolveDepartmentRef", () => {
  it("matches Id, then exact name or full name, then partial full name", async () => {
    const { client } = fakeClient();
    const cache = await getClassCache(client);
    assert.deepEqual(resolveClassRef(cache, "3"), { value: "3", name: "South" });
    assert.deepEqual(resolveClassRef(cache, "retail"), { value: "2", name: "North:Retail" });
    assert.deepEqual(resolveClassRef(cache, "North:Retail"), { value: "2", name: "North:Retail" });
    assert.deepEqual(resolveClassRef(cache, "outh"), { value: "3", name: "South" });
    assert.throws(() => resolveClassRef(cache, "East"), /^Error: Class not found: "East"$/);
  });

  it("resolves a department by full name although its cache indexes only leaf names", async () => {
    const { client } = fakeClient();
    const cache = await getDepartmentCache(client);
    assert.deepEqual(resolveDepartmentRef(cache, "north:annex"), { value: "11", name: "North:Annex" });
    assert.throws(() => resolveDepartmentRef(cache, "West"), /Department not found: "West"/);
  });
});

describe("create_class / create_department", () => {
  it("previews the full name without writing", async () => {
    const { client, created } = fakeClient();
    const text = (await handleCreateClass(client, { name: "Wholesale", parent_ref: "North" })).content[0].text;

    assert.match(text, /DRAFT - Class Preview/);
    assert.match(text, /Parent: North \(ID 1\)/);
    assert.match(text, /Full Name: North:Wholesale/);
    assert.equal(created.length, 0);
  });

  it("sends a top-level class with just its name", async () => {
    const { client, created } = fakeClient();
    await handleCreateClass(client, { name: "East", draft: false });
    assert.deepEqual(created[0], ["Class", { Name: "East" }]);
  });

  it("sends a sub-class with SubClass and ParentRef", async () => {
    const { client, created } = fakeClient();
    const text = (await handleCreateClass(client, { name: "Wholesale", parent_ref: "north", draft: false })).content[0].text;
    assert.deepEqual(created[0], ["Class", { Name: "Wholesale", SubClass: true, ParentRef: { value: "1" } }]);
    assert.match(text, /Class Created!\n\nID: 50\nFull Name: North:Wholesale/);
  });

  it("uses SubDepartment for departments", async () => {
    const { client, created } = fakeClient();
    await handleCreateDepartment(client, { name: "Dock", parent_ref: "10", draft: false });
    assert.deepEqual(created[0], ["Department", { Name: "Dock", SubDepartment: true, ParentRef: { value: "10" } }]);
  });

  it("rejects an unknown parent and a colon in the name", async () => {
    const { client, created } = fakeClient();
    await assert.rejects(handleCreateClass(client, { name: "X", parent_ref: "East", draft: false }), /Class not found: "East"/);
    await assert.rejects(handleCreateClass(client, { name: "North:X", draft: false }), /cannot contain ":"/);
    assert.equal(created.length, 0);
  });

  it("drops the class cache so the new class resolves on bill lines at once", async () => {
    const { client, classQueries } = fakeClient();
    await getClassCache(client);
    await handleCreateClass(client, { name: "East", draft: false });
    await getClassCache(client);
    assert.equal(classQueries(), 2);
  });
});

describe("edit_class / edit_department", () => {
  it("sends a sparse rename", async () => {
    const { client, updated } = fakeClient();
    const text = (await handleEditClass(client, { id: "3", name: "South Region", draft: false })).content[0].text;
    assert.deepEqual(updated[0], ["Class", { Id: "3", SyncToken: "4", sparse: true, Name: "South Region" }]);
    assert.match(text, /Class 3 updated successfully/);
  });

  it("deactivates a department", async () => {
    const { client, updated } = fakeClient();
    await handleEditDepartment(client, { id: "11", active: false, draft: false });
    assert.deepEqual(updated[0], ["Department", { Id: "11", SyncToken: "4", sparse: true, Active: false }]);
  });

  it("moves a class under a new parent", async () => {
    const { client, updated } = fakeClient();
    await handleEditClass(client, { id: "2", parent_ref: "South", draft: false });
    assert.deepEqual(updated[0], ["Class", { Id: "2", SyncToken: "4", sparse: true, SubClass: true, ParentRef: { value: "3" } }]);
  });

  it("previews the move with parent names before and after", async () => {
    const { client, updated } = fakeClient();
    const text = (await handleEditClass(client, { id: "2", parent_ref: "South", active: false })).content[0].text;
    assert.equal(updated.length, 0);
    assert.match(text, /ID: 2 \(North:Retail\)/);
    assert.match(text, /Before:\n {2}Parent: North\n {2}Active: true\nAfter:\n {2}Parent: South\n {2}Active: false/);
    assert.match(text, /past transactions keep it/);
  });

  it("refuses to nest a class under itself or its own child", async () => {
    const { client, updated } = fakeClient();
    await assert.rejects(handleEditClass(client, { id: "1", parent_ref: "1", draft: false }), /cannot be moved under itself/);
    await assert.rejects(handleEditClass(client, { id: "1", parent_ref: "North:Retail", draft: false }), /one of its children/);
    assert.equal(updated.length, 0);
  });

  it("refuses an empty parent instead of guessing how to un-nest", async () => {
    const { client } = fakeClient();
    await assert.rejects(handleEditClass(client, { id: "2", parent_ref: "" }), /top level is not supported/);
  });
});

describe("class tools — argument validation", () => {
  it("refuses an edit with nothing to change", async () => {
    const result = await executeTool("edit_class", { id: "2" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /no fields to change/);
  });

  it("refuses a misspelled parent parameter", async () => {
    const result = await executeTool("create_department", { name: "Dock", parent: "North" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Unknown parameter "parent"/);
  });
});
