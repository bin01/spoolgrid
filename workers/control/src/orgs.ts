import { LocationHintSchema, type LocationHint } from "@spoolgrid/protocol";
import { z } from "zod";
import type { AuthContext } from "./auth";
import { forbidden, invalid, newId, notFound, type ControlEnv } from "./http";
import { listApiKeys } from "./keys";
import {
  PLANS,
  PlanTierSchema,
  parsePlanTier,
  planCatalog,
  planRank,
  planSummary,
  type PlanTier,
} from "./plans";

export interface OrgRow {
  org_id: string;
  parent_org_id: string | null;
  name: string;
  plan_tier: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  printer_limit: number;
  scale_limit: number;
  monthly_print_limit: number | null;
  created_at_ms: number;
}

export interface LocationRow {
  location_id: string;
  org_id: string;
  name: string;
  location_hint: string;
  timezone: string;
  maintenance_start_hour: number;
  maintenance_end_hour: number;
  created_at_ms: number;
}

export const CreateSubOrgSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    plan_tier: PlanTierSchema.optional(),
    location_name: z.string().trim().min(1).max(120).optional(),
    location_hint: LocationHintSchema.optional(),
  })
  .strict();

export const CreateLocationSchema = z
  .object({
    name: z.string().trim().min(1, "Enter a warehouse or location name.").max(120),
    location_hint: LocationHintSchema.optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const UpdateLocationSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    location_hint: LocationHintSchema.optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export async function listLocations(env: ControlEnv, orgId: string): Promise<LocationRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM locations WHERE org_id = ? ORDER BY created_at_ms, location_id",
  )
    .bind(orgId)
    .all<LocationRow>();
  return results;
}

export async function handleListLocations(env: ControlEnv, auth: AuthContext) {
  return { locations: await listLocations(env, auth.orgId) };
}

