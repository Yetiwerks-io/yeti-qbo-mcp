// Raw QuickBooks REST access for entities node-quickbooks does not wrap.
//
// node-quickbooks declares one prototype method per entity and keeps its generic
// CRUD/query helpers on the CommonJS `module` object rather than `module.exports`,
// so any entity it omits is unreachable through the client. Six queryable
// entities fall in that gap: CreditCardPayment, InventoryAdjustment,
// RecurringTransaction, ReimburseCharge, TaxClassification, TaxPayment.
//
// Also home to the two non-JSON endpoints Attachables need: multipart /upload
// and the text-bodied /download/{id}.
//
// Errors reject with the parsed QBO `Fault` body rather than a generic Error, so
// isQBError/isAuthError still recognize them and the auth-retry dispatcher in
// tools/index.ts keeps working for these calls too.

import QuickBooks from "node-quickbooks";
import { markWriteIssued } from "./write-barrier.js";

// Truncation cap for error text we surface from a non-JSON or unfaulted failure.
const ERROR_BODY_CHARS = 500;

function buildUrl(client: QuickBooks, path: string): string {
  const sep = path.includes("?") ? "&" : "?";
  // client.endpoint already ends in ".../v3/company/"
  return `${client.endpoint}${client.realmId}${path}${sep}minorversion=${client.minorversion}`;
}

function unauthorizedFault() {
  return { Fault: { Error: [{ Message: "Unauthorized", code: "401" }], type: "AUTHENTICATION" } };
}

/**
 * Turn a QBO response into its parsed body, or reject the way every caller of
 * this module expects: the parsed body as-is when it carries a Fault, a
 * synthesized AUTHENTICATION Fault for a bare 401, and an Error carrying
 * `status` for anything else.
 */
async function parseQboResponse<T>(response: Response): Promise<T> {
  return parseQboText<T>(response, await response.text());
}

function parseQboText<T>(response: Response, text: string): T {
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    if (response.status === 401) throw unauthorizedFault();
    throw new Error(
      `QuickBooks returned non-JSON (HTTP ${response.status}): ${text.slice(0, ERROR_BODY_CHARS)}`
    );
  }

  const fault = (parsed as { Fault?: unknown }).Fault;
  if (fault) throw parsed;

  if (!response.ok) {
    // A 401 can come back without a Fault body. Synthesize one so isAuthError
    // sees it and executeTool retries with refreshed credentials.
    if (response.status === 401) {
      throw unauthorizedFault();
    }
    // Carry the status so isRetryableError can tell a throttle (429) from a
    // permanent failure without parsing the message.
    throw Object.assign(
      new Error(`QuickBooks request failed (HTTP ${response.status}): ${text.slice(0, ERROR_BODY_CHARS)}`),
      { status: response.status }
    );
  }

  return parsed as T;
}

/**
 * Issue a request against the QuickBooks v3 REST API using the client's own
 * token, realm, and minor version.
 */
export async function qboRequest<T>(
  client: QuickBooks,
  method: "GET" | "POST",
  path: string,
  body?: unknown
): Promise<T> {
  const hasBody = body !== undefined;

  const response = await fetch(buildUrl(client, path), {
    method,
    headers: {
      Authorization: `Bearer ${client.token}`,
      Accept: "application/json",
      ...(hasBody && { "Content-Type": "application/json" }),
    },
    ...(hasBody && { body: JSON.stringify(body) }),
  });

  return parseQboResponse<T>(response);
}

/**
 * Run a query statement through the REST query endpoint. Mirrors what
 * node-quickbooks' find* methods do internally (`select * from <entity> <criteria>`),
 * for entities that have no find* method.
 */
export async function qboQuery<T>(client: QuickBooks, selectStatement: string): Promise<T> {
  return qboRequest<T>(client, "GET", `/query?query=${encodeURIComponent(selectStatement)}`);
}

/**
 * POST a multipart/form-data body to the /upload endpoint (Attachable files).
 *
 * The caller builds the FormData so the metadata part and the file part go out
 * in one request: QBO then creates the Attachable and links it in a single step,
 * so there is no window in which an unlinked file sits in the company.
 * Content-Type is left to fetch, which adds the boundary.
 *
 * This always changes data, so it arms the write barrier before the bytes
 * leave: an auth failure after this point must not be replayed blind.
 */
export async function qboUpload<T>(client: QuickBooks, form: FormData): Promise<T> {
  markWriteIssued();
  const response = await fetch(buildUrl(client, "/upload"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${client.token}`,
      Accept: "application/json",
    },
    body: form,
  });
  return parseQboResponse<T>(response);
}

/**
 * GET /download/{id}: QBO answers with the attachment's temporary download URL
 * as a bare text body rather than JSON. A Fault still comes back as JSON, and is
 * rejected the same way qboRequest rejects one.
 */
export async function qboDownloadUrl(client: QuickBooks, attachableId: string): Promise<string> {
  const response = await fetch(buildUrl(client, `/download/${encodeURIComponent(attachableId)}`), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${client.token}`,
      Accept: "text/plain, application/json",
    },
  });
  const text = await response.text();
  if (response.ok && /^https:\/\/\S+$/i.test(text.trim())) return text.trim();
  // Not a URL: let the shared path classify it (Fault, 401, other failure).
  parseQboText<unknown>(response, text);
  throw new Error(`QuickBooks returned no download URL for attachment ${attachableId}.`);
}
