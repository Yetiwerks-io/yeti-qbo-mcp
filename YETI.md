# yeti-qbo-mcp

This is Yetiwerks' maintained fork of **quickbooks-mcp**, an MCP server that
gives Claude read/write access to QuickBooks Online.

## Where it came from

- **Upstream:** https://github.com/laf-rge/quickbooks-mcp. That's the GitHub user
  `laf-rge` (William N. Green), an independent developer. This is **not** an Intuit
  product.
- **License:** MIT (see `LICENSE`, © 2025 William N. Green). We keep the license
  and copyright notice.
- **History:** we cloned it at v0.5.1 in early 2026 and added deposit Payment-linking
  (May 2026). On 2026-12-18 we rebased onto upstream v0.12.0 and published this fork.

## Branches

| Branch | What it is |
|---|---|
| `master` | Untouched mirror of upstream `master` |
| `yeti` (default) | Upstream plus our changes. **Install from this.** |
| `feat/*` | Clean, upstream-ready branches that we send back as PRs |

## Our changes on top of upstream

| Change | Upstream status |
|---|---|
| `linked_txn` on `create_deposit` / `edit_deposit` lines. Clears customer Payments out of Undeposited Funds; Payment-linked lines are sent in the bare shape QBO requires (no DetailType/AccountRef). | [laf-rge/quickbooks-mcp#79](https://github.com/laf-rge/quickbooks-mcp/pull/79) (open) |
| Write-safety switches: `QBO_DISABLE_WRITE`, `QBO_DISABLE_UPDATE`, `QBO_DISABLE_DELETE`, `QBO_READ_ONLY`. Categories come from tool annotations and fail closed; enforced at dispatch and in the Lambda allow-list. | `feat/write-safety-switches` (not yet proposed) |
| Safer `delete_entity`: two-step signed confirmation token bound to record, action, SyncToken and company; voids where QBO allows (invoice, sales receipt, refund receipt, payment, bill payment), deactivates name lists (customer, vendor, employee, item), deletes the rest. `confirm: true` alone no longer acts. `QBO_CONFIRM_SECRET` for multi-container deployments. | `feat/safer-deletes` (not yet proposed) |
| Attachments: `upload_attachment` (single multipart request, path or base64), `get_attachment`, `list_attachments`, `edit_attachment`, `download_attachment`. `QBO_ATTACHMENT_BASE_DIR`, `QBO_ATTACHMENT_MAX_BYTES`. | `feat/attachables` (not yet proposed) |
| Report tools: `get_aging` (A/R + A/P, summary + detail, parsed buckets, reconciled totals) and `get_entity_ranking` (sales by customer, expenses by vendor, ranked with share). | `feat/report-tools` (not yet proposed) |
| Sales forms: estimates (+ `send_estimate`), `send_invoice`, credit memos, refund receipts; shared sales-line module; class on invoice/sales-receipt lines with a warning when QBO drops it; `resolveItem` finds by Id. | `feat/sales-forms` (not yet proposed) |
| Purchase orders: create/get/edit + `send_purchase_order`. | `feat/purchase-orders` (not yet proposed) |
| Time activities: create/get/edit. | `feat/time-activities` (not yet proposed) |
| `get_payment` / `edit_payment` (header edits and re-application to invoices). | `feat/payment-get-edit` (not yet proposed) |
| Name lists: items, employees (no SSN in or out), classes and departments (create/edit; get for items/employees). | `feat/name-list-entities` (not yet proposed) |
| **Apache-2.0-derived, not for upstream.** Ported from Intuit's server (commit e63ce78) and reworked: `create_term`/`edit_term`, `create_payment_method`/`edit_payment_method`, `list_tax_codes`/`list_tax_rates`/`list_tax_agencies`, `get_form_pdf`, `list_budgets`, `get_preferences`. `NOTICE` lists the derived files and covers their attribution; the Apache license is in `third_party/intuit-quickbooks-online-mcp-server/`. | `yeti-intuit-port` (yeti only; never propose upstream) |

Once upstream merges a change, drop it from this table.

The 2026-12-18 `feat/*` branches were written clean-room from Intuit's official
QBO MCP server (behaviour only, no code copied), so they stay MIT and
upstream-eligible. The `yeti-intuit-port` tools are different: they are derived
from Intuit's Apache-2.0 code, attributed in `NOTICE`, and live on `yeti` only. Decisions, skipped items and the
QBO behaviours still unverified against a live company are in
[`docs/yeti/intuit-port-2026-12.md`](docs/yeti/intuit-port-2026-12.md). The
`feat/*` branches are independent of each other; `yeti` reconciles them (every
new transaction type is wired into the token-confirmed `delete_entity`).

## Keeping up to date with upstream

```sh
git fetch upstream
git switch master && git merge --ff-only upstream/master && git push origin master
git switch yeti && git rebase master        # or merge, if the branch is shared
npm ci && npm run build && npm test
git push --force-with-lease origin yeti
```

To check how far behind we are: `git log --oneline yeti..upstream/master`.

## Contributing back

Upstream's rules (CLAUDE.md) apply:
- The repo is public, so **no real company names, accounts, amounts, or customer/vendor
  names** go in code, tests, commits, or PRs. Use invented fixtures.
- Branch off the latest upstream `master` as `type/short-desc`, then open the PR
  against `laf-rge/quickbooks-mcp:master`.

## Installing on another host

```sh
git clone -b yeti https://github.com/Yetiwerks-io/yeti-qbo-mcp.git
cd yeti-qbo-mcp && npm ci && npm run build
```

Then point your MCP config at `node /path/to/yeti-qbo-mcp/dist/index.js`. Credentials
live in `~/.quickbooks-mcp/credentials.json` (or `QBO_CREDENTIAL_FILE`) and are never
committed. Run the `qbo_authenticate` tool to connect a company. The README has the full
setup.
