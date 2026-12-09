import { SpoolGridErrorCode } from "@spoolgrid/protocol";
import { z } from "zod";
import { HttpError, forbidden, sha256Hex, type ControlEnv } from "./http";
import { PLANS } from "./plans";

/** Must match workers/relay/src/auth.ts. */
export const DEV_API_KEY = "sg_dev_local_key";
export const DEV_ORG_ID = "org_dev";
export const DEV_LOCATION_ID = "loc_dev";

/**
 * - `admin`: manage sub-orgs, API keys, pairing codes and billing.
 * - `print`: submit jobs on the relay; use the label studio and templates.
 * - `read`:  read-only access to org metadata and templates.
 * - `agent`: a packing-station agent credential (minted by pairing). It has no
 *            control-plane access at all.
 */
export const ScopeSchema = z.enum(["admin", "print", "read", "agent"]);
export type Scope = z.infer<typeof ScopeSchema>;

export interface AuthUser {
  user_id: string;
  email: string;
  name: string;
  role: string;
}

export interface AuthContext {
  orgId: string;
  keyId: string;
  scopes: Scope[];
  mode: "dev" | "live";
  user?: AuthUser;
  sessionTokenHash?: string;
}

const encoder = new TextEncoder();

/** Compares two secrets in constant time by comparing their SHA-256 digests. */
async function secretsEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

/** `Authorization: Bearer <key>` or PrintNode-style `Basic base64(<key>:)`. */
export function extractApiKey(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const [scheme, ...rest] = header.trim().split(/\s+/);
  const value = rest.join(" ");
  if (scheme?.toLowerCase() === "bearer" && value) return value;
  if (scheme?.toLowerCase() === "basic" && value) {
    try {
      const decoded = atob(value);
      const colon = decoded.indexOf(":");
      return (colon === -1 ? decoded : decoded.slice(0, colon)) || null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Creates `org_dev` and its default warehouse if they do not exist yet. */
async function ensureDevOrg(env: ControlEnv): Promise<void> {
  const plan = PLANS.warehouse;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO orgs
         (org_id, parent_org_id, name, plan_tier, printer_limit, scale_limit, monthly_print_limit, created_at_ms)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      DEV_ORG_ID,
      "Dev Warehouse Org",
      plan.tier,
      plan.printer_limit,
      plan.scale_limit,
      plan.monthly_print_limit,
      now,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO locations (location_id, org_id, name, location_hint, timezone, created_at_ms)
       VALUES (?, ?, ?, 'enam', 'UTC', ?)`,
    ).bind(DEV_LOCATION_ID, DEV_ORG_ID, "Dev Warehouse", now),
  ]);
}

function parseScopes(scopesJson: string): Scope[] {
  try {
    const parsed = z.array(ScopeSchema).safeParse(JSON.parse(scopesJson));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export async function authenticateRequest(
  request: Request,
  env: ControlEnv,
): Promise<AuthContext | null> {
  const key = extractApiKey(request);
  if (!key || key.length > 512) return null;

  const environment: string = env.ENVIRONMENT;
  if (environment === "development" && (await secretsEqual(key, DEV_API_KEY))) {
    await ensureDevOrg(env);
    return { orgId: DEV_ORG_ID, keyId: "key_dev", scopes: ["admin", "print", "read"], mode: "dev" };
  }

  // D1 is the source of truth here (strongly consistent, so a revoked key
  // stops working on the control plane with the very next request). Keys are
  // only ever looked up by digest; the raw secret is never stored.
  const hash = await sha256Hex(key);
  const row = await env.DB.prepare(
    "SELECT key_id, org_id, scopes_json FROM api_keys WHERE key_hash = ? AND active = 1",
  )
    .bind(hash)
    .first<{ key_id: string; org_id: string; scopes_json: string }>();
  if (row) {
    return {
      orgId: row.org_id,
      keyId: row.key_id,
      scopes: parseScopes(row.scopes_json),
      mode: "live",
    };
  }

  // Browser user sessions (sg_sess_…) resolve through D1 sessions + users.
  const session = await env.DB.prepare(
    `SELECT s.session_id, s.org_id, u.user_id, u.email, u.name, u.role
     FROM sessions s
     JOIN users u ON u.user_id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at_ms > ?`,
  )
    .bind(hash, Date.now())
    .first<{
      session_id: string;
      org_id: string;
      user_id: string;
      email: string;
      name: string;
      role: string;
    }>();
  if (!session) return null;
  return {
    orgId: session.org_id,
    keyId: session.session_id,
    scopes: ["admin", "print", "read"],
    mode: "live",
    user: {
      user_id: session.user_id,
      email: session.email,
      name: session.name,
      role: session.role,
    },
    sessionTokenHash: hash,
  };
}

export async function requireAuth(request: Request, env: ControlEnv): Promise<AuthContext> {
  const auth = await authenticateRequest(request, env);
  if (!auth) {
    throw new HttpError(SpoolGridErrorCode.UNAUTHORIZED, "Missing or invalid API key.");
  }
  return auth;
}

/** Throws 403 unless the key holds at least one of `allowed`. */
export function requireScope(auth: AuthContext, ...allowed: Scope[]): void {
  if (!allowed.some((scope) => auth.scopes.includes(scope))) {
    throw forbidden(`This API key lacks the required scope (${allowed.join(" or ")}).`);
  }
}
