// Handlers for the two tracking name lists: classes and departments
// (create, edit).
//
// Both are flat-or-nested lists of names that transactions are tagged with for
// location and segment reporting, and QuickBooks models them identically apart
// from the field that marks a child (SubClass vs SubDepartment). One
// implementation serves both so their rules cannot drift. Reads go through
// `query` (SELECT * FROM Class / Department): a record is only a name, a parent
// and an active flag, so a dedicated get tool would add nothing.

import QuickBooks from "node-quickbooks";
import {
  promisify,
  promisifyWrite,
  getClassCache,
  getDepartmentCache,
  resolveClassRef,
  resolveDepartmentRef,
  invalidateLookupCache,
} from "../../client/index.js";
import { formatUpdateResult } from "../../utils/index.js";

interface QBTrackingRecord {
  Id: string;
  SyncToken: string;
  Name: string;
  FullyQualifiedName?: string;
  ParentRef?: { value: string; name?: string };
  SubClass?: boolean;
  SubDepartment?: boolean;
  Active?: boolean;
}

type Ref = { value: string; name: string };
type Lookup = { items: Array<{ Id: string; Name: string; FullyQualifiedName?: string }>; resolve: (input: string) => Ref };

interface ListConfig {
  label: "Class" | "Department";
  subFlag: "SubClass" | "SubDepartment";
  cacheKind: "class" | "department";
  lookup: (client: QuickBooks) => Promise<Lookup>;
  get: (client: QuickBooks, id: string) => Promise<QBTrackingRecord>;
  create: (client: QuickBooks, obj: Record<string, unknown>) => Promise<QBTrackingRecord>;
  update: (client: QuickBooks, obj: Record<string, unknown>) => Promise<QBTrackingRecord>;
}

const CLASS: ListConfig = {
  label: "Class",
  subFlag: "SubClass",
  cacheKind: "class",
  lookup: async (client) => {
    const cache = await getClassCache(client);
    return { items: cache.items, resolve: (input) => resolveClassRef(cache, input) };
  },
  get: (client, id) => promisify<unknown>((cb) => client.getClass(id, cb)) as Promise<QBTrackingRecord>,
  create: (client, obj) => promisifyWrite<unknown>((cb) => client.createClass(obj, cb)) as Promise<QBTrackingRecord>,
  update: (client, obj) => promisifyWrite<unknown>((cb) => client.updateClass(obj, cb)) as Promise<QBTrackingRecord>,
};

const DEPARTMENT: ListConfig = {
  label: "Department",
  subFlag: "SubDepartment",
  cacheKind: "department",
  lookup: async (client) => {
    const cache = await getDepartmentCache(client);
    return { items: cache.items, resolve: (input) => resolveDepartmentRef(cache, input) };
  },
  get: (client, id) => promisify<unknown>((cb) => client.getDepartment(id, cb)) as Promise<QBTrackingRecord>,
  create: (client, obj) => promisifyWrite<unknown>((cb) => client.createDepartment(obj, cb)) as Promise<QBTrackingRecord>,
  update: (client, obj) => promisifyWrite<unknown>((cb) => client.updateDepartment(obj, cb)) as Promise<QBTrackingRecord>,
};

// Type aliases, not interfaces: the dispatcher casts from Record<string, unknown>.
export type CreateTrackingArgs = { name: string; parent_ref?: string; draft?: boolean };
export type EditTrackingArgs = { id: string; name?: string; parent_ref?: string; active?: boolean; draft?: boolean };

type ToolResult = { content: Array<{ type: string; text: string }> };

function checkName(name: string, label: string): string {
  if (name.trim() === "") throw new Error(`${label} name cannot be empty`);
  // ":" is QuickBooks' parent/child separator in FullyQualifiedName.
  if (name.includes(":")) {
    throw new Error(`${label} name cannot contain ":" (QuickBooks uses it to separate parent and child); use parent_ref instead: "${name}"`);
  }
  return name;
}

function describeRecord(v: { Name?: string; parent?: string | null; Active?: boolean }, keys: string[]): string[] {
  const out: string[] = [];
  if (keys.includes("Name")) out.push(`Name: ${v.Name ?? "(none)"}`);
  if (keys.includes("ParentRef")) out.push(`Parent: ${v.parent ?? "(top level)"}`);
  if (keys.includes("Active")) out.push(`Active: ${String(v.Active ?? true)}`);
  return out;
}

