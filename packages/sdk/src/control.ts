import { RETRYABLE_STATUSES, SpoolGridApiError, errorFromResponse } from "./errors.js";
import type { RetryOptions } from "./client.js";
import type {
  ApiKeyRecord,
  BillingCheckoutInput,
  BillingCheckoutResult,
  ClaimPairingCodeInput,
  ClaimPairingCodeResult,
  ControlHealthResponse,
  CreateApiKeyInput,
  CreateApiKeyResult,
  CreatePairingCodeInput,
  CreateSubOrgInput,
  CreateSubOrgResult,
  GenerateComplianceLabelInput,
  GenerateComplianceLabelResult,
  LabelTemplate,
  Org,
  OrgOverview,
  PairingCode,
  PairingCodeStatus,
  RevokeApiKeyResult,
  SaveTemplateInput,
  UpdateTemplateInput,
} from "./controlTypes.js";
import type { RequestOptions } from "./types.js";

export const DEFAULT_CONTROL_URL = "https://control.spoolgrid.io";
const DEFAULT_TIMEOUT_MS = 15_000;

export interface ControlPlaneClientOptions {
  /**
   * Org API key, sent as `Authorization: Bearer`. Optional only so that a freshly
   * installed agent can call {@link ControlPlaneClient.claimPairingCode} (the pairing
   * code itself is the credential); every other method requires it.
   */
  apiKey?: string;
  /** Control-plane origin. Default `https://control.spoolgrid.io`. */
  baseUrl?: string;
  /** Per-attempt timeout. Default `15000` ms. */
  timeoutMs?: number;
  /** Custom fetch (tests, proxies, Workers service bindings). Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Applies to side-effect-free GETs only; control-plane mutations are never retried. */
  retry?: RetryOptions;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

interface ControlRequest {
  method: Method;
  path: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  auth?: boolean;
  signal?: AbortSignal | undefined;
}

interface ControlResponse {
  body: unknown;
  requestId: string | undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function invalidResponse(message: string, requestId: string | undefined): SpoolGridApiError {
  return new SpoolGridApiError({ code: "INVALID_RESPONSE", status: 200, message, requestId });
}

function invalidRequest(message: string): SpoolGridApiError {
  return new SpoolGridApiError({ code: "INVALID_REQUEST", status: 0, message });
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw invalidRequest(`${name} is required.`);
  return value.trim();
}

function field<T>(body: unknown, key: string, guard: (v: unknown) => v is T, requestId: string | undefined, what: string): T {
  const value = isRecord(body) ? body[key] : undefined;
  if (!guard(value)) throw invalidResponse(`${what} response is missing \`${key}\`.`, requestId);
  return value;
}

const isString = (v: unknown): v is string => typeof v === "string";
const isArray = (v: unknown): v is unknown[] => Array.isArray(v);
const hasStringKey =
  (key: string) =>
  (v: unknown): v is Record<string, unknown> =>
    isRecord(v) && typeof v[key] === "string";

/** Pairing codes are case-insensitive on input; the control plane stores them upper-case (`K7P-492`). */
export function normalizePairingCode(code: string): string {
  return requireString(code, "code").toUpperCase().replace(/\s+/g, "");
}

/**
 * Typed client for the SpoolGrid Control Plane (`workers/control`): orgs and B2B2B
 * sub-orgs, scoped API keys, agent pairing, billing, and the Retail Compliance Label Studio.
 *
 * Same fetch-native, dependency-free design as {@link SpoolGridClient}. Every non-2xx
 * response surfaces as a structured {@link SpoolGridApiError}. Only side-effect-free
 * GETs are retried; minting keys, claiming pairing codes and creating checkouts never are.
 */
export class ControlPlaneClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly #apiKey: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #retry: Required<RetryOptions>;

