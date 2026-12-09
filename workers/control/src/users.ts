import { LocationHintSchema, SpoolGridErrorCode, type LocationHint } from "@spoolgrid/protocol";
import { z } from "zod";
import type { AuthContext, AuthUser } from "./auth";
import {
  HttpError,
  conflict,
  fromHex,
  logJson,
  newId,
  randomHex,
  sha256Hex,
  toHex,
  type ControlEnv,
} from "./http";
import { getOrg, listLocations, type LocationRow, type OrgRow } from "./orgs";
import { PLANS } from "./plans";

/** Cloudflare Workers WebCrypto caps PBKDF2 at 100,000 iterations. */
const PBKDF2_ITERATIONS = 100_000;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
const DUMMY_SALT_HEX = "00112233445566778899aabbccddeeff";
const encoder = new TextEncoder();

interface UserRow {
  user_id: string;
  email: string;
  name: string;
  password_hash: string;
  password_salt: string;
  org_id: string;
  role: string;
  created_at_ms: number;
}

export const SignupSchema = z
  .object({
    email: z.string().trim().email("Enter a valid email address.").max(200),
    password: z.string().min(8, "Password must be at least 8 characters.").max(200),
    name: z.string().trim().min(1, "Enter your name.").max(120),
    company_name: z.string().trim().min(1).max(120).optional(),
    warehouse_name: z.string().trim().min(1).max(120).optional(),
    location_hint: LocationHintSchema.optional(),
  })
  .strict();

export const LoginSchema = z
  .object({
    email: z.string().trim().email("Enter a valid email address.").max(200),
    password: z.string().min(1, "Enter your password.").max(200),
  })
  .strict();

function publicUser(row: Pick<UserRow, "user_id" | "email" | "name" | "role">): AuthUser {
  return {
    user_id: row.user_id,
    email: row.email,
    name: row.name,
    role: row.role,
  };
}

async function derivePasswordHash(password: string, saltHex: string): Promise<Uint8Array> {
  const saltRaw = fromHex(saltHex);
  if (!saltRaw) throw new Error("Invalid salt.");
  const salt = new Uint8Array(saltRaw.byteLength);
  salt.set(saltRaw);
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return new Uint8Array(bits);
}

async function hashPassword(password: string): Promise<{ hash: string; salt: string }> {
  const salt = randomHex(16);
  const derived = await derivePasswordHash(password, salt);
  return { hash: toHex(derived), salt };
}

async function verifyPassword(password: string, expectedHex: string, saltHex: string): Promise<boolean> {
  const expectedRaw = fromHex(expectedHex);
  const derived = await derivePasswordHash(password, saltHex);
  if (!expectedRaw || expectedRaw.byteLength !== derived.byteLength) return false;
  const expected = new Uint8Array(expectedRaw.byteLength);
  expected.set(expectedRaw);
  return crypto.subtle.timingSafeEqual(expected, derived);
}

