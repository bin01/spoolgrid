import {
  JobRecordSchema,
  PrinterRecordSchema,
  ScaleReadingSchema,
  type JobRecord,
  type SafeRpcAction,
  type ZplValidationResult,
} from "@spoolgrid/protocol";
import { RELAY_HTTP, SIM_HTTP, getActiveLocation, getAuthToken, statusUrl, type ActiveLocation } from "../config";
import type { PrintBundleInput, PrintJobInput, SimFault, SimStatus, Snapshot } from "./types";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface RawResponse {
  ok: boolean;
  status: number;
  ms: number;
  body: unknown;
  headers: Record<string, string>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function errorFrom(res: RawResponse, fallback: string): ApiError {
  const err = isRecord(res.body) && isRecord(res.body.error) ? res.body.error : undefined;
  const message = typeof err?.message === "string" ? err.message : `${fallback} (HTTP ${res.status})`;
  const code = typeof err?.code === "string" ? err.code : undefined;
  return new ApiError(message, res.status, code, res.body);
}

export async function rawRequest(
  url: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<RawResponse> {
  const headers: Record<string, string> = { Accept: "application/json", ...init.headers };
  let body: string | undefined;
  if (init.body !== undefined) {
    body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
    headers["Content-Type"] ??= "application/json";
  }
  const started = performance.now();
  const res = await fetch(url, {
    method: init.method ?? (body ? "POST" : "GET"),
    headers,
    body,
    signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
  });
  const text = await res.text();
  const ms = Math.round(performance.now() - started);
  let parsed: unknown = text;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  } else {
    parsed = null;
  }
  const outHeaders: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    outHeaders[key] = value;
  });
  return { ok: res.ok, status: res.status, ms, body: parsed, headers: outHeaders };
}

