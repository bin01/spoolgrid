import type { JobRecord, LocationHint, SafeRpcAction } from "@spoolgrid/protocol";
import { RETRYABLE_STATUSES, SpoolGridApiError, errorFromResponse } from "./errors.js";
import type {
  HealthResponse,
  MutationOptions,
  PrintBundleInput,
  PrintBundleResult,
  PrintJobInput,
  PrintJobResult,
  PrinterRpcResult,
  RequestOptions,
  SiteSnapshot,
  ValidateZplResult,
} from "./types.js";
import { verifyWebhookSignature } from "./webhooks.js";

export const SDK_VERSION = "0.1.0";
export const DEFAULT_BASE_URL = "https://relay.spoolgrid.io";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_LOCATION_HINT: LocationHint = "enam";

export interface RetryOptions {
  /** Retries after the first attempt. Default `2`. `0` disables retries. */
  maxRetries?: number;
  /** Base for exponential backoff with full jitter. Default `250` ms. */
  baseDelayMs?: number;
  /** Ceiling for any single backoff (including `Retry-After`). Default `8000` ms. */
  maxDelayMs?: number;
}

export interface SpoolGridClientOptions {
  /** Org API key (`sg_live_…` / `sg_test_…`), sent as `Authorization: Bearer`. */
  apiKey: string;
  /** Relay origin. Default `https://relay.spoolgrid.io`. */
  baseUrl?: string;
  /** Used when a method is called without an explicit `locationId`. */
  defaultLocationId?: string;
  /** Durable Object placement hint for the default location. Default `enam`. */
  defaultLocationHint?: LocationHint;
  /** Per-attempt timeout. Default `15000` ms. */
  timeoutMs?: number;
  /** Custom fetch (tests, proxies, Workers service bindings). Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch;
  retry?: RetryOptions;
  /**
   * Generate an `Idempotency-Key` for print/bundle submissions that don't pass one.
   * Default `true` — this is what makes automatic retries safe.
   */
  autoIdempotencyKeys?: boolean;
}

interface InternalRequest {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** Present only for endpoints whose server-side handler honours `Idempotency-Key`. */
  idempotencyKey?: string;
  /** Request has no side effects (GET, pure validation) and may always be retried. */
  safe?: boolean;
  auth?: boolean;
  signal?: AbortSignal;
}

