// get_payment and edit_payment. Pins the read summary (applications, credits,
// unapplied, deposited), sparse header edits, and re-application: the complete
// Line array that is sent, the integer-cents limits, and the refusals.

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { handleGetPayment, handleEditPayment } from "../../src/tools/handlers/payment.js";
import { clearLookupCache } from "../../src/client/cache.js";
import { setOutputMode } from "../../src/utils/output.js";
import { executeTool } from "../../src/tools/index.js";

type Callback<T> = (err: unknown, result: T) => void;

const ACCOUNTS = [
  { Id: "10", Name: "Checking", FullyQualifiedName: "1010 Checking", AcctNum: "1010", AccountType: "Bank" },
  { Id: "4", Name: "Undeposited Funds", FullyQualifiedName: "Undeposited Funds", AccountType: "Other Current Asset", AccountSubType: "UndepositedFunds" },
  { Id: "60", Name: "Office Supplies", FullyQualifiedName: "6000 Office Supplies", AcctNum: "6000", AccountType: "Expense" },
];

// Invoice balances are what QBO reports *after* this payment's current
// applications: 100 has 250 total with 150 applied here → 100 open.
const INVOICES: Record<string, unknown> = {
  "100": { Id: "100", DocNumber: "INV-1", TotalAmt: 250, Balance: 100, CustomerRef: { value: "1", name: "North Cafe" } },
  "101": { Id: "101", DocNumber: "INV-2", TotalAmt: 50, Balance: 0, CustomerRef: { value: "1", name: "North Cafe" } },
  "102": { Id: "102", DocNumber: "INV-3", TotalAmt: 80, Balance: 80, CustomerRef: { value: "1", name: "North Cafe" } },
  "200": { Id: "200", DocNumber: "INV-9", TotalAmt: 500, Balance: 500, CustomerRef: { value: "2", name: "South Diner" } },
};

const PAYMENT = {
  Id: "900",
  SyncToken: "3",
  TxnDate: "2026-07-15",
  CustomerRef: { value: "1", name: "North Cafe" },
  DepositToAccountRef: { value: "4", name: "Undeposited Funds" },
  PaymentMethodRef: { value: "2", name: "Check" },
  PaymentRefNum: "4471",
  TotalAmt: 200,
  UnappliedAmt: 20,
  Line: [
    {
      Amount: 150,
      LinkedTxn: [{ TxnId: "100", TxnType: "Invoice" }],
      LineEx: { any: [{ name: "{http://schema.intuit.com/finance/v3}NameValue", value: { Name: "txnOpenBalance", Value: "250.00" } }] },
    },
    { Amount: 50, LinkedTxn: [{ TxnId: "101", TxnType: "Invoice" }] },
    { Amount: 20, LinkedTxn: [{ TxnId: "500", TxnType: "CreditMemo" }] },
  ],
};

