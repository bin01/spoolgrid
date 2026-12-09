import {
  InlinePayloadLimitBytes,
  PrintBundleRequestSchema,
  PrintJobRequestSchema,
  SafeRpcActionSchema,
  SpoolGridErrorCode,
  scaleZplDpi,
  validateZpl,
  type ApiErrorBody,
  type DocumentSource,
  type LocationHint,
  type WebhookEvent,
} from "@spoolgrid/protocol";
import { z } from "zod";
import {
  authenticateRequest,
  buildSignedBlobPath,
  sha256Hex,
  verifyBlobToken,
  type AuthContext,
} from "./auth";
import { SECURITY_HEADERS, signWebhookPayload, validateSafeExternalUrl } from "./security";
import type { PreparedPayload, RelayFailure, SiteRelayDO } from "./site-relay-do";
import { logJson, resolveLocationHint, siteRelayName, utf8ByteLength } from "./util";

export { SiteRelayDO } from "./site-relay-do";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_VALIDATE_ZPL_BYTES = 1024 * 1024;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Idempotency-Key, Content-Type, X-Idempotency-Key, X-Location-Hint",
  "Access-Control-Expose-Headers": "Idempotent-Replayed, X-Request-Id, X-Content-SHA256",
  "Access-Control-Max-Age": "86400",
};

const ERROR_STATUS: Record<SpoolGridErrorCode, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  INVALID_REQUEST: 400,
  IDEMPOTENCY_CONFLICT: 409,
  LOCATION_NOT_FOUND: 404,
  PRINTER_NOT_FOUND: 404,
  NO_ONLINE_PRINTER_FOR_ROLE: 409,
  AGENT_OFFLINE: 409,
  BLOB_NOT_FOUND: 404,
  BLOB_TOKEN_INVALID: 403,
  TRANSCODE_FAILED: 422,
  JOB_NOT_FOUND: 404,
  INVALID_JOB_TRANSITION: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
};

const ValidateZplRequestSchema = z.object({
  zpl: z.string().min(1),
  source_dpi: z.union([z.literal(203), z.literal(300)]).optional(),
  target_dpi: z.union([z.literal(203), z.literal(300)]).optional(),
});

const RerouteRequestSchema = z.object({ target_printer_id: z.string().min(1) });
const RpcRequestSchema = z.object({ action: SafeRpcActionSchema });

const PrintNodeJobSchema = z.object({
  printerId: z.union([z.string().min(1), z.number()]).transform(String),
  title: z.string().max(256).optional(),
  contentType: z.enum(["raw_base64", "pdf_base64", "pdf_uri"]),
  content: z.string().min(1),
  qty: z.number().int().min(1).max(100).default(1),
  source: z.string().max(256).optional(),
  location_id: z.string().min(1).max(128).optional(),
  role: z.string().min(1).max(64).optional(),
});

class HttpError extends Error {
  constructor(
    readonly code: SpoolGridErrorCode,
    message: string,
    readonly details?: unknown,
    readonly status: number = ERROR_STATUS[code],
  ) {
    super(message);
  }
}

type RelayEnv = Env & {
  BLOBS?: R2Bucket;
  BLOB_FALLBACK?: KVNamespace;
};

interface BlobMeta {
  contentType: string;
  sha256: string;
  org_id: string;
  location_id: string;
}

async function storeBlob(
  env: RelayEnv,
  blobKey: string,
  bytes: Uint8Array,
  meta: BlobMeta,
): Promise<void> {
  if (env.BLOBS) {
    await env.BLOBS.put(blobKey, bytes, {
      httpMetadata: { contentType: meta.contentType },
      customMetadata: {
        sha256: meta.sha256,
        org_id: meta.org_id,
        location_id: meta.location_id,
      },
    });
    return;
  }
  if (env.BLOB_FALLBACK) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await env.BLOB_FALLBACK.put(blobKey, copy.buffer, {
      expirationTtl: 3600,
      metadata: meta,
    });
    return;
  }
  throw new HttpError(
    SpoolGridErrorCode.INTERNAL_ERROR,
    "No blob store (R2 BLOBS or KV BLOB_FALLBACK) is configured.",
    undefined,
    503,
  );
}