export async function handleCreateLocation(
  env: ControlEnv,
  auth: AuthContext,
  body: z.infer<typeof CreateLocationSchema>,
) {
  await requireOwnOrg(env, auth);
  const now = Date.now();
  const location: LocationRow = {
    location_id: newId("loc"),
    org_id: auth.orgId,
    name: body.name,
    location_hint: body.location_hint ?? "enam",
    timezone: body.timezone ?? "UTC",
    maintenance_start_hour: 2,
    maintenance_end_hour: 4,
    created_at_ms: now,
  };
  await env.DB.prepare(
    `INSERT INTO locations
       (location_id, org_id, name, location_hint, timezone, maintenance_start_hour, maintenance_end_hour, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      location.location_id,
      location.org_id,
      location.name,
      location.location_hint,
      location.timezone,
      location.maintenance_start_hour,
      location.maintenance_end_hour,
      now,
    )
    .run();
  return { location };
}

export async function handleUpdateLocation(
  env: ControlEnv,
  auth: AuthContext,
  locationId: string,
  body: z.infer<typeof UpdateLocationSchema>,
) {
  const existing = await env.DB.prepare("SELECT * FROM locations WHERE location_id = ? AND org_id = ?")
    .bind(locationId, auth.orgId)
    .first<LocationRow>();
  if (!existing) throw notFound("Location", "location_not_found");
  const updated: LocationRow = {
    ...existing,
    name: body.name ?? existing.name,
    location_hint: body.location_hint ?? existing.location_hint,
    timezone: body.timezone ?? existing.timezone,
  };
  await env.DB.prepare(
    "UPDATE locations SET name = ?, location_hint = ?, timezone = ? WHERE location_id = ? AND org_id = ?",
  )
    .bind(updated.name, updated.location_hint, updated.timezone, locationId, auth.orgId)
    .run();
  return { location: updated };
}

export async function handleDeleteLocation(env: ControlEnv, auth: AuthContext, locationId: string) {
  const result = await env.DB.prepare("DELETE FROM locations WHERE location_id = ? AND org_id = ?")
    .bind(locationId, auth.orgId)
    .run();
  if (result.meta.changes === 0) throw notFound("Location", "location_not_found");
  return { deleted: true, location_id: locationId };
}

export async function getOrg(env: ControlEnv, orgId: string): Promise<OrgRow | null> {
  return env.DB.prepare("SELECT * FROM orgs WHERE org_id = ?").bind(orgId).first<OrgRow>();
}

async function requireOwnOrg(env: ControlEnv, auth: AuthContext): Promise<OrgRow> {
  const org = await getOrg(env, auth.orgId);
  if (!org) throw notFound("Organization", "org_not_found");
  return org;
}

/**
 * Tenant boundary for every cross-org operation: a caller may act on its own
 * org or on a sub-org it directly owns, and on nothing else.
 */
export async function requireAccessibleOrg(
  env: ControlEnv,
  auth: AuthContext,
  targetOrgId: string,
): Promise<OrgRow> {
  if (targetOrgId === auth.orgId) return requireOwnOrg(env, auth);
  const org = await getOrg(env, targetOrgId);
  // Same answer for "does not exist" and "not yours" so org ids cannot be probed.
  if (!org || org.parent_org_id !== auth.orgId) {
    throw forbidden("That organization is not accessible with this API key.");
  }
  return org;
}

async function listSubOrgs(env: ControlEnv, orgId: string): Promise<OrgRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM orgs WHERE parent_org_id = ? ORDER BY created_at_ms, org_id",
  )
    .bind(orgId)
    .all<OrgRow>();
  return results;
}

export async function handleGetOrg(env: ControlEnv, auth: AuthContext) {
  const org = await requireOwnOrg(env, auth);
  const [subOrgs, locations, apiKeys] = await Promise.all([
    listSubOrgs(env, org.org_id),
    env.DB.prepare("SELECT * FROM locations WHERE org_id = ? ORDER BY created_at_ms, location_id")
      .bind(org.org_id)
      .all<LocationRow>(),
    listApiKeys(env, org.org_id, { activeOnly: true }),
  ]);
  const tier = parsePlanTier(org.plan_tier);
  return {
    org,
    plan: tier ? planSummary(tier) : null,
    // The org row is authoritative: limits may be customised per contract.
    limits: {
      printer_limit: org.printer_limit,
      scale_limit: org.scale_limit,
      monthly_print_limit: org.monthly_print_limit,
    },
    sub_orgs: subOrgs,
    locations: locations.results,
    api_keys: apiKeys,
    plans: planCatalog(),
  };
}

export async function handleListSubOrgs(env: ControlEnv, auth: AuthContext) {
  return { sub_orgs: await listSubOrgs(env, auth.orgId) };
}

export async function handleCreateSubOrg(
  env: ControlEnv,
  auth: AuthContext,
  body: z.infer<typeof CreateSubOrgSchema>,
) {
  const parent = await requireOwnOrg(env, auth);
  const parentTier: PlanTier = parsePlanTier(parent.plan_tier) ?? "free";
  // Sub-orgs ride on the parent's subscription, so they inherit its tier by
  // default and can never be granted a larger one than the parent pays for.
  const tier = body.plan_tier ?? parentTier;
  if (planRank(tier) > planRank(parentTier)) {
    throw invalid(
      `A sub-org cannot be on a higher plan (${tier}) than its parent org (${parentTier}).`,
      { reason: "plan_tier_exceeds_parent" },
    );
  }
  const plan = PLANS[tier];
  const now = Date.now();
  const org: OrgRow = {
    org_id: newId("org"),
    parent_org_id: parent.org_id,
    name: body.name,
    plan_tier: tier,
    stripe_customer_id: null,
    stripe_subscription_id: null,
    printer_limit: plan.printer_limit,
    scale_limit: plan.scale_limit,
    monthly_print_limit: plan.monthly_print_limit,
    created_at_ms: now,
  };
  const hint: LocationHint = body.location_hint ?? "enam";
  const location: LocationRow = {
    location_id: newId("loc"),
    org_id: org.org_id,
    name: body.location_name ?? "Main Warehouse",
    location_hint: hint,
    timezone: "UTC",
    maintenance_start_hour: 2,
    maintenance_end_hour: 4,
    created_at_ms: now,
  };
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO orgs
         (org_id, parent_org_id, name, plan_tier, printer_limit, scale_limit, monthly_print_limit, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      org.org_id,
      org.parent_org_id,
      org.name,
      org.plan_tier,
      org.printer_limit,
      org.scale_limit,
      org.monthly_print_limit,
      now,
    ),
    env.DB.prepare(
      `INSERT INTO locations
         (location_id, org_id, name, location_hint, timezone, maintenance_start_hour, maintenance_end_hour, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      location.location_id,
      location.org_id,
      location.name,
      location.location_hint,
      location.timezone,
      location.maintenance_start_hour,
      location.maintenance_end_hour,
      now,
    ),
  ]);
  return { org, location };
}
