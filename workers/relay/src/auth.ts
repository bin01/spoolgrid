import { z } from "zod";

export interface AuthContext {
  orgId: string;
  keyId: string;
  mode: "dev" | "live";
}

export const DEV_API_KEY = "sg_dev_local_key";
export const BLOB_TOKEN_TTL_MS = 15 * 60_000;

const AUTH_CACHE_TTL_MS = 60_000;
const AUTH_CACHE_MAX_ENTRIES = 1000;

const ApiKeyRecordSchema = z.object({
  orgId: z.string().min(1),
  keyId: z.string().min(1),
  active: z.boolean(),
});

const encoder = new TextEncoder();
const authCache = new Map<string, { auth: AuthContext; expiresAtMs: number }>();
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

function toHex(buffer: ArrayBuffer): string {
  let out = "";
  for (const byte of new Uint8Array(buffer)) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function sha256Hex(
  input: string | ArrayBuffer | Uint8Array,
): Promise<string> {
  const data = typeof input === "string" ? encoder.encode(input) : input;
  return toHex(await crypto.subtle.digest("SHA-256", data));
}

/** Compares two secrets in constant time by comparing their SHA-256 digests. */
async function secretsEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

/**
 * Extracts the API key from `Authorization: Bearer <key>` or PrintNode-style
 * `Authorization: Basic base64(<key>:)`. WebSocket upgrades may instead pass
 * `?api_key=` because browsers and Link-OS printers cannot set headers.
 */
export function extractApiKey(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (header) {
    const [scheme, ...rest] = header.trim().split(/\s+/);
    const value = rest.join(" ");
    if (scheme?.toLowerCase() === "bearer" && value) {
      return value;
    }
    if (scheme?.toLowerCase() === "basic" && value) {
      try {
        const decoded = atob(value);
        const colon = decoded.indexOf(":");
        const key = colon === -1 ? decoded : decoded.slice(0, colon);
        return key || null;
      } catch {
        return null;
      }
    }
    return null;
  }
  if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    const params = new URL(request.url).searchParams;
    return params.get("api_key") || params.get("token") || null;
  }
  return null;
}

export async function authenticateRequest(
  request: Request,
  env: Env,
): Promise<AuthContext | null> {
  const key = extractApiKey(request);
  if (!key || key.length > 512) {
    return null;
  }

  const environment: string = env.ENVIRONMENT;
  if (environment === "development" && (await secretsEqual(key, DEV_API_KEY))) {
    return { orgId: "org_dev", keyId: "key_dev", mode: "dev" };
  }

  // Keys are only ever looked up by digest; the raw secret is never compared or stored.
  const hash = await sha256Hex(key);
  const now = Date.now();
  const cached = authCache.get(hash);
  if (cached && cached.expiresAtMs > now) {
    return cached.auth;
  }
  authCache.delete(hash);

  const raw = await env.API_KEYS.get(`key:${hash}`, {
    type: "json",
    cacheTtl: 60,
  });
  const record = ApiKeyRecordSchema.safeParse(raw);
  if (!record.success || !record.data.active) {
    return null;
  }

  const auth: AuthContext = {
    orgId: record.data.orgId,
    keyId: record.data.keyId,
    mode: "live",
  };
  if (authCache.size >= AUTH_CACHE_MAX_ENTRIES) {
    authCache.clear();
  }
  authCache.set(hash, { auth, expiresAtMs: now + AUTH_CACHE_TTL_MS });
  return auth;
}

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = hmacKeyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    hmacKeyCache.set(secret, key);
  }
  return key;
}

function blobSigningInput(blobKey: string, expMs: number): Uint8Array {
  return encoder.encode(`${blobKey}\n${expMs}`);
}

/** Returns `<expMs>.<hex hmac-sha256>` binding the token to one blob and expiry. */
export async function signBlobToken(
  blobKey: string,
  expMs: number,
  secret: string,
): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    blobSigningInput(blobKey, expMs),
  );
  return `${expMs}.${toHex(signature)}`;
}

export async function verifyBlobToken(
  blobKey: string,
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const expRaw = token.slice(0, dot);
  if (!/^\d{1,16}$/.test(expRaw)) return false;
  const expMs = Number.parseInt(expRaw, 10);
  const signature = fromHex(token.slice(dot + 1));
  if (!signature || signature.byteLength !== 32) return false;

  // crypto.subtle.verify performs a constant-time HMAC comparison.
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    signature,
    blobSigningInput(blobKey, expMs),
  );
  return valid && expMs > nowMs;
}

export async function buildSignedBlobPath(
  blobKey: string,
  secret: string,
  nowMs: number = Date.now(),
): Promise<{ path: string; expMs: number }> {
  const expMs = nowMs + BLOB_TOKEN_TTL_MS;
  const token = await signBlobToken(blobKey, expMs, secret);
  return {
    path: `/v1/blobs/${encodeURIComponent(blobKey)}?token=${token}`,
    expMs,
  };
}

export function parseBlobPathExpiry(blobPath: string): number {
  const match = /[?&]token=(\d{1,16})\./.exec(blobPath);
  return match ? Number.parseInt(match[1]!, 10) : 0;
}
