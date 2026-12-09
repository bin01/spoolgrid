/**
 * Typed client for the SpoolGrid Control Plane (`workers/control`, `VITE_CONTROL_URL`).
 *
 * The console must still look and work well when only the relay + web are running, so every
 * call distinguishes "control plane unreachable" ({@link isControlOffline}) from real API errors,
 * and this module ships the plan catalog, a labelled demo tenant snapshot and a browser-local
 * template store for the offline preview.
 */
import type { LocationHint } from "@spoolgrid/protocol";
import { CONTROL_HTTP, getAuthToken } from "../config";
import { ApiError, rawRequest, type RawResponse } from "./api";
import type { ComplianceStandard, Dpi, LabelDocument } from "./labelDsl";

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

export type PlanTier = "free" | "starter" | "warehouse" | "3pl" | "integrator";
export type PairingStatus = "pending" | "claimed" | "expired";

export interface Org {
  org_id: string;
  parent_org_id: string | null;
  name: string;
  plan_tier: PlanTier;
  printer_limit: number;
  scale_limit: number;
  monthly_print_limit: number | null;
  created_at_ms: number;
}

export interface OrgLocation {
  location_id: string;
  org_id: string;
  name: string;
  location_hint: LocationHint;
  timezone: string;
  created_at_ms: number;
}

export interface ApiKeyRecord {
  key_id: string;
  org_id: string;
  label: string;
  key_prefix: string;
  active: boolean;
  scopes?: string[];
  created_at_ms: number;
  revoked_at_ms?: number | null;
}

export interface Plan {
  tier: PlanTier;
  name: string;
  monthly_price_usd: number;
  printer_limit: number;
  scale_limit: number;
  monthly_print_limit: number | null;
  description?: string;
}

export interface OrgOverview {
  org: Org;
  sub_orgs: Org[];
  locations: OrgLocation[];
  api_keys: ApiKeyRecord[];
  plans: Plan[];
}

export interface PairingCode {
  code: string;
  expires_at_ms: number;
  enroll_command: string;
}

export interface PairingCodeStatus {
  code: string;
  status: PairingStatus;
  location_id: string;
  station_id: string;
  expires_at_ms: number;
  claimed_at_ms?: number | null;
  claimed_agent_id?: string | null;
}

export interface BillingCheckout {
  mode: "stripe" | "test_preview";
  checkout_url: string;
  plan: Plan;
}

export interface GeneratedLabel {
  document: LabelDocument;
  standard: ComplianceStandard;
  warnings: string[];
  source: "ai" | "deterministic";
}

export interface LabelTemplate {
  template_id: string;
  org_id: string;
  name: string;
  standard: ComplianceStandard;
  dsl_json: string;
  version: number;
  created_at_ms: number;
  updated_at_ms: number;
}

// ---------------------------------------------------------------------------
// Plan catalog (v2 pricing; mirrors workers/control/src/plans.ts)
// ---------------------------------------------------------------------------

export const PLAN_CATALOG: readonly Plan[] = [
  { tier: "free", name: "Free", monthly_price_usd: 0, printer_limit: 1, scale_limit: 1, monthly_print_limit: 500 },
  { tier: "starter", name: "Starter", monthly_price_usd: 15, printer_limit: 2, scale_limit: 1, monthly_print_limit: 15_000 },
  { tier: "warehouse", name: "Warehouse", monthly_price_usd: 49, printer_limit: 10, scale_limit: 5, monthly_print_limit: 150_000 },
  { tier: "3pl", name: "3PL", monthly_price_usd: 149, printer_limit: 40, scale_limit: 20, monthly_print_limit: null },
  { tier: "integrator", name: "Integrator", monthly_price_usd: 99, printer_limit: 250, scale_limit: 100, monthly_print_limit: null, description: "10 sites included, volume-tiered" },
];

/** `Starter $15` / `Integrator $99+` style label. */
export function planPriceLabel(plan: Pick<Plan, "tier" | "monthly_price_usd">): string {
  return `$${plan.monthly_price_usd}${plan.tier === "integrator" ? "+" : ""}`;
}

// ---------------------------------------------------------------------------
// Normalisation (lenient: the control plane is developed in parallel)
// ---------------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown, fallback = 0) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const nullableNum = (v: unknown) => (v === null || v === undefined ? null : num(v));
const str = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
const TIERS = new Set<PlanTier>(["free", "starter", "warehouse", "3pl", "integrator"]);
const tier = (v: unknown): PlanTier => (typeof v === "string" && TIERS.has(v as PlanTier) ? (v as PlanTier) : "free");

