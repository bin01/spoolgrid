import { LocationHintSchema, type LocationHint } from "@spoolgrid/protocol";
import { z } from "zod";
import type { AuthContext } from "./auth";
import { conflict, forbidden, logJson, notFound, type ControlEnv } from "./http";
import { mintApiKey } from "./keys";
import type { LocationRow } from "./orgs";

export const PAIRING_TTL_MS = 10 * 60_000;
const EXPIRED_RETENTION_MS = 24 * 60 * 60_000;

// No I, L, O, 0 or 1: nothing an operator can misread off a screen.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_DIGITS = "0123456789";
const CODE_PATTERN = new RegExp(`^[${CODE_ALPHABET}]{3}-[0-9]{3}$`);

interface PairingRow {
  code: string;
  org_id: string;
  location_id: string;
  station_id: string;
  location_hint: string;
  expires_at_ms: number;
  claimed_at_ms: number | null;
  claimed_agent_id: string | null;
  created_at_ms: number;
}

// Station and agent ids ride in the relay's WebSocket attachment (64-byte cap).
const IdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "use letters, digits, '.', '_' or '-'");

export const CreatePairingCodeSchema = z
  .object({
    location_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
    station_id: IdSchema,
    location_hint: LocationHintSchema.optional(),
  })
  .strict();

export const ClaimPairingCodeSchema = z
  .object({
    code: z.string().min(1).max(32),
    agent_id: IdSchema.optional(),
    hostname: z.string().max(255).optional(),
    os: z.string().max(64).optional(),
  })
  .strict();

/** Uniform pick from `alphabet` using rejection sampling over CSPRNG bytes. */
function randomChars(alphabet: string, count: number): string {
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < count) {
    for (const byte of crypto.getRandomValues(new Uint8Array(count * 2))) {
      if (byte < limit && out.length < count) out += alphabet[byte % alphabet.length];
    }
  }
  return out;
}

export function generatePairingCode(): string {
  return `${randomChars(CODE_ALPHABET, 3)}-${randomChars(CODE_DIGITS, 3)}`;
}

