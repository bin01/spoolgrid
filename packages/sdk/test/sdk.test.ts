import {
  ConfirmationTierSchema,
  FailoverStrategySchema,
  JobStatusSchema,
  LocationHintSchema,
  PrinterHealthStatusSchema,
  PrinterProtocolSchema,
  PrinterTransportSchema,
  SafeRpcActionSchema,
  SpoolGridErrorCode,
  WebhookEventTypeSchema,
  type JobRecord,
  type PrinterRecord,
} from "@spoolgrid/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  SpoolGridApiError,
  SpoolGridClient,
  diagnosePrinter,
  signWebhookPayload,
  verifyWebhookSignature,
  type SpoolGridClientOptions,
} from "../src/index.js";
import openapi from "../openapi.json";

// ---------------------------------------------------------------------------
// Fixtures & fetch mock
// ---------------------------------------------------------------------------

const job = (over: Partial<JobRecord> = {}): JobRecord => ({
  job_id: "job_01",
  org_id: "org_dev",
  location_id: "loc_nj_3pl_01",
  station_id: "bench_04",
  role: "shipping_label_4x6",
  printer_id: "prn_zebra_bench04",
  status: "queued",
  failover_strategy: "hold_and_notify_operator",
  copies: 1,
  payload_bytes: 120,
  transcode: { applied: false, operations: [], output_format: "zpl" },
  latency: { created_at_ms: 1_700_000_000_000 },
  ...over,
});

const printer: PrinterRecord = {
  printer_id: "prn_zebra_bench04",
  agent_id: "agent_01",
  location_id: "loc_nj_3pl_01",
  station_id: "bench_04",
  name: "Zebra ZD421 (Bench 04)",
  model: "Zebra ZD421-300",
  roles: ["shipping_label_4x6"],
  capabilities: { protocol: "zpl", transport: "tcp_9100", dpi: 300, media_width_mm: 101.6, media_height_mm: 152.4, supports_device_verification: true },
  telemetry: { status: "online", paper_out: false, cover_open: false, ribbon_out: false, paused: false, head_overheat: false, updated_at_ms: 1 },
};

interface Call {
  url: URL;
  init: RequestInit;
  headers: Headers;
  body: unknown;
}

type Responder = (call: Call) => Response | Promise<Response>;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "X-Request-Id": "req_hdr", ...headers } });
}

function errorBody(code: string, message: string, requestId = "req_body") {
  return { error: { code, message, request_id: requestId, details: [{ path: ["role"] }] } };
}