  constructor(options: ControlPlaneClientOptions = {}) {
    if (options.apiKey !== undefined && (typeof options.apiKey !== "string" || options.apiKey.trim() === "")) {
      throw new SpoolGridApiError({ code: "CONFIGURATION_ERROR", status: 0, message: "ControlPlaneClient apiKey must be a non-empty string when provided." });
    }
    if (typeof (options.fetch ?? globalThis.fetch) !== "function") {
      throw new SpoolGridApiError({ code: "CONFIGURATION_ERROR", status: 0, message: "No fetch implementation available; pass options.fetch." });
    }
    this.#apiKey = options.apiKey?.trim();
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.baseUrl = (options.baseUrl ?? DEFAULT_CONTROL_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#retry = {
      maxRetries: Math.max(0, Math.trunc(options.retry?.maxRetries ?? 2)),
      baseDelayMs: Math.max(0, options.retry?.baseDelayMs ?? 250),
      maxDelayMs: Math.max(0, options.retry?.maxDelayMs ?? 8000),
    };
  }

  // -------------------------------------------------------------------------
  // System
  // -------------------------------------------------------------------------

  /** `GET /health` — unauthenticated liveness probe. */
  async health(options: RequestOptions = {}): Promise<ControlHealthResponse> {
    const res = await this.#request({ method: "GET", path: "/health", auth: false, signal: options.signal });
    const body = isRecord(res.body) ? res.body : {};
    return {
      ok: body.ok === true,
      service: typeof body.service === "string" ? body.service : "spoolgrid-control",
      environment: typeof body.environment === "string" ? body.environment : undefined,
      time_ms: typeof body.time_ms === "number" ? body.time_ms : Date.now(),
    };
  }

  // -------------------------------------------------------------------------
  // Orgs
  // -------------------------------------------------------------------------

  /** `GET /v1/org` — the caller's org, plan limits, sub-orgs, locations and API key metadata. */
  async getOrg(options: RequestOptions = {}): Promise<OrgOverview> {
    const res = await this.#request({ method: "GET", path: "/v1/org", signal: options.signal });
    const org = field(res.body, "org", hasStringKey("org_id"), res.requestId, "Org") as unknown as Org;
    const body = res.body as Record<string, unknown>;
    const list = <T>(key: string) => (Array.isArray(body[key]) ? (body[key] as T[]) : []);
    return { org, sub_orgs: list("sub_orgs"), locations: list("locations"), api_keys: list("api_keys"), plans: list("plans") };
  }

  /** `POST /v1/orgs/sub-orgs` — create a B2B2B customer sub-org (optionally with its first warehouse). */
  async createSubOrg(input: CreateSubOrgInput, options: RequestOptions = {}): Promise<CreateSubOrgResult> {
    requireString(input?.name, "name");
    const res = await this.#request({ method: "POST", path: "/v1/orgs/sub-orgs", body: input, signal: options.signal });
    const org = field(res.body, "org", hasStringKey("org_id"), res.requestId, "Sub-org") as unknown as Org;
    const location = isRecord(res.body) && isRecord(res.body.location) ? (res.body.location as unknown as CreateSubOrgResult["location"]) : null;
    return { org, location };
  }

  /** `GET /v1/orgs/sub-orgs` */
  async listSubOrgs(options: RequestOptions = {}): Promise<Org[]> {
    const res = await this.#request({ method: "GET", path: "/v1/orgs/sub-orgs", signal: options.signal });
    return field(res.body, "sub_orgs", isArray, res.requestId, "Sub-org list") as Org[];
  }

  // -------------------------------------------------------------------------
  // API keys
  // -------------------------------------------------------------------------

  /** `POST /v1/api-keys` — mint a live key. The plaintext `api_key` is returned exactly once. */
  async createApiKey(input: CreateApiKeyInput, options: RequestOptions = {}): Promise<CreateApiKeyResult> {
    requireString(input?.label, "label");
    const res = await this.#request({ method: "POST", path: "/v1/api-keys", body: input, signal: options.signal });
    const apiKey = field(res.body, "api_key", isString, res.requestId, "API key");
    const key = field(res.body, "key", hasStringKey("key_id"), res.requestId, "API key") as unknown as ApiKeyRecord;
    return { api_key: apiKey, key };
  }

