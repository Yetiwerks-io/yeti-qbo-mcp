// Portions derived from intuit/quickbooks-online-mcp-server (Apache-2.0), modified by Yetiwerks.
// Copyright 2025 Intuit, Inc. Licensed under the Apache License, Version 2.0:
// see third_party/intuit-quickbooks-online-mcp-server/LICENSE and NOTICE.
// Source: https://github.com/intuit/quickbooks-online-mcp-server @ e63ce78
// (src/tools/get-invoice-pdf.tool.ts, src/handlers/get-quickbooks-invoice-pdf.handler.ts)
//
// get_form_pdf: download the PDF QuickBooks renders for a sales form.
//
// Kept from the source: the size cap (QBO_PDF_MAX_BYTES), and writing to a
// caller-chosen path only inside an allow-listed directory (QBO_PDF_OUTPUT_DIR),
// resolved through realpath so a symlink cannot escape it, never overwriting
// unless asked.
//
// Changes from the source:
// - Covers estimates, sales receipts and credit memos as well as invoices
//   (node-quickbooks has a get*Pdf for each).
// - Follows this server's output modes. Locally the PDF always goes to a file
//   (the session temp dir by default) and never into the model's context.
//   Over HTTP there is no shared filesystem, so base64 is returned, but only
//   when asked for with include_base64, since a PDF costs tens of thousands of
//   tokens.
// - Checks the body really is a PDF (%PDF- magic) before handing it on.
// - Decodes a failed request's arraybuffer error body, so QBO's Fault (and an
//   expired token) is reported and retried like any other call.

import QuickBooks from "node-quickbooks";
import fs from "node:fs";
import path from "node:path";
import { promisify, withRetry } from "../../client/index.js";
import { isHttpMode, writeDownloadedFile } from "../../utils/index.js";

type ToolResult = { content: Array<{ type: string; text: string }> };

const FORMS = {
  invoice: { method: "getInvoicePdf", label: "Invoice" },
  estimate: { method: "getEstimatePdf", label: "Estimate" },
  sales_receipt: { method: "getSalesReceiptPdf", label: "Sales Receipt" },
  credit_memo: { method: "getCreditMemoPdf", label: "Credit Memo" },
} as const;
type FormType = keyof typeof FORMS;
export const FORM_PDF_TYPES = Object.keys(FORMS) as FormType[];

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

export type GetFormPdfArgs = {
  id: string;
  entity_type?: string;
  output_path?: string;
  overwrite?: boolean;
  include_base64?: boolean;
};

export function pdfMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.QBO_PDF_MAX_BYTES ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_BYTES;
}

function toBuffer(body: unknown): Buffer | null {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return null;
}

/**
 * node-quickbooks asks axios for an arraybuffer on any URL ending in /pdf, so
 * a failed call's error body is raw bytes rather than the parsed Fault the rest
 * of the server reads. Decode it in place so formatQboError and isAuthError see
 * the usual shape.
 */
function decodeErrorBody(err: unknown): unknown {
  const response = (err as { response?: { data?: unknown } } | null)?.response;
  const bytes = response ? toBuffer(response.data) : toBuffer(err);
  if (!bytes) return err;
  try {
    const parsed = JSON.parse(bytes.toString("utf8"));
    if (response) {
      response.data = parsed;
      return err;
    }
    return parsed;
  } catch {
    return err;
  }
}

/**
 * Resolve output_path inside QBO_PDF_OUTPUT_DIR. The parent directory is
 * realpath'd (the file may not exist yet), so a symlinked parent pointing
 * outside the allow-list is caught.
 */
export function resolvePdfOutputPath(rawPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const allow = env.QBO_PDF_OUTPUT_DIR?.trim();
  if (!allow) {
    throw new Error("output_path needs QBO_PDF_OUTPUT_DIR set on the server; omit output_path to save to the session temp directory.");
  }
  let allowReal: string;
  try {
    allowReal = fs.realpathSync(path.resolve(allow));
  } catch {
    throw new Error(`QBO_PDF_OUTPUT_DIR (${allow}) does not exist.`);
  }
  if (path.normalize(rawPath).split(/[\\/]/).includes("..")) {
    throw new Error('output_path must not contain ".." segments.');
  }
  const candidate = path.resolve(allowReal, rawPath);
  let parentReal: string;
  try {
    parentReal = fs.realpathSync(path.dirname(candidate));
  } catch {
    throw new Error(`The directory for output_path does not exist: ${path.dirname(candidate)}`);
  }
  const rel = path.relative(allowReal, parentReal);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`output_path resolves outside QBO_PDF_OUTPUT_DIR (${allowReal}).`);
  }
  const base = path.basename(candidate);
  if (!base.toLowerCase().endsWith(".pdf")) throw new Error("output_path must end in .pdf");
  return path.join(parentReal, base);
}

export async function handleGetFormPdf(client: QuickBooks, args: GetFormPdfArgs): Promise<ToolResult> {
  const { id, output_path, overwrite = false, include_base64 = false } = args;
  const type = (args.entity_type ?? "invoice") as FormType;
  const form = FORMS[type];
  if (!form) throw new Error(`Invalid entity_type "${args.entity_type}". Must be one of: ${FORM_PDF_TYPES.join(", ")}`);

  const http = isHttpMode();
  if (http && output_path) {
    throw new Error("output_path is not available on the remote server (no shared filesystem). Use include_base64.");
  }
  if (!http && include_base64) {
    throw new Error("include_base64 is for the remote server; locally the PDF is saved to a file whose path is returned.");
  }
  // Resolve the target before downloading, so a bad path costs no API call.
  const target = output_path ? resolvePdfOutputPath(output_path) : null;

  let body: unknown;
  try {
    body = await withRetry(() =>
      promisify<unknown>((cb) => (client[form.method] as (id: string, cb: (e: Error | null, r: unknown) => void) => void).call(client, id, cb))
    );
  } catch (err) {
    throw decodeErrorBody(err);
  }

  const pdf = toBuffer(body);
  if (!pdf || pdf.subarray(0, 5).toString("latin1") !== "%PDF-") {
    const preview = pdf ? pdf.subarray(0, 200).toString("utf8") : JSON.stringify(body)?.slice(0, 200);
    throw new Error(`QuickBooks did not return a PDF for ${form.label} ${id}: ${preview}`);
  }
  const cap = pdfMaxBytes();
  if (pdf.length > cap) {
    throw new Error(`${form.label} ${id} PDF is ${pdf.length} bytes, over the ${cap}-byte cap (QBO_PDF_MAX_BYTES).`);
  }

  const kb = `${(pdf.length / 1024).toFixed(1)} KB`;
  if (http) {
    if (!include_base64) {
      return {
        content: [{
          type: "text",
          text: `${form.label} ${id} PDF is ready (${kb}). Call again with include_base64=true to receive it base64-encoded; it is not included by default because it is large.`,
        }],
      };
    }
    return {
      content: [
        { type: "text", text: `${form.label} ${id} PDF (${pdf.length} bytes, base64 below):` },
        { type: "text", text: pdf.toString("base64") },
      ],
    };
  }

  let written: string;
  if (target) {
    try {
      fs.writeFileSync(target, pdf, { flag: overwrite ? "w" : "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`${target} already exists; pass overwrite=true to replace it.`);
      }
      throw err;
    }
    written = target;
  } else {
    written = writeDownloadedFile(`${type}-${id}.pdf`, pdf);
  }
  return { content: [{ type: "text", text: `Saved ${form.label} ${id} PDF (${kb}) to ${written}` }] };
}