function mockFetch(...responders: Responder[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call: Call = {
      url: new URL(String(input)),
      init,
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const responder = responders[Math.min(calls.length - 1, responders.length - 1)];
    if (!responder) throw new Error("no responder");
    return responder(call);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

function client(fetchImpl: typeof fetch, over: Partial<SpoolGridClientOptions> = {}) {
  return new SpoolGridClient({
    apiKey: "sg_test_key",
    baseUrl: "https://relay.test/",
    defaultLocationId: "loc_nj_3pl_01",
    defaultLocationHint: "enam",
    fetch: fetchImpl,
    retry: { baseDelayMs: 0, maxRetries: 2 },
    ...over,
  });
}

const zplRequest = { role: "shipping_label_4x6", source: { type: "raw_zpl" as const, data: "^XA^FDx^FS^XZ" } };

// ---------------------------------------------------------------------------
// Auth & request shape
// ---------------------------------------------------------------------------

describe("auth and request shape", () => {
  it("sends Bearer auth, JSON body, default location and hint", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ job: job(), deduplicated: false }, 202));
    const res = await client(fetch).printJob(zplRequest, { idempotencyKey: "order-1001" });

    expect(res).toEqual({ job: job(), deduplicated: false });
    const call = calls[0]!;
    expect(call.url.toString()).toBe("https://relay.test/v1/jobs");
    expect(call.init.method).toBe("POST");
    expect(call.headers.get("Authorization")).toBe("Bearer sg_test_key");
    expect(call.headers.get("Content-Type")).toBe("application/json");
    expect(call.headers.get("Idempotency-Key")).toBe("order-1001");
    expect(call.body).toMatchObject({ location_id: "loc_nj_3pl_01", location_hint: "enam", role: "shipping_label_4x6" });
  });

  it("only sends headers the relay's CORS policy allows", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ job: job(), deduplicated: false }, 202));
    await client(fetch).printJob(zplRequest);
    const allowed = new Set(["authorization", "idempotency-key", "content-type", "accept"]);
    for (const [name] of calls[0]!.headers) expect(allowed.has(name)).toBe(true);
  });

  it("does not send Authorization to /health", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ ok: true, service: "spoolgrid-relay", environment: "dev", time_ms: 5 }));
    await expect(client(fetch).health()).resolves.toEqual({ ok: true, service: "spoolgrid-relay", environment: "dev", time_ms: 5 });
    expect(calls[0]!.headers.has("Authorization")).toBe(false);
  });

  it("auto-generates an Idempotency-Key for print submissions by default", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ job: job(), deduplicated: false }, 202));
    await client(fetch).printJob(zplRequest);
    expect(calls[0]!.headers.get("Idempotency-Key")).toMatch(/^sg_sdk_[0-9a-f]{32}$/);
  });

  it("routes location-scoped calls with encoded ids and location_hint", async () => {
    const { fetch, calls } = mockFetch(
      () => jsonResponse({ job: job({ status: "rerouted" }) }),
      () => jsonResponse({ job: job({ status: "cancelled" }) }),
      () => jsonResponse({ job: job() }, 202),
      () => jsonResponse({ rpc_id: "rpc_1", action: "calibrate_zpl_media" }, 202),
      () => jsonResponse({ job: job() }),
    );
    const c = client(fetch);
    await c.rerouteJob("job/01", "prn_b", "loc 2");
    await c.cancelJob("job_01");
    await c.reprintJob("job_01");
    await expect(c.triggerPrinterRpc("prn_zebra_bench04", "calibrate_zpl_media")).resolves.toEqual({ rpc_id: "rpc_1", action: "calibrate_zpl_media" });
    await c.getJob("job_01");

    expect(calls[0]!.url.pathname).toBe("/v1/locations/loc%202/jobs/job%2F01/reroute");
    expect(calls[0]!.body).toEqual({ target_printer_id: "prn_b" });
    expect(calls[1]!.url.pathname).toBe("/v1/locations/loc_nj_3pl_01/jobs/job_01/cancel");
    expect(calls[2]!.url.pathname).toBe("/v1/locations/loc_nj_3pl_01/jobs/job_01/reprint");
    expect(calls[3]!.url.pathname).toBe("/v1/locations/loc_nj_3pl_01/printers/prn_zebra_bench04/rpc");
    expect(calls[3]!.body).toEqual({ action: "calibrate_zpl_media" });
    expect(calls[4]!.init.method).toBe("GET");
    for (const call of calls) expect(call.url.searchParams.get("location_hint")).toBe("enam");
  });

  it("requires a location when no default is configured", async () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const c = new SpoolGridClient({ apiKey: "k", fetch });
    await expect(c.listJobs()).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" });
  });

  it("rejects an empty API key", () => {
    expect(() => new SpoolGridClient({ apiKey: " " })).toThrow(SpoolGridApiError);
  });
});

// ---------------------------------------------------------------------------
// Retry safety
// ---------------------------------------------------------------------------

