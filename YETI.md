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

Once upstream merges a change, drop it from this table.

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
