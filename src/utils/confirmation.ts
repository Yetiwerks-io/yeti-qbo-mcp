// Signed, single-use confirmation tokens for destructive tools.
//
// A destructive call is split in two: the first returns a preview and a token,
// the second must present that token. The token binds the exact operation that
// was previewed — entity type, id, action, the record's SyncToken at preview
// time and the company it lives in — so it cannot be spent on a different
// record, a different action, or a record that changed after the user saw it.
//
// Format: base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload part)).
//
// The key is QBO_CONFIRM_SECRET when set, otherwise a random key generated once
// per process. The random key is fine for a long-lived stdio server, but a
// token issued by one Lambda container is unverifiable in another, so HTTP
// deployments that may serve the two calls from different containers should set
// QBO_CONFIRM_SECRET.
//
// Replay protection is layered. Each token carries a nonce that is remembered
// (per process) once spent; that is belt and braces only, because the memory is
// per container. What actually stops a replay is the SyncToken binding: a void
// or deactivate advances the record's SyncToken and a delete removes the record,
// so a second presentation of the same token no longer matches anything.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type ConfirmAction = "void" | "delete" | "deactivate";

export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

/** The operation a token authorizes. */
export interface ConfirmationTarget {
  entityType: string;
  id: string;
  action: ConfirmAction;
  syncToken: string;
  /** Company (realm) the record belongs to; "" when unknown. */
  realmId?: string;
}

export interface IssuedConfirmation {
  token: string;
  /** Epoch milliseconds after which the token is refused. */
  expiresAt: number;
}

export type ConfirmationVerdict =
  | { ok: true }
  | {
      ok: false;
      reason: "invalid" | "wrong_target" | "expired" | "used" | "changed";
      /** Human-readable explanation, safe to show the caller. */
      message: string;
    };

interface Payload {
  v: 1;
  entity_type: string;
  id: string;
  action: ConfirmAction;
  syncToken: string;
  realm: string;
  exp: number;
  nonce: string;
}

let processKey: Buffer | null = null;
// nonce -> expiry (epoch ms). Pruned on every issue/verify.
const usedNonces = new Map<string, number>();

function signingKey(): Buffer {
  const secret = process.env.QBO_CONFIRM_SECRET;
  if (secret && secret.length > 0) return Buffer.from(secret, "utf8");
  if (!processKey) processKey = randomBytes(32);
  return processKey;
}

function sign(payloadPart: string): Buffer {
  return createHmac("sha256", signingKey()).update(payloadPart).digest();
}

function pruneUsed(now: number): void {
  for (const [nonce, exp] of usedNonces) {
    if (exp < now) usedNonces.delete(nonce);
  }
}

/** Issue a token authorizing exactly `target`, valid for CONFIRMATION_TTL_MS. */
export function issueConfirmationToken(target: ConfirmationTarget, now: number = Date.now()): IssuedConfirmation {
  pruneUsed(now);
  const expiresAt = now + CONFIRMATION_TTL_MS;
  const payload: Payload = {
    v: 1,
    entity_type: target.entityType,
    id: target.id,
    action: target.action,
    syncToken: target.syncToken,
    realm: target.realmId ?? "",
    exp: expiresAt,
    nonce: randomBytes(12).toString("base64url"),
  };
  const payloadPart = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigPart = sign(payloadPart).toString("base64url");
  return { token: `${payloadPart}.${sigPart}`, expiresAt };
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Decode and authenticate a token. Never throws: anything malformed is null. */
function decode(token: unknown): Payload | null {
  if (typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length !== 2) return null;
  const [payloadPart, sigPart] = parts;
  if (!BASE64URL.test(payloadPart) || !BASE64URL.test(sigPart)) return null;

  const expected = sign(payloadPart);
  const given = Buffer.from(sigPart, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  // base64url's last character carries unused padding bits, so several spellings
  // decode to the same bytes. Accept only the canonical one: a token is either
  // exactly what was issued or it is refused.
  if (given.toString("base64url") !== sigPart) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const p = parsed as Record<string, unknown>;
  if (
    p.v !== 1 ||
    typeof p.entity_type !== "string" ||
    typeof p.id !== "string" ||
    typeof p.action !== "string" ||
    typeof p.syncToken !== "string" ||
    typeof p.realm !== "string" ||
    typeof p.exp !== "number" ||
    typeof p.nonce !== "string"
  ) {
    return null;
  }
  return p as unknown as Payload;
}

/**
 * Check `token` against the operation about to run. On success the token is
 * spent (its nonce is remembered until it would have expired anyway), so call
 * this immediately before performing the write.
 */
export function verifyConfirmationToken(
  token: unknown,
  target: ConfirmationTarget,
  now: number = Date.now()
): ConfirmationVerdict {
  pruneUsed(now);
  const p = decode(token);
  if (!p) {
    return {
      ok: false,
      reason: "invalid",
      message: "The confirmation_token is not valid (malformed, altered, or signed by a different server key).",
    };
  }

  const mismatches: string[] = [];
  if (p.entity_type !== target.entityType) mismatches.push(`entity_type "${p.entity_type}"`);
  if (p.id !== target.id) mismatches.push(`id "${p.id}"`);
  if (p.action !== target.action) mismatches.push(`action "${p.action}"`);
  if (p.realm !== (target.realmId ?? "")) mismatches.push("a different company");
  if (mismatches.length > 0) {
    return {
      ok: false,
      reason: "wrong_target",
      message: `The confirmation_token was issued for ${mismatches.join(", ")}, not for this request.`,
    };
  }

  if (now > p.exp) {
    return {
      ok: false,
      reason: "expired",
      message: `The confirmation_token expired at ${new Date(p.exp).toISOString()}.`,
    };
  }

  if (usedNonces.has(p.nonce)) {
    return { ok: false, reason: "used", message: "The confirmation_token has already been used." };
  }

  if (p.syncToken !== target.syncToken) {
    return {
      ok: false,
      reason: "changed",
      message: `The record changed after the preview (SyncToken ${p.syncToken} → ${target.syncToken}); the user has not seen its current state.`,
    };
  }

  usedNonces.set(p.nonce, p.exp);
  return { ok: true };
}

/** Test hook: forget spent nonces and discard the per-process random key. */
export function resetConfirmationState(): void {
  usedNonces.clear();
  processKey = null;
}