describe("idempotent retry safety", () => {
  it("retries 503 when an Idempotency-Key is set, reusing the same key", async () => {
    const { fetch, calls } = mockFetch(
      () => jsonResponse(errorBody("INTERNAL_ERROR", "busy"), 503),
      () => jsonResponse(errorBody("INTERNAL_ERROR", "busy"), 502),
      () => jsonResponse({ job: job(), deduplicated: true }, 200, { "Idempotent-Replayed": "true" }),
    );
    const res = await client(fetch).printJob(zplRequest, { idempotencyKey: "order-42" });
    expect(res.deduplicated).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.headers.get("Idempotency-Key"))).toEqual(["order-42", "order-42", "order-42"]);
  });

  it("NEVER retries 503 without an Idempotency-Key", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(errorBody("INTERNAL_ERROR", "busy"), 503));
    const c = client(fetch, { autoIdempotencyKeys: false });
    await expect(c.printJob(zplRequest)).rejects.toMatchObject({ status: 503, attempts: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.has("Idempotency-Key")).toBe(false);
  });

  it("NEVER retries when the caller opts out with idempotencyKey: false", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(errorBody("INTERNAL_ERROR", "busy"), 503));
    await expect(client(fetch).printBundle({ station_id: "bench_04", documents: [zplRequest] }, { idempotencyKey: false })).rejects.toBeInstanceOf(SpoolGridApiError);
    expect(calls).toHaveLength(1);
  });

  it("never retries non-idempotent operator actions (reprint, RPC)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(errorBody("INTERNAL_ERROR", "busy"), 503));
    const c = client(fetch);
    await expect(c.reprintJob("job_01")).rejects.toMatchObject({ status: 503 });
    await expect(c.triggerPrinterRpc("prn", "resume_printer")).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(2);
  });

  it("retries 429 / 504 for safe GETs and gives up after maxRetries", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(errorBody("RATE_LIMITED", "slow down"), 429, { "Retry-After": "0" }));
    await expect(client(fetch).listJobs()).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429, attempts: 3 });
    expect(calls).toHaveLength(3);
  });

  it("does not retry non-retryable statuses even with a key", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(errorBody("INVALID_REQUEST", "bad"), 400));
    await expect(client(fetch).printJob(zplRequest, { idempotencyKey: "k1" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    const { fetch: fetch500, calls: calls500 } = mockFetch(() => jsonResponse(errorBody("INTERNAL_ERROR", "boom"), 500));
    await expect(client(fetch500).printJob(zplRequest, { idempotencyKey: "k2" })).rejects.toMatchObject({ status: 500 });
    expect(calls).toHaveLength(1);
    expect(calls500).toHaveLength(1);
  });

  it("retries network errors only when idempotent", async () => {
    let n = 0;
    const flaky = (async () => {
      n++;
      if (n === 1) throw new TypeError("fetch failed");
      return jsonResponse({ job: job(), deduplicated: false }, 202);
    }) as unknown as typeof fetch;
    await expect(client(flaky).printJob(zplRequest, { idempotencyKey: "k" })).resolves.toMatchObject({ job: { job_id: "job_01" } });
    expect(n).toBe(2);

    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(client(down).cancelJob("job_01")).rejects.toMatchObject({ code: "NETWORK_ERROR", status: 0 });
    expect(down).toHaveBeenCalledTimes(1);
  });

  it("times out a hung request", async () => {
    const hang = ((_: unknown, init: RequestInit) =>
      new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))) as unknown as typeof fetch;
    await expect(client(hang, { timeoutMs: 10, retry: { maxRetries: 0 } }).health()).rejects.toMatchObject({ code: "TIMEOUT" });
  });
});

// ---------------------------------------------------------------------------
// Error parsing
// ---------------------------------------------------------------------------

