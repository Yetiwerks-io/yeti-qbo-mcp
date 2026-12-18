// Tests for the tools ported from intuit/quickbooks-online-mcp-server
// (Apache-2.0; see NOTICE): terms, payment methods, tax lists, form PDFs,
// budgets, preferences. All fixtures are invented.

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type QuickBooks from "node-quickbooks";

import { handleCreateTerm, handleEditTerm } from "../../src/tools/handlers/term.js";
import { handleCreatePaymentMethod, handleEditPaymentMethod } from "../../src/tools/handlers/payment-method.js";
import { handleListTaxCodes, handleListTaxRates, handleListTaxAgencies } from "../../src/tools/handlers/tax.js";
import { handleGetFormPdf, resolvePdfOutputPath } from "../../src/tools/handlers/form-pdf.js";
import { handleListBudgets } from "../../src/tools/handlers/budget.js";
import { handleGetPreferences } from "../../src/tools/handlers/preferences.js";
import { executeTool } from "../../src/tools/index.js";
import { toolDefinitions } from "../../src/tools/definitions.js";
import { toolCategory, getEnabledToolDefinitions } from "../../src/tools/safety.js";
import { setOutputMode } from "../../src/utils/output.js";

type Callback = (err: unknown, result: unknown) => void;
type Result = { content: Array<{ type: string; text: string }> };
const text = (r: Result) => r.content.map((c) => c.text).join("\n");
const q = (key: string, rows: unknown[]) => ({ QueryResponse: { [key]: rows } });

afterEach(() => setOutputMode("stdio"));

// ---------------------------------------------------------------- terms

const TERMS = [
  { Id: "1", SyncToken: "0", Name: "Net 30", Type: "STANDARD", DueDays: 30, Active: true },
  { Id: "2", SyncToken: "4", Name: "Due 15th", Type: "DATE_DRIVEN", DayOfMonthDue: 15, Active: true },
];

function termClient() {
  const created: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];
  const client = {
    findTerms: (_c: unknown, cb: Callback) => cb(null, q("Term", TERMS)),
    getTerm: (id: string, cb: Callback) => cb(null, structuredClone(TERMS.find((t) => t.Id === id))),
    createTerm: (b: Record<string, unknown>, cb: Callback) => { created.push(b); cb(null, { Id: "9", SyncToken: "0", ...b }); },
    updateTerm: (b: Record<string, unknown>, cb: Callback) => { updated.push(b); cb(null, { ...b, SyncToken: "5" }); },
  } as unknown as QuickBooks;
  return { client, created, updated };
}

describe("create_term", () => {
  it("previews by default and writes nothing", async () => {
    const { client, created } = termClient();
    const r = await handleCreateTerm(client, { name: "Net 45", due_days: 45 });
    assert.equal(created.length, 0);
    assert.match(text(r), /DRAFT - Term Preview/);
    assert.match(text(r), /Due in \(days\): 45/);
  });

  it("creates a STANDARD term with exactly the fields given", async () => {
    const { client, created } = termClient();
    await handleCreateTerm(client, { name: " 2/10 Net 30 ", due_days: 30, discount_percent: 2, discount_days: 10, draft: false });
    assert.deepEqual(created, [{ Name: "2/10 Net 30", DueDays: 30, DiscountPercent: 2, DiscountDays: 10, Type: "STANDARD" }]);
  });

  it("creates a DATE_DRIVEN term", async () => {
    const { client, created } = termClient();
    await handleCreateTerm(client, { name: "Due 10th", type: "date_driven", day_of_month_due: 10, due_next_month_days: 5, draft: false });
    assert.deepEqual(created, [{ Name: "Due 10th", DayOfMonthDue: 10, DueNextMonthDays: 5, Type: "DATE_DRIVEN" }]);
  });

  it("refuses fields of the other term type", async () => {
    const { client } = termClient();
    await assert.rejects(() => handleCreateTerm(client, { name: "X", due_days: 30, day_of_month_due: 5 }), /does not apply to a STANDARD term/);
  });

  it("refuses a discount with no discount window, and one later than the due date", async () => {
    const { client } = termClient();
    await assert.rejects(() => handleCreateTerm(client, { name: "X", due_days: 30, discount_percent: 2 }), /needs discount_days/);
    await assert.rejects(() => handleCreateTerm(client, { name: "X", due_days: 10, discount_percent: 2, discount_days: 15 }), /cannot be later/);
  });

  it("range-checks numbers", async () => {
    const { client } = termClient();
    await assert.rejects(() => handleCreateTerm(client, { name: "X", due_days: 2.5 }), /whole number/);
    await assert.rejects(() => handleCreateTerm(client, { name: "X", due_days: 30, discount_percent: 101, discount_days: 5 }), /0-100/);
    await assert.rejects(() => handleCreateTerm(client, { name: "X", type: "DATE_DRIVEN", day_of_month_due: 32 }), /1 to 31/);
  });

  it("refuses a duplicate name, case-insensitively", async () => {
    const { client, created } = termClient();
    await assert.rejects(() => handleCreateTerm(client, { name: "net 30", due_days: 30, draft: false }), /already exists \(Id 1\)/);
    assert.equal(created.length, 0);
  });

  it("requires due_days on a STANDARD term", async () => {
    const { client } = termClient();
    await assert.rejects(() => handleCreateTerm(client, { name: "X" }), /needs due_days/);
  });
});

