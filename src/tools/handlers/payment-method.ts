// Portions derived from intuit/quickbooks-online-mcp-server (Apache-2.0), modified by Yetiwerks.
// Copyright 2025 Intuit, Inc. Licensed under the Apache License, Version 2.0:
// see third_party/intuit-quickbooks-online-mcp-server/LICENSE and NOTICE.
// Source: https://github.com/intuit/quickbooks-online-mcp-server @ e63ce78
// (src/handlers/create-quickbooks-payment-method.handler.ts,
//  update-quickbooks-payment-method.handler.ts)
//
// Handlers for payment method tools (create, edit). Read them with `query`;
// receive_payment and edit_payment resolve them by name.
//
// Changes from the source: draft previews; the edit fetches the SyncToken
// itself; the type is checked and editable; a name already in use is refused
// before QBO is asked.

import QuickBooks from "node-quickbooks";
import { promisify, promisifyWrite, withRetry } from "../../client/index.js";
import { formatUpdateResult } from "../../utils/index.js";

type ToolResult = { content: Array<{ type: string; text: string }> };

const METHOD_TYPES = ["CREDIT_CARD", "NON_CREDIT_CARD"] as const;
type MethodType = (typeof METHOD_TYPES)[number];

// QBO caps a payment method name at 31 characters.
const MAX_NAME = 31;

interface QBPaymentMethod {
  Id: string;
  SyncToken: string;
  Name: string;
  Type?: MethodType;
  Active?: boolean;
}

export type CreatePaymentMethodArgs = { name: string; type?: string; draft?: boolean };
export type EditPaymentMethodArgs = { id: string; name?: string; type?: string; active?: boolean; draft?: boolean };

function checkName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("name must not be empty.");
  if (trimmed.length > MAX_NAME) throw new Error(`name must be at most ${MAX_NAME} characters (got ${trimmed.length}).`);
  return trimmed;
}

function checkType(raw: string): MethodType {
  const t = raw.trim().toUpperCase() as MethodType;
  if (!METHOD_TYPES.includes(t)) throw new Error(`Invalid type "${raw}". Must be one of: ${METHOD_TYPES.join(", ")}`);
  return t;
}

async function refuseDuplicateName(client: QuickBooks, name: string, selfId?: string): Promise<void> {
  const res = await withRetry(() => promisify<unknown>((cb) => client.findPaymentMethods("MAXRESULTS 1000", cb)));
  const rows = (res as { QueryResponse?: { PaymentMethod?: QBPaymentMethod[] } })?.QueryResponse?.PaymentMethod ?? [];
  const wanted = name.toLowerCase();
  const clash = rows.find((m) => m.Name.trim().toLowerCase() === wanted && m.Id !== selfId);
  if (clash) {
    throw new Error(`A payment method named "${clash.Name}" already exists (Id ${clash.Id}${clash.Active === false ? ", inactive" : ""}).`);
  }
}

function describe(m: Record<string, unknown>): string[] {
  const rows: Array<[string, string]> = [["Name", "Name"], ["Type", "Type"], ["Active", "Active"]];
  return rows
    .filter(([k]) => k in m)
    .map(([k, label]) => `${label}: ${k === "Active" ? String(m[k] ?? true) : String(m[k] ?? "(none)")}`);
}

export async function handleCreatePaymentMethod(client: QuickBooks, args: CreatePaymentMethodArgs): Promise<ToolResult> {
  const { draft = true } = args;
  if (args.name === undefined) throw new Error(`Missing required parameter "name".`);
  const name = checkName(args.name);
  const type = checkType(args.type ?? "NON_CREDIT_CARD");
  await refuseDuplicateName(client, name);

  const body = { Name: name, Type: type };
  if (draft) {
    return {
      content: [{
        type: "text",
        text: ["DRAFT - Payment Method Preview", "", ...describe(body), "", "Set draft=false to create this payment method."].join("\n"),
      }],
    };
  }
  const created = (await promisifyWrite<unknown>((cb) => client.createPaymentMethod(body, cb))) as QBPaymentMethod;
  return {
    content: [{ type: "text", text: ["Payment Method Created!", "", `ID: ${created.Id}`, ...describe(created as unknown as Record<string, unknown>)].join("\n") }],
  };
}

export async function handleEditPaymentMethod(client: QuickBooks, args: EditPaymentMethodArgs): Promise<ToolResult> {
  const { id, active, draft = true } = args;
  const current = (await withRetry(() => promisify<unknown>((cb) => client.getPaymentMethod(id, cb)))) as QBPaymentMethod;

  const changes: Record<string, unknown> = {};
  if (args.name !== undefined) {
    changes.Name = checkName(args.name);
    await refuseDuplicateName(client, changes.Name as string, current.Id);
  }
  if (args.type !== undefined) changes.Type = checkType(args.type);
  if (active !== undefined) changes.Active = active;
  if (Object.keys(changes).length === 0) throw new Error("Nothing to change: pass name, type or active.");

  if (draft) {
    const stored = current as unknown as Record<string, unknown>;
    const before = describe(Object.fromEntries(Object.keys(changes).map((k) => [k, stored[k] ?? null])));
    return {
      content: [{
        type: "text",
        text: [
          "DRAFT - Payment Method Edit Preview",
          "",
          `ID: ${current.Id} (${current.Name})`,
          `SyncToken: ${current.SyncToken}`,
          "",
          "Before:",
          ...before.map((l) => `  ${l}`),
          "After:",
          ...describe(changes).map((l) => `  ${l}`),
          "",
          "Set draft=false to apply.",
        ].join("\n"),
      }],
    };
  }

  const result = (await promisifyWrite<unknown>((cb) =>
    client.updatePaymentMethod({ Id: current.Id, SyncToken: current.SyncToken, sparse: true, ...changes }, cb)
  )) as QBPaymentMethod;
  return {
    content: [{ type: "text", text: formatUpdateResult("Payment method", current.Id, current.SyncToken, result.SyncToken) }],
  };
}
