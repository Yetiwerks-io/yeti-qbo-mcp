// Write-safety switches: environment flags that take whole categories of tools
// off the server.
//
// The category is derived from each tool's MCP annotations rather than from a
// list of name prefixes, and it fails closed: anything that is not marked
// read-only is a write unless it is specifically recognised as an update, a
// delete or the local auth flow. A future write tool with a verb nobody thought
// of (send_, upload_, void_ ...) is therefore switched off by QBO_DISABLE_WRITE
// automatically instead of being silently left on.
//
// Everything here takes the environment as a parameter and reads it at call
// time. src/index.ts loads `.env` with dotenv *after* the hoisted ESM imports
// have run, so a value computed at module load would ignore flags set in .env.

import { toolDefinitions } from "./definitions.js";

export type ToolCategory = "read" | "write" | "update" | "delete" | "auth";

/** The categories a flag can switch off. Reads and auth are always on. */
export type DisableableCategory = "write" | "update" | "delete";

type Env = Record<string, string | undefined>;

interface CategorizableTool {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

/** Per-category flag. QBO_READ_ONLY switches off all three. */
export const CATEGORY_FLAGS: Record<DisableableCategory, string> = {
  write: "QBO_DISABLE_WRITE",
  update: "QBO_DISABLE_UPDATE",
  delete: "QBO_DISABLE_DELETE",
};

export const READ_ONLY_FLAG = "QBO_READ_ONLY";

const DISABLEABLE: DisableableCategory[] = ["write", "update", "delete"];

/**
 * Classify a tool. Order matters: read-only first (so a read is never caught by
 * a name rule), then the auth tool by name, then destructive, then edit_, and
 * everything left over is a write.
 */
export function toolCategory(def: CategorizableTool): ToolCategory {
  if (def.annotations?.readOnlyHint === true) return "read";
  if (def.name === "qbo_authenticate") return "auth";
  if (def.annotations?.destructiveHint === true) return "delete";
  if (def.name.startsWith("edit_")) return "update";
  return "write";
}

/** "true", "1" or "yes", case-insensitive and trimmed. Anything else is off. */
export function isTruthyFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ["true", "1", "yes"].includes(value.trim().toLowerCase());
}

/** The flags currently switching a category off (empty when it is on). */
export function disablingFlags(category: ToolCategory, env: Env = process.env): string[] {
  if (category === "read" || category === "auth") return [];
  const flags: string[] = [];
  if (isTruthyFlag(env[CATEGORY_FLAGS[category]])) flags.push(CATEGORY_FLAGS[category]);
  if (isTruthyFlag(env[READ_ONLY_FLAG])) flags.push(READ_ONLY_FLAG);
  return flags;
}

/** Categories switched off by the environment, in a fixed order. */
export function disabledCategories(env: Env = process.env): DisableableCategory[] {
  return DISABLEABLE.filter((c) => disablingFlags(c, env).length > 0);
}

function findDefinition(name: string): CategorizableTool | undefined {
  return (toolDefinitions as readonly CategorizableTool[]).find((t) => t.name === name);
}

/**
 * Whether a tool is on. Given a name that matches no definition, answers false:
 * a tool this module cannot classify is not one it vouches for.
 */
export function isToolEnabled(tool: CategorizableTool | string, env: Env = process.env): boolean {
  const def = typeof tool === "string" ? findDefinition(tool) : tool;
  if (!def) return false;
  return disablingFlags(toolCategory(def), env).length === 0;
}

/** The refusal reason for a disabled tool, or undefined if it is enabled. */
export function disabledReason(name: string, env: Env = process.env): string | undefined {
  const def = findDefinition(name);
  if (!def) return undefined;
  const flags = disablingFlags(toolCategory(def), env);
  if (flags.length === 0) return undefined;
  return `Tool "${name}" is disabled on this server (${flags.join(", ")}).`;
}

/** The tool definitions left on by the environment. */
export function getEnabledToolDefinitions(env: Env = process.env): typeof toolDefinitions {
  return toolDefinitions.filter((t) => isToolEnabled(t as CategorizableTool, env)) as typeof toolDefinitions;
}
