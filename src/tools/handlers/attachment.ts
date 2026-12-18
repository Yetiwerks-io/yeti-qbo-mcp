// Handlers for attachment tools (QBO Attachable): upload, get, list, edit,
// download. Deleting goes through delete_entity with entity_type "attachable".

import { realpath, stat, readFile } from "node:fs/promises";
import path from "node:path";
import QuickBooks from "node-quickbooks";
import {
  promisify,
  promisifyWrite,
  qboQuery,
  qboUpload,
  qboDownloadUrl,
} from "../../client/index.js";
import {
  formatDollars,
  toCents,
  getQboUrl,
  isHttpMode,
  outputReport,
  writeDownloadedFile,
} from "../../utils/index.js";

type ToolResult = { content: Array<{ type: string; text: string }> };

// ── Linkable entities ─────────────────────────────────────────────────────

interface TargetConfig {
  /** QBO entity name, as it appears in AttachableRef.EntityRef.type. */
  qbo: string;
  /** node-quickbooks read method, used to confirm the target exists. */
  getMethod: string;
  label: string;
}

// Keyed by our snake_case names, the same vocabulary as delete_entity and the
// create_/edit_ tools. The QBO names are accepted too (see resolveTargetType).
const TARGETS: Record<string, TargetConfig> = {
  invoice: { qbo: "Invoice", getMethod: "getInvoice", label: "Invoice" },
  bill: { qbo: "Bill", getMethod: "getBill", label: "Bill" },
  expense: { qbo: "Purchase", getMethod: "getPurchase", label: "Expense" },
  journal_entry: { qbo: "JournalEntry", getMethod: "getJournalEntry", label: "Journal Entry" },
  deposit: { qbo: "Deposit", getMethod: "getDeposit", label: "Deposit" },
  sales_receipt: { qbo: "SalesReceipt", getMethod: "getSalesReceipt", label: "Sales Receipt" },
  vendor_credit: { qbo: "VendorCredit", getMethod: "getVendorCredit", label: "Vendor Credit" },
  bill_payment: { qbo: "BillPayment", getMethod: "getBillPayment", label: "Bill Payment" },
  payment: { qbo: "Payment", getMethod: "getPayment", label: "Payment" },
  estimate: { qbo: "Estimate", getMethod: "getEstimate", label: "Estimate" },
  credit_memo: { qbo: "CreditMemo", getMethod: "getCreditMemo", label: "Credit Memo" },
  refund_receipt: { qbo: "RefundReceipt", getMethod: "getRefundReceipt", label: "Refund Receipt" },
  purchase_order: { qbo: "PurchaseOrder", getMethod: "getPurchaseOrder", label: "Purchase Order" },
  transfer: { qbo: "Transfer", getMethod: "getTransfer", label: "Transfer" },
  customer: { qbo: "Customer", getMethod: "getCustomer", label: "Customer" },
  vendor: { qbo: "Vendor", getMethod: "getVendor", label: "Vendor" },
  employee: { qbo: "Employee", getMethod: "getEmployee", label: "Employee" },
};

export const ATTACHMENT_TARGET_TYPES = Object.keys(TARGETS);

/**
 * Accept our snake_case name ("expense", "journal_entry") or QBO's own entity
 * name ("Purchase", "JournalEntry"), case-insensitively.
 */
function resolveTargetType(input: unknown): TargetConfig {
  if (typeof input === "string") {
    const key = input.trim().toLowerCase().replace(/[\s_-]/g, "");
    for (const [name, cfg] of Object.entries(TARGETS)) {
      if (name.replace(/_/g, "") === key || cfg.qbo.toLowerCase() === key) return cfg;
    }
  }
  throw new Error(
    `Invalid entity_type ${JSON.stringify(input)}. Must be one of: ${ATTACHMENT_TARGET_TYPES.join(", ")}`
  );
}

/** QBO ids are numeric strings; anything else is a caller mistake (and would go into a query). */
function validateId(value: unknown, field: string): string {
  const id = typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
  if (!/^\d+$/.test(id)) throw new Error(`${field} must be a QuickBooks Id (digits only), got ${JSON.stringify(value)}.`);
  return id;
}