export function normalizeOrg(raw: unknown): Org {
  const o = isRecord(raw) ? raw : {};
  return {
    org_id: str(o.org_id),
    parent_org_id: typeof o.parent_org_id === "string" ? o.parent_org_id : null,
    name: str(o.name, str(o.org_id)),
    plan_tier: tier(o.plan_tier),
    printer_limit: num(o.printer_limit),
    scale_limit: num(o.scale_limit),
    monthly_print_limit: nullableNum(o.monthly_print_limit),
    created_at_ms: num(o.created_at_ms, Date.now()),
  };
}

export function normalizeApiKey(raw: unknown): ApiKeyRecord {
  const k = isRecord(raw) ? raw : {};
  return {
    key_id: str(k.key_id),
    org_id: str(k.org_id),
    label: str(k.label, "Untitled key"),
    key_prefix: str(k.key_prefix, "sg_live_…"),
    active: k.active === true || k.active === 1,
    scopes: Array.isArray(k.scopes) ? k.scopes.filter((s): s is string => typeof s === "string") : undefined,
    created_at_ms: num(k.created_at_ms, Date.now()),
    revoked_at_ms: nullableNum(k.revoked_at_ms),
  };
}

export function normalizePlan(raw: unknown): Plan {
  const p = isRecord(raw) ? raw : {};
  const t = tier(p.tier ?? p.plan_tier);
  const catalog = PLAN_CATALOG.find((c) => c.tier === t)!;
  const cents = typeof p.price_cents === "number" ? p.price_cents / 100 : typeof p.monthly_price_cents === "number" ? p.monthly_price_cents / 100 : undefined;
  return {
    tier: t,
    name: str(p.name, catalog.name),
    monthly_price_usd: num(p.monthly_price_usd ?? p.price_usd_monthly ?? p.price_usd ?? p.monthly_usd ?? cents, catalog.monthly_price_usd),
    printer_limit: num(p.printer_limit, catalog.printer_limit),
    scale_limit: num(p.scale_limit, catalog.scale_limit),
    monthly_print_limit: "monthly_print_limit" in p ? nullableNum(p.monthly_print_limit) : catalog.monthly_print_limit,
    description: typeof p.description === "string" ? p.description : catalog.description,
  };
}

function normalizeLocation(raw: unknown): OrgLocation {
  const l = isRecord(raw) ? raw : {};
  return {
    location_id: str(l.location_id),
    org_id: str(l.org_id),
    name: str(l.name, str(l.location_id)),
    location_hint: str(l.location_hint, "enam") as LocationHint,
    timezone: str(l.timezone, "UTC"),
    created_at_ms: num(l.created_at_ms, Date.now()),
  };
}

function normalizeTemplate(raw: unknown): LabelTemplate {
  const t = isRecord(raw) ? raw : {};
  return {
    template_id: str(t.template_id),
    org_id: str(t.org_id),
    name: str(t.name, "Untitled"),
    standard: str(t.standard, "retail_gs1_sscc18") as ComplianceStandard,
    dsl_json: typeof t.dsl_json === "string" ? t.dsl_json : JSON.stringify(t.dsl_json ?? t.document ?? {}),
    version: num(t.version, 1),
    created_at_ms: num(t.created_at_ms, Date.now()),
    updated_at_ms: num(t.updated_at_ms, num(t.created_at_ms, Date.now())),
  };
}

function normalizeWebhook(raw: unknown): WebhookRecord {
  const r = isRecord(raw) ? raw : {};
  return {
    webhook_id: str(r.webhook_id),
    org_id: str(r.org_id),
    url: str(r.url),
    description: str(r.description),
    secret_preview: str(r.secret_preview),
    events: Array.isArray(r.events) ? r.events.filter((x): x is string => typeof x === "string") : ["*"],
    active: r.active !== false,
    created_at_ms: num(r.created_at_ms),
    last_delivery_at_ms: typeof r.last_delivery_at_ms === "number" ? r.last_delivery_at_ms : null,
    last_delivery_status: typeof r.last_delivery_status === "number" ? r.last_delivery_status : null,
  };
}

