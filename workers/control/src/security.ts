import { SpoolGridErrorCode } from "@spoolgrid/protocol";
import { HttpError, invalid, sha256Hex, toHex, type ControlEnv } from "./http";

const encoder = new TextEncoder();

export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cache-Control": "no-store",
};

function isBlockedIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return false;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n) => n < 0 || n > 255)) return true;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10/8, 127/8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168/16
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  if (h === "::" || h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("::ffff:")) {
    return true;
  }
  if (/^\d+$/.test(h)) return true; // decimal-encoded IP
  if (isBlockedIpv4(h)) return true;
  return false;
}

/**
 * Validates that an outbound URL (e.g. a customer webhook endpoint) is safe against SSRF.
 * Production requires HTTPS and public routable hostnames; local dev permits localhost/http.
 */
export function assertSafeWebhookUrl(rawUrl: string, allowLocalDev: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw invalid("Enter a valid webhook URL (for example, https://api.example.com/webhooks/spoolgrid).");
  }
  if (parsed.username || parsed.password) {
    throw invalid("Webhook URLs must not contain embedded credentials.");
  }
  if (parsed.protocol !== "https:" && !(allowLocalDev && parsed.protocol === "http:")) {
    throw invalid("Webhook URLs must use HTTPS.");
  }
  if (!allowLocalDev && isBlockedHost(parsed.hostname)) {
    throw invalid("Webhook URLs cannot target localhost, private networks, or cloud metadata addresses.");
  }
  return parsed;
}

/**
 * Sliding-bucket KV rate limiter for unauthenticated endpoints (login, signup, pairing claim).
 * Fail-open only if KV throws unexpectedly so an infrastructure blip never locks out every tenant.
 */
export async function enforceRateLimit(
  env: ControlEnv,
  bucket: string,
  subject: string,
  limit: number,
  windowSeconds: number,
): Promise<void> {
  if (env.ENVIRONMENT === "development" && !subject) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const windowId = Math.floor(nowSec / windowSeconds);
  const keyHash = await sha256Hex(`${bucket}:${subject.toLowerCase()}`);
  const kvKey = `rl:${bucket}:${keyHash.slice(0, 24)}:${windowId}`;
  try {
    const raw = await env.API_KEYS.get(kvKey);
    const count = raw ? Number.parseInt(raw, 10) || 0 : 0;
    if (count >= limit) {
      const retryAfter = (windowId + 1) * windowSeconds - nowSec;
      throw new HttpError(
        SpoolGridErrorCode.RATE_LIMITED,
        `Too many attempts. Try again in ${Math.max(1, retryAfter)} seconds.`,
        { retry_after_seconds: Math.max(1, retryAfter) },
        429,
      );
    }
    await env.API_KEYS.put(kvKey, String(count + 1), {
      expirationTtl: Math.max(60, windowSeconds + 60),
    });
  } catch (err) {
    if (err instanceof HttpError) throw err;
  }
}

export function clientIp(request: Request): string {
  return (
    request.headers.get("CF-Connecting-IP") ??
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ??
    "unknown"
  );
}

/** Matches `@spoolgrid/sdk` `signWebhookPayload` byte-for-byte (`SpoolGrid-Signature: t=<sec>,v1=<hex>`). */
export async function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestampSeconds}.${rawBody}`));
  return `t=${timestampSeconds},v1=${toHex(mac)}`;
}