describe("error parsing", () => {
  it("maps the relay error envelope onto SpoolGridApiError", async () => {
    const { fetch } = mockFetch(() => jsonResponse(errorBody(SpoolGridErrorCode.NO_ONLINE_PRINTER_FOR_ROLE, "No online printer for role shipping_label_4x6.", "req_abc"), 409));
    const err = await client(fetch).printJob(zplRequest, { idempotencyKey: "k" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SpoolGridApiError);
    const apiErr = err as SpoolGridApiError;
    expect(apiErr.code).toBe("NO_ONLINE_PRINTER_FOR_ROLE");
    expect(apiErr.status).toBe(409);
    expect(apiErr.requestId).toBe("req_abc");
    expect(apiErr.details).toEqual([{ path: ["role"] }]);
    expect(apiErr.idempotencyKey).toBe("k");
    expect(apiErr.message).toMatch(/No online printer/);
    expect(apiErr.toJSON()).toMatchObject({ code: "NO_ONLINE_PRINTER_FOR_ROLE", request_id: "req_abc" });
  });

  it("falls back to the X-Request-Id header and status-derived codes for non-JSON errors", async () => {
    const { fetch } = mockFetch(() => new Response("upstream exploded", { status: 401, headers: { "X-Request-Id": "req_hdr" } }));
    const err = (await client(fetch).getJob("job_01").catch((e: unknown) => e)) as SpoolGridApiError;
    expect(err.code).toBe("UNAUTHORIZED");
    expect(err.requestId).toBe("req_hdr");
    expect(err.message).toBe("upstream exploded");
  });

  it("flags malformed success bodies as INVALID_RESPONSE", async () => {
    const { fetch } = mockFetch(() => new Response("<html>", { status: 200 }));
    await expect(client(fetch).getJob("job_01")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    const { fetch: f2 } = mockFetch(() => jsonResponse({ nope: true }));
    await expect(client(f2).getJob("job_01")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
});

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

describe("response normalization", () => {
  it("unwraps { snapshot } and fills missing arrays", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ snapshot: { location_id: "loc_x", printers: [printer] } }));
    const snap = await client(fetch).getLocationStatus("loc_x", "weur");
    expect(snap).toEqual({ location_id: "loc_x", printers: [printer], scales: [], recent_jobs: [] });
    expect(calls[0]!.url.pathname).toBe("/v1/locations/loc_x/status");
    expect(calls[0]!.url.searchParams.get("location_hint")).toBe("weur");
  });

  it("accepts a bare snapshot and defaults location_id", async () => {
    const { fetch } = mockFetch(() => jsonResponse({ printers: [], scales: [], recent_jobs: [job(), { junk: true }] }));
    const snap = await client(fetch).getLocationStatus();
    expect(snap.location_id).toBe("loc_nj_3pl_01");
    expect(snap.recent_jobs).toHaveLength(1);
  });

  it("listJobs unwraps { jobs } and passes limit", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ jobs: [job(), job({ job_id: "job_02" })] }));
    const jobs = await client(fetch).listJobs({ limit: 5 });
    expect(jobs.map((j) => j.job_id)).toEqual(["job_01", "job_02"]);
    expect(calls[0]!.url.searchParams.get("limit")).toBe("5");
    await expect(client(fetch).listJobs({ limit: 0 })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("printBundle returns bundle, jobs and dedup flag", async () => {
    const bundle = { bundle_id: "bnd_1", station_id: "bench_04", status: "open", job_ids: ["job_01", "job_02"], created_at_ms: 1 };
    const { fetch } = mockFetch(() => jsonResponse({ bundle, jobs: [job(), job({ job_id: "job_02", role: "packing_slip_letter" })], deduplicated: false }, 202));
    const res = await client(fetch).printBundle({ station_id: "bench_04", documents: [zplRequest] });
    expect(res.bundle.bundle_id).toBe("bnd_1");
    expect(res.jobs).toHaveLength(2);
    expect(res.deduplicated).toBe(false);
  });

  it("validateZpl posts DPI options and returns validation + conversion", async () => {
    const validation = { valid: true, field_count: 1, barcode_count: 0, gs1_identifiers: [], issues: [] };
    const conversion = { source_dpi: 203, target_dpi: 300, converted: true, zpl: "^XA^XZ" };
    const { fetch, calls } = mockFetch(() => jsonResponse({ validation, conversion }));
    await expect(client(fetch).validateZpl("^XA^XZ", { sourceDpi: 203, targetDpi: 300 })).resolves.toEqual({ validation, conversion });
    expect(calls[0]!.body).toEqual({ zpl: "^XA^XZ", source_dpi: 203, target_dpi: 300 });
  });
});

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