export function normalizeOverview(raw: unknown): OrgOverview {
  const b = isRecord(raw) ? raw : {};
  const list = (v: unknown) => (Array.isArray(v) ? v : []);
  const plans = list(b.plans).map(normalizePlan);
  return {
    org: normalizeOrg(b.org),
    sub_orgs: list(b.sub_orgs).map(normalizeOrg),
    locations: list(b.locations).map(normalizeLocation),
    api_keys: list(b.api_keys).map(normalizeApiKey),
    plans: plans.length > 0 ? plans : [...PLAN_CATALOG],
  };
}

// ---------------------------------------------------------------------------
// Offline detection
// ---------------------------------------------------------------------------

/** True when the control plane could not be reached at all (not an API-level error). */
export function isControlOffline(err: unknown): boolean {
  if (err instanceof ApiError) return false;
  if (err instanceof TypeError) return true;
  if (err instanceof DOMException) return err.name === "TimeoutError" || err.name === "AbortError" || err.name === "NetworkError";
  return false;
}

function errorFrom(res: RawResponse, label: string): ApiError {
  const err = isRecord(res.body) && isRecord(res.body.error) ? res.body.error : undefined;
  const message = typeof err?.message === "string" ? err.message : `${label} (HTTP ${res.status})`;
  return new ApiError(message, res.status, typeof err?.code === "string" ? err.code : undefined, res.body);
}

export interface AuthUser {
  user_id: string;
  email: string;
  name: string;
  role: string;
}

export interface AuthResponse {
  token: string;
  expires_at_ms: number;
  user: AuthUser;
  org: Org;
  locations: OrgLocation[];
}

export interface WebhookRecord {
  webhook_id: string;
  org_id: string;
  url: string;
  description: string;
  secret_preview: string;
  events: string[];
  active: boolean;
  created_at_ms: number;
  last_delivery_at_ms: number | null;
  last_delivery_status: number | null;
}

export interface WebhookTestResult {
  ok: boolean;
  status: number;
  latency_ms: number;
  event_id: string;
  error?: string;
}

export interface MeResponse {
  user: AuthUser | null;
  org: Org;
  locations: OrgLocation[];
  mode: "dev" | "live";
  auth_type: "session" | "api_key";
}

async function call(path: string, init: { method?: string; body?: unknown; auth?: boolean; token?: string; timeoutMs?: number }, label: string): Promise<unknown> {
  const token = init.token ?? getAuthToken();
  const headers: Record<string, string> = init.auth === false || !token ? {} : { Authorization: `Bearer ${token}` };
  const res = await rawRequest(`${CONTROL_HTTP}${path}`, { method: init.method, body: init.body, headers, timeoutMs: init.timeoutMs ?? 8_000 });
  if (!res.ok) throw errorFrom(res, label);
  return res.body;
}

