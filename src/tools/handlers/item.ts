// Handlers for item tools (create, get, edit).
//
// Items are what invoice and sales receipt lines post through: the item's
// income account is where the sale lands, its expense account is where a
// purchase of it lands, and an inventory item adds an asset account and a
// quantity on hand. Getting those accounts wrong misposts every future line
// that uses the item, so accounts are resolved by name/number through the
// shared account resolver and shown back by name in every preview.

import QuickBooks from "node-quickbooks";
import {
  promisify,
  promisifyWrite,
  getAccountCache,
  resolveAccountRef,
  resolveItem,
  toQboRef,
  invalidateLookupCache,
} from "../../client/index.js";
import type { AccountCache } from "../../types/index.js";
import { outputReport, formatUpdateResult, validateAmount, toDollars, formatDollars } from "../../utils/index.js";

// The three item types a bookkeeper creates by hand. Group and Category items
// carry no accounts of their own and are left to the QuickBooks UI.
const ITEM_TYPES = ["Service", "NonInventory", "Inventory"] as const;
type ItemType = (typeof ITEM_TYPES)[number];

interface Ref {
  value: string;
  name?: string;
}

interface QBItem {
  Id: string;
  SyncToken: string;
  Name: string;
  FullyQualifiedName?: string;
  Type?: string;
  Sku?: string;
  Description?: string;
  PurchaseDesc?: string;
  UnitPrice?: number;
  PurchaseCost?: number;
  Taxable?: boolean;
  IncomeAccountRef?: Ref;
  ExpenseAccountRef?: Ref;
  AssetAccountRef?: Ref;
  TrackQtyOnHand?: boolean;
  QtyOnHand?: number;
  InvStartDate?: string;
  ParentRef?: Ref;
  Active?: boolean;
}

type ItemFields = {
  name?: string;
  sku?: string;
  description?: string;
  purchase_description?: string;
  unit_price?: number;
  purchase_cost?: number;
  taxable?: boolean;
  income_account?: string;
  expense_account?: string;
};

// Type aliases, not interfaces: the dispatcher casts from Record<string, unknown>.
export type CreateItemArgs = ItemFields & {
  name: string;
  type: string;
  asset_account?: string;
  qty_on_hand?: number;
  inv_start_date?: string;
  draft?: boolean;
};
export type EditItemArgs = ItemFields & { id: string; asset_account?: string; active?: boolean; draft?: boolean };
export type GetItemArgs = { id?: string; name?: string };

type ToolResult = { content: Array<{ type: string; text: string }> };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeItemType(input: string): ItemType {
  const key = input.replace(/[\s_-]/g, "").toLowerCase();
  const match = ITEM_TYPES.find((t) => t.toLowerCase() === key);
  if (!match) {
    throw new Error(`Invalid type: "${input}". Must be one of: ${ITEM_TYPES.join(", ")}`);
  }
  return match;
}

// Inventory asset accounts are Other Current Asset accounts in QBO. Restricting
// the match keeps a loose name ("Inventory") from landing on the COGS account
// that often shares the word.
const ASSET_ACCOUNT_TYPE = "Other Current Asset";

/**
 * Map tool fields onto Item properties. Only fields that were passed are set,
 * so the same object serves a create and a sparse update.
 */
function buildItemFields(
  cache: AccountCache,
  f: ItemFields & { asset_account?: string }
): Record<string, unknown> {
  const v: Record<string, unknown> = {};
  if (f.name !== undefined) {
    if (f.name.trim() === "") throw new Error("name cannot be empty");
    // QBO rejects a colon in an item name: it is the sub-item separator.
    if (f.name.includes(":")) throw new Error(`Item name cannot contain ":" (QuickBooks uses it to separate sub-items): "${f.name}"`);
    v.Name = f.name;
  }
  if (f.sku !== undefined) v.Sku = f.sku;
  if (f.description !== undefined) v.Description = f.description;
  if (f.purchase_description !== undefined) v.PurchaseDesc = f.purchase_description;
  if (f.unit_price !== undefined) {
    if (typeof f.unit_price !== "number" || f.unit_price < 0) throw new Error("unit_price must be a non-negative number");
    v.UnitPrice = toDollars(validateAmount(f.unit_price, "unit_price"));
  }
  if (f.purchase_cost !== undefined) {
    if (typeof f.purchase_cost !== "number" || f.purchase_cost < 0) throw new Error("purchase_cost must be a non-negative number");
    v.PurchaseCost = toDollars(validateAmount(f.purchase_cost, "purchase_cost"));
  }
  if (f.taxable !== undefined) v.Taxable = f.taxable;
  if (f.income_account !== undefined) {
    v.IncomeAccountRef = toQboRef(resolveAccountRef(cache, f.income_account, { label: "Income account" }));
  }
  if (f.expense_account !== undefined) {
    v.ExpenseAccountRef = toQboRef(resolveAccountRef(cache, f.expense_account, { label: "Expense account" }));
  }
  if (f.asset_account !== undefined) {
    v.AssetAccountRef = toQboRef(
      resolveAccountRef(cache, f.asset_account, { label: "Inventory asset account", accountType: ASSET_ACCOUNT_TYPE })
    );
  }
  return v;
}