  /** `GET /v1/api-keys` — key metadata for the caller's org, or one of its sub-orgs via `orgId`. */
  async listApiKeys(params: { orgId?: string } = {}, options: RequestOptions = {}): Promise<ApiKeyRecord[]> {
    const res = await this.#request({ method: "GET", path: "/v1/api-keys", query: { org_id: params.orgId }, signal: options.signal });
    return field(res.body, "api_keys", isArray, res.requestId, "API key list") as ApiKeyRecord[];
  }

  /** `DELETE /v1/api-keys/:keyId` — revocation propagates to every relay edge immediately (KV delete). */
  async revokeApiKey(keyId: string, options: RequestOptions = {}): Promise<RevokeApiKeyResult> {
    const id = requireString(keyId, "keyId");
    const res = await this.#request({ method: "DELETE", path: `/v1/api-keys/${encodeURIComponent(id)}`, signal: options.signal });
    const body = isRecord(res.body) ? res.body : {};
    if (body.revoked !== true) throw invalidResponse("Revoke response is missing `revoked: true`.", res.requestId);
    return { revoked: true, key_id: typeof body.key_id === "string" ? body.key_id : id };
  }

  // -------------------------------------------------------------------------
  // Agent pairing
  // -------------------------------------------------------------------------

  /** `POST /v1/pairing-codes` — short-lived single-use code an operator types into `spoolgrid-agent enroll --pair`. */
  async createPairingCode(input: CreatePairingCodeInput, options: RequestOptions = {}): Promise<PairingCode> {
    requireString(input?.location_id, "location_id");
    requireString(input?.station_id, "station_id");
    const res = await this.#request({ method: "POST", path: "/v1/pairing-codes", body: input, signal: options.signal });
    const code = field(res.body, "code", isString, res.requestId, "Pairing code");
    const body = res.body as Record<string, unknown>;
    if (typeof body.expires_at_ms !== "number") throw invalidResponse("Pairing code response is missing `expires_at_ms`.", res.requestId);
    return {
      code,
      expires_at_ms: body.expires_at_ms,
      enroll_command: typeof body.enroll_command === "string" ? body.enroll_command : `spoolgrid-agent enroll --pair ${code} --control ${this.baseUrl}`,
    };
  }

  /** `GET /v1/pairing-codes/:code` — poll this to show "Waiting for agent…" → "Paired". */
  async getPairingCode(code: string, options: RequestOptions = {}): Promise<PairingCodeStatus> {
    const normalized = normalizePairingCode(code);
    const res = await this.#request({ method: "GET", path: `/v1/pairing-codes/${encodeURIComponent(normalized)}`, signal: options.signal });
    const status = field(res.body, "status", isString, res.requestId, "Pairing status");
    if (status !== "pending" && status !== "claimed" && status !== "expired") {
      throw invalidResponse(`Unknown pairing status \`${status}\`.`, res.requestId);
    }
    return res.body as PairingCodeStatus;
  }

  /**
   * `POST /v1/pairing-codes/claim` — unauthenticated; called by a freshly installed agent.
   * Single use: a second claim fails with HTTP 409, an expired code with HTTP 410.
   */
  async claimPairingCode(input: ClaimPairingCodeInput, options: RequestOptions = {}): Promise<ClaimPairingCodeResult> {
    const body = { ...input, code: normalizePairingCode(input?.code) };
    const res = await this.#request({ method: "POST", path: "/v1/pairing-codes/claim", body, auth: false, signal: options.signal });
    field(res.body, "api_key", isString, res.requestId, "Pairing claim");
    field(res.body, "agent_id", isString, res.requestId, "Pairing claim");
    return res.body as ClaimPairingCodeResult;
  }

