import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { toolDefinitions } from "../../src/tools/definitions.js";
import {
  toolCategory,
  isTruthyFlag,
  disabledCategories,
  isToolEnabled,
  getEnabledToolDefinitions,
  type ToolCategory,
} from "../../src/tools/safety.js";
import { executeTool } from "../../src/tools/index.js";

// The write-safety switches: QBO_DISABLE_WRITE / _UPDATE / _DELETE and
// QBO_READ_ONLY. The pure helpers are tested with an explicit env object; the
// stdio server and executeTool read process.env at call time, so those tests
// set and restore it around each case (tests in one file share module state).

type Annotated = { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };
const defs = toolDefinitions as readonly Annotated[];
const def = (name: string): Annotated => {
  const d = defs.find((t) => t.name === name);
  assert.ok(d, `no definition for ${name}`);
  return d;
};

const FLAG_KEYS = ["QBO_DISABLE_WRITE", "QBO_DISABLE_UPDATE", "QBO_DISABLE_DELETE", "QBO_READ_ONLY"] as const;

describe("toolCategory", () => {
  it("pins the category of representative tools", () => {
    const expected: Record<string, ToolCategory> = {
      get_report: "read",
      query: "read",
      create_bill: "write",
      receive_payment: "write",
      create_transfer: "write",
      edit_invoice: "update",
      delete_entity: "delete",
      qbo_authenticate: "auth",
    };
    for (const [name, category] of Object.entries(expected)) {
      assert.equal(toolCategory(def(name)), category, name);
    }
  });

  it("puts every tool not marked read-only into a non-read category", () => {
    for (const t of defs) {
      const category = toolCategory(t);
      if (t.annotations?.readOnlyHint === true) {
        assert.equal(category, "read", t.name);
      } else {
        assert.notEqual(category, "read", t.name);
      }
    }
  });

  it("matches each current tool's name to its category", () => {
    for (const t of defs) {
      const category = toolCategory(t);
      if (category === "update") assert.match(t.name, /^edit_/, t.name);
      if (category === "delete") assert.match(t.name, /^delete_/, t.name);
      // Any verb may be a write (send_, upload_, ...): the point of failing
      // closed. What a write must not be is a name that reads as something else.
      if (category === "write") assert.doesNotMatch(t.name, /^(get|list|query|edit|delete)_/, t.name);
    }
  });

  it("fails closed: an unknown write verb is a write", () => {
    assert.equal(toolCategory({ name: "send_invoice", annotations: { readOnlyHint: false } }), "write");
    assert.equal(toolCategory({ name: "upload_attachment", annotations: { readOnlyHint: false } }), "write");
    // No annotations at all is not read-only either.
    assert.equal(toolCategory({ name: "get_something" }), "write");
  });

  it("lets the read-only hint win over a write-shaped name", () => {
    assert.equal(toolCategory({ name: "edit_preview", annotations: { readOnlyHint: true } }), "read");
  });
});

describe("flag parsing", () => {
  it("accepts true / 1 / yes in any case, trimmed", () => {
    for (const v of ["true", "TRUE", "True", "1", "yes", "YES", "  yes  ", "\ttrue\n"]) {
      assert.equal(isTruthyFlag(v), true, JSON.stringify(v));
    }
  });

  it("rejects everything else", () => {
    for (const v of [undefined, "", "false", "0", "no", "on", "y", "truee", "2"]) {
      assert.equal(isTruthyFlag(v), false, JSON.stringify(v));
    }
  });

  it("reports the disabled categories per flag", () => {
    assert.deepEqual(disabledCategories({}), []);
    assert.deepEqual(disabledCategories({ QBO_DISABLE_WRITE: "true" }), ["write"]);
    assert.deepEqual(disabledCategories({ QBO_DISABLE_UPDATE: "1" }), ["update"]);
    assert.deepEqual(disabledCategories({ QBO_DISABLE_DELETE: "yes" }), ["delete"]);
    assert.deepEqual(disabledCategories({ QBO_DISABLE_DELETE: "false" }), []);
    assert.deepEqual(disabledCategories({ QBO_READ_ONLY: "true" }), ["write", "update", "delete"]);
  });
});

