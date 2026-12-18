// Tool registry and dispatcher with auth retry

import QuickBooks from "node-quickbooks";
import { getClient, clearCredentialsCache } from "../client/index.js";
import { formatQboError } from "../utils/errors.js";
import { runWithAuthRetry } from "./auth-retry.js";
import { toolDefinitions as allToolDefinitions } from "./definitions.js";
import { validateToolArguments, ToolArgumentError, type ToolSchema } from "./validate.js";
import { disabledReason } from "./safety.js";
import {
  handleGetCompanyInfo,
  handleQuery,
  handleListAccounts,
  handleGetProfitLoss,
  handleGetBalanceSheet,
  handleGetTrialBalance,
  handleGetReport,
  handleGetAging,
  handleGetEntityRanking,
  handleReceivePayment,
  handleGetPayment,
  handleEditPayment,
  handleCreateTransfer,
  handleQueryAccountTransactions,
  handleAccountPeriodSummary,
  handleCreateJournalEntry,
  handleGetJournalEntry,
  handleEditJournalEntry,
  handleCreateBill,
  handleGetBill,
  handleEditBill,
  handleCreatePurchaseOrder,
  handleGetPurchaseOrder,
  handleEditPurchaseOrder,
  handleSendPurchaseOrder,
  handleCreateExpense,
  handleGetExpense,
  handleEditExpense,
  handleCreateSalesReceipt,
  handleGetSalesReceipt,
  handleEditSalesReceipt,
  handleCreateInvoice,
  handleGetInvoice,
  handleEditInvoice,
  handleSendInvoice,
  handleCreateEstimate,
  handleGetEstimate,
  handleEditEstimate,
  handleSendEstimate,
  handleCreateCreditMemo,
  handleGetCreditMemo,
  handleEditCreditMemo,
  handleCreateRefundReceipt,
  handleGetRefundReceipt,
  handleEditRefundReceipt,
  handleCreateDeposit,
  handleGetDeposit,
  handleEditDeposit,
  handleCreateVendorCredit,
  handleGetVendorCredit,
  handleEditVendorCredit,
  handleCreateBillPayment,
  handleGetBillPayment,
  handleCreateTimeActivity,
  handleGetTimeActivity,
  handleEditTimeActivity,
  handleCreateCustomer,
  handleGetCustomer,
  handleEditCustomer,
  handleCreateVendor,
  handleEditVendor,
  handleUploadAttachment,
  handleGetAttachment,
  handleListAttachments,
  handleEditAttachment,
  handleDownloadAttachment,
  handleCreateItem,
  handleGetItem,
  handleEditItem,
  handleCreateEmployee,
  handleGetEmployee,
  handleEditEmployee,
  handleCreateClass,
  handleEditClass,
  handleCreateDepartment,
  handleEditDepartment,
  handleDeleteEntity,
  handleAuthenticate,
  handleCreateTerm,
  handleEditTerm,
  handleCreatePaymentMethod,
  handleEditPaymentMethod,
  handleListTaxCodes,
  handleListTaxRates,
  handleListTaxAgencies,
  handleGetFormPdf,
  handleListBudgets,
  handleGetPreferences,
} from "./handlers/index.js";

export { toolDefinitions } from "./definitions.js";
export { getEnabledToolDefinitions } from "./safety.js";

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
type ToolHandler = (client: QuickBooks, args: Record<string, unknown>) => Promise<ToolResult>;

// Tool handler registry
const toolHandlers = new Map<string, ToolHandler>();