type QBRecord = Record<string, unknown>;
type NamedRef = { value?: string; name?: string } | undefined;

async function readTarget(client: QuickBooks, cfg: TargetConfig, id: string): Promise<QBRecord> {
  return promisify<QBRecord>((cb) =>
    (client as unknown as Record<string, Function>)[cfg.getMethod](id, cb)
  );
}

/** One-line-per-fact description of the record an attachment links to. */
function describeTarget(cfg: TargetConfig, e: QBRecord): string[] {
  const ref = (k: string) => (e[k] as NamedRef)?.name;
  const name = (e.DisplayName as string | undefined)
    ?? ref("CustomerRef") ?? ref("VendorRef") ?? ref("EntityRef") ?? ref("FromAccountRef");
  const lines = [`${cfg.label} #${e.Id}${name ? ` — ${name}` : ""}`];
  if (e.DocNumber) lines.push(`  No.: ${e.DocNumber}`);
  if (e.TxnDate) lines.push(`  Date: ${e.TxnDate}`);
  const total = (e.TotalAmt ?? e.Amount) as number | undefined;
  if (typeof total === "number") lines.push(`  Total: $${formatDollars(toCents(total))}`);
  const url = getQboUrl(cfg.qbo, String(e.Id));
  if (url) lines.push(`  View in QuickBooks: ${url}`);
  return lines;
}

// ── File types and size ──────────────────────────────────────────────────

// Extensions QBO's /upload endpoint accepts, with the MIME type we declare for
// each. Anything else is refused before a byte is read: QBO would reject it
// anyway, and an allow-list also keeps credential files (.env, keys, tokens
// .json) from being attached by mistake.
const CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".csv": "text/csv",
  ".txt": "text/plain",
  ".rtf": "text/rtf",
  ".xml": "text/xml",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".ai": "application/postscript",
  ".eps": "application/postscript",
};

export const ATTACHMENT_EXTENSIONS = Object.keys(CONTENT_TYPES);

/** QBO's own per-file ceiling on /upload. */
const QBO_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;

/**
 * Upload size cap: QBO_ATTACHMENT_MAX_BYTES when it is a positive integer, else
 * 25 MB. Never above QBO's own 100 MB, which would only fail later at Intuit.
 */
export function attachmentMaxBytes(): number {
  const raw = process.env.QBO_ATTACHMENT_MAX_BYTES?.trim();
  const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, QBO_MAX_BYTES) : DEFAULT_MAX_BYTES;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB (${n} bytes)`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB (${n} bytes)`;
}

/**
 * The name QBO stores and shows. A plain file name: no directory parts, no
 * control characters (they would end up in a multipart header), and an
 * extension from the allow-list, which also decides the content type.
 */
function validateFileName(name: unknown): { fileName: string; contentType: string } {
  if (typeof name !== "string" || name.trim() === "") throw new Error("file_name must be a non-empty string.");
  const fileName = name.trim();
  if (/[\\/]/.test(fileName) || /[\x00-\x1f\x7f]/.test(fileName)) {
    throw new Error(`file_name must be a plain file name without directories or control characters, got ${JSON.stringify(name)}.`);
  }
  if (fileName.length > 200) throw new Error("file_name is longer than 200 characters.");
  const ext = path.extname(fileName).toLowerCase();
  const contentType = CONTENT_TYPES[ext];
  if (!contentType) {
    throw new Error(
      `Unsupported file type "${ext || "(no extension)"}" for ${fileName}. QuickBooks accepts: ${ATTACHMENT_EXTENSIONS.join(", ")}`
    );
  }
  return { fileName, contentType };
}

// ── File sources ─────────────────────────────────────────────────────────

interface FileSource {
  fileName: string;
  contentType: string;
  size: number;
  /** Where the bytes come from, for the preview. */
  origin: string;
  /** Deferred so a draft never reads the file. */
  load: () => Promise<Uint8Array<ArrayBuffer>>;
}