describe("edit_term", () => {
  it("fetches the SyncToken and sends a sparse update", async () => {
    const { client, updated } = termClient();
    const r = await handleEditTerm(client, { id: "1", due_days: 45, draft: false });
    assert.deepEqual(updated, [{ Id: "1", SyncToken: "0", sparse: true, DueDays: 45 }]);
    assert.match(text(r), /Term/);
  });

  it("previews before/after without writing", async () => {
    const { client, updated } = termClient();
    const r = await handleEditTerm(client, { id: "1", due_days: 45, active: false });
    assert.equal(updated.length, 0);
    assert.match(text(r), /Before:\n {2}Due in \(days\): 30\n {2}Active: true\nAfter:\n {2}Due in \(days\): 45\n {2}Active: false/);
  });

  it("checks fields against the stored type and the merged values", async () => {
    const { client } = termClient();
    await assert.rejects(() => handleEditTerm(client, { id: "2", due_days: 10 }), /does not apply to a DATE_DRIVEN term/);
    await assert.rejects(() => handleEditTerm(client, { id: "1", discount_days: 40 }), /cannot be later than due_days \(30\)/);
  });

  it("allows keeping its own name, refuses another term's", async () => {
    const { client } = termClient();
    await handleEditTerm(client, { id: "1", name: "NET 30" });
    await assert.rejects(() => handleEditTerm(client, { id: "1", name: "Due 15th" }), /already exists/);
  });

  it("refuses an edit that changes nothing", async () => {
    const { client } = termClient();
    await assert.rejects(() => handleEditTerm(client, { id: "1" }), /Nothing to change/);
  });
});

// ---------------------------------------------------------------- payment methods

const METHODS = [
  { Id: "1", SyncToken: "2", Name: "Check", Type: "NON_CREDIT_CARD", Active: true },
  { Id: "2", SyncToken: "0", Name: "Visa", Type: "CREDIT_CARD", Active: true },
];

function methodClient() {
  const created: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];
  const client = {
    findPaymentMethods: (_c: unknown, cb: Callback) => cb(null, q("PaymentMethod", METHODS)),
    getPaymentMethod: (id: string, cb: Callback) => cb(null, structuredClone(METHODS.find((m) => m.Id === id))),
    createPaymentMethod: (b: Record<string, unknown>, cb: Callback) => { created.push(b); cb(null, { Id: "7", SyncToken: "0", ...b }); },
    updatePaymentMethod: (b: Record<string, unknown>, cb: Callback) => { updated.push(b); cb(null, { ...b, SyncToken: "3" }); },
  } as unknown as QuickBooks;
  return { client, created, updated };
}

describe("payment methods", () => {
  it("creates with a default type of NON_CREDIT_CARD, previewing first", async () => {
    const { client, created } = methodClient();
    assert.match(text(await handleCreatePaymentMethod(client, { name: "ACH" })), /DRAFT/);
    assert.equal(created.length, 0);
    await handleCreatePaymentMethod(client, { name: "ACH", draft: false });
    assert.deepEqual(created, [{ Name: "ACH", Type: "NON_CREDIT_CARD" }]);
  });

  it("refuses an unknown type and a duplicate name", async () => {
    const { client } = methodClient();
    await assert.rejects(() => handleCreatePaymentMethod(client, { name: "ACH", type: "DEBIT" }), /Invalid type/);
    await assert.rejects(() => handleCreatePaymentMethod(client, { name: "visa" }), /already exists \(Id 2\)/);
  });

  it("edits sparsely with the fetched SyncToken", async () => {
    const { client, updated } = methodClient();
    await handleEditPaymentMethod(client, { id: "1", name: "Paper check", active: false, draft: false });
    assert.deepEqual(updated, [{ Id: "1", SyncToken: "2", sparse: true, Name: "Paper check", Active: false }]);
  });
});