  // -------------------------------------------------------------------------
  // Billing
  // -------------------------------------------------------------------------

  /** `POST /v1/billing/checkout` — Stripe Checkout URL, or a test-mode preview when Stripe isn't configured. */
  async createBillingCheckout(input: BillingCheckoutInput, options: RequestOptions = {}): Promise<BillingCheckoutResult> {
    requireString(input?.plan_tier, "plan_tier");
    const res = await this.#request({ method: "POST", path: "/v1/billing/checkout", body: input, signal: options.signal });
    const checkoutUrl = field(res.body, "checkout_url", isString, res.requestId, "Checkout");
    const body = res.body as Record<string, unknown>;
    return {
      mode: body.mode === "stripe" ? "stripe" : "test_preview",
      checkout_url: checkoutUrl,
      plan: (isRecord(body.plan) ? body.plan : { tier: input.plan_tier }) as unknown as BillingCheckoutResult["plan"],
    };
  }

  // -------------------------------------------------------------------------
  // Retail Compliance Label Studio
  // -------------------------------------------------------------------------

  /** `POST /v1/studio/generate` — synthesize a schema-valid `LabelDocument` from a routing-guide prompt. */
  async generateComplianceLabel(input: GenerateComplianceLabelInput, options: RequestOptions = {}): Promise<GenerateComplianceLabelResult> {
    requireString(input?.prompt, "prompt");
    const res = await this.#request({ method: "POST", path: "/v1/studio/generate", body: input, signal: options.signal });
    const document = field(res.body, "document", (v): v is Record<string, unknown> => isRecord(v) && isRecord(v.root), res.requestId, "Studio");
    const body = res.body as Record<string, unknown>;
    return {
      document: document as unknown as GenerateComplianceLabelResult["document"],
      standard: (typeof body.standard === "string" ? body.standard : (input.standard ?? "retail_gs1_sscc18")) as GenerateComplianceLabelResult["standard"],
      warnings: Array.isArray(body.warnings) ? body.warnings.filter(isString) : [],
      source: body.source === "ai" ? "ai" : "deterministic",
    };
  }

  /** `GET /v1/templates` */
  async listTemplates(options: RequestOptions = {}): Promise<LabelTemplate[]> {
    const res = await this.#request({ method: "GET", path: "/v1/templates", signal: options.signal });
    return field(res.body, "templates", isArray, res.requestId, "Template list") as LabelTemplate[];
  }

  /** `POST /v1/templates` — persist a label template (version 1). */
  async saveTemplate(input: SaveTemplateInput, options: RequestOptions = {}): Promise<LabelTemplate> {
    requireString(input?.name, "name");
    const body = { name: input.name, standard: input.standard, dsl_json: serializeDsl(input.dsl_json) };
    const res = await this.#request({ method: "POST", path: "/v1/templates", body, signal: options.signal });
    return field(res.body, "template", hasStringKey("template_id"), res.requestId, "Template") as unknown as LabelTemplate;
  }

  /** `PUT /v1/templates/:templateId` — replace the DSL (and optionally rename); bumps `version`. */
  async updateTemplate(templateId: string, input: UpdateTemplateInput, options: RequestOptions = {}): Promise<LabelTemplate> {
    const id = requireString(templateId, "templateId");
    const body: Record<string, unknown> = { dsl_json: serializeDsl(input?.dsl_json) };
    if (input.name !== undefined) body.name = input.name;
    const res = await this.#request({ method: "PUT", path: `/v1/templates/${encodeURIComponent(id)}`, body, signal: options.signal });
    return field(res.body, "template", hasStringKey("template_id"), res.requestId, "Template") as unknown as LabelTemplate;
  }

