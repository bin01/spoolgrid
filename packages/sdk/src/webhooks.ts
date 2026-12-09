/**
 * Webhook signature helpers (Web Crypto only — Node 22+, Workers, Bun, Deno, browsers).
 *
 * Header: `SpoolGrid-Signature: t=<unix_seconds>,v1=<hex hmac>[,v1=<hex hmac>]`
 * Signed payload: `${t}.${rawBody}` with HMAC-SHA256 and the endpoint's signing secret.
 * Multiple `v1` entries may be present while a secret is being rotated.
 *
 * For simple integrations a bare `sha256=<hex>` (or plain `<hex>`) header computed over
 * the raw body alone is also accepted; it carries no timestamp, so prefer `t=…,v1=…`.
 */

export const WEBHOOK_SIGNATURE_HEADER = "SpoolGrid-Signature";
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

export interface VerifyWebhookOptions {
  /** Max accepted age (and future skew) of `t=` in seconds. Default 300. `0` disables the check. */
  toleranceSeconds?: number;
  /** Clock override for tests. */
  nowMs?: number;
}

type RawBody = string | ArrayBuffer | Uint8Array;

const encoder = new TextEncoder();

function toBytes(body: RawBody): Uint8Array {
  if (typeof body === "string") return encoder.encode(body);
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(body);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

interface ParsedHeader {
  timestamp?: number;
  signatures: Uint8Array[];
}

function parseHeader(header: string): ParsedHeader | null {
  const trimmed = header.trim();
  if (trimmed.includes("=") && /(^|,)\s*(t|v1)=/.test(trimmed)) {
    let timestamp: number | undefined;
    const signatures: Uint8Array[] = [];
    for (const part of trimmed.split(",")) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (key === "t") {
        if (!/^\d+$/.test(value)) return null;
        timestamp = Number(value);
      } else if (key === "v1") {
        const sig = hexToBytes(value);
        if (sig) signatures.push(sig);
      }
    }
    if (timestamp === undefined || signatures.length === 0) return null;
    return { timestamp, signatures };
  }
  const bare = hexToBytes(trimmed.replace(/^sha256=/i, ""));
  return bare ? { signatures: [bare] } : null;
}

/**
 * Verifies a SpoolGrid webhook signature in constant time (via `crypto.subtle.verify`).
 *
 * Always pass the *raw* request body exactly as received — never a re-serialized JSON object.
 * Returns `false` (never throws) for missing, malformed, stale or mismatched signatures.
 */
export async function verifyWebhookSignature(
  rawBody: RawBody,
  signatureHeader: string | null | undefined,
  secret: string,
  options: VerifyWebhookOptions = {},
): Promise<boolean> {
  if (!signatureHeader || !secret) return false;
  const parsed = parseHeader(signatureHeader);
  if (!parsed) return false;

  const tolerance = options.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  if (parsed.timestamp !== undefined && tolerance > 0) {
    const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
    if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) return false;
  }

  const body = toBytes(rawBody);
  const signed = parsed.timestamp === undefined ? body : concat(encoder.encode(`${parsed.timestamp}.`), body);
  const key = await hmacKey(secret, "verify");

  // Check every candidate (no early exit) so timing doesn't reveal which one matched.
  let ok = false;
  for (const signature of parsed.signatures) {
    if (signature.byteLength !== 32) continue;
    const match = await crypto.subtle.verify("HMAC", key, signature as Uint8Array<ArrayBuffer>, signed as Uint8Array<ArrayBuffer>);
    ok = ok || match;
  }
  return ok;
}

/** Produces a `t=…,v1=…` header value. Useful for tests and for local webhook replay tools. */
export async function signWebhookPayload(rawBody: RawBody, secret: string, timestampSeconds = Math.floor(Date.now() / 1000)): Promise<string> {
  const key = await hmacKey(secret, "sign");
  const signed = concat(encoder.encode(`${timestampSeconds}.`), toBytes(rawBody));
  const mac = await crypto.subtle.sign("HMAC", key, signed as Uint8Array<ArrayBuffer>);
  return `t=${timestampSeconds},v1=${bytesToHex(mac)}`;
}