async function deleteBlobs(env: RelayEnv, keys: string[]): Promise<void> {
  if (env.BLOBS) {
    await env.BLOBS.delete(keys);
  } else if (env.BLOB_FALLBACK) {
    await Promise.all(keys.map((k) => env.BLOB_FALLBACK!.delete(k)));
  }
}

async function loadBlob(
  env: RelayEnv,
  blobKey: string,
): Promise<{ body: ReadableStream | ArrayBuffer; size: number; contentType: string; sha256?: string; etag?: string } | null> {
  if (env.BLOBS) {
    const object = await env.BLOBS.get(blobKey);
    if (!object) return null;
    return {
      body: object.body,
      size: object.size,
      contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
      sha256: object.customMetadata?.sha256,
      etag: object.httpEtag,
    };
  }
  if (env.BLOB_FALLBACK) {
    const { value, metadata } = await env.BLOB_FALLBACK.getWithMetadata<BlobMeta>(blobKey, "arrayBuffer");
    if (!value) return null;
    return {
      body: value,
      size: value.byteLength,
      contentType: metadata?.contentType ?? "application/octet-stream",
      sha256: metadata?.sha256,
    };
  }
  return null;
}

interface RequestContext {
  request: Request;
  env: RelayEnv;
  ctx: ExecutionContext;
  url: URL;
  requestId: string;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function errorResponse(error: HttpError, requestId: string): Response {
  const body: ApiErrorBody = {
    error: {
      code: error.code,
      message: error.message,
      details: error.details,
      request_id: requestId,
    },
  };
  const headers: Record<string, string> =
    error.status === 401 ? { "WWW-Authenticate": 'Bearer realm="spoolgrid"' } : {};
  return json(body, error.status, headers);
}

function relayFailure(result: RelayFailure): HttpError {
  return new HttpError(result.code, result.message);
}

function withCors(response: Response, requestId: string): Response {
  if (response.status === 101) return response; // WebSocket upgrade
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(CORS_HEADERS)) out.headers.set(name, value);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) out.headers.set(name, value);
  out.headers.set("X-Request-Id", requestId);
  return out;
}

async function requireAuth(rc: RequestContext): Promise<AuthContext> {
  const auth = await authenticateRequest(rc.request, rc.env);
  if (!auth) {
    throw new HttpError(SpoolGridErrorCode.UNAUTHORIZED, "Missing or invalid API key.");
  }
  return auth;
}

async function readJson(request: Request, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const declared = Number.parseInt(request.headers.get("Content-Length") ?? "0", 10);
  if (declared > maxBytes) {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Request body is too large.", undefined, 413);
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Request body could not be read.");
  }
  if (text.length > maxBytes) {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Request body is too large.", undefined, 413);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Request body must be valid JSON.");
  }
}

function parseBody<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(
      SpoolGridErrorCode.INVALID_REQUEST,
      "Request body failed validation.",
      parsed.error.issues,
    );
  }
  return parsed.data;
}

function idempotencyKeyOf(request: Request): string | undefined {
  const key =
    request.headers.get("Idempotency-Key") ?? request.headers.get("X-Idempotency-Key");
  if (!key) return undefined;
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new HttpError(
      SpoolGridErrorCode.INVALID_REQUEST,
      `Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`,
    );
  }
  return key;
}

function checkLocationId(value: string | null | undefined): string {
  if (!value || value.length > 128) {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "A valid location_id is required.");
  }
  return value;
}

/** One SiteRelayDO per warehouse, always obtained with a deterministic locationHint. */
function relayStub(
  env: Env,
  auth: AuthContext,
  locationId: string,
  locationHint: LocationHint,
): DurableObjectStub<SiteRelayDO> {
  const id = env.SITE_RELAY.idFromName(siteRelayName(auth.orgId, locationId));
  return env.SITE_RELAY.get(id, { locationHint });
}

function hintFromRequest(rc: RequestContext): LocationHint {
  return resolveLocationHint(
    rc.url.searchParams.get("location_hint") ?? rc.request.headers.get("X-Location-Hint"),
  );
}