async function createSession(
  env: ControlEnv,
  userId: string,
  orgId: string,
): Promise<{ sessionId: string; token: string; tokenHash: string; expiresAtMs: number }> {
  const sessionId = newId("sess");
  const token = `sg_sess_${randomHex(24)}`;
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAtMs = now + SESSION_TTL_MS;

  await env.DB.prepare(
    `INSERT INTO sessions (session_id, user_id, org_id, token_hash, expires_at_ms, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(sessionId, userId, orgId, tokenHash, expiresAtMs, now)
    .run();

  // Sync to the shared API_KEYS KV namespace so the browser can talk directly to workers/relay.
  await env.API_KEYS.put(
    `key:${tokenHash}`,
    JSON.stringify({ orgId, keyId: sessionId, active: true }),
    { expirationTtl: SESSION_TTL_SECONDS },
  );

  return { sessionId, token, tokenHash, expiresAtMs };
}

export async function handleSignup(env: ControlEnv, body: z.infer<typeof SignupSchema>) {
  const email = body.email.toLowerCase();
  const existing = await env.DB.prepare("SELECT user_id FROM users WHERE email = ?")
    .bind(email)
    .first<{ user_id: string }>();
  if (existing) {
    throw conflict("An account with that email already exists. Try signing in instead.", "email_already_registered");
  }

  const now = Date.now();
  const plan = PLANS.free;
  const orgId = newId("org");
  const userId = newId("usr");
  const orgName = body.company_name?.trim() || `${body.name.split(/\s+/)[0]}'s Workspace`;
  const { hash, salt } = await hashPassword(body.password);

  const org: OrgRow = {
    org_id: orgId,
    parent_org_id: null,
    name: orgName,
    plan_tier: plan.tier,
    stripe_customer_id: null,
    stripe_subscription_id: null,
    printer_limit: plan.printer_limit,
    scale_limit: plan.scale_limit,
    monthly_print_limit: plan.monthly_print_limit,
    created_at_ms: now,
  };

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO orgs
         (org_id, parent_org_id, name, plan_tier, printer_limit, scale_limit, monthly_print_limit, created_at_ms)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      org.org_id,
      org.name,
      org.plan_tier,
      org.printer_limit,
      org.scale_limit,
      org.monthly_print_limit,
      now,
    ),
    env.DB.prepare(
      `INSERT INTO users
         (user_id, email, name, password_hash, password_salt, org_id, role, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, 'owner', ?)`,
    ).bind(userId, email, body.name, hash, salt, orgId, now),
  ];

  const locations: LocationRow[] = [];
  if (body.warehouse_name) {
    const hint: LocationHint = body.location_hint ?? "enam";
    const loc: LocationRow = {
      location_id: newId("loc"),
      org_id: orgId,
      name: body.warehouse_name,
      location_hint: hint,
      timezone: "UTC",
      maintenance_start_hour: 2,
      maintenance_end_hour: 4,
      created_at_ms: now,
    };
    locations.push(loc);
    statements.push(
      env.DB.prepare(
        `INSERT INTO locations
           (location_id, org_id, name, location_hint, timezone, maintenance_start_hour, maintenance_end_hour, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        loc.location_id,
        loc.org_id,
        loc.name,
        loc.location_hint,
        loc.timezone,
        loc.maintenance_start_hour,
        loc.maintenance_end_hour,
        now,
      ),
    );
  }

  try {
    await env.DB.batch(statements);
  } catch (err) {
    if (String(err).includes("UNIQUE constraint failed: users.email")) {
      throw conflict("An account with that email already exists. Try signing in instead.", "email_already_registered");
    }
    throw err;
  }

  const session = await createSession(env, userId, orgId);
  logJson("info", "user signed up", { user_id: userId, org_id: orgId, has_warehouse: locations.length > 0 });

  return {
    token: session.token,
    expires_at_ms: session.expiresAtMs,
    user: publicUser({ user_id: userId, email, name: body.name, role: "owner" }),
    org,
    locations,
  };
}

export async function handleLogin(env: ControlEnv, body: z.infer<typeof LoginSchema>) {
  const email = body.email.toLowerCase();
  const row = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>();
  if (!row) {
    // Run PBKDF2 anyway so invalid emails take the same wall-clock time as wrong passwords.
    await derivePasswordHash(body.password, DUMMY_SALT_HEX);
    throw new HttpError(SpoolGridErrorCode.UNAUTHORIZED, "Invalid email or password.");
  }

  const valid = await verifyPassword(body.password, row.password_hash, row.password_salt);
  if (!valid) {
    throw new HttpError(SpoolGridErrorCode.UNAUTHORIZED, "Invalid email or password.");
  }

  const [org, locations, session] = await Promise.all([
    getOrg(env, row.org_id),
    listLocations(env, row.org_id),
    createSession(env, row.user_id, row.org_id),
  ]);
  if (!org) {
    throw new HttpError(SpoolGridErrorCode.INTERNAL_ERROR, "Account organization is missing.");
  }

  // Opportunistically sweep expired sessions for this user.
  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND expires_at_ms < ?")
    .bind(row.user_id, Date.now())
    .run();

  return {
    token: session.token,
    expires_at_ms: session.expiresAtMs,
    user: publicUser(row),
    org,
    locations,
  };
}

export async function handleMe(env: ControlEnv, auth: AuthContext) {
  const [org, locations] = await Promise.all([getOrg(env, auth.orgId), listLocations(env, auth.orgId)]);
  if (!org) {
    throw new HttpError(SpoolGridErrorCode.UNAUTHORIZED, "Session organization not found.");
  }
  return {
    user: auth.user ?? null,
    org,
    locations,
    mode: auth.mode,
    auth_type: auth.user ? ("session" as const) : ("api_key" as const),
  };
}

export async function handleLogout(env: ControlEnv, auth: AuthContext) {
  if (auth.sessionTokenHash) {
    await Promise.all([
      env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(auth.sessionTokenHash).run(),
      env.API_KEYS.delete(`key:${auth.sessionTokenHash}`),
    ]);
  }
  return { logged_out: true };
}

export const ChangePasswordSchema = z
  .object({
    current_password: z.string().min(1).max(200),
    new_password: z.string().min(8, "New password must be at least 8 characters.").max(200),
  })
  .strict();

export async function handleChangePassword(
  env: ControlEnv,
  auth: AuthContext,
  body: z.infer<typeof ChangePasswordSchema>,
) {
  if (!auth.user) {
    throw new HttpError(SpoolGridErrorCode.FORBIDDEN, "Password changes require a signed-in user session.");
  }
  const row = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?")
    .bind(auth.user.user_id)
    .first<UserRow>();
  if (!row) {
    throw new HttpError(SpoolGridErrorCode.UNAUTHORIZED, "Account not found.");
  }
  const valid = await verifyPassword(body.current_password, row.password_hash, row.password_salt);
  if (!valid) {
    throw new HttpError(SpoolGridErrorCode.UNAUTHORIZED, "Current password is incorrect.");
  }
  const { hash, salt } = await hashPassword(body.new_password);
  await env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ? WHERE user_id = ?")
    .bind(hash, salt, row.user_id)
    .run();

  // Revoke all other active sessions for this user so stolen sessions die immediately.
  const { results } = await env.DB.prepare(
    "SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash != ?",
  )
    .bind(row.user_id, auth.sessionTokenHash ?? "")
    .all<{ token_hash: string }>();

  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
    .bind(row.user_id, auth.sessionTokenHash ?? "")
    .run();
  await Promise.all(results.map((r) => env.API_KEYS.delete(`key:${r.token_hash}`)));

  return { updated: true, revoked_other_sessions: results.length };
}
