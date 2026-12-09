import { SpoolGridErrorCode } from "@spoolgrid/protocol";
import { z } from "zod";
import { ScopeSchema, type AuthContext, type Scope } from "./auth";
import { HttpError, logJson, newId, notFound, randomHex, sha256Hex, type ControlEnv } from "./http";
import { requireAccessibleOrg } from "./orgs";

interface ApiKeyRow {
  key_id: string;
  org_id: string;
  label: string;
  key_prefix: string;
  key_hash: string;
  scopes_json: string;
  active: number;
  created_at_ms: number;
  revoked_at_ms: number | null;
}

/** Public metadata. Never includes the secret or its digest. */
export interface ApiKeyMetadata {
  key_id: string;
  org_id: string;
  label: string;
  key_prefix: string;
  scopes: Scope[];
  active: boolean;
  created_at_ms: number;
  revoked_at_ms: number | null;
}

export const CreateApiKeySchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    target_org_id: z.string().min(1).max(64).optional(),
    scopes: z.array(ScopeSchema).min(1).max(4).optional(),
  })
  .strict();

const DEFAULT_SCOPES: Scope[] = ["print", "read"];

/** The exact record workers/relay/src/auth.ts validates at `key:<sha256_hex>`. */
interface RelayKeyRecord {
  orgId: string;
  keyId: string;
  active: boolean;
}

function kvKey(keyHash: string): string {
  return `key:${keyHash}`;
}

function toMetadata(row: ApiKeyRow): ApiKeyMetadata {
  let scopes: Scope[] = [];
  try {
    const parsed = z.array(ScopeSchema).safeParse(JSON.parse(row.scopes_json));
    if (parsed.success) scopes = parsed.data;
  } catch {
    // Unreadable scopes grant nothing.
  }
  return {
    key_id: row.key_id,
    org_id: row.org_id,
    label: row.label,
    key_prefix: row.key_prefix,
    scopes,
    active: row.active === 1,
    created_at_ms: row.created_at_ms,
    revoked_at_ms: row.revoked_at_ms,
  };
}

/**
 * Mints `sg_live_<32 hex>` (128 bits from the CSPRNG), stores only its SHA-256
 * in D1 and publishes it to the KV namespace the relay authenticates against.
 */
export async function mintApiKey(
  env: ControlEnv,
  params: { orgId: string; label: string; scopes: Scope[] },
): Promise<{ apiKey: string; metadata: ApiKeyMetadata }> {
  const apiKey = `sg_live_${randomHex(16)}`;
  const keyHash = await sha256Hex(apiKey);
  const row: ApiKeyRow = {
    key_id: newId("key"),
    org_id: params.orgId,
    label: params.label,
    key_prefix: apiKey.slice(0, 12),
    key_hash: keyHash,
    scopes_json: JSON.stringify([...new Set(params.scopes)]),
    active: 1,
    created_at_ms: Date.now(),
    revoked_at_ms: null,
  };
  await env.DB.prepare(
    `INSERT INTO api_keys (key_id, org_id, label, key_prefix, key_hash, scopes_json, active, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
  )
    .bind(row.key_id, row.org_id, row.label, row.key_prefix, row.key_hash, row.scopes_json, row.created_at_ms)
    .run();

  const record: RelayKeyRecord = { orgId: row.org_id, keyId: row.key_id, active: true };
  try {
    await env.API_KEYS.put(kvKey(keyHash), JSON.stringify(record));
  } catch (error) {
    // Never hand out a key the relay cannot see.
    await env.DB.prepare("DELETE FROM api_keys WHERE key_id = ?").bind(row.key_id).run();
    logJson("error", "api key KV publish failed", { key_id: row.key_id, error: String(error) });
    throw new HttpError(SpoolGridErrorCode.INTERNAL_ERROR, "Could not publish the API key. Try again.");
  }
  return { apiKey, metadata: toMetadata(row) };
}

export async function listApiKeys(
  env: ControlEnv,
  orgId: string,
  options: { activeOnly?: boolean } = {},
): Promise<ApiKeyMetadata[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM api_keys WHERE org_id = ? ${options.activeOnly ? "AND active = 1" : ""}
     ORDER BY created_at_ms DESC, key_id LIMIT 500`,
  )
    .bind(orgId)
    .all<ApiKeyRow>();
  return results.map(toMetadata);
}

export async function handleCreateApiKey(
  env: ControlEnv,
  auth: AuthContext,
  body: z.infer<typeof CreateApiKeySchema>,
) {
  const org = await requireAccessibleOrg(env, auth, body.target_org_id ?? auth.orgId);
  const { apiKey, metadata } = await mintApiKey(env, {
    orgId: org.org_id,
    label: body.label,
    scopes: body.scopes ?? DEFAULT_SCOPES,
  });
  // The only time the plaintext secret is ever returned.
  return { api_key: apiKey, key: metadata, ...metadata };
}

export async function handleListApiKeys(env: ControlEnv, auth: AuthContext, orgIdParam: string | null) {
  const org = await requireAccessibleOrg(env, auth, orgIdParam ?? auth.orgId);
  return { org_id: org.org_id, api_keys: await listApiKeys(env, org.org_id) };
}

export async function handleRevokeApiKey(env: ControlEnv, auth: AuthContext, keyId: string) {
  // Scoped to the caller's org and the sub-orgs it directly owns. A key in any
  // other tenant is indistinguishable from one that does not exist.
  const row = await env.DB.prepare(
    `SELECT k.* FROM api_keys k JOIN orgs o ON o.org_id = k.org_id
     WHERE k.key_id = ? AND (k.org_id = ? OR o.parent_org_id = ?)`,
  )
    .bind(keyId, auth.orgId, auth.orgId)
    .first<ApiKeyRow>();
  if (!row) throw notFound("API key", "api_key_not_found");

  const now = Date.now();
  await env.DB.prepare(
    "UPDATE api_keys SET active = 0, revoked_at_ms = ? WHERE key_id = ? AND active = 1",
  )
    .bind(now, keyId)
    .run();
  // Always delete, even when already revoked: revocation must be idempotent
  // and must repair a KV entry left behind by an earlier partial failure.
  await env.API_KEYS.delete(kvKey(row.key_hash));

  return {
    revoked: true,
    ...toMetadata({ ...row, active: 0, revoked_at_ms: row.revoked_at_ms ?? now }),
  };
}