interface InternalResponse<T> {
  status: number;
  body: T;
  requestId: string | undefined;
  replayed: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function randomId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Generates a collision-resistant idempotency key, e.g. `sg_sdk_3f7c…`. */
export function newIdempotencyKey(prefix = "sg_sdk"): string {
  return `${prefix}_${randomId().replaceAll("-", "")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Official typed client for the SpoolGrid relay API.
 *
 * Fetch-native and dependency-free: runs on Node 22+, Cloudflare Workers, Bun, Deno and browsers.
 *
 * Retry invariant: a request is retried on 429/502/503/504 (or a network error / timeout)
 * ONLY when it is side-effect free (GET, ZPL validation) or carries an `Idempotency-Key`
 * that the relay de-duplicates. Non-idempotent mutations are never retried, so a label is
 * never printed twice because of a flaky network.
 */
export class SpoolGridClient {
  readonly baseUrl: string;
  readonly defaultLocationId: string | undefined;
  readonly defaultLocationHint: LocationHint;
  readonly timeoutMs: number;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #retry: Required<RetryOptions>;
  readonly #autoIdempotencyKeys: boolean;

  constructor(options: SpoolGridClientOptions) {
    if (!options || typeof options.apiKey !== "string" || options.apiKey.trim() === "") {
      throw new SpoolGridApiError({ code: "CONFIGURATION_ERROR", status: 0, message: "SpoolGridClient requires a non-empty apiKey." });
    }
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new SpoolGridApiError({ code: "CONFIGURATION_ERROR", status: 0, message: "No fetch implementation available; pass options.fetch." });
    }
    this.#apiKey = options.apiKey.trim();
    // Bind so implementations relying on `this === globalThis` (browsers, Workers) keep working.
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.defaultLocationId = options.defaultLocationId;
    this.defaultLocationHint = options.defaultLocationHint ?? DEFAULT_LOCATION_HINT;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#retry = {
      maxRetries: Math.max(0, Math.trunc(options.retry?.maxRetries ?? 2)),
      baseDelayMs: Math.max(0, options.retry?.baseDelayMs ?? 250),
      maxDelayMs: Math.max(0, options.retry?.maxDelayMs ?? 8000),
    };
    this.#autoIdempotencyKeys = options.autoIdempotencyKeys ?? true;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /** `GET /health` — unauthenticated liveness probe. */
  async health(options: RequestOptions = {}): Promise<HealthResponse> {
    const res = await this.#request<unknown>({ method: "GET", path: "/health", safe: true, auth: false, signal: options.signal });
    const body = isRecord(res.body) ? res.body : {};
    return {
      ok: body.ok === true,
      service: typeof body.service === "string" ? body.service : "spoolgrid-relay",
      environment: typeof body.environment === "string" ? body.environment : undefined,
      time_ms: typeof body.time_ms === "number" ? body.time_ms : Date.now(),
    };
  }

  /** `GET /v1/locations/:id/status` — printers, scales and recent jobs for one warehouse. */
  async getLocationStatus(locationId?: string, locationHint?: LocationHint, options: RequestOptions = {}): Promise<SiteSnapshot> {
    const loc = this.#location(locationId);
    const res = await this.#request<unknown>({
      method: "GET",
      path: `/v1/locations/${encodeURIComponent(loc)}/status`,
      query: { location_hint: locationHint ?? this.defaultLocationHint },
      safe: true,
      signal: options.signal,
    });
    return normalizeSnapshot(res.body, loc);
  }

  /** `POST /v1/jobs` — submit one document to a semantic role (or explicit printer). */
  async printJob(request: PrintJobInput, options: MutationOptions = {}): Promise<PrintJobResult> {
    const idempotencyKey = this.#resolveIdempotencyKey(options.idempotencyKey);
    const body = {
      ...request,
      location_id: this.#location(request.location_id),
      location_hint: request.location_hint ?? this.defaultLocationHint,
    };
    const res = await this.#request<unknown>({ method: "POST", path: "/v1/jobs", body, idempotencyKey, signal: options.signal });
    const raw = isRecord(res.body) ? res.body : {};
    const job = expectJob(raw.job, res.requestId);
    return { job, deduplicated: raw.deduplicated === true || res.replayed };
  }

  /** `POST /v1/bundles` — atomically dispatch every document of an order to one station. */
  async printBundle(request: PrintBundleInput, options: MutationOptions = {}): Promise<PrintBundleResult> {
    const idempotencyKey = this.#resolveIdempotencyKey(options.idempotencyKey);
    const body = {
      ...request,
      location_id: this.#location(request.location_id),
      location_hint: request.location_hint ?? this.defaultLocationHint,
    };
    const res = await this.#request<unknown>({ method: "POST", path: "/v1/bundles", body, idempotencyKey, signal: options.signal });
    const raw = isRecord(res.body) ? res.body : {};
    if (!isRecord(raw.bundle) || typeof raw.bundle.bundle_id !== "string") {
      throw invalidResponse("Bundle response is missing `bundle`.", res.requestId);
    }
    const jobs = Array.isArray(raw.jobs) ? raw.jobs.map((j) => expectJob(j, res.requestId)) : [];
    return {
      bundle: { ...(raw.bundle as unknown as PrintBundleResult["bundle"]), job_ids: Array.isArray(raw.bundle.job_ids) ? (raw.bundle.job_ids as string[]) : jobs.map((j) => j.job_id) },
      jobs,
      deduplicated: raw.deduplicated === true || res.replayed,
    };
  }

  /** `GET /v1/locations/:id/jobs/:jobId` */
  async getJob(jobId: string, locationId?: string, options: RequestOptions = {}): Promise<JobRecord> {
    const loc = this.#location(locationId);
    const res = await this.#request<unknown>({
      method: "GET",
      path: `/v1/locations/${encodeURIComponent(loc)}/jobs/${encodeURIComponent(requireId(jobId, "jobId"))}`,
      query: this.#hintQuery(),
      safe: true,
      signal: options.signal,
    });
    return expectJob(isRecord(res.body) ? res.body.job : undefined, res.requestId);
  }

  /** `GET /v1/locations/:id/jobs?limit=` — newest first. */
  async listJobs(params: { locationId?: string; limit?: number } = {}, options: RequestOptions = {}): Promise<JobRecord[]> {
    const loc = this.#location(params.locationId);
    if (params.limit !== undefined && !(Number.isInteger(params.limit) && params.limit >= 1)) {
      throw new SpoolGridApiError({ code: "INVALID_REQUEST", status: 0, message: "limit must be a positive integer." });
    }
    const res = await this.#request<unknown>({
      method: "GET",
      path: `/v1/locations/${encodeURIComponent(loc)}/jobs`,
      query: { ...this.#hintQuery(), limit: params.limit },
      safe: true,
      signal: options.signal,
    });
    const body = res.body;
    const jobs = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.jobs) ? body.jobs : [];
    return jobs.filter(isJobLike) as JobRecord[];
  }

  /** Operator-approved move of a held job to another printer. Never retried automatically. */
  async rerouteJob(jobId: string, targetPrinterId: string, locationId?: string, options: RequestOptions = {}): Promise<JobRecord> {
    return this.#jobAction(jobId, "reroute", locationId, { target_printer_id: requireId(targetPrinterId, "targetPrinterId") }, options);
  }

  /** Cancel a queued or held job. Never retried automatically. */
  async cancelJob(jobId: string, locationId?: string, options: RequestOptions = {}): Promise<JobRecord> {
    return this.#jobAction(jobId, "cancel", locationId, undefined, options);
  }

  /** Re-dispatch a job's retained payload. Never retried automatically (it would print twice). */
  async reprintJob(jobId: string, locationId?: string, options: RequestOptions = {}): Promise<JobRecord> {
    return this.#jobAction(jobId, "reprint", locationId, undefined, options);
  }

  /** Fire one of the allow-listed safe printer RPCs (calibrate, resume, refresh telemetry, cancel on device). */
  async triggerPrinterRpc(printerId: string, action: SafeRpcAction, locationId?: string, options: RequestOptions = {}): Promise<PrinterRpcResult> {
    const loc = this.#location(locationId);
    const res = await this.#request<unknown>({
      method: "POST",
      path: `/v1/locations/${encodeURIComponent(loc)}/printers/${encodeURIComponent(requireId(printerId, "printerId"))}/rpc`,
      query: this.#hintQuery(),
      body: { action },
      signal: options.signal,
    });
    const body = isRecord(res.body) ? res.body : {};
    if (typeof body.rpc_id !== "string") throw invalidResponse("RPC response is missing `rpc_id`.", res.requestId);
    return { rpc_id: body.rpc_id, action: (typeof body.action === "string" ? body.action : action) as SafeRpcAction };
  }

  /** `POST /v1/validate/zpl` — ZPL II + GS1-128 check-digit validation, optional 203↔300 DPI scaling. */
  async validateZpl(zpl: string, opts: { sourceDpi?: 203 | 300; targetDpi?: 203 | 300; signal?: AbortSignal } = {}): Promise<ValidateZplResult> {
    const body: Record<string, unknown> = { zpl };
    if (opts.sourceDpi !== undefined) body.source_dpi = opts.sourceDpi;
    if (opts.targetDpi !== undefined) body.target_dpi = opts.targetDpi;
    const res = await this.#request<unknown>({ method: "POST", path: "/v1/validate/zpl", body, safe: true, signal: opts.signal });
    const raw = isRecord(res.body) ? res.body : {};
    if (!isRecord(raw.validation)) throw invalidResponse("Validation response is missing `validation`.", res.requestId);
    const out: ValidateZplResult = { validation: raw.validation as unknown as ValidateZplResult["validation"] };
    if (isRecord(raw.conversion)) out.conversion = raw.conversion as unknown as NonNullable<ValidateZplResult["conversion"]>;
    return out;
  }

  /** Convenience re-export of {@link verifyWebhookSignature}. */
  verifyWebhookSignature(rawBody: string | ArrayBuffer | Uint8Array, signatureHeader: string | null | undefined, secret: string): Promise<boolean> {
    return verifyWebhookSignature(rawBody, signatureHeader, secret);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  #location(locationId: string | undefined): string {
    const loc = locationId ?? this.defaultLocationId;
    if (!loc) {
      throw new SpoolGridApiError({
        code: "CONFIGURATION_ERROR",
        status: 0,
        message: "No locationId given and the client has no defaultLocationId.",
      });
    }
    return loc;
  }

  #hintQuery(): Record<string, string> {
    return { location_hint: this.defaultLocationHint };
  }

  #resolveIdempotencyKey(key: string | false | undefined): string | undefined {
    if (key === false) return undefined;
    if (typeof key === "string") {
      if (key.length === 0 || key.length > 255) {
        throw new SpoolGridApiError({ code: "INVALID_REQUEST", status: 0, message: "Idempotency-Key must be 1–255 characters." });
      }
      return key;
    }
    return this.#autoIdempotencyKeys ? newIdempotencyKey() : undefined;
  }

  async #jobAction(
    jobId: string,
    action: "reroute" | "cancel" | "reprint",
    locationId: string | undefined,
    body: unknown,
    options: RequestOptions,
  ): Promise<JobRecord> {
    const loc = this.#location(locationId);
    const res = await this.#request<unknown>({
      method: "POST",
      path: `/v1/locations/${encodeURIComponent(loc)}/jobs/${encodeURIComponent(requireId(jobId, "jobId"))}/${action}`,
      query: this.#hintQuery(),
      body: body ?? {},
      signal: options.signal,
    });
    return expectJob(isRecord(res.body) ? res.body.job : undefined, res.requestId);
  }

  #url(path: string, query?: InternalRequest["query"]): string {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  #backoff(attempt: number, retryAfter: string | null): number {
    const { baseDelayMs, maxDelayMs } = this.#retry;
    if (retryAfter) {
      const seconds = Number(retryAfter);
      const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(ms) && ms >= 0) return Math.min(ms, maxDelayMs);
    }
    // Exponential backoff with full jitter.
    const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    return Math.floor(Math.random() * ceiling);
  }

  async #request<T>(req: InternalRequest): Promise<InternalResponse<T>> {
    const retryable = req.safe === true || req.idempotencyKey !== undefined;
    const maxAttempts = retryable ? this.#retry.maxRetries + 1 : 1;
    const url = this.#url(req.path, req.query);

    // Only CORS-safelisted or relay-allowed headers, so browser preflights succeed.
    const headers: Record<string, string> = { Accept: "application/json" };
    if (req.auth !== false) headers.Authorization = `Bearer ${this.#apiKey}`;
    if (req.body !== undefined) headers["Content-Type"] = "application/json";
    if (req.idempotencyKey !== undefined) headers["Idempotency-Key"] = req.idempotencyKey;
    const payload = req.body === undefined ? undefined : JSON.stringify(req.body);

    let lastError: SpoolGridApiError | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (req.signal?.aborted) throw abortedError(req.signal, req.idempotencyKey, attempt - 1);

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);
      const onAbort = () => controller.abort();
      req.signal?.addEventListener("abort", onAbort, { once: true });

      let response: Response;
      try {
        response = await this.#fetch(url, { method: req.method, headers, body: payload, signal: controller.signal });
      } catch (cause) {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        if (req.signal?.aborted) throw abortedError(req.signal, req.idempotencyKey, attempt);
        lastError = new SpoolGridApiError({
          code: timedOut ? "TIMEOUT" : "NETWORK_ERROR",
          status: 0,
          message: timedOut ? `Request timed out after ${this.timeoutMs} ms.` : `Network error: ${String((cause as Error)?.message ?? cause)}`,
          idempotencyKey: req.idempotencyKey,
          attempts: attempt,
          cause,
        });
        if (attempt < maxAttempts) {
          await sleep(this.#backoff(attempt - 1, null));
          continue;
        }
        throw lastError;
      }

      let text = "";
      try {
        text = await response.text();
      } catch (cause) {
        // A broken error body still yields a structured error below; a broken success body cannot.
        if (response.ok) {
          throw new SpoolGridApiError({ code: "NETWORK_ERROR", status: response.status, message: "Failed to read response body.", idempotencyKey: req.idempotencyKey, attempts: attempt, cause });
        }
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
      }

      const requestId = response.headers.get("X-Request-Id") ?? undefined;
      let body: unknown = text;
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          if (response.ok) throw invalidResponse("Response body is not valid JSON.", requestId);
        }
      } else {
        body = undefined;
      }

