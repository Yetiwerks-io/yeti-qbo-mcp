import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { handleCreateItem, handleGetItem, handleEditItem } from "../../src/tools/handlers/item.js";
import { clearLookupCache, resolveItem } from "../../src/client/index.js";
import { executeTool } from "../../src/tools/index.js";

type Callback<T> = (err: unknown, result: T) => void;

// "Inventory" appears in both the asset account and the COGS account name, which
// is the case the asset-account type restriction exists for.
const ACCOUNTS = [
  { Id: "13", Name: "Sales", FullyQualifiedName: "Sales", AcctNum: "4000", AccountType: "Income" },
  { Id: "14", Name: "Service Revenue", FullyQualifiedName: "Service Revenue", AcctNum: "4100", AccountType: "Income" },
  { Id: "50", Name: "Cost of Inventory Sold", FullyQualifiedName: "Cost of Inventory Sold", AcctNum: "5000", AccountType: "Cost of Goods Sold" },
  { Id: "60", Name: "Supplies", FullyQualifiedName: "Supplies", AcctNum: "6000", AccountType: "Expense" },
  { Id: "70", Name: "Inventory Asset", FullyQualifiedName: "Inventory Asset", AcctNum: "1300", AccountType: "Other Current Asset" },
];

const SERVICE = {
  Id: "7",
  SyncToken: "3",
  Name: "Consulting",
  Type: "Service",
  Description: "Hourly consulting",
  UnitPrice: 100,
  Taxable: false,
  IncomeAccountRef: { value: "13", name: "Sales" },
  Active: true,
};

const INVENTORY = {
  Id: "8",
  SyncToken: "1",
  Name: "Widget",
  Type: "Inventory",
  UnitPrice: 25,
  PurchaseCost: 10,
  IncomeAccountRef: { value: "13", name: "Sales" },
  ExpenseAccountRef: { value: "50", name: "Cost of Inventory Sold" },
  AssetAccountRef: { value: "70", name: "Inventory Asset" },
  TrackQtyOnHand: true,
  QtyOnHand: 12,
  InvStartDate: "2026-01-01",
  Active: true,
};

function fakeClient() {
  const created: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];
  const itemQueries: unknown[] = [];
  const items: Record<string, Record<string, unknown>> = { "7": SERVICE, "8": INVENTORY };
  const client = {
    findAccounts: (_c: object, cb: Callback<unknown>) => cb(null, { QueryResponse: { Account: ACCOUNTS } }),
    findItems: (criteria: unknown, cb: Callback<unknown>) => {
      itemQueries.push(criteria);
      cb(null, { QueryResponse: { Item: [{ Id: "7", Name: "Consulting", Type: "Service" }] } });
    },
    getItem: (id: string, cb: Callback<unknown>) => {
      const item = items[id];
      if (!item) return cb({ Fault: { Error: [{ Message: "Object Not Found" }] } }, null);
      cb(null, structuredClone(item));
    },
    createItem: (v: Record<string, unknown>, cb: Callback<unknown>) => {
      created.push(v);
      cb(null, { Id: "100", SyncToken: "0", ...v });
    },
    updateItem: (v: Record<string, unknown>, cb: Callback<unknown>) => {
      updated.push(v);
      cb(null, { ...items[v.Id as string], ...v, SyncToken: "9" });
    },
  } as unknown as QuickBooks;
  return { client, created, updated, itemQueries };
}

beforeEach(() => clearLookupCache());