// Register all tools
toolHandlers.set("get_company_info", (client) => handleGetCompanyInfo(client));
toolHandlers.set("query", (client, args) => handleQuery(client, args as { query: string }));
toolHandlers.set("list_accounts", (client, args) => handleListAccounts(client, args as { account_type?: string; active_only?: boolean }));
toolHandlers.set("get_profit_loss", (client, args) => handleGetProfitLoss(client, args as Parameters<typeof handleGetProfitLoss>[1]));
toolHandlers.set("get_balance_sheet", (client, args) => handleGetBalanceSheet(client, args as Parameters<typeof handleGetBalanceSheet>[1]));
toolHandlers.set("get_trial_balance", (client, args) => handleGetTrialBalance(client, args as Parameters<typeof handleGetTrialBalance>[1]));
toolHandlers.set("get_report", (client, args) => handleGetReport(client, args as Parameters<typeof handleGetReport>[1]));
toolHandlers.set("get_aging", (client, args) => handleGetAging(client, args as Parameters<typeof handleGetAging>[1]));
toolHandlers.set("get_entity_ranking", (client, args) => handleGetEntityRanking(client, args as Parameters<typeof handleGetEntityRanking>[1]));
toolHandlers.set("receive_payment", (client, args) => handleReceivePayment(client, args as Parameters<typeof handleReceivePayment>[1]));
toolHandlers.set("get_payment", (client, args) => handleGetPayment(client, args as { id: string }));
toolHandlers.set("edit_payment", (client, args) => handleEditPayment(client, args as Parameters<typeof handleEditPayment>[1]));
toolHandlers.set("create_transfer", (client, args) => handleCreateTransfer(client, args as Parameters<typeof handleCreateTransfer>[1]));
toolHandlers.set("query_account_transactions", (client, args) => handleQueryAccountTransactions(client, args as Parameters<typeof handleQueryAccountTransactions>[1]));
toolHandlers.set("account_period_summary", (client, args) => handleAccountPeriodSummary(client, args as Parameters<typeof handleAccountPeriodSummary>[1]));
toolHandlers.set("create_journal_entry", (client, args) => handleCreateJournalEntry(client, args as Parameters<typeof handleCreateJournalEntry>[1]));
toolHandlers.set("get_journal_entry", (client, args) => handleGetJournalEntry(client, args as { id: string }));
toolHandlers.set("edit_journal_entry", (client, args) => handleEditJournalEntry(client, args as Parameters<typeof handleEditJournalEntry>[1]));
toolHandlers.set("create_bill", (client, args) => handleCreateBill(client, args as Parameters<typeof handleCreateBill>[1]));
toolHandlers.set("get_bill", (client, args) => handleGetBill(client, args as { id: string }));
toolHandlers.set("edit_bill", (client, args) => handleEditBill(client, args as Parameters<typeof handleEditBill>[1]));
toolHandlers.set("create_purchase_order", (client, args) => handleCreatePurchaseOrder(client, args as Parameters<typeof handleCreatePurchaseOrder>[1]));
toolHandlers.set("get_purchase_order", (client, args) => handleGetPurchaseOrder(client, args as { id: string }));
toolHandlers.set("edit_purchase_order", (client, args) => handleEditPurchaseOrder(client, args as Parameters<typeof handleEditPurchaseOrder>[1]));
toolHandlers.set("send_purchase_order", (client, args) => handleSendPurchaseOrder(client, args as Parameters<typeof handleSendPurchaseOrder>[1]));
toolHandlers.set("create_expense", (client, args) => handleCreateExpense(client, args as Parameters<typeof handleCreateExpense>[1]));
toolHandlers.set("get_expense", (client, args) => handleGetExpense(client, args as { id: string }));
toolHandlers.set("edit_expense", (client, args) => handleEditExpense(client, args as Parameters<typeof handleEditExpense>[1]));
toolHandlers.set("create_sales_receipt", (client, args) => handleCreateSalesReceipt(client, args as Parameters<typeof handleCreateSalesReceipt>[1]));
toolHandlers.set("get_sales_receipt", (client, args) => handleGetSalesReceipt(client, args as { id: string }));
toolHandlers.set("edit_sales_receipt", (client, args) => handleEditSalesReceipt(client, args as Parameters<typeof handleEditSalesReceipt>[1]));
toolHandlers.set("create_invoice", (client, args) => handleCreateInvoice(client, args as Parameters<typeof handleCreateInvoice>[1]));
toolHandlers.set("get_invoice", (client, args) => handleGetInvoice(client, args as { id: string }));
toolHandlers.set("edit_invoice", (client, args) => handleEditInvoice(client, args as Parameters<typeof handleEditInvoice>[1]));
toolHandlers.set("send_invoice", (client, args) => handleSendInvoice(client, args as Parameters<typeof handleSendInvoice>[1]));
toolHandlers.set("create_estimate", (client, args) => handleCreateEstimate(client, args as Parameters<typeof handleCreateEstimate>[1]));
toolHandlers.set("get_estimate", (client, args) => handleGetEstimate(client, args as { id: string }));
toolHandlers.set("edit_estimate", (client, args) => handleEditEstimate(client, args as Parameters<typeof handleEditEstimate>[1]));
toolHandlers.set("send_estimate", (client, args) => handleSendEstimate(client, args as Parameters<typeof handleSendEstimate>[1]));
toolHandlers.set("create_credit_memo", (client, args) => handleCreateCreditMemo(client, args as Parameters<typeof handleCreateCreditMemo>[1]));
toolHandlers.set("get_credit_memo", (client, args) => handleGetCreditMemo(client, args as { id: string }));
toolHandlers.set("edit_credit_memo", (client, args) => handleEditCreditMemo(client, args as Parameters<typeof handleEditCreditMemo>[1]));
toolHandlers.set("create_refund_receipt", (client, args) => handleCreateRefundReceipt(client, args as Parameters<typeof handleCreateRefundReceipt>[1]));
toolHandlers.set("get_refund_receipt", (client, args) => handleGetRefundReceipt(client, args as { id: string }));
toolHandlers.set("edit_refund_receipt", (client, args) => handleEditRefundReceipt(client, args as Parameters<typeof handleEditRefundReceipt>[1]));
toolHandlers.set("create_deposit", (client, args) => handleCreateDeposit(client, args as Parameters<typeof handleCreateDeposit>[1]));
toolHandlers.set("get_deposit", (client, args) => handleGetDeposit(client, args as { id: string }));
toolHandlers.set("edit_deposit", (client, args) => handleEditDeposit(client, args as Parameters<typeof handleEditDeposit>[1]));
toolHandlers.set("create_vendor_credit", (client, args) => handleCreateVendorCredit(client, args as Parameters<typeof handleCreateVendorCredit>[1]));
toolHandlers.set("get_vendor_credit", (client, args) => handleGetVendorCredit(client, args as { id: string }));
toolHandlers.set("edit_vendor_credit", (client, args) => handleEditVendorCredit(client, args as Parameters<typeof handleEditVendorCredit>[1]));
toolHandlers.set("create_bill_payment", (client, args) => handleCreateBillPayment(client, args as Parameters<typeof handleCreateBillPayment>[1]));
toolHandlers.set("get_bill_payment", (client, args) => handleGetBillPayment(client, args as { id: string }));
toolHandlers.set("create_time_activity", (client, args) => handleCreateTimeActivity(client, args as Parameters<typeof handleCreateTimeActivity>[1]));
toolHandlers.set("get_time_activity", (client, args) => handleGetTimeActivity(client, args as { id: string }));
toolHandlers.set("edit_time_activity", (client, args) => handleEditTimeActivity(client, args as Parameters<typeof handleEditTimeActivity>[1]));
toolHandlers.set("create_customer", (client, args) => handleCreateCustomer(client, args as Parameters<typeof handleCreateCustomer>[1]));
toolHandlers.set("get_customer", (client, args) => handleGetCustomer(client, args as { id: string }));
toolHandlers.set("edit_customer", (client, args) => handleEditCustomer(client, args as Parameters<typeof handleEditCustomer>[1]));
toolHandlers.set("create_vendor", (client, args) => handleCreateVendor(client, args as Parameters<typeof handleCreateVendor>[1]));
toolHandlers.set("edit_vendor", (client, args) => handleEditVendor(client, args as Parameters<typeof handleEditVendor>[1]));
toolHandlers.set("upload_attachment", (client, args) => handleUploadAttachment(client, args as Parameters<typeof handleUploadAttachment>[1]));
toolHandlers.set("get_attachment", (client, args) => handleGetAttachment(client, args as { id: string }));
toolHandlers.set("list_attachments", (client, args) => handleListAttachments(client, args as Parameters<typeof handleListAttachments>[1]));
toolHandlers.set("edit_attachment", (client, args) => handleEditAttachment(client, args as Parameters<typeof handleEditAttachment>[1]));
toolHandlers.set("download_attachment", (client, args) => handleDownloadAttachment(client, args as Parameters<typeof handleDownloadAttachment>[1]));
toolHandlers.set("create_item", (client, args) => handleCreateItem(client, args as Parameters<typeof handleCreateItem>[1]));
toolHandlers.set("get_item", (client, args) => handleGetItem(client, args as Parameters<typeof handleGetItem>[1]));
toolHandlers.set("edit_item", (client, args) => handleEditItem(client, args as Parameters<typeof handleEditItem>[1]));
toolHandlers.set("create_employee", (client, args) => handleCreateEmployee(client, args as Parameters<typeof handleCreateEmployee>[1]));
toolHandlers.set("get_employee", (client, args) => handleGetEmployee(client, args as { id: string }));
toolHandlers.set("edit_employee", (client, args) => handleEditEmployee(client, args as Parameters<typeof handleEditEmployee>[1]));
toolHandlers.set("create_class", (client, args) => handleCreateClass(client, args as Parameters<typeof handleCreateClass>[1]));
toolHandlers.set("edit_class", (client, args) => handleEditClass(client, args as Parameters<typeof handleEditClass>[1]));
toolHandlers.set("create_department", (client, args) => handleCreateDepartment(client, args as Parameters<typeof handleCreateDepartment>[1]));
toolHandlers.set("edit_department", (client, args) => handleEditDepartment(client, args as Parameters<typeof handleEditDepartment>[1]));
toolHandlers.set("delete_entity", (client, args) => handleDeleteEntity(client, args as Parameters<typeof handleDeleteEntity>[1]));
// Apache-2.0-derived tools (intuit/quickbooks-online-mcp-server); see NOTICE.
toolHandlers.set("create_term", (client, args) => handleCreateTerm(client, args as Parameters<typeof handleCreateTerm>[1]));
toolHandlers.set("edit_term", (client, args) => handleEditTerm(client, args as Parameters<typeof handleEditTerm>[1]));
toolHandlers.set("create_payment_method", (client, args) => handleCreatePaymentMethod(client, args as Parameters<typeof handleCreatePaymentMethod>[1]));
toolHandlers.set("edit_payment_method", (client, args) => handleEditPaymentMethod(client, args as Parameters<typeof handleEditPaymentMethod>[1]));
toolHandlers.set("list_tax_codes", (client, args) => handleListTaxCodes(client, args as Parameters<typeof handleListTaxCodes>[1]));
toolHandlers.set("list_tax_rates", (client, args) => handleListTaxRates(client, args as Parameters<typeof handleListTaxRates>[1]));
toolHandlers.set("list_tax_agencies", (client, args) => handleListTaxAgencies(client, args as Parameters<typeof handleListTaxAgencies>[1]));
toolHandlers.set("get_form_pdf", (client, args) => handleGetFormPdf(client, args as Parameters<typeof handleGetFormPdf>[1]));
toolHandlers.set("list_budgets", (client, args) => handleListBudgets(client, args as Parameters<typeof handleListBudgets>[1]));
toolHandlers.set("get_preferences", (client, args) => handleGetPreferences(client, args as Parameters<typeof handleGetPreferences>[1]));

