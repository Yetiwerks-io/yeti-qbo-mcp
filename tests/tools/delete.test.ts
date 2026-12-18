import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { handleDeleteEntity } from "../../src/tools/handlers/delete.js";
import {
  issueConfirmationToken,
  verifyConfirmationToken,
  resetConfirmationState,
  CONFIRMATION_TTL_MS,
  type ConfirmationTarget,
} from "../../src/utils/confirmation.js";

type Callback<T> = (err: unknown, result: T) => void;

// A read of an expense comes back with read-only extension blocks QBO will not
// accept as input. Echoing this body back at the delete endpoint is what used to
// fail validation, so the fixture keeps one to prove it never leaves.
const EXPENSE = {
  Id: "42",
  SyncToken: "3",
  TxnDate: "2026-06-15",
  PaymentType: "Check",
  TotalAmt: 100.0,
  EntityRef: { value: "7", name: "Acme Supply" },
  PrivateNote: "Synthetic fixture",
  PurchaseEx: {
    any: [
      {
        name: "{http://schema.intuit.com/finance/v3}NameValue",
        declaredType: "com.intuit.schema.finance.v3.NameValue",
        scope: "javax.xml.bind.JAXBElement$GlobalScope",
        value: { Name: "TxnType", Value: "54" },
        nil: false,
        globalScope: true,
        typeSubstituted: false,
      },
    ],
  },
};

type Entity = Record<string, unknown>;
type Call = { method: string; body: unknown };

/**
 * A fake client whose records live in `store`, keyed by get-method. Every write
 * method records its body and, like QBO, advances the SyncToken (or removes the
 * record on delete), so a replayed token meets a changed record.
 */
function fakeClient(store: Record<string, Entity | null>) {
  const calls: { reads: string[]; writes: Call[] } = { reads: [], writes: [] };
  const getters = ["getPurchase", "getInvoice", "getSalesReceipt", "getPayment", "getBillPayment", "getCustomer", "getVendor", "getEmployee", "getItem", "getJournalEntry", "getRefundReceipt", "getEstimate", "getCreditMemo"];
  const writers: Record<string, string> = {
    deletePurchase: "getPurchase",
    deleteInvoice: "getInvoice",
    voidInvoice: "getInvoice",
    deleteSalesReceipt: "getSalesReceipt",
    updateSalesReceipt: "getSalesReceipt",
    deletePayment: "getPayment",
    updatePayment: "getPayment",
    updateBillPayment: "getBillPayment",
    updateCustomer: "getCustomer",
    updateVendor: "getVendor",
    updateEmployee: "getEmployee",
    updateItem: "getItem",
    deleteJournalEntry: "getJournalEntry",
    updateRefundReceipt: "getRefundReceipt",
    deleteEstimate: "getEstimate",
    deleteCreditMemo: "getCreditMemo",
  };
  const client: Record<string, unknown> = {};
  for (const g of getters) {
    client[g] = (id: string, cb: Callback<unknown>) => {
      calls.reads.push(id);
      const e = store[g];
      if (e === undefined) cb(new Error("not found"), null);
      else cb(null, e);
    };
  }
  for (const [w, g] of Object.entries(writers)) {
    client[w] = (body: unknown, cb: Callback<unknown>) => {
      // Snapshot: node-quickbooks mutates some bodies after the call.
      calls.writes.push({ method: w, body: typeof body === "object" ? structuredClone(body) : body });
      const e = store[g];
      if (w.startsWith("delete")) store[g] = undefined as unknown as null;
      else if (e) store[g] = { ...e, SyncToken: String(Number(e.SyncToken) + 1) };
      cb(null, {});
    };
  }
  return { client: client as unknown as QuickBooks, calls };
}

function text(result: { content: Array<{ text: string }> }): string {
  return result.content[0].text;
}

function tokenFrom(result: { content: Array<{ text: string }> }): string {
  const m = /confirmation_token: (\S+)/.exec(text(result));
  assert.ok(m, `no token in:\n${text(result)}`);
  return m[1];
}

/** Preview, then confirm with the issued token. */
async function previewAndConfirm(client: QuickBooks, args: { entity_type: string; id: string; action?: string }) {
  const preview = await handleDeleteEntity(client, args);
  return handleDeleteEntity(client, { ...args, confirmation_token: tokenFrom(preview) });
}