describe("create_item", () => {
  it("previews without writing by default, accounts shown by number and type", async () => {
    const { client, created } = fakeClient();
    const text = (await handleCreateItem(client, {
      name: "Consulting", type: "service", income_account: "4000", unit_price: 100,
    })).content[0].text;

    assert.match(text, /DRAFT - Item Preview/);
    assert.match(text, /Type: Service/);
    assert.match(text, /Income Account: 4000 Sales \(Income\)/);
    assert.match(text, /Sales Price: \$100\.00/);
    assert.equal(created.length, 0);
  });

  it("sends a Service item with resolved account refs", async () => {
    const { client, created } = fakeClient();
    const text = (await handleCreateItem(client, {
      name: "Consulting",
      type: "Service",
      sku: "SVC-1",
      description: "Hourly consulting",
      purchase_description: "Subcontracted hours",
      unit_price: 100,
      purchase_cost: 60.5,
      taxable: false,
      income_account: "Service Revenue",
      expense_account: "6000",
      draft: false,
    })).content[0].text;

    assert.deepEqual(created[0], {
      Name: "Consulting",
      Sku: "SVC-1",
      Description: "Hourly consulting",
      PurchaseDesc: "Subcontracted hours",
      UnitPrice: 100,
      PurchaseCost: 60.5,
      Taxable: false,
      IncomeAccountRef: { value: "14", name: "Service Revenue" },
      ExpenseAccountRef: { value: "60", name: "Supplies" },
      Type: "Service",
    });
    assert.match(text, /Item Created!/);
    assert.match(text, /ID: 100/);
  });

  it("sends an Inventory item with tracking, quantity and start date", async () => {
    const { client, created } = fakeClient();
    await handleCreateItem(client, {
      name: "Widget",
      type: "Inventory",
      unit_price: 25,
      purchase_cost: 10,
      income_account: "4000",
      expense_account: "5000",
      asset_account: "Inventory",
      qty_on_hand: 12,
      inv_start_date: "2026-01-01",
      draft: false,
    });

    assert.deepEqual(created[0], {
      Name: "Widget",
      UnitPrice: 25,
      PurchaseCost: 10,
      IncomeAccountRef: { value: "13", name: "Sales" },
      ExpenseAccountRef: { value: "50", name: "Cost of Inventory Sold" },
      // "Inventory" also matches the COGS account by name; only the Other
      // Current Asset account is eligible here.
      AssetAccountRef: { value: "70", name: "Inventory Asset" },
      Type: "Inventory",
      TrackQtyOnHand: true,
      QtyOnHand: 12,
      InvStartDate: "2026-01-01",
    });
  });

  it("lists every missing inventory field", async () => {
    const { client, created } = fakeClient();
    await assert.rejects(
      handleCreateItem(client, { name: "Widget", type: "Inventory", income_account: "4000", draft: false }),
      /needs expense_account, asset_account, qty_on_hand, inv_start_date/
    );
    assert.equal(created.length, 0);
  });

  it("refuses inventory-only fields on a non-inventory item", async () => {
    const { client } = fakeClient();
    await assert.rejects(
      handleCreateItem(client, { name: "Bolt", type: "NonInventory", income_account: "4000", qty_on_hand: 5 }),
      /qty_on_hand only apply to Inventory items, not NonInventory/
    );
  });

  it("requires an income or expense account on Service/NonInventory", async () => {
    const { client } = fakeClient();
    await assert.rejects(
      handleCreateItem(client, { name: "Consulting", type: "Service" }),
      /needs income_account .*expense_account/
    );
  });

  it("rejects an unknown type, a bad date and sub-cent prices", async () => {
    const { client } = fakeClient();
    await assert.rejects(handleCreateItem(client, { name: "X", type: "Group", income_account: "4000" }), /Invalid type: "Group"/);
    await assert.rejects(
      handleCreateItem(client, {
        name: "Widget", type: "Inventory", income_account: "4000", expense_account: "5000",
        asset_account: "1300", qty_on_hand: 1, inv_start_date: "01/01/2026",
      }),
      /inv_start_date must be YYYY-MM-DD/
    );
    await assert.rejects(
      handleCreateItem(client, { name: "X", type: "Service", income_account: "4000", unit_price: 1.005 }),
      /unit_price \$1\.005 has 3 decimal places/
    );
  });

  it("rejects a colon in the name and an asset account of the wrong type", async () => {
    const { client } = fakeClient();
    await assert.rejects(
      handleCreateItem(client, { name: "Parts:Bolt", type: "Service", income_account: "4000" }),
      /cannot contain ":"/
    );
    await assert.rejects(
      handleCreateItem(client, {
        name: "Widget", type: "Inventory", income_account: "4000", expense_account: "5000",
        asset_account: "5000", qty_on_hand: 1, inv_start_date: "2026-01-01",
      }),
      /Inventory asset account not found: "5000"\. No Other Current Asset-type account matches/
    );
  });
});

