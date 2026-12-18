// Handlers for customer Payments: receive_payment (the A/R counterpart to
// create_bill_payment), get_payment and edit_payment.
//
// A Payment is the QBO entity behind "Receive Payment": it settles one or more
// Invoices, clearing Accounts Receivable. It is not a Deposit — a Deposit books
// money into a bank account without touching an invoice, and a SalesReceipt
// records a sale that was paid at the point of sale and so never had an invoice
// to settle.
//
// Note that a Payment carries no ARAccountRef in the payload (confirmed against
// a live company), which is why query_account_transactions cannot see its A/R
// side. That limits the read path, not this one: applying a payment needs the
// invoice id and its balance, both of which read fine.

import QuickBooks from "node-quickbooks";
import {
  promisify,
  promisifyWrite,
  getAccountCache,
  resolveAccountRef,
  resolveCustomer,
  toQboRef,
} from "../../client/index.js";
import {
  buildQboUrl,
  validateAmount,
  toCents,
  toDollars,
  formatDollars,
  sumCents,
  outputReport,
  formatUpdateResult,
} from "../../utils/index.js";

interface PaymentInvoiceInput {
  invoice_id: string;
  amount?: number;
}

interface FetchedInvoice {
  Id: string;
  DocNumber?: string;
  TxnDate?: string;
  TotalAmt?: number;
  Balance?: number;
  CustomerRef?: { value: string; name?: string };
}

interface PaymentMethodRow {
  Id: string;
  Name: string;
}

/**
 * Where the money lands.
 *
 * Bank-type is the restriction #24 established for tools that move money: an
 * unrestricted partial match can land on an account that merely shares digits or
 * words with the intended one. Undeposited Funds is the documented exception,
 * and not a cosmetic one — it is what QBO itself defaults a Payment to when the
 * field is omitted, so refusing it would refuse the product's own default.
 */
async function resolveDepositAccount(client: QuickBooks, account: string) {
  const cache = await getAccountCache(client);
  try {
    return resolveAccountRef(cache, account, { label: "Deposit account", accountType: "Bank" });
  } catch (bankMiss) {
    const loose = (() => {
      try {
        return resolveAccountRef(cache, account, { label: "Deposit account" });
      } catch {
        return undefined;
      }
    })();
    if (loose && cache.byId.get(loose.value)?.AccountSubType === "UndepositedFunds") {
      return loose;
    }
    throw bankMiss;
  }
}

export async function resolvePaymentMethod(
  client: QuickBooks,
  nameOrId: string
): Promise<{ value: string; name: string }> {
  // There are a handful of these on any company, so fetch the list and match
  // here rather than building a filter — it also lets an id and a name resolve
  // through the same call.
  const result = await promisify<unknown>((cb) => client.findPaymentMethods(cb));
  const methods =
    (result as { QueryResponse?: { PaymentMethod?: PaymentMethodRow[] } })?.QueryResponse
      ?.PaymentMethod ?? [];

  const wanted = nameOrId.trim().toLowerCase();
  const match =
    methods.find(m => m.Id === nameOrId.trim()) ??
    methods.find(m => m.Name?.toLowerCase() === wanted);
  if (match) return { value: match.Id, name: match.Name };

  const known = methods.map(m => m.Name).filter(Boolean).join(", ");
  throw new Error(
    `Payment method not found: "${nameOrId}"${known ? `. Available: ${known}` : ""}`
  );
}