const INVOICE = { Id: "9", SyncToken: "2", TxnDate: "2026-06-15", DocNumber: "1001", TotalAmt: 100.0, Balance: 100.0, CustomerRef: { value: "3", name: "Northwind Trading" }, InvoiceEx: { any: [] } };
const SALES_RECEIPT = { Id: "11", SyncToken: "1", TxnDate: "2026-06-15", TotalAmt: 100.0, CustomerRef: { value: "3", name: "Northwind Trading" } };
const PAYMENT = { Id: "12", SyncToken: "0", TxnDate: "2026-06-15", TotalAmt: 100.0, UnappliedAmt: 0, CustomerRef: { value: "3", name: "Northwind Trading" }, Line: [{ Amount: 100.0, LinkedTxn: [{ TxnId: "9", TxnType: "Invoice" }] }] };
const CUSTOMER = { Id: "3", SyncToken: "5", DisplayName: "Northwind Trading", Balance: 0, Active: true };
const ITEM = { Id: "20", SyncToken: "1", Name: "Widget", Type: "Service", UnitPrice: 100.0, Active: true };

let savedSecret: string | undefined;
beforeEach(() => {
  savedSecret = process.env.QBO_CONFIRM_SECRET;
  delete process.env.QBO_CONFIRM_SECRET;
  resetConfirmationState();
});
afterEach(() => {
  if (savedSecret === undefined) delete process.env.QBO_CONFIRM_SECRET;
  else process.env.QBO_CONFIRM_SECRET = savedSecret;
  resetConfirmationState();
});