describe("get_item", () => {
  it("shows accounts by number, name and type", async () => {
    const { client } = fakeClient();
    const text = (await handleGetItem(client, { id: "8" })).content[0].text;

    assert.match(text, /ID: 8/);
    assert.match(text, /SyncToken: 1/);
    assert.match(text, /Income Account: 4000 Sales \(Income\)/);
    assert.match(text, /Expense Account: 5000 Cost of Inventory Sold \(Cost of Goods Sold\)/);
    assert.match(text, /Inventory Asset Account: 1300 Inventory Asset \(Other Current Asset\)/);
    assert.match(text, /Quantity On Hand: 12/);
  });

  it("shows an empty account slot as (none) and omits inventory fields on a service", async () => {
    const { client } = fakeClient();
    const text = (await handleGetItem(client, { id: "7" })).content[0].text;

    assert.match(text, /Expense Account: \(none\)/);
    assert.doesNotMatch(text, /Quantity On Hand/);
  });

  it("looks an item up by name through the shared item resolver", async () => {
    const { client, itemQueries } = fakeClient();
    const text = (await handleGetItem(client, { name: "consulting" })).content[0].text;

    assert.match(text, /ID: 7/);
    assert.equal(itemQueries.length, 1);
  });

  it("requires exactly one of id or name", async () => {
    const { client } = fakeClient();
    await assert.rejects(handleGetItem(client, {}), /exactly one of id or name/);
    await assert.rejects(handleGetItem(client, { id: "7", name: "Consulting" }), /exactly one of id or name/);
  });
});

describe("edit_item", () => {
  it("sends a sparse update carrying only the changed fields", async () => {
    const { client, updated } = fakeClient();
    const text = (await handleEditItem(client, {
      id: "7", unit_price: 120, income_account: "4100", draft: false,
    })).content[0].text;

    assert.deepEqual(updated[0], {
      Id: "7",
      SyncToken: "3",
      sparse: true,
      UnitPrice: 120,
      IncomeAccountRef: { value: "14", name: "Service Revenue" },
    });
    assert.match(text, /Item 7 updated successfully/);
    assert.doesNotMatch(text, /View in QuickBooks/);
  });

  it("deactivates with active=false", async () => {
    const { client, updated } = fakeClient();
    await handleEditItem(client, { id: "7", active: false, draft: false });
    assert.deepEqual(updated[0], { Id: "7", SyncToken: "3", sparse: true, Active: false });
  });

  it("previews before and after without writing", async () => {
    const { client, updated } = fakeClient();
    const text = (await handleEditItem(client, { id: "7", expense_account: "6000", sku: "SVC-1" })).content[0].text;

    assert.equal(updated.length, 0);
    assert.match(text, /DRAFT - Item Edit Preview/);
    assert.match(text, /ID: 7 \(Consulting, Service\)/);
    assert.match(text, /Before:\n {2}SKU: \(none\)\n {2}Expense Account: \(none\)\nAfter:\n {2}SKU: SVC-1\n {2}Expense Account: 6000 Supplies \(Expense\)/);
    assert.match(text, /not reclassified/);
  });

  it("refuses an asset account on a non-inventory item", async () => {
    const { client, updated } = fakeClient();
    await assert.rejects(
      handleEditItem(client, { id: "7", asset_account: "1300", draft: false }),
      /asset_account only applies to Inventory items; item 7 is Service/
    );
    assert.equal(updated.length, 0);
  });

  it("drops cached item lookups so a deactivated item stops resolving", async () => {
    const { client, itemQueries } = fakeClient();
    await resolveItem(client, "Consulting");
    await resolveItem(client, "Consulting");
    assert.equal(itemQueries.length, 1, "second lookup is served from cache");

    await handleEditItem(client, { id: "7", active: false, draft: false });
    await resolveItem(client, "Consulting");
    assert.equal(itemQueries.length, 2, "edit invalidated the item cache");
  });
});

describe("item tools — argument validation", () => {
  it("does not accept qty_on_hand on edit", async () => {
    const result = await executeTool("edit_item", { id: "8", qty_on_hand: 5 });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Unknown parameter "qty_on_hand"/);
  });

  it("requires type on create", async () => {
    const result = await executeTool("create_item", { name: "Consulting" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Missing required parameter "type"/);
  });
});