// ---------------------------------------------------------------- tax

function taxClient() {
  return {
    findTaxCodes: (_c: unknown, cb: Callback) =>
      cb(null, q("TaxCode", [
        {
          Id: "3", Name: "North Combined", Taxable: true, TaxGroup: true, Active: true,
          SalesTaxRateList: { TaxRateDetail: [
            { TaxRateRef: { value: "21" }, TaxTypeApplicable: "TaxOnAmount", TaxOrder: 1 },
            { TaxRateRef: { value: "20" }, TaxTypeApplicable: "TaxOnAmount", TaxOrder: 0 },
          ] },
        },
        { Id: "4", Name: "Old Code", Taxable: true, Active: false, SalesTaxRateList: { TaxRateDetail: [] } },
        { Id: "NON", Name: "NON", Taxable: false, Active: true },
      ])),
    findTaxRates: (_c: unknown, cb: Callback) =>
      cb(null, q("TaxRate", [
        { Id: "20", Name: "State", RateValue: 6.375, AgencyRef: { value: "100" }, Active: true },
        { Id: "21", Name: "City", RateValue: 1.25, AgencyRef: { value: "101" }, Active: true,
          EffectiveTaxRate: [{ RateValue: 1, EffectiveDate: "2025-01-01", EndDate: "2025-12-31" }, { RateValue: 1.25, EffectiveDate: "2026-01-01" }] },
      ])),
    findTaxAgencies: (_c: unknown, cb: Callback) =>
      cb(null, q("TaxAgency", [
        { Id: "100", DisplayName: "Example State Revenue", TaxTrackedOnSales: true },
        { Id: "101", DisplayName: "Example City", TaxTrackedOnSales: true, LastFileDate: "2026-04-30" },
      ])),
  } as unknown as QuickBooks;
}

describe("tax lists", () => {
  it("resolves a code's rates in tax order, with agencies and an exact combined percentage", async () => {
    const t = text(await handleListTaxCodes(taxClient()));
    assert.match(t, /North Combined \(Id 3\) — taxable, group/);
    assert.match(t, /Sales: State 6\.375% \[Example State Revenue\] \+ City 1\.25% \[Example City\] = 7\.625%/);
  });

  it("hides inactive codes unless asked, and filters by name and id", async () => {
    assert.doesNotMatch(text(await handleListTaxCodes(taxClient())), /Old Code/);
    assert.match(text(await handleListTaxCodes(taxClient(), { include_inactive: true })), /Old Code \(Id 4\) — taxable, INACTIVE/);
    assert.match(text(await handleListTaxCodes(taxClient(), { name: "north" })), /Tax Codes \(1\)/);
    await assert.rejects(() => handleListTaxCodes(taxClient(), { id: "999" }), /Tax code 999 not found/);
  });

  it("lists rates with agency and effective-date history", async () => {
    const t = text(await handleListTaxRates(taxClient()));
    assert.match(t, /State \(Id 20\): 6\.375% — Example State Revenue/);
    assert.match(t, /1\.00% from 2025-01-01 to 2025-12-31/);
  });

  it("lists agencies", async () => {
    assert.match(text(await handleListTaxAgencies(taxClient())), /Example City \(Id 101\) — tracks tax on sales; last filed 2026-04-30/);
  });
});

// ---------------------------------------------------------------- form PDF

const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(100, 1)]);

function pdfClient(body: unknown = PDF, err: unknown = null) {
  const calls: string[] = [];
  const handler = (name: string) => (id: string, cb: Callback) => { calls.push(`${name}:${id}`); cb(err, err ? null : body); };
  const client = {
    getInvoicePdf: handler("invoice"),
    getEstimatePdf: handler("estimate"),
    getSalesReceiptPdf: handler("sales_receipt"),
    getCreditMemoPdf: handler("credit_memo"),
  } as unknown as QuickBooks;
  return { client, calls };
}