function fakeClient(stored: Record<string, unknown> = PAYMENT) {
  const updated: Record<string, unknown>[] = [];
  const client = {
    findAccounts: (_c: object, cb: Callback<unknown>) => cb(null, { QueryResponse: { Account: ACCOUNTS } }),
    findPaymentMethods: (cb: Callback<unknown>) =>
      cb(null, { QueryResponse: { PaymentMethod: [{ Id: "2", Name: "Check" }, { Id: "1", Name: "Cash" }] } }),
    getInvoice: (id: string, cb: Callback<unknown>) =>
      INVOICES[id] ? cb(null, structuredClone(INVOICES[id])) : cb(new Error(`Invoice ${id} not found`), null),
    getPayment: (_id: string, cb: Callback<unknown>) => cb(null, structuredClone(stored)),
    updatePayment: (p: Record<string, unknown>, cb: Callback<unknown>) => {
      updated.push(p);
      cb(null, { Id: p.Id, SyncToken: "4", UnappliedAmt: 0 });
    },
  } as unknown as QuickBooks;
  return { client, updated };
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

describe("get_payment", () => {
  it("shows header, applications with credits signed, and the unapplied amount", async () => {
    const { client } = fakeClient();
    const out = text(await handleGetPayment(client, { id: "900" }));
    assert.match(out, /Customer: North Cafe/);
    assert.match(out, /Deposit to: Undeposited Funds/);
    assert.match(out, /Payment method: Check/);
    assert.match(out, /Reference no\.: 4471/);
    assert.match(out, /Invoice 100: \$150\.00/);
    assert.match(out, /CreditMemo 500: -\$20\.00/);
    assert.match(out, /Applied to invoices: \$200\.00/);
    assert.match(out, /Credits used: \$20\.00/);
    assert.match(out, /Unapplied: \$20\.00/);
    assert.doesNotMatch(out, /Deposited:/);
  });

  it("says when the payment has been deposited", async () => {
    const { client } = fakeClient({ ...PAYMENT, LinkedTxn: [{ TxnId: "77", TxnType: "Deposit" }] });
    assert.match(text(await handleGetPayment(client, { id: "900" })), /Deposited: yes — on Deposit #77/);
  });

  it("names Undeposited Funds when no deposit account is on the record", async () => {
    const { DepositToAccountRef: _drop, ...noAcct } = PAYMENT;
    const { client } = fakeClient(noAcct);
    assert.match(text(await handleGetPayment(client, { id: "900" })), /QuickBooks treats this as Undeposited Funds/);
  });
});

describe("edit_payment — header", () => {
  it("sends a sparse header-only update with CustomerRef and no Line", async () => {
    const { client, updated } = fakeClient();
    await handleEditPayment(client, {
      id: "900", draft: false, memo: "corrected", reference_no: "4472",
      deposit_to_account: "1010", payment_method: "Cash", txn_date: "2026-07-16",
    });
    assert.deepEqual(updated[0], {
      Id: "900",
      SyncToken: "3",
      sparse: true,
      CustomerRef: { value: "1", name: "North Cafe" },
      TxnDate: "2026-07-16",
      PrivateNote: "corrected",
      PaymentRefNum: "4472",
      DepositToAccountRef: { value: "10", name: "1010 Checking" },
      PaymentMethodRef: { value: "1", name: "Cash" },
    });
  });

  it("previews without writing", async () => {
    const { client, updated } = fakeClient();
    const out = text(await handleEditPayment(client, { id: "900", deposit_to_account: "1010" }));
    assert.match(out, /DRAFT - Payment Edit Preview/);
    assert.match(out, /Deposit to: Undeposited Funds → 1010 Checking/);
    assert.equal(updated.length, 0);
  });

  it("refuses a non-bank deposit account and an empty edit", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleEditPayment(client, { id: "900", deposit_to_account: "6000" })), /No Bank-type account/);
    assert.match(await reject(() => handleEditPayment(client, { id: "900" })), /No changes/);
  });

  it("refuses any edit to a deposited payment", async () => {
    const { client, updated } = fakeClient({ ...PAYMENT, LinkedTxn: [{ TxnId: "77", TxnType: "Deposit" }] });
    assert.match(await reject(() => handleEditPayment(client, { id: "900", memo: "x" })), /has been deposited \(Deposit #77\)/);
    assert.equal(updated.length, 0);
  });
});

describe("edit_payment — re-application", () => {
  it("sends the complete Line array: changed, untouched, credit, and new lines, without LineEx", async () => {
    const { client, updated } = fakeClient();
    await handleEditPayment(client, {
      id: "900", draft: false,
      applications: [{ invoice_id: "100", amount: 120 }, { invoice_id: "102", amount: 50 }],
    });
    assert.deepEqual(updated[0].Line, [
      { Amount: 120, LinkedTxn: [{ TxnId: "100", TxnType: "Invoice" }] },
      { Amount: 50, LinkedTxn: [{ TxnId: "101", TxnType: "Invoice" }] },
      { Amount: 20, LinkedTxn: [{ TxnId: "500", TxnType: "CreditMemo" }] },
      { Amount: 50, LinkedTxn: [{ TxnId: "102", TxnType: "Invoice" }] },
    ]);
    assert.ok(!("TotalAmt" in updated[0]));
  });

  it("drops a line set to 0 and reports the unapplied remainder", async () => {
    const { client, updated } = fakeClient();
    const out = text(await handleEditPayment(client, { id: "900", applications: [{ invoice_id: "101", amount: 0 }] }));
    assert.match(out, /Invoice 101 \(#INV-2\): \$50\.00 → \$0\.00 \(removed\); invoice balance \$0\.00 → \$50\.00/);
    assert.match(out, /Invoice 100: \$150\.00 → \$150\.00 \(unchanged\)/);
    assert.match(out, /CreditMemo 500: -\$20\.00 \(unchanged\)/);
    assert.match(out, /Unapplied: \$20\.00 → \$70\.00/);
    assert.match(out, /UNAPPLIED: \$70\.00/);
    assert.equal(updated.length, 0);

    await handleEditPayment(client, { id: "900", draft: false, applications: [{ invoice_id: "101", amount: 0 }] });
    assert.deepEqual((updated[0].Line as Array<{ LinkedTxn: Array<{ TxnId: string }> }>).map(l => l.LinkedTxn[0].TxnId), ["100", "500"]);
  });

  it("lets an invoice take its open balance plus what this payment already applies", async () => {
    // Invoice 100: 100 open + 150 from this payment = 250 available.
    // Raising it by 20 uses exactly the 20 that was unapplied.
    const { client, updated } = fakeClient();
    await handleEditPayment(client, { id: "900", draft: false, applications: [{ invoice_id: "100", amount: 170 }] });
    assert.equal((updated[0].Line as Array<{ Amount: number }>)[0].Amount, 170);
  });

  it("refuses more than the invoice can take", async () => {
    const { client } = fakeClient();
    assert.match(
      await reject(() => handleEditPayment(client, { id: "900", applications: [{ invoice_id: "102", amount: 80.01 }] })),
      /exceeds what it can take \(\$80\.00 open \+ \$0\.00 already from this payment = \$80\.00\)/
    );
  });

  it("refuses applications that exceed the payment total", async () => {
    // 150 + 50 + 30 − 20 credit = 210 > 200.
    const { client } = fakeClient();
    assert.match(
      await reject(() => handleEditPayment(client, { id: "900", applications: [{ invoice_id: "102", amount: 30 }] })),
      /Applications total \$210\.00 net of credits, more than the payment's \$200\.00/
    );
  });

  it("refuses credits that would exceed what is applied to invoices", async () => {
    const { client } = fakeClient();
    assert.match(
      await reject(() => handleEditPayment(client, {
        id: "900", applications: [{ invoice_id: "100", amount: 0 }, { invoice_id: "101", amount: 0 }],
      })),
      /Credits used \(\$20\.00\) would exceed/
    );
  });

  it("refuses another customer's invoice, sub-cent and negative amounts, and duplicates", async () => {
    const { client } = fakeClient();
    assert.match(await reject(() => handleEditPayment(client, { id: "900", applications: [{ invoice_id: "200", amount: 1 }] })), /belongs to customer "South Diner"/);
    assert.match(await reject(() => handleEditPayment(client, { id: "900", applications: [{ invoice_id: "100", amount: 1.001 }] })), /decimal places/);
    assert.match(await reject(() => handleEditPayment(client, { id: "900", applications: [{ invoice_id: "100", amount: -1 }] })), /must not be negative/);
    assert.match(await reject(() => handleEditPayment(client, {
      id: "900", applications: [{ invoice_id: "100", amount: 1 }, { invoice_id: "100", amount: 2 }],
    })), /listed more than once/);
    assert.match(await reject(() => handleEditPayment(client, { id: "900", applications: [{ invoice_id: "102", amount: 0 }] })), /nothing to remove/);
  });

  it("refuses to re-apply a payment with lines it does not model", async () => {
    const { client } = fakeClient({
      ...PAYMENT,
      Line: [...PAYMENT.Line, { Amount: 5, LinkedTxn: [{ TxnId: "600", TxnType: "JournalEntry" }] }],
    });
    assert.match(
      await reject(() => handleEditPayment(client, { id: "900", applications: [{ invoice_id: "100", amount: 100 }] })),
      /linked to JournalEntry, which this tool does not re-apply/
    );
    // Header edits on the same payment still go through.
    assert.match(text(await handleEditPayment(client, { id: "900", memo: "ok" })), /Memo: \(none\) → ok/);
  });
});

describe("payment schemas", () => {
  it("reject an application without an amount before any handler runs", async () => {
    const result = await executeTool("edit_payment", { id: "900", applications: [{ invoice_id: "100" }] });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Invalid arguments/);
  });
});