export async function handleReceivePayment(
  client: QuickBooks,
  args: {
    customer_name?: string;
    customer_id?: string;
    invoices: PaymentInvoiceInput[];
    txn_date: string;
    deposit_to_account?: string;
    amount?: number;
    payment_method?: string;
    reference_no?: string;
    memo?: string;
    draft?: boolean;
  }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const {
    customer_name, customer_id, invoices, txn_date, deposit_to_account,
    amount, payment_method, reference_no, memo, draft = true,
  } = args;

  if (!invoices || invoices.length === 0) {
    throw new Error("At least one invoice is required");
  }

  const customer = await resolveCustomer(client, customer_id || customer_name || "");
  if (!customer_id && !customer_name) {
    throw new Error("Either customer_name or customer_id is required");
  }

  const depositRef = deposit_to_account
    ? await resolveDepositAccount(client, deposit_to_account)
    : undefined;

  const methodRef = payment_method
    ? await resolvePaymentMethod(client, payment_method)
    : undefined;

  // Fetch each invoice: proves it exists, proves it belongs to this customer,
  // and supplies the open balance as the amount to apply. QBO does reject a
  // cross-customer application, but only with "TxnID Cannot Be Linked", which
  // says nothing about which invoice or whose it is.
  const fetched = await Promise.all(
    invoices.map(async (entry) => {
      const invoice = (await promisify<unknown>((cb) =>
        client.getInvoice(entry.invoice_id, cb)
      )) as FetchedInvoice;

      if (invoice.CustomerRef?.value !== customer.value) {
        throw new Error(
          `Invoice ${entry.invoice_id} (#${invoice.DocNumber || "?"}) belongs to customer ` +
            `"${invoice.CustomerRef?.name || invoice.CustomerRef?.value}", not "${customer.name}"`
        );
      }

      // API-sourced value: round to cents (validateAmount is for user input).
      const openCents = toCents(invoice.Balance ?? 0);
      let applyCents: number;
      if (entry.amount !== undefined) {
        applyCents = validateAmount(entry.amount, `Invoice ${entry.invoice_id} amount`);
        if (applyCents <= 0) {
          throw new Error(`Invoice ${entry.invoice_id}: amount must be positive`);
        }
        if (applyCents > openCents) {
          throw new Error(
            `Invoice ${entry.invoice_id} (#${invoice.DocNumber || "?"}): amount ` +
              `$${formatDollars(applyCents)} exceeds open balance $${formatDollars(openCents)}`
          );
        }
      } else {
        if (openCents === 0) {
          throw new Error(
            `Invoice ${entry.invoice_id} (#${invoice.DocNumber || "?"}) has no open balance — already paid?`
          );
        }
        applyCents = openCents;
      }

      return {
        id: invoice.Id,
        doc: invoice.DocNumber,
        date: invoice.TxnDate,
        openCents,
        applyCents,
      };
    })
  );

  const appliedCents = sumCents(fetched.map(f => f.applyCents));

  // A payment larger than what it settles is legal — QBO parks the remainder as
  // an unapplied credit on the customer. Confirmed against a live company: a $15
  // payment against a $10 invoice comes back with UnappliedAmt 5. It is worth
  // stating rather than discovering later, so the preview names it.
  let totalCents = appliedCents;
  if (amount !== undefined) {
    totalCents = validateAmount(amount, "Payment amount");
    if (totalCents < appliedCents) {
      throw new Error(
        `Payment amount $${formatDollars(totalCents)} is less than the ` +
          `$${formatDollars(appliedCents)} being applied to invoices`
      );
    }
  }
  const unappliedCents = totalCents - appliedCents;

  const paymentObject: Record<string, unknown> = {
    CustomerRef: { value: customer.value, name: customer.name },
    TxnDate: txn_date,
    TotalAmt: toDollars(totalCents),
    ...(depositRef && { DepositToAccountRef: toQboRef(depositRef) }),
    ...(methodRef && { PaymentMethodRef: methodRef }),
    ...(reference_no && { PaymentRefNum: reference_no }),
    ...(memo && { PrivateNote: memo }),
    Line: fetched.map(f => ({
      Amount: toDollars(f.applyCents),
      LinkedTxn: [{ TxnId: f.id, TxnType: "Invoice" }],
    })),
  };

  const depositLabel = depositRef
    ? depositRef.name
    : "(QuickBooks default — normally Undeposited Funds)";

  if (draft) {
    const preview = [
      "DRAFT - Receive Payment Preview",
      "",
      `Customer: ${customer.name}`,
      `Deposit to: ${depositLabel}`,
      `Date: ${txn_date}`,
      `Payment method: ${methodRef?.name || "(none)"}`,
      `Reference no.: ${reference_no || "(none)"}`,
      `Memo: ${memo || "(none)"}`,
      "",
      "Invoices settled:",
      ...fetched.map(f =>
        `  Invoice ${f.id} (#${f.doc || "?"}, ${f.date || "?"}): ` +
          `open $${formatDollars(f.openCents)} → applying $${formatDollars(f.applyCents)} ` +
          `→ remaining $${formatDollars(f.openCents - f.applyCents)}`
      ),
      "",
      `Applied to invoices: $${formatDollars(appliedCents)}`,
      ...(unappliedCents > 0
        ? [
            `Payment total: $${formatDollars(totalCents)}`,
            `UNAPPLIED: $${formatDollars(unappliedCents)} will sit as an ` +
              `unapplied credit on ${customer.name}, not against any invoice.`,
          ]
        : [`Payment total: $${formatDollars(totalCents)}`]),
      "",
      "Set draft=false to record this payment.",
    ].join("\n");

    return { content: [{ type: "text", text: preview }] };
  }

  const result = (await promisifyWrite<unknown>((cb) =>
    client.createPayment(paymentObject, cb)
  )) as { Id: string; UnappliedAmt?: number };

  const response = [
    "Payment Received!",
    "",
    `Customer: ${customer.name}`,
    `Deposit to: ${depositLabel}`,
    `Date: ${txn_date}`,
    `Invoices settled: ${fetched.map(f => `#${f.doc || f.id}`).join(", ")}`,
    `Payment total: $${formatDollars(totalCents)}`,
    ...(result.UnappliedAmt
      ? [`Unapplied credit: $${formatDollars(toCents(result.UnappliedAmt))}`]
      : []),
    "",
    `Payment ID: ${result.Id}`,
    `View in QuickBooks: ${buildQboUrl("payment", "txnId", result.Id)}`,
  ].join("\n");

  return { content: [{ type: "text", text: response }] };
}