function decodeBase64(value: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value.replace(/\s+/g, ""));
  } catch {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Document content is not valid base64.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

interface PreparedDocument {
  prepared: PreparedPayload;
  /** The source with its payload removed; the payload travels separately. */
  source: DocumentSource;
}

/**
 * Small payloads ride inline to the DO; anything over 256 KiB is stored in R2
 * and handed to agents as a relay-proxied, HMAC-signed `/v1/blobs/:id` path.
 */
async function prepareDocument(
  env: RelayEnv,
  auth: AuthContext,
  locationId: string,
  source: DocumentSource,
): Promise<PreparedDocument> {
  let stored: string;
  let bytes: Uint8Array;
  let contentType: string;
  let stripped: DocumentSource;
  switch (source.type) {
    case "pdf_url": {
      const badUrl = validateSafeExternalUrl(source.url, env.ENVIRONMENT === "development");
      if (badUrl) {
        throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, `Invalid pdf_url: ${badUrl}`);
      }
      return {
        prepared: { payloadBytes: 0, inlinePayload: source.url },
        source,
      };
    }
    case "raw_zpl":
      stored = source.data;
      bytes = new TextEncoder().encode(source.data);
      contentType = "text/plain; charset=utf-8";
      stripped = { ...source, data: "" };
      break;
    case "pdf_base64":
      stored = source.data;
      bytes = decodeBase64(source.data);
      contentType = "application/pdf";
      stripped = { ...source, data: "" };
      break;
    case "raw_escpos":
      stored = source.data_base64;
      bytes = decodeBase64(source.data_base64);
      contentType = "application/octet-stream";
      stripped = { ...source, data_base64: "" };
      break;
  }

  if (utf8ByteLength(stored) <= InlinePayloadLimitBytes) {
    return {
      prepared: { payloadBytes: bytes.byteLength, inlinePayload: stored },
      source: stripped,
    };
  }

  const blobKey = `blob_${crypto.randomUUID().replaceAll("-", "")}`;
  const blobSha256 = await sha256Hex(bytes);
  await storeBlob(env, blobKey, bytes, {
    contentType,
    sha256: blobSha256,
    org_id: auth.orgId,
    location_id: locationId,
  });
  const signed = await buildSignedBlobPath(blobKey, env.BLOB_SIGNING_SECRET);
  return {
    prepared: {
      blobKey,
      blobPath: signed.path,
      blobSha256,
      payloadBytes: bytes.byteLength,
    },
    source: stripped,
  };
}

