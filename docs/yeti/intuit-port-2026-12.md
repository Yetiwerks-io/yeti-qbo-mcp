# Porting ideas from Intuit's QBO MCP server (2026-12-18)

Intuit's `quickbooks-online-mcp-server` is Apache-2.0; this repo is MIT. Nothing
was copied. It was read for behaviour, QBO payload shapes and edge cases, and
every feature below is our own implementation in this codebase's style.

Each feature is its own branch off `upstream/master`, so each can be proposed
upstream on its own. `yeti` merges all of them.

| Branch | Tools / change |
|---|---|
| `feat/write-safety-switches` | `QBO_DISABLE_WRITE` / `_UPDATE` / `_DELETE`, `QBO_READ_ONLY` |
| `feat/safer-deletes` | `delete_entity` two-step token, void / delete / deactivate |
| `feat/attachables` | `upload_attachment`, `get_attachment`, `list_attachments`, `edit_attachment`, `download_attachment` |
| `feat/report-tools` | `get_aging`, `get_entity_ranking` |
| `feat/sales-forms` | `create/get/edit_estimate`, `send_estimate`, `send_invoice`, `create/get/edit_credit_memo`, `create/get/edit_refund_receipt` |
| `feat/purchase-orders` | `create/get/edit_purchase_order`, `send_purchase_order` |
| `feat/time-activities` | `create/get/edit_time_activity` |
| `feat/payment-get-edit` | `get_payment`, `edit_payment` |
| `feat/name-list-entities` | `create/get/edit_item`, `create/get/edit_employee`, `create/edit_class`, `create/edit_department` |

The tool count went from 41 to 78 and the test count from 295 to 632 on the merged `yeti`.

## How ours differs from Intuit's

- **Write-safety:** Intuit's version sorts tools by name prefix and only skips
  registering them. Ours sorts by MCP annotations and fails closed: an unfamiliar
  write verb still counts as a write. The flags are read when a tool is listed or
  called, so values from `.env` apply. A call to a disabled tool is refused, not
  just hidden, and the HTTP allow-list leaves disabled tools out.
- **Delete confirmation:** both use an HMAC token tied to the record's SyncToken.
  Ours is also tied to the action and the company (realm). It accepts only the
  exact token string that was issued, and `QBO_CONFIRM_SECRET` lets a token
  issued by one Lambda container be checked in another. Intuit has one delete
  tool per entity; we kept the single `delete_entity`.
- **Unknown fields:** Intuit strips nested unknown keys and warns. We already
  **reject** them (top-level and nested) in `src/tools/validate.ts`, with a
  spelling suggestion. That is stricter, so nothing was ported.
- **Line classes:** Intuit requires a numeric class Id. We resolve classes by name
  or Id, as `bill.ts` always has, and adopted its useful part: after a real save,
  if QBO dropped a requested line class, the result warns that the transaction
  was saved and should not be retried, with the company's class-tracking setting
  as the likely reason.
- **Attachments:** a single multipart request carries both the metadata (with its
  link to the record) and the file. node-quickbooks' `upload()` uploads first and
  links in a second call, which can leave an unlinked file. We left out
  Intuit's upload-from-URL option, since a server that fetches arbitrary URLs can
  be pointed at internal addresses.

## Chosen not to port

- **Search tools per entity** (`search_bills`, `search_terms`, …), not even on
  `yeti-intuit-port`. Each is a list of allowed filter fields in front of
  node-quickbooks' `find*`. `query` already covers every entity, names the
  filterable fields when a filter is wrong (`src/query/filterable-fields.ts`)
  and pages large results, so 29 near-identical tools would add to every
  session's tool list without adding reach.
- **Dedicated cash flow, customer balance and general ledger tools:** `get_report`
  already renders them well. Customer balance is covered by `get_aging` with
  `sort: "balance"`. The GL is covered by `get_report general_ledger`,
  `query_account_transactions` and `account_period_summary`.
- **Company-info update and preferences update:** they change company-wide
  settings and are rarely needed. Left to the QuickBooks UI.
- **Deleting accounts, classes and departments:** they are deactivated with
  `active: false` through the edit tools.

## Apache-2.0-derived port (`yeti-intuit-port`, yeti only)

At the user's request, the remaining Intuit tools were ported from their code
(commit e63ce78) rather than rewritten. Attribution: `NOTICE` at the repo root,
`third_party/intuit-quickbooks-online-mcp-server/LICENSE`, and a header on each
derived file. These files must never go into an upstream PR:
`src/tools/definitions-intuit.ts`, `src/tools/handlers/{term,payment-method,tax,form-pdf,budget,preferences}.ts`.