// --- get_payment / edit_payment ---

interface PaymentLinkedTxn {
  TxnId: string;
  TxnType: string;
  TxnLineId?: string;
}

interface StoredPaymentLine {
  Amount: number;
  LinkedTxn?: PaymentLinkedTxn[];
  [key: string]: unknown;
}

interface StoredPayment {
  Id: string;
  SyncToken: string;
  TxnDate?: string;
  CustomerRef?: { value: string; name?: string };
  DepositToAccountRef?: { value: string; name?: string };
  PaymentMethodRef?: { value: string; name?: string };
  PaymentRefNum?: string;
  PrivateNote?: string;
  TotalAmt?: number;
  UnappliedAmt?: number;
  LinkedTxn?: PaymentLinkedTxn[];
  Line?: StoredPaymentLine[];
}

// On a Payment, invoice lines are what the money settles and credit memo
// lines are credits consumed alongside it; QBO stores both with positive
// amounts. Net applied = invoices − credits, and TotalAmt − net = unapplied.
const SETTLED_TYPES = new Set(["Invoice"]);
const CREDIT_TYPES = new Set(["CreditMemo"]);

function lineType(line: StoredPaymentLine): string {
  return line.LinkedTxn?.[0]?.TxnType ?? "(unlinked)";
}

function summarizeApplications(lines: StoredPaymentLine[]) {
  let invoiceCents = 0;
  let creditCents = 0;
  const other: StoredPaymentLine[] = [];
  for (const line of lines) {
    const type = lineType(line);
    const cents = toCents(line.Amount);
    if (SETTLED_TYPES.has(type)) invoiceCents += cents;
    else if (CREDIT_TYPES.has(type)) creditCents += cents;
    else other.push(line);
  }
  return { invoiceCents, creditCents, other };
}

/**
 * A Payment swept into a bank deposit is frozen: QBO rejects every update to
 * it ("Deposited Transaction cannot be changed"), sparse or not. The tell is a
 * LinkedTxn of type Deposit; see docs/quickbooks-api-limitations.md.
 */
function depositLink(payment: StoredPayment): PaymentLinkedTxn | undefined {
  const all = [
    ...(payment.LinkedTxn ?? []),
    ...(payment.Line ?? []).flatMap(l => l.LinkedTxn ?? []),
  ];
  return all.find(t => t.TxnType === "Deposit");
}

function depositLabelOf(payment: StoredPayment): string {
  const ref = payment.DepositToAccountRef;
  return ref ? ref.name || ref.value : "(not set — QuickBooks treats this as Undeposited Funds)";
}