const get = (body: unknown, key: string): unknown => (isRecord(body) ? body[key] : undefined);

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export const control = {
  async health(): Promise<{ ok: boolean; environment?: string }> {
    const body = await call("/health", { auth: false, timeoutMs: 2_500 }, "Control plane health");
    return { ok: get(body, "ok") === true, environment: typeof get(body, "environment") === "string" ? (get(body, "environment") as string) : undefined };
  },

  async signup(input: {
    email: string;
    password: string;
    name: string;
    company_name?: string;
    warehouse_name?: string;
    location_hint?: LocationHint;
  }): Promise<AuthResponse> {
    const body = await call("/v1/auth/signup", { method: "POST", body: input, auth: false }, "Sign up failed");
    const b = isRecord(body) ? body : {};
    const u = isRecord(b.user) ? b.user : {};
    return {
      token: str(b.token),
      expires_at_ms: num(b.expires_at_ms),
      user: { user_id: str(u.user_id), email: str(u.email), name: str(u.name), role: str(u.role, "owner") },
      org: normalizeOrg(b.org),
      locations: Array.isArray(b.locations) ? b.locations.map(normalizeLocation) : [],
    };
  },

  async login(input: { email: string; password: string }): Promise<AuthResponse> {
    const body = await call("/v1/auth/login", { method: "POST", body: input, auth: false }, "Sign in failed");
    const b = isRecord(body) ? body : {};
    const u = isRecord(b.user) ? b.user : {};
    return {
      token: str(b.token),
      expires_at_ms: num(b.expires_at_ms),
      user: { user_id: str(u.user_id), email: str(u.email), name: str(u.name), role: str(u.role, "owner") },
      org: normalizeOrg(b.org),
      locations: Array.isArray(b.locations) ? b.locations.map(normalizeLocation) : [],
    };
  },

  async me(token?: string): Promise<MeResponse> {
    const body = await call("/v1/auth/me", { token, timeoutMs: 5_000 }, "Session check failed");
    const b = isRecord(body) ? body : {};
    const u = isRecord(b.user) ? b.user : null;
    return {
      user: u ? { user_id: str(u.user_id), email: str(u.email), name: str(u.name), role: str(u.role, "owner") } : null,
      org: normalizeOrg(b.org),
      locations: Array.isArray(b.locations) ? b.locations.map(normalizeLocation) : [],
      mode: b.mode === "dev" ? "dev" : "live",
      auth_type: b.auth_type === "session" ? "session" : "api_key",
    };
  },

  async logout(): Promise<void> {
    await call("/v1/auth/logout", { method: "POST", body: {} }, "Sign out failed");
  },

  async listLocations(): Promise<OrgLocation[]> {
    const list = get(await call("/v1/locations", {}, "Failed to list warehouses"), "locations");
    return Array.isArray(list) ? list.map(normalizeLocation) : [];
  },

  async createLocation(input: { name: string; location_hint?: LocationHint; timezone?: string }): Promise<OrgLocation> {
    const body = await call("/v1/locations", { method: "POST", body: input }, "Failed to create warehouse");
    return normalizeLocation(get(body, "location"));
  },

  async updateLocation(locationId: string, input: { name?: string; location_hint?: LocationHint; timezone?: string }): Promise<OrgLocation> {
    const body = await call(`/v1/locations/${encodeURIComponent(locationId)}`, { method: "PATCH", body: input }, "Failed to update warehouse");
    return normalizeLocation(get(body, "location"));
  },

  async deleteLocation(locationId: string): Promise<void> {
    await call(`/v1/locations/${encodeURIComponent(locationId)}`, { method: "DELETE" }, "Failed to delete warehouse");
  },

  async changePassword(input: { current_password: string; new_password: string }): Promise<{ updated: true; revoked_other_sessions: number }> {
    const body = await call("/v1/auth/password", { method: "POST", body: input }, "Couldn't change password");
    const b = isRecord(body) ? body : {};
    return { updated: true, revoked_other_sessions: num(b.revoked_other_sessions, 0) };
  },

  async listWebhooks(): Promise<WebhookRecord[]> {
    const list = get(await call("/v1/webhooks", {}, "Failed to load webhooks"), "webhooks");
    return Array.isArray(list) ? list.map(normalizeWebhook) : [];
  },

  async createWebhook(input: { url: string; description?: string; events?: string[] }): Promise<{ webhook: WebhookRecord; secret: string }> {
    const body = await call("/v1/webhooks", { method: "POST", body: input }, "Failed to create webhook");
    return { webhook: normalizeWebhook(get(body, "webhook")), secret: str(get(body, "secret")) };
  },

  async updateWebhook(webhookId: string, input: { active?: boolean; url?: string; description?: string; events?: string[] }): Promise<WebhookRecord> {
    const body = await call(`/v1/webhooks/${encodeURIComponent(webhookId)}`, { method: "PATCH", body: input }, "Failed to update webhook");
    return normalizeWebhook(get(body, "webhook"));
  },

  async deleteWebhook(webhookId: string): Promise<void> {
    await call(`/v1/webhooks/${encodeURIComponent(webhookId)}`, { method: "DELETE" }, "Failed to delete webhook");
  },

  async testWebhook(webhookId: string): Promise<WebhookTestResult> {
    const body = await call(`/v1/webhooks/${encodeURIComponent(webhookId)}/test`, { method: "POST", body: {}, timeoutMs: 12_000 }, "Webhook test failed");
    const b = isRecord(body) ? body : {};
    return {
      ok: b.ok === true,
      status: num(b.status, 0),
      latency_ms: num(b.latency_ms, 0),
      event_id: str(b.event_id),
      error: typeof b.error === "string" ? b.error : undefined,
    };
  },

  async getOrg(): Promise<OrgOverview> {
    return normalizeOverview(await call("/v1/org", {}, "Failed to load org"));
  },

  async createSubOrg(input: { name: string; plan_tier?: PlanTier; location_name?: string; location_hint?: LocationHint }): Promise<{ org: Org; location: OrgLocation | null }> {
    const body = await call("/v1/orgs/sub-orgs", { method: "POST", body: input }, "Failed to create sub-org");
    const location = get(body, "location");
    return { org: normalizeOrg(get(body, "org")), location: isRecord(location) ? normalizeLocation(location) : null };
  },

  async listSubOrgs(): Promise<Org[]> {
    const list = get(await call("/v1/orgs/sub-orgs", {}, "Failed to list sub-orgs"), "sub_orgs");
    return Array.isArray(list) ? list.map(normalizeOrg) : [];
  },

  async createApiKey(input: { label: string; target_org_id?: string; scopes?: string[] }): Promise<{ api_key: string; key: ApiKeyRecord }> {
    const body = await call("/v1/api-keys", { method: "POST", body: input }, "Failed to mint API key");
    const apiKey = get(body, "api_key");
    if (typeof apiKey !== "string") throw new ApiError("Control plane did not return the new key", 200, "INVALID_RESPONSE", body);
    return { api_key: apiKey, key: normalizeApiKey(get(body, "key")) };
  },

  async listApiKeys(orgId?: string): Promise<ApiKeyRecord[]> {
    const list = get(await call(`/v1/api-keys${orgId ? `?org_id=${encodeURIComponent(orgId)}` : ""}`, {}, "Failed to list API keys"), "api_keys");
    return Array.isArray(list) ? list.map(normalizeApiKey) : [];
  },

  async revokeApiKey(keyId: string): Promise<{ revoked: true; key_id: string }> {
    await call(`/v1/api-keys/${encodeURIComponent(keyId)}`, { method: "DELETE" }, "Failed to revoke key");
    return { revoked: true, key_id: keyId };
  },

  async createPairingCode(input: { location_id: string; station_id: string; location_hint?: LocationHint }): Promise<PairingCode> {
    const body = await call("/v1/pairing-codes", { method: "POST", body: input, timeoutMs: 4_000 }, "Failed to create pairing code");
    const code = get(body, "code");
    if (typeof code !== "string") throw new ApiError("Control plane did not return a pairing code", 200, "INVALID_RESPONSE", body);
    return {
      code,
      expires_at_ms: num(get(body, "expires_at_ms"), Date.now() + 10 * 60_000),
      enroll_command: str(get(body, "enroll_command"), controlEnrollCommand(code)),
    };
  },

  async getPairingCode(code: string): Promise<PairingCodeStatus> {
    const body = await call(`/v1/pairing-codes/${encodeURIComponent(code)}`, { timeoutMs: 4_000 }, "Failed to read pairing status");
    const b = isRecord(body) ? body : {};
    const status = b.status === "claimed" || b.status === "expired" ? b.status : "pending";
    return {
      code: str(b.code, code),
      status,
      location_id: str(b.location_id),
      station_id: str(b.station_id),
      expires_at_ms: num(b.expires_at_ms),
      claimed_at_ms: nullableNum(b.claimed_at_ms),
      claimed_agent_id: typeof b.claimed_agent_id === "string" ? b.claimed_agent_id : null,
    };
  },

  async createBillingCheckout(input: { plan_tier: PlanTier; success_url?: string; cancel_url?: string }): Promise<BillingCheckout> {
    const body = await call("/v1/billing/checkout", { method: "POST", body: input }, "Checkout failed");
    const url = get(body, "checkout_url");
    if (typeof url !== "string") throw new ApiError("Control plane did not return a checkout URL", 200, "INVALID_RESPONSE", body);
    return { mode: get(body, "mode") === "stripe" ? "stripe" : "test_preview", checkout_url: url, plan: normalizePlan(get(body, "plan") ?? { tier: input.plan_tier }) };
  },

  async generateLabel(input: { prompt: string; standard?: ComplianceStandard; dpi?: Dpi; retailer?: string }): Promise<GeneratedLabel> {
    const body = await call("/v1/studio/generate", { method: "POST", body: input, timeoutMs: 30_000 }, "Label generation failed");
    const document = get(body, "document");
    if (!isRecord(document)) throw new ApiError("Control plane did not return a label document", 200, "INVALID_RESPONSE", body);
    const warnings = get(body, "warnings");
    return {
      document: document as unknown as LabelDocument,
      standard: str(get(body, "standard"), input.standard ?? "retail_gs1_sscc18") as ComplianceStandard,
      warnings: Array.isArray(warnings) ? warnings.map(String) : [],
      source: get(body, "source") === "ai" ? "ai" : "deterministic",
    };
  },

  async listTemplates(): Promise<LabelTemplate[]> {
    const list = get(await call("/v1/templates", {}, "Failed to list templates"), "templates");
    return Array.isArray(list) ? list.map(normalizeTemplate) : [];
  },

  async saveTemplate(input: { name: string; standard: ComplianceStandard; dsl_json: string }): Promise<LabelTemplate> {
    return normalizeTemplate(get(await call("/v1/templates", { method: "POST", body: input }, "Failed to save template"), "template"));
  },

  async updateTemplate(templateId: string, input: { name?: string; dsl_json: string }): Promise<LabelTemplate> {
    return normalizeTemplate(get(await call(`/v1/templates/${encodeURIComponent(templateId)}`, { method: "PUT", body: input }, "Failed to update template"), "template"));
  },

  async deleteTemplate(templateId: string): Promise<void> {
    await call(`/v1/templates/${encodeURIComponent(templateId)}`, { method: "DELETE" }, "Failed to delete template");
  },
};