/** "4000 Sales (Income)" from a ref, using the account cache for number and type. */
function describeAccount(cache: AccountCache | undefined, ref: Ref | undefined | null): string {
  if (!ref) return "(none)";
  const acct = cache?.byId.get(ref.value);
  if (!acct) return ref.name || `Account ${ref.value}`;
  const name = acct.FullyQualifiedName || acct.Name;
  const label = acct.AcctNum && !name.startsWith(acct.AcctNum) ? `${acct.AcctNum} ${name}` : name;
  return acct.AccountType ? `${label} (${acct.AccountType})` : label;
}

function money(x: number | undefined | null): string {
  return x === undefined || x === null ? "(none)" : `$${formatDollars(Math.round(x * 100))}`;
}

/**
 * One "Label: value" line per property present on `v`. A property that is
 * present but null/empty (the stored value on an edit preview) shows "(none)".
 */
function describe(v: Record<string, unknown>, cache?: AccountCache): string[] {
  const q = v as Partial<QBItem>;
  const show = (x: string | undefined | null) => (x === undefined || x === null || x === "" ? "(none)" : x);
  const rows: Array<[string, string, () => string]> = [
    ["Name", "Name", () => show(q.Name)],
    ["Type", "Type", () => show(q.Type)],
    ["Sku", "SKU", () => show(q.Sku)],
    ["Description", "Sales Description", () => show(q.Description)],
    ["PurchaseDesc", "Purchase Description", () => show(q.PurchaseDesc)],
    ["UnitPrice", "Sales Price", () => money(q.UnitPrice)],
    ["PurchaseCost", "Purchase Cost", () => money(q.PurchaseCost)],
    ["Taxable", "Taxable", () => String(q.Taxable ?? false)],
    ["IncomeAccountRef", "Income Account", () => describeAccount(cache, q.IncomeAccountRef)],
    ["ExpenseAccountRef", "Expense Account", () => describeAccount(cache, q.ExpenseAccountRef)],
    ["AssetAccountRef", "Inventory Asset Account", () => describeAccount(cache, q.AssetAccountRef)],
    ["TrackQtyOnHand", "Track Quantity", () => String(q.TrackQtyOnHand ?? false)],
    ["QtyOnHand", "Quantity On Hand", () => (q.QtyOnHand === undefined || q.QtyOnHand === null ? "(none)" : String(q.QtyOnHand))],
    ["InvStartDate", "Quantity As Of", () => show(q.InvStartDate)],
    ["Active", "Active", () => String(q.Active ?? true)],
  ];
  return rows.filter(([key]) => key in v).map(([, label, fmt]) => `${label}: ${fmt()}`);
}