const pathInside = (base: string, target: string) => {
  const rel = path.relative(base, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/**
 * Resolve a local file_path to a real, regular file within the size cap.
 *
 * With QBO_ATTACHMENT_BASE_DIR set, the file must live under that directory
 * *after* symlinks are resolved on both sides — comparing the paths as given
 * would let a link inside the base point anywhere, and a base given through a
 * link (macOS /tmp → /private/tmp) would refuse everything.
 */
async function resolveFilePath(filePath: string, maxBytes: number): Promise<{ real: string; size: number }> {
  if (!path.isAbsolute(filePath)) {
    throw new Error(`file_path must be an absolute path, got ${JSON.stringify(filePath)}.`);
  }
  let real: string;
  try {
    real = await realpath(filePath);
  } catch {
    throw new Error(`Cannot read file_path ${filePath}: it does not exist or is not accessible to the server.`);
  }

  const baseDir = process.env.QBO_ATTACHMENT_BASE_DIR?.trim();
  if (baseDir) {
    let baseReal: string;
    try {
      baseReal = await realpath(path.resolve(baseDir));
    } catch {
      throw new Error(`QBO_ATTACHMENT_BASE_DIR (${baseDir}) does not exist; refusing file_path uploads until it does.`);
    }
    if (!pathInside(baseReal, real)) {
      throw new Error(`file_path resolves outside QBO_ATTACHMENT_BASE_DIR (${baseReal}): ${filePath}`);
    }
  }

  const info = await stat(real);
  if (!info.isFile()) throw new Error(`file_path is not a regular file: ${filePath}`);
  if (info.size === 0) throw new Error(`file_path is empty: ${filePath}`);
  if (info.size > maxBytes) {
    throw new Error(`File is too large: ${formatBytes(info.size)} exceeds the ${formatBytes(maxBytes)} limit (QBO_ATTACHMENT_MAX_BYTES).`);
  }
  return { real, size: info.size };
}

/** Decode base64 content within the size cap, checking the size before decoding. */
function decodeBase64(content: string, maxBytes: number): Uint8Array<ArrayBuffer> {
  const compact = content.replace(/\s+/g, "");
  if (compact === "" || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error("content_base64 is not valid base64 (standard alphabet, padded).");
  }
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const size = (compact.length / 4) * 3 - padding;
  if (size > maxBytes) {
    throw new Error(`File is too large: ${formatBytes(size)} exceeds the ${formatBytes(maxBytes)} limit (QBO_ATTACHMENT_MAX_BYTES).`);
  }
  return new Uint8Array(Buffer.from(compact, "base64"));
}

async function resolveSource(args: UploadAttachmentArgs): Promise<FileSource> {
  const { file_path, content_base64, file_name } = args;
  const hasPath = file_path !== undefined;
  const hasContent = content_base64 !== undefined;
  if (hasPath === hasContent) {
    throw new Error(
      isHttpMode()
        ? "Provide content_base64 and file_name."
        : "Provide exactly one of file_path or content_base64 (with file_name)."
    );
  }
  const maxBytes = attachmentMaxBytes();

  if (hasPath) {
    // Over HTTP the server's filesystem is not the caller's: a path names a file
    // on the host, never one the caller owns.
    if (isHttpMode()) {
      throw new Error("file_path is not available on the remote server. Send the file as content_base64 with file_name.");
    }
    if (typeof file_path !== "string" || file_path.trim() === "") throw new Error("file_path must be a non-empty string.");
    // Validate the name (and so the type) before touching the filesystem.
    const { fileName, contentType } = validateFileName(file_name ?? path.basename(file_path));
    const { real, size } = await resolveFilePath(file_path, maxBytes);
    return {
      fileName, contentType, size, origin: real,
      load: async () => {
        const bytes = new Uint8Array(await readFile(real));
        // The file was stat'ed moments ago; refuse to send something different.
        if (bytes.length !== size) throw new Error(`file_path changed size while being read: ${file_path}`);
        return bytes;
      },
    };
  }

  if (file_name === undefined) throw new Error("file_name is required with content_base64.");
  if (typeof content_base64 !== "string") throw new Error("content_base64 must be a string.");
  const { fileName, contentType } = validateFileName(file_name);
  const bytes = decodeBase64(content_base64, maxBytes);
  return { fileName, contentType, size: bytes.length, origin: "content_base64", load: async () => bytes };
}

// ── Attachable shape and formatting ──────────────────────────────────────

interface AttachableLink {
  EntityRef?: { type?: string; value?: string; name?: string };
  IncludeOnSend?: boolean;
  [key: string]: unknown;
}

interface QBAttachable {
  Id: string;
  SyncToken: string;
  FileName?: string;
  Size?: number;
  ContentType?: string;
  Note?: string;
  Category?: string;
  TempDownloadUri?: string;
  FileAccessUri?: string;
  AttachableRef?: AttachableLink[];
  MetaData?: { CreateTime?: string; LastUpdatedTime?: string };
}

function describeLinks(links: AttachableLink[] | undefined): string[] {
  if (!links?.length) return ["  (not linked to any record)"];
  return links.map((l) => {
    const r = l.EntityRef ?? {};
    const name = r.name ? ` (${r.name})` : "";
    const send = l.IncludeOnSend ? ", included when sent" : "";
    return `  ${r.type ?? "?"} #${r.value ?? "?"}${name}${send}`;
  });
}

function describeAttachable(a: QBAttachable): string[] {
  const lines = [
    `Attachment #${a.Id}`,
    `File: ${a.FileName ?? "(no file — note only)"}`,
  ];
  if (a.Size != null) lines.push(`Size: ${formatBytes(a.Size)}`);
  if (a.ContentType) lines.push(`Content type: ${a.ContentType}`);
  lines.push(`Note: ${a.Note || "(none)"}`);
  if (a.Category) lines.push(`Category: ${a.Category}`);
  lines.push("Linked to:", ...describeLinks(a.AttachableRef));
  if (a.MetaData?.CreateTime) lines.push(`Created: ${a.MetaData.CreateTime}`);
  if (a.MetaData?.LastUpdatedTime) lines.push(`Updated: ${a.MetaData.LastUpdatedTime}`);
  lines.push(`SyncToken: ${a.SyncToken}`);
  return lines;
}

async function readAttachable(client: QuickBooks, id: string): Promise<QBAttachable> {
  return promisify<QBAttachable>((cb) =>
    (client as unknown as Record<string, Function>).getAttachable(id, cb)
  );
}

// ── upload_attachment ────────────────────────────────────────────────────

export type UploadAttachmentArgs = {
  entity_type: string;
  entity_id: string;
  file_path?: string;
  content_base64?: string;
  file_name?: string;
  note?: string;
  include_on_send?: boolean;
  draft?: boolean;
};

interface UploadResponse {
  AttachableResponse?: Array<{ Attachable?: QBAttachable; Fault?: unknown }>;
}

/** The metadata part QBO reads alongside the file: what to call it and what to link it to. */
export function buildAttachableMetadata(
  target: TargetConfig,
  entityId: string,
  source: Pick<FileSource, "fileName" | "contentType">,
  note: string | undefined,
  includeOnSend: boolean | undefined
): QBRecord {
  const link: AttachableLink = { EntityRef: { type: target.qbo, value: entityId } };
  if (includeOnSend !== undefined) link.IncludeOnSend = includeOnSend;
  const metadata: QBRecord = {
    AttachableRef: [link],
    FileName: source.fileName,
    ContentType: source.contentType,
  };
  if (note !== undefined && note !== "") metadata.Note = note;
  return metadata;
}

export async function handleUploadAttachment(
  client: QuickBooks,
  args: UploadAttachmentArgs
): Promise<ToolResult> {
  const { entity_type, entity_id, note, include_on_send, draft = true } = args;
  const target = resolveTargetType(entity_type);
  const entityId = validateId(entity_id, "entity_id");
  if (note !== undefined && typeof note !== "string") throw new Error("note must be a string.");
  if (include_on_send !== undefined && typeof include_on_send !== "boolean") {
    throw new Error("include_on_send must be a boolean.");
  }

  // Everything that can be refused locally is refused before QBO is called.
  const source = await resolveSource(args);

  // Confirm the target exists — a link to a missing record would otherwise
  // fail only after the file had been sent.
  const record = await readTarget(client, target, entityId);

  const metadata = buildAttachableMetadata(target, entityId, source, note, include_on_send);

  if (draft) {
    const preview = [
      "DRAFT - Attachment Upload Preview",
      "",
      `File: ${source.fileName}`,
      `Size: ${formatBytes(source.size)}`,
      `Content type: ${source.contentType}`,
      `Source: ${source.origin}`,
      `Note: ${note || "(none)"}`,
      ...(include_on_send !== undefined ? [`Include on send: ${include_on_send}`] : []),
      "",
      "Attach to:",
      ...describeTarget(target, record),
      "",
      "Set draft=false to upload.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const bytes = await source.load();
  // One request with both parts, so QBO creates and links the Attachable in a
  // single step. The metadata part's name and filename follow Intuit's
  // documented form; the _01 suffixes pair the two parts.
  const form = new FormData();
  form.append(
    "file_metadata_01",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    "attachment.json"
  );
  form.append("file_content_01", new Blob([bytes], { type: source.contentType }), source.fileName);

  const response = await qboUpload<UploadResponse>(client, form);
  const item = response.AttachableResponse?.[0];
  // A per-file failure arrives inside a 200 response. Reject it in the same
  // Fault shape qboRequest uses, so error formatting treats it alike.
  if (item?.Fault) throw { Fault: item.Fault };
  const created = item?.Attachable;
  if (!created?.Id) {
    throw new Error("QuickBooks accepted the upload but returned no Attachable. Check the record's attachments before retrying.");
  }

  const text = [
    "Attachment Uploaded!",
    "",
    ...describeAttachable(created),
    "",
    "Attached to:",
    ...describeTarget(target, record),
  ].join("\n");
  return { content: [{ type: "text", text }] };
}

// ── get_attachment ───────────────────────────────────────────────────────

export async function handleGetAttachment(
  client: QuickBooks,
  args: { id: string }
): Promise<ToolResult> {
  const id = validateId(args.id, "id");
  const a = await readAttachable(client, id);
  const lines = describeAttachable(a);
  if (a.TempDownloadUri) {
    lines.push("", `Temporary download URL (expires shortly): ${a.TempDownloadUri}`);
  }
  return outputReport(`attachment-${a.Id}`, a, lines.join("\n"));
}

// ── list_attachments ─────────────────────────────────────────────────────

export type ListAttachmentsArgs = {
  entity_type?: string;
  entity_id?: string;
  file_name?: string;
  limit?: number;
  offset?: number;
};

const HTTP_DEFAULT_LIMIT = 50;
const STDIO_DEFAULT_LIMIT = 1000;
const MAX_LIMIT = 1000;

/** Quote a value for a QBO query string literal. */
function qboString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

export function buildAttachmentQuery(args: ListAttachmentsArgs, limit: number, offset: number): string {
  const where: string[] = [];
  if (args.entity_type !== undefined || args.entity_id !== undefined) {
    if (args.entity_type === undefined || args.entity_id === undefined) {
      throw new Error("entity_type and entity_id go together.");
    }
    const target = resolveTargetType(args.entity_type);
    const id = validateId(args.entity_id, "entity_id");
    // Spelled the way Intuit's own Attachable query example spells it: "Type"
    // capitalised, "value" not, and the entity name in lower case.
    where.push(`AttachableRef.EntityRef.Type = ${qboString(target.qbo.toLowerCase())}`);
    where.push(`AttachableRef.EntityRef.value = ${qboString(id)}`);
  }
  if (args.file_name !== undefined) {
    if (typeof args.file_name !== "string" || args.file_name.trim() === "") {
      throw new Error("file_name must be a non-empty string.");
    }
    where.push(`FileName = ${qboString(args.file_name.trim())}`);
  }
  if (where.length === 0) {
    throw new Error("Give entity_type and entity_id (attachments on one record), or file_name.");
  }
  // One extra row tells us whether another page exists.
  return `SELECT * FROM Attachable WHERE ${where.join(" AND ")} STARTPOSITION ${offset + 1} MAXRESULTS ${limit + 1}`;
}

function intArg(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

export async function handleListAttachments(
  client: QuickBooks,
  args: ListAttachmentsArgs
): Promise<ToolResult> {
  const limit = intArg(args.limit, "limit", 1, MAX_LIMIT)
    ?? (isHttpMode() ? HTTP_DEFAULT_LIMIT : STDIO_DEFAULT_LIMIT);
  const offset = intArg(args.offset, "offset", 0, 1_000_000) ?? 0;
  const statement = buildAttachmentQuery(args, limit, offset);

  const result = await qboQuery<{ QueryResponse?: { Attachable?: QBAttachable[] } }>(client, statement);
  const rows = result.QueryResponse?.Attachable ?? [];
  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const nextOffset = hasMore ? offset + limit : null;

  // The slim view is what a caller needs to pick one; get_attachment has the rest.
  const attachments = page.map((a) => ({
    Id: a.Id,
    FileName: a.FileName ?? null,
    Size: a.Size ?? null,
    ContentType: a.ContentType ?? null,
    Note: a.Note ?? null,
    LinkedTo: (a.AttachableRef ?? []).map((l) => `${l.EntityRef?.type ?? "?"} #${l.EntityRef?.value ?? "?"}`),
    Updated: a.MetaData?.LastUpdatedTime ?? null,
  }));

  const what = args.file_name !== undefined
    ? `named "${args.file_name.trim()}"`
    : `on ${resolveTargetType(args.entity_type).qbo} #${args.entity_id}`;
  const lines = [`Attachments ${what}: ${attachments.length}${offset ? ` (from offset ${offset})` : ""}`];
  for (const a of attachments) {
    const size = a.Size != null ? `, ${formatBytes(a.Size)}` : "";
    const note = a.Note ? ` — ${a.Note.length > 80 ? `${a.Note.slice(0, 77)}...` : a.Note}` : "";
    lines.push(`  #${a.Id} ${a.FileName ?? "(note only)"}${size}${note}`);
  }
  if (hasMore) lines.push("", `More attachments exist. Call again with offset=${nextOffset} for the next page.`);

  return outputReport("attachments", { attachments, pagination: { offset, limit, nextOffset } }, lines.join("\n"));
}

// ── edit_attachment ──────────────────────────────────────────────────────

export type EditAttachmentArgs = {
  id: string;
  note?: string;
  include_on_send?: boolean;
  link_to?: { entity_type: string; entity_id: string };
  draft?: boolean;
};

export async function handleEditAttachment(
  client: QuickBooks,
  args: EditAttachmentArgs
): Promise<ToolResult> {
  const { note, include_on_send, link_to, draft = true } = args;
  const id = validateId(args.id, "id");
  if (note !== undefined && typeof note !== "string") throw new Error("note must be a string.");
  if (include_on_send !== undefined && typeof include_on_send !== "boolean") {
    throw new Error("include_on_send must be a boolean.");
  }
  if (note === undefined && include_on_send === undefined && link_to === undefined) {
    throw new Error("Nothing to change: give note, include_on_send, or link_to.");
  }

  // Fresh read: current SyncToken, and the stored links to build on.
  const current = await readAttachable(client, id);
  const changes: QBRecord = {};
  if (note !== undefined) changes.Note = note;

  // AttachableRef is a list, and a list in a sparse update replaces the stored
  // one wholesale. So a link change sends every existing link back — copied
  // from the read, untouched apart from the requested change — plus the new one.
  let linkedSummary: string[] | null = null;
  if (include_on_send !== undefined || link_to !== undefined) {
    const links: AttachableLink[] = (current.AttachableRef ?? []).map((l) => ({ ...l }));
    if (include_on_send !== undefined) {
      if (links.length === 0 && link_to === undefined) {
        throw new Error("This attachment is not linked to any record, so include_on_send has nothing to apply to.");
      }
      for (const l of links) l.IncludeOnSend = include_on_send;
    }
    if (link_to !== undefined) {
      const target = resolveTargetType(link_to.entity_type);
      const entityId = validateId(link_to.entity_id, "link_to.entity_id");
      const already = links.some((l) => l.EntityRef?.type === target.qbo && l.EntityRef?.value === entityId);
      if (already) throw new Error(`Attachment #${id} is already linked to ${target.qbo} #${entityId}.`);
      const record = await readTarget(client, target, entityId);
      linkedSummary = describeTarget(target, record);
      const link: AttachableLink = { EntityRef: { type: target.qbo, value: entityId } };
      if (include_on_send !== undefined) link.IncludeOnSend = include_on_send;
      links.push(link);
    }
    changes.AttachableRef = links;
  }

  const updated: QBRecord = { Id: current.Id, SyncToken: current.SyncToken, sparse: true, ...changes };

  if (draft) {
    const before: string[] = [];
    const after: string[] = [];
    if ("Note" in changes) {
      before.push(`  Note: ${current.Note || "(none)"}`);
      after.push(`  Note: ${note || "(none)"}`);
    }
    if ("AttachableRef" in changes) {
      before.push("  Linked to:", ...describeLinks(current.AttachableRef).map((l) => `  ${l}`));
      after.push("  Linked to:", ...describeLinks(changes.AttachableRef as AttachableLink[]).map((l) => `  ${l}`));
    }
    const preview = [
      "DRAFT - Attachment Edit Preview",
      "",
      `ID: ${current.Id} (${current.FileName ?? "note only"})`,
      `SyncToken: ${current.SyncToken}`,
      "",
      "Before:",
      ...before,
      "After:",
      ...after,
      ...(linkedSummary ? ["", "New link:", ...linkedSummary] : []),
      "",
      "Fields not listed are left unchanged. Set draft=false to apply.",
    ].join("\n");
    return { content: [{ type: "text", text: preview }] };
  }

  const result = await promisifyWrite<QBAttachable>((cb) =>
    (client as unknown as Record<string, Function>).updateAttachable(updated, cb)
  );

  // Attachments have no page of their own in the QBO app, so no deep link; the
  // wording otherwise follows formatUpdateResult.
  const text = result.SyncToken === current.SyncToken
    ? [
        `Attachment ${current.Id}: no change.`,
        `QuickBooks accepted the update but the SyncToken did not advance (still ${result.SyncToken}).`,
      ]
    : [
        `Attachment ${current.Id} updated successfully.`,
        `New SyncToken: ${result.SyncToken}`,
        "",
        ...describeAttachable(result),
      ];
  return { content: [{ type: "text", text: text.join("\n") }] };
}

// ── download_attachment ──────────────────────────────────────────────────

export async function handleDownloadAttachment(
  client: QuickBooks,
  args: { id: string; save_to_file?: boolean }
): Promise<ToolResult> {
  const id = validateId(args.id, "id");
  const saveToFile = args.save_to_file ?? false;
  if (typeof saveToFile !== "boolean") throw new Error("save_to_file must be a boolean.");
  if (saveToFile && isHttpMode()) {
    throw new Error("save_to_file is not available on the remote server; use the returned URL instead.");
  }

  const a = await readAttachable(client, id);
  if (!a.FileName) throw new Error(`Attachment #${id} is a note with no file to download.`);
  const url = a.TempDownloadUri || (await qboDownloadUrl(client, id));

  const lines = [
    `Attachment #${a.Id}: ${a.FileName}${a.Size != null ? ` (${formatBytes(a.Size)})` : ""}`,
    `Temporary download URL (expires shortly): ${url}`,
  ];
  if (!saveToFile) return { content: [{ type: "text", text: lines.join("\n") }] };

  // The URL is a pre-signed link to Intuit's file store: it carries its own
  // authorization, so the QuickBooks token is not sent with it.
  if (!/^https:\/\//i.test(url)) throw new Error("QuickBooks returned a download URL that is not https; refusing to fetch it.");
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status}). The temporary URL may have expired; try again.`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > QBO_MAX_BYTES) {
    throw new Error(`Download is larger than ${formatBytes(QBO_MAX_BYTES)}; refusing to save it.`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > QBO_MAX_BYTES) throw new Error(`Download is larger than ${formatBytes(QBO_MAX_BYTES)}; refusing to save it.`);
  const saved = writeDownloadedFile(a.FileName, bytes);
  lines.push(`Saved ${formatBytes(bytes.length)} to: ${saved}`, "(Temporary file: removed when the server exits.)");
  return { content: [{ type: "text", text: lines.join("\n") }] };
}