export async function handleGetPayment(
  client: QuickBooks,
  args: { id: string }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const payment = (await promisify<unknown>((cb) =>
    client.getPayment(args.id, cb)
  )) as StoredPayment;

  const lines = payment.Line ?? [];
  const totalCents = toCents(payment.TotalAmt ?? 0);
  const { invoiceCents, creditCents, other } = summarizeApplications(lines);
  // QBO's own UnappliedAmt is authoritative; the computed figure is a cross-check.
  const computedUnapplied = totalCents - (invoiceCents - creditCents);
  const unappliedCents = payment.UnappliedAmt !== undefined ? toCents(payment.UnappliedAmt) : computedUnapplied;
  const deposit = depositLink(payment);

  const out: string[] = [
    "Payment",
    "=======",
    `ID: ${payment.Id}`,
    `SyncToken: ${payment.SyncToken}`,
    `Customer: ${payment.CustomerRef?.name || payment.CustomerRef?.value || "(none)"}`,
    `Date: ${payment.TxnDate || "(none)"}`,
    `Deposit to: ${depositLabelOf(payment)}`,
    `Payment method: ${payment.PaymentMethodRef?.name || payment.PaymentMethodRef?.value || "(none)"}`,
    `Reference no.: ${payment.PaymentRefNum || "(none)"}`,
    `Memo: ${payment.PrivateNote || "(none)"}`,
    `Total: $${formatDollars(totalCents)}`,
  ];
  if (deposit) {
    out.push(`Deposited: yes — on Deposit #${deposit.TxnId}. QuickBooks will refuse any edit until it is removed from that deposit.`);
  }

  out.push("", "Applied to:");
  if (lines.length === 0) out.push("  (nothing — the whole payment is unapplied)");
  for (const line of lines) {
    for (const t of line.LinkedTxn ?? []) {
      const sign = CREDIT_TYPES.has(t.TxnType) ? "-" : "";
      out.push(`  ${t.TxnType} ${t.TxnId}: ${sign}$${formatDollars(toCents(line.Amount))}`);
    }
  }

  out.push(
    "",
    `Applied to invoices: $${formatDollars(invoiceCents)}`,
    ...(creditCents > 0 ? [`Credits used: $${formatDollars(creditCents)}`] : []),
    `Unapplied: $${formatDollars(unappliedCents)}`,
  );
  if (other.length > 0) {
    out.push(`Note: ${other.length} line(s) link to other transaction types (${[...new Set(other.map(lineType))].join(", ")}) and are not counted above.`);
  } else if (payment.UnappliedAmt !== undefined && computedUnapplied !== unappliedCents) {
    out.push(`Note: the lines imply $${formatDollars(computedUnapplied)} unapplied but QuickBooks reports $${formatDollars(unappliedCents)}.`);
  }
  out.push("", `View in QuickBooks: ${buildQboUrl("payment", "txnId", payment.Id)}`);

  return outputReport(`payment-${payment.Id}`, payment, out.join("\n"));
}

interface PaymentApplicationChange {
  invoice_id: string;
  amount: number;
}