describe("get_form_pdf", () => {
  it("saves to a temp file locally and never returns the bytes", async () => {
    const { client, calls } = pdfClient();
    const r = await handleGetFormPdf(client, { id: "55" });
    assert.deepEqual(calls, ["invoice:55"]);
    const saved = /to (\S+\.pdf)$/.exec(text(r))?.[1];
    assert.ok(saved && fs.readFileSync(saved).equals(PDF));
    assert.ok(!text(r).includes(PDF.toString("base64")));
  });

  it("covers estimates, sales receipts and credit memos", async () => {
    const { client, calls } = pdfClient();
    for (const t of ["estimate", "sales_receipt", "credit_memo"]) await handleGetFormPdf(client, { id: "1", entity_type: t });
    assert.deepEqual(calls, ["estimate:1", "sales_receipt:1", "credit_memo:1"]);
    await assert.rejects(() => handleGetFormPdf(client, { id: "1", entity_type: "bill" }), /Invalid entity_type/);
  });

  it("over HTTP returns base64 only when include_base64 is set, and refuses output_path", async () => {
    setOutputMode("http");
    const { client } = pdfClient();
    const plain = await handleGetFormPdf(client, { id: "55" });
    assert.equal(plain.content.length, 1);
    assert.match(text(plain), /include_base64=true/);
    const withBytes = await handleGetFormPdf(client, { id: "55", include_base64: true });
    assert.equal(withBytes.content[1].text, PDF.toString("base64"));
    await assert.rejects(() => handleGetFormPdf(client, { id: "55", output_path: "a.pdf" }), /not available on the remote server/);
  });

  it("refuses a body that is not a PDF", async () => {
    const { client } = pdfClient(Buffer.from("<html>login</html>"));
    await assert.rejects(() => handleGetFormPdf(client, { id: "55" }), /did not return a PDF/);
  });

  it("enforces QBO_PDF_MAX_BYTES", async () => {
    process.env.QBO_PDF_MAX_BYTES = "50";
    try {
      await assert.rejects(() => handleGetFormPdf(pdfClient().client, { id: "55" }), /over the 50-byte cap/);
    } finally {
      delete process.env.QBO_PDF_MAX_BYTES;
    }
  });

  it("decodes an arraybuffer error body into QBO's Fault", async () => {
    const fault = { Fault: { Error: [{ Message: "Object Not Found", code: "610" }], type: "ValidationFault" } };
    const axiosLike = Object.assign(new Error("Request failed with status code 400"), {
      response: { status: 400, data: Buffer.from(JSON.stringify(fault)) },
    });
    const { client } = pdfClient(null, axiosLike);
    await assert.rejects(
      () => handleGetFormPdf(client, { id: "55" }),
      (e: unknown) => {
        assert.deepEqual((e as { response: { data: unknown } }).response.data, fault);
        return true;
      }
    );
  });

  it("writes to output_path only inside QBO_PDF_OUTPUT_DIR", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-allow-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-out-"));
    fs.symlinkSync(outside, path.join(dir, "link"));
    const { client } = pdfClient();
    assert.throws(() => resolvePdfOutputPath("x.pdf", {}), /needs QBO_PDF_OUTPUT_DIR/);
    process.env.QBO_PDF_OUTPUT_DIR = dir;
    try {
      const r = await handleGetFormPdf(client, { id: "55", output_path: "inv-55.pdf" });
      assert.match(text(r), /inv-55\.pdf/);
      assert.ok(fs.readFileSync(path.join(fs.realpathSync(dir), "inv-55.pdf")).equals(PDF));
      await assert.rejects(() => handleGetFormPdf(client, { id: "55", output_path: "inv-55.pdf" }), /overwrite=true/);
      await handleGetFormPdf(client, { id: "55", output_path: "inv-55.pdf", overwrite: true });
      await assert.rejects(() => handleGetFormPdf(client, { id: "55", output_path: "../x.pdf" }), /"\.\." segments/);
      await assert.rejects(() => handleGetFormPdf(client, { id: "55", output_path: "link/x.pdf" }), /outside QBO_PDF_OUTPUT_DIR/);
      await assert.rejects(() => handleGetFormPdf(client, { id: "55", output_path: "x.txt" }), /must end in \.pdf/);
    } finally {
      delete process.env.QBO_PDF_OUTPUT_DIR;
    }
  });
});

// ---------------------------------------------------------------- budgets

function budgetClient() {
  const detail = (acct: string, name: string, date: string, amount: number, extra = {}) =>
    ({ AccountRef: { value: acct, name }, BudgetDate: date, Amount: amount, ...extra });
  return {
    findBudgets: (_c: unknown, cb: Callback) =>
      cb(null, q("Budget", [
        {
          Id: "1", Name: "FY2026 Plan", Active: true, BudgetType: "ProfitAndLoss", BudgetEntryType: "Monthly",
          StartDate: "2026-01-01", EndDate: "2026-12-31",
          BudgetDetail: [
            detail("40", "4000 Sales", "2026-01-01", 100.1),
            detail("40", "4000 Sales", "2026-02-01", 100.2, { DepartmentRef: { value: "1", name: "North" } }),
            detail("60", "6000 Supplies", "2026-01-01", 0.1),
          ],
        },
        { Id: "2", Name: "Old Plan", Active: false, BudgetDetail: [] },
      ])),
  } as unknown as QuickBooks;
}