describe("enabled tool set", () => {
  it("keeps every tool when no flag is set", () => {
    assert.equal(getEnabledToolDefinitions({}).length, toolDefinitions.length);
  });

  it("QBO_READ_ONLY leaves exactly the read tools plus auth", () => {
    const enabled = new Set(getEnabledToolDefinitions({ QBO_READ_ONLY: "true" }).map((t) => t.name));
    const expected = new Set(
      defs.filter((t) => ["read", "auth"].includes(toolCategory(t))).map((t) => t.name)
    );
    assert.deepEqual(enabled, expected);
    assert.ok(enabled.has("qbo_authenticate"));
    assert.ok(enabled.has("get_report"));
    assert.ok(!enabled.has("create_bill"));
    assert.ok(!enabled.has("edit_invoice"));
    assert.ok(!enabled.has("delete_entity"));
  });

  it("each flag removes only its own category", () => {
    const cases: Array<[string, ToolCategory]> = [
      ["QBO_DISABLE_WRITE", "write"],
      ["QBO_DISABLE_UPDATE", "update"],
      ["QBO_DISABLE_DELETE", "delete"],
    ];
    for (const [flag, category] of cases) {
      const env = { [flag]: "true" };
      for (const t of defs) {
        assert.equal(isToolEnabled(t, env), toolCategory(t) !== category, `${flag} ${t.name}`);
      }
    }
  });

  it("accepts a tool name, and treats an unknown name as not enabled", () => {
    assert.equal(isToolEnabled("create_bill", {}), true);
    assert.equal(isToolEnabled("create_bill", { QBO_DISABLE_WRITE: "true" }), false);
    assert.equal(isToolEnabled("get_report", { QBO_READ_ONLY: "true" }), true);
    assert.equal(isToolEnabled("no_such_tool", {}), false);
  });
});

describe("enforcement on the stdio server", () => {
  let snapshot: Record<string, string | undefined> = {};

  beforeEach(() => {
    snapshot = {};
    for (const key of FLAG_KEYS) {
      snapshot[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of FLAG_KEYS) {
      const value = snapshot[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("executeTool refuses a disabled tool before validating or dispatching", async () => {
    process.env.QBO_DISABLE_WRITE = "true";

    // An unknown parameter and no required ones: if the call reached argument
    // validation the reply would be "Invalid arguments", and past that it would
    // need a QuickBooks client. The refusal is what shows it got neither far.
    const result = await executeTool("create_bill", { not_a_real_parameter: "x" });

    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, 'Tool "create_bill" is disabled on this server (QBO_DISABLE_WRITE).');
  });

  it("names QBO_READ_ONLY when that is the flag responsible", async () => {
    process.env.QBO_READ_ONLY = "yes";

    const del = await executeTool("delete_entity", {});
    assert.equal(del.content[0].text, 'Tool "delete_entity" is disabled on this server (QBO_READ_ONLY).');

    const edit = await executeTool("edit_invoice", {});
    assert.equal(edit.content[0].text, 'Tool "edit_invoice" is disabled on this server (QBO_READ_ONLY).');
  });

  it("still lets an enabled tool through to validation", async () => {
    process.env.QBO_READ_ONLY = "true";

    const result = await executeTool("query", { qeury: "SELECT * FROM Account" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Invalid arguments/);
  });

  it("reads the environment at call time, not at import", async () => {
    // The module is already imported by now; .env is loaded after imports in
    // src/index.ts, so a value cached at load would miss this.
    const before = await executeTool("create_bill", { not_a_real_parameter: "x" });
    assert.match(before.content[0].text, /Invalid arguments/);

    process.env.QBO_DISABLE_WRITE = "1";
    const after = await executeTool("create_bill", { not_a_real_parameter: "x" });
    assert.match(after.content[0].text, /is disabled on this server/);
  });

  async function listStdioTools(): Promise<string[]> {
    const { server } = await import("../../src/server.js");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      return tools.map((t) => t.name);
    } finally {
      await client.close();
      await server.close();
    }
  }

  it("tools/list omits disabled tools", async () => {
    process.env.QBO_READ_ONLY = "true";
    const listed = new Set(await listStdioTools());
    const expected = new Set(getEnabledToolDefinitions({ QBO_READ_ONLY: "true" }).map((t) => t.name));
    assert.deepEqual(listed, expected);
    assert.ok(listed.has("qbo_authenticate"));
    assert.ok(!listed.has("create_bill"));
  });

  it("tools/list with only QBO_DISABLE_DELETE drops just delete_entity", async () => {
    process.env.QBO_DISABLE_DELETE = "true";
    const listed = await listStdioTools();
    assert.equal(listed.length, toolDefinitions.length - 1);
    assert.ok(!listed.includes("delete_entity"));
  });

  it("tools/list returns everything again once the flag is cleared", async () => {
    assert.equal((await listStdioTools()).length, toolDefinitions.length);
  });
});