function discardBlobs(rc: RequestContext, docs: PreparedDocument[]): void {
  const keys = docs.flatMap((doc) => (doc.prepared.blobKey ? [doc.prepared.blobKey] : []));
  if (keys.length > 0) rc.ctx.waitUntil(deleteBlobs(rc.env, keys));
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function createJob(rc: RequestContext): Promise<Response> {
  const auth = await requireAuth(rc);
  const request = parseBody(PrintJobRequestSchema, await readJson(rc.request));
  const idempotencyKey = idempotencyKeyOf(rc.request);
  const doc = await prepareDocument(rc.env, auth, request.location_id, request.source);

  const stub = relayStub(rc.env, auth, request.location_id, request.location_hint);
  const result = await stub.enqueueJob({
    orgId: auth.orgId,
    idempotencyKey,
    request: { ...request, source: doc.source },
    ...doc.prepared,
  });
  if (!result.ok || result.deduplicated) discardBlobs(rc, [doc]);
  if (!result.ok) throw relayFailure(result);
  return json(
    { job: result.job, deduplicated: result.deduplicated },
    result.deduplicated ? 200 : 202,
    result.deduplicated ? { "Idempotent-Replayed": "true" } : {},
  );
}

async function createBundle(rc: RequestContext): Promise<Response> {
  const auth = await requireAuth(rc);
  const request = parseBody(PrintBundleRequestSchema, await readJson(rc.request));
  const idempotencyKey = idempotencyKeyOf(rc.request);
  const docs = await Promise.all(
    request.documents.map((doc) =>
      prepareDocument(rc.env, auth, request.location_id, doc.source),
    ),
  );

  const stub = relayStub(rc.env, auth, request.location_id, request.location_hint);
  const result = await stub.enqueueBundle({
    orgId: auth.orgId,
    idempotencyKey,
    request: {
      ...request,
      documents: request.documents.map((doc, index) => ({
        ...doc,
        source: docs[index]!.source,
      })),
    },
    preparedDocs: docs.map((doc) => doc.prepared),
  });
  if (!result.ok || result.deduplicated) discardBlobs(rc, docs);
  if (!result.ok) throw relayFailure(result);
  return json(
    { bundle: result.bundle, jobs: result.jobs, deduplicated: result.deduplicated },
    result.deduplicated ? 200 : 202,
    result.deduplicated ? { "Idempotent-Replayed": "true" } : {},
  );
}

async function locationRoute(
  rc: RequestContext,
  locationIdRaw: string,
  rest: string[],
): Promise<Response | null> {
  const { request } = rc;
  const method = request.method;
  const [resource, resourceId, action] = rest;
  const known =
    (method === "GET" && rest.length === 1 && (resource === "status" || resource === "jobs")) ||
    (method === "GET" && rest.length === 2 && resource === "jobs") ||
    (method === "POST" &&
      rest.length === 3 &&
      ((resource === "jobs" && ["reroute", "cancel", "reprint"].includes(action ?? "")) ||
        (resource === "printers" && action === "rpc")));
  if (!known) return null;

  const auth = await requireAuth(rc);
  const locationId = checkLocationId(locationIdRaw);
  const stub = relayStub(rc.env, auth, locationId, hintFromRequest(rc));

  if (method === "GET" && resource === "status") {
    const snapshot = await stub.getSnapshot();
    return json({ snapshot: { ...snapshot, location_id: locationId } });
  }
  if (method === "GET" && resource === "jobs" && resourceId === undefined) {
    const limitRaw = rc.url.searchParams.get("limit");
    const limit = limitRaw === null ? undefined : Number.parseInt(limitRaw, 10);
    if (limit !== undefined && !(limit >= 1)) {
      throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "limit must be a positive integer.");
    }
    return json({ jobs: await stub.listJobs(limit) });
  }
  if (method === "GET" && resource === "jobs" && resourceId !== undefined) {
    const job = await stub.getJob(resourceId);
    if (!job) throw new HttpError(SpoolGridErrorCode.JOB_NOT_FOUND, `Job ${resourceId} not found.`);
    return json({ job });
  }
  if (resource === "jobs" && resourceId !== undefined) {
    let result;
    if (action === "reroute") {
      const body = parseBody(RerouteRequestSchema, await readJson(request));
      result = await stub.rerouteJob(resourceId, body.target_printer_id);
    } else if (action === "cancel") {
      result = await stub.cancelJob(resourceId);
    } else {
      result = await stub.reprintJob(resourceId);
    }
    if (!result.ok) throw relayFailure(result);
    return json({ job: result.job }, action === "reprint" ? 202 : 200);
  }
  if (resource === "printers" && resourceId !== undefined) {
    const body = parseBody(RpcRequestSchema, await readJson(request));
    const result = await stub.triggerSafeRpc(resourceId, body.action);
    if (!result.ok) throw relayFailure(result);
    return json({ rpc_id: result.rpc_id, action: body.action }, 202);
  }
  return null;
}

async function serveBlob(rc: RequestContext, blobKey: string): Promise<Response> {
  const token = rc.url.searchParams.get("token") ?? "";
  if (!(await verifyBlobToken(blobKey, token, rc.env.BLOB_SIGNING_SECRET))) {
    throw new HttpError(
      SpoolGridErrorCode.BLOB_TOKEN_INVALID,
      "Blob token is missing, invalid, or expired.",
    );
  }
  const object = await loadBlob(rc.env, blobKey);
  if (!object) {
    throw new HttpError(SpoolGridErrorCode.BLOB_NOT_FOUND, "Blob not found.");
  }
  const headers = new Headers({
    "Content-Type": object.contentType,
    "Content-Length": String(object.size),
    "Cache-Control": "private, no-store",
  });
  if (object.etag) headers.set("ETag", object.etag);
  if (object.sha256) headers.set("X-Content-SHA256", object.sha256);
  return new Response(object.body, { headers });
}