describe("handleDeleteEntity — preview never writes", () => {
  it("previews with a token and writes nothing when no token is given", async () => {
    const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE } });
    const result = await handleDeleteEntity(client, { entity_type: "expense", id: "42" });

    assert.equal(calls.writes.length, 0);
    assert.match(text(result), /Expense #42 — Acme Supply/);
    assert.match(text(result), /permanently DELETED/);
    assert.match(text(result), /confirmation_token: \S+\.\S+/);
    assert.match(text(result), /Expires: \d{4}-\d\d-\d\dT/);
    assert.match(text(result), /Nothing has been changed yet/);
  });

  it("confirm=true without a token still only previews, and says why", async () => {
    const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE } });
    const result = await handleDeleteEntity(client, { entity_type: "expense", id: "42", confirm: true });

    assert.equal(calls.writes.length, 0);
    assert.match(text(result), /^Nothing was changed\. delete_entity no longer acts on confirm=true alone/);
    assert.match(text(result), /confirmation_token: /);
  });

  it("an empty confirmation_token is treated as no token", async () => {
    const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE } });
    const result = await handleDeleteEntity(client, { entity_type: "expense", id: "42", confirmation_token: "  " });
    assert.equal(calls.writes.length, 0);
    assert.match(text(result), /confirmation_token: /);
  });

  it("describes the default and the alternative for a voidable type", async () => {
    const { client } = fakeClient({ getInvoice: { ...INVOICE } });
    const result = await handleDeleteEntity(client, { entity_type: "invoice", id: "9" });
    assert.match(text(result), /Invoice #9 — Northwind Trading/);
    assert.match(text(result), /Action: void — this invoice will be VOIDED \(amounts zeroed, record kept\)/);
    assert.match(text(result), /action="delete" \(permanently DELETED\)/);
  });

  it("describes a deactivation as reversible", async () => {
    const { client } = fakeClient({ getCustomer: { ...CUSTOMER } });
    const result = await handleDeleteEntity(client, { entity_type: "customer", id: "3" });
    assert.match(text(result), /Customer #3 — Northwind Trading/);
    assert.match(text(result), /Open balance: \$0\.00/);
    assert.match(text(result), /made INACTIVE \(reversible\)/);
  });

  it("summarizes a received payment", async () => {
    const { client } = fakeClient({ getPayment: { ...PAYMENT } });
    const result = await handleDeleteEntity(client, { entity_type: "payment", id: "12" });
    assert.match(text(result), /Payment #12 — Northwind Trading/);
    assert.match(text(result), /Total: \$100\.00/);
    assert.match(text(result), /Applied to: 1 transaction/);
    assert.match(text(result), /will be VOIDED/);
  });

  it("issues no token for a record that is already inactive", async () => {
    const { client, calls } = fakeClient({ getItem: { ...ITEM, Active: false } });
    const result = await handleDeleteEntity(client, { entity_type: "item", id: "20" });
    assert.match(text(result), /already inactive/);
    assert.doesNotMatch(text(result), /confirmation_token:/);
    assert.equal(calls.writes.length, 0);
  });
});

describe("handleDeleteEntity — exact bodies sent", () => {
  it("deletes with a minimal Id + SyncToken body, never the read entity", async () => {
    const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE } });
    const result = await previewAndConfirm(client, { entity_type: "expense", id: "42" });

    assert.equal(calls.writes.length, 1);
    assert.equal(calls.writes[0].method, "deletePurchase");
    const body = calls.writes[0].body;
    // An object, not the bare id string: a string makes node-quickbooks re-read
    // the entity and post the whole thing back.
    assert.equal(typeof body, "object");
    assert.deepEqual(body, { Id: "42", SyncToken: "3" });
    // Belt and braces: nothing from the read leaked into the request.
    assert.doesNotMatch(JSON.stringify(body), /PurchaseEx|javax\.xml\.bind/);
    assert.equal(text(result), "Deleted Expense #42.");
  });

  it("voids an invoice through operation=void with a minimal object body", async () => {
    const { client, calls } = fakeClient({ getInvoice: { ...INVOICE } });
    const result = await previewAndConfirm(client, { entity_type: "invoice", id: "9" });
    assert.deepEqual(calls.writes, [{ method: "voidInvoice", body: { Id: "9", SyncToken: "2" } }]);
    assert.equal(text(result), "Voided Invoice #9.");
  });

  it("deletes an invoice when action=delete is chosen", async () => {
    const { client, calls } = fakeClient({ getInvoice: { ...INVOICE } });
    await previewAndConfirm(client, { entity_type: "invoice", id: "9", action: "delete" });
    assert.deepEqual(calls.writes, [{ method: "deleteInvoice", body: { Id: "9", SyncToken: "2" } }]);
  });

  it("voids a sales receipt with a sparse update carrying void: true", async () => {
    const { client, calls } = fakeClient({ getSalesReceipt: { ...SALES_RECEIPT } });
    await previewAndConfirm(client, { entity_type: "sales_receipt", id: "11" });
    assert.deepEqual(calls.writes, [
      { method: "updateSalesReceipt", body: { Id: "11", SyncToken: "1", sparse: true, void: true } },
    ]);
  });

  it("voids a received payment the same way", async () => {
    const { client, calls } = fakeClient({ getPayment: { ...PAYMENT } });
    await previewAndConfirm(client, { entity_type: "payment", id: "12" });
    assert.deepEqual(calls.writes, [
      { method: "updatePayment", body: { Id: "12", SyncToken: "0", sparse: true, void: true } },
    ]);
  });

  it("voids a refund receipt by default, and deletes an estimate or credit memo", async () => {
    const refund = { Id: "21", SyncToken: "2", TxnDate: "2026-06-15", TotalAmt: 100.0 };
    const { client, calls } = fakeClient({
      getRefundReceipt: refund,
      getEstimate: { ...refund, Id: "22" },
      getCreditMemo: { ...refund, Id: "23" },
    });
    await previewAndConfirm(client, { entity_type: "refund_receipt", id: "21" });
    await previewAndConfirm(client, { entity_type: "estimate", id: "22" });
    await previewAndConfirm(client, { entity_type: "credit_memo", id: "23" });
    assert.deepEqual(calls.writes, [
      { method: "updateRefundReceipt", body: { Id: "21", SyncToken: "2", sparse: true, void: true } },
      { method: "deleteEstimate", body: { Id: "22", SyncToken: "2" } },
      { method: "deleteCreditMemo", body: { Id: "23", SyncToken: "2" } },
    ]);
  });

  it("deactivates a name-list record with a sparse Active: false", async () => {
    const { client, calls } = fakeClient({ getCustomer: { ...CUSTOMER } });
    const result = await previewAndConfirm(client, { entity_type: "customer", id: "3" });
    assert.deepEqual(calls.writes, [
      { method: "updateCustomer", body: { Id: "3", SyncToken: "5", sparse: true, Active: false } },
    ]);
    assert.match(text(result), /^Deactivated Customer #3\./);
  });

  it("coerces a numeric SyncToken to a string", async () => {
    const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE, Id: 42, SyncToken: 0 } });
    await previewAndConfirm(client, { entity_type: "expense", id: "42" });
    assert.deepEqual(calls.writes[0].body, { Id: "42", SyncToken: "0" });
  });

  it("falls back to SyncToken 0 when the read carries none", async () => {
    const { client, calls } = fakeClient({ getPurchase: { Id: "42", SyncToken: "  ", TxnDate: "2026-06-15" } });
    await previewAndConfirm(client, { entity_type: "expense", id: "42" });
    assert.deepEqual(calls.writes[0].body, { Id: "42", SyncToken: "0" });
  });

  it("refuses to issue a token when the read returns no Id", async () => {
    const { client, calls } = fakeClient({ getPurchase: { SyncToken: "3" } });
    await assert.rejects(() => handleDeleteEntity(client, { entity_type: "expense", id: "42" }), /no Id/);
    assert.equal(calls.writes.length, 0);
  });
});

