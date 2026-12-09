import { SpoolGridErrorCode, type ApiErrorBody } from "@spoolgrid/protocol";
import type { z } from "zod";

/**
 * Optional secrets (`wrangler secret put ...`). They are deliberately absent
 * from `wrangler.jsonc`, so the generated `Env` does not list them; this type
 * only widens it and never redeclares a generated binding.
 */
export type ControlEnv = Env & {
  /** Enables live Stripe Checkout sessions. Unset => test-mode previews. */
  STRIPE_SECRET_KEY?: string;
  /** Enables AI label synthesis. Unset => deterministic synthesizer. */
  ANTHROPIC_API_KEY?: string;
};

export const MAX_BODY_BYTES = 256 * 1024;

const ERROR_STATUS: Record<SpoolGridErrorCode, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  INVALID_REQUEST: 400,
  IDEMPOTENCY_CONFLICT: 409,
  LOCATION_NOT_FOUND: 404,
  PRINTER_NOT_FOUND: 404,
  NO_ONLINE_PRINTER_FOR_ROLE: 409,
  AGENT_OFFLINE: 409,
  BLOB_NOT_FOUND: 404,
  BLOB_TOKEN_INVALID: 403,
  TRANSCODE_FAILED: 422,
  JOB_NOT_FOUND: 404,
  INVALID_JOB_TRANSITION: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
};

export class HttpError extends Error {
  constructor(
    readonly code: SpoolGridErrorCode,
    message: string,
    readonly details?: unknown,
    readonly status: number = ERROR_STATUS[code],
  ) {
    super(message);
  }
}

/**
 * The shared error-code enum has no generic "not found"/"conflict"/"gone"
 * members, so control-plane resources report them as INVALID_REQUEST with the
 * precise HTTP status and a machine-readable `details.reason`.
 */
export function notFound(what: string, reason: string): HttpError {
  return new HttpError(SpoolGridErrorCode.INVALID_REQUEST, `${what} not found.`, { reason }, 404);
}

export function conflict(message: string, reason: string, status: 409 | 410 = 409): HttpError {
  return new HttpError(SpoolGridErrorCode.INVALID_REQUEST, message, { reason }, status);
}

export function forbidden(message: string): HttpError {
  return new HttpError(SpoolGridErrorCode.FORBIDDEN, message);
}

export function invalid(message: string, details?: unknown): HttpError {
  return new HttpError(SpoolGridErrorCode.INVALID_REQUEST, message, details);
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

export function errorResponse(error: HttpError, requestId: string): Response {
  const body: ApiErrorBody = {
    error: {
      code: error.code,
      message: error.message,
      details: error.details,
      request_id: requestId,
    },
  };
  const headers: Record<string, string> =
    error.status === 401 ? { "WWW-Authenticate": 'Bearer realm="spoolgrid"' } : {};
  return json(body, error.status, headers);
}

/** Reads the raw body, enforcing the size cap on the actual bytes received. */
export async function readText(request: Request, maxBytes = MAX_BODY_BYTES): Promise<string> {
  const declared = Number.parseInt(request.headers.get("Content-Length") ?? "0", 10);
  if (declared > maxBytes) {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Request body is too large.", undefined, 413);
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Request body is too large.", undefined, 413);
  }
  return new TextDecoder().decode(buffer);
}

export async function readJson<S extends z.ZodTypeAny>(
  request: Request,
  schema: S,
): Promise<z.output<S>> {
  const text = await readText(request);
  let raw: unknown;
  try {
    raw = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    throw invalid("Request body must be valid JSON.");
  }
  return parseWith(schema, raw);
}

export function parseWith<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw invalid("Request validation failed.", {
      issues: parsed.error.issues.slice(0, 20).map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }
  return parsed.data as z.output<S>;
}

const encoder = new TextEncoder();

export function toHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function fromHex(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Identical to `sha256Hex` in workers/relay/src/auth.ts (the KV key digest). */
export async function sha256Hex(input: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(input)));
}

export function randomHex(bytes: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function newId(prefix: string): string {
  return `${prefix}_${randomHex(8)}`;
}

export function logJson(
  level: "info" | "warn" | "error",
  message: string,
  fields: Record<string, unknown> = {},
): void {
  const line = JSON.stringify({ level, message, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