async function validateZplRoute(rc: RequestContext): Promise<Response> {
  const body = parseBody(
    ValidateZplRequestSchema,
    await readJson(rc.request, MAX_VALIDATE_ZPL_BYTES),
  );
  const validation = validateZpl(body.zpl);
  const sourceDpi = body.source_dpi ?? validation.detected_dpi_hint ?? 203;
  const response: Record<string, unknown> = { validation };
  if (body.target_dpi !== undefined) {
    response.conversion = {
      source_dpi: sourceDpi,
      target_dpi: body.target_dpi,
      converted: sourceDpi !== body.target_dpi,
      zpl: scaleZplDpi(body.zpl, sourceDpi, body.target_dpi),
    };
  }
  return json(response);
}

async function upgradeWebSocket(
  rc: RequestContext,
  kind: "agent" | "weblink" | "inspector",
): Promise<Response> {
  if (rc.request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    throw new HttpError(
      SpoolGridErrorCode.INVALID_REQUEST,
      "Expected a WebSocket upgrade request.",
      undefined,
      426,
    );
  }
  const auth = await requireAuth(rc);
  const params = rc.url.searchParams;
  const locationId = checkLocationId(params.get("location_id"));

  // Forward only known parameters; the API key never reaches the DO.
  const forward = new URL(`https://site-relay.internal/ws/${kind}`);
  forward.searchParams.set("location_id", locationId);
  forward.searchParams.set("org_id", auth.orgId);
  const allowed =
    kind === "agent"
      ? ["agent_id", "station_id"]
      : kind === "weblink"
        ? ["printer_id", "agent_id", "station_id", "dpi", "name", "model", "roles"]
        : [];
  for (const name of allowed) {
    const value = params.get(name);
    if (value !== null) forward.searchParams.set(name, value);
  }
  if (kind === "agent" && !params.get("agent_id")) {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "agent_id is required.");
  }
  if (kind === "weblink" && !(params.get("printer_id") || params.get("agent_id"))) {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "printer_id is required.");
  }

  const stub = relayStub(rc.env, auth, locationId, hintFromRequest(rc));
  return stub.fetch(
    new Request(forward, { headers: { Upgrade: "websocket" } }),
  );
}

// ---------------------------------------------------------------------------
// PrintNode drop-in compatibility shim
// ---------------------------------------------------------------------------

function compatLocation(rc: RequestContext, fromBody?: string): string {
  return checkLocationId(
    rc.url.searchParams.get("location_id") ??
      fromBody ??
      rc.request.headers.get("X-SpoolGrid-Location"),
  );
}

async function printNodePrinters(rc: RequestContext): Promise<Response> {
  const auth = await requireAuth(rc);
  const locationId = compatLocation(rc);
  const snapshot = await relayStub(rc.env, auth, locationId, hintFromRequest(rc)).getSnapshot();
  return json(
    snapshot.printers.map((printer) => ({
      id: printer.printer_id,
      computer: {
        id: printer.agent_id,
        name: printer.station_id,
        state: printer.telemetry.status === "offline" ? "disconnected" : "connected",
      },
      name: printer.name,
      description: printer.model,
      capabilities: {
        dpis: [`${printer.capabilities.dpi}x${printer.capabilities.dpi}`],
        protocol: printer.capabilities.protocol,
        transport: printer.capabilities.transport,
      },
      default: false,
      createTimestamp: new Date(printer.telemetry.updated_at_ms).toISOString(),
      state: printer.telemetry.status === "online" ? "online" : printer.telemetry.status,
    })),
  );
}