export function controlEnrollCommand(code: string, controlUrl = CONTROL_HTTP): string {
  return `spoolgrid-agent enroll --pair ${code} --control ${controlUrl}`;
}

// ---------------------------------------------------------------------------
// Offline preview data
// ---------------------------------------------------------------------------

/** Clearly labelled demo tenant shown when `workers/control` isn't running. */
export function demoOverview(now = Date.now()): OrgOverview {
  const day = 86_400_000;
  const org: Org = { org_id: "org_dev", parent_org_id: null, name: "Dev Warehouse Org", plan_tier: "warehouse", printer_limit: 10, scale_limit: 5, monthly_print_limit: 150_000, created_at_ms: now - 40 * day };
  return {
    org,
    sub_orgs: [
      { org_id: "org_demo_acme", parent_org_id: "org_dev", name: "Acme Outdoor (3PL client)", plan_tier: "starter", printer_limit: 2, scale_limit: 1, monthly_print_limit: 15_000, created_at_ms: now - 12 * day },
      { org_id: "org_demo_brightside", parent_org_id: "org_dev", name: "Brightside Beauty", plan_tier: "starter", printer_limit: 2, scale_limit: 1, monthly_print_limit: 15_000, created_at_ms: now - 3 * day },
    ],
    locations: [{ location_id: "loc_nj_3pl_01", org_id: "org_dev", name: "Edison NJ 3PL", location_hint: "enam", timezone: "America/New_York", created_at_ms: now - 40 * day }],
    api_keys: [
      { key_id: "key_demo_wms", org_id: "org_dev", label: "WMS production", key_prefix: "sg_live_3f7c", active: true, created_at_ms: now - 30 * day },
      { key_id: "key_demo_ci", org_id: "org_dev", label: "CI smoke tests", key_prefix: "sg_live_91ab", active: true, created_at_ms: now - 2 * day },
    ],
    plans: [...PLAN_CATALOG],
  };
}

