import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, rmSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type QuickBooks from "node-quickbooks";

import {
  handleUploadAttachment,
  handleGetAttachment,
  handleListAttachments,
  handleEditAttachment,
  handleDownloadAttachment,
  ATTACHMENT_TARGET_TYPES,
} from "../../src/tools/handlers/attachment.js";
import { toolDefinitions } from "../../src/tools/definitions.js";
import { qboUpload } from "../../src/client/rest.js";
import { newAttemptRecord, withWriteTracking } from "../../src/client/write-barrier.js";
import { setOutputMode } from "../../src/utils/output.js";

type Callback<T> = (err: unknown, result: T) => void;
type FetchCall = { url: string; init: RequestInit | undefined };

const ENDPOINT = "https://qbo.example.test/v3/company/";

const INVOICE = {
  Id: "130", SyncToken: "2", DocNumber: "1001", TxnDate: "2026-01-15", TotalAmt: 100,
  CustomerRef: { value: "5", name: "Northwind Trading" },
};
const PURCHASE = {
  Id: "77", SyncToken: "0", TxnDate: "2026-01-10", TotalAmt: 100,
  EntityRef: { value: "9", name: "Acme Supply Co", type: "Vendor" },
};
const STORED_ATTACHABLE = {
  Id: "500",
  SyncToken: "3",
  FileName: "receipt.pdf",
  Size: 2048,
  ContentType: "application/pdf",
  Note: "Original note",
  TempDownloadUri: "https://files.example.test/temp/receipt.pdf?sig=abc",
  AttachableRef: [{ EntityRef: { type: "Invoice", value: "130" }, IncludeOnSend: false }],
  MetaData: { CreateTime: "2026-01-15T10:00:00-08:00", LastUpdatedTime: "2026-01-16T10:00:00-08:00" },
};

function fakeClient(attachable: Record<string, unknown> = STORED_ATTACHABLE) {
  const reads: string[] = [];
  const updates: Record<string, unknown>[] = [];
  const client = {
    endpoint: ENDPOINT,
    realmId: "123",
    token: "test-token",
    minorversion: "75",
    getInvoice: (id: string, cb: Callback<unknown>) => {
      reads.push(`Invoice:${id}`);
      cb(null, structuredClone(INVOICE));
    },
    getPurchase: (id: string, cb: Callback<unknown>) => {
      reads.push(`Purchase:${id}`);
      cb(null, structuredClone(PURCHASE));
    },
    getBill: (id: string, cb: Callback<unknown>) => {
      reads.push(`Bill:${id}`);
      cb({ Fault: { Error: [{ Message: "Object Not Found", code: "610" }], type: "ValidationFault" } }, null);
    },
    getAttachable: (id: string, cb: Callback<unknown>) => {
      reads.push(`Attachable:${id}`);
      cb(null, structuredClone(attachable));
    },
    updateAttachable: (a: Record<string, unknown>, cb: Callback<unknown>) => {
      updates.push(a);
      cb(null, { ...structuredClone(attachable), ...a, SyncToken: "4" });
    },
  } as unknown as QuickBooks;
  return { client, reads, updates };
}

// ── fetch stub ──────────────────────────────────────────────────────────

const realFetch = globalThis.fetch;
let calls: FetchCall[] = [];
let respond: (url: string, init: RequestInit | undefined) => Response;

function uploadOk(): Response {
  return new Response(JSON.stringify({
    AttachableResponse: [{
      Attachable: {
        Id: "600", SyncToken: "0", FileName: "receipt.pdf", Size: 5, ContentType: "application/pdf",
        AttachableRef: [{ EntityRef: { type: "Invoice", value: "130" } }],
      },
    }],
    time: "2026-01-15T10:00:00-08:00",
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  calls = [];
  respond = () => uploadOk();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return respond(url, init);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setOutputMode("stdio");
  delete process.env.QBO_ATTACHMENT_MAX_BYTES;
  delete process.env.QBO_ATTACHMENT_BASE_DIR;
});

// A tmp tree: base/ (allowed), outside/ (not), and a symlink in base pointing out.
let root: string;
before(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "qbo-attach-test-")));
  mkdirSync(path.join(root, "base"));
  mkdirSync(path.join(root, "outside"));
  writeFileSync(path.join(root, "base", "receipt.pdf"), "%PDF-");
  writeFileSync(path.join(root, "outside", "secret.pdf"), "%PDF-");
  writeFileSync(path.join(root, "base", "big.pdf"), "x".repeat(11));
  writeFileSync(path.join(root, "base", "tool.exe"), "MZ");
  symlinkSync(path.join(root, "outside", "secret.pdf"), path.join(root, "base", "link.pdf"));
});
after(() => rmSync(root, { recursive: true, force: true }));