async function printNodeScales(rc: RequestContext): Promise<Response> {
  const auth = await requireAuth(rc);
  const locationId = compatLocation(rc);
  const snapshot = await relayStub(rc.env, auth, locationId, hintFromRequest(rc)).getSnapshot();
  const now = Date.now();
  return json(
    snapshot.scales.map((scale, index) => ({
      // PrintNode reports mass in micrograms and measurements in billionths of a unit.
      mass: [Math.round(scale.weight_grams * 1_000_000), null],
      deviceName: scale.scale_id,
      deviceNum: index,
      computerId: scale.agent_id,
      vendor: scale.model,
      product: scale.model,
      count: null,
      measurement: {
        g: Math.round(scale.weight_grams * 1_000_000_000),
        oz: Math.round(scale.weight_oz * 1_000_000_000),
        lb: Math.round(scale.weight_lb * 1_000_000_000),
      },
      clientReportedCreateTimestamp: new Date(scale.timestamp_ms).toISOString(),
      ageOfData: Math.max(0, now - scale.timestamp_ms),
      stable: scale.stable,
    })),
  );
}

async function printNodePrintJob(rc: RequestContext): Promise<Response> {
  const auth = await requireAuth(rc);
  const body = parseBody(PrintNodeJobSchema, await readJson(rc.request));
  const locationId = compatLocation(rc, body.location_id);

  let source: z.input<typeof PrintJobRequestSchema>["source"];
  if (body.contentType === "pdf_uri") {
    source = { type: "pdf_url", url: body.content };
  } else if (body.contentType === "pdf_base64") {
    source = { type: "pdf_base64", data: body.content };
  } else {
    // PrintNode "raw" is whatever the printer speaks: ZPL text or ESC/POS bytes.
    const text = new TextDecoder().decode(decodeBase64(body.content));
    source = text.includes("^XA")
      ? { type: "raw_zpl", data: text }
      : { type: "raw_escpos", data_base64: body.content };
  }
  const metadata: Record<string, string> = { compat: "printnode" };
  if (body.title) metadata.title = body.title;
  if (body.source) metadata.source = body.source;

  const request = parseBody(PrintJobRequestSchema, {
    location_id: locationId,
    location_hint: hintFromRequest(rc),
    role: body.role ?? "printnode_compat",
    printer_id: body.printerId,
    source,
    copies: body.qty,
    metadata,
  });
  const doc = await prepareDocument(rc.env, auth, locationId, request.source);
  const result = await relayStub(rc.env, auth, locationId, request.location_hint).enqueueJob({
    orgId: auth.orgId,
    idempotencyKey: idempotencyKeyOf(rc.request),
    request: { ...request, source: doc.source },
    ...doc.prepared,
  });
  if (!result.ok || result.deduplicated) discardBlobs(rc, [doc]);
  if (!result.ok) throw relayFailure(result);
  // PrintNode answers 201 with the bare print job id.
  return json(result.job.job_id, 201, {
    "X-SpoolGrid-Job-Status": result.job.status,
  });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function route(rc: RequestContext): Promise<Response> {
  const { request, url } = rc;
  const method = request.method;
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (method === "GET" && path === "/health") {
    return json({
      ok: true,
      service: "spoolgrid-relay",
      environment: rc.env.ENVIRONMENT,
      time_ms: Date.now(),
    });
  }
  if (method === "POST" && path === "/v1/jobs") return createJob(rc);
  if (method === "POST" && path === "/v1/bundles") return createBundle(rc);
  if (method === "POST" && path === "/v1/validate/zpl") return validateZplRoute(rc);
  if (method === "GET" && path === "/v1/ws/agent") return upgradeWebSocket(rc, "agent");
  if (method === "GET" && path === "/v1/ws/weblink") return upgradeWebSocket(rc, "weblink");
  if (method === "GET" && path === "/v1/ws/inspector") return upgradeWebSocket(rc, "inspector");
  if (method === "GET" && path === "/compat/printnode/printers") return printNodePrinters(rc);
  if (method === "GET" && path === "/compat/printnode/scales") return printNodeScales(rc);
  if (method === "POST" && path === "/compat/printnode/printjobs") return printNodePrintJob(rc);

  let segments: string[];
  try {
    segments = path.split("/").slice(1).map(decodeURIComponent);
  } catch {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Malformed URL path.");
  }
  if (method === "GET" && segments.length === 3 && segments[0] === "v1" && segments[1] === "blobs") {
    return serveBlob(rc, segments[2]!);
  }
  if (segments.length >= 4 && segments[0] === "v1" && segments[1] === "locations") {
    const response = await locationRoute(rc, segments[2]!, segments.slice(3));
    if (response) return response;
  }
  throw new HttpError(
    SpoolGridErrorCode.INVALID_REQUEST,
    `No route for ${method} ${path}.`,
    undefined,
    404,
  );
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const requestId = request.headers.get("cf-ray") ?? crypto.randomUUID();
    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), requestId);
    }
    try {
      const response = await route({ request, env, ctx, url: new URL(request.url), requestId });
      return withCors(response, requestId);
    } catch (error) {
      if (error instanceof HttpError) {
        return withCors(errorResponse(error, requestId), requestId);
      }
      logJson("error", "unhandled request error", {
        request_id: requestId,
        path: new URL(request.url).pathname,
        error: String(error),
      });
      return withCors(
        errorResponse(
          new HttpError(SpoolGridErrorCode.INTERNAL_ERROR, "Internal error."),
          requestId,
        ),
        requestId,
      );
    }
  },

  /**
   * Webhook queue consumer: looks up subscribed HTTPS endpoints for `event.org_id` in shared KV,
   * signs payloads with HMAC-SHA256 (`SpoolGrid-Signature: t=…,v1=…`), and retries transient 5xx/network errors.
   */
  async queue(batch, env): Promise<void> {
    const cache = new Map<string, Array<{ webhook_id: string; url: string; secret: string; events: string[]; active: boolean }>>();
    const allowLocalDev = env.ENVIRONMENT === "development";

    for (const message of batch.messages) {
      const event = message.body;
      let subs = cache.get(event.org_id);
      if (subs === undefined) {
        try {
          const raw = await env.API_KEYS.get(`wh_org:${event.org_id}`, { type: "json", cacheTtl: 30 });
          subs = Array.isArray(raw) ? raw : [];
        } catch {
          subs = [];
        }
        cache.set(event.org_id, subs);
      }

      const matching = subs.filter(
        (s) => s.active && (s.events.includes("*") || s.events.includes(event.type)),
      );

      if (matching.length === 0) {
        logJson("info", "webhook.no_subscribers", {
          queue: batch.queue,
          sequence_id: event.sequence_id,
          event_id: event.event_id,
          type: event.type,
          org_id: event.org_id,
        });
        message.ack();
        continue;
      }

      const rawBody = JSON.stringify(event);
      const tsSec = Math.floor(Date.now() / 1000);
      let shouldRetry = false;

      for (const sub of matching) {
        const unsafe = validateSafeExternalUrl(sub.url, allowLocalDev);
        if (unsafe) {
          logJson("warn", "webhook.blocked_unsafe_url", { webhook_id: sub.webhook_id, reason: unsafe });
          continue;
        }
        try {
          const signature = await signWebhookPayload(rawBody, sub.secret, tsSec);
          const res = await fetch(sub.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "User-Agent": "SpoolGrid-Webhooks/1.0",
              "SpoolGrid-Signature": signature,
              "X-SpoolGrid-Event": event.type,
              "X-SpoolGrid-Delivery": event.event_id,
            },
            body: rawBody,
            signal: AbortSignal.timeout(8_000),
          });
          logJson(res.ok ? "info" : "warn", "webhook.delivery", {
            webhook_id: sub.webhook_id,
            event_id: event.event_id,
            type: event.type,
            status: res.status,
            attempts: message.attempts,
          });
          if (res.status >= 500 || res.status === 429) shouldRetry = true;
        } catch (err) {
          logJson("warn", "webhook.delivery_error", {
            webhook_id: sub.webhook_id,
            event_id: event.event_id,
            type: event.type,
            attempts: message.attempts,
            error: err instanceof Error ? err.message : String(err),
          });
          shouldRetry = true;
        }
      }

      if (shouldRetry && message.attempts < 5) {
        message.retry({ delaySeconds: Math.min(300, 10 * 2 ** (message.attempts - 1)) });
      } else {
        message.ack();
      }
    }
  },
} satisfies ExportedHandler<Env, WebhookEvent>;