describe("webhook signature verification", () => {
  const secret = "whsec_test_123";
  const body = JSON.stringify({ event_id: "evt_1", sequence_id: 7, type: "job.printed" });
  const now = 1_700_000_000_000;
  const t = Math.floor(now / 1000);

  it("accepts a valid t=,v1= signature", async () => {
    const header = await signWebhookPayload(body, secret, t);
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    await expect(verifyWebhookSignature(body, header, secret, { nowMs: now })).resolves.toBe(true);
    await expect(verifyWebhookSignature(new TextEncoder().encode(body), header, secret, { nowMs: now })).resolves.toBe(true);
  });

  it("rejects tampered bodies, wrong secrets, stale timestamps and garbage", async () => {
    const header = await signWebhookPayload(body, secret, t);
    await expect(verifyWebhookSignature(body.replace("7", "8"), header, secret, { nowMs: now })).resolves.toBe(false);
    await expect(verifyWebhookSignature(body, header, "whsec_other", { nowMs: now })).resolves.toBe(false);
    await expect(verifyWebhookSignature(body, header, secret, { nowMs: now + 301_000 })).resolves.toBe(false);
    await expect(verifyWebhookSignature(body, header, secret, { nowMs: now + 301_000, toleranceSeconds: 0 })).resolves.toBe(true);
    for (const bad of ["", "nonsense", "t=abc,v1=00", `t=${t}`, `t=${t},v1=zz`, null, undefined]) {
      await expect(verifyWebhookSignature(body, bad, secret, { nowMs: now })).resolves.toBe(false);
    }
  });

  it("supports secret rotation (multiple v1 entries)", async () => {
    const header = await signWebhookPayload(body, secret, t);
    const rotated = `t=${t},v1=${"0".repeat(64)},${header.split(",")[1]}`;
    await expect(verifyWebhookSignature(body, rotated, secret, { nowMs: now })).resolves.toBe(true);
  });

  it("accepts a bare sha256=<hex> signature over the raw body", async () => {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
    const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
    await expect(verifyWebhookSignature(body, `sha256=${hex}`, secret)).resolves.toBe(true);
    await expect(verifyWebhookSignature(body, hex, secret)).resolves.toBe(true);
    await expect(client(mockFetch().fetch).verifyWebhookSignature(body, hex, secret)).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Diagnostics knowledge base (shared with the MCP server)
// ---------------------------------------------------------------------------

describe("diagnosePrinter", () => {
  it("Zebra ZD421 cover open → latch steps + human-approved resume", () => {
    const d = diagnosePrinter({ model: "Zebra ZD421-300", protocol: "zpl", transport: "tcp_9100", status: "cover_open", telemetry: { cover_open: true, paused: true } });
    expect(d.family).toBe("zebra_zd");
    expect(d.issue).toBe("cover_open");
    expect(d.steps[0]).toMatch(/green side clips click/);
    expect(d.recommended_action).toMatchObject({ action: "resume_printer", requires_human_approval: true });
    expect(d.confirmation_tier).toBe("device_verified");
  });

  it("never recommends cancel_job", () => {
    for (const status of PrinterHealthStatusSchema.options) {
      for (const [protocol, transport] of [["zpl", "tcp_9100"], ["raster_thermal", "winspool"], ["pdf_laser", "cups_ipp"]] as const) {
        const d = diagnosePrinter({ model: "Any", protocol, transport, status });
        expect(d.recommended_action?.action).not.toBe("cancel_job");
        if (d.recommended_action) expect(d.available_actions).toContain(d.recommended_action.action);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// OpenAPI 3.1 contract
// ---------------------------------------------------------------------------

describe("openapi.json", () => {
  const spec = openapi as unknown as Record<string, any>;

  it("is a structurally valid OpenAPI 3.1.0 document", () => {
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info).toMatchObject({ title: expect.any(String), version: expect.any(String) });
    expect(spec.components.securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer" });
    expect(Array.isArray(spec.servers) && spec.servers.length > 0).toBe(true);
    expect(spec.webhooks).toBeTypeOf("object");
  });

  it("documents every relay route", () => {
    const expected: Array<[string, string]> = [
      ["/health", "get"],
      ["/v1/jobs", "post"],
      ["/v1/bundles", "post"],
      ["/v1/validate/zpl", "post"],
      ["/v1/locations/{location_id}/status", "get"],
      ["/v1/locations/{location_id}/jobs", "get"],
      ["/v1/locations/{location_id}/jobs/{job_id}", "get"],
      ["/v1/locations/{location_id}/jobs/{job_id}/reroute", "post"],
      ["/v1/locations/{location_id}/jobs/{job_id}/cancel", "post"],
      ["/v1/locations/{location_id}/jobs/{job_id}/reprint", "post"],
      ["/v1/locations/{location_id}/printers/{printer_id}/rpc", "post"],
      ["/v1/blobs/{blob_id}", "get"],
      ["/v1/ws/agent", "get"],
      ["/v1/ws/weblink", "get"],
      ["/v1/ws/inspector", "get"],
      ["/compat/printnode/printers", "get"],
      ["/compat/printnode/scales", "get"],
      ["/compat/printnode/printjobs", "post"],
    ];
    for (const [path, method] of expected) expect(spec.paths[path]?.[method], `${method.toUpperCase()} ${path}`).toBeDefined();
  });

  it("has unique operationIds, responses on every operation, and declared path params", () => {
    const ids = new Set<string>();
    for (const [path, item] of Object.entries<Record<string, any>>(spec.paths)) {
      for (const [method, op] of Object.entries<any>(item)) {
        expect(op.operationId, `${method} ${path}`).toBeTypeOf("string");
        expect(ids.has(op.operationId)).toBe(false);
        ids.add(op.operationId);
        expect(Object.keys(op.responses ?? {}).length).toBeGreaterThan(0);
        const declared = new Set(
          (op.parameters ?? [])
            .map((p: any) => (p.$ref ? resolve(p.$ref) : p))
            .filter((p: any) => p.in === "path")
            .map((p: any) => p.name),
        );
        for (const [, name] of path.matchAll(/\{([^}]+)\}/g)) expect(declared.has(name), `${path} declares {${name}}`).toBe(true);
      }
    }
    // Every SDK method maps to a documented operation.
    for (const id of ["health", "getLocationStatus", "printJob", "printBundle", "getJob", "listJobs", "rerouteJob", "cancelJob", "reprintJob", "triggerPrinterRpc", "validateZpl"]) {
      expect(ids.has(id), id).toBe(true);
      expect(typeof (SpoolGridClient.prototype as unknown as Record<string, unknown>)[id]).toBe("function");
    }
  });

  function resolve(ref: string): any {
    expect(ref.startsWith("#/")).toBe(true);
    return ref
      .slice(2)
      .split("/")
      .reduce<any>((node, key) => node?.[key.replace(/~1/g, "/").replace(/~0/g, "~")], spec);
  }

  it("resolves every $ref", () => {
    const refs: string[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (k === "$ref" && typeof v === "string") refs.push(v);
          else walk(v);
        }
      }
    };
    walk(spec);
    expect(refs.length).toBeGreaterThan(50);
    for (const ref of refs) expect(resolve(ref), ref).toBeDefined();
  });

  it("keeps enums in lock-step with @spoolgrid/protocol", () => {
    const s = spec.components.schemas;
    expect(s.JobStatus.enum).toEqual(JobStatusSchema.options);
    expect(s.PrinterHealthStatus.enum).toEqual(PrinterHealthStatusSchema.options);
    expect(s.PrinterProtocol.enum).toEqual(PrinterProtocolSchema.options);
    expect(s.PrinterTransport.enum).toEqual(PrinterTransportSchema.options);
    expect(s.ConfirmationTier.enum).toEqual(ConfirmationTierSchema.options);
    expect(s.FailoverStrategy.enum).toEqual(FailoverStrategySchema.options);
    expect(s.LocationHint.enum).toEqual(LocationHintSchema.options);
    expect(s.SafeRpcAction.enum).toEqual(SafeRpcActionSchema.options);
    expect(s.WebhookEventType.enum).toEqual(WebhookEventTypeSchema.options);
    expect(s.ErrorCode.enum).toEqual(Object.values(SpoolGridErrorCode));
  });
});