describe("handleDeleteEntity — argument checks", () => {
  it("rejects an unknown entity_type before touching the API", async () => {
    const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE } });
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "widget", id: "42", confirm: true }),
      /Invalid entity_type/
    );
    assert.equal(calls.reads.length, 0);
  });

  it("rejects an action the type does not support, naming the allowed ones", async () => {
    const { client, calls } = fakeClient({ getCustomer: { ...CUSTOMER }, getJournalEntry: { Id: "5", SyncToken: "0" } });
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "customer", id: "3", action: "delete" }),
      /Allowed for customer: deactivate/
    );
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "journal_entry", id: "5", action: "void" }),
      /Allowed for journal_entry: delete/
    );
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "invoice", id: "9", action: "shred" }),
      /Invalid action "shred"/
    );
    assert.equal(calls.reads.length, 0);
  });
});

describe("handleDeleteEntity — token verification", () => {
  it("is single use", async () => {
    // A store whose record never changes, so only the nonce can stop a replay.
    const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE } });
    const token = tokenFrom(await handleDeleteEntity(client, { entity_type: "expense", id: "42" }));
    (client as unknown as Record<string, unknown>).deletePurchase = (body: unknown, cb: Callback<unknown>) => {
      calls.writes.push({ method: "deletePurchase", body });
      cb(null, {});
    };
    await handleDeleteEntity(client, { entity_type: "expense", id: "42", confirmation_token: token });
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "expense", id: "42", confirmation_token: token }),
      /already been used.*Nothing was changed.*without confirmation_token/
    );
    assert.equal(calls.writes.length, 1);
  });

  it("refuses when the record changed between preview and confirm", async () => {
    const store: Record<string, Entity | null> = { getInvoice: { ...INVOICE } };
    const { client, calls } = fakeClient(store);
    const token = tokenFrom(await handleDeleteEntity(client, { entity_type: "invoice", id: "9" }));
    store.getInvoice = { ...INVOICE, SyncToken: "3", TotalAmt: 200.0 };
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "invoice", id: "9", confirmation_token: token }),
      /changed after the preview \(SyncToken 2 → 3\).*Nothing was changed/
    );
    assert.equal(calls.writes.length, 0);
  });

  it("is bound to the entity id", async () => {
    const { client, calls } = fakeClient({ getInvoice: { ...INVOICE } });
    const token = tokenFrom(await handleDeleteEntity(client, { entity_type: "invoice", id: "9" }));
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "invoice", id: "10", confirmation_token: token }),
      /issued for id "9"/
    );
    assert.equal(calls.writes.length, 0);
  });

  it("is bound to the entity type", async () => {
    const { client, calls } = fakeClient({ getInvoice: { ...INVOICE }, getSalesReceipt: { ...SALES_RECEIPT, Id: "9", SyncToken: "2" } });
    const token = tokenFrom(await handleDeleteEntity(client, { entity_type: "invoice", id: "9" }));
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "sales_receipt", id: "9", confirmation_token: token }),
      /issued for entity_type "invoice"/
    );
    assert.equal(calls.writes.length, 0);
  });

  it("is bound to the action: a void preview cannot authorize a delete", async () => {
    const { client, calls } = fakeClient({ getInvoice: { ...INVOICE } });
    const token = tokenFrom(await handleDeleteEntity(client, { entity_type: "invoice", id: "9" }));
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "invoice", id: "9", action: "delete", confirmation_token: token }),
      /issued for action "void"/
    );
    assert.equal(calls.writes.length, 0);
  });

  it("refuses a tampered signature", async () => {
    const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE } });
    const token = tokenFrom(await handleDeleteEntity(client, { entity_type: "expense", id: "42" }));
    const [payload, sig] = token.split(".");
    // Change the first character: every bit of it is signature data. (The last
    // character also carries base64 padding bits, so flipping it can leave the
    // decoded bytes unchanged.)
    const flipped = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "expense", id: "42", confirmation_token: `${payload}.${flipped}` }),
      /not valid/
    );
    assert.equal(calls.writes.length, 0);
  });

  it("refuses a non-canonical spelling of a valid signature", async () => {
    const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE } });
    const token = tokenFrom(await handleDeleteEntity(client, { entity_type: "expense", id: "42" }));
    const [payload, sig] = token.split(".");
    // A 32-byte HMAC is 43 base64url characters; the last one has two padding
    // bits. Setting them gives a different string that decodes to the same bytes.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet.indexOf(sig[sig.length - 1]);
    const variant = sig.slice(0, -1) + alphabet[last | 0b11];
    assert.notEqual(variant, sig);
    assert.deepEqual(Buffer.from(variant, "base64url"), Buffer.from(sig, "base64url"));
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "expense", id: "42", confirmation_token: `${payload}.${variant}` }),
      /not valid/
    );
    assert.equal(calls.writes.length, 0);
  });

  it("refuses a payload edited to point elsewhere, even with its old signature", async () => {
    const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE } });
    const token = tokenFrom(await handleDeleteEntity(client, { entity_type: "expense", id: "42" }));
    const [payload, sig] = token.split(".");
    const p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    p.exp += 10 * CONFIRMATION_TTL_MS;
    const forged = Buffer.from(JSON.stringify(p)).toString("base64url");
    await assert.rejects(
      () => handleDeleteEntity(client, { entity_type: "expense", id: "42", confirmation_token: `${forged}.${sig}` }),
      /not valid/
    );
    assert.equal(calls.writes.length, 0);
  });

  for (const garbage of ["garbage", "a.b.c", "!!!.???", ".", "abc.", `${Buffer.from("{not json").toString("base64url")}.sig`]) {
    it(`refuses a garbage token without throwing a parse error: ${JSON.stringify(garbage)}`, async () => {
      const { client, calls } = fakeClient({ getPurchase: { ...EXPENSE } });
      await assert.rejects(
        () => handleDeleteEntity(client, { entity_type: "expense", id: "42", confirmation_token: garbage }),
        /^Error: Refused: The confirmation_token is not valid/
      );
      assert.equal(calls.writes.length, 0);
    });
  }
});

