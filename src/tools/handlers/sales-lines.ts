// Shared building blocks for the customer-facing sales forms: invoices, sales
// receipts, estimates, credit memos and refund receipts.
//
// All five carry the same SalesItemLineDetail line, so resolving items and
// classes, pricing a line in cents, applying line_id edits and rendering the
// lines live here once instead of in every handler.

import QuickBooks from "node-quickbooks";
import {
  promisify,
  getClassCache,
  getDepartmentCache,
  resolveItem,
  resolveCustomer,
} from "../../client/index.js";
import { validateAmount, toCents, toDollars, sumCents } from "../../utils/index.js";
import type { ClassCache } from "../../types/index.js";

export interface QboRef {
  value: string;
  name?: string;
}

export interface SalesLineInput {
  item_name?: string;
  item_id?: string;
  amount?: number;
  qty?: number;
  unit_price?: number;
  description?: string;
  class_name?: string;
  class_id?: string;
}

export interface SalesLineChange extends SalesLineInput {
  line_id?: string;
  delete?: boolean;
}

export interface SalesItemLineDetail {
  ItemRef?: QboRef;
  Qty?: number;
  UnitPrice?: number;
  ItemAccountRef?: QboRef;
  ClassRef?: QboRef;
  TaxCodeRef?: QboRef;
  [key: string]: unknown;
}

export interface QboSalesLine {
  Id?: string;
  Amount: number;
  Description?: string;
  DetailType: string;
  SalesItemLineDetail?: SalesItemLineDetail;
  [key: string]: unknown;
}

/**
 * A class asked for on a line in this call. Holds the line object itself rather
 * than an index, because later deletes in the same edit shift positions.
 */
export interface ClassRequest {
  line: QboSalesLine;
  label: string;
  classRef: { value: string; name: string };
}

// ---------------------------------------------------------------------------
// Reference resolution
// ---------------------------------------------------------------------------

/**
 * Class lookups load the class list only when a line actually names a class,
 * so a call that never mentions one costs no extra request. Matching is the
 * same as bill.ts: id, then exact Name/FullyQualifiedName, then partial.
 */
export function classResolver(client: QuickBooks) {
  let cache: ClassCache | undefined;
  return async (nameOrId: string): Promise<{ value: string; name: string }> => {
    cache ??= await getClassCache(client);
    const byId = cache.byId.get(nameOrId);
    if (byId) return { value: byId.Id, name: byId.FullyQualifiedName || byId.Name };
    const byName = cache.byName.get(nameOrId.toLowerCase());
    if (byName) return { value: byName.Id, name: byName.FullyQualifiedName || byName.Name };
    const byPartial = cache.items.find(c =>
      (c.FullyQualifiedName || c.Name).toLowerCase().includes(nameOrId.toLowerCase())
    );
    if (byPartial) return { value: byPartial.Id, name: byPartial.FullyQualifiedName || byPartial.Name };
    throw new Error(`Class not found: "${nameOrId}"`);
  };
}

// Header department by id, exact name, then partial FullyQualifiedName.
export async function resolveDepartmentInput(
  client: QuickBooks,
  input: string
): Promise<{ value: string; name: string }> {
  const deptCache = await getDepartmentCache(client);
  const match =
    deptCache.byId.get(input) ??
    deptCache.byName.get(input.toLowerCase()) ??
    deptCache.items.find(d => d.FullyQualifiedName?.toLowerCase().includes(input.toLowerCase()));
  if (!match) throw new Error(`Department not found: "${input}"`);
  return { value: match.Id, name: match.FullyQualifiedName || match.Name };
}

export async function resolveSalesTerm(
  client: QuickBooks,
  input: string
): Promise<{ value: string; name: string }> {
  const terms = await promisify<{ QueryResponse: { Term?: Array<{ Id: string; Name: string }> } }>((cb) =>
    (client as unknown as Record<string, Function>).findTerms(cb)
  );
  const termList = terms.QueryResponse?.Term || [];
  const match = termList.find(t => t.Name.toLowerCase() === input.toLowerCase() || t.Id === input);
  if (!match) {
    const available = termList.map(t => t.Name).join(', ');
    throw new Error(`Term not found: "${input}". Available: ${available}`);
  }
  return { value: match.Id, name: match.Name };
}

