# QuickBooks MCP Server

An MCP server for QuickBooks Online — built for bookkeepers, CFOs, and accountants who use AI assistants in their daily workflow.

Ask your AI assistant to pull a P&L report, create a journal entry, or investigate an account balance — using plain language, not API payloads.

## Why This Server?

Intuit provides an [official MCP server](https://github.com/intuit/quickbooks-online-mcp-server) that's a solid starting point for developers exploring the QuickBooks API. This server takes a different approach: it's designed for **financial professionals working in production books**.

### Use natural language, not internal IDs

Intuit's server requires QuickBooks internal IDs for every reference — you need to look up a vendor's ID before creating a bill. This server resolves names automatically:

```
"Create a bill for PG&E, $450 to Utilities, dated 2025-01-15"
→ Vendor, account, and department names are resolved automatically
```

### Financial reports built in

This is the only QuickBooks MCP server with report tools. Pull a P&L, Balance Sheet, or Trial Balance — broken down by month, department, or class — without leaving your AI conversation.

### Safe by default

Every create and edit operation defaults to **draft/preview mode**. You see exactly what will be written to your books before committing. No accidental journal entries or misclassified expenses.

Need a server that cannot write at all? Set `QBO_READ_ONLY=true` (or switch off creates, edits or deletes individually) — see [Write-Safety Switches](#write-safety-switches).

### One query tool instead of dozens

Instead of separate search tools for each entity type, a single SQL-like `query` tool works across all QuickBooks entities. AI assistants write SQL naturally, and QuickBooks validates it — no field whitelists to maintain.

```
"SELECT * FROM Purchase WHERE TxnDate >= '2025-01-01' AND TxnDate <= '2025-01-31'"
```

### Production-ready credential management

Store credentials locally for personal use, or in AWS Secrets Manager for shared environments. OAuth tokens refresh automatically and persist across sessions.

### At a glance

| | Intuit Official | This Server |
|--|-----------------|-------------|
| **Audience** | Developers exploring the API | Bookkeepers, CFOs, accountants |
| **Name resolution** | Requires internal QB IDs | Resolves names automatically |
| **Financial reports** | None | P&L, Balance Sheet, Trial Balance |
| **Write safety** | Executes immediately | Draft preview by default |
| **Query approach** | Entity-specific search tools | SQL-like queries across all entities |
| **Credentials** | Local `.env` file | Local file or AWS Secrets Manager |
| **Distribution** | Clone from GitHub | `npx quickbooks-mcp` |

## Prerequisites

- **QuickBooks Developer Account**: Register at [developer.intuit.com](https://developer.intuit.com)
- **Node.js 18+**

## Installation Options

Choose the setup that fits your use case:

| Setup | Best For |
|-------|----------|
| [NPM Install](#option-1-npm-install) | Quick setup, using your own QuickBooks app |
| [Local Checkout](#option-2-local-checkout) | Development, customization |
| [AWS Mode](#option-3-aws-mode) | Shared/production environments |

---

## Option 1: NPM Install

The simplest way to get started. Credentials are stored locally on your machine.

### 1. Create a QuickBooks App

1. Go to [developer.intuit.com](https://developer.intuit.com) and sign in
2. Create a new app (or select an existing one)
3. Go to "Keys & credentials"
4. Note your **Client ID** and **Client Secret**
5. Under "Redirect URIs", add: `https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl`

### 2. Add to Claude Code

Add to your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "quickbooks": {
      "command": "npx",
      "args": ["-y", "quickbooks-mcp"]
    }
  }
}
```

### 3. Configure Credentials

Create `~/.quickbooks-mcp/credentials.json`:

```json
{
  "client_id": "your_client_id",
  "client_secret": "your_client_secret"
}
```

### 4. Authenticate

Once Claude Code is running, use the `qbo_authenticate` tool:

1. Call `qbo_authenticate` with no arguments to get an authorization URL
2. Open the URL in your browser and authorize the app
3. Copy the `code` and `realmId` from the redirect URL
4. Call `qbo_authenticate` again with the authorization code and realm ID

Your OAuth tokens will be saved and automatically refreshed.

---

## Option 2: Local Checkout

For development or customization.

### 1. Create a QuickBooks App

Follow the same steps as Option 1 above.

### 2. Clone and Build

```bash
git clone https://github.com/laf-rge/quickbooks-mcp.git
cd quickbooks-mcp
npm install
npm run build
```

### 3. Add to Claude Code

Add to your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "quickbooks": {
      "command": "node",
      "args": ["/path/to/quickbooks-mcp/dist/index.js"]
    }
  }
}
```

### 4. Configure Credentials

Create `~/.quickbooks-mcp/credentials.json` with your client credentials (same as Option 1), then run `qbo_authenticate` to complete the OAuth flow.

---

## Option 3: AWS Mode

For shared or production environments. Stores credentials in AWS Secrets Manager.

### 1. Create AWS Resources

**Create the secret in Secrets Manager:**

```bash
aws secretsmanager create-secret \
  --name prod/qbo \
  --secret-string '{
    "client_id": "your_client_id",
    "client_secret": "your_client_secret",
    "access_token": "your_access_token",
    "refresh_token": "your_refresh_token",
    "redirect_url": "https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl"
  }'
```

**Store Company ID in SSM Parameter Store:**

```bash
aws ssm put-parameter \
  --name /prod/qbo/company_id \
  --value "your_company_id" \
  --type SecureString
```

### 2. Configure the Server

Create a `.env` file in the quickbooks-mcp directory:

```bash
QBO_CREDENTIAL_MODE=aws
AWS_REGION=us-east-2
QBO_SECRET_NAME=prod/qbo
QBO_COMPANY_ID_PARAM=/prod/qbo/company_id
```

> **Note**: Due to a [known Claude Code bug](https://github.com/anthropics/claude-code/issues/1254), environment variables from `.mcp.json` are not reliably passed to MCP servers. The `.env` file workaround is required.

### 3. Add to Claude Code

```json
{
  "mcpServers": {
    "quickbooks": {
      "command": "node",
      "args": ["/path/to/quickbooks-mcp/dist/index.js"]
    }
  }
}
```

### 4. IAM Permissions

The server needs these AWS permissions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue"
      ],
      "Resource": "arn:aws:secretsmanager:*:*:secret:prod/qbo*"
    },
    {
      "Effect": "Allow",
      "Action": ["ssm:GetParameter"],
      "Resource": "arn:aws:ssm:*:*:parameter/prod/qbo/*"
    }
  ]
}
```

---

## Inline Output Mode

By default, large responses (reports, query results) are written to `/tmp` files and the server returns a file path. This works well for Claude Code in terminal environments but breaks in **Claude Desktop** and **plugin environments** where the model cannot read from `/tmp`.

Set `QBO_INLINE_OUTPUT=true` to return all responses inline instead.

**Option A — via `.env` file** (recommended for local checkout):

Create a `.env` file in the quickbooks-mcp directory:

```bash
QBO_INLINE_OUTPUT=true
```

**Option B — via `.mcp.json` env block** (recommended for NPM install):

```json
{
  "mcpServers": {
    "quickbooks": {
      "command": "npx",
      "args": ["-y", "quickbooks-mcp"],
      "env": {
        "QBO_CREDENTIAL_MODE": "local",
        "QBO_INLINE_OUTPUT": "true"
      }
    }
  }
}
```

> **Note**: Due to a [known Claude Code bug](https://github.com/anthropics/claude-code/issues/1254), environment variables from `.mcp.json` are not reliably passed to MCP servers in some configurations. If Option B doesn't work, use the `.env` file workaround.

---

## Write-Safety Switches

Environment flags can take whole categories of tools off the server. Reads are always on.

| Flag | Turns off |
|------|-----------|
| `QBO_DISABLE_WRITE` | Every tool that creates or posts something: `create_*`, `receive_payment`, `create_transfer`, and any future write tool |
| `QBO_DISABLE_UPDATE` | The `edit_*` tools |
| `QBO_DISABLE_DELETE` | `delete_entity` |
| `QBO_READ_ONLY` | All three of the above |

A flag is on when set to `true`, `1` or `yes` (any case). `qbo_authenticate` is never switched off, so a read-only local server can still be connected.

Each tool's category comes from its MCP annotations, and it fails closed: any tool that is not marked read-only counts as a write unless it is an edit or the delete tool. A new write tool is therefore covered by `QBO_DISABLE_WRITE` without anyone having to remember to add it.

This is enforced on the server, not just hidden: a disabled tool is left out of the tool list, and a call to it by name is refused before anything runs (`Tool "create_bill" is disabled on this server (QBO_DISABLE_WRITE).`). Over HTTP (Lambda) a disabled tool is simply not in the remote tool list and calls to it are rejected. The server logs the disabled categories to stderr at startup.

The flags work in a `.env` file or in the MCP config `env` block:

```json
{
  "mcpServers": {
    "quickbooks-readonly": {
      "command": "npx",
      "args": ["-y", "quickbooks-mcp"],
      "env": {
        "QBO_CREDENTIAL_MODE": "local",
        "QBO_READ_ONLY": "true"
      }
    }
  }
}
```

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `QBO_CREDENTIAL_MODE` | `local` | Credential storage: `local` or `aws` |
| `QBO_CLIENT_ID` | - | QuickBooks app Client ID (local mode) |
| `QBO_CLIENT_SECRET` | - | QuickBooks app Client Secret (local mode) |
| `QBO_CREDENTIAL_FILE` | `~/.quickbooks-mcp/credentials.json` | Custom credential file path. A leading `~` is expanded to your home directory, so it works in an MCP client's JSON `env` block where no shell is present to expand it. |
| `QBO_INLINE_OUTPUT` | `false` | Return responses inline instead of writing to `/tmp` files. Required when using Claude Desktop or plugin environments where file-based output is not accessible to the model. |
| `QBO_READ_ONLY` | `false` | Turn off every write, edit and delete tool; reads stay on. See [Write-Safety Switches](#write-safety-switches). |
| `QBO_DISABLE_WRITE` | `false` | Turn off tools that create or post records (`create_*`, `receive_payment`, ...). |
| `QBO_DISABLE_UPDATE` | `false` | Turn off the `edit_*` tools. |
| `QBO_DISABLE_DELETE` | `false` | Turn off `delete_entity`. |
| `QBO_SANDBOX` | `false` | Use QuickBooks sandbox environment. Also switches the "View in QuickBooks" deep links to `app.sandbox.qbo.intuit.com` so they cannot open the production company. |
| `QBO_CONFIRM_SECRET` | random per process | HMAC key for `delete_entity` confirmation tokens. Set it (any long random string, kept secret) when the preview and confirm calls may hit different processes, e.g. Lambda containers. |
| `QBO_PDF_OUTPUT_DIR` | - | Directory `get_form_pdf`'s `output_path` may write into (local only). Unset: PDFs go to the session temp directory. |
| `QBO_PDF_MAX_BYTES` | `10485760` | Largest PDF `get_form_pdf` will accept. |
| `AWS_REGION` | `us-east-2` | AWS region (aws mode) |
| `QBO_SECRET_NAME` | `prod/qbo` | Secrets Manager secret name (aws mode) |
| `QBO_COMPANY_ID_PARAM` | `/prod/qbo/company_id` | SSM parameter path (aws mode) |

---

## Available Tools

| Tool | Description |
|------|-------------|
| **Setup** | |
| `qbo_authenticate` | Set up OAuth credentials (local mode only) |
| `get_company_info` | Get connected company information |
| **Query & Reports** | |
| `query` | Run SQL-like queries against any QuickBooks entity |
| `list_accounts` | List chart of accounts with filtering |
| `get_profit_loss` | Profit & Loss report (by month, department, class, etc.) |
| `get_balance_sheet` | Balance Sheet report |
| `get_trial_balance` | Trial Balance report (`flags: true` adds a close-review pass for wrong-side and uncategorized/suspense balances) |
| `get_report` | Any of 24 other QuickBooks reports — A/R and A/P aging, customer and vendor balances, transaction lists, general ledger, journal, sales by customer/item/class/department, cash flow, and the detail variants |
| `get_aging` | A/R or A/P aging, parsed: bucket totals and share, total past due, customers/vendors ranked most overdue first, filters (`min_balance`, `only_past_due`); `detail: true` lists open items with days past due, grouped by customer/vendor. Totals are checked against the report's own total row |
| `get_entity_ranking` | Customers ranked by sales or vendors by expenses — top N with share and cumulative share of the total, cash or accrual |
| `query_account_transactions` | All transactions affecting a specific account (13 posting entity types, paginated, optional sub-account rollup; see `docs/entity-coverage.md` for limits) |
| `account_period_summary` | Period summary for an account (opening/closing balance, debits, credits, count) |
| **Journal Entries** | |
| `create_journal_entry` | Create a journal entry (validates debits = credits; lines take `entity_name`/`entity_type`) |
| `get_journal_entry` | Fetch a journal entry by ID |
| `edit_journal_entry` | Modify an existing journal entry |
| **Bills** | |
| `create_bill` | Create a vendor bill (lines take `customer_name`) |
| `get_bill` | Fetch a bill by ID |
| `edit_bill` | Modify an existing bill |
| **Purchase Orders** | |
| `create_purchase_order` | Create a purchase order (account or item lines; non-posting, no A/P account) |
| `get_purchase_order` | Fetch a purchase order by ID, including status and bills it was received into |
| `edit_purchase_order` | Sparse-edit a purchase order: header, status (Open/Closed), ship-to, lines |
| `send_purchase_order` | Email a purchase order to the vendor (draft preview shows the recipient) |
| **Expenses** | |
| `create_expense` | Create an expense (Cash, Check, or Credit Card; payee may be a vendor, customer, or employee) |
| `get_expense` | Fetch an expense by ID |
| `edit_expense` | Modify an existing expense |
| **Sales Receipts** | |
| `create_sales_receipt` | Create a sales receipt with item lines (lines take `class_name`) |
| `get_sales_receipt` | Fetch a sales receipt by ID |
| `edit_sales_receipt` | Modify an existing sales receipt |
| **Invoices** | |
| `create_invoice` | Create an invoice with item lines (customer required; lines take `class_name`) |
| `get_invoice` | Fetch an invoice by ID |
| `edit_invoice` | Modify an existing invoice |
| `send_invoice` | Email an invoice PDF to the customer (draft preview shows the recipient; refuses a resend unless asked) |
| **Estimates** | |
| `create_estimate` | Create an estimate with item lines (customer required; lines take `class_name`) |
| `get_estimate` | Fetch an estimate by ID |
| `edit_estimate` | Modify an existing estimate, including its status (Pending/Accepted/Closed/Rejected) |
| `send_estimate` | Email an estimate PDF to the customer (draft preview shows the recipient; refuses a resend unless asked) |
| **Credit Memos** | |
| `create_credit_memo` | Create a customer credit memo with item lines (lines take `class_name`) |
| `get_credit_memo` | Fetch a credit memo by ID, with remaining credit |
| `edit_credit_memo` | Modify an existing credit memo |
| **Refund Receipts** | |
| `create_refund_receipt` | Refund a customer on the spot from a bank or card account (`refund_from_account`, optional `payment_method`; lines take `class_name`) |
| `get_refund_receipt` | Fetch a refund receipt by ID |
| `edit_refund_receipt` | Modify an existing refund receipt |
| **Deposits** | |
| `create_deposit` | Create a bank deposit (lines take `entity_name`/`entity_type`) |
| `get_deposit` | Fetch a deposit by ID |
| `edit_deposit` | Modify an existing deposit (lines take `entity_name`/`entity_type`) |
| **Vendor Credits** | |
| `create_vendor_credit` | Create a vendor credit (lines take `customer_name`) |
| `get_vendor_credit` | Fetch a vendor credit by ID |
| `edit_vendor_credit` | Modify an existing vendor credit |
| **Bill Payments** | |
| `create_bill_payment` | Pay bills and apply vendor credits (the QBO "check" / pay-bills flow) |
| `receive_payment` | Record a customer payment against open invoices (A/R counterpart to `create_bill_payment`); each line defaults to the invoice's open balance |
| `get_payment` | Fetch a customer payment by ID: deposit account, invoices/credit memos applied, unapplied amount, deposited or not |
| `edit_payment` | Sparse-edit a customer payment's header, or re-apply it across the customer's invoices (total unchanged; before/after preview) |
| `create_transfer` | Move money between two of the company's own accounts (bank↔bank, credit-card paydown) |
| `get_bill_payment` | Fetch a bill payment by ID; flags unapplied amounts |
| **Time Activities** | |
| `create_time_activity` | Record time for an employee or vendor (hours/minutes or start/end; billable time needs a customer) |
| `get_time_activity` | Fetch a time activity by ID |
| `edit_time_activity` | Sparse-edit a time activity (keeps its duration mode) |
| **Vendors** | |
| `create_vendor` | Create a vendor (contact, billing address, terms, account number, 1099 flag) |
| `edit_vendor` | Sparse-update a vendor; `active: false` deactivates. Read vendors with `query` |
| **Attachments** | |
| `upload_attachment` | Attach a file (pdf, images, office docs, csv, ...) to a transaction, customer or vendor; uploaded and linked in one request. `file_path` locally, `content_base64` + `file_name` remotely |
| `get_attachment` | Fetch an attachment's details and a short-lived download URL |
| `list_attachments` | List the attachments on a record, or find them by file name (paged) |
| `edit_attachment` | Change an attachment's note or include-on-send flag, or link it to another record |
| `download_attachment` | Short-lived download URL; locally, `save_to_file: true` saves it to a temp file |
| **Items** | |
| `create_item` | Create a Service, NonInventory, or Inventory item; income/expense/asset accounts by name or number |
| `get_item` | Fetch an item by ID or name, with its accounts shown by number, name, and type |
| `edit_item` | Sparse-update an item (prices, descriptions, accounts, SKU, taxable); `active: false` deactivates |
| **Employees** | |
| `create_employee` | Create an employee record (name, contact, address, hire date, employee number, bill rate); never takes an SSN |
| `get_employee` | Fetch an employee by ID (SSN and birth date withheld) |
| `edit_employee` | Sparse-update an employee; `active: false` deactivates. The masked SSN is never sent back |
| **Classes & Departments** | |
| `create_class` | Create a class, optionally nested under a parent class |
| `edit_class` | Rename, re-parent, or deactivate (`active: false`) a class |
| `create_department` | Create a department/location, optionally nested under a parent |
| `edit_department` | Rename, re-parent, or deactivate (`active: false`) a department/location |
| **Settings, tax and budgets** (Apache-2.0-derived, see [NOTICE](NOTICE)) | |
| `create_term` | Create a payment term (STANDARD: due in N days; DATE_DRIVEN: due on a day of the month), with an optional early-payment discount |
| `edit_term` | Sparse-update a term (days, discount, name); `active: false` deactivates |
| `create_payment_method` | Create a payment method (credit card or not) |
| `edit_payment_method` | Rename, retype, or deactivate a payment method |
| `list_tax_codes` | Tax codes with their rates, agencies and combined percentage resolved |
| `list_tax_rates` | Tax rates with agency and effective-date history |
| `list_tax_agencies` | Tax agencies and what they track |
| `get_form_pdf` | PDF of an invoice, estimate, sales receipt or credit memo: saved to a file locally, base64 on request remotely |
| `list_budgets` | Budgets with per-account and per-period totals |
| `get_preferences` | Company settings that matter: book close date, cash/accrual basis, class/location tracking, sales tax, fiscal year |
| **Delete** | |
| `delete_entity` | Void, delete or deactivate a record behind a two-step confirmation token: voids invoices, sales receipts, refund receipts, received payments and bill payments (delete optional); deletes journal entries, bills, estimates, credit memos, purchase orders, time activities, deposits, expenses, vendor credits and attachments; deactivates customers, vendors, employees and items |

### Deleting Is Two Steps

`delete_entity` never changes anything on its first call. Without a
`confirmation_token` it reads the record, describes it, says what will happen
(voided, permanently deleted, or made inactive) and returns a token valid for 10
minutes. Only a second call carrying that token acts — and only if the record's
`SyncToken` is unchanged since the preview, the token was issued for the same
`entity_type`, `id` and `action`, and it has not expired or been used. Any
mismatch is refused with nothing changed; start again from the preview. The
older `confirm: true` flag is still accepted but no longer acts on its own.

Tokens are signed with a random per-process key unless `QBO_CONFIRM_SECRET` is
set. On Lambda (or any deployment where the preview and the confirmation may be
served by different processes) set `QBO_CONFIRM_SECRET`, or a token issued by one
container is refused by the next.

### Naming Vendors, Customers, and Employees

Every write tool that can attribute a line or a header to a name list accepts a
name and resolves it to an ID, the same way `account_name` and
`department_name` do. Which parameter you get depends on what QuickBooks will
actually store there:

| Parameter | Where it applies | Accepts |
|-----------|------------------|---------|
| `entity_name` + `entity_type` | `create_deposit` / `edit_deposit` lines, `create_journal_entry` / `edit_journal_entry` lines, `create_expense` / `edit_expense` header payee | Vendor, Customer, or Employee. `entity_type` defaults to `Vendor`. |
| `customer_name` | `create_bill` / `edit_bill`, `create_expense` / `edit_expense`, `create_vendor_credit` / `edit_vendor_credit` lines | Customer only — QuickBooks stores a `CustomerRef` on these lines and has no vendor or employee option. |
| `vendor_name` | `create_bill`, `create_vendor_credit`, `create_bill_payment` headers | Vendor only. |
| `customer_name` (header) | `create_invoice`, `create_sales_receipt` | Customer only. Their item lines have no per-line entity. |

Each also has an `_id` form (`entity_id`, `customer_id`) if you already know the
internal ID. On edit tools, the rule for line parameters is:

- **omit** the parameter and a line addressed by `line_id` keeps the entity it
  already has;
- **name** one and it is set or replaced;
- **pass an empty string** (`entity_name: ""`) and it is cleared.

See [`docs/quickbooks-api-limitations.md`](docs/quickbooks-api-limitations.md#entity-attribution-is-four-different-fields)
for the underlying QBO field shapes, which are not uniform.

### Parameter Names Are Enforced

Arguments are checked against the schema each tool advertises, before anything
runs. An unknown parameter is an error that names the closest valid one, a
missing required parameter is an error, and an `edit_*` call with no field to
change is an error rather than a write that reports success.

The alternative is silence. A handler reads the parameters it knows about, so a
misspelled one is simply absent: a create call that puts the date under the
wrong key posts on today's date, an as-of report asked for a date range returns
today's balances, and an edit whose fields are all misspelled comes back
"updated successfully" having changed nothing. None of those raise anything for
the caller to notice.

Relatedly, when QuickBooks accepts an update without advancing the record's
`SyncToken` — meaning the payload matched what was already stored — the edit
tools report no change instead of success.

---

## Token Refresh

The server automatically refreshes OAuth tokens on each request and persists them back to your credential store (local file or AWS Secrets Manager).

---

## Development

```bash
npm run dev      # Run in development mode
npm run build    # Build
npm run typecheck # Type check
npm test         # Run the test suite
```

Tests live in `tests/`, mirroring `src/`. They are TypeScript, compiled by
`tsconfig.test.json` into `dist-test/` and run by Node's built-in test runner —
no test framework dependency. Type errors in a test are build failures, so a
test referencing a renamed export fails loudly rather than silently skipping.
Anything needing a QuickBooks client passes a hand-written stand-in covering
just the calls under test, so the suite runs offline with no credentials.

---

## Troubleshooting

### "QuickBooks credentials not configured"

Run the `qbo_authenticate` tool to set up OAuth credentials (local mode only).

### "Authorization code expired"

Authorization codes are only valid for a few minutes. Start the OAuth flow again.

### Token refresh fails

- Check that your refresh token hasn't expired (~100 days)
- Verify your client credentials are correct
- Try re-authenticating with `qbo_authenticate`

### AWS credential errors

- Ensure `.env` file has `QBO_CREDENTIAL_MODE=aws`
- Check your AWS credentials and permissions
- Verify the secret and parameter names match your configuration

## License

MIT (see [LICENSE](LICENSE)), except the files listed in [NOTICE](NOTICE), which
are derived from Intuit's
[quickbooks-online-mcp-server](https://github.com/intuit/quickbooks-online-mcp-server)
and remain under the Apache License 2.0
([copy](third_party/intuit-quickbooks-online-mcp-server/LICENSE)).