const LOCAL_TEMPLATES_KEY = "spoolgrid.studio.templates.v1";

function readLocal(): LabelTemplate[] {
  try {
    const raw = globalThis.localStorage?.getItem(LOCAL_TEMPLATES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.map(normalizeTemplate) : [];
  } catch {
    return [];
  }
}

function writeLocal(list: LabelTemplate[]): void {
  try {
    globalThis.localStorage?.setItem(LOCAL_TEMPLATES_KEY, JSON.stringify(list));
  } catch {
    // Storage full / disabled: the template simply isn't persisted.
  }
}

/** Browser-local template store with the same shape as Control Plane D1 templates. */
export const localTemplates = {
  list: (): LabelTemplate[] => readLocal().sort((a, b) => b.updated_at_ms - a.updated_at_ms),
  save(input: { name: string; standard: ComplianceStandard; dsl_json: string }): LabelTemplate {
    const now = Date.now();
    const t: LabelTemplate = { template_id: `local_${now.toString(36)}`, org_id: "local", ...input, version: 1, created_at_ms: now, updated_at_ms: now };
    writeLocal([t, ...readLocal()]);
    return t;
  },
  update(templateId: string, input: { name?: string; dsl_json: string }): LabelTemplate {
    const list = readLocal();
    const existing = list.find((t) => t.template_id === templateId);
    if (!existing) throw new Error("Template not found");
    const next: LabelTemplate = { ...existing, ...input, name: input.name ?? existing.name, version: existing.version + 1, updated_at_ms: Date.now() };
    writeLocal(list.map((t) => (t.template_id === templateId ? next : t)));
    return next;
  },
  remove(templateId: string): void {
    writeLocal(readLocal().filter((t) => t.template_id !== templateId));
  },
};