// customer_id wins over customer_name; undefined when neither is given.
export async function resolveCustomerArg(
  client: QuickBooks,
  customer_name?: string,
  customer_id?: string
): Promise<{ value: string; name: string } | undefined> {
  const input = customer_id || customer_name;
  return input ? resolveCustomer(client, input) : undefined;
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

function checkQty(qty: number | undefined, label: string): void {
  if (qty !== undefined && !(Number.isFinite(qty) && qty > 0)) {
    throw new Error(`${label}: qty must be a positive number (got ${qty})`);
  }
}

/**
 * Amount and unit price for a line, in cents where it matters.
 *
 * amount alone: unit price is amount / qty. unit_price alone: amount is
 * unit_price × qty, rounded to the cent. Both: they must agree, since QBO
 * rejects a line whose Amount isn't Qty × UnitPrice and silently preferring one
 * would book a figure the caller didn't give.
 */
function priceLine(
  qty: number,
  amount: number | undefined,
  unitPrice: number | undefined,
  label: string
): { amountCents: number; unitPriceDollars: number } {
  if (amount !== undefined) {
    const amountCents = validateAmount(amount, label);
    if (unitPrice !== undefined) {
      const upCents = validateAmount(unitPrice, `${label} unit_price`);
      if (Math.round(upCents * qty) !== amountCents) {
        throw new Error(
          `${label}: amount $${toDollars(amountCents).toFixed(2)} does not equal qty ${qty} × unit_price $${toDollars(upCents).toFixed(2)}`
        );
      }
      return { amountCents, unitPriceDollars: toDollars(upCents) };
    }
    return { amountCents, unitPriceDollars: toDollars(amountCents) / qty };
  }
  const upCents = validateAmount(unitPrice!, `${label} unit_price`);
  return { amountCents: Math.round(upCents * qty), unitPriceDollars: toDollars(upCents) };
}

// ---------------------------------------------------------------------------
// Building lines for a create
// ---------------------------------------------------------------------------

export interface ResolvedSalesLine {
  itemRef: { value: string; name: string };
  qty: number;
  unitPriceDollars: number;
  amountCents: number;
  amountDollars: number;
  description?: string;
  classRef?: { value: string; name: string };
}

export interface BuiltSalesLines {
  resolved: ResolvedSalesLine[];
  lines: QboSalesLine[];
  totalCents: number;
  classRequests: ClassRequest[];
}

function toQboLine(r: ResolvedSalesLine): QboSalesLine {
  return {
    Amount: r.amountDollars,
    DetailType: "SalesItemLineDetail",
    ...(r.description && { Description: r.description }),
    SalesItemLineDetail: {
      ItemRef: r.itemRef,
      Qty: r.qty,
      UnitPrice: r.unitPriceDollars,
      ...(r.classRef && { ClassRef: r.classRef }),
    },
  };
}

async function resolveNewLine(
  client: QuickBooks,
  line: SalesLineInput,
  resolveClass: ReturnType<typeof classResolver>,
  missingPriceError: (itemInput: string) => string,
  labelPrefix: string
): Promise<ResolvedSalesLine> {
  const itemInput = line.item_name || line.item_id;
  if (!itemInput) {
    throw new Error(labelPrefix === "Line"
      ? "Each line must have either item_name or item_id"
      : "New lines require item_name or item_id");
  }
  if (line.amount === undefined && (line.qty === undefined || line.unit_price === undefined)) {
    throw new Error(missingPriceError(itemInput));
  }
  checkQty(line.qty, `${labelPrefix} for "${itemInput}"`);

  const itemRef = await resolveItem(client, itemInput);
  const qty = line.qty ?? 1;
  const { amountCents, unitPriceDollars } = priceLine(qty, line.amount, line.unit_price, `${labelPrefix} for ${itemRef.name}`);
  const classInput = line.class_id || line.class_name;
  const classRef = classInput ? await resolveClass(classInput) : undefined;

  return {
    itemRef,
    qty,
    unitPriceDollars,
    amountCents,
    amountDollars: toDollars(amountCents),
    description: line.description,
    classRef,
  };
}

export async function buildSalesLines(client: QuickBooks, lines: SalesLineInput[]): Promise<BuiltSalesLines> {
  if (!lines || lines.length === 0) {
    throw new Error("At least one line is required");
  }
  const resolveClass = classResolver(client);
  const resolved: ResolvedSalesLine[] = [];
  for (const line of lines) {
    resolved.push(await resolveNewLine(
      client, line, resolveClass,
      (item) => `Line for "${item}" requires amount, or both qty and unit_price`,
      "Line",
    ));
  }

  const qboLines = resolved.map(toQboLine);
  const classRequests: ClassRequest[] = [];
  resolved.forEach((r, i) => {
    if (r.classRef) {
      classRequests.push({ line: qboLines[i], label: `line ${i + 1} (${r.itemRef.name})`, classRef: r.classRef });
    }
  });

  return {
    resolved,
    lines: qboLines,
    totalCents: sumCents(resolved.map(r => r.amountCents)),
    classRequests,
  };
}

export function formatResolvedLines(resolved: ResolvedSalesLine[]): string[] {
  return resolved.map(l =>
    `  ${l.itemRef.name}: Qty ${l.qty} × $${l.unitPriceDollars.toFixed(2)} = $${l.amountDollars.toFixed(2)}` +
    `${l.classRef ? ` [Class: ${l.classRef.name}]` : ""}${l.description ? ` "${l.description}"` : ""}`
  );
}

// ---------------------------------------------------------------------------
// Applying line changes for an edit
// ---------------------------------------------------------------------------

export interface AppliedLineChanges {
  lines: QboSalesLine[];
  classRequests: ClassRequest[];
}

/**
 * Apply line_id edits, deletes and additions to a stored Line array.
 *
 * The result is the complete Line array to send with a sparse update: QBO
 * replaces the lines wholesale, so anything left out is deleted. Read-only
 * LineNum is stripped; every other field on an untouched line rides along
 * unchanged (ItemAccountRef, TaxCodeRef, ClassRef...).
 */
export async function applySalesLineChanges(
  client: QuickBooks,
  currentLines: QboSalesLine[],
  changes: SalesLineChange[],
  entityLabel: string
): Promise<AppliedLineChanges> {
  const resolveClass = classResolver(client);
  const finalLines: QboSalesLine[] = (currentLines || []).map(line => {
    const { LineNum: _lineNum, ...rest } = line as QboSalesLine & { LineNum?: unknown };
    return rest as QboSalesLine;
  });
  const classRequests: ClassRequest[] = [];
  let newCount = 0;

  for (const change of changes) {
    if (change.line_id) {
      const lineIndex = finalLines.findIndex(l => l.Id === change.line_id);
      if (lineIndex === -1) {
        throw new Error(`Line ID ${change.line_id} not found in ${entityLabel}`);
      }
      if (change.delete) {
        finalLines.splice(lineIndex, 1);
        continue;
      }

      const line = { ...finalLines[lineIndex] };
      if (line.DetailType !== "SalesItemLineDetail" || !line.SalesItemLineDetail) {
        throw new Error(
          `Line ${change.line_id} is a ${line.DetailType} line; only item lines can be changed here (it can still be deleted)`
        );
      }
      const detail: SalesItemLineDetail = { ...line.SalesItemLineDetail };
      const label = `Line ${change.line_id}`;
      checkQty(change.qty, label);

      const itemInput = change.item_id || change.item_name;
      if (itemInput) detail.ItemRef = await resolveItem(client, itemInput);

      if (change.amount !== undefined || change.unit_price !== undefined || change.qty !== undefined) {
        const qty = change.qty ?? detail.Qty ?? 1;
        let amountCents: number;
        let unitPriceDollars: number;
        if (change.amount === undefined && change.unit_price === undefined) {
          // Only the quantity moved: keep the unit price, re-derive the amount.
          unitPriceDollars = detail.UnitPrice ?? line.Amount / (detail.Qty ?? 1);
          amountCents = toCents(unitPriceDollars * qty);
        } else {
          ({ amountCents, unitPriceDollars } = priceLine(qty, change.amount, change.unit_price, label));
        }
        line.Amount = toDollars(amountCents);
        detail.UnitPrice = unitPriceDollars;
        if (change.qty !== undefined) detail.Qty = qty;
      }
      if (change.description !== undefined) line.Description = change.description;

      const classInput = change.class_id || change.class_name;
      if (classInput) {
        detail.ClassRef = await resolveClass(classInput);
      }

      line.SalesItemLineDetail = detail;
      finalLines[lineIndex] = line;
      if (classInput) {
        classRequests.push({ line, label: `line ${change.line_id}`, classRef: detail.ClassRef as { value: string; name: string } });
      }
    } else {
      if (change.delete) {
        throw new Error("delete requires line_id");
      }
      const resolved = await resolveNewLine(
        client, change, resolveClass,
        () => "New lines require amount, or both qty and unit_price",
        "New line",
      );
      const line = toQboLine(resolved);
      finalLines.push(line);
      newCount++;
      if (resolved.classRef) {
        classRequests.push({ line, label: `new line ${newCount} (${resolved.itemRef.name})`, classRef: resolved.classRef });
      }
    }
  }

  return { lines: finalLines, classRequests };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const refName = (ref?: QboRef) => ref?.name || ref?.value;

// Lines of an edit preview: what the Line array will look like after the edit.
export function formatUpdatedLines(lines: QboSalesLine[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const detail = line.SalesItemLineDetail;
    if (!detail) continue;
    const itemName = refName(detail.ItemRef) || '(item)';
    const qty = detail.Qty ?? 1;
    const qtyStr = qty !== 1 ? ` (Qty ${qty} × $${(detail.UnitPrice ?? 0).toFixed(2)})` : '';
    const classStr = detail.ClassRef ? ` [Class: ${refName(detail.ClassRef)}]` : '';
    const descStr = line.Description ? ` "${line.Description}"` : '';
    out.push(`  ${itemName}${qtyStr}: $${line.Amount.toFixed(2)}${classStr}${descStr}`);
  }
  return out;
}

// Lines of a stored transaction, for the get_* summaries.
export function formatStoredLines(lines: QboSalesLine[] | undefined): string[] {
  const out: string[] = [];
  for (const line of lines || []) {
    if (line.SalesItemLineDetail) {
      const detail = line.SalesItemLineDetail;
      const itemName = refName(detail.ItemRef) || '(no item)';
      const qty = detail.Qty ?? 1;
      const unitPrice = detail.UnitPrice ?? line.Amount;
      const acctStr = detail.ItemAccountRef?.name ? ` → ${detail.ItemAccountRef.name}` : '';
      const classStr = detail.ClassRef ? ` [Class: ${refName(detail.ClassRef)}]` : '';
      const descStr = line.Description ? ` "${line.Description}"` : '';
      out.push(`  Line ${line.Id}: ${itemName} (Qty: ${qty} × $${unitPrice.toFixed(2)}) = $${line.Amount.toFixed(2)}${acctStr}${classStr}${descStr}`);
    } else if (line.DetailType === 'SubTotalLineDetail') {
      out.push(`  SubTotal: $${line.Amount.toFixed(2)}`);
    } else if (line.DetailType === 'DiscountLineDetail') {
      out.push(`  Discount: $${line.Amount.toFixed(2)}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Dropped-class check
// ---------------------------------------------------------------------------

interface AccountingPrefs {
  ClassTrackingPerTxn?: boolean;
  ClassTrackingPerTxnLine?: boolean;
}

/**
 * Why QBO might have ignored a line class, from the company's preferences.
 * Undefined when the preferences don't explain it.
 */
export function classTrackingExplanation(preferences: unknown): string | undefined {
  if (!preferences || typeof preferences !== "object") return undefined;
  const prefs = preferences as { AccountingInfoPrefs?: AccountingPrefs; Preferences?: { AccountingInfoPrefs?: AccountingPrefs } };
  const accounting = prefs.AccountingInfoPrefs ?? prefs.Preferences?.AccountingInfoPrefs;
  if (!accounting) return undefined;

  const perLine = accounting.ClassTrackingPerTxnLine === true;
  const perTxn = accounting.ClassTrackingPerTxn === true;
  if (!perLine && !perTxn) {
    return "Class tracking is turned off for this company (or its QuickBooks plan doesn't include classes), so line classes are ignored.";
  }
  if (perTxn && !perLine) {
    return "This company assigns one class to the entire transaction, not one per row, so QuickBooks ignores classes set on lines. Changing the company setting to assign classes to each row would let line classes stick.";
  }
  return undefined;
}

/**
 * Compare what QuickBooks saved with the classes this call asked for.
 *
 * QBO accepts a ClassRef on a sales line and then silently discards it when
 * the company doesn't track classes per row: the write succeeds, the class is
 * simply gone. Nothing in the response flags it, so the only way to notice is
 * to look. Returns a warning to put in front of the result, or undefined.
 *
 * Saved lines are matched to sent lines by Id where the sent line had one,
 * and otherwise in order among the lines QBO newly assigned Ids to — new lines
 * are appended in the order sent.
 */
export async function classDropWarning(
  client: QuickBooks,
  sentLines: QboSalesLine[],
  requests: ClassRequest[],
  saved: unknown,
  opts: { entityLabel: string; editTool: string }
): Promise<string | undefined> {
  if (requests.length === 0) return undefined;
  const savedTxn = saved as { Id?: string; Line?: QboSalesLine[] } | undefined;
  // Without the saved lines there is nothing to compare; saying "dropped" on no
  // evidence would be worse than saying nothing.
  if (!Array.isArray(savedTxn?.Line)) return undefined;

  const savedItemLines = savedTxn.Line.filter(l => l.SalesItemLineDetail);
  const sentIds = new Set(sentLines.map(l => l.Id).filter((id): id is string => id !== undefined));
  const savedNew = savedItemLines.filter(l => l.Id === undefined || !sentIds.has(l.Id));
  const sentNew = sentLines.filter(l => l.SalesItemLineDetail && l.Id === undefined);

  const problems: string[] = [];
  for (const req of requests) {
    const savedLine = req.line.Id !== undefined
      ? savedItemLines.find(l => l.Id === req.line.Id)
      : savedNew[sentNew.indexOf(req.line)];
    const savedClass = savedLine?.SalesItemLineDetail?.ClassRef;
    if (savedClass?.value === req.classRef.value) continue;
    const got = savedClass ? `saved as ${refName(savedClass)}` : "saved with no class";
    problems.push(`${req.label}: asked for ${req.classRef.name}, ${got}`);
  }
  if (problems.length === 0) return undefined;

  let reason = "Line-level class tracking may be off for this company.";
  try {
    const prefs = await promisify<unknown>((cb) =>
      (client as unknown as { getPreferences: (cb: (err: Error | null, r: unknown) => void) => void }).getPreferences(cb)
    );
    reason = classTrackingExplanation(prefs) ?? reason;
  } catch {
    // Best effort: the warning stands on its own without the explanation.
  }

  const id = savedTxn.Id ? ` ${savedTxn.Id}` : "";
  return [
    `WARNING: QuickBooks did not keep the class on ${problems.length === 1 ? "this line" : "these lines"}:`,
    ...problems.map(p => `  - ${p}`),
    `The transaction was saved — do not retry, or you will create a duplicate or repeat the edit. ` +
      `Check the ${opts.entityLabel}${id} and use ${opts.editTool} if the class needs fixing.`,
    reason,
  ].join("\n");
}

// Put a warning, when there is one, ahead of a tool's normal response text.
export function withWarning(text: string, warning: string | undefined): string {
  return warning ? `${warning}\n\n${text}` : text;
}