describe("confirmation tokens", () => {
  const target: ConfirmationTarget = { entityType: "invoice", id: "9", action: "void", syncToken: "2", realmId: "r1" };

  it("expires after the TTL", () => {
    const now = 1_800_000_000_000;
    const { token, expiresAt } = issueConfirmationToken(target, now);
    assert.equal(expiresAt, now + CONFIRMATION_TTL_MS);
    const v = verifyConfirmationToken(token, target, now + CONFIRMATION_TTL_MS + 1);
    assert.equal(v.ok, false);
    assert.equal(!v.ok && v.reason, "expired");
    // Still good one millisecond before.
    assert.equal(verifyConfirmationToken(token, target, now + CONFIRMATION_TTL_MS).ok, true);
  });

  it("is bound to the company", () => {
    const { token } = issueConfirmationToken(target);
    const v = verifyConfirmationToken(token, { ...target, realmId: "r2" });
    assert.equal(!v.ok && v.reason, "wrong_target");
  });

  it("does not survive a key reset without QBO_CONFIRM_SECRET", () => {
    const { token } = issueConfirmationToken(target);
    resetConfirmationState();
    const v = verifyConfirmationToken(token, target);
    assert.equal(!v.ok && v.reason, "invalid");
  });

  it("is portable across a key reset (another container) with QBO_CONFIRM_SECRET", () => {
    process.env.QBO_CONFIRM_SECRET = "test-secret-not-real";
    const { token } = issueConfirmationToken(target);
    resetConfirmationState();
    assert.equal(verifyConfirmationToken(token, target).ok, true);
  });

  it("is refused by a server holding a different QBO_CONFIRM_SECRET", () => {
    process.env.QBO_CONFIRM_SECRET = "test-secret-one";
    const { token } = issueConfirmationToken(target);
    process.env.QBO_CONFIRM_SECRET = "test-secret-two";
    assert.equal(verifyConfirmationToken(token, target).ok, false);
  });

  it("never throws on non-string input", () => {
    for (const bad of [undefined, null, 42, {}, []]) {
      const v = verifyConfirmationToken(bad, target);
      assert.equal(!v.ok && v.reason, "invalid");
    }
  });
});
