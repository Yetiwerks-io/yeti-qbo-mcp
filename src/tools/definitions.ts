// Tool definitions for QuickBooks MCP server

// get_report's enum is the catalog itself, so the advertised list and the
// dispatch can never drift apart.
import { REPORT_NAMES } from "../reports/catalog.js";
// Apache-2.0-derived tool schemas; see that file's header and NOTICE.
import { intuitToolDefinitions } from "./definitions-intuit.js";

// MCP tool annotations, which clients such as claude.ai and Claude Desktop use
// to group a connector's tools into read-only and write permissions. They are
// hints for the client, not enforcement: draft mode and confirm are what guard
// the books. Every tool calls the QuickBooks API, so openWorldHint is true.
//
//   READ        reads only; repeating it changes nothing.
//   CREATE      adds a record (draft-by-default tools are still writes); a
//               repeat adds a second one, so not idempotent.
//   EDIT        changes fields on an existing record; the same edit twice
//               leaves the same record, and the record survives, so it is
//               idempotent and not destructive.
//   EDIT_LINES  an EDIT that also takes line changes. A line without a line_id
//               is appended, so a repeat can add a second line: not idempotent.
//   DELETE      permanently removes a record: destructive. Deleting the same
//               record twice has no further effect, so idempotent.
//   AUTH        stores local OAuth credentials; changes local state only.
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
const EDIT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const EDIT_LINES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const;
const ATTACHMENT_TARGET_ENUM = ["invoice", "bill", "expense", "journal_entry", "deposit", "sales_receipt", "vendor_credit", "bill_payment", "payment", "estimate", "credit_memo", "refund_receipt", "purchase_order", "transfer", "customer", "vendor", "employee"];

const AUTH = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

// Line class on a sales form (invoice, sales receipt, estimate, credit memo,
// refund receipt). QBO silently drops it when the company doesn't track classes
// per row, so the handlers check the saved lines and warn.
const SALES_LINE_CLASS_PROPERTIES = {
  class_name: {
    type: "string",
    description: "Class name for this line (auto-resolved to ID). Requires class tracking per row in QuickBooks; if QuickBooks drops it, the result says so.",
  },
  class_id: {
    type: "string",
    description: "Class ID (use if you already know it, otherwise use class_name)",
  },
} as const;

// Lines of a new sales form.
const SALES_LINE_PROPERTIES = {
  item_name: {
    type: "string",
    description: "Item (product/service) name. Will be looked up to get ID.",
  },
  item_id: {
    type: "string",
    description: "Item ID (use if you already know it, otherwise use item_name)",
  },
  amount: {
    type: "number",
    description: "Line amount. Give amount, or qty and unit_price (if all three, they must agree).",
  },
  qty: {
    type: "number",
    description: "Quantity (default: 1)",
  },
  unit_price: {
    type: "number",
    description: "Price per unit (if omitted, computed from amount / qty)",
  },
  description: {
    type: "string",
    description: "Line description (optional)",
  },
  ...SALES_LINE_CLASS_PROPERTIES,
} as const;

// Line changes on an existing sales form.
const SALES_LINE_CHANGE_PROPERTIES = {
  line_id: {
    type: "string",
    description: "ID of existing line to update (omit to add a new line)",
  },
  ...SALES_LINE_PROPERTIES,
  amount: {
    type: "number",
    description: "Line amount. On an existing line, changing qty alone keeps the unit price and recomputes the amount.",
  },
  delete: {
    type: "boolean",
    description: "Set true to remove this line (requires line_id)",
  },
} as const;

// Header fields shared by the newer sales forms (estimate, credit memo,
// refund receipt). Create and edit take the same names.
const SALES_FORM_HEADER_PROPERTIES = {
  customer_name: {
    type: "string",
    description: "Customer display name. Will be looked up to get ID.",
  },
  customer_id: {
    type: "string",
    description: "Customer ID (use if you already know it, otherwise use customer_name)",
  },
  department_name: {
    type: "string",
    description: "Header-level department/location name. Will be looked up to get ID.",
  },
  department_id: {
    type: "string",
    description: "Header-level department/location ID",
  },
  doc_number: {
    type: "string",
    description: "Reference number (optional; QuickBooks auto-assigns if custom numbering is off)",
  },
  memo: {
    type: "string",
    description: "Private memo (internal, not shown to the customer)",
  },
  customer_memo: {
    type: "string",
    description: "Message shown to the customer on the form",
  },
  bill_email: {
    type: "string",
    description: "Customer email address for the form (used when it is emailed)",
  },
} as const;

const SEND_FORM_PROPERTIES = {
  id: {
    type: "string",
    description: "ID of the form to email",
  },
  send_to: {
    type: "string",
    description: "Recipient email address. Defaults to the Bill Email on the form. QuickBooks may record this address as the form's Bill Email.",
  },
  allow_resend: {
    type: "boolean",
    description: "Send even if the form was already emailed (EmailStatus EmailSent). QuickBooks does not deduplicate sends, so only set this when the user asked to send it again.",
  },
  draft: {
    type: "boolean",
    description: "If true (default), show the recipient and a summary without sending. Set false to send the email.",
  },
} as const;