  /** `DELETE /v1/templates/:templateId` */
  async deleteTemplate(templateId: string, options: RequestOptions = {}): Promise<{ deleted: true }> {
    const id = requireString(templateId, "templateId");
    const res = await this.#request({ method: "DELETE", path: `/v1/templates/${encodeURIComponent(id)}`, signal: options.signal });
    if (!isRecord(res.body) || res.body.deleted !== true) throw invalidResponse("Delete response is missing `deleted: true`.", res.requestId);
    return { deleted: true };
  }

  // -------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------

  #backoff(attempt: number, retryAfter: string | null): number {
    const { baseDelayMs, maxDelayMs } = this.#retry;
    if (retryAfter) {
      const seconds = Number(retryAfter);
      const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(ms) && ms >= 0) return Math.min(ms, maxDelayMs);
    }
    return Math.floor(Math.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** attempt));
  }

  async #request(req: ControlRequest): Promise<ControlResponse> {
    const auth = req.auth !== false;
    if (auth && !this.#apiKey) {
      throw new SpoolGridApiError({ code: "CONFIGURATION_ERROR", status: 0, message: "This Control Plane endpoint requires an apiKey." });
    }
    const url = new URL(`${this.baseUrl}${req.path}`);
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);

    const headers: Record<string, string> = { Accept: "application/json" };
    if (auth) headers.Authorization = `Bearer ${this.#apiKey}`;
    if (req.body !== undefined) headers["Content-Type"] = "application/json";
    const payload = req.body === undefined ? undefined : JSON.stringify(req.body);
    const maxAttempts = req.method === "GET" ? this.#retry.maxRetries + 1 : 1;

    let lastError: SpoolGridApiError | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (req.signal?.aborted) throw aborted(req.signal, attempt - 1);
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);
      const onAbort = () => controller.abort();
      req.signal?.addEventListener("abort", onAbort, { once: true });

      let response: Response;
      let text = "";
      try {
        response = await this.#fetch(url.toString(), { method: req.method, headers, body: payload, signal: controller.signal });
        text = await response.text().catch(() => "");
      } catch (cause) {
        if (req.signal?.aborted) throw aborted(req.signal, attempt);
        lastError = new SpoolGridApiError({
          code: timedOut ? "TIMEOUT" : "NETWORK_ERROR",
          status: 0,
          message: timedOut ? `Request timed out after ${this.timeoutMs} ms.` : `Network error: ${String((cause as Error)?.message ?? cause)}`,
          attempts: attempt,
          cause,
        });
        if (attempt < maxAttempts) {
          await sleep(this.#backoff(attempt - 1, null));
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
      }

      const requestId = response.headers.get("X-Request-Id") ?? undefined;
      let body: unknown;
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          if (response.ok) throw invalidResponse("Response body is not valid JSON.", requestId);
          body = text;
        }
      }
      if (response.ok) return { body, requestId };

      lastError = errorFromResponse(response.status, body, requestId, { attempts: attempt });
      if (attempt < maxAttempts && RETRYABLE_STATUSES.has(response.status)) {
        await sleep(this.#backoff(attempt - 1, response.headers.get("Retry-After")));
        continue;
      }
      throw lastError;
    }
    throw lastError ?? new SpoolGridApiError({ code: "INTERNAL_ERROR", status: 0, message: "Request failed." });
  }
}

function aborted(signal: AbortSignal, attempts: number): SpoolGridApiError {
  return new SpoolGridApiError({ code: "NETWORK_ERROR", status: 0, message: "Request was aborted by the caller.", attempts, cause: signal.reason });
}

function serializeDsl(dsl: unknown): string {
  if (typeof dsl === "string") {
    try {
      JSON.parse(dsl);
    } catch {
      throw invalidRequest("dsl_json must be valid JSON.");
    }
    return dsl;
  }
  if (isRecord(dsl) && isRecord(dsl.root)) return JSON.stringify(dsl);
  throw invalidRequest("dsl_json must be a LabelDocument (with a `root` node) or its JSON string.");
}