const authHeaders = (extra?: Record<string, string>) => {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}`, ...extra } : { ...extra };
};

async function relayCall(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> },
  label: string,
): Promise<RawResponse> {
  const res = await rawRequest(`${RELAY_HTTP}${path}`, { ...init, headers: authHeaders(init.headers) });
  if (!res.ok) throw errorFrom(res, label);
  return res;
}

export function newIdempotencyKey(prefix = "web"): string {
  const rand = crypto.getRandomValues(new Uint8Array(8));
  const hex = Array.from(rand, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
}

// ---------------------------------------------------------------------------
// Lenient payload normalisation (drop malformed rows rather than the whole frame)
// ---------------------------------------------------------------------------

function parseEach<T>(items: unknown, parse: (item: unknown) => { success: true; data: T } | { success: false }): T[] {
  if (!Array.isArray(items)) return [];
  const out: T[] = [];
  for (const item of items) {
    const r = parse(item);
    if (r.success) out.push(r.data);
  }
  return out;
}

export function normalizeSnapshot(raw: unknown): Snapshot | null {
  if (!isRecord(raw)) return null;
  const src = isRecord(raw.snapshot) ? raw.snapshot : raw;
  if (!Array.isArray(src.printers) && !Array.isArray(src.recent_jobs) && !Array.isArray(src.jobs)) return null;
  return {
    location_id: typeof src.location_id === "string" ? src.location_id : getActiveLocation().location_id,
    printers: parseEach(src.printers, (p) => PrinterRecordSchema.safeParse(p)),
    scales: parseEach(src.scales, (s) => ScaleReadingSchema.safeParse(s)),
    recent_jobs: parseEach(src.recent_jobs ?? src.jobs, (j) => JobRecordSchema.safeParse(j)),
  };
}

/** Pulls any JobRecords out of a relay response (`{ job }`, `{ jobs }`, `{ bundle: { jobs } }`, or a bare record). */
export function extractJobs(body: unknown): JobRecord[] {
  if (!isRecord(body)) return [];
  const direct = JobRecordSchema.safeParse(body);
  if (direct.success) return [direct.data];
  const found: JobRecord[] = [];
  if (body.job !== undefined) found.push(...parseEach([body.job], (j) => JobRecordSchema.safeParse(j)));
  if (Array.isArray(body.jobs)) found.push(...parseEach(body.jobs, (j) => JobRecordSchema.safeParse(j)));
  if (isRecord(body.bundle)) found.push(...extractJobs(body.bundle));
  return found;
}

// ---------------------------------------------------------------------------
// Relay client
// ---------------------------------------------------------------------------

const locPath = (suffix: string, loc: ActiveLocation = getActiveLocation()) =>
  `/v1/locations/${encodeURIComponent(loc.location_id)}${suffix}?location_hint=${loc.location_hint}`;

export const relay = {
  async status(loc: ActiveLocation = getActiveLocation()): Promise<Snapshot> {
    const res = await rawRequest(statusUrl(loc), { headers: authHeaders(), timeoutMs: 4_000 });
    if (!res.ok) throw errorFrom(res, "Status request failed");
    const snap = normalizeSnapshot(res.body);
    if (!snap) throw new ApiError("Unrecognised status payload", res.status, undefined, res.body);
    return snap;
  },

  async createJob(request: PrintJobInput, idempotencyKey = newIdempotencyKey("job")) {
    const res = await relayCall("/v1/jobs", { body: request, headers: { "Idempotency-Key": idempotencyKey } }, "Job submission failed");
    return { res, jobs: extractJobs(res.body), idempotencyKey };
  },

  async createBundle(request: PrintBundleInput, idempotencyKey = newIdempotencyKey("bundle")) {
    const res = await relayCall("/v1/bundles", { body: request, headers: { "Idempotency-Key": idempotencyKey } }, "Bundle submission failed");
    return { res, jobs: extractJobs(res.body), idempotencyKey };
  },

  async reroute(jobId: string, targetPrinterId: string) {
    const res = await relayCall(locPath(`/jobs/${encodeURIComponent(jobId)}/reroute`), { method: "POST", body: { target_printer_id: targetPrinterId } }, "Reroute failed");
    return { res, jobs: extractJobs(res.body) };
  },

  async cancel(jobId: string) {
    const res = await relayCall(locPath(`/jobs/${encodeURIComponent(jobId)}/cancel`), { method: "POST", body: {} }, "Cancel failed");
    return { res, jobs: extractJobs(res.body) };
  },

  /** Relay-side reprint (used when this browser didn't submit the original payload). */
  async reprint(jobId: string) {
    const res = await relayCall(locPath(`/jobs/${encodeURIComponent(jobId)}/reprint`), { method: "POST", body: {} }, "Reprint failed");
    return { res, jobs: extractJobs(res.body) };
  },

  async rpc(printerId: string, action: SafeRpcAction) {
    return relayCall(locPath(`/printers/${encodeURIComponent(printerId)}/rpc`), { method: "POST", body: { action } }, `${action} failed`);
  },

  async validateZpl(zpl: string, sourceDpi?: 203 | 300, targetDpi?: 203 | 300): Promise<{ res: RawResponse; result: ZplValidationResult | null }> {
    const res = await relayCall("/v1/validate/zpl", { method: "POST", body: { zpl, source_dpi: sourceDpi, target_dpi: targetDpi } }, "Validation failed");
    const body = res.body;
    const result = isRecord(body) && isRecord(body.validation) ? (body.validation as unknown as ZplValidationResult) : isRecord(body) && "valid" in body ? (body as unknown as ZplValidationResult) : null;
    return { res, result };
  },
};

// ---------------------------------------------------------------------------
// Simulator control client
// ---------------------------------------------------------------------------

async function simCall(path: string, body: unknown, label: string): Promise<RawResponse> {
  const res = await rawRequest(`${SIM_HTTP}${path}`, { method: "POST", body, timeoutMs: 4_000 });
  if (!res.ok) throw errorFrom(res, label);
  return res;
}

export const sim = {
  async status(): Promise<SimStatus> {
    const res = await rawRequest(`${SIM_HTTP}/sim/status`, { timeoutMs: 1_500 });
    if (!res.ok || !isRecord(res.body) || res.body.ok !== true) throw errorFrom(res, "Simulator unavailable");
    return res.body as unknown as SimStatus;
  },
  fault(printerId: string, fault: SimFault) {
    return simCall("/sim/fault", { printer_id: printerId, fault }, "Fault injection failed");
  },
  parcel(weightGrams?: number) {
    return simCall("/sim/scale/parcel", weightGrams === undefined ? {} : { weight_grams: weightGrams }, "Scale simulation failed");
  },
  disconnect(durationMs = 5_000) {
    return simCall("/sim/disconnect", { duration_ms: durationMs }, "Disconnect simulation failed");
  },
};

export function describeError(err: unknown): string {
  if (err instanceof ApiError) return err.code ? `${err.code}: ${err.message}` : err.message;
  if (err instanceof DOMException && err.name === "TimeoutError") return "Request timed out";
  if (err instanceof TypeError) return "Network error — is the service running?";
  if (err instanceof Error) return err.message;
  return String(err);
}

/** The same failure in plain words for operator-facing toasts (no error codes). */
export function explainError(err: unknown): string {
  let text: string;
  if (err instanceof ApiError) text = err.message;
  else if (err instanceof DOMException && err.name === "TimeoutError") text = "The request timed out";
  else if (err instanceof TypeError) text = "Couldn't reach the print service";
  else if (err instanceof Error) text = err.message;
  else text = String(err);
  text = text.trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