      if (response.ok) {
        return { status: response.status, body: body as T, requestId, replayed: response.headers.get("Idempotent-Replayed") === "true" };
      }

      lastError = errorFromResponse(response.status, body, requestId, { idempotencyKey: req.idempotencyKey, attempts: attempt });
      if (attempt < maxAttempts && RETRYABLE_STATUSES.has(response.status)) {
        await sleep(this.#backoff(attempt - 1, response.headers.get("Retry-After")));
        continue;
      }
      throw lastError;
    }
    // Unreachable: the loop always returns or throws.
    throw lastError ?? new SpoolGridApiError({ code: "INTERNAL_ERROR", status: 0, message: "Request failed." });
  }
}

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

function requireId(value: string, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new SpoolGridApiError({ code: "INVALID_REQUEST", status: 0, message: `${name} is required.` });
  }
  return value;
}

function invalidResponse(message: string, requestId: string | undefined): SpoolGridApiError {
  return new SpoolGridApiError({ code: "INVALID_RESPONSE", status: 200, message, requestId });
}

function abortedError(signal: AbortSignal, idempotencyKey: string | undefined, attempts: number): SpoolGridApiError {
  return new SpoolGridApiError({
    code: "NETWORK_ERROR",
    status: 0,
    message: "Request was aborted by the caller.",
    idempotencyKey,
    attempts,
    cause: signal.reason,
  });
}

function isJobLike(value: unknown): boolean {
  return isRecord(value) && typeof value.job_id === "string" && typeof value.status === "string";
}

function expectJob(value: unknown, requestId: string | undefined): JobRecord {
  if (!isJobLike(value)) throw invalidResponse("Response is missing a job record.", requestId);
  return value as JobRecord;
}

/** Accepts `{ snapshot: {...} }`, a bare snapshot, or a partial one, and always returns full arrays. */
export function normalizeSnapshot(raw: unknown, fallbackLocationId: string): SiteSnapshot {
  const inner = isRecord(raw) && isRecord(raw.snapshot) ? raw.snapshot : isRecord(raw) ? raw : {};
  return {
    location_id: typeof inner.location_id === "string" ? inner.location_id : fallbackLocationId,
    printers: Array.isArray(inner.printers) ? (inner.printers as SiteSnapshot["printers"]) : [],
    scales: Array.isArray(inner.scales) ? (inner.scales as SiteSnapshot["scales"]) : [],
    recent_jobs: Array.isArray(inner.recent_jobs) ? (inner.recent_jobs.filter(isJobLike) as JobRecord[]) : [],
  };
}