export async function handleCreateItem(client: QuickBooks, args: CreateItemArgs): Promise<ToolResult> {
  const { draft = true, type, qty_on_hand, inv_start_date, ...fields } = args;
  const itemType = normalizeItemType(type);

  if (itemType === "Inventory") {
    const missing = [
      ["income_account", fields.income_account],
      ["expense_account", fields.expense_account],
      ["asset_account", fields.asset_account],
      ["qty_on_hand", qty_on_hand],
      ["inv_start_date", inv_start_date],
    ].filter(([, val]) => val === undefined).map(([key]) => key);
    if (missing.length) {
      throw new Error(
        `An Inventory item needs ${missing.join(", ")}. ` +
          "expense_account is the cost of goods sold account; asset_account is the inventory asset account."
      );
    }
    if (typeof qty_on_hand !== "number" || !Number.isFinite(qty_on_hand) || qty_on_hand < 0) {
      throw new Error("qty_on_hand must be a non-negative number");
    }
    if (!DATE_RE.test(inv_start_date!)) {
      throw new Error(`inv_start_date must be YYYY-MM-DD, got "${inv_start_date}"`);
    }
  } else {
    const stray = [
      ["asset_account", fields.asset_account],
      ["qty_on_hand", qty_on_hand],
      ["inv_start_date", inv_start_date],
    ].filter(([, val]) => val !== undefined).map(([key]) => key);
    if (stray.length) {
      throw new Error(`${stray.join(", ")} only apply to Inventory items, not ${itemType}.`);
    }
    if (fields.income_account === undefined && fields.expense_account === undefined) {
      throw new Error(
        `A ${itemType} item needs income_account (to sell it), expense_account (to buy it), or both.`
      );
    }
  }

  const cache = await getAccountCache(client);
  const itemObj: Record<string, unknown> = { ...buildItemFields(cache, fields), Type: itemType };
  if (itemType === "Inventory") {
    itemObj.TrackQtyOnHand = true;
    itemObj.QtyOnHand = qty_on_hand;
    itemObj.InvStartDate = inv_start_date;
  }

  if (draft) {
    const preview = [
      "DRAFT - Item Preview",
      "",
      ...describe(itemObj, cache),
      "",
      "Set draft=false to create this item.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = await promisifyWrite<unknown>((cb) => client.createItem(itemObj, cb)) as QBItem;
  invalidateLookupCache("item");

  const text = [
    "Item Created!",
    "",
    `ID: ${result.Id}`,
    `Name: ${result.Name}`,
    `Type: ${result.Type ?? itemType}`,
  ].join("\n");
  return { content: [{ type: "text", text }] };
}

export async function handleGetItem(client: QuickBooks, args: GetItemArgs): Promise<ToolResult> {
  const { id, name } = args;
  if ((id === undefined) === (name === undefined)) {
    throw new Error("Provide exactly one of id or name.");
  }
  const itemId = id ?? (await resolveItem(client, name!)).value;

  const [item, cache] = await Promise.all([
    promisify<unknown>((cb) => client.getItem(itemId, cb)) as Promise<QBItem>,
    getAccountCache(client),
  ]);

  const lines = [
    "Item",
    "====",
    `ID: ${item.Id}`,
    `SyncToken: ${item.SyncToken}`,
    ...(item.FullyQualifiedName && item.FullyQualifiedName !== item.Name
      ? [`Fully Qualified Name: ${item.FullyQualifiedName}`] : []),
    ...(item.ParentRef ? [`Parent: ${item.ParentRef.name || item.ParentRef.value}`] : []),
    // Show every account slot for the type, so a missing one reads as "(none)"
    // rather than as silently absent.
    ...describe(
      {
        Name: item.Name,
        Type: item.Type,
        Sku: item.Sku,
        Description: item.Description,
        PurchaseDesc: item.PurchaseDesc,
        UnitPrice: item.UnitPrice,
        PurchaseCost: item.PurchaseCost,
        Taxable: item.Taxable,
        IncomeAccountRef: item.IncomeAccountRef,
        ExpenseAccountRef: item.ExpenseAccountRef,
        ...(item.Type === "Inventory" || item.TrackQtyOnHand
          ? { AssetAccountRef: item.AssetAccountRef, QtyOnHand: item.QtyOnHand, InvStartDate: item.InvStartDate }
          : {}),
        Active: item.Active,
      },
      cache
    ),
  ];

  return outputReport(`item-${item.Id}`, item, lines.join("\n"));
}

export async function handleEditItem(client: QuickBooks, args: EditItemArgs): Promise<ToolResult> {
  const { id, active, draft = true, ...fields } = args;

  // Fetch fresh so the SyncToken is current and the preview shows what is stored.
  const [current, cache] = await Promise.all([
    promisify<unknown>((cb) => client.getItem(id, cb)) as Promise<QBItem>,
    getAccountCache(client),
  ]);

  if (fields.asset_account !== undefined && current.Type !== "Inventory") {
    throw new Error(`asset_account only applies to Inventory items; item ${id} is ${current.Type ?? "not inventory"}.`);
  }

  const changes = buildItemFields(cache, fields);
  if (active !== undefined) changes.Active = active;

  // Sparse: QuickBooks leaves every property not in the payload untouched.
  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
    ...changes,
  };

  if (draft) {
    const stored = current as unknown as Record<string, unknown>;
    const before = describe(Object.fromEntries(Object.keys(changes).map((k) => [k, stored[k] ?? null])), cache);
    const after = describe(changes, cache);
    const preview = [
      "DRAFT - Item Edit Preview",
      "",
      `ID: ${current.Id} (${current.Name}, ${current.Type ?? "unknown type"})`,
      `SyncToken: ${current.SyncToken}`,
      "",
      "Before:",
      ...before.map((l) => `  ${l}`),
      "After:",
      ...after.map((l) => `  ${l}`),
      "",
      ...(changes.IncomeAccountRef || changes.ExpenseAccountRef || changes.AssetAccountRef
        ? ["This changes the item only. Lines already posted through it are not reclassified by this edit.", ""]
        : []),
      "Fields not listed are left unchanged. Set draft=false to apply.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = await promisifyWrite<unknown>((cb) => client.updateItem(updated, cb)) as QBItem;
  invalidateLookupCache("item");

  return {
    content: [{
      type: "text",
      text: formatUpdateResult("Item", current.Id, current.SyncToken, result.SyncToken),
    }],
  };
}