export const toolDefinitions = [
  {
    name: "qbo_authenticate",
    annotations: { title: "Authenticate with QuickBooks", ...AUTH },
    description: "Authenticate with QuickBooks using OAuth (local credential mode only). " +
      "Step 1: Call with no arguments to get the authorization URL. " +
      "Step 2: After authorizing in browser, call with authorization_code and realm_id from the callback URL. " +
      "This tool only works when QBO_CREDENTIAL_MODE is 'local' (the default).",
    inputSchema: {
      type: "object",
      properties: {
        authorization_code: {
          type: "string",
          description: "Authorization code from the QuickBooks OAuth callback URL (the 'code' parameter)",
        },
        realm_id: {
          type: "string",
          description: "Company/realm ID from the callback URL (the 'realmId' parameter). Required when providing authorization_code.",
        },
      },
      required: [],
    },
  },
  {
    name: "get_company_info",
    annotations: { title: "Get QuickBooks company info", ...READ },
    description: "Get information about the connected QuickBooks company.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "query",
    annotations: { title: "Query QuickBooks", ...READ },
    description: "Execute a QuickBooks query using SQL-like syntax. Supports querying any entity type (Customer, Vendor, Invoice, Bill, Account, Item, Department, etc.). Results are written to a file to preserve context. Defaults to MAXRESULTS 1000 if not specified. Examples: 'SELECT * FROM Customer', 'SELECT * FROM SalesReceipt WHERE TxnDate >= \\'2025-11-01\\' AND TxnDate <= \\'2025-11-30\\''",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The SQL-like query string, e.g. SELECT * FROM Bill WHERE TxnDate >= '2026-01-01'. Any queryable QBO entity works. Add MAXRESULTS N to limit results (default: 1000). Most transaction fields (DepartmentRef, AccountRef, Line) are not filterable; errors list the valid ones. Use query_account_transactions to filter by account or department.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "list_accounts",
    annotations: { title: "List QuickBooks accounts", ...READ },
    description: "List all accounts in the chart of accounts. Returns AcctNum (the user-facing account number), Name, AccountType, AccountSubType, and CurrentBalance. Use AcctNum to reference accounts in other queries or operations.",
    inputSchema: {
      type: "object",
      properties: {
        account_type: {
          type: "string",
          description: "Optional filter by account type (e.g., 'Bank', 'Expense', 'Income', 'Other Current Asset', 'Fixed Asset', 'Other Current Liability', 'Equity')",
        },
        active_only: {
          type: "boolean",
          description: "If true, only return active accounts (default: true)",
        },
      },
      required: [],
    },
  },
  {
    name: "get_profit_loss",
    annotations: { title: "Get QuickBooks profit and loss", ...READ },
    description: "Get a Profit and Loss (Income Statement) report. Can be broken down by department/location.",
    inputSchema: {
      type: "object",
      properties: {
        start_date: {
          type: "string",
          description: "Start date in YYYY-MM-DD format",
        },
        end_date: {
          type: "string",
          description: "End date in YYYY-MM-DD format",
        },
        summarize_by: {
          type: "string",
          description: "How to summarize columns: 'Total' (default), 'Month', 'Week', 'Days', 'Quarter', 'Year', 'Customers', 'Vendors', 'Classes', 'Departments', 'Employees', 'ProductsAndServices'",
        },
        department: {
          type: "string",
          description: "Filter to a specific department/location ID",
        },
        accounting_method: {
          type: "string",
          description: "Accounting method: 'Accrual' (default) or 'Cash'",
        },
        detail_level: {
          type: "string",
          enum: ["summary", "account"],
          description: "'summary' (default) returns section totals only. 'account' also lists each account with its balance, so you do not have to open the full report file.",
        },
        columns: {
          type: "string",
          enum: ["total", "all"],
          description: "'total' (default) shows only the total column. 'all' renders every column as a table — use with summarize_by to see per-department (or per-month) values, which are otherwise absent from the rendered output.",
        },
        include_raw: {
          type: "boolean",
          description: "Append the full raw report payload. Off by default: the rendered summary already carries the numbers, and the raw copy roughly doubles the response. Only needed for fields the summary does not render.",
        },
      },
      required: [],
    },
  },
  {
    name: "get_balance_sheet",
    annotations: { title: "Get QuickBooks balance sheet", ...READ },
    description: "Get a Balance Sheet report. Can be broken down by department/location.",
    inputSchema: {
      type: "object",
      properties: {
        as_of_date: {
          type: "string",
          description: "Report as of this date in YYYY-MM-DD format (defaults to today)",
        },
        summarize_by: {
          type: "string",
          description: "How to summarize columns: 'Total' (default), 'Month', 'Week', 'Days', 'Quarter', 'Year', 'Customers', 'Vendors', 'Classes', 'Departments', 'Employees', 'ProductsAndServices'",
        },
        department: {
          type: "string",
          description: "Filter to a specific department/location ID",
        },
        accounting_method: {
          type: "string",
          description: "Accounting method: 'Accrual' (default) or 'Cash'",
        },
        detail_level: {
          type: "string",
          enum: ["summary", "account"],
          description: "'summary' (default) returns section totals only. 'account' also lists each account with its balance, so you do not have to open the full report file.",
        },
        columns: {
          type: "string",
          enum: ["total", "all"],
          description: "'total' (default) shows only the total column. 'all' renders every column as a table — use with summarize_by to see per-department (or per-month) values, which are otherwise absent from the rendered output.",
        },
        include_raw: {
          type: "boolean",
          description: "Append the full raw report payload. Off by default: the rendered summary already carries the numbers, and the raw copy roughly doubles the response. Only needed for fields the summary does not render.",
        },
      },
      required: [],
    },
  },
  {
    name: "get_report",
    annotations: { title: "Run QuickBooks report", ...READ },
    description: "Run a QuickBooks report that has no dedicated tool: A/R and A/P aging, customer and vendor balances, transaction lists, general ledger, journal, sales by customer/item/class/department, cash flow, and detail variants. Answers what is outstanding and how old it is, which the entity query tools cannot — a report sees postings that carry no account reference in entity JSON. Profit and Loss, Balance Sheet and Trial Balance have their own tools. For aging totals, past-due amounts, most-overdue ranking or days past due per open item use get_aging; to rank customers by sales or vendors by expenses use get_entity_ranking.",
    inputSchema: {
      type: "object",
      properties: {
        report: {
          type: "string",
          enum: REPORT_NAMES,
          description: "QuickBooks' own spelling ('AgedPayables') is accepted too.",
        },
        start_date: {
          type: "string",
          description: "YYYY-MM-DD. Range reports only.",
        },
        end_date: {
          type: "string",
          description: "YYYY-MM-DD.",
        },
        report_date: {
          type: "string",
          description: "YYYY-MM-DD as-of date for the aging, balance and inventory reports; rejected on the rest.",
        },
        date_macro: {
          type: "string",
          description: "Named period instead of dates, e.g. 'Last Month'.",
        },
        accounting_method: {
          type: "string",
          enum: ["Accrual", "Cash"],
          description: "Default Accrual.",
        },
        summarize_by: {
          type: "string",
          enum: ["Total", "Month", "Week", "Days", "Quarter", "Year", "Customers", "Vendors", "Classes", "Departments", "Employees", "ProductsAndServices"],
          description: "Column breakdown, where the report supports it.",
        },
        department: {
          type: "string",
          description: "Department/location name or ID.",
        },
        customer: {
          type: "string",
          description: "Customer name or ID.",
        },
        vendor: {
          type: "string",
          description: "Vendor name or ID.",
        },
        detail_level: {
          type: "string",
          enum: ["summary", "full"],
          description: "'summary' (default) prints section headers and subtotals; 'full' adds the leaf rows nested under them, which on a detail report is thousands. Top-level rows always print, so a flat report is complete at 'summary'.",
        },
        max_rows: {
          type: "number",
          description: "Rendered row cap, default 200, max 2000.",
        },
        include_raw: {
          type: "boolean",
          description: "Append the raw report payload. Off by default; the table already carries the numbers.",
        },
      },
      required: ["report"],
    },
  },
  {
    name: "get_aging",
    annotations: { title: "Get QuickBooks A/R or A/P aging", ...READ },
    description: "A/R or A/P aging with the arithmetic done: totals and share of the ledger per bucket, total past due, and customers/vendors sorted most overdue first (largest amount in the oldest bucket leads). detail: true lists each open invoice/bill with its due date and days past due, grouped by customer/vendor, oldest first. Bucket columns come from the report, so aging_period/num_periods are honoured. Totals are reconciled against the report's own total row and a warning is shown if they differ. For the report as QuickBooks lays it out, use get_report.",
    inputSchema: {
      type: "object",
      properties: {
        ledger: {
          type: "string",
          enum: ["receivables", "payables"],
          description: "'receivables' (A/R, customers) or 'payables' (A/P, vendors).",
        },
        detail: {
          type: "boolean",
          description: "List open items with days past due instead of one row per customer/vendor. Default false.",
        },
        report_date: {
          type: "string",
          description: "YYYY-MM-DD as-of date. Default today.",
        },
        aging_method: {
          type: "string",
          enum: ["Report_Date", "Current"],
          description: "Age to the report date (default) or to today.",
        },
        aging_period: {
          type: "number",
          description: "Days per aging bucket. QuickBooks default 30.",
        },
        num_periods: {
          type: "number",
          description: "Number of past-due buckets. QuickBooks default 4.",
        },
        past_due: {
          type: "number",
          description: "QuickBooks' own past_due criterion (days), passed through to the report.",
        },
        customer: {
          type: "string",
          description: "Receivables only: customer name or ID.",
        },
        vendor: {
          type: "string",
          description: "Payables only: vendor name or ID.",
        },
        department: {
          type: "string",
          description: "Department/location name or ID.",
        },
        min_balance: {
          type: "number",
          description: "Keep customers/vendors whose open balance is at least this many dollars.",
        },
        only_past_due: {
          type: "boolean",
          description: "Keep only customers/vendors (or, with detail, items) that are past due.",
        },
        min_days_overdue: {
          type: "number",
          description: "Detail only: keep items at least this many days past due.",
        },
        sort: {
          type: "string",
          enum: ["overdue", "balance", "name"],
          description: "Summary only. Default 'overdue'.",
        },
        offset: {
          type: "number",
          description: "Skip this many rows (detail: items) — for continuing past the window.",
        },
        limit: {
          type: "number",
          description: "Rows shown (detail: items). Default 50 (detail 100), max 1000. Totals always cover everything.",
        },
        include_raw: {
          type: "boolean",
          description: "Append the parsed rows and raw report payload. Off by default.",
        },
      },
      required: ["ledger"],
    },
  },
  {
    name: "get_entity_ranking",
    annotations: { title: "Rank QuickBooks customers or vendors", ...READ },
    description: "Rank customers by sales (Sales by Customer) or vendors by expense (Expenses by Vendor) for a period: top N with amount, share of the total and cumulative share, plus an 'all others' line. Answers 'who are my biggest customers/vendors' and 'how concentrated is it'. Total reconciled against the report's own total row.",
    inputSchema: {
      type: "object",
      properties: {
        report: {
          type: "string",
          enum: ["customer_sales", "vendor_expenses"],
        },
        start_date: {
          type: "string",
          description: "YYYY-MM-DD.",
        },
        end_date: {
          type: "string",
          description: "YYYY-MM-DD.",
        },
        date_macro: {
          type: "string",
          description: "Named period instead of dates, e.g. 'Last Month'.",
        },
        accounting_method: {
          type: "string",
          enum: ["Accrual", "Cash"],
          description: "Default Accrual.",
        },
        department: {
          type: "string",
          description: "Department/location name or ID.",
        },
        roll_up: {
          type: "boolean",
          description: "Rank a parent customer as one line including its sub-customers. Default false.",
        },
        top: {
          type: "number",
          description: "How many to list. Default 10, max 500.",
        },
        offset: {
          type: "number",
          description: "Start at this rank (0-based), to page past the first top N.",
        },
        include_raw: {
          type: "boolean",
          description: "Append the full ranking and raw report payload. Off by default.",
        },
      },
      required: ["report"],
    },
  },
  {
    name: "get_trial_balance",
    annotations: { title: "Get QuickBooks trial balance", ...READ },
    description: "Get a Trial Balance report. Useful for month-end close and reconciliation. Note: Trial Balance does not support department/location breakdown in QuickBooks Online.",
    inputSchema: {
      type: "object",
      properties: {
        start_date: {
          type: "string",
          description: "Start date in YYYY-MM-DD format",
        },
        end_date: {
          type: "string",
          description: "End date in YYYY-MM-DD format",
        },
        accounting_method: {
          type: "string",
          description: "Accounting method: 'Accrual' (default) or 'Cash'",
        },
        flags: {
          type: "boolean",
          description: "If true, append a close-review pass over the report: accounts carrying a balance on the wrong side (an asset or expense with a credit, a liability/equity/income with a debit), and uncategorized/suspense accounts that still hold a balance. Contra accounts named as such (accumulated depreciation, allowance accounts) are checked against their inverted normal side rather than skipped; retained earnings and contra-by-subtype-only accounts are left unchecked. Default false.",
        },
        include_raw: {
          type: "boolean",
          description: "Append the full raw report payload. Off by default: the rendered account/debit/credit table already carries the numbers, and the raw copy roughly doubles the response.",
        },
      },
      required: [],
    },
  },
  {
    name: "query_account_transactions",
    annotations: { title: "Query QuickBooks account transactions", ...READ },
    description: "Query all transactions affecting a specific account, across all 13 posting transaction types. Returns a consolidated list with date, type, amount (debit/credit), and description. Useful for investigating account balance discrepancies. Note: the A/R side of invoices, credit memos, and payments has no account reference in QBO's data model and cannot appear here — use account_period_summary for A/R totals.",
    inputSchema: {
      type: "object",
      properties: {
        account: {
          type: "string",
          description: "Account name, number (AcctNum), or ID. Examples: 'Tips', '2320', '116'"
        },
        start_date: {
          type: "string",
          description: "Start date YYYY-MM-DD (default: start of year)"
        },
        end_date: {
          type: "string",
          description: "End date YYYY-MM-DD (default: today)"
        },
        department: {
          type: "string",
          description: "Filter to specific department/location (optional)"
        },
        offset: {
          type: "number",
          description: "Skip this many transactions (default: 0). Page through long results using the offset the previous call reports."
        },
        limit: {
          type: "number",
          description: "Max transactions returned in detail. Totals always cover the whole period regardless of this."
        },
        include_subaccounts: {
          type: "boolean",
          description: "Also match transactions posting to sub-accounts of this account (default: false). Needed to reconcile against account_period_summary, which always rolls sub-accounts into the parent."
        }
      },
      required: ["account"]
    }
  },
  {
    name: "account_period_summary",
    annotations: { title: "Summarize QuickBooks account period", ...READ },
    description: "Get a period summary for an account: opening balance, total debits/credits, closing balance, and transaction count. Uses the General Ledger report. Supports department filtering.",
    inputSchema: {
      type: "object",
      properties: {
        account: {
          type: "string",
          description: "Account name, number (AcctNum), or ID",
        },
        start_date: {
          type: "string",
          description: "Start date YYYY-MM-DD (default: start of year)",
        },
        end_date: {
          type: "string",
          description: "End date YYYY-MM-DD (default: today)",
        },
        department: {
          type: "string",
          description: "Filter to specific department/location (optional)",
        },
        accounting_method: {
          type: "string",
          description: "Accounting method: 'Accrual' (default) or 'Cash'",
        },
      },
      required: ["account"],
    },
  },
  {
    name: "create_journal_entry",
    annotations: { title: "Create QuickBooks journal entry", ...CREATE },
    description: "Create a journal entry. Accepts account/department/entity names (will lookup IDs automatically). Validates debits=credits before creating. Lines may carry an entity (vendor, customer, or employee) — QuickBooks requires one on any line posting to Accounts Receivable or Accounts Payable. Returns entry details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        txn_date: {
          type: "string",
          description: "Transaction date in YYYY-MM-DD format",
        },
        memo: {
          type: "string",
          description: "Private memo for the journal entry",
        },
        lines: {
          type: "array",
          description: "Array of line items. Provide account_name OR account_id (name preferred). Optionally provide department_name OR department_id.",
          items: {
            type: "object",
            properties: {
              account_name: {
                type: "string",
                description: "Account name (e.g., 'Tips', '2320 Tips'). Will be looked up to get ID.",
              },
              account_id: {
                type: "string",
                description: "Account ID (use if you already know it, otherwise use account_name)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive number)",
              },
              posting_type: {
                type: "string",
                enum: ["Debit", "Credit"],
                description: "Whether this line is a Debit or Credit",
              },
              department_name: {
                type: "string",
                description: "Department/Location name (e.g., '20358', 'Santa Rosa'). Will be looked up to get ID.",
              },
              department_id: {
                type: "string",
                description: "Department/Location ID (use if you already know it, otherwise use department_name)",
              },
              description: {
                type: "string",
                description: "Line description (optional)",
              },
              entity_name: {
                type: "string",
                description: "Name of the vendor, customer, or employee this line is attributed to (e.g., 'Acme Supply Co'). Sets JournalEntryLineDetail.Entity. Required by QuickBooks on lines posting to A/R or A/P.",
              },
              entity_id: {
                type: "string",
                description: "Entity ID (use if you already know it, otherwise use entity_name)",
              },
              entity_type: {
                type: "string",
                enum: ["Vendor", "Customer", "Employee"],
                description: "Which name list entity_name/entity_id refers to. Defaults to Vendor.",
              },
            },
            required: ["amount", "posting_type"],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
        doc_number: {
          type: "string",
          description: "Journal number (shown as 'Journal no.' in QuickBooks). If not specified, QuickBooks will auto-assign the next number.",
        },
      },
      required: ["txn_date", "lines"],
    },
  },
  {
    name: "get_journal_entry",
    annotations: { title: "Get QuickBooks journal entry", ...READ },
    description: "Fetch a single journal entry by ID with full details including SyncToken (needed for edits). Returns formatted summary and writes full object to temp file.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The journal entry ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_journal_entry",
    annotations: { title: "Edit QuickBooks journal entry", ...EDIT_LINES },
    description: "Modify an existing journal entry. Can update date, memo, doc_number, and/or lines. For lines: provide line_id to update existing line, omit line_id to add new line, set delete=true to remove a line. A line_id preserves the line's existing entity unless entity_name/entity_id is given; pass entity_name: \"\" to clear it. Validates debits=credits before saving.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Journal entry ID to edit",
        },
        txn_date: {
          type: "string",
          description: "New transaction date in YYYY-MM-DD format (optional)",
        },
        memo: {
          type: "string",
          description: "New private memo (optional)",
        },
        doc_number: {
          type: "string",
          description: "New journal number (optional)",
        },
        lines: {
          type: "array",
          description: "Line modifications. Provide line_id to update existing line, omit to add new line.",
          items: {
            type: "object",
            properties: {
              line_id: {
                type: "string",
                description: "ID of existing line to update (omit for new line)",
              },
              account_name: {
                type: "string",
                description: "Account name/number (auto-resolved to ID)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive number)",
              },
              posting_type: {
                type: "string",
                enum: ["Debit", "Credit"],
                description: "Whether this line is a Debit or Credit",
              },
              department_name: {
                type: "string",
                description: "Department/Location name (auto-resolved to ID)",
              },
              description: {
                type: "string",
                description: "Line description",
              },
              entity_name: {
                type: "string",
                description: "Name of the vendor, customer, or employee this line is attributed to (auto-resolved to ID). Omit to keep the line's current entity; pass \"\" to clear it.",
              },
              entity_id: {
                type: "string",
                description: "Entity ID (use if you already know it, otherwise use entity_name)",
              },
              entity_type: {
                type: "string",
                enum: ["Vendor", "Customer", "Employee"],
                description: "Which name list entity_name/entity_id refers to. Defaults to Vendor.",
              },
              delete: {
                type: "boolean",
                description: "Set true to remove this line (requires line_id)",
              },
            },
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "create_bill",
    annotations: { title: "Create QuickBooks bill", ...CREATE },
    description: "Create a vendor bill. Accepts vendor/account/department names (will lookup IDs automatically). Note: DepartmentRef is header-level only — for multi-department splits, create separate bills (one per department). Returns bill details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_name: {
          type: "string",
          description: "Vendor display name (e.g., 'Simplisafe', 'PG&E'). Will be looked up to get ID.",
        },
        vendor_id: {
          type: "string",
          description: "Vendor ID (use if you already know it, otherwise use vendor_name)",
        },
        txn_date: {
          type: "string",
          description: "Transaction date in YYYY-MM-DD format",
        },
        due_date: {
          type: "string",
          description: "Due date in YYYY-MM-DD format (optional)",
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (e.g., '20358', 'Cotati'). Will be looked up to get ID.",
        },
        department_id: {
          type: "string",
          description: "Header-level department/location ID (use if you already know it, otherwise use department_name)",
        },
        ap_account: {
          type: "string",
          description: "Accounts Payable account name or number (optional, defaults to standard AP). Only Accounts Payable-type accounts are matched.",
        },
        memo: {
          type: "string",
          description: "Private memo for the bill",
        },
        doc_number: {
          type: "string",
          description: "Reference number for the bill (optional)",
        },
        lines: {
          type: "array",
          description: "Array of expense line items. Provide account_name OR account_id (name preferred). Optionally provide class_name OR class_id for per-line Class tracking, and customer_name OR customer_id to attribute the line to a customer.",
          items: {
            type: "object",
            properties: {
              account_name: {
                type: "string",
                description: "Account name (e.g., 'Alarm', '6123'). Will be looked up to get ID.",
              },
              account_id: {
                type: "string",
                description: "Account ID (use if you already know it, otherwise use account_name)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive number)",
              },
              description: {
                type: "string",
                description: "Line description (optional)",
              },
              class_name: {
                type: "string",
                description: "Class name for this line (e.g., '5614', 'Parent:Child'). Will be looked up to get ID. QBO Class tracking, distinct from header-level Department/Location.",
              },
              class_id: {
                type: "string",
                description: "Class ID (use if you already know it, otherwise use class_name)",
              },
              customer_name: {
                type: "string",
                description: "Customer or project this line is attributed to (auto-resolved to ID). Sets AccountBasedExpenseLineDetail.CustomerRef. Bill lines accept a customer only — the vendor is the header vendor_name. The line is marked NotBillable; these tools attribute cost, they do not queue it for re-invoicing.",
              },
              customer_id: {
                type: "string",
                description: "Customer ID (use if you already know it, otherwise use customer_name)",
              },
            },
            required: ["amount"],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["txn_date", "lines"],
    },
  },
  {
    name: "get_bill",
    annotations: { title: "Get QuickBooks bill", ...READ },
    description: "Fetch a single bill by ID with full details including SyncToken (needed for edits). Returns vendor, date, due date, amount, AP account, line details.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The bill ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_bill",
    annotations: { title: "Edit QuickBooks bill", ...EDIT_LINES },
    description: "Modify an existing bill. Can update vendor, date, due date, memo, and/or lines. For lines: provide line_id to update existing line, omit to add new line, set delete=true to remove. A line_id preserves the line's existing customer unless customer_name/customer_id is given; pass customer_name: \"\" to clear it. Note: DepartmentRef is header-level only — lines do not support department.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Bill ID to edit",
        },
        vendor_name: {
          type: "string",
          description: "New vendor display name (e.g., 'Simplisafe', 'PG&E'). Auto-resolved to ID.",
        },
        txn_date: {
          type: "string",
          description: "New transaction date in YYYY-MM-DD format (optional)",
        },
        due_date: {
          type: "string",
          description: "New due date in YYYY-MM-DD format (optional)",
        },
        memo: {
          type: "string",
          description: "New private memo (optional)",
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (auto-resolved to ID)",
        },
        doc_number: {
          type: "string",
          description: "Reference number for the bill (optional)",
        },
        lines: {
          type: "array",
          description: "Line modifications. Provide line_id to update existing, omit to add new.",
          items: {
            type: "object",
            properties: {
              line_id: {
                type: "string",
                description: "ID of existing line to update (omit for new line)",
              },
              account_name: {
                type: "string",
                description: "Account name/number (auto-resolved to ID)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive number)",
              },
              description: {
                type: "string",
                description: "Line description",
              },
              class_name: {
                type: "string",
                description: "Class name for this line (e.g., '5614'), auto-resolved to ID. Sets/changes per-line QBO Class tracking. Existing class is preserved if omitted.",
              },
              class_id: {
                type: "string",
                description: "Class ID (use if you already know it, otherwise use class_name)",
              },
              customer_name: {
                type: "string",
                description: "Customer or project this line is attributed to (auto-resolved to ID). Omit to keep the line's current customer; pass \"\" to clear it. Bill lines accept a customer only — the vendor is the header vendor_name.",
              },
              customer_id: {
                type: "string",
                description: "Customer ID (use if you already know it, otherwise use customer_name)",
              },
              delete: {
                type: "boolean",
                description: "Set true to remove this line (requires line_id)",
              },
            },
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "get_expense",
    annotations: { title: "Get QuickBooks expense", ...READ },
    description: "Fetch a single expense (Purchase) by ID with full details including SyncToken. Covers Expenses, Checks, and Credit Card charges. Returns payment type, account, date, amount, line details.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The expense (Purchase) ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_expense",
    annotations: { title: "Edit QuickBooks expense", ...EDIT_LINES },
    description: "Modify an existing expense (Purchase). Can update date, memo, payment account, payee, and/or lines. The payee may be a vendor, customer, or employee — set entity_type to say which (defaults to Vendor). Note: PaymentType (Cash/Check/CreditCard) cannot be changed after creation.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Expense (Purchase) ID to edit",
        },
        txn_date: {
          type: "string",
          description: "New transaction date in YYYY-MM-DD format (optional)",
        },
        memo: {
          type: "string",
          description: "New private memo (optional)",
        },
        payment_account: {
          type: "string",
          description: "New payment account name/number (Bank or Credit Card account)",
        },
        lines: {
          type: "array",
          description: "Line modifications. Provide line_id to update existing, omit to add new.",
          items: {
            type: "object",
            properties: {
              line_id: {
                type: "string",
                description: "ID of existing line to update (omit for new line)",
              },
              account_name: {
                type: "string",
                description: "Account name/number (auto-resolved to ID)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive number)",
              },
              description: {
                type: "string",
                description: "Line description",
              },
              customer_name: {
                type: "string",
                description: "Customer or project this line is attributed to (auto-resolved to ID). Omit to keep the line's current customer; pass \"\" to clear it. Expense lines accept a customer only — the payee is the header entity_name.",
              },
              customer_id: {
                type: "string",
                description: "Customer ID (use if you already know it, otherwise use customer_name)",
              },
              delete: {
                type: "boolean",
                description: "Set true to remove this line (requires line_id)",
              },
            },
          },
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (auto-resolved to ID)",
        },
        entity_name: {
          type: "string",
          description: "Payee display name. Will be looked up to get ID; use entity_type to say which name list it belongs to.",
        },
        entity_id: {
          type: "string",
          description: "Payee ID (use if you already know it, otherwise use entity_name)",
        },
        entity_type: {
          type: "string",
          enum: ["Vendor", "Customer", "Employee"],
          description: "Which name list entity_name/entity_id refers to. Defaults to Vendor.",
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "create_expense",
    annotations: { title: "Create QuickBooks expense", ...CREATE },
    description: "Create an expense (Purchase). Accepts account/department/payee names (will lookup IDs automatically). Covers Cash, Check, and Credit Card payment types. The payee may be a vendor, customer, or employee — set entity_type to say which (defaults to Vendor). Note: PaymentType cannot be changed after creation. DepartmentRef is header-level only. Returns expense details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        payment_type: {
          type: "string",
          enum: ["Cash", "Check", "CreditCard"],
          description: "Payment method: 'Cash', 'Check', or 'CreditCard'. Cannot be changed after creation.",
        },
        payment_account: {
          type: "string",
          description: "Bank or credit card account name or number (e.g., 'PLAT BUS CHECKING', '5752'). Will be looked up to get ID.",
        },
        txn_date: {
          type: "string",
          description: "Transaction date in YYYY-MM-DD format",
        },
        entity_name: {
          type: "string",
          description: "Payee display name (e.g., 'Acme Supply Co'). Will be looked up to get ID; use entity_type to say which name list it belongs to.",
        },
        entity_id: {
          type: "string",
          description: "Payee ID (use if you already know it, otherwise use entity_name)",
        },
        entity_type: {
          type: "string",
          enum: ["Vendor", "Customer", "Employee"],
          description: "Which name list entity_name/entity_id refers to. Defaults to Vendor.",
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (e.g., '20358', 'Cotati'). Will be looked up to get ID.",
        },
        department_id: {
          type: "string",
          description: "Header-level department/location ID (use if you already know it, otherwise use department_name)",
        },
        memo: {
          type: "string",
          description: "Private memo for the expense",
        },
        doc_number: {
          type: "string",
          description: "Reference number for the expense (optional)",
        },
        lines: {
          type: "array",
          description: "Array of expense line items. Provide account_name OR account_id (name preferred). Optionally provide customer_name OR customer_id to attribute the line to a customer.",
          items: {
            type: "object",
            properties: {
              account_name: {
                type: "string",
                description: "Account name (e.g., 'Alarm', '6123'). Will be looked up to get ID.",
              },
              account_id: {
                type: "string",
                description: "Account ID (use if you already know it, otherwise use account_name)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive number)",
              },
              description: {
                type: "string",
                description: "Line description (optional)",
              },
              customer_name: {
                type: "string",
                description: "Customer or project this line is attributed to (auto-resolved to ID). Sets AccountBasedExpenseLineDetail.CustomerRef. Expense lines accept a customer only — the payee is the header entity_name. The line is marked NotBillable; these tools attribute cost, they do not queue it for re-invoicing.",
              },
              customer_id: {
                type: "string",
                description: "Customer ID (use if you already know it, otherwise use customer_name)",
              },
            },
            required: ["amount"],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["payment_type", "payment_account", "txn_date", "lines"],
    },
  },
  {
    name: "get_sales_receipt",
    annotations: { title: "Get QuickBooks sales receipt", ...READ },
    description: "Fetch a single sales receipt by ID with full details including SyncToken (needed for edits). Returns customer, date, deposit account, department, line details with items/qty/price.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The sales receipt ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_sales_receipt",
    annotations: { title: "Edit QuickBooks sales receipt", ...EDIT_LINES },
    description: "Modify an existing sales receipt. Can update date, memo, customer, deposit account, department, and/or lines. For lines: provide line_id to update existing line, omit line_id to add new line (requires item_name), set delete=true to remove.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Sales receipt ID to edit",
        },
        txn_date: {
          type: "string",
          description: "New transaction date in YYYY-MM-DD format (optional)",
        },
        memo: {
          type: "string",
          description: "New private memo (optional)",
        },
        customer_name: {
          type: "string",
          description: "Customer name (auto-resolved to ID). Also used to restore a customer that was cleared by an earlier edit.",
        },
        deposit_to_account: {
          type: "string",
          description: "New deposit account name/number (Bank account)",
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (auto-resolved to ID)",
        },
        lines: {
          type: "array",
          description: "Line modifications. Provide line_id to update existing line, omit to add new line.",
          items: {
            type: "object",
            properties: {
              line_id: {
                type: "string",
                description: "ID of existing line to update (omit for new line)",
              },
              item_name: {
                type: "string",
                description: "Item (product/service) name — required for new lines, or changes an existing line's item (e.g., 'Sales', 'Catering'). Auto-resolved to ID.",
              },
              item_id: {
                type: "string",
                description: "Item ID (use if you already know it, otherwise use item_name)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive number)",
              },
              qty: {
                type: "number",
                description: "Quantity (default: 1)",
              },
              unit_price: {
                type: "number",
                description: "Price per unit (if omitted, computed from amount / qty)",
              },
              description: {
                type: "string",
                description: "Line description",
              },
              ...SALES_LINE_CLASS_PROPERTIES,
              delete: {
                type: "boolean",
                description: "Set true to remove this line (requires line_id)",
              },
            },
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "create_sales_receipt",
    annotations: { title: "Create QuickBooks sales receipt", ...CREATE },
    description: "Create a sales receipt. Accepts item/customer/department names (will lookup IDs automatically). Lines reference items (products/services) not accounts. Returns receipt details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        txn_date: {
          type: "string",
          description: "Transaction date in YYYY-MM-DD format",
        },
        customer_name: {
          type: "string",
          description: "Customer display name (e.g., 'Cash Sales'). Will be looked up to get ID.",
        },
        customer_id: {
          type: "string",
          description: "Customer ID (use if you already know it, otherwise use customer_name)",
        },
        deposit_to_account: {
          type: "string",
          description: "Bank account name or number to deposit into (e.g., 'Undeposited Funds', '1000'). Will be looked up to get ID.",
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (e.g., '20358', 'Cotati'). Will be looked up to get ID.",
        },
        department_id: {
          type: "string",
          description: "Header-level department/location ID (use if you already know it, otherwise use department_name)",
        },
        memo: {
          type: "string",
          description: "Private memo for the sales receipt",
        },
        doc_number: {
          type: "string",
          description: "Reference number for the sales receipt (optional)",
        },
        lines: {
          type: "array",
          description: "Array of line items. Each line references an item (product/service). Provide item_name OR item_id (name preferred).",
          items: {
            type: "object",
            properties: {
              item_name: {
                type: "string",
                description: "Item (product/service) name (e.g., 'Sales', 'Catering'). Will be looked up to get ID.",
              },
              item_id: {
                type: "string",
                description: "Item ID (use if you already know it, otherwise use item_name)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive or negative). Negative for adjustments/discounts.",
              },
              qty: {
                type: "number",
                description: "Quantity (default: 1)",
              },
              unit_price: {
                type: "number",
                description: "Price per unit (if omitted, computed from amount / qty)",
              },
              description: {
                type: "string",
                description: "Line description (optional)",
              },
              ...SALES_LINE_CLASS_PROPERTIES,
            },
            required: [],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["txn_date", "lines"],
    },
  },
  {
    name: "create_invoice",
    annotations: { title: "Create QuickBooks invoice", ...CREATE },
    description: "Create an invoice. Accepts item/customer/department names (will lookup IDs automatically). Either customer_name or customer_id is REQUIRED — invoices must have a customer. Lines use SalesItemLineDetail (product/service references, not accounts). Returns invoice details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        txn_date: {
          type: "string",
          description: "Transaction date in YYYY-MM-DD format",
        },
        customer_name: {
          type: "string",
          description: "Customer display name (e.g., 'Cash Sales'). Will be looked up to get ID.",
        },
        customer_id: {
          type: "string",
          description: "Customer ID (use if you already know it, otherwise use customer_name)",
        },
        due_date: {
          type: "string",
          description: "Due date in YYYY-MM-DD format (optional)",
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (e.g., '20358', 'Cotati'). Will be looked up to get ID.",
        },
        department_id: {
          type: "string",
          description: "Header-level department/location ID (use if you already know it, otherwise use department_name)",
        },
        memo: {
          type: "string",
          description: "Private memo for the invoice (internal, not visible to customer)",
        },
        customer_memo: {
          type: "string",
          description: "Customer-facing message visible on the invoice",
        },
        bill_email: {
          type: "string",
          description: "Email address to send the invoice to. Required if you want QuickBooks to email the invoice.",
        },
        sales_term_ref: {
          type: "string",
          description: "Payment terms name (e.g., 'Net 30', 'Due on receipt'). Will be looked up to get ID.",
        },
        allow_online_credit_card_payment: {
          type: "boolean",
          description: "Allow customer to pay this invoice with a credit card online. Must be explicitly set — company defaults do not apply via API.",
        },
        allow_online_ach_payment: {
          type: "boolean",
          description: "Allow customer to pay this invoice via bank transfer (ACH) online. Must be explicitly set — company defaults do not apply via API.",
        },
        doc_number: {
          type: "string",
          description: "Reference number for the invoice (optional)",
        },
        lines: {
          type: "array",
          description: "Array of line items. Each line references an item (product/service). Provide item_name OR item_id (name preferred).",
          items: {
            type: "object",
            properties: {
              item_name: {
                type: "string",
                description: "Item (product/service) name (e.g., 'Sales', 'Catering'). Will be looked up to get ID.",
              },
              item_id: {
                type: "string",
                description: "Item ID (use if you already know it, otherwise use item_name)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive or negative). Negative for adjustments/discounts.",
              },
              qty: {
                type: "number",
                description: "Quantity (default: 1)",
              },
              unit_price: {
                type: "number",
                description: "Price per unit (if omitted, computed from amount / qty)",
              },
              description: {
                type: "string",
                description: "Line description (optional)",
              },
              ...SALES_LINE_CLASS_PROPERTIES,
            },
            required: [],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["txn_date", "lines"],
    },
  },
  {
    name: "get_invoice",
    annotations: { title: "Get QuickBooks invoice", ...READ },
    description: "Fetch a single invoice by ID with full details including SyncToken (needed for edits). Returns customer, date, due date, balance, department, line details with items/qty/price.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The invoice ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_invoice",
    annotations: { title: "Edit QuickBooks invoice", ...EDIT_LINES },
    description: "Modify an existing invoice. Can update date, due date, memo, customer, department, terms, email, online payment settings, and/or lines. For lines: provide line_id to update existing line, omit line_id to add new line (requires item_name), set delete=true to remove.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Invoice ID to edit",
        },
        txn_date: {
          type: "string",
          description: "New transaction date in YYYY-MM-DD format (optional)",
        },
        due_date: {
          type: "string",
          description: "New due date in YYYY-MM-DD format (optional)",
        },
        memo: {
          type: "string",
          description: "New private memo (optional)",
        },
        customer_memo: {
          type: "string",
          description: "New customer-facing message visible on the invoice",
        },
        bill_email: {
          type: "string",
          description: "New email address to send the invoice to",
        },
        sales_term_ref: {
          type: "string",
          description: "Payment terms name (e.g., 'Net 30'). Auto-resolved to ID.",
        },
        allow_online_credit_card_payment: {
          type: "boolean",
          description: "Allow customer to pay with credit card online",
        },
        allow_online_ach_payment: {
          type: "boolean",
          description: "Allow customer to pay via bank transfer (ACH) online",
        },
        customer_name: {
          type: "string",
          description: "New customer display name (auto-resolved to ID)",
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (auto-resolved to ID)",
        },
        lines: {
          type: "array",
          description: "Line modifications. Provide line_id to update existing line, omit to add new line.",
          items: {
            type: "object",
            properties: {
              line_id: {
                type: "string",
                description: "ID of existing line to update (omit for new line)",
              },
              item_name: {
                type: "string",
                description: "Item (product/service) name — required for new lines, or changes an existing line's item (e.g., 'Sales', 'Catering'). Auto-resolved to ID.",
              },
              item_id: {
                type: "string",
                description: "Item ID (use if you already know it, otherwise use item_name)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive number)",
              },
              qty: {
                type: "number",
                description: "Quantity (default: 1)",
              },
              unit_price: {
                type: "number",
                description: "Price per unit (if omitted, computed from amount / qty)",
              },
              description: {
                type: "string",
                description: "Line description",
              },
              ...SALES_LINE_CLASS_PROPERTIES,
              delete: {
                type: "boolean",
                description: "Set true to remove this line (requires line_id)",
              },
            },
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "send_invoice",
    annotations: { title: "Email QuickBooks invoice", ...CREATE },
    description: "Email an invoice's PDF to the customer from QuickBooks. Defaults to draft=true, which shows the recipient and an invoice summary (total, balance, due date) without sending; draft=false sends. Refuses an invoice that was already emailed unless allow_resend=true, since every send emails the customer again.",
    inputSchema: {
      type: "object",
      properties: SEND_FORM_PROPERTIES,
      required: ["id"],
    },
  },
  {
    name: "create_estimate",
    annotations: { title: "Create QuickBooks estimate", ...CREATE },
    description: "Create an estimate (quote) for a customer. Accepts item/customer/department/class names (will lookup IDs automatically). customer_name or customer_id is REQUIRED. Lines use SalesItemLineDetail (product/service references). An estimate does not post to the books. Returns estimate details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        txn_date: {
          type: "string",
          description: "Estimate date in YYYY-MM-DD format",
        },
        ...SALES_FORM_HEADER_PROPERTIES,
        expiration_date: {
          type: "string",
          description: "Date the estimate expires, YYYY-MM-DD (optional)",
        },
        txn_status: {
          type: "string",
          enum: ["Pending", "Accepted", "Closed", "Rejected"],
          description: "Estimate status (QuickBooks defaults to Pending)",
        },
        lines: {
          type: "array",
          description: "Line items. Each references an item (product/service). Provide item_name OR item_id.",
          items: {
            type: "object",
            properties: SALES_LINE_PROPERTIES,
            required: [],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["txn_date", "lines"],
    },
  },
  {
    name: "get_estimate",
    annotations: { title: "Get QuickBooks estimate", ...READ },
    description: "Fetch a single estimate by ID with full details including SyncToken (needed for edits): customer, status, expiration, email status, linked invoice, and lines with items/qty/price/class.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The estimate ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_estimate",
    annotations: { title: "Edit QuickBooks estimate", ...EDIT_LINES },
    description: "Modify an existing estimate. Can update date, expiration date, status, customer, department, memos, email, reference number, and/or lines. For lines: provide line_id to update an existing line, omit line_id to add a new line (requires item_name), set delete=true to remove.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Estimate ID to edit",
        },
        txn_date: {
          type: "string",
          description: "New estimate date, YYYY-MM-DD",
        },
        ...SALES_FORM_HEADER_PROPERTIES,
        expiration_date: {
          type: "string",
          description: "New expiration date, YYYY-MM-DD",
        },
        txn_status: {
          type: "string",
          enum: ["Pending", "Accepted", "Closed", "Rejected"],
          description: "New estimate status",
        },
        lines: {
          type: "array",
          description: "Line modifications. Provide line_id to update an existing line, omit to add a new line.",
          items: {
            type: "object",
            properties: SALES_LINE_CHANGE_PROPERTIES,
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "send_estimate",
    annotations: { title: "Email QuickBooks estimate", ...CREATE },
    description: "Email an estimate's PDF to the customer from QuickBooks. Defaults to draft=true, which shows the recipient and an estimate summary without sending; draft=false sends. Refuses an estimate that was already emailed unless allow_resend=true, since every send emails the customer again.",
    inputSchema: {
      type: "object",
      properties: SEND_FORM_PROPERTIES,
      required: ["id"],
    },
  },
  {
    name: "create_credit_memo",
    annotations: { title: "Create QuickBooks credit memo", ...CREATE },
    description: "Create a credit memo: a credit owed to a customer (returns, allowances). Accepts item/customer/department/class names (will lookup IDs automatically). customer_name or customer_id is REQUIRED. Lines use SalesItemLineDetail with positive amounts for the credit. Creating it does not apply it to an invoice. Returns credit memo details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        txn_date: {
          type: "string",
          description: "Credit memo date in YYYY-MM-DD format",
        },
        ...SALES_FORM_HEADER_PROPERTIES,
        lines: {
          type: "array",
          description: "Line items being credited. Each references an item (product/service). Provide item_name OR item_id.",
          items: {
            type: "object",
            properties: SALES_LINE_PROPERTIES,
            required: [],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["txn_date", "lines"],
    },
  },
  {
    name: "get_credit_memo",
    annotations: { title: "Get QuickBooks credit memo", ...READ },
    description: "Fetch a single credit memo by ID with full details including SyncToken (needed for edits), total, remaining credit, and lines.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The credit memo ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_credit_memo",
    annotations: { title: "Edit QuickBooks credit memo", ...EDIT_LINES },
    description: "Modify an existing credit memo. Can update date, customer, department, memos, email, reference number, and/or lines. For lines: provide line_id to update an existing line, omit line_id to add a new line (requires item_name), set delete=true to remove.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Credit memo ID to edit",
        },
        txn_date: {
          type: "string",
          description: "New date, YYYY-MM-DD",
        },
        ...SALES_FORM_HEADER_PROPERTIES,
        lines: {
          type: "array",
          description: "Line modifications. Provide line_id to update an existing line, omit to add a new line.",
          items: {
            type: "object",
            properties: SALES_LINE_CHANGE_PROPERTIES,
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "create_refund_receipt",
    annotations: { title: "Create QuickBooks refund receipt", ...CREATE },
    description: "Create a refund receipt: money paid back to a customer on the spot (the reverse of a sales receipt). refund_from_account is REQUIRED — the bank, credit card or other current asset account the refund is paid out of. Accepts item/customer/department/class/payment-method names (will lookup IDs automatically). Lines use SalesItemLineDetail with positive amounts for what is refunded. Returns refund details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        txn_date: {
          type: "string",
          description: "Refund date in YYYY-MM-DD format",
        },
        ...SALES_FORM_HEADER_PROPERTIES,
        refund_from_account: {
          type: "string",
          description: "Account the refund is paid from (name or number), e.g. '1000' or 'Checking'. Must be a Bank, Credit Card or Other Current Asset account.",
        },
        payment_method: {
          type: "string",
          description: "Payment method name or ID (e.g., 'Check', 'Cash'). Optional.",
        },
        lines: {
          type: "array",
          description: "Line items being refunded. Each references an item (product/service). Provide item_name OR item_id.",
          items: {
            type: "object",
            properties: SALES_LINE_PROPERTIES,
            required: [],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["txn_date", "refund_from_account", "lines"],
    },
  },
  {
    name: "get_refund_receipt",
    annotations: { title: "Get QuickBooks refund receipt", ...READ },
    description: "Fetch a single refund receipt by ID with full details including SyncToken (needed for edits), the account refunded from, payment method, and lines.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The refund receipt ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_refund_receipt",
    annotations: { title: "Edit QuickBooks refund receipt", ...EDIT_LINES },
    description: "Modify an existing refund receipt. Can update date, customer, department, memos, email, reference number, refund-from account, payment method, and/or lines. For lines: provide line_id to update an existing line, omit line_id to add a new line (requires item_name), set delete=true to remove.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Refund receipt ID to edit",
        },
        txn_date: {
          type: "string",
          description: "New date, YYYY-MM-DD",
        },
        ...SALES_FORM_HEADER_PROPERTIES,
        refund_from_account: {
          type: "string",
          description: "New account the refund is paid from (Bank, Credit Card or Other Current Asset)",
        },
        payment_method: {
          type: "string",
          description: "New payment method name or ID",
        },
        lines: {
          type: "array",
          description: "Line modifications. Provide line_id to update an existing line, omit to add a new line.",
          items: {
            type: "object",
            properties: SALES_LINE_CHANGE_PROPERTIES,
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "create_deposit",
    annotations: { title: "Create QuickBooks deposit", ...CREATE },
    description: "Create a bank deposit. Accepts account/department/entity names (will lookup IDs automatically). Lines represent the sources of the deposit — amounts can be positive (income) or negative (fees, deductions). Each line may name the vendor, customer, or employee it came from via entity_name/entity_type. To deposit customer payments sitting in Undeposited Funds, give each such line a linked_txn to its Payment (no account or entity on that line). QuickBooks computes the total from line amounts. Returns deposit details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        deposit_to_account: {
          type: "string",
          description: "Bank account name or number receiving the deposit (e.g., 'PLAT BUS CHECKING', '5752'). Will be looked up to get ID.",
        },
        txn_date: {
          type: "string",
          description: "Transaction date in YYYY-MM-DD format",
        },
        lines: {
          type: "array",
          description: "Array of deposit line items. Each line represents a source of the deposit. Amounts can be positive or negative.",
          items: {
            type: "object",
            properties: {
              amount: {
                type: "number",
                description: "Line amount (positive or negative). Negative for fees/deductions.",
              },
              account_name: {
                type: "string",
                description: "Source account name or number (e.g., 'House Account', '1340', '6210 Bank Service Charges'). Will be looked up to get ID.",
              },
              account_id: {
                type: "string",
                description: "Account ID (use if you already know it, otherwise use account_name)",
              },
              description: {
                type: "string",
                description: "Line description (optional)",
              },
              entity_name: {
                type: "string",
                description: "Name of the vendor, customer, or employee the line came from (e.g., 'Acme Supply Co'). Sets DepositLineDetail.Entity. Will be looked up to get ID.",
              },
              entity_id: {
                type: "string",
                description: "Entity ID (use if you already know it, otherwise use entity_name)",
              },
              entity_type: {
                type: "string",
                enum: ["Vendor", "Customer", "Employee"],
                description: "Which name list entity_name/entity_id refers to. Defaults to Vendor.",
              },
              linked_txn: {
                type: "array",
                description: "Existing transactions this line draws from. To clear a customer Payment out of Undeposited Funds, link it here as [{txn_id: \"<Payment Id>\", txn_type: \"Payment\"}] and omit account_name/account_id/entity on the line: QuickBooks takes the account and customer from the Payment. The line amount should equal the payment amount.",
                items: {
                  type: "object",
                  properties: {
                    txn_id: { type: "string", description: "ID of the linked transaction (e.g., a Payment Id)" },
                    txn_type: { type: "string", description: "Type of the linked transaction (e.g., 'Payment')" },
                  },
                  required: ["txn_id", "txn_type"],
                },
              },
            },
            required: ["amount"],
          },
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (e.g., '20358', 'Cotati'). Will be looked up to get ID.",
        },
        department_id: {
          type: "string",
          description: "Header-level department/location ID (use if you already know it, otherwise use department_name)",
        },
        memo: {
          type: "string",
          description: "Private memo for the deposit",
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["deposit_to_account", "txn_date", "lines"],
    },
  },
  {
    name: "get_deposit",
    annotations: { title: "Get QuickBooks deposit", ...READ },
    description: "Fetch a single deposit by ID with full details including SyncToken (needed for edits). Returns deposit account, date, memo, and line details showing source accounts and amounts.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The deposit ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_deposit",
    annotations: { title: "Edit QuickBooks deposit", ...EDIT_LINES },
    description: "Modify an existing deposit. Can update date, memo, deposit account, department, and/or lines. CRITICAL for line changes: The QB Deposit API does NOT replace lines - it merges them. Lines WITH line_id update existing lines. Lines WITHOUT line_id are ADDED as new. Lines NOT included are KEPT unchanged. To 'delete' a line, you must include ALL existing lines with their line_ids and set unwanted lines to amount: 0. Line amounts must sum to the original deposit total (use expected_total to override for corrupted deposits). Entity (vendor/customer/employee) can be set on any line, new or existing, via entity_name/entity_type; a line_id with no entity input keeps whatever entity the line already had.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Deposit ID to edit",
        },
        txn_date: {
          type: "string",
          description: "New transaction date in YYYY-MM-DD format (optional)",
        },
        memo: {
          type: "string",
          description: "New private memo (optional)",
        },
        deposit_to_account: {
          type: "string",
          description: "New deposit account name/number (Bank account)",
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (auto-resolved to ID)",
        },
        lines: {
          type: "array",
          description: "IMPORTANT: You MUST include ALL existing lines with their line_ids. Lines without line_id are ADDED (not replaced). Lines not included are KEPT (not deleted). To 'delete' a line, set its amount to 0. Line amounts must sum to original deposit total.",
          items: {
            type: "object",
            properties: {
              line_id: {
                type: "string",
                description: "ID of existing line to update (preserves the line's Entity reference unless entity_name/entity_id is given). Omit to create new line.",
              },
              amount: {
                type: "number",
                description: "Line amount (positive or negative number)",
              },
              account_name: {
                type: "string",
                description: "Source account name/number (auto-resolved to ID). Required unless the line is linked to a Payment via linked_txn.",
              },
              description: {
                type: "string",
                description: "Line description",
              },
              entity_name: {
                type: "string",
                description: "Name of the vendor, customer, or employee the line came from (auto-resolved to ID). Sets DepositLineDetail.Entity on new and existing lines alike. Omit to keep the line's current entity; pass \"\" to clear it.",
              },
              entity_id: {
                type: "string",
                description: "Entity ID (use if you already know it, otherwise use entity_name)",
              },
              entity_type: {
                type: "string",
                enum: ["Vendor", "Customer", "Employee"],
                description: "Which name list entity_name/entity_id refers to. Defaults to Vendor.",
              },
              linked_txn: {
                type: "array",
                description: "Existing transactions this line draws from. To clear a customer Payment out of Undeposited Funds, link it here as [{txn_id: \"<Payment Id>\", txn_type: \"Payment\"}] and omit account_name/account_id/entity on the line: QuickBooks takes the account and customer from the Payment. The line amount should equal the payment amount.",
                items: {
                  type: "object",
                  properties: {
                    txn_id: { type: "string", description: "ID of the linked transaction (e.g., a Payment Id)" },
                    txn_type: { type: "string", description: "Type of the linked transaction (e.g., 'Payment')" },
                  },
                  required: ["txn_id", "txn_type"],
                },
              },
            },
            required: ["amount"],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
        expected_total: {
          type: "number",
          description: "Override total validation with this expected amount (for fixing corrupted deposits). Lines must sum to this value instead of current deposit total.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "create_vendor_credit",
    annotations: { title: "Create QuickBooks vendor credit", ...CREATE },
    description: "Create a vendor credit. Accepts vendor/account/department names (will lookup IDs automatically). Lines represent credit amounts applied to expense accounts. Returns credit details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_name: {
          type: "string",
          description: "Vendor display name (e.g., 'Acme Corp'). Will be looked up to get ID.",
        },
        vendor_id: {
          type: "string",
          description: "Vendor ID (use if you already know it, otherwise use vendor_name)",
        },
        txn_date: {
          type: "string",
          description: "Transaction date in YYYY-MM-DD format",
        },
        department_name: {
          type: "string",
          description: "Header-level department/location name (e.g., '20358', 'Cotati'). Will be looked up to get ID.",
        },
        department_id: {
          type: "string",
          description: "Header-level department/location ID (use if you already know it, otherwise use department_name)",
        },
        ap_account: {
          type: "string",
          description: "Accounts Payable account name or number (optional, defaults to standard AP). Only Accounts Payable-type accounts are matched.",
        },
        memo: {
          type: "string",
          description: "Private memo for the vendor credit",
        },
        doc_number: {
          type: "string",
          description: "Reference number for the vendor credit (optional)",
        },
        lines: {
          type: "array",
          description: "Array of line items. Each line credits an expense account.",
          items: {
            type: "object",
            properties: {
              amount: {
                type: "number",
                description: "Line amount (positive number)",
              },
              account_name: {
                type: "string",
                description: "Account name or number (e.g., '5000 Cost of Goods Sold'). Will be looked up to get ID.",
              },
              account_id: {
                type: "string",
                description: "Account ID (use if you already know it, otherwise use account_name)",
              },
              description: {
                type: "string",
                description: "Line description (optional)",
              },
              customer_name: {
                type: "string",
                description: "Customer or project this line is attributed to (auto-resolved to ID). Sets AccountBasedExpenseLineDetail.CustomerRef. Vendor credit lines accept a customer only — the vendor is the header vendor_name. The line is marked NotBillable.",
              },
              customer_id: {
                type: "string",
                description: "Customer ID (use if you already know it, otherwise use customer_name)",
              },
            },
            required: ["amount"],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["txn_date", "lines"],
    },
  },
  {
    name: "get_vendor_credit",
    annotations: { title: "Get QuickBooks vendor credit", ...READ },
    description: "Fetch a single vendor credit by ID with full details including SyncToken (needed for edits). Returns vendor, date, memo, ref number, AP account, and line details showing expense accounts and amounts.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The vendor credit ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_vendor_credit",
    annotations: { title: "Edit QuickBooks vendor credit", ...EDIT_LINES },
    description: "Modify an existing vendor credit. Can update vendor, date, memo, ref number, and/or lines. For lines: provide line_id to update existing line, omit line_id to add new line (requires amount and account_name), set delete=true to remove. A line_id preserves the line's existing customer unless customer_name/customer_id is given; pass customer_name: \"\" to clear it. Note: DepartmentRef is header-level only — lines do not support department.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Vendor Credit ID to edit",
        },
        vendor_name: {
          type: "string",
          description: "New vendor display name (auto-resolved to ID)",
        },
        txn_date: {
          type: "string",
          description: "New transaction date in YYYY-MM-DD format (optional)",
        },
        memo: {
          type: "string",
          description: "New private memo (optional)",
        },
        doc_number: {
          type: "string",
          description: "New reference number (optional)",
        },
        lines: {
          type: "array",
          description: "Line modifications. Provide line_id to update existing line, omit to add new line.",
          items: {
            type: "object",
            properties: {
              line_id: {
                type: "string",
                description: "ID of existing line to update (omit for new line)",
              },
              amount: {
                type: "number",
                description: "Line amount (positive number)",
              },
              account_name: {
                type: "string",
                description: "Account name or number (auto-resolved to ID)",
              },
              description: {
                type: "string",
                description: "Line description",
              },
              customer_name: {
                type: "string",
                description: "Customer or project this line is attributed to (auto-resolved to ID). Omit to keep the line's current customer; pass \"\" to clear it. Vendor credit lines accept a customer only — the vendor is the header vendor_name.",
              },
              customer_id: {
                type: "string",
                description: "Customer ID (use if you already know it, otherwise use customer_name)",
              },
              delete: {
                type: "boolean",
                description: "Set true to remove this line (requires line_id)",
              },
            },
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "create_bill_payment",
    annotations: { title: "Create QuickBooks bill payment", ...CREATE },
    description: "Create a bill payment (the QBO 'check' / 'pay bills' flow). Pays one or more existing bills and optionally applies vendor credits, clearing Accounts Payable. Use this to record vendor ACH/EFT debits or checks so the bank feed can match them — especially when a bank charge equals bills minus credit memos. Amounts default to each bill's open balance and each credit's remaining balance. Returns payment details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_name: {
          type: "string",
          description: "Vendor display name (e.g., 'US Foods'). Will be looked up to get ID.",
        },
        vendor_id: {
          type: "string",
          description: "Vendor ID (use if you already know it, otherwise use vendor_name)",
        },
        payment_account: {
          type: "string",
          description: "Bank account name or number the payment is drawn from (e.g., 'PLAT BUS CHECKING', '5752'). Only Bank-type accounts are matched, so a partial name cannot resolve to an expense or liability account.",
        },
        txn_date: {
          type: "string",
          description: "Payment date in YYYY-MM-DD format (use the bank debit date for bank-feed matching)",
        },
        memo: {
          type: "string",
          description: "Private memo for the payment",
        },
        doc_number: {
          type: "string",
          description: "Reference number, e.g., check number or EFT reference (optional)",
        },
        bills: {
          type: "array",
          description: "Bills to pay. Each bill must belong to the vendor and have an open balance.",
          items: {
            type: "object",
            properties: {
              bill_id: {
                type: "string",
                description: "Bill ID to pay",
              },
              amount: {
                type: "number",
                description: "Amount to apply (optional, defaults to the bill's full open balance)",
              },
            },
            required: ["bill_id"],
          },
        },
        credits: {
          type: "array",
          description: "Vendor credits to apply against the bills (optional). Each credit must belong to the vendor and have remaining balance.",
          items: {
            type: "object",
            properties: {
              vendor_credit_id: {
                type: "string",
                description: "Vendor credit ID to apply",
              },
              amount: {
                type: "number",
                description: "Amount of credit to apply (optional, defaults to the credit's full remaining balance)",
              },
            },
            required: ["vendor_credit_id"],
          },
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["payment_account", "txn_date", "bills"],
    },
  },
  {
    name: "create_transfer",
    annotations: { title: "Create QuickBooks transfer", ...CREATE },
    description: "Move money between two of the company's own accounts (QuickBooks 'Transfer') — bank to bank, or a credit-card paydown. Use this rather than create_expense, which would book the outflow as an expense and never touch the receiving account, or create_journal_entry, which posts the right result but does not read as a transfer in the register or the bank-feed match screen. Defaults to draft: true for a preview.",
    inputSchema: {
      type: "object",
      properties: {
        from_account: {
          type: "string",
          description: "Account the money leaves. Bank or Credit Card only — name, number, or ID.",
        },
        to_account: {
          type: "string",
          description: "Account the money arrives in. Bank or Credit Card only — name, number, or ID.",
        },
        amount: {
          type: "number",
          description: "Amount to move. Must be positive; reverse the accounts rather than passing a negative.",
        },
        txn_date: {
          type: "string",
          description: "Transfer date, YYYY-MM-DD.",
        },
        private_note: {
          type: "string",
          description: "Private note on the transfer.",
        },
        draft: {
          type: "boolean",
          description: "Preview without recording. Default true.",
        },
      },
      required: ["from_account", "to_account", "amount", "txn_date"],
    },
  },
  {
    name: "receive_payment",
    annotations: { title: "Receive QuickBooks customer payment", ...CREATE },
    description: "Record a customer payment against one or more open invoices (QuickBooks 'Receive Payment'), clearing Accounts Receivable. This is the A/R counterpart to create_bill_payment. Not a deposit — create_deposit banks money without settling an invoice — and not a sales receipt, which records a sale that was paid outright and never had an invoice. Defaults to draft: true for a preview.",
    inputSchema: {
      type: "object",
      properties: {
        customer_name: {
          type: "string",
          description: "Customer display name. Either this or customer_id.",
        },
        customer_id: {
          type: "string",
          description: "Customer ID. Either this or customer_name.",
        },
        invoices: {
          type: "array",
          description: "Invoices to settle. Each amount defaults to that invoice's open balance, so the common case needs only the id.",
          items: {
            type: "object",
            properties: {
              invoice_id: { type: "string", description: "Invoice ID" },
              amount: { type: "number", description: "Amount to apply. Defaults to the open balance; may not exceed it." },
            },
            required: ["invoice_id"],
          },
        },
        txn_date: {
          type: "string",
          description: "Payment date, YYYY-MM-DD.",
        },
        deposit_to_account: {
          type: "string",
          description: "Bank account, or Undeposited Funds. Omit to let QuickBooks use its own default, which is normally Undeposited Funds.",
        },
        amount: {
          type: "number",
          description: "Payment total. Defaults to the sum applied to invoices. A larger figure is allowed and leaves the difference as an unapplied credit on the customer; a smaller one is rejected.",
        },
        payment_method: {
          type: "string",
          description: "Payment method name or ID, e.g. 'Check', 'Cash', 'EFT'.",
        },
        reference_no: {
          type: "string",
          description: "Check number or ACH reference.",
        },
        memo: {
          type: "string",
          description: "Private note on the payment.",
        },
        draft: {
          type: "boolean",
          description: "Preview without recording. Default true — shows each invoice's open balance, what is being applied, and what remains.",
        },
      },
      required: ["invoices", "txn_date"],
    },
  },
  {
    name: "get_payment",
    annotations: { title: "Get QuickBooks customer payment", ...READ },
    description: "Fetch a customer payment (Receive Payment) by ID: customer, date, deposit account (or Undeposited Funds), payment method, reference no., the invoices and credit memos it is applied to with amounts, the unapplied amount, whether it has been deposited, and the SyncToken.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The payment ID" },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_payment",
    annotations: { title: "Edit QuickBooks customer payment", ...EDIT_LINES },
    description: "Sparse-edit a customer payment. Header: txn_date, memo, reference_no, deposit_to_account (Bank or Undeposited Funds), payment_method. applications re-applies the payment: each entry sets the amount applied to one invoice (0 removes it; invoices not listed keep their amount; a new invoice of the same customer is added). The payment total never changes: applications net of credit memos must not exceed it, and any remainder is reported as unapplied credit. Credit memo applications are kept as they are. A deposited payment cannot be edited at all. Defaults to draft: true, which shows applications before and after.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Payment ID to edit" },
        txn_date: { type: "string", description: "New payment date (YYYY-MM-DD)" },
        memo: { type: "string", description: "New private memo" },
        reference_no: { type: "string", description: "New reference number (check number etc.)" },
        deposit_to_account: { type: "string", description: "New deposit account: a Bank account, or Undeposited Funds" },
        payment_method: { type: "string", description: "New payment method name or ID (e.g. 'Check')" },
        applications: {
          type: "array",
          description: "Invoice applications to set. Each entry replaces the amount applied to that invoice.",
          items: {
            type: "object",
            properties: {
              invoice_id: { type: "string", description: "Invoice ID" },
              amount: { type: "number", description: "Amount of this payment applied to the invoice (0 removes it)" },
            },
            required: ["invoice_id", "amount"],
          },
        },
        draft: { type: "boolean", description: "If true, show preview without applying (default: true)" },
      },
      required: ["id"],
    },
  },
  {
    name: "get_bill_payment",
    annotations: { title: "Get QuickBooks bill payment", ...READ },
    description: "Fetch a single bill payment by ID with full details including SyncToken. Shows vendor, date, pay type, bank account, linked bills/credits with applied amounts, and flags any unapplied amount (payment total not matching net applied lines).",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The bill payment ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "create_purchase_order",
    annotations: { title: "Create QuickBooks purchase order", ...CREATE },
    description: "Create a purchase order to a vendor. A PO is non-posting: it changes nothing on the books until it is received into a bill, so it takes no A/P account. Lines are either account-based (account_name + amount) or item-based (item_name + qty and unit_price, or amount). Accepts vendor/account/item/class/department names (looked up automatically). Defaults to draft: true for a preview.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_name: { type: "string", description: "Vendor display name. Will be looked up to get ID." },
        vendor_id: { type: "string", description: "Vendor ID (use if you already know it, otherwise use vendor_name)" },
        txn_date: { type: "string", description: "PO date in YYYY-MM-DD format" },
        due_date: { type: "string", description: "Expected (due) date in YYYY-MM-DD format (optional)" },
        department_name: { type: "string", description: "Header-level department/location name (e.g., 'North'). Will be looked up to get ID." },
        department_id: { type: "string", description: "Header-level department/location ID" },
        memo: { type: "string", description: "Private memo (internal, not shown to the vendor)" },
        vendor_message: { type: "string", description: "Message to vendor, printed on the PO" },
        doc_number: { type: "string", description: "PO number (optional; QuickBooks auto-assigns if omitted and custom numbering is off)" },
        po_email: { type: "string", description: "Vendor email address the PO is sent to (POEmail)" },
        ship_addr: {
          type: "object",
          description: "Ship-to address",
          properties: {
            line1: { type: "string", description: "Address line 1" },
            line2: { type: "string", description: "Address line 2" },
            line3: { type: "string", description: "Address line 3" },
            city: { type: "string", description: "City" },
            country_sub_division_code: { type: "string", description: "State/province code" },
            postal_code: { type: "string", description: "Postal code" },
            country: { type: "string", description: "Country" },
          },
        },
        lines: {
          type: "array",
          description: "PO lines. Each line is either an account line (account_name/account_id + amount) or an item line (item_name/item_id + amount, or unit_price with qty defaulting to 1).",
          items: {
            type: "object",
            properties: {
              account_name: { type: "string", description: "Expense account name or number (account line)" },
              account_id: { type: "string", description: "Account ID (account line)" },
              item_name: { type: "string", description: "Item name (item line)" },
              item_id: { type: "string", description: "Item ID (item line)" },
              qty: { type: "number", description: "Quantity (item lines only; default 1)" },
              unit_price: { type: "number", description: "Unit price (item lines only)" },
              amount: { type: "number", description: "Line amount. Required for account lines; for item lines give amount or unit_price." },
              description: { type: "string", description: "Line description" },
              class_name: { type: "string", description: "Class name for this line" },
              class_id: { type: "string", description: "Class ID for this line" },
              customer_name: { type: "string", description: "Customer/project this line is for (marked NotBillable)" },
              customer_id: { type: "string", description: "Customer ID" },
            },
          },
        },
        draft: { type: "boolean", description: "If true, validate and show preview without creating (default: true)" },
      },
      required: ["txn_date", "lines"],
    },
  },
  {
    name: "get_purchase_order",
    annotations: { title: "Get QuickBooks purchase order", ...READ },
    description: "Fetch a single purchase order by ID: vendor, status (Open/Closed), dates, ship-to, vendor email, lines with line IDs, SyncToken, and any bills it has been received into.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The purchase order ID" },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_purchase_order",
    annotations: { title: "Edit QuickBooks purchase order", ...EDIT_LINES },
    description: "Modify a purchase order with a sparse update. Header: vendor, dates, memo, vendor message, PO number, department, status (Open/Closed), vendor email, ship-to address (replaced as a whole). Lines: line_id to update a line (an item line takes item/qty/unit_price/amount, an account line takes account/amount), set delete=true to remove, omit line_id to add. The preview shows lines before and after. Defaults to draft: true.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Purchase order ID to edit" },
        vendor_name: { type: "string", description: "New vendor display name or ID" },
        txn_date: { type: "string", description: "New PO date (YYYY-MM-DD)" },
        due_date: { type: "string", description: "New expected date (YYYY-MM-DD)" },
        memo: { type: "string", description: "New private memo" },
        vendor_message: { type: "string", description: "New message to vendor" },
        doc_number: { type: "string", description: "New PO number" },
        department_name: { type: "string", description: "New header department/location name or ID" },
        po_status: { type: "string", enum: ["Open", "Closed"], description: "Open or Closed. Closing a PO marks it as no longer expecting delivery." },
        po_email: { type: "string", description: "New vendor email address (POEmail)" },
        ship_addr: {
          type: "object",
          description: "New ship-to address. Replaces the whole address; fields left out are cleared.",
          properties: {
            line1: { type: "string", description: "Address line 1" },
            line2: { type: "string", description: "Address line 2" },
            line3: { type: "string", description: "Address line 3" },
            city: { type: "string", description: "City" },
            country_sub_division_code: { type: "string", description: "State/province code" },
            postal_code: { type: "string", description: "Postal code" },
            country: { type: "string", description: "Country" },
          },
        },
        lines: {
          type: "array",
          description: "Line changes. A line_id updates that line and preserves its customer unless customer_name/customer_id is given (pass \"\" to clear).",
          items: {
            type: "object",
            properties: {
              line_id: { type: "string", description: "Existing line ID to update or delete (omit to add a new line)" },
              account_name: { type: "string", description: "Account name or number (account lines)" },
              account_id: { type: "string", description: "Account ID (account lines)" },
              item_name: { type: "string", description: "Item name (item lines)" },
              item_id: { type: "string", description: "Item ID (item lines)" },
              qty: { type: "number", description: "Quantity (item lines)" },
              unit_price: { type: "number", description: "Unit price (item lines)" },
              amount: { type: "number", description: "Line amount" },
              description: { type: "string", description: "Line description" },
              class_name: { type: "string", description: "Class name" },
              class_id: { type: "string", description: "Class ID" },
              customer_name: { type: "string", description: "Customer/project (\"\" clears)" },
              customer_id: { type: "string", description: "Customer ID" },
              delete: { type: "boolean", description: "Set true to remove this line" },
            },
          },
        },
        draft: { type: "boolean", description: "If true, show preview without applying (default: true)" },
      },
      required: ["id"],
    },
  },
  {
    name: "send_purchase_order",
    annotations: { title: "Email QuickBooks purchase order", ...CREATE },
    description: "Email a purchase order to the vendor from QuickBooks. Sends to the PO's vendor email (POEmail) unless send_to is given. An email cannot be recalled, so this defaults to draft: true, which shows the recipient without sending.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Purchase order ID" },
        send_to: { type: "string", description: "Email address to send to instead of the PO's POEmail" },
        draft: { type: "boolean", description: "If true, show who would receive it without sending (default: true)" },
      },
      required: ["id"],
    },
  },
  {
    name: "create_time_activity",
    annotations: { title: "Create QuickBooks time activity", ...CREATE },
    description: "Record a timesheet entry for an employee or a vendor (contractor). Give the duration as hours/minutes, or as start_time/end_time (ISO 8601 with UTC offset) with an optional break — not both. Billable time needs a customer and may carry an hourly_rate; QuickBooks pulls billable time onto that customer's next invoice. Names resolve automatically. Defaults to draft: true for a preview.",
    inputSchema: {
      type: "object",
      properties: {
        employee_name: { type: "string", description: "Employee display name (give an employee or a vendor, not both)" },
        employee_id: { type: "string", description: "Employee ID" },
        vendor_name: { type: "string", description: "Vendor (contractor) display name" },
        vendor_id: { type: "string", description: "Vendor ID" },
        txn_date: { type: "string", description: "Date worked (YYYY-MM-DD)" },
        customer_name: { type: "string", description: "Customer/project the time is for (required when billable)" },
        customer_id: { type: "string", description: "Customer ID" },
        item_name: { type: "string", description: "Service item" },
        item_id: { type: "string", description: "Service item ID" },
        hours: { type: "number", description: "Whole hours, 0-24 (with minutes; not with start_time/end_time)" },
        minutes: { type: "number", description: "Whole minutes, 0-59" },
        start_time: { type: "string", description: "Start, ISO 8601 with offset, e.g. 2026-03-02T09:00:00-08:00" },
        end_time: { type: "string", description: "End, ISO 8601 with offset" },
        break_hours: { type: "number", description: "Break hours (with start_time/end_time only)" },
        break_minutes: { type: "number", description: "Break minutes, 0-59 (with start_time/end_time only)" },
        hourly_rate: { type: "number", description: "Billing rate per hour (billable time only)" },
        billable_status: { type: "string", enum: ["Billable", "NotBillable"], description: "Default NotBillable. Billable requires a customer." },
        description: { type: "string", description: "Description of the work" },
        class_name: { type: "string", description: "Class name" },
        class_id: { type: "string", description: "Class ID" },
        department_name: { type: "string", description: "Department/location name" },
        department_id: { type: "string", description: "Department/location ID" },
        draft: { type: "boolean", description: "If true, validate and show preview without creating (default: true)" },
      },
      required: ["txn_date"],
    },
  },
  {
    name: "get_time_activity",
    annotations: { title: "Get QuickBooks time activity", ...READ },
    description: "Fetch a single time activity by ID: worker (employee or vendor), date, duration, customer, service item, billable status and rate, SyncToken.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The time activity ID" },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_time_activity",
    annotations: { title: "Edit QuickBooks time activity", ...EDIT },
    description: "Sparse-edit a time activity. An entry keeps its duration mode: edit hours/minutes on an hours entry, start_time/end_time/break on a clocked entry. The worker can change to another employee (or another vendor) but not between the two. Defaults to draft: true for a before/after preview.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Time activity ID to edit" },
        employee_name: { type: "string", description: "New employee (entry must already be for an employee)" },
        employee_id: { type: "string", description: "New employee ID" },
        vendor_name: { type: "string", description: "New vendor (entry must already be for a vendor)" },
        vendor_id: { type: "string", description: "New vendor ID" },
        txn_date: { type: "string", description: "New date (YYYY-MM-DD)" },
        customer_name: { type: "string", description: "New customer/project" },
        customer_id: { type: "string", description: "New customer ID" },
        item_name: { type: "string", description: "New service item" },
        item_id: { type: "string", description: "New service item ID" },
        hours: { type: "number", description: "New whole hours, 0-24" },
        minutes: { type: "number", description: "New whole minutes, 0-59" },
        start_time: { type: "string", description: "New start, ISO 8601 with offset" },
        end_time: { type: "string", description: "New end, ISO 8601 with offset" },
        break_hours: { type: "number", description: "New break hours" },
        break_minutes: { type: "number", description: "New break minutes, 0-59" },
        hourly_rate: { type: "number", description: "New billing rate (billable time only)" },
        billable_status: { type: "string", enum: ["Billable", "NotBillable"], description: "New billable status" },
        description: { type: "string", description: "New description" },
        class_name: { type: "string", description: "New class name" },
        class_id: { type: "string", description: "New class ID" },
        department_name: { type: "string", description: "New department/location name" },
        department_id: { type: "string", description: "New department/location ID" },
        draft: { type: "boolean", description: "If true, show preview without applying (default: true)" },
      },
      required: ["id"],
    },
  },
  {
    name: "upload_attachment",
    annotations: { title: "Upload QuickBooks attachment", ...CREATE },
    description: "Attach a file to a transaction or name-list record (invoice, bill, expense, journal entry, customer, vendor, ...). " +
      "The file is uploaded and linked in one request. Source: file_path (local server only; absolute path) or content_base64 + file_name (required on the remote server). " +
      "Allowed types: pdf, png, jpg/jpeg, gif, tif/tiff, csv, txt, rtf, xml, xls/xlsx, ods, doc/docx, ai, eps. Size limit 25 MB by default (QBO_ATTACHMENT_MAX_BYTES). " +
      "Defaults to draft=true: shows the file, size, type and the target record without uploading.",
    inputSchema: {
      type: "object",
      properties: {
        entity_type: {
          type: "string",
          enum: ATTACHMENT_TARGET_ENUM,
          description: "Type of record to attach to (expense = QBO Purchase).",
        },
        entity_id: { type: "string", description: "Id of the record to attach to." },
        file_path: {
          type: "string",
          description: "Absolute path of the file on the machine running the server (stdio only). Restricted to QBO_ATTACHMENT_BASE_DIR when that is set.",
        },
        content_base64: { type: "string", description: "File content, base64-encoded. Requires file_name." },
        file_name: {
          type: "string",
          description: "Name QuickBooks stores for the file; its extension sets the content type. Required with content_base64; defaults to the file_path basename.",
        },
        note: { type: "string", description: "Note shown with the attachment." },
        include_on_send: {
          type: "boolean",
          description: "Include the file when the transaction is emailed to the customer (invoices, estimates, sales receipts).",
        },
        draft: { type: "boolean", description: "If true (default), preview without uploading. Set false to upload." },
      },
      required: ["entity_type", "entity_id"],
    },
  },
  {
    name: "get_attachment",
    annotations: { title: "Get QuickBooks attachment", ...READ },
    description: "Fetch an attachment (Attachable) by Id: file name, size, content type, note, linked records, created/updated times, and a short-lived download URL.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The attachment (Attachable) Id." },
      },
      required: ["id"],
    },
  },
  {
    name: "list_attachments",
    annotations: { title: "List QuickBooks attachments", ...READ },
    description: "List the attachments on one record (entity_type + entity_id), or find attachments by exact file_name. Paged: the remote server returns 50 by default; follow the offset hint for more.",
    inputSchema: {
      type: "object",
      properties: {
        entity_type: {
          type: "string",
          enum: ATTACHMENT_TARGET_ENUM,
          description: "Type of the record whose attachments to list. Requires entity_id.",
        },
        entity_id: { type: "string", description: "Id of the record. Requires entity_type." },
        file_name: { type: "string", description: "Exact file name to search for." },
        limit: { type: "number", description: "Maximum attachments to return (1-1000). Default 50 remote, 1000 local." },
        offset: { type: "number", description: "Number of attachments to skip, for paging. Default 0." },
      },
      required: [],
    },
  },
  {
    name: "edit_attachment",
    annotations: { title: "Edit QuickBooks attachment", ...EDIT },
    description: "Change an attachment's note, its include-on-send flag (applied to all its links), or link it to one more record. The file itself cannot be replaced: upload a new one and delete the old. " +
      "Fetches the current SyncToken and sends a sparse update. Defaults to draft=true with a before/after preview.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The attachment (Attachable) Id." },
        note: { type: "string", description: "New note. An empty string clears it." },
        include_on_send: { type: "boolean", description: "Include the file when the linked transaction is emailed." },
        link_to: {
          type: "object",
          description: "An additional record to link the attachment to. Existing links are kept.",
          properties: {
            entity_type: { type: "string", enum: ATTACHMENT_TARGET_ENUM, description: "Type of the record." },
            entity_id: { type: "string", description: "Id of the record." },
          },
          required: ["entity_type", "entity_id"],
        },
        draft: { type: "boolean", description: "If true (default), preview the change. Set false to apply." },
      },
      required: ["id"],
    },
  },
  {
    name: "download_attachment",
    annotations: { title: "Download QuickBooks attachment", ...READ },
    description: "Get a short-lived download URL for an attachment's file. On the local server, save_to_file=true also downloads it to a temp file and returns the path. The file content is never returned inline.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The attachment (Attachable) Id." },
        save_to_file: { type: "boolean", description: "Local server only: download the file to a temp file and return its path. Default false." },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_entity",
    annotations: { title: "Void, delete or deactivate a QuickBooks record", ...DELETE },
    description:
      "Void, permanently delete, or deactivate a QuickBooks record, behind a two-step confirmation. " +
      "Step 1: call with entity_type and id (and optionally action) and NO confirmation_token — nothing is changed; " +
      "the response describes the record, says exactly what will happen, and returns a confirmation_token (valid 10 minutes, single use). " +
      "Show that preview to the user. Step 2: only if they agree, call again with the same entity_type, id and action plus confirmation_token. " +
      "The token is refused if the record changed since the preview, if it was issued for a different record or action, or if it expired or was already used; " +
      "in each case nothing is changed and you must start again from step 1. " +
      "Default action by type — void (amounts zeroed, record kept; delete also allowed): invoice, sales_receipt, refund_receipt, payment, bill_payment. " +
      "Delete only: journal_entry, bill, deposit, expense, vendor_credit, estimate, credit_memo, purchase_order, time_activity, attachable. " +
      "Deactivate only (reversible; name lists cannot be deleted in QuickBooks): customer, vendor, employee, item. " +
      "confirm=true is still accepted but no longer acts on its own: without a confirmation_token it only returns the preview.",
    inputSchema: {
      type: "object",
      properties: {
        entity_type: {
          type: "string",
          enum: ["journal_entry", "bill", "invoice", "estimate", "credit_memo", "refund_receipt", "purchase_order", "time_activity", "deposit", "sales_receipt", "expense", "vendor_credit", "bill_payment", "payment", "attachable", "customer", "vendor", "employee", "item"],
          description: "The type of record. payment is a received customer payment (see receive_payment); customer, vendor, employee and item are name lists and can only be deactivated.",
        },
        id: {
          type: "string",
          description: "The record ID.",
        },
        action: {
          type: "string",
          enum: ["void", "delete", "deactivate"],
          description: "What to do. Defaults to void for invoice, sales_receipt, refund_receipt, payment and bill_payment (which also allow delete), delete for the other transactions, and deactivate for name lists. Pass the same value on both steps.",
        },
        confirmation_token: {
          type: "string",
          description: "The token returned by the preview (step 1). Omit it to get a preview; pass it back unchanged to carry out the previewed action.",
        },
        confirm: {
          type: "boolean",
          description: "Deprecated. Has no effect on its own; a confirmation_token from the preview is required to change anything.",
        },
      },
      required: ["entity_type", "id"],
    },
  },
  {
    name: "create_customer",
    annotations: { title: "Create QuickBooks customer", ...CREATE },
    description: "Create a customer or sub-customer. Accepts name parts, contact info, addresses, and hierarchy settings. Use parent_ref to create sub-customers or jobs. Returns customer details and a link to view in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        display_name: {
          type: "string",
          description: "Primary display name (must be unique in QuickBooks)",
        },
        given_name: {
          type: "string",
          description: "First/given name (optional)",
        },
        middle_name: {
          type: "string",
          description: "Middle name (optional)",
        },
        family_name: {
          type: "string",
          description: "Last/family name (optional)",
        },
        suffix: {
          type: "string",
          description: "Name suffix, e.g., 'Jr.' (optional)",
        },
        company_name: {
          type: "string",
          description: "Company name (optional)",
        },
        email: {
          type: "string",
          description: "Primary email address (optional)",
        },
        phone: {
          type: "string",
          description: "Primary phone number (optional)",
        },
        mobile: {
          type: "string",
          description: "Mobile phone number (optional)",
        },
        bill_address: {
          type: "object",
          description: "Billing address (optional)",
          properties: {
            line1: { type: "string" },
            line2: { type: "string" },
            line3: { type: "string" },
            line4: { type: "string" },
            line5: { type: "string" },
            city: { type: "string" },
            country_sub_division_code: { type: "string", description: "State/province code" },
            postal_code: { type: "string" },
            country: { type: "string" },
            lat: { type: "string" },
            long: { type: "string" },
          },
        },
        ship_address: {
          type: "object",
          description: "Shipping address (optional, same shape as bill_address)",
          properties: {
            line1: { type: "string" },
            line2: { type: "string" },
            line3: { type: "string" },
            line4: { type: "string" },
            line5: { type: "string" },
            city: { type: "string" },
            country_sub_division_code: { type: "string", description: "State/province code" },
            postal_code: { type: "string" },
            country: { type: "string" },
            lat: { type: "string" },
            long: { type: "string" },
          },
        },
        notes: {
          type: "string",
          description: "Notes about the customer (optional)",
        },
        taxable: {
          type: "boolean",
          description: "Whether the customer is taxable (optional)",
        },
        parent_ref: {
          type: "string",
          description: "Parent customer name or ID to create a sub-customer or job. Will be looked up to get ID.",
        },
        job: {
          type: "boolean",
          description: "Mark this customer as a job (default: false). Jobs track work for a parent customer.",
        },
        bill_with_parent: {
          type: "boolean",
          description: "If true, invoices for this sub-customer are billed to the parent (default: false)",
        },
        preferred_delivery_method: {
          type: "string",
          enum: ["Print", "Email", "None"],
          description: "How invoices are delivered: Print, Email, or None",
        },
        sales_term_ref: {
          type: "string",
          description: "Default payment terms name (e.g., 'Net 30'). Will be looked up to get ID.",
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without creating (default: true)",
        },
      },
      required: ["display_name"],
    },
  },
  {
    name: "get_customer",
    annotations: { title: "Get QuickBooks customer", ...READ },
    description: "Fetch a single customer by ID with full details including SyncToken (needed for edits). Returns name, contact info, addresses, balance, hierarchy (parent/sub-customer), and active status.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The customer ID",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_customer",
    annotations: { title: "Edit QuickBooks customer", ...EDIT },
    description: "Modify an existing customer. Can update name, contact info, addresses, notes, taxable status, active status, hierarchy (parent/sub-customer), delivery method, and payment terms. Set active=false to deactivate (QuickBooks equivalent of delete).",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Customer ID to edit",
        },
        display_name: {
          type: "string",
          description: "New display name (must be unique in QuickBooks)",
        },
        given_name: {
          type: "string",
          description: "New first/given name",
        },
        middle_name: {
          type: "string",
          description: "New middle name",
        },
        family_name: {
          type: "string",
          description: "New last/family name",
        },
        suffix: {
          type: "string",
          description: "New name suffix",
        },
        company_name: {
          type: "string",
          description: "New company name",
        },
        email: {
          type: "string",
          description: "New primary email address",
        },
        phone: {
          type: "string",
          description: "New primary phone number",
        },
        mobile: {
          type: "string",
          description: "New mobile phone number",
        },
        bill_address: {
          type: "object",
          description: "New billing address",
          properties: {
            line1: { type: "string" },
            line2: { type: "string" },
            line3: { type: "string" },
            line4: { type: "string" },
            line5: { type: "string" },
            city: { type: "string" },
            country_sub_division_code: { type: "string", description: "State/province code" },
            postal_code: { type: "string" },
            country: { type: "string" },
            lat: { type: "string" },
            long: { type: "string" },
          },
        },
        ship_address: {
          type: "object",
          description: "New shipping address",
          properties: {
            line1: { type: "string" },
            line2: { type: "string" },
            line3: { type: "string" },
            line4: { type: "string" },
            line5: { type: "string" },
            city: { type: "string" },
            country_sub_division_code: { type: "string", description: "State/province code" },
            postal_code: { type: "string" },
            country: { type: "string" },
            lat: { type: "string" },
            long: { type: "string" },
          },
        },
        notes: {
          type: "string",
          description: "New notes about the customer",
        },
        taxable: {
          type: "boolean",
          description: "Whether the customer is taxable",
        },
        active: {
          type: "boolean",
          description: "Set to false to deactivate customer (QuickBooks equivalent of delete)",
        },
        parent_ref: {
          type: "string",
          description: "Parent customer name or ID (makes this a sub-customer). Auto-resolved to ID.",
        },
        job: {
          type: "boolean",
          description: "Mark as a job (tracks work for a parent customer)",
        },
        bill_with_parent: {
          type: "boolean",
          description: "Bill this sub-customer with its parent",
        },
        preferred_delivery_method: {
          type: "string",
          enum: ["Print", "Email", "None"],
          description: "How invoices are delivered: Print, Email, or None",
        },
        sales_term_ref: {
          type: "string",
          description: "Default payment terms name (e.g., 'Net 30'). Auto-resolved to ID.",
        },
        draft: {
          type: "boolean",
          description: "If true, validate and show preview without saving (default: true)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "create_vendor",
    annotations: { title: "Create QuickBooks vendor", ...CREATE },
    description: "Create a vendor.",
    inputSchema: {
      type: "object",
      properties: {
        display_name: { type: "string", description: "Unique display name" },
        company_name: { type: "string" },
        title: { type: "string", description: "Contact title, e.g. 'Ms.'" },
        given_name: { type: "string" },
        family_name: { type: "string" },
        email: { type: "string" },
        phone: { type: "string" },
        bill_address: {
          type: "object",
          properties: {
            line1: { type: "string" },
            line2: { type: "string" },
            city: { type: "string" },
            state: { type: "string" },
            postal_code: { type: "string" },
          },
        },
        term_ref: { type: "string", description: "Payment terms name or ID" },
        account_number: { type: "string", description: "Your account number with the vendor" },
        vendor_1099: { type: "boolean", description: "Track for 1099" },
        draft: { type: "boolean", description: "Preview only (default: true)" },
      },
      required: ["display_name"],
    },
  },
  {
    name: "edit_vendor",
    annotations: { title: "Edit QuickBooks vendor", ...EDIT },
    description: "Sparse-update a vendor: only fields passed change; bill_address merges into the stored address. active=false deactivates. Read vendors with query (SELECT * FROM Vendor WHERE ...).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Vendor ID" },
        display_name: { type: "string" },
        company_name: { type: "string" },
        title: { type: "string" },
        given_name: { type: "string" },
        family_name: { type: "string" },
        email: { type: "string" },
        phone: { type: "string" },
        bill_address: {
          type: "object",
          properties: {
            line1: { type: "string" },
            line2: { type: "string" },
            city: { type: "string" },
            state: { type: "string" },
            postal_code: { type: "string" },
          },
        },
        term_ref: { type: "string", description: "Payment terms name or ID" },
        account_number: { type: "string" },
        vendor_1099: { type: "boolean" },
        active: { type: "boolean" },
        draft: { type: "boolean", description: "Preview only (default: true)" },
      },
      required: ["id"],
    },
  },
  {
    name: "create_item",
    annotations: { title: "Create QuickBooks item", ...CREATE },
    description: "Create a product/service item (Service, NonInventory, or Inventory) for invoice and sales receipt lines. Accounts are given by name or number and resolved automatically. Inventory items need income_account, expense_account (COGS), asset_account, qty_on_hand and inv_start_date, and require inventory tracking to be enabled in the company. Read items with get_item or query (SELECT * FROM Item WHERE ...).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Unique item name (no colons)" },
        type: { type: "string", enum: ["Service", "NonInventory", "Inventory"], description: "Item type" },
        sku: { type: "string" },
        description: { type: "string", description: "Sales description printed on invoice/receipt lines" },
        purchase_description: { type: "string", description: "Description on purchase lines" },
        unit_price: { type: "number", description: "Default sales price" },
        purchase_cost: { type: "number", description: "Default purchase cost" },
        taxable: { type: "boolean", description: "Subject to sales tax" },
        income_account: { type: "string", description: "Income account name or number (where sales of the item post)" },
        expense_account: { type: "string", description: "Expense account name or number (purchases; COGS for Inventory)" },
        asset_account: { type: "string", description: "Inventory asset account name or number (Inventory only; Other Current Asset accounts)" },
        qty_on_hand: { type: "number", description: "Starting quantity on hand (Inventory only)" },
        inv_start_date: { type: "string", description: "Date the starting quantity is as of, YYYY-MM-DD (Inventory only)" },
        draft: { type: "boolean", description: "Preview only (default: true)" },
      },
      required: ["name", "type"],
    },
  },
  {
    name: "get_item",
    annotations: { title: "Get QuickBooks item", ...READ },
    description: "Fetch one item by ID or exact/partial name, with its income, expense and inventory asset accounts shown by number, name and type, plus prices, quantity on hand and SyncToken.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Item ID" },
        name: { type: "string", description: "Item name (active items; use instead of id)" },
      },
      required: [],
    },
  },
  {
    name: "edit_item",
    annotations: { title: "Edit QuickBooks item", ...EDIT },
    description: "Sparse-update an item: only fields passed change. active=false deactivates (QuickBooks does not delete items). Type, quantity on hand and the inventory start date are not editable here: change quantities with an inventory adjustment in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Item ID" },
        name: { type: "string" },
        sku: { type: "string" },
        description: { type: "string", description: "Sales description" },
        purchase_description: { type: "string" },
        unit_price: { type: "number" },
        purchase_cost: { type: "number" },
        taxable: { type: "boolean" },
        income_account: { type: "string", description: "Income account name or number" },
        expense_account: { type: "string", description: "Expense/COGS account name or number" },
        asset_account: { type: "string", description: "Inventory asset account (Inventory items only)" },
        active: { type: "boolean" },
        draft: { type: "boolean", description: "Preview only (default: true)" },
      },
      required: ["id"],
    },
  },
  {
    name: "create_employee",
    annotations: { title: "Create QuickBooks employee", ...CREATE },
    description: "Create an employee name-list record (a payee for expenses and journal lines). Needs given_name or family_name. Never takes or returns an SSN; payroll setup stays in QuickBooks Payroll.",
    inputSchema: {
      type: "object",
      properties: {
        display_name: { type: "string", description: "Unique display name (QuickBooks builds one from the name parts if omitted)" },
        given_name: { type: "string" },
        family_name: { type: "string" },
        email: { type: "string" },
        phone: { type: "string" },
        address: {
          type: "object",
          properties: {
            line1: { type: "string" },
            line2: { type: "string" },
            city: { type: "string" },
            state: { type: "string" },
            postal_code: { type: "string" },
          },
        },
        employee_number: { type: "string" },
        hired_date: { type: "string", description: "YYYY-MM-DD" },
        released_date: { type: "string", description: "Termination date, YYYY-MM-DD" },
        billable_time: { type: "boolean", description: "Employee's time is billable to customers by default" },
        bill_rate: { type: "number", description: "Default hourly billing rate" },
        draft: { type: "boolean", description: "Preview only (default: true)" },
      },
      required: [],
    },
  },
  {
    name: "get_employee",
    annotations: { title: "Get QuickBooks employee", ...READ },
    description: "Fetch one employee by ID with SyncToken, contact details, dates and billing rate. SSN and birth date are withheld from the output.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Employee ID" },
      },
      required: ["id"],
    },
  },
  {
    name: "edit_employee",
    annotations: { title: "Edit QuickBooks employee", ...EDIT },
    description: "Sparse-update an employee: only fields passed change (the stored SSN is never sent back); address merges into the stored address. active=false deactivates.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Employee ID" },
        display_name: { type: "string", description: "Unique display name (QuickBooks builds one from the name parts if omitted)" },
        given_name: { type: "string" },
        family_name: { type: "string" },
        email: { type: "string" },
        phone: { type: "string" },
        address: {
          type: "object",
          properties: {
            line1: { type: "string" },
            line2: { type: "string" },
            city: { type: "string" },
            state: { type: "string" },
            postal_code: { type: "string" },
          },
        },
        employee_number: { type: "string" },
        hired_date: { type: "string", description: "YYYY-MM-DD" },
        released_date: { type: "string", description: "Termination date, YYYY-MM-DD" },
        billable_time: { type: "boolean", description: "Employee's time is billable to customers by default" },
        bill_rate: { type: "number", description: "Default hourly billing rate" },
        active: { type: "boolean" },
        draft: { type: "boolean", description: "Preview only (default: true)" },
      },
      required: ["id"],
    },
  },
  {
    name: "create_class",
    annotations: { title: "Create QuickBooks class", ...CREATE },
    description: "Create a class (class tracking, e.g. a location or business segment). Give parent_ref (name, full 'Parent:Child' name, or ID) to nest it. Read classes with query (SELECT * FROM Class).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Class name (no colons; use parent_ref to nest)" },
        parent_ref: { type: "string", description: "Parent class name or ID (omit for top level)" },
        draft: { type: "boolean", description: "Preview only (default: true)" },
      },
      required: ["name"],
    },
  },
  {
    name: "edit_class",
    annotations: { title: "Edit QuickBooks class", ...EDIT },
    description: "Rename a class, move it under another parent, or set active=false to deactivate it (QuickBooks keeps it on past transactions). Moving back to the top level is done in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Class ID" },
        name: { type: "string" },
        parent_ref: { type: "string", description: "New parent class name or ID" },
        active: { type: "boolean" },
        draft: { type: "boolean", description: "Preview only (default: true)" },
      },
      required: ["id"],
    },
  },
  {
    name: "create_department",
    annotations: { title: "Create QuickBooks department", ...CREATE },
    description: "Create a department (shown as Location in many companies). Give parent_ref (name, full 'Parent:Child' name, or ID) to nest it. Read departments with query (SELECT * FROM Department).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Department name (no colons; use parent_ref to nest)" },
        parent_ref: { type: "string", description: "Parent department name or ID (omit for top level)" },
        draft: { type: "boolean", description: "Preview only (default: true)" },
      },
      required: ["name"],
    },
  },
  {
    name: "edit_department",
    annotations: { title: "Edit QuickBooks department", ...EDIT },
    description: "Rename a department, move it under another parent, or set active=false to deactivate it (QuickBooks keeps it on past transactions). Moving back to the top level is done in QuickBooks.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Department ID" },
        name: { type: "string" },
        parent_ref: { type: "string", description: "New parent department name or ID" },
        active: { type: "boolean" },
        draft: { type: "boolean", description: "Preview only (default: true)" },
      },
      required: ["id"],
    },
  },
  ...intuitToolDefinitions,
];