export async function handleEditPayment(
  client: QuickBooks,
  args: {
    id: string;
    txn_date?: string;
    memo?: string;
    reference_no?: string;
    deposit_to_account?: string;
    payment_method?: string;
    applications?: PaymentApplicationChange[];
    draft?: boolean;
  }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const {
    id, txn_date, memo, reference_no, deposit_to_account, payment_method,
    applications, draft = true,
  } = args;

  // Validate application input before any API call.
  const changeCents = new Map<string, number>();
  for (const app of applications ?? []) {
    const key = String(app.invoice_id).trim();
    if (!key) throw new Error("Each application needs an invoice_id");
    if (changeCents.has(key)) throw new Error(`Invoice ${key} is listed more than once`);
    const cents = validateAmount(app.amount, `Invoice ${key} amount`);
    if (cents < 0) throw new Error(`Invoice ${key}: amount must not be negative (use 0 to remove it)`);
    changeCents.set(key, cents);
  }

  const current = (await promisify<unknown>((cb) =>
    client.getPayment(id, cb)
  )) as StoredPayment;

  const deposit = depositLink(current);
  if (deposit) {
    throw new Error(
      `Payment ${id} has been deposited (Deposit #${deposit.TxnId}). QuickBooks refuses every edit to a ` +
        `deposited payment; remove it from that deposit first.`
    );
  }

  // Sparse, with CustomerRef carried as Bill carries VendorRef.
  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
    ...(current.CustomerRef && { CustomerRef: current.CustomerRef }),
  };
  const changes: string[] = [];

  if (txn_date !== undefined) {
    updated.TxnDate = txn_date;
    changes.push(`Date: ${current.TxnDate || "(none)"} → ${txn_date}`);
  }
  if (memo !== undefined) {
    updated.PrivateNote = memo;
    changes.push(`Memo: ${current.PrivateNote || "(none)"} → ${memo || "(none)"}`);
  }
  if (reference_no !== undefined) {
    updated.PaymentRefNum = reference_no;
    changes.push(`Reference no.: ${current.PaymentRefNum || "(none)"} → ${reference_no || "(none)"}`);
  }
  if (deposit_to_account !== undefined) {
    const ref = toQboRef(await resolveDepositAccount(client, deposit_to_account));
    updated.DepositToAccountRef = ref;
    changes.push(`Deposit to: ${depositLabelOf(current)} → ${ref.name}`);
  }
  if (payment_method !== undefined) {
    const ref = await resolvePaymentMethod(client, payment_method);
    updated.PaymentMethodRef = ref;
    changes.push(`Payment method: ${current.PaymentMethodRef?.name || "(none)"} → ${ref.name}`);
  }

  const totalCents = toCents(current.TotalAmt ?? 0);
  const currentLines = current.Line ?? [];
  let applicationPreview: string[] = [];

  if (changeCents.size > 0) {
    // Only re-apply payments whose every line is a single Invoice or CreditMemo
    // link. Anything else (a linked journal entry, a multi-link line) has
    // semantics this tool does not model, and a Line update replaces all of it.
    const unsupported = currentLines.filter(l =>
      (l.LinkedTxn?.length ?? 0) !== 1 ||
      !(SETTLED_TYPES.has(lineType(l)) || CREDIT_TYPES.has(lineType(l)))
    );
    if (unsupported.length > 0) {
      throw new Error(
        `Payment ${id} has lines linked to ${[...new Set(unsupported.map(lineType))].join(", ")}, ` +
          `which this tool does not re-apply. Header fields can still be edited.`
      );
    }

    const customerId = current.CustomerRef?.value;
    const appliedBefore = new Map<string, number>();
    for (const l of currentLines) {
      if (!SETTLED_TYPES.has(lineType(l))) continue;
      const invoiceId = l.LinkedTxn![0].TxnId;
      // One invoice split over two lines would make "the amount applied to
      // invoice X" ambiguous; refuse rather than guess which line to change.
      if (appliedBefore.has(invoiceId)) {
        throw new Error(`Payment ${id} applies to invoice ${invoiceId} on more than one line; re-apply it in QuickBooks`);
      }
      appliedBefore.set(invoiceId, toCents(l.Amount));
    }

    // Fetch every invoice being changed: proves it is this customer's, and
    // gives the balance it can take. What this payment already applies to it
    // counts as available, since the edit releases it first.
    const invoiceInfo = new Map<string, { doc?: string; balanceCents: number }>();
    await Promise.all([...changeCents.keys()].map(async (invoiceId) => {
      const invoice = (await promisify<unknown>((cb) =>
        client.getInvoice(invoiceId, cb)
      )) as FetchedInvoice;
      if (invoice.CustomerRef?.value !== customerId) {
        throw new Error(
          `Invoice ${invoiceId} (#${invoice.DocNumber || "?"}) belongs to customer ` +
            `"${invoice.CustomerRef?.name || invoice.CustomerRef?.value}", not ` +
            `"${current.CustomerRef?.name || customerId}"`
        );
      }
      invoiceInfo.set(invoiceId, { doc: invoice.DocNumber, balanceCents: toCents(invoice.Balance ?? 0) });
    }));

    for (const [invoiceId, newCents] of changeCents) {
      const info = invoiceInfo.get(invoiceId)!;
      const before = appliedBefore.get(invoiceId) ?? 0;
      const available = info.balanceCents + before;
      if (newCents > available) {
        throw new Error(
          `Invoice ${invoiceId} (#${info.doc || "?"}): $${formatDollars(newCents)} exceeds what it can take ` +
            `($${formatDollars(info.balanceCents)} open + $${formatDollars(before)} already from this payment = ` +
            `$${formatDollars(available)})`
        );
      }
      if (before === 0 && newCents === 0) {
        throw new Error(`Invoice ${invoiceId} is not on this payment; there is nothing to remove`);
      }
    }

    // Build the complete intended Line array: every existing line in its
    // original order with its amount changed or dropped, then new invoices.
    // Lines are reduced to Amount + LinkedTxn — the read-only LineEx block a
    // read returns is not echoed back.
    const finalLines: Array<{ Amount: number; LinkedTxn: PaymentLinkedTxn[] }> = [];
    for (const l of currentLines) {
      const link = l.LinkedTxn![0];
      const cents = SETTLED_TYPES.has(link.TxnType) && changeCents.has(link.TxnId)
        ? changeCents.get(link.TxnId)!
        : toCents(l.Amount);
      if (cents === 0) continue;
      finalLines.push({
        Amount: toDollars(cents),
        LinkedTxn: [{ TxnId: link.TxnId, TxnType: link.TxnType, ...(link.TxnLineId && { TxnLineId: link.TxnLineId }) }],
      });
    }
    for (const [invoiceId, cents] of changeCents) {
      if (!appliedBefore.has(invoiceId) && cents > 0) {
        finalLines.push({ Amount: toDollars(cents), LinkedTxn: [{ TxnId: invoiceId, TxnType: "Invoice" }] });
      }
    }

    const before = summarizeApplications(currentLines);
    const after = summarizeApplications(finalLines);
    if (after.creditCents > after.invoiceCents) {
      throw new Error(
        `Credits used ($${formatDollars(after.creditCents)}) would exceed the amount applied to invoices ` +
          `($${formatDollars(after.invoiceCents)})`
      );
    }
    const netAfter = after.invoiceCents - after.creditCents;
    if (netAfter > totalCents) {
      throw new Error(
        `Applications total $${formatDollars(netAfter)} net of credits, more than the payment's ` +
          `$${formatDollars(totalCents)}. This tool does not change the payment total.`
      );
    }
    const unappliedBefore = totalCents - (before.invoiceCents - before.creditCents);
    const unappliedAfter = totalCents - netAfter;

    updated.Line = finalLines;

    const allInvoiceIds = [...new Set([...appliedBefore.keys(), ...changeCents.keys()])];
    applicationPreview = [
      "",
      "Applications (before → after):",
      ...allInvoiceIds.map(invoiceId => {
        const b = appliedBefore.get(invoiceId) ?? 0;
        const a = changeCents.has(invoiceId) ? changeCents.get(invoiceId)! : b;
        const info = invoiceInfo.get(invoiceId);
        const balance = info
          ? `; invoice balance $${formatDollars(info.balanceCents)} → $${formatDollars(info.balanceCents + b - a)}`
          : "";
        const tag = b === 0 ? " (new)" : a === 0 ? " (removed)" : a === b ? " (unchanged)" : "";
        return `  Invoice ${invoiceId}${info?.doc ? ` (#${info.doc})` : ""}: $${formatDollars(b)} → $${formatDollars(a)}${tag}${balance}`;
      }),
      ...currentLines
        .filter(l => CREDIT_TYPES.has(lineType(l)))
        .map(l => `  ${lineType(l)} ${l.LinkedTxn![0].TxnId}: -$${formatDollars(toCents(l.Amount))} (unchanged)`),
      "",
      `Payment total: $${formatDollars(totalCents)} (unchanged)`,
      `Applied to invoices: $${formatDollars(before.invoiceCents)} → $${formatDollars(after.invoiceCents)}`,
      ...(after.creditCents > 0 ? [`Credits used: $${formatDollars(after.creditCents)}`] : []),
      `Unapplied: $${formatDollars(unappliedBefore)} → $${formatDollars(unappliedAfter)}`,
      ...(unappliedAfter > 0
        ? [`UNAPPLIED: $${formatDollars(unappliedAfter)} will sit as an unapplied credit on ${current.CustomerRef?.name || "the customer"}.`]
        : []),
    ];
  }

  if (changes.length === 0 && applicationPreview.length === 0) {
    throw new Error("No changes given — pass at least one field to update");
  }

  const qboUrl = buildQboUrl("payment", "txnId", id);

  if (draft) {
    const preview = [
      "DRAFT - Payment Edit Preview",
      "",
      `ID: ${id}`,
      `SyncToken: ${current.SyncToken}`,
      `Customer: ${current.CustomerRef?.name || current.CustomerRef?.value || "(none)"}`,
      ...(changes.length > 0 ? ["", "Changes:", ...changes.map(c => `  ${c}`)] : []),
      ...applicationPreview,
      "",
      "Set draft=false to apply these changes.",
    ];
    return { content: [{ type: "text", text: preview.join("\n") }] };
  }

  const result = (await promisifyWrite<unknown>((cb) =>
    client.updatePayment(updated, cb)
  )) as { Id: string; SyncToken: string; UnappliedAmt?: number };

  const text = formatUpdateResult("Payment", id, current.SyncToken, result.SyncToken, qboUrl);
  const unapplied = result.UnappliedAmt !== undefined
    ? `\nUnapplied (as reported by QuickBooks): $${formatDollars(toCents(result.UnappliedAmt))}`
    : "";
  return { content: [{ type: "text", text: text + unapplied }] };
}
