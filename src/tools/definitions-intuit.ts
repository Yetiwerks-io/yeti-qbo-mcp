// Portions derived from intuit/quickbooks-online-mcp-server (Apache-2.0), modified by Yetiwerks.
// Copyright 2025 Intuit, Inc. Licensed under the Apache License, Version 2.0:
// see third_party/intuit-quickbooks-online-mcp-server/LICENSE and NOTICE.
// Source: https://github.com/intuit/quickbooks-online-mcp-server @ e63ce78
// (src/tools/create-term.tool.ts, update-term.tool.ts, create-payment-method.tool.ts,
//  update-payment-method.tool.ts, search-tax-*.tool.ts, get-tax-*.tool.ts,
//  get-invoice-pdf.tool.ts, search-budgets.tool.ts, get-preferences.tool.ts)
//
// Tool schemas for the tools ported from Intuit's server, kept apart from
// definitions.ts so the Apache-licensed part stays in its own file. Spread into
// toolDefinitions there, so the registry, argument validation, the write-safety
// categories and the remote allow-list treat them like every other tool.
//
// Changes from the source: JSON Schema in this server's style instead of zod;
// MCP annotations; draft on every write; no caller-supplied sync_token (the
// edit tools fetch it); update_* renamed edit_*; get/search pairs merged into
// list_* tools with filters; get_invoice_pdf generalized to get_form_pdf.

// Same hint sets as definitions.ts (see the comment there). Repeated rather than
// imported: definitions.ts imports this file.
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
const EDIT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const DRAFT_CREATE = { type: "boolean", description: "If true (default), preview without creating. Set false to create." } as const;
const DRAFT_EDIT = { type: "boolean", description: "If true (default), preview before/after without applying. Set false to apply." } as const;

const TERM_FIELDS = {
  due_days: { type: "number", description: "STANDARD: days after the invoice date the payment is due (0 = due on receipt)." },
  discount_percent: { type: "number", description: "Early-payment discount, 0-100 (up to 2 decimals). Needs discount_days (STANDARD) or discount_day_of_month (DATE_DRIVEN)." },
  discount_days: { type: "number", description: "STANDARD: days the early-payment discount is available. Not later than due_days." },
  day_of_month_due: { type: "number", description: "DATE_DRIVEN: day of the month payment is due (1-31)." },
  due_next_month_days: { type: "number", description: "DATE_DRIVEN: if the invoice is issued within this many days of the due day, it rolls to the next month (0-31)." },
  discount_day_of_month: { type: "number", description: "DATE_DRIVEN: day of the month the early-payment discount ends (1-31)." },
} as const;

const TAX_FILTERS = {
  id: { type: "string", description: "Return only this record." },
  name: { type: "string", description: "Case-insensitive substring of the name." },
  include_inactive: { type: "boolean", description: "Include inactive records. Default false." },
} as const;