const PDF_B64 = Buffer.from("%PDF-").toString("base64");
const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join("\n");

async function uploadParts(call: FetchCall) {
  const form = call.init!.body as FormData;
  assert.ok(form instanceof FormData, "body is multipart FormData");
  const meta = form.get("file_metadata_01") as File;
  const file = form.get("file_content_01") as File;
  return {
    keys: [...form.keys()],
    metaType: meta.type,
    metaName: meta.name,
    metadata: JSON.parse(await meta.text()),
    fileName: file.name,
    fileType: file.type,
    fileText: await file.text(),
  };
}

// ── upload_attachment ───────────────────────────────────────────────────

describe("upload_attachment", () => {
  it("previews by default: reads the target, never uploads", async () => {
    const { client, reads } = fakeClient();
    const out = text(await handleUploadAttachment(client, {
      entity_type: "invoice", entity_id: "130", content_base64: PDF_B64, file_name: "receipt.pdf", note: "January",
    }));
    assert.match(out, /DRAFT - Attachment Upload Preview/);
    assert.match(out, /File: receipt\.pdf/);
    assert.match(out, /Size: 5 bytes/);
    assert.match(out, /Content type: application\/pdf/);
    assert.match(out, /Note: January/);
    assert.match(out, /Invoice #130 — Northwind Trading/);
    assert.match(out, /Total: \$100\.00/);
    assert.deepEqual(reads, ["Invoice:130"]);
    assert.equal(calls.length, 0);
  });

  it("sends metadata and file in one multipart POST to /upload", async () => {
    const { client } = fakeClient();
    const out = text(await handleUploadAttachment(client, {
      entity_type: "invoice", entity_id: "130", content_base64: PDF_B64, file_name: "receipt.pdf",
      note: "January", include_on_send: true, draft: false,
    }));

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.url, `${ENDPOINT}123/upload?minorversion=75`);
    assert.equal(call.init!.method, "POST");
    const headers = call.init!.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer test-token");
    assert.equal(headers["Content-Type"], undefined, "fetch sets the multipart boundary itself");

    const parts = await uploadParts(call);
    assert.deepEqual(parts.keys, ["file_metadata_01", "file_content_01"]);
    assert.equal(parts.metaType, "application/json");
    assert.equal(parts.metaName, "attachment.json");
    assert.deepEqual(parts.metadata, {
      AttachableRef: [{ EntityRef: { type: "Invoice", value: "130" }, IncludeOnSend: true }],
      FileName: "receipt.pdf",
      ContentType: "application/pdf",
      Note: "January",
    });
    assert.equal(parts.fileName, "receipt.pdf");
    assert.equal(parts.fileType, "application/pdf");
    assert.equal(parts.fileText, "%PDF-");
    assert.match(out, /Attachment Uploaded!/);
    assert.match(out, /Attachment #600/);
  });

  it("maps our snake_case and QBO's own names to the QBO entity", async () => {
    for (const entity_type of ["expense", "Purchase", "PURCHASE"]) {
      const { client, reads } = fakeClient();
      await handleUploadAttachment(client, {
        entity_type, entity_id: "77", content_base64: PDF_B64, file_name: "r.png", draft: false,
      });
      assert.deepEqual(reads, ["Purchase:77"]);
      const { metadata, fileType } = await uploadParts(calls.at(-1)!);
      assert.deepEqual(metadata.AttachableRef, [{ EntityRef: { type: "Purchase", value: "77" } }]);
      assert.equal(metadata.ContentType, "image/png");
      assert.equal(fileType, "image/png");
    }
  });

  it("rejects an unknown entity_type and a non-numeric id before any call", async () => {
    const { client, reads } = fakeClient();
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "account", entity_id: "1", content_base64: PDF_B64, file_name: "a.pdf" }),
      /Invalid entity_type "account"/
    );
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "1' or 1=1", content_base64: PDF_B64, file_name: "a.pdf" }),
      /entity_id must be a QuickBooks Id/
    );
    assert.equal(reads.length, 0);
  });

  it("surfaces a missing target without uploading", async () => {
    const { client } = fakeClient();
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "bill", entity_id: "9", content_base64: PDF_B64, file_name: "a.pdf", draft: false }),
      (e: unknown) => (e as { Fault?: unknown }).Fault !== undefined
    );
    assert.equal(calls.length, 0);
  });

  it("refuses unsupported or missing extensions", async () => {
    const { client, reads } = fakeClient();
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", content_base64: PDF_B64, file_name: "run.exe" }),
      /Unsupported file type "\.exe"/
    );
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", content_base64: PDF_B64, file_name: "README" }),
      /Unsupported file type "\(no extension\)"/
    );
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", file_path: path.join(root, "base", "tool.exe") }),
      /Unsupported file type "\.exe"/
    );
    assert.equal(reads.length, 0);
  });

  it("refuses file names carrying directories or header-breaking characters", async () => {
    const { client } = fakeClient();
    for (const file_name of ["../x.pdf", "a\\b.pdf", "a\r\nb.pdf"]) {
      await assert.rejects(
        handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", content_base64: PDF_B64, file_name }),
        /plain file name/
      );
    }
  });

  it("requires exactly one source, and file_name with content_base64", async () => {
    const { client } = fakeClient();
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130" }),
      /exactly one of file_path or content_base64/
    );
    await assert.rejects(
      handleUploadAttachment(client, {
        entity_type: "invoice", entity_id: "130", content_base64: PDF_B64, file_name: "a.pdf",
        file_path: path.join(root, "base", "receipt.pdf"),
      }),
      /exactly one of file_path or content_base64/
    );
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", content_base64: PDF_B64 }),
      /file_name is required/
    );
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", content_base64: "not base64!", file_name: "a.pdf" }),
      /not valid base64/
    );
  });

  it("uploads a local file_path in stdio mode, naming it after the file", async () => {
    const { client } = fakeClient();
    const draft = text(await handleUploadAttachment(client, {
      entity_type: "invoice", entity_id: "130", file_path: path.join(root, "base", "receipt.pdf"),
    }));
    assert.match(draft, new RegExp(`Source: ${path.join(root, "base", "receipt.pdf").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.equal(calls.length, 0);

    await handleUploadAttachment(client, {
      entity_type: "invoice", entity_id: "130", file_path: path.join(root, "base", "receipt.pdf"), draft: false,
    });
    const parts = await uploadParts(calls[0]);
    assert.equal(parts.fileName, "receipt.pdf");
    assert.equal(parts.metadata.FileName, "receipt.pdf");
    assert.equal(parts.fileText, "%PDF-");
  });

  it("refuses file_path over HTTP and asks for content_base64", async () => {
    setOutputMode("http");
    const { client, reads } = fakeClient();
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", file_path: path.join(root, "base", "receipt.pdf"), draft: false }),
      /file_path is not available on the remote server/
    );
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130" }),
      /Provide content_base64 and file_name/
    );
    assert.equal(reads.length, 0);
    assert.equal(calls.length, 0);

    // content_base64 still works remotely.
    await handleUploadAttachment(client, {
      entity_type: "invoice", entity_id: "130", content_base64: PDF_B64, file_name: "receipt.pdf", draft: false,
    });
    assert.equal(calls.length, 1);
  });

  it("refuses relative paths", async () => {
    const { client } = fakeClient();
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", file_path: "receipt.pdf" }),
      /absolute path/
    );
  });

  describe("QBO_ATTACHMENT_BASE_DIR", () => {
    it("accepts a file inside the base", async () => {
      process.env.QBO_ATTACHMENT_BASE_DIR = path.join(root, "base");
      const { client } = fakeClient();
      const out = text(await handleUploadAttachment(client, {
        entity_type: "invoice", entity_id: "130", file_path: path.join(root, "base", "receipt.pdf"),
      }));
      assert.match(out, /DRAFT/);
    });

    it("refuses a file outside the base, directly or through ..", async () => {
      process.env.QBO_ATTACHMENT_BASE_DIR = path.join(root, "base");
      const { client, reads } = fakeClient();
      for (const file_path of [
        path.join(root, "outside", "secret.pdf"),
        `${path.join(root, "base")}/../outside/secret.pdf`,
      ]) {
        await assert.rejects(
          handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", file_path }),
          /resolves outside QBO_ATTACHMENT_BASE_DIR/
        );
      }
      assert.equal(reads.length, 0);
    });

    it("refuses a symlink inside the base that points out of it", async () => {
      process.env.QBO_ATTACHMENT_BASE_DIR = path.join(root, "base");
      const { client } = fakeClient();
      await assert.rejects(
        handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", file_path: path.join(root, "base", "link.pdf"), draft: false }),
        /resolves outside QBO_ATTACHMENT_BASE_DIR/
      );
      assert.equal(calls.length, 0);
    });

    it("refuses everything when the base does not exist", async () => {
      process.env.QBO_ATTACHMENT_BASE_DIR = path.join(root, "missing");
      const { client } = fakeClient();
      await assert.rejects(
        handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", file_path: path.join(root, "base", "receipt.pdf") }),
        /does not exist/
      );
    });
  });

  describe("size cap", () => {
    it("refuses base64 content over QBO_ATTACHMENT_MAX_BYTES before decoding", async () => {
      process.env.QBO_ATTACHMENT_MAX_BYTES = "10";
      const { client, reads } = fakeClient();
      await assert.rejects(
        handleUploadAttachment(client, {
          entity_type: "invoice", entity_id: "130", content_base64: Buffer.from("x".repeat(11)).toString("base64"), file_name: "a.txt",
        }),
        /too large: 11 bytes exceeds the 10 bytes limit/
      );
      assert.equal(reads.length, 0);
      // Exactly at the cap is fine.
      await handleUploadAttachment(client, {
        entity_type: "invoice", entity_id: "130", content_base64: Buffer.from("x".repeat(10)).toString("base64"), file_name: "a.txt",
      });
    });

    it("refuses a file_path over the cap", async () => {
      process.env.QBO_ATTACHMENT_MAX_BYTES = "10";
      const { client } = fakeClient();
      await assert.rejects(
        handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", file_path: path.join(root, "base", "big.pdf") }),
        /too large: 11 bytes/
      );
    });

    it("ignores a malformed override and keeps the 25 MB default", async () => {
      process.env.QBO_ATTACHMENT_MAX_BYTES = "lots";
      const { client } = fakeClient();
      const out = text(await handleUploadAttachment(client, {
        entity_type: "invoice", entity_id: "130", file_path: path.join(root, "base", "big.pdf"),
      }));
      assert.match(out, /Size: 11 bytes/);
    });
  });

  it("rejects a per-file Fault inside a 200 response in Fault shape", async () => {
    respond = () => new Response(JSON.stringify({
      AttachableResponse: [{ Fault: { Error: [{ Message: "Invalid file type", code: "6000" }], type: "ValidationFault" } }],
    }), { status: 200 });
    const { client } = fakeClient();
    await assert.rejects(
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", content_base64: PDF_B64, file_name: "a.pdf", draft: false }),
      (e: unknown) => (e as { Fault: { Error: Array<{ code: string }> } }).Fault.Error[0].code === "6000"
    );
  });

  it("arms the write barrier for the upload but not for a draft", async () => {
    const { client } = fakeClient();
    const draftRecord = newAttemptRecord();
    await withWriteTracking(draftRecord, () =>
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", content_base64: PDF_B64, file_name: "a.pdf" })
    );
    assert.equal(draftRecord.writeIssued, false);

    const record = newAttemptRecord();
    await withWriteTracking(record, () =>
      handleUploadAttachment(client, { entity_type: "invoice", entity_id: "130", content_base64: PDF_B64, file_name: "a.pdf", draft: false })
    );
    assert.equal(record.writeIssued, true);
  });
});

describe("qboUpload", () => {
  it("marks the write before the request, even when it then fails auth", async () => {
    respond = () => new Response("<html>unauthorized</html>", { status: 401 });
    const { client } = fakeClient();
    const record = newAttemptRecord();
    await assert.rejects(
      withWriteTracking(record, () => qboUpload(client, new FormData())),
      (e: unknown) => (e as { Fault?: { type?: string } }).Fault?.type === "AUTHENTICATION"
    );
    assert.equal(record.writeIssued, true);
  });

  it("passes a Fault body through as-is", async () => {
    const fault = { Fault: { Error: [{ Message: "message=AuthenticationFailed", code: "3200" }], type: "AUTHENTICATION" } };
    respond = () => new Response(JSON.stringify(fault), { status: 401 });
    const { client } = fakeClient();
    await assert.rejects(qboUpload(client, new FormData()), (e: unknown) => {
      assert.deepEqual(e, fault);
      return true;
    });
  });
});

// ── get / list ──────────────────────────────────────────────────────────

describe("get_attachment", () => {
  it("summarises the attachment and includes the temporary download URL", async () => {
    setOutputMode("http");
    const { client } = fakeClient();
    const out = text(await handleGetAttachment(client, { id: "500" }));
    assert.match(out, /File: receipt\.pdf/);
    assert.match(out, /Size: 2\.0 KB \(2048 bytes\)/);
    assert.match(out, /Note: Original note/);
    assert.match(out, /Invoice #130/);
    assert.match(out, /Created: 2026-01-15/);
    assert.match(out, /Temporary download URL \(expires shortly\): https:\/\/files\.example\.test/);
  });
});

describe("list_attachments", () => {
  const row = (id: string) => ({ ...STORED_ATTACHABLE, Id: id });
  const queryOf = (url: string) => new URL(url).searchParams.get("query");

  it("queries attachments linked to one record", async () => {
    respond = () => new Response(JSON.stringify({ QueryResponse: { Attachable: [row("500")] } }), { status: 200 });
    setOutputMode("http");
    const { client } = fakeClient();
    const out = text(await handleListAttachments(client, { entity_type: "expense", entity_id: "77" }));
    assert.equal(
      queryOf(calls[0].url),
      "SELECT * FROM Attachable WHERE AttachableRef.EntityRef.Type = 'purchase' AND AttachableRef.EntityRef.value = '77' STARTPOSITION 1 MAXRESULTS 51"
    );
    assert.match(out, /Attachments on Purchase #77: 1/);
    assert.match(out, /#500 receipt\.pdf/);
    assert.doesNotMatch(out, /More attachments exist/);
  });

  it("searches by file name, escaping quotes", async () => {
    respond = () => new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
    const { client } = fakeClient();
    await handleListAttachments(client, { file_name: "o'brien.pdf" });
    assert.equal(
      queryOf(calls[0].url),
      "SELECT * FROM Attachable WHERE FileName = 'o\\'brien.pdf' STARTPOSITION 1 MAXRESULTS 1001"
    );
  });

  it("pages with an offset hint when more rows exist", async () => {
    respond = () => new Response(JSON.stringify({ QueryResponse: { Attachable: [row("1"), row("2"), row("3")] } }), { status: 200 });
    setOutputMode("http");
    const { client } = fakeClient();
    const result = await handleListAttachments(client, { entity_type: "invoice", entity_id: "130", limit: 2, offset: 4 });
    assert.match(queryOf(calls[0].url)!, /STARTPOSITION 5 MAXRESULTS 3$/);
    const out = text(result);
    assert.match(out, /offset=6/);
    const data = JSON.parse(result.content[1].text);
    assert.equal(data.attachments.length, 2);
    assert.deepEqual(data.pagination, { offset: 4, limit: 2, nextOffset: 6 });
  });

  it("needs a record or a file name, and both halves of the record", async () => {
    const { client } = fakeClient();
    await assert.rejects(handleListAttachments(client, {}), /Give entity_type and entity_id/);
    await assert.rejects(handleListAttachments(client, { entity_type: "invoice" }), /go together/);
    await assert.rejects(handleListAttachments(client, { file_name: "a.pdf", limit: 0 }), /limit must be an integer/);
    assert.equal(calls.length, 0);
  });
});

// ── edit_attachment ─────────────────────────────────────────────────────

describe("edit_attachment", () => {
  it("previews a note change without writing", async () => {
    const { client, updates } = fakeClient();
    const out = text(await handleEditAttachment(client, { id: "500", note: "Corrected" }));
    assert.match(out, /DRAFT - Attachment Edit Preview/);
    assert.match(out, /Before:\n  Note: Original note\nAfter:\n  Note: Corrected/);
    assert.equal(updates.length, 0);
  });

  it("sends a sparse update with the fresh SyncToken and only the note", async () => {
    const { client, updates } = fakeClient();
    const out = text(await handleEditAttachment(client, { id: "500", note: "Corrected", draft: false }));
    assert.deepEqual(updates, [{ Id: "500", SyncToken: "3", sparse: true, Note: "Corrected" }]);
    assert.match(out, /updated successfully/);
    assert.match(out, /New SyncToken: 4/);
  });

  it("keeps existing links when adding one, and checks the new target exists", async () => {
    const { client, updates, reads } = fakeClient();
    await handleEditAttachment(client, {
      id: "500", link_to: { entity_type: "expense", entity_id: "77" }, include_on_send: true, draft: false,
    });
    assert.ok(reads.includes("Purchase:77"));
    assert.deepEqual(updates, [{
      Id: "500", SyncToken: "3", sparse: true,
      AttachableRef: [
        { EntityRef: { type: "Invoice", value: "130" }, IncludeOnSend: true },
        { EntityRef: { type: "Purchase", value: "77" }, IncludeOnSend: true },
      ],
    }]);
  });

  it("refuses a duplicate link and an empty edit", async () => {
    const { client, updates } = fakeClient();
    await assert.rejects(
      handleEditAttachment(client, { id: "500", link_to: { entity_type: "invoice", entity_id: "130" }, draft: false }),
      /already linked to Invoice #130/
    );
    await assert.rejects(handleEditAttachment(client, { id: "500" }), /Nothing to change/);
    assert.equal(updates.length, 0);
  });

  it("arms the write barrier only on commit", async () => {
    const { client } = fakeClient();
    const record = newAttemptRecord();
    await withWriteTracking(record, () => handleEditAttachment(client, { id: "500", note: "x" }));
    assert.equal(record.writeIssued, false);
    await withWriteTracking(record, () => handleEditAttachment(client, { id: "500", note: "x", draft: false }));
    assert.equal(record.writeIssued, true);
  });
});

// ── download_attachment ─────────────────────────────────────────────────

describe("download_attachment", () => {
  it("returns the temporary URL without fetching it", async () => {
    const { client } = fakeClient();
    const out = text(await handleDownloadAttachment(client, { id: "500" }));
    assert.match(out, /https:\/\/files\.example\.test\/temp\/receipt\.pdf\?sig=abc/);
    assert.equal(calls.length, 0);
  });

  it("falls back to /download/{id} when the read carries no URL", async () => {
    respond = () => new Response("https://files.example.test/temp/other.pdf?sig=def", { status: 200, headers: { "Content-Type": "text/plain" } });
    const { client } = fakeClient({ ...STORED_ATTACHABLE, TempDownloadUri: undefined });
    const out = text(await handleDownloadAttachment(client, { id: "500" }));
    assert.equal(calls[0].url, `${ENDPOINT}123/download/500?minorversion=75`);
    assert.match(out, /other\.pdf\?sig=def/);
  });

  it("saves to a temp file in stdio mode, without sending the QBO token to the file store", async () => {
    respond = () => new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 });
    const { client } = fakeClient();
    const out = text(await handleDownloadAttachment(client, { id: "500", save_to_file: true }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, STORED_ATTACHABLE.TempDownloadUri);
    assert.equal(calls[0].init, undefined, "no headers, so no Authorization");
    const saved = /Saved 4 bytes to: (.+)/.exec(out)![1];
    assert.ok(saved.endsWith("-receipt.pdf"));
    assert.equal(readFileSync(saved, "latin1"), "%PDF");
  });

  it("refuses save_to_file over HTTP", async () => {
    setOutputMode("http");
    const { client, reads } = fakeClient();
    await assert.rejects(handleDownloadAttachment(client, { id: "500", save_to_file: true }), /not available on the remote server/);
    assert.equal(reads.length, 0);
  });

  it("refuses a note-only attachable", async () => {
    const { client } = fakeClient({ ...STORED_ATTACHABLE, FileName: undefined, TempDownloadUri: undefined });
    await assert.rejects(handleDownloadAttachment(client, { id: "500" }), /no file to download/);
  });
});

describe("attachment tool schemas", () => {
  it("advertise exactly the entity types the handlers accept", () => {
    const enums = (name: string) => {
      const props = (toolDefinitions.find((t) => t.name === name)!.inputSchema as { properties: Record<string, any> }).properties;
      return props.entity_type?.enum ?? props.link_to.properties.entity_type.enum;
    };
    for (const name of ["upload_attachment", "list_attachments", "edit_attachment"]) {
      assert.deepEqual(enums(name), ATTACHMENT_TARGET_TYPES, name);
    }
  });
});