| Tool | Improvement over the source |
|---|---|
| `create_term` / `edit_term` | Draft preview; the edit fetches the SyncToken instead of trusting a caller's; STANDARD vs DATE_DRIVEN fields enforced; ranges checked; discount needs a window and cannot fall after the due date (checked against merged values on edit); duplicate names refused; before/after preview |
| `create_payment_method` / `edit_payment_method` | Draft preview; fetched SyncToken; type checked and editable; duplicate names refused |
| `list_tax_codes` / `list_tax_rates` / `list_tax_agencies` | Get + search merged into one list tool each. Codes show rates by name, percentage and agency, in tax order, with an exact combined percentage (integer ten-thousandths of a percent). Rates show agency and effective-date history. Inactive hidden by default |
| `get_form_pdf` | Invoices, estimates, sales receipts and credit memos (was invoice only). Locally the PDF goes to a file, never into context. Over HTTP base64 only on request. `%PDF-` check. QBO error bodies (which arrive as raw bytes) are decoded, so faults and expired tokens are handled like any other call. Kept the source's allow-listed output dir and no-overwrite default |
| `list_budgets` | Per-account and per-period totals in cents instead of the raw line dump; account/name/id filters; raw lines opt-in |
| `get_preferences` | A summary of the settings that change how other tools behave (book close date, report basis, per-line vs per-transaction class tracking, location tracking, sales tax, fiscal year); one section in full on request; raw JSON opt-in |

All of them go through this server's argument validation (a stray
`sync_token` is rejected), the write-safety categories (create_* write, edit_*
update, the rest read) and the Lambda allow-list. Tests:
`tests/tools/intuit-port.test.ts` (34). Unverified against a live company:
sparse update on Term and PaymentMethod; the 31-character name limit; budget
`BudgetDate` granularity; that PDF error bodies are JSON Faults.

## Not verified against a live company

All tests use fake clients or a stubbed `fetch`. Nothing was run against
QuickBooks. These QBO behaviours were assumed:

- **Voiding:**
  - The invoice void (`?operation=void`) accepts a minimal `{Id, SyncToken}` body.
  - A sparse `void: true` (sent as `include=void`) works for SalesReceipt,
    RefundReceipt, Payment and BillPayment.
  - Voiding advances the SyncToken. Replay protection across processes relies
    on this.
- **Deactivating:**
  - A sparse `Active: false` works for Employee and Item.
  - Customers and vendors with an open balance may be refused; the preview
    shows the balance.
- **Attachments:**
  - The list filter `AttachableRef.EntityRef.Type = '<lowercase>' AND
    AttachableRef.EntityRef.value = '<id>'` is accepted.
  - Attachable supports sparse update.
  - `/download/{id}` returns the URL as plain text.
  - The upload response has the shape `AttachableResponse[0].Attachable`.
- **Aging reports:**
  - The `aging_method` values are `Report_Date` and `Current`.
  - The column keys in the detail reports (`tx_date`, `due_date`, open balance,
    …) are what we assumed; titles are the fallback.
  - The shape of sub-customer sections is as assumed.
- **Sales forms:**
  - QBO silently drops line classes when classes are not tracked per row.
  - Saved lines come back in the order they were sent.
  - Deep-link routes `/app/estimate`, `/app/creditmemo` and `/app/refundreceipt`
    are correct. They are built locally and not yet added to `urls.ts`.
  - Estimates can be set to Closed.
- **Purchase orders, time activities, payments:**
  - A sparse update needs the vendor (PO), NameOf plus the worker (time), and
    the customer (payment).
  - A Payment update without `LineEx` recomputes the unapplied amount.
- **Name lists:**
  - A sparse update without Name/Type works for Item, Employee, Class and
    Department.
  - Nesting uses `SubClass`/`SubDepartment` with a `ParentRef` holding only `{value}`.

A short sandbox smoke test of each item above should come before the upstream
PRs go out.

## Multi-company forks

`Brax-Tech-Internal/qbo-mcp-multicompany` was not reachable (private, renamed or
deleted). Two public MIT projects cover the same ground:

- **LatinumLabs/QBO-Multicompany-MCP:** a remote server with a registry of
  companies. Every tool takes `company`, and `list_companies` comes first.
  Refresh tokens are envelope-encrypted with a key held in Key Vault.
  `disconnect_company` stays available in read-only mode so access can always be
  cut. Voiding is preferred over deleting.
- **dkaleganov/qbo-multicompany-mcp:** read-only over stdio. Every call names its
  company with an explicit `entity` key, with no default company and no matching
  on company name. On connect it compares CompanyInfo's name with the configured
  name to catch mix-ups. Requests are checked to be GETs before they are sent.

**Ideas worth taking:**

1. When several credential files are configured, put the company name and realm
   in every write preview, and make the company an explicit parameter rather than
   an implicit default. Our delete token is already tied to the realm.
2. Check CompanyInfo's name against the expected company when connecting.
3. Keep a disconnect/revoke tool available even when the server is read-only.