const schemasByTool = new Map<string, ToolSchema>(
  allToolDefinitions.map((t) => [t.name, t.inputSchema as unknown as ToolSchema])
);

// Execute tool with auth retry logic
export async function executeTool(
  name: string,
  args: Record<string, unknown>
): Promise<ToolResult> {
  // Write-safety switches (QBO_DISABLE_* / QBO_READ_ONLY). Hiding a tool from
  // tools/list is not enough on its own: a client that already knows the name
  // could still call it. Checked first, before validation or any client lookup,
  // and against the environment as it is now rather than at module load, so
  // flags loaded from .env after the imports ran still apply. See safety.ts.
  const refusal = disabledReason(name);
  if (refusal) {
    return { content: [{ type: "text", text: refusal }], isError: true };
  }

  // Enforce the advertised input schema before anything runs. The MCP server
  // does not do this for us, and a silently-dropped argument is worse than a
  // rejected call: the tool succeeds having done something else. See validate.ts.
  try {
    validateToolArguments(name, schemasByTool.get(name), args);
  } catch (error) {
    if (error instanceof ToolArgumentError) {
      return {
        content: [{ type: "text", text: `Invalid arguments: ${error.message}` }],
        isError: true,
      };
    }
    throw error;
  }

  // Special case: qbo_authenticate doesn't need a QuickBooks client
  if (name === "qbo_authenticate") {
    return handleAuthenticate(args as { authorization_code?: string; realm_id?: string });
  }

  const handler = toolHandlers.get(name);
  if (!handler) {
    throw new Error(`Unknown tool: ${name}`);
  }

  const executeOperation = async () => {
    const client = await getClient();
    return handler(client, args);
  };

  // Execute with retry on auth failure. The retry is conditional: it re-runs the
  // whole handler, so it is only offered when the failed attempt is known not to
  // have posted anything — see auth-retry.ts.
  const outcome = await runWithAuthRetry(executeOperation, clearCredentialsCache);
  if (outcome.status === "ok") return outcome.value;

  // formatQboError keeps QBO's Fault code/message/detail — an axios rejection
  // reports only "Request failed with status code 400" on its own, which says
  // nothing about which field QBO objected to.
  const detail = formatQboError(outcome.error);

  if (outcome.retryBlockedByWrite) {
    // The one failure a caller must not simply repeat: QuickBooks refused the
    // credentials on a call that had already sent a write, so from here there is
    // no way to know whether it landed. Retrying blind is how a bill gets booked
    // twice.
    return {
      content: [{
        type: "text",
        text: [
          `Authentication error: ${detail}`,
          "",
          "This call had already sent a write to QuickBooks, so it was not retried automatically.",
          "Check in QuickBooks whether the transaction was recorded before running it again.",
        ].join("\n"),
      }],
      isError: true,
    };
  }

  return {
    content: [{ type: "text", text: `${outcome.retried ? "Error after retry" : "Error"}: ${detail}` }],
    isError: true,
  };
}