/** Accepts `k7p492`, `K7P 492`, `k7p-492`; returns `K7P-492` or null. */
export function normalizePairingCode(input: string): string | null {
  const compact = input.toUpperCase().replace(/[\s-]/g, "");
  if (compact.length !== 6) return null;
  const code = `${compact.slice(0, 3)}-${compact.slice(3)}`;
  return CODE_PATTERN.test(code) ? code : null;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Resolves the warehouse for a pairing code. A location id the org has not
 * used before is registered on the spot (there is no separate location
 * endpoint); one that belongs to another tenant is refused.
 */
async function resolveLocation(
  env: ControlEnv,
  orgId: string,
  locationId: string,
  hint: LocationHint | undefined,
): Promise<LocationRow> {
  const select = () =>
    env.DB.prepare("SELECT * FROM locations WHERE location_id = ?").bind(locationId).first<LocationRow>();
  let location = await select();
  if (!location) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO locations (location_id, org_id, name, location_hint, timezone, created_at_ms)
       VALUES (?, ?, ?, ?, 'UTC', ?)`,
    )
      .bind(locationId, orgId, locationId, hint ?? "enam", Date.now())
      .run();
    location = await select();
  }
  if (!location || location.org_id !== orgId) {
    throw forbidden("That location_id belongs to another organization.");
  }
  return location;
}

export async function handleCreatePairingCode(
  env: ControlEnv,
  auth: AuthContext,
  body: z.infer<typeof CreatePairingCodeSchema>,
  controlOrigin: string,
) {
  const location = await resolveLocation(env, auth.orgId, body.location_id, body.location_hint);
  const hint = body.location_hint ?? LocationHintSchema.catch("enam").parse(location.location_hint);
  const now = Date.now();
  const expiresAtMs = now + PAIRING_TTL_MS;

  // Dead codes are useless to keep and would only shrink the code space.
  await env.DB.prepare("DELETE FROM pairing_codes WHERE expires_at_ms < ?")
    .bind(now - EXPIRED_RETENTION_MS)
    .run();

  for (let attempt = 0; attempt < 8; attempt++) {
    const code = generatePairingCode();
    const result = await env.DB.prepare(
      `INSERT OR IGNORE INTO pairing_codes
         (code, org_id, location_id, station_id, location_hint, expires_at_ms, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(code, auth.orgId, location.location_id, body.station_id, hint, expiresAtMs, now)
      .run();
    if (result.meta.changes === 1) {
      return {
        code,
        location_id: location.location_id,
        location_hint: hint,
        station_id: body.station_id,
        expires_at_ms: expiresAtMs,
        enroll_command: `spoolgrid-agent enroll --pair ${code} --control ${controlOrigin}`,
      };
    }
  }
  throw conflict("Could not allocate a unique pairing code. Try again.", "pairing_code_collision");
}

function pairingStatus(row: PairingRow, now: number): "pending" | "claimed" | "expired" {
  if (row.claimed_at_ms !== null) return "claimed";
  return row.expires_at_ms > now ? "pending" : "expired";
}

export async function handleGetPairingCode(env: ControlEnv, auth: AuthContext, rawCode: string) {
  const code = normalizePairingCode(rawCode);
  const row = code
    ? await env.DB.prepare("SELECT * FROM pairing_codes WHERE code = ? AND org_id = ?")
        .bind(code, auth.orgId)
        .first<PairingRow>()
    : null;
  if (!row) throw notFound("Pairing code", "pairing_code_not_found");
  const status = pairingStatus(row, Date.now());
  return {
    code: row.code,
    status,
    location_id: row.location_id,
    station_id: row.station_id,
    expires_at_ms: row.expires_at_ms,
    ...(status === "claimed"
      ? { claimed_agent_id: row.claimed_agent_id, claimed_at_ms: row.claimed_at_ms }
      : {}),
  };
}

/**
 * Public endpoint: the pairing code is the credential. It is single-use and
 * short-lived, and the conditional UPDATE makes the claim atomic, so two
 * agents racing on one code can never both receive a key.
 */
export async function handleClaimPairingCode(
  env: ControlEnv,
  body: z.infer<typeof ClaimPairingCodeSchema>,
) {
  const code = normalizePairingCode(body.code);
  const row = code
    ? await env.DB.prepare("SELECT * FROM pairing_codes WHERE code = ?").bind(code).first<PairingRow>()
    : null;
  if (!code || !row) throw notFound("Pairing code", "pairing_code_not_found");

  const hostSlug = slug(body.hostname?.split(".")[0] ?? "");
  const agentId = body.agent_id ?? `agent-${hostSlug || slug(row.station_id) || "station"}`.slice(0, 64);

  const now = Date.now();
  const claim = await env.DB.prepare(
    `UPDATE pairing_codes SET claimed_at_ms = ?, claimed_agent_id = ?
     WHERE code = ? AND claimed_at_ms IS NULL AND expires_at_ms > ?`,
  )
    .bind(now, agentId, code, now)
    .run();
  if (claim.meta.changes !== 1) {
    const current = await env.DB.prepare("SELECT * FROM pairing_codes WHERE code = ?")
      .bind(code)
      .first<PairingRow>();
    if (current && current.claimed_at_ms !== null) {
      throw conflict("This pairing code has already been used.", "pairing_code_already_claimed", 409);
    }
    throw conflict("This pairing code has expired. Generate a new one.", "pairing_code_expired", 410);
  }

  let minted: Awaited<ReturnType<typeof mintApiKey>>;
  try {
    minted = await mintApiKey(env, {
      orgId: row.org_id,
      label: `agent:${agentId} @ ${row.location_id}/${row.station_id}`.slice(0, 120),
      scopes: ["agent"],
    });
  } catch (error) {
    // Do not burn the operator's code on our own failure.
    await env.DB.prepare(
      "UPDATE pairing_codes SET claimed_at_ms = NULL, claimed_agent_id = NULL WHERE code = ? AND claimed_at_ms = ?",
    )
      .bind(code, now)
      .run();
    throw error;
  }
  logJson("info", "pairing code claimed", {
    org_id: row.org_id,
    location_id: row.location_id,
    station_id: row.station_id,
    agent_id: agentId,
    key_id: minted.metadata.key_id,
    os: body.os,
  });
  return {
    agent_id: agentId,
    api_key: minted.apiKey,
    key_id: minted.metadata.key_id,
    relay_url: env.RELAY_WS_URL,
    location_id: row.location_id,
    location_hint: row.location_hint,
    station_id: row.station_id,
  };
}