async function createRecord(cfg: ListConfig, client: QuickBooks, args: CreateTrackingArgs): Promise<ToolResult> {
  const { name, parent_ref: parent, draft = true } = args;
  const obj: Record<string, unknown> = { Name: checkName(name, cfg.label) };
  let parentRef: Ref | undefined;
  if (parent !== undefined) {
    const lookup = await cfg.lookup(client);
    parentRef = lookup.resolve(parent);
    obj[cfg.subFlag] = true;
    obj.ParentRef = { value: parentRef.value };
  }

  const fullName = parentRef ? `${parentRef.name}:${name}` : name;

  if (draft) {
    const preview = [
      `DRAFT - ${cfg.label} Preview`,
      "",
      `Name: ${name}`,
      `Parent: ${parentRef ? `${parentRef.name} (ID ${parentRef.value})` : "(top level)"}`,
      `Full Name: ${fullName}`,
      "",
      `Set draft=false to create this ${cfg.label.toLowerCase()}.`,
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = await cfg.create(client, obj);
  invalidateLookupCache(cfg.cacheKind);

  const text = [
    `${cfg.label} Created!`,
    "",
    `ID: ${result.Id}`,
    `Full Name: ${result.FullyQualifiedName ?? fullName}`,
  ].join("\n");
  return { content: [{ type: "text", text }] };
}

async function editRecord(cfg: ListConfig, client: QuickBooks, args: EditTrackingArgs): Promise<ToolResult> {
  const { id, name, parent_ref: parent, active, draft = true } = args;

  // Fetch fresh for the SyncToken; the record itself goes nowhere but the preview.
  const current = await cfg.get(client, id);
  const lookup = parent !== undefined || current.ParentRef ? await cfg.lookup(client) : undefined;

  const changes: Record<string, unknown> = {};
  if (name !== undefined) changes.Name = checkName(name, cfg.label);

  let parentRef: Ref | undefined;
  if (parent !== undefined) {
    if (parent.trim() === "") {
      throw new Error(
        `Moving a ${cfg.label.toLowerCase()} back to the top level is not supported here; do it in QuickBooks.`
      );
    }
    parentRef = lookup!.resolve(parent);
    // A record cannot sit under itself or under one of its own children: that
    // would make a cycle QuickBooks has to reject.
    const ownPath = (current.FullyQualifiedName || current.Name).toLowerCase();
    if (parentRef.value === current.Id || parentRef.name.toLowerCase().startsWith(`${ownPath}:`)) {
      throw new Error(`${cfg.label} ${current.Id} cannot be moved under itself or one of its children ("${parentRef.name}").`);
    }
    changes[cfg.subFlag] = true;
    changes.ParentRef = { value: parentRef.value };
  }
  if (active !== undefined) changes.Active = active;

  // Sparse: QuickBooks leaves every property not in the payload untouched.
  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
    ...changes,
  };

  if (draft) {
    const keys = Object.keys(changes);
    const storedParent = current.ParentRef
      ? (lookup?.items.find((x) => x.Id === current.ParentRef!.value)?.FullyQualifiedName ??
        current.ParentRef.name ??
        `ID ${current.ParentRef.value}`)
      : null;
    const before = describeRecord({ Name: current.Name, parent: storedParent, Active: current.Active }, keys);
    const after = describeRecord(
      { Name: name ?? current.Name, parent: parentRef ? parentRef.name : storedParent, Active: active },
      keys
    );
    const preview = [
      `DRAFT - ${cfg.label} Edit Preview`,
      "",
      `ID: ${current.Id} (${current.FullyQualifiedName ?? current.Name})`,
      `SyncToken: ${current.SyncToken}`,
      "",
      "Before:",
      ...before.map((l) => `  ${l}`),
      "After:",
      ...after.map((l) => `  ${l}`),
      "",
      ...(active === false
        ? [`Deactivating hides the ${cfg.label.toLowerCase()} from new transactions; past transactions keep it.`, ""]
        : []),
      "Fields not listed are left unchanged. Set draft=false to apply.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = await cfg.update(client, updated);
  invalidateLookupCache(cfg.cacheKind);

  return {
    content: [{ type: "text", text: formatUpdateResult(cfg.label, current.Id, current.SyncToken, result.SyncToken) }],
  };
}

export const handleCreateClass = (client: QuickBooks, args: CreateTrackingArgs) => createRecord(CLASS, client, args);
export const handleEditClass = (client: QuickBooks, args: EditTrackingArgs) => editRecord(CLASS, client, args);
export const handleCreateDepartment = (client: QuickBooks, args: CreateTrackingArgs) => createRecord(DEPARTMENT, client, args);
export const handleEditDepartment = (client: QuickBooks, args: EditTrackingArgs) => editRecord(DEPARTMENT, client, args);