export const intuitToolDefinitions = [
  {
    name: "create_term",
    annotations: { title: "Create QuickBooks payment term", ...CREATE },
    description:
      "Create a payment term (e.g. Net 30). STANDARD terms are due a number of days after the invoice date; " +
      "DATE_DRIVEN terms are due on a day of the month. Refuses a name already in use. Defaults to draft=true.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Term name, at most 31 characters." },
        type: { type: "string", enum: ["STANDARD", "DATE_DRIVEN"], description: "Default STANDARD." },
        ...TERM_FIELDS,
        draft: DRAFT_CREATE,
      },
      required: ["name"],
    },
  },
  {
    name: "edit_term",
    annotations: { title: "Edit QuickBooks payment term", ...EDIT },
    description:
      "Sparse-update a payment term: rename, change its days/discount, or deactivate (active=false). " +
      "The term's type cannot change. Fetches the current SyncToken. Defaults to draft=true with a before/after preview.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Term Id (find it with query: SELECT * FROM Term)." },
        name: { type: "string", description: "New name, at most 31 characters." },
        ...TERM_FIELDS,
        active: { type: "boolean", description: "false deactivates the term." },
        draft: DRAFT_EDIT,
      },
      required: ["id"],
    },
  },
  {
    name: "create_payment_method",
    annotations: { title: "Create QuickBooks payment method", ...CREATE },
    description: "Create a payment method (e.g. Check, ACH, Visa). Refuses a name already in use. Defaults to draft=true.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Payment method name, at most 31 characters." },
        type: { type: "string", enum: ["CREDIT_CARD", "NON_CREDIT_CARD"], description: "Default NON_CREDIT_CARD." },
        draft: DRAFT_CREATE,
      },
      required: ["name"],
    },
  },
  {
    name: "edit_payment_method",
    annotations: { title: "Edit QuickBooks payment method", ...EDIT },
    description: "Sparse-update a payment method: rename, change type, or deactivate (active=false). Fetches the current SyncToken. Defaults to draft=true.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Payment method Id (find it with query: SELECT * FROM PaymentMethod)." },
        name: { type: "string", description: "New name, at most 31 characters." },
        type: { type: "string", enum: ["CREDIT_CARD", "NON_CREDIT_CARD"], description: "New type." },
        active: { type: "boolean", description: "false deactivates the payment method." },
        draft: DRAFT_EDIT,
      },
      required: ["id"],
    },
  },
  {
    name: "list_tax_codes",
    annotations: { title: "List QuickBooks tax codes", ...READ },
    description:
      "List sales tax codes with their rates resolved: each rate's name, percentage and agency, and the combined percentage. " +
      "Read-only (the QBO API does not create tax codes).",
    inputSchema: { type: "object", properties: { ...TAX_FILTERS }, required: [] },
  },
  {
    name: "list_tax_rates",
    annotations: { title: "List QuickBooks tax rates", ...READ },
    description: "List tax rates with percentage, agency name and effective-date history. Read-only.",
    inputSchema: { type: "object", properties: { ...TAX_FILTERS }, required: [] },
  },
  {
    name: "list_tax_agencies",
    annotations: { title: "List QuickBooks tax agencies", ...READ },
    description: "List tax agencies: whether each tracks tax on sales and/or purchases, and the last filing date. Read-only.",
    inputSchema: {
      type: "object",
      properties: { id: TAX_FILTERS.id, name: TAX_FILTERS.name },
      required: [],
    },
  },
  {
    name: "get_form_pdf",
    annotations: { title: "Download QuickBooks form PDF", ...READ },
    description:
      "Download the PDF QuickBooks renders for an invoice, estimate, sales receipt or credit memo. " +
      "Local server: saved to a file and the path returned (output_path only inside QBO_PDF_OUTPUT_DIR). " +
      "Remote server: returned base64-encoded only with include_base64=true. Size cap QBO_PDF_MAX_BYTES (default 10 MB).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Id of the transaction." },
        entity_type: {
          type: "string",
          enum: ["invoice", "estimate", "sales_receipt", "credit_memo"],
          description: "Default invoice.",
        },
        output_path: { type: "string", description: "Local only: where to write the .pdf, inside QBO_PDF_OUTPUT_DIR. Default: the session temp directory." },
        overwrite: { type: "boolean", description: "Local only: replace an existing file at output_path. Default false." },
        include_base64: { type: "boolean", description: "Remote only: include the PDF bytes base64-encoded. Default false." },
      },
      required: ["id"],
    },
  },
  {
    name: "list_budgets",
    annotations: { title: "List QuickBooks budgets", ...READ },
    description:
      "List budgets with totals per account and per period. Filter by id, name, or account (name substring or Id). " +
      "Budgets are read-only in the QBO API. Compare against actuals with get_profit_loss.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Return only this budget." },
        name: { type: "string", description: "Case-insensitive substring of the budget name." },
        account: { type: "string", description: "Only lines for accounts whose name contains this, or with this account Id." },
        include_inactive: { type: "boolean", description: "Include inactive budgets. Default false." },
        include_raw: { type: "boolean", description: "Append the raw budget lines (remote server). Default false." },
      },
      required: [],
    },
  },
  {
    name: "get_preferences",
    annotations: { title: "Get QuickBooks company preferences", ...READ },
    description:
      "Company settings that change how the books behave: book close date, cash/accrual report basis, class tracking " +
      "(per line or per transaction), location tracking, fiscal year, sales tax, multicurrency, custom numbering. " +
      "Pass section for one settings group in full.",
    inputSchema: {
      type: "object",
      properties: {
        section: {
          type: "string",
          enum: ["accounting", "reports", "sales_forms", "purchases", "products", "time_tracking", "tax", "currency", "email_messages", "other"],
          description: "One settings group, shown in full.",
        },
        include_raw: { type: "boolean", description: "Append the raw preferences JSON (remote server). Default false." },
      },
      required: [],
    },
  },
];