describe("list_budgets", () => {
  it("totals per account and per period in cents", async () => {
    const t = text(await handleListBudgets(budgetClient()));
    assert.match(t, /Budgets \(1\)/);
    assert.match(t, /Total: \$200\.40 over 2 account\(s\), 3 line\(s\)/);
    assert.match(t, /4000 Sales: \$200\.30/);
    assert.match(t, /By period: 2026-01 \$100\.20, 2026-02 \$100\.20/);
    assert.match(t, /split by department/);
  });

  it("filters by account and includes inactive budgets on request", async () => {
    assert.match(text(await handleListBudgets(budgetClient(), { account: "supplies" })), /Total: \$0\.10 over 1 account/);
    assert.match(text(await handleListBudgets(budgetClient(), { include_inactive: true })), /Old Plan \(Id 2\) INACTIVE/);
    await assert.rejects(() => handleListBudgets(budgetClient(), { id: "9" }), /Budget 9 not found/);
  });
});

// ---------------------------------------------------------------- preferences

function prefsClient() {
  return {
    getPreferences: (cb: Callback) =>
      cb(null, {
        AccountingInfoPrefs: { BookCloseDate: "2025-12-31", ClassTrackingPerTxn: true, ClassTrackingPerTxnLine: false, TrackDepartments: true, DepartmentTerminology: "Location", FirstMonthOfFiscalYear: "January" },
        ReportPrefs: { ReportBasis: "Accrual" },
        SalesFormsPrefs: { CustomTxnNumbers: true, DefaultTerms: { value: "1", name: "Net 30" } },
        TaxPrefs: { UsingSalesTax: true, PartnerTaxEnabled: true },
        CurrencyPrefs: { MultiCurrencyEnabled: false, HomeCurrency: { value: "USD" } },
        OtherPrefs: { NameValue: [{ Name: "SalesFormsPrefs.DefaultCustomerMessage", Value: "Thanks" }] },
      }),
  } as unknown as QuickBooks;
}

describe("get_preferences", () => {
  it("summarizes the settings that change tool behaviour", async () => {
    const t = text(await handleGetPreferences(prefsClient()));
    assert.match(t, /Book close date: 2025-12-31/);
    assert.match(t, /Report basis: Accrual/);
    assert.match(t, /Class tracking: per transaction \(line classes are ignored\)/);
    assert.match(t, /Location\/department tracking: yes \(called "Location"\)/);
    assert.match(t, /Sales tax: yes \(automated sales tax\)/);
    assert.match(t, /Default sales terms: Net 30/);
  });

  it("shows one section in full, and refuses an unknown one", async () => {
    assert.match(text(await handleGetPreferences(prefsClient(), { section: "other" })), /SalesFormsPrefs\.DefaultCustomerMessage: Thanks/);
    await assert.rejects(() => handleGetPreferences(prefsClient(), { section: "payroll" }), /Invalid section/);
  });
});

// ---------------------------------------------------------------- registry fit

describe("ported tools in the registry", () => {
  const PORTED = ["create_term", "edit_term", "create_payment_method", "edit_payment_method", "list_tax_codes",
    "list_tax_rates", "list_tax_agencies", "get_form_pdf", "list_budgets", "get_preferences"];

  it("are all registered with the expected safety category", () => {
    const expected: Record<string, string> = { create_term: "write", create_payment_method: "write", edit_term: "update", edit_payment_method: "update" };
    for (const name of PORTED) {
      const def = toolDefinitions.find((t) => t.name === name);
      assert.ok(def, name);
      assert.equal(toolCategory(def as Parameters<typeof toolCategory>[0]), expected[name] ?? "read", name);
    }
  });

  it("are switched off by the write-safety flags like any other write", () => {
    const on = getEnabledToolDefinitions({ QBO_READ_ONLY: "true" }).map((t) => t.name);
    for (const name of ["create_term", "edit_term", "create_payment_method", "edit_payment_method"]) assert.ok(!on.includes(name), name);
    for (const name of ["list_tax_codes", "get_form_pdf", "list_budgets", "get_preferences"]) assert.ok(on.includes(name), name);
  });

  it("reject a caller-supplied sync_token before reaching QuickBooks", async () => {
    const r = await executeTool("edit_term", { id: "1", sync_token: "0", due_days: 10 });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /Invalid arguments.*sync_token/s);
  });
});
