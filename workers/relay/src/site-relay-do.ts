import { DurableObject } from "cloudflare:workers";
import {
  AgentToRelayMessageSchema,
  PrinterHealthStatusSchema,
  SpoolGridErrorCode,
  WsAttachmentSchema,
  parseZplHostStatus,
  zplHostStatusToTelemetry,
  type AgentToRelayMessage,
  type ConfirmationTier,
  type DocTabOverlay,
  type DocumentSource,
  type FailoverStrategy,
  type InspectorEvent,
  type JobRecord,
  type JobStatus,
  type PrintBundleRequest,
  type PrintJobRequest,
  type PrinterRecord,
  type PrinterTelemetry,
  type RelayToAgentMessage,
  type SafeRpcAction,
  type ScaleReading,
  type TranscodeSummary,
  type WebhookEvent,
  type WebhookEventType,
  type WsAttachment,
} from "@spoolgrid/protocol";
import { buildSignedBlobPath, parseBlobPathExpiry } from "./auth";
import {
  TranscodeError,
  transcodeDocumentForPrinter,
  type TranscodeResult,
} from "./transcode";
import { logJson } from "./util";

// ---------------------------------------------------------------------------
// Public RPC contract
// ---------------------------------------------------------------------------

export interface PreparedPayload {
  blobKey?: string;
  blobPath?: string;
  blobSha256?: string;
  payloadBytes: number;
  inlinePayload?: string;
}

export interface EnqueueJobInput extends PreparedPayload {
  orgId: string;
  idempotencyKey?: string;
  request: PrintJobRequest;
}

export interface EnqueueBundleInput {
  orgId: string;
  idempotencyKey?: string;
  request: PrintBundleRequest;
  preparedDocs: PreparedPayload[];
}

export interface BundleRecord {
  bundle_id: string;
  idempotency_key?: string;
  station_id: string;
  status: "open" | "completed" | "completed_with_failures";
  job_ids: string[];
  created_at_ms: number;
  completed_at_ms?: number;
  metadata?: Record<string, string>;
}

export interface SiteSnapshot {
  location_id: string;
  printers: PrinterRecord[];
  scales: ScaleReading[];
  recent_jobs: JobRecord[];
}

export interface RelayFailure {
  ok: false;
  code: SpoolGridErrorCode;
  message: string;
}

export type RelayResult<T> = ({ ok: true } & T) | RelayFailure;

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

type HeldStatus = "held_printer_fault" | "held_agent_offline";

type JobRow = {
  job_id: string;
  bundle_id: string | null;
  idempotency_key: string | null;
  org_id: string;
  station_id: string | null;
  role: string;
  printer_id: string | null;
  printer_name: string | null;
  agent_id: string | null;
  status: string;
  confirmation_tier: string | null;
  fault_reason: string | null;
  failover_strategy: string;
  max_wait_ms: number;
  copies: number;
  payload_bytes: number;
  blob_key: string | null;
  blob_path: string | null;
  blob_sha256: string | null;
  blob_exp_ms: number;
  source_json: string;
  payload_inline: string | null;
  doc_tab_json: string | null;
  auto_transcode: number;
  transcode_json: string;
  metadata_json: string | null;
  hs_skip: number;
  created_at_ms: number;
  dispatched_at_ms: number | null;
  completed_at_ms: number | null;
  cloud_ms: number | null;
  agent_ms: number | null;
  hardware_ms: number | null;
};

type PrinterRow = {
  printer_id: string;
  agent_id: string;
  station_id: string;
  name: string;
  model: string;
  roles_json: string;
  capabilities_json: string;
  telemetry_json: string;
  status: string;
};

type BundleRow = {
  bundle_id: string;
  idempotency_key: string | null;
  org_id: string;
  station_id: string;
  status: string;
  job_ids_json: string;
  metadata_json: string | null;
  created_at_ms: number;
  completed_at_ms: number | null;
};

type TimerRow = { id: string; due_at_ms: number; kind: string; ref_id: string };

type OutboxRow = {
  seq_id: number;
  type: string;
  data_json: string;
  created_at_ms: number;
};

/** Source descriptor kept without the payload itself. */
type SourceDescriptor =
  | { type: "raw_zpl"; source_dpi: 203 | 300 }
  | { type: "pdf_base64" | "pdf_url"; page_size: "4x6" | "letter" | "a4" }
  | { type: "raw_escpos" };

interface NewJobSpec {
  bundleId?: string;
  idempotencyKey?: string;
  stationId?: string;
  role: string;
  source: SourceDescriptor;
  docTabOverlay?: DocTabOverlay;
  autoTranscode: boolean;
  copies: number;
  strategy: FailoverStrategy;
  maxWaitMs: number;
  metadata?: Record<string, string>;
  payload: {
    inline?: string;
    blobKey?: string;
    blobPath?: string;
    blobSha256?: string;
    blobExpMs: number;
    bytes: number;
  };
}

const OPEN = 1; // WebSocket.readyState OPEN
const INSPECTOR_TAG = "inspector";
const RECENT_JOBS_LIMIT = 50;
const MAX_ATTACHMENT_BYTES = 256;
const OUTBOX_FLUSH_TIMER_ID = "outbox_flush";
const OUTBOX_FLUSH_DELAY_MS = 200;
const OUTBOX_FLUSH_BATCH = 100;
const OUTBOX_RETRY_MAX_MS = 60_000;
const WEBLINK_POLL_MS = 500;
const BLOB_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** Outcome unknown (no ack in time): never auto-resumed, to avoid duplicate labels. */
const ACK_TIMEOUT_REASON = "dispatch_ack_timeout";

const HELD_STATUSES: readonly string[] = ["held_printer_fault", "held_agent_offline"];
const TERMINAL_STATUSES: readonly string[] = [
  "spooled_to_os",
  "device_verified_printed",
  "failed",
  "cancelled",
];

const WEBLINK_RPC_COMMANDS: Record<SafeRpcAction, string> = {
  cancel_job: "~JA",
  calibrate_zpl_media: "~JC",
  resume_printer: "~PS",
  refresh_telemetry: "~HS",
};

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS printers (
    printer_id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    station_id TEXT NOT NULL,
    name TEXT NOT NULL,
    model TEXT NOT NULL,
    roles_json TEXT NOT NULL,
    capabilities_json TEXT NOT NULL,
    telemetry_json TEXT NOT NULL,
    status TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS printers_by_agent ON printers (agent_id);
  CREATE TABLE IF NOT EXISTS scales (
    scale_id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    station_id TEXT NOT NULL,
    reading_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    bundle_id TEXT,
    idempotency_key TEXT,
    org_id TEXT NOT NULL,
    station_id TEXT,
    role TEXT NOT NULL,
    printer_id TEXT,
    printer_name TEXT,
    agent_id TEXT,
    status TEXT NOT NULL,
    confirmation_tier TEXT,
    fault_reason TEXT,
    failover_strategy TEXT NOT NULL,
    max_wait_ms INTEGER NOT NULL,
    copies INTEGER NOT NULL,
    payload_bytes INTEGER NOT NULL,
    blob_key TEXT,
    blob_path TEXT,
    blob_sha256 TEXT,
    blob_exp_ms INTEGER NOT NULL DEFAULT 0,
    source_json TEXT NOT NULL,
    payload_inline TEXT,
    doc_tab_json TEXT,
    auto_transcode INTEGER NOT NULL,
    transcode_json TEXT NOT NULL,
    metadata_json TEXT,
    hs_skip INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    dispatched_at_ms INTEGER,
    completed_at_ms INTEGER,
    cloud_ms INTEGER,
    agent_ms INTEGER,
    hardware_ms INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS jobs_by_idempotency_key
    ON jobs (idempotency_key) WHERE idempotency_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS jobs_by_printer_status ON jobs (printer_id, status);
  CREATE INDEX IF NOT EXISTS jobs_by_bundle ON jobs (bundle_id) WHERE bundle_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS bundles (
    bundle_id TEXT PRIMARY KEY,
    idempotency_key TEXT,
    org_id TEXT NOT NULL,
    station_id TEXT NOT NULL,
    status TEXT NOT NULL,
    job_ids_json TEXT NOT NULL,
    metadata_json TEXT,
    created_at_ms INTEGER NOT NULL,
    completed_at_ms INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS bundles_by_idempotency_key
    ON bundles (idempotency_key) WHERE idempotency_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS timers (
    id TEXT PRIMARY KEY,
    due_at_ms INTEGER NOT NULL,
    kind TEXT NOT NULL,
    ref_id TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS timers_by_due ON timers (due_at_ms);
  CREATE TABLE IF NOT EXISTS outbox (
    seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    data_json TEXT NOT NULL,
    published INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS outbox_unpublished ON outbox (seq_id) WHERE published = 0;
`;

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

function failure(code: SpoolGridErrorCode, message: string): RelayFailure {
  return { ok: false, code, message };
}

function describeSource(source: DocumentSource): SourceDescriptor {
  switch (source.type) {
    case "raw_zpl":
      return { type: "raw_zpl", source_dpi: source.source_dpi };
    case "pdf_base64":
    case "pdf_url":
      return { type: source.type, page_size: source.page_size };
    case "raw_escpos":
      return { type: "raw_escpos" };
  }
}

function inlineDataOf(source: DocumentSource): string {
  switch (source.type) {
    case "raw_zpl":
    case "pdf_base64":
      return source.data;
    case "pdf_url":
      return source.url;
    case "raw_escpos":
      return source.data_base64;
  }
}

function rebuildSource(desc: SourceDescriptor, data: string): DocumentSource {
  switch (desc.type) {
    case "raw_zpl":
      return { type: "raw_zpl", data, source_dpi: desc.source_dpi };
    case "pdf_base64":
      return { type: "pdf_base64", data, page_size: desc.page_size };
    case "pdf_url":
      return { type: "pdf_url", url: data, page_size: desc.page_size };
    case "raw_escpos":
      return { type: "raw_escpos", data_base64: data };
  }
}

export class SiteRelayDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private locationId = "";
  private orgId = "";

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(SCHEMA_SQL);
      this.locationId = this.getMeta("location_id") ?? "";
      this.orgId = this.getMeta("org_id") ?? "";
    });
    // Keepalives are answered by the runtime without waking the DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // -------------------------------------------------------------------------
  // WebSocket upgrades (Hibernation API)
  // -------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const params = url.searchParams;
    const locationId = params.get("location_id");
    const orgId = params.get("org_id");
    if (!locationId || !orgId) {
      return new Response("location_id and org_id are required", { status: 400 });
    }
    this.rememberIdentity(orgId, locationId);

    const stationId = params.get("station_id") || undefined;
    let response: Response;
    switch (url.pathname) {
      case "/ws/agent":
        response = this.acceptAgent(params.get("agent_id") ?? "", stationId);
        break;
      case "/ws/weblink":
        response = await this.acceptWeblink(params, stationId);
        break;
      case "/ws/inspector":
        response = this.acceptInspector();
        break;
      default:
        response = new Response("Not found", { status: 404 });
    }
    await this.syncAlarm();
    return response;
  }

  private acceptAgent(agentId: string, stationId: string | undefined): Response {
    const attachment = this.validateAttachment({
      kind: "agent",
      agent_id: agentId,
      station_id: stationId,
      protocol_version: 1,
    });
    if (!attachment || !agentId) {
      return new Response("Invalid agent_id or station_id", { status: 400 });
    }
    return this.acceptSocket(`agent:${agentId}`, attachment);
  }

  private acceptInspector(): Response {
    const attachment = this.validateAttachment({
      kind: "inspector",
      agent_id: "inspector",
      protocol_version: 1,
    });
    if (!attachment) {
      return new Response("Invalid attachment", { status: 400 });
    }
    return this.acceptSocket(INSPECTOR_TAG, attachment, (server) => {
      server.send(JSON.stringify({ type: "snapshot", ...this.buildSnapshot() }));
    });
  }

  /**
   * Direct Zebra Link-OS WebLink connection: the printer itself is the peer,
   * so it is registered as a virtual printer whose agent_id is its printer_id.
   */
  private async acceptWeblink(
    params: URLSearchParams,
    stationIdParam: string | undefined,
  ): Promise<Response> {
    const printerId = params.get("printer_id") || params.get("agent_id") || "";
    const stationId = stationIdParam ?? "weblink";
    const attachment = this.validateAttachment({
      kind: "zebra_weblink",
      agent_id: printerId,
      station_id: stationId,
      protocol_version: 1,
    });
    if (!attachment || !printerId) {
      return new Response("Invalid printer_id or station_id", { status: 400 });
    }
    const dpiRaw = Number.parseInt(params.get("dpi") ?? "203", 10);
    const dpi = dpiRaw === 300 || dpiRaw === 600 ? dpiRaw : 203;
    const roles = (params.get("roles") ?? "shipping_label_4x6")
      .split(",")
      .map((role) => role.trim())
      .filter((role) => role.length > 0);

    await this.refreshBlobTokens();
    const existing = this.getPrinter(printerId);
    // Reported offline until the first ~HS reply proves real device state.
    const printer: PrinterRecord = {
      printer_id: printerId,
      agent_id: printerId,
      location_id: this.locationId,
      station_id: stationId,
      name: params.get("name") || existing?.name || `Zebra ${printerId}`,
      model: params.get("model") || existing?.model || "Zebra Link-OS",
      roles,
      capabilities: {
        protocol: "zpl",
        transport: "zebra_weblink",
        dpi,
        media_width_mm: 101.6,
        supports_device_verification: true,
      },
      telemetry: {
        status: "offline",
        paper_out: false,
        cover_open: false,
        ribbon_out: false,
        paused: false,
        head_overheat: false,
        updated_at_ms: Date.now(),
      },
    };
    return this.acceptSocket(`weblink:${printerId}`, attachment, (server) => {
      this.savePrinter(printer);
      this.broadcast({ type: "printer.updated", printer });
      this.setMeta(`hsq:${printerId}`, "0");
      this.emit("agent.connected", {
        agent_id: printerId,
        station_id: stationId,
        transport: "zebra_weblink",
      });
      this.sendHostStatusQuery(server, printerId);
    });
  }

  private acceptSocket(
    tag: string,
    attachment: WsAttachment,
    onAccepted?: (server: WebSocket) => void,
  ): Response {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const superseded = tag === INSPECTOR_TAG ? [] : this.ctx.getWebSockets(tag);
    this.ctx.acceptWebSocket(server, [tag]);
    server.serializeAttachment(attachment);
    // A reconnecting agent replaces its previous socket.
    for (const old of superseded) {
      try {
        old.close(1012, "superseded by a newer connection");
      } catch {
        // already closed
      }
    }
    onAccepted?.(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Attachments carry identity only: `{ kind, agent_id, station_id?, protocol_version }`,
   * strictly under 256 bytes. Printer inventory lives in SQLite.
   */
  private validateAttachment(candidate: unknown): WsAttachment | null {
    const parsed = WsAttachmentSchema.strict().safeParse(candidate);
    if (!parsed.success) return null;
    const bytes = new TextEncoder().encode(JSON.stringify(parsed.data)).byteLength;
    return bytes < MAX_ATTACHMENT_BYTES ? parsed.data : null;
  }

  private attachmentOf(ws: WebSocket): WsAttachment | null {
    const parsed = WsAttachmentSchema.safeParse(ws.deserializeAttachment());
    return parsed.success ? parsed.data : null;
  }

  override async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const attachment = this.attachmentOf(ws);
    if (!attachment) {
      ws.close(1008, "missing attachment");
      return;
    }
    const text =
      typeof message === "string" ? message : new TextDecoder().decode(message);
    try {
      if (attachment.kind === "agent") {
        await this.onAgentMessage(ws, attachment, text);
      } else if (attachment.kind === "zebra_weblink") {
        await this.onWeblinkMessage(ws, attachment, text);
      } else if (text === "snapshot") {
        ws.send(JSON.stringify({ type: "snapshot", ...this.buildSnapshot() }));
      }
    } catch (error) {
      logJson("error", "websocket message handling failed", {
        location_id: this.locationId,
        agent_id: attachment.agent_id,
        error: String(error),
      });
    } finally {
      await this.syncAlarm();
    }
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.onSocketGone(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // already closed
    }
    await this.syncAlarm();
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.onSocketGone(ws);
    await this.syncAlarm();
  }

  private onSocketGone(ws: WebSocket): void {
    const attachment = this.attachmentOf(ws);
    if (!attachment || attachment.kind === "inspector") return;
    const tag =
      attachment.kind === "agent"
        ? `agent:${attachment.agent_id}`
        : `weblink:${attachment.agent_id}`;
    const newerSocketOpen = this.ctx
      .getWebSockets(tag)
      .some((other) => other !== ws && other.readyState === OPEN);
    if (newerSocketOpen) return;

    const now = Date.now();
    for (const printer of this.printersOfAgent(attachment.agent_id)) {
      if (printer.telemetry.status === "offline") continue;
      printer.telemetry = { ...printer.telemetry, status: "offline", updated_at_ms: now };
      this.savePrinter(printer);
      this.broadcast({ type: "printer.updated", printer });
    }
    this.emit("agent.offline", {
      agent_id: attachment.agent_id,
      station_id: attachment.station_id,
    });
  }

  // -------------------------------------------------------------------------
  // Agent protocol
  // -------------------------------------------------------------------------

  private async onAgentMessage(
    ws: WebSocket,
    attachment: WsAttachment,
    text: string,
  ): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      logJson("warn", "agent sent non-JSON message", { agent_id: attachment.agent_id });
      return;
    }
    const parsed = AgentToRelayMessageSchema.safeParse(raw);
    if (!parsed.success) {
      logJson("warn", "agent message failed validation", {
        agent_id: attachment.agent_id,
        issues: parsed.error.issues.slice(0, 5),
      });
      return;
    }
    const msg = parsed.data;
    switch (msg.type) {
      case "agent.hello":
        await this.refreshBlobTokens();
        this.onAgentHello(ws, attachment, msg);
        break;
      case "printer.telemetry": {
        await this.refreshBlobTokens();
        const printer = this.getPrinter(msg.printer_id);
        if (printer && printer.agent_id === attachment.agent_id) {
          this.applyTelemetry(printer, msg.telemetry);
        }
        break;
      }
      case "job.ack":
        this.onJobAck(attachment, msg);
        break;
      case "scale.reading":
        this.onScaleReading(attachment, msg.reading);
        break;
      case "rpc.result":
        logJson("info", "rpc.result", {
          location_id: this.locationId,
          agent_id: attachment.agent_id,
          rpc_id: msg.rpc_id,
          ok: msg.ok,
          message: msg.message,
        });
        this.broadcastRaw({ ...msg, agent_id: attachment.agent_id });
        break;
    }
  }

  private onAgentHello(
    ws: WebSocket,
    attachment: WsAttachment,
    msg: Extract<AgentToRelayMessage, { type: "agent.hello" }>,
  ): void {
    // Identity comes from the authenticated upgrade, never from the message body.
    const agentId = attachment.agent_id;
    const now = Date.now();
    const reported = new Set<string>();
    const online: Array<{ printer: PrinterRecord; transitioned: boolean }> = [];

    for (const p of msg.printers) {
      const previous = this.getPrinter(p.printer_id);
      const printer: PrinterRecord = {
        printer_id: p.printer_id,
        agent_id: agentId,
        location_id: this.locationId,
        station_id: p.station_id ?? msg.station_id,
        name: p.name,
        model: p.model,
        roles: p.roles,
        capabilities: p.capabilities,
        telemetry: p.telemetry,
      };
      reported.add(p.printer_id);
      this.savePrinter(printer);
      this.broadcast({ type: "printer.updated", printer });

      const previousStatus = previous?.telemetry.status;
      if (printer.telemetry.status === "online") {
        online.push({ printer, transitioned: previousStatus !== "online" });
      } else if (previousStatus !== printer.telemetry.status) {
        this.emitPrinterAlert(printer);
      }
    }

    // Printers this agent no longer reports are unreachable, not deleted.
    for (const stale of this.printersOfAgent(agentId)) {
      if (reported.has(stale.printer_id) || stale.telemetry.status === "offline") continue;
      stale.telemetry = { ...stale.telemetry, status: "offline", updated_at_ms: now };
      this.savePrinter(stale);
      this.broadcast({ type: "printer.updated", printer: stale });
    }

    this.emit("agent.connected", {
      agent_id: agentId,
      station_id: msg.station_id,
      agent_version: msg.agent_version,
      os: msg.os,
      printer_ids: [...reported],
    });
    this.sendTo(ws, {
      type: "relay.welcome",
      location_id: this.locationId,
      server_time_ms: now,
    });

    for (const { printer, transitioned } of online) {
      this.resumeHeldJobs(printer, transitioned);
    }
  }

  private applyTelemetry(printer: PrinterRecord, telemetry: PrinterTelemetry): void {
    const previousStatus = printer.telemetry.status;
    printer.telemetry = telemetry;
    this.savePrinter(printer);
    this.broadcast({ type: "printer.updated", printer });

    if (telemetry.status !== "online") {
      if (previousStatus !== telemetry.status) this.emitPrinterAlert(printer);
      return;
    }
    if (previousStatus !== "online") {
      // The packer fixed the printer: held jobs resume on their own bench.
      this.resumeHeldJobs(printer, true);
    }
  }

  private emitPrinterAlert(printer: PrinterRecord): void {
    this.emit("printer.alert", {
      printer_id: printer.printer_id,
      printer_name: printer.name,
      agent_id: printer.agent_id,
      station_id: printer.station_id,
      status: printer.telemetry.status,
    });
  }

  private resumeHeldJobs(printer: PrinterRecord, includeFaultHeld: boolean): void {
    if (!this.isDispatchable(printer)) return;
    const held = this.sql
      .exec<JobRow>(
        `SELECT * FROM jobs
          WHERE printer_id = ? AND status IN ('held_printer_fault', 'held_agent_offline')
          ORDER BY rowid`,
        printer.printer_id,
      )
      .toArray();
    for (const job of held) {
      if (job.fault_reason === ACK_TIMEOUT_REASON) continue;
      if (job.status === "held_printer_fault" && !includeFaultHeld) continue;
      this.dispatch(job, printer);
    }
  }

  private onJobAck(
    attachment: WsAttachment,
    msg: Extract<AgentToRelayMessage, { type: "job.ack" }>,
  ): void {
    const job = this.getJobRow(msg.job_id);
    if (!job) {
      logJson("warn", "job.ack for unknown job", { job_id: msg.job_id });
      return;
    }
    if (job.agent_id !== attachment.agent_id) {
      logJson("warn", "job.ack from an agent that does not own the job", {
        job_id: job.job_id,
        agent_id: attachment.agent_id,
      });
      return;
    }
    const printed = msg.status === "spooled_to_os" || msg.status === "device_verified_printed";
    // A late "printed" ack for a held job is physical truth and is accepted;
    // anything else must arrive while the job is in flight.
    const acceptable =
      job.status === "dispatched_to_agent" ||
      (printed && HELD_STATUSES.includes(job.status)) ||
      (job.status === "spooled_to_os" && msg.status === "device_verified_printed");
    if (!acceptable) {
      logJson("warn", "job.ack ignored for job in incompatible state", {
        job_id: job.job_id,
        status: job.status,
        ack: msg.status,
      });
      return;
    }

    const printer = job.printer_id ? this.getPrinter(job.printer_id) : null;
    const timing = { agent_ms: msg.agent_ms, hardware_ms: msg.hardware_ms };
    switch (msg.status) {
      case "spooled_to_os":
        this.completeJob(job, "spooled_to_os", "spooled_to_os", timing);
        break;
      case "device_verified_printed":
        // Only hardware that can actually verify may claim device verification.
        if (printer?.capabilities.supports_device_verification) {
          this.completeJob(job, "device_verified_printed", "device_verified", timing);
        } else {
          this.completeJob(job, "spooled_to_os", "spooled_to_os", timing);
        }
        break;
      case "held_printer_fault": {
        const reason = msg.fault_reason ?? "printer_fault";
        this.sql.exec(
          "UPDATE jobs SET agent_ms = ?, hardware_ms = ? WHERE job_id = ?",
          msg.agent_ms ?? null,
          msg.hardware_ms ?? null,
          job.job_id,
        );
        if (printer && printer.telemetry.status === "online") {
          // The ack is fresher than cached telemetry; the next "online" report
          // is then a real transition that auto-resumes the job.
          const status = PrinterHealthStatusSchema.safeParse(reason);
          printer.telemetry = {
            ...printer.telemetry,
            status: status.success && status.data !== "online" ? status.data : "error",
            updated_at_ms: Date.now(),
          };
          this.savePrinter(printer);
          this.broadcast({ type: "printer.updated", printer });
          this.emitPrinterAlert(printer);
        }
        this.handleFault(job, printer, "held_printer_fault", reason);
        break;
      }
      case "failed":
        this.sql.exec(
          "UPDATE jobs SET agent_ms = ?, hardware_ms = ? WHERE job_id = ?",
          msg.agent_ms ?? null,
          msg.hardware_ms ?? null,
          job.job_id,
        );
        this.failJob(job, msg.fault_reason ?? "agent_reported_failure");
        break;
    }
  }

  private onScaleReading(attachment: WsAttachment, reading: ScaleReading): void {
    const trusted: ScaleReading = {
      ...reading,
      agent_id: attachment.agent_id,
      location_id: this.locationId,
    };
    // Latest reading only; scale ticks never touch the outbox or queues.
    this.sql.exec(
      `INSERT INTO scales (scale_id, agent_id, station_id, reading_json, updated_at_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (scale_id) DO UPDATE SET
         agent_id = excluded.agent_id,
         station_id = excluded.station_id,
         reading_json = excluded.reading_json,
         updated_at_ms = excluded.updated_at_ms`,
      trusted.scale_id,
      trusted.agent_id,
      trusted.station_id,
      JSON.stringify(trusted),
      Date.now(),
    );
    this.broadcast({ type: "scale.updated", reading: trusted });
  }

  // -------------------------------------------------------------------------
  // Zebra Link-OS WebLink protocol
  // -------------------------------------------------------------------------

  private async onWeblinkMessage(
    ws: WebSocket,
    attachment: WsAttachment,
    text: string,
  ): Promise<void> {
    const hostStatus = parseZplHostStatus(text);
    if (!hostStatus) return;
    await this.refreshBlobTokens();

    const printerId = attachment.agent_id;
    const printer = this.getPrinter(printerId);
    if (!printer) return;
    const now = Date.now();

    const outstanding = Math.max(0, this.getCounter(`hsq:${printerId}`) - 1);
    this.setMeta(`hsq:${printerId}`, String(outstanding));

    // Captured before telemetry is applied so jobs resumed by this very reply
    // are not confirmed by a status that predates their dispatch.
    const inFlight = this.sql
      .exec<JobRow>(
        "SELECT * FROM jobs WHERE printer_id = ? AND status = 'dispatched_to_agent' ORDER BY rowid",
        printerId,
      )
      .toArray();

    const telemetry = zplHostStatusToTelemetry(hostStatus, text, now);
    this.applyTelemetry(printer, telemetry);

    let stillPrinting = false;
    let buffersCleared = false;
    for (const job of inFlight) {
      if (job.hs_skip > 0) {
        // This reply answers a ~HS sent before the job's ZPL.
        this.sql.exec("UPDATE jobs SET hs_skip = hs_skip - 1 WHERE job_id = ?", job.job_id);
        continue;
      }
      if (telemetry.status !== "online") {
        if (!buffersCleared) {
          // Drop the buffered format so a later resume cannot double-print.
          this.trySend(ws, "~JA");
          buffersCleared = true;
        }
        this.handleFault(job, printer, "held_printer_fault", telemetry.status);
      } else if (
        hostStatus.formatsInReceiveBuffer === 0 &&
        !hostStatus.partialFormatInProgress
      ) {
        this.completeJob(job, "device_verified_printed", "device_verified", {
          hardware_ms: Math.max(0, now - (job.dispatched_at_ms ?? now)),
        });
      } else {
        stillPrinting = true;
      }
    }
    if (stillPrinting) {
      this.setTimer(`wlp:${printerId}`, "weblink_poll", printerId, now + WEBLINK_POLL_MS);
    }
  }

  private sendHostStatusQuery(ws: WebSocket, printerId: string): void {
    if (this.trySend(ws, "~HS")) {
      this.setMeta(`hsq:${printerId}`, String(this.getCounter(`hsq:${printerId}`) + 1));
    }
  }

  // -------------------------------------------------------------------------
  // RPC: enqueue
  // -------------------------------------------------------------------------

  async enqueueJob(
    input: EnqueueJobInput,
  ): Promise<RelayResult<{ job: JobRecord; deduplicated: boolean }>> {
    const { request } = input;
    this.rememberIdentity(input.orgId, request.location_id);

    const payload = await this.resolvePayload(input, request.source);
    if (!payload) {
      return failure(SpoolGridErrorCode.INVALID_REQUEST, "Job has no printable payload.");
    }

    // Everything below is synchronous: no other event can interleave.
    if (input.idempotencyKey) {
      const existing = this.sql
        .exec<JobRow>("SELECT * FROM jobs WHERE idempotency_key = ?", input.idempotencyKey)
        .toArray()[0];
      if (existing) {
        const sameRequest =
          existing.role === request.role &&
          existing.payload_bytes === payload.bytes &&
          (existing.station_id ?? undefined) === request.station_id &&
          existing.source_json === JSON.stringify(describeSource(request.source));
        if (!sameRequest) {
          return failure(
            SpoolGridErrorCode.IDEMPOTENCY_CONFLICT,
            "Idempotency-Key was already used for a different print request.",
          );
        }
        return { ok: true, job: this.toJobRecord(existing), deduplicated: true };
      }
    }

    const strategy = request.on_printer_fault.strategy;
    const target = this.selectPrinter({
      printerId: request.printer_id,
      stationId: request.station_id,
      role: request.role,
      pooled: strategy === "pool_round_robin",
    });
    if (!target.ok) return target;

    const spec: NewJobSpec = {
      idempotencyKey: input.idempotencyKey,
      stationId: request.station_id,
      role: request.role,
      source: describeSource(request.source),
      docTabOverlay: request.doc_tab_overlay,
      autoTranscode: request.auto_transcode,
      copies: request.copies,
      strategy,
      maxWaitMs: request.on_printer_fault.max_wait_ms,
      metadata: request.metadata,
      payload,
    };
    const incompatible = this.checkPrintable(spec, target.printer);
    if (incompatible) return incompatible;

    const job = this.insertJob(spec);
    this.routeSafely(job, target.printer);
    await this.syncAlarm();
    return { ok: true, job: this.mustGetJobRecord(job.job_id), deduplicated: false };
  }

  async enqueueBundle(
    input: EnqueueBundleInput,
  ): Promise<RelayResult<{ bundle: BundleRecord; jobs: JobRecord[]; deduplicated: boolean }>> {
    const { request } = input;
    this.rememberIdentity(input.orgId, request.location_id);
    if (input.preparedDocs.length !== request.documents.length) {
      return failure(
        SpoolGridErrorCode.INVALID_REQUEST,
        "preparedDocs must align one-to-one with documents.",
      );
    }

    const payloads: NewJobSpec["payload"][] = [];
    for (const [index, doc] of request.documents.entries()) {
      const payload = await this.resolvePayload(input.preparedDocs[index]!, doc.source);
      if (!payload) {
        return failure(
          SpoolGridErrorCode.INVALID_REQUEST,
          `Document ${index} has no printable payload.`,
        );
      }
      payloads.push(payload);
    }

    // Everything below is synchronous: no other event can interleave.
    if (input.idempotencyKey) {
      const existing = this.sql
        .exec<BundleRow>("SELECT * FROM bundles WHERE idempotency_key = ?", input.idempotencyKey)
        .toArray()[0];
      if (existing) {
        return {
          ok: true,
          bundle: this.toBundleRecord(existing),
          jobs: this.jobsOfBundle(existing.bundle_id).map((row) => this.toJobRecord(row)),
          deduplicated: true,
        };
      }
    }

    // Resolve every document before writing anything: all-or-nothing.
    const planned: Array<{ spec: NewJobSpec; printer: PrinterRecord }> = [];
    const bundleId = newId("bnd");
    for (const [index, doc] of request.documents.entries()) {
      const target = this.selectPrinter({
        printerId: doc.printer_id,
        stationId: request.station_id,
        role: doc.role,
        pooled: false,
      });
      if (!target.ok) {
        return failure(target.code, `Document ${index} (${doc.role}): ${target.message}`);
      }
      const spec: NewJobSpec = {
        bundleId,
        stationId: request.station_id,
        role: doc.role,
        source: describeSource(doc.source),
        docTabOverlay: doc.doc_tab_overlay,
        autoTranscode: doc.auto_transcode,
        copies: doc.copies,
        strategy: request.on_printer_fault.strategy,
        maxWaitMs: request.on_printer_fault.max_wait_ms,
        metadata: request.metadata,
        payload: payloads[index]!,
      };
      const incompatible = this.checkPrintable(spec, target.printer);
      if (incompatible) {
        return failure(
          incompatible.code,
          `Document ${index} (${doc.role}): ${incompatible.message}`,
        );
      }
      planned.push({ spec, printer: target.printer });
    }

    const now = Date.now();
    const jobs = this.ctx.storage.transactionSync(() => {
      const rows = planned.map(({ spec }) => this.insertJob(spec));
      this.sql.exec(
        `INSERT INTO bundles
           (bundle_id, idempotency_key, org_id, station_id, status, job_ids_json, metadata_json, created_at_ms)
         VALUES (?, ?, ?, ?, 'open', ?, ?, ?)`,
        bundleId,
        input.idempotencyKey ?? null,
        this.orgId,
        request.station_id,
        JSON.stringify(rows.map((row) => row.job_id)),
        request.metadata ? JSON.stringify(request.metadata) : null,
        now,
      );
      return rows;
    });

    for (const [index, job] of jobs.entries()) {
      this.routeSafely(job, planned[index]!.printer);
    }
    await this.syncAlarm();

    const bundle = this.sql
      .exec<BundleRow>("SELECT * FROM bundles WHERE bundle_id = ?", bundleId)
      .one();
    return {
      ok: true,
      bundle: this.toBundleRecord(bundle),
      jobs: this.jobsOfBundle(bundleId).map((row) => this.toJobRecord(row)),
      deduplicated: false,
    };
  }

  // -------------------------------------------------------------------------
  // RPC: operator actions
  // -------------------------------------------------------------------------

  /** Explicit, operator-approved reroute of a held job to another printer. */
  async rerouteJob(
    jobId: string,
    targetPrinterId: string,
  ): Promise<RelayResult<{ job: JobRecord }>> {
    await this.refreshBlobTokens();
    const job = this.getJobRow(jobId);
    if (!job) return failure(SpoolGridErrorCode.JOB_NOT_FOUND, `Job ${jobId} not found.`);
    if (!HELD_STATUSES.includes(job.status)) {
      return failure(
        SpoolGridErrorCode.INVALID_JOB_TRANSITION,
        `Only held jobs can be rerouted; job is ${job.status}.`,
      );
    }
    const target = this.getPrinter(targetPrinterId);
    if (!target) {
      return failure(
        SpoolGridErrorCode.PRINTER_NOT_FOUND,
        `Printer ${targetPrinterId} not found.`,
      );
    }
    if (!this.isLive(target)) {
      return failure(
        SpoolGridErrorCode.AGENT_OFFLINE,
        `The agent for printer ${targetPrinterId} is offline.`,
      );
    }
    if (target.telemetry.status !== "online") {
      return failure(
        SpoolGridErrorCode.NO_ONLINE_PRINTER_FOR_ROLE,
        `Printer ${targetPrinterId} is ${target.telemetry.status}.`,
      );
    }
    const prepared = this.prepareDispatch(job, target);
    if (!prepared.ok) {
      return failure(SpoolGridErrorCode.TRANSCODE_FAILED, prepared.reason);
    }

    this.emit("job.rerouted", {
      job_id: job.job_id,
      bundle_id: job.bundle_id ?? undefined,
      from_printer_id: job.printer_id ?? undefined,
      to_printer_id: target.printer_id,
      to_station_id: target.station_id,
      operator_approved: true,
    });
    this.dispatch(job, target);
    await this.syncAlarm();
    return { ok: true, job: this.mustGetJobRecord(jobId) };
  }

  async cancelJob(jobId: string): Promise<RelayResult<{ job: JobRecord }>> {
    const job = this.getJobRow(jobId);
    if (!job) return failure(SpoolGridErrorCode.JOB_NOT_FOUND, `Job ${jobId} not found.`);
    if (job.status !== "queued" && !HELD_STATUSES.includes(job.status)) {
      return failure(
        SpoolGridErrorCode.INVALID_JOB_TRANSITION,
        `Only queued or held jobs can be cancelled; job is ${job.status}.`,
      );
    }
    this.sql.exec(
      `UPDATE jobs SET status = 'cancelled', completed_at_ms = ?, payload_inline = NULL, doc_tab_json = NULL
        WHERE job_id = ?`,
      Date.now(),
      jobId,
    );
    this.clearTimer(`jdt:${jobId}`);
    this.emit("job.cancelled", { job_id: jobId, bundle_id: job.bundle_id ?? undefined });
    this.broadcastJob(jobId);
    if (job.bundle_id) this.finishBundleIfDone(job.bundle_id);
    await this.syncAlarm();
    return { ok: true, job: this.mustGetJobRecord(jobId) };
  }

  /**
   * Reprints a finished job as a new job on the same printer. Only possible
   * while the payload still exists (inline payloads are purged once printed).
   */
  async reprintJob(jobId: string): Promise<RelayResult<{ job: JobRecord }>> {
    const original = this.getJobRow(jobId);
    if (!original) return failure(SpoolGridErrorCode.JOB_NOT_FOUND, `Job ${jobId} not found.`);
    if (!TERMINAL_STATUSES.includes(original.status)) {
      return failure(
        SpoolGridErrorCode.INVALID_JOB_TRANSITION,
        `Only finished jobs can be reprinted; job is ${original.status}.`,
      );
    }
    if (original.payload_inline === null && original.blob_key === null) {
      return failure(
        SpoolGridErrorCode.INVALID_JOB_TRANSITION,
        "The payload was purged after printing (zero-persistence); re-submit the document to reprint.",
      );
    }
    let blob: { path: string; expMs: number } | undefined;
    if (original.blob_key) {
      blob = await buildSignedBlobPath(original.blob_key, this.env.BLOB_SIGNING_SECRET);
    }

    const printer = original.printer_id ? this.getPrinter(original.printer_id) : null;
    if (!printer) {
      return failure(
        SpoolGridErrorCode.PRINTER_NOT_FOUND,
        "The printer that produced this job is no longer registered.",
      );
    }
    const metadata: Record<string, string> = {
      ...(original.metadata_json
        ? (JSON.parse(original.metadata_json) as Record<string, string>)
        : {}),
      reprint_of: original.job_id,
    };
    const spec: NewJobSpec = {
      stationId: original.station_id ?? undefined,
      role: original.role,
      source: JSON.parse(original.source_json) as SourceDescriptor,
      docTabOverlay: original.doc_tab_json
        ? (JSON.parse(original.doc_tab_json) as DocTabOverlay)
        : undefined,
      autoTranscode: original.auto_transcode === 1,
      copies: original.copies,
      strategy: original.failover_strategy as FailoverStrategy,
      maxWaitMs: original.max_wait_ms,
      metadata,
      payload: {
        inline: original.payload_inline ?? undefined,
        blobKey: original.blob_key ?? undefined,
        blobPath: blob?.path,
        blobSha256: original.blob_sha256 ?? undefined,
        blobExpMs: blob?.expMs ?? 0,
        bytes: original.payload_bytes,
      },
    };
    const job = this.insertJob(spec);
    this.routeSafely(job, printer);
    await this.syncAlarm();
    return { ok: true, job: this.mustGetJobRecord(job.job_id) };
  }

  async triggerSafeRpc(
    printerId: string,
    action: SafeRpcAction,
  ): Promise<RelayResult<{ rpc_id: string }>> {
    const printer = this.getPrinter(printerId);
    if (!printer) {
      return failure(SpoolGridErrorCode.PRINTER_NOT_FOUND, `Printer ${printerId} not found.`);
    }
    const socket = this.liveSocket(printer);
    if (!socket) {
      return failure(
        SpoolGridErrorCode.AGENT_OFFLINE,
        `The agent for printer ${printerId} is offline.`,
      );
    }
    const rpcId = newId("rpc");
    let sent: boolean;
    if (printer.capabilities.transport === "zebra_weblink") {
      if (action === "refresh_telemetry") {
        const before = this.getCounter(`hsq:${printerId}`);
        this.sendHostStatusQuery(socket, printerId);
        sent = this.getCounter(`hsq:${printerId}`) > before;
      } else {
        sent = this.trySend(socket, WEBLINK_RPC_COMMANDS[action]);
      }
    } else {
      sent = this.sendTo(socket, {
        type: "rpc.invoke",
        rpc_id: rpcId,
        printer_id: printerId,
        action,
      });
    }
    if (!sent) {
      return failure(
        SpoolGridErrorCode.AGENT_OFFLINE,
        `The agent for printer ${printerId} is offline.`,
      );
    }
    return { ok: true, rpc_id: rpcId };
  }

  async getSnapshot(): Promise<SiteSnapshot> {
    return this.buildSnapshot();
  }

  async listJobs(limit?: number): Promise<JobRecord[]> {
    const bounded = Math.min(200, Math.max(1, Math.trunc(limit ?? RECENT_JOBS_LIMIT) || 1));
    return this.recentJobs(bounded);
  }

  async getJob(jobId: string): Promise<JobRecord | null> {
    const row = this.getJobRow(jobId);
    return row ? this.toJobRecord(row) : null;
  }

  // -------------------------------------------------------------------------
  // Single-alarm transactional multiplexer
  // -------------------------------------------------------------------------

  override async alarm(): Promise<void> {
    try {
      const due = this.sql
        .exec<TimerRow>(
          "SELECT * FROM timers WHERE due_at_ms <= ? ORDER BY due_at_ms, id",
          Date.now(),
        )
        .toArray();
      for (const timer of due) {
        try {
          // The timer row and the state change it causes commit together.
          this.ctx.storage.transactionSync(() => {
            this.sql.exec("DELETE FROM timers WHERE id = ?", timer.id);
            this.runTimer(timer);
          });
        } catch (error) {
          this.sql.exec("DELETE FROM timers WHERE id = ?", timer.id);
          logJson("error", "timer handler failed", {
            location_id: this.locationId,
            timer_id: timer.id,
            kind: timer.kind,
            error: String(error),
          });
        }
      }
      await this.flushOutbox();
    } catch (error) {
      logJson("error", "alarm failed", {
        location_id: this.locationId,
        error: String(error),
      });
    } finally {
      await this.syncAlarm();
    }
  }

  private runTimer(timer: TimerRow): void {
    switch (timer.kind) {
      case "job_dispatch_timeout":
        this.onDispatchTimeout(timer.ref_id);
        break;
      case "weblink_poll": {
        const printer = this.getPrinter(timer.ref_id);
        const socket = printer ? this.liveSocket(printer) : null;
        const inFlight = this.sql
          .exec(
            "SELECT 1 FROM jobs WHERE printer_id = ? AND status = 'dispatched_to_agent' LIMIT 1",
            timer.ref_id,
          )
          .toArray();
        if (socket && inFlight.length > 0) this.sendHostStatusQuery(socket, timer.ref_id);
        break;
      }
      case OUTBOX_FLUSH_TIMER_ID:
        break; // the outbox is flushed on every alarm
      default:
        logJson("warn", "unknown timer kind", { kind: timer.kind });
    }
  }

  private onDispatchTimeout(jobId: string): void {
    const job = this.getJobRow(jobId);
    if (!job || job.status !== "dispatched_to_agent") return;
    const printer = job.printer_id ? this.getPrinter(job.printer_id) : null;

    // Best effort: stop the original device from printing late.
    const socket = printer ? this.liveSocket(printer) : null;
    if (printer && socket) {
      if (printer.capabilities.transport === "zebra_weblink") {
        this.trySend(socket, "~JA");
      } else {
        this.sendTo(socket, {
          type: "rpc.invoke",
          rpc_id: newId("rpc"),
          printer_id: printer.printer_id,
          action: "cancel_job",
        });
      }
    }
    this.handleFault(job, printer, "held_printer_fault", ACK_TIMEOUT_REASON);
  }

  private async flushOutbox(): Promise<void> {
    const rows = this.sql
      .exec<OutboxRow>(
        `SELECT seq_id, type, data_json, created_at_ms FROM outbox
          WHERE published = 0 ORDER BY seq_id LIMIT ?`,
        OUTBOX_FLUSH_BATCH,
      )
      .toArray();
    if (rows.length === 0) return;

    const queue: Queue | undefined = this.env.WEBHOOK_QUEUE;
    for (const row of rows) {
      const event: WebhookEvent = {
        event_id: `evt_${this.locationId}_${row.seq_id}`,
        sequence_id: row.seq_id,
        type: row.type as WebhookEventType,
        org_id: this.orgId,
        location_id: this.locationId,
        timestamp_ms: row.created_at_ms,
        data: JSON.parse(row.data_json) as Record<string, unknown>,
      };
      try {
        if (queue) await queue.send(event);
      } catch (error) {
        // Keep ordering: stop here and retry this row first, with backoff.
        const attempt = this.getCounter("outbox_retry") + 1;
        this.setMeta("outbox_retry", String(attempt));
        const delay = Math.min(OUTBOX_RETRY_MAX_MS, 1000 * 2 ** Math.min(attempt, 10));
        this.setTimer(OUTBOX_FLUSH_TIMER_ID, OUTBOX_FLUSH_TIMER_ID, "", Date.now() + delay);
        logJson("error", "webhook queue publish failed", {
          location_id: this.locationId,
          sequence_id: row.seq_id,
          attempt,
          error: String(error),
        });
        return;
      }
      this.sql.exec("UPDATE outbox SET published = 1 WHERE seq_id = ?", row.seq_id);
    }
    this.setMeta("outbox_retry", "0");
    if (rows.length === OUTBOX_FLUSH_BATCH) {
      this.setTimer(OUTBOX_FLUSH_TIMER_ID, OUTBOX_FLUSH_TIMER_ID, "", Date.now());
    }
  }

  /** Re-arms the single DO alarm to the earliest pending timer. */
  private async syncAlarm(): Promise<void> {
    const next = this.sql
      .exec<{ due: number | null }>("SELECT MIN(due_at_ms) AS due FROM timers")
      .one().due;
    if (next === null) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(next);
    }
  }

  private setTimer(id: string, kind: string, refId: string, dueAtMs: number): void {
    this.sql.exec(
      `INSERT INTO timers (id, due_at_ms, kind, ref_id) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET due_at_ms = excluded.due_at_ms`,
      id,
      dueAtMs,
      kind,
      refId,
    );
  }

  private clearTimer(id: string): void {
    this.sql.exec("DELETE FROM timers WHERE id = ?", id);
  }

  // -------------------------------------------------------------------------
  // Routing, dispatch, failover
  // -------------------------------------------------------------------------

  private selectPrinter(query: {
    printerId?: string;
    stationId?: string;
    role: string;
    pooled: boolean;
  }): { ok: true; printer: PrinterRecord } | RelayFailure {
    if (query.printerId) {
      const printer = this.getPrinter(query.printerId);
      return printer
        ? { ok: true, printer }
        : failure(
            SpoolGridErrorCode.PRINTER_NOT_FOUND,
            `Printer ${query.printerId} is not registered at this location.`,
          );
    }

    const withRole = this.listPrinters().filter((p) => p.roles.includes(query.role));
    // A station-scoped job only ever targets that station's own printers.
    const scoped = query.stationId
      ? withRole.filter((p) => p.station_id === query.stationId)
      : withRole;
    if (scoped.length === 0) {
      return failure(
        SpoolGridErrorCode.NO_ONLINE_PRINTER_FOR_ROLE,
        query.stationId
          ? `No printer with role "${query.role}" is registered at station ${query.stationId}.`
          : `No printer with role "${query.role}" is registered at this location.`,
      );
    }
    const ready = scoped.filter((p) => this.isDispatchable(p));
    if (ready.length > 0) {
      const printer =
        query.pooled && !query.stationId ? this.pickRoundRobin(query.role, ready) : ready[0]!;
      return { ok: true, printer };
    }
    return { ok: true, printer: scoped[0]! };
  }

  private pickRoundRobin(role: string, pool: PrinterRecord[]): PrinterRecord {
    const key = `rr:${role}`;
    const turn = this.getCounter(key);
    this.setMeta(key, String((turn + 1) % 1_000_000));
    return pool[turn % pool.length]!;
  }

  /** Dispatchable printers with the role, never including `excludeId`. */
  private candidates(role: string, excludeId?: string, stationId?: string): PrinterRecord[] {
    return this.listPrinters().filter(
      (p) =>
        p.printer_id !== excludeId &&
        p.roles.includes(role) &&
        (stationId === undefined || p.station_id === stationId) &&
        this.isDispatchable(p),
    );
  }

  private liveSocket(printer: PrinterRecord): WebSocket | null {
    const tag =
      printer.capabilities.transport === "zebra_weblink"
        ? `weblink:${printer.agent_id}`
        : `agent:${printer.agent_id}`;
    return this.ctx.getWebSockets(tag).find((ws) => ws.readyState === OPEN) ?? null;
  }

  private isLive(printer: PrinterRecord): boolean {
    return this.liveSocket(printer) !== null;
  }

  private isDispatchable(printer: PrinterRecord): boolean {
    return printer.telemetry.status === "online" && this.isLive(printer);
  }

  /** Never lets one job's failure escape into the caller's request. */
  private routeSafely(job: JobRow, printer: PrinterRecord): void {
    try {
      this.route(job, printer);
    } catch (error) {
      logJson("error", "job routing failed", {
        location_id: this.locationId,
        job_id: job.job_id,
        error: String(error),
      });
      this.failJob(job, "internal_routing_error");
    }
  }

  private route(job: JobRow, printer: PrinterRecord): void {
    if (this.isDispatchable(printer)) {
      this.dispatch(job, printer);
    } else if (!this.isLive(printer)) {
      this.handleFault(job, printer, "held_agent_offline", "agent_offline");
    } else {
      this.handleFault(job, printer, "held_printer_fault", printer.telemetry.status);
    }
  }

  /**
   * Applies the job's fault policy. The default never prints at another
   * packer's bench: it holds and tells the operator.
   */
  private handleFault(
    job: JobRow,
    printer: PrinterRecord | null,
    heldStatus: HeldStatus,
    reason: string,
  ): void {
    const strategy = job.failover_strategy as FailoverStrategy;
    if (strategy === "fail_fast") {
      this.assignPrinter(job, printer);
      this.failJob(job, reason);
      return;
    }

    let backup: PrinterRecord | undefined;
    if (strategy === "same_station_backup") {
      const stationId = printer?.station_id ?? job.station_id ?? undefined;
      if (stationId) backup = this.candidates(job.role, printer?.printer_id, stationId)[0];
    } else if (strategy === "pool_round_robin") {
      const pool = this.candidates(job.role, printer?.printer_id);
      if (pool.length > 0) backup = this.pickRoundRobin(job.role, pool);
    }
    if (backup && this.prepareDispatch(job, backup).ok) {
      this.emit("job.rerouted", {
        job_id: job.job_id,
        bundle_id: job.bundle_id ?? undefined,
        from_printer_id: printer?.printer_id,
        to_printer_id: backup.printer_id,
        to_station_id: backup.station_id,
        operator_approved: false,
        strategy,
        fault_reason: reason,
      });
      this.dispatch(job, backup);
      return;
    }
    this.hold(job, printer, heldStatus, reason);
  }

  private hold(
    job: JobRow,
    printer: PrinterRecord | null,
    heldStatus: HeldStatus,
    reason: string,
  ): void {
    this.assignPrinter(job, printer);
    this.sql.exec(
      "UPDATE jobs SET status = ?, fault_reason = ?, hs_skip = 0 WHERE job_id = ?",
      heldStatus,
      reason,
      job.job_id,
    );
    this.clearTimer(`jdt:${job.job_id}`);

    const printerId = printer?.printer_id ?? job.printer_id ?? "";
    const printerName = printer?.name ?? job.printer_name ?? "";
    const candidatePrinters = this.candidates(job.role, printerId).map((p) => ({
      printer_id: p.printer_id,
      station_id: p.station_id,
      name: p.name,
    }));
    this.emit("job.held_fault", {
      job_id: job.job_id,
      bundle_id: job.bundle_id ?? undefined,
      status: heldStatus,
      printer_id: printerId,
      station_id: printer?.station_id ?? job.station_id ?? undefined,
      fault_reason: reason,
      candidate_printers: candidatePrinters,
    });
    this.broadcastJob(job.job_id);
    this.broadcast({
      type: "operator.alert",
      job_id: job.job_id,
      station_id: printer?.station_id ?? job.station_id ?? undefined,
      printer_id: printerId,
      printer_name: printerName,
      fault_reason: reason,
      candidate_printers: candidatePrinters,
      timestamp_ms: Date.now(),
    });
  }

  private assignPrinter(job: JobRow, printer: PrinterRecord | null): void {
    if (!printer) return;
    this.sql.exec(
      "UPDATE jobs SET printer_id = ?, printer_name = ?, agent_id = ? WHERE job_id = ?",
      printer.printer_id,
      printer.name,
      printer.agent_id,
      job.job_id,
    );
  }

  private checkPrintable(spec: NewJobSpec, printer: PrinterRecord): RelayFailure | null {
    try {
      const external = spec.payload.blobKey !== undefined;
      const result = transcodeDocumentForPrinter(
        rebuildSource(spec.source, external ? "" : (spec.payload.inline ?? "")),
        printer,
        {
          autoTranscode: spec.autoTranscode,
          docTabOverlay: spec.docTabOverlay,
          payloadExternal: external,
        },
      );
      if (printer.capabilities.transport === "zebra_weblink") {
        if (result.format !== "zpl" || external) {
          return failure(
            SpoolGridErrorCode.TRANSCODE_FAILED,
            "Zebra WebLink printers accept inline ZPL only.",
          );
        }
      }
      return null;
    } catch (error) {
      if (error instanceof TranscodeError) {
        return failure(SpoolGridErrorCode.TRANSCODE_FAILED, error.message);
      }
      throw error;
    }
  }

  private prepareDispatch(
    job: JobRow,
    printer: PrinterRecord,
  ):
    | { ok: true; result: TranscodeResult; external: boolean; isUrl: boolean }
    | { ok: false; reason: string } {
    const desc = JSON.parse(job.source_json) as SourceDescriptor;
    const external = job.blob_key !== null;
    if (!external && job.payload_inline === null) {
      return { ok: false, reason: "payload_purged" };
    }
    let result: TranscodeResult;
    try {
      result = transcodeDocumentForPrinter(
        rebuildSource(desc, external ? "" : (job.payload_inline ?? "")),
        printer,
        {
          autoTranscode: job.auto_transcode === 1,
          docTabOverlay: job.doc_tab_json
            ? (JSON.parse(job.doc_tab_json) as DocTabOverlay)
            : undefined,
          payloadExternal: external,
        },
      );
    } catch (error) {
      if (error instanceof TranscodeError) return { ok: false, reason: error.message };
      throw error;
    }
    if (
      printer.capabilities.transport === "zebra_weblink" &&
      (result.format !== "zpl" || external)
    ) {
      return { ok: false, reason: "Zebra WebLink printers accept inline ZPL only." };
    }
    return { ok: true, result, external, isUrl: desc.type === "pdf_url" };
  }

  /** Transcodes for `printer`, pushes the job over its socket, arms the watchdog. */
  private dispatch(job: JobRow, printer: PrinterRecord): void {
    const prepared = this.prepareDispatch(job, printer);
    if (!prepared.ok) {
      this.assignPrinter(job, printer);
      this.failJob(job, `transcode_failed: ${prepared.reason}`);
      return;
    }
    const socket = this.liveSocket(printer);
    if (!socket) {
      this.hold(job, printer, "held_agent_offline", "agent_offline");
      return;
    }

    const { result, external, isUrl } = prepared;
    const now = Date.now();
    const weblink = printer.capabilities.transport === "zebra_weblink";
    let hsSkip = 0;
    let sent: boolean;
    if (weblink) {
      // Replies to ~HS queries already in flight predate this job's ZPL.
      hsSkip = this.getCounter(`hsq:${printer.printer_id}`);
      sent = true;
      for (let copy = 0; copy < job.copies && sent; copy++) {
        sent = this.trySend(socket, result.payloadText ?? "");
      }
      if (sent) this.sendHostStatusQuery(socket, printer.printer_id);
    } else {
      // pdf_url sources are fetched by the agent from the customer's own URL;
      // R2-backed payloads are fetched through the relay's signed blob route.
      const blobPath = isUrl
        ? (job.payload_inline ?? undefined)
        : external
          ? (job.blob_path ?? undefined)
          : undefined;
      sent = this.sendTo(socket, {
        type: "job.dispatch",
        job_id: job.job_id,
        bundle_id: job.bundle_id ?? undefined,
        printer_id: printer.printer_id,
        copies: job.copies,
        format: result.format,
        payload_inline:
          external || isUrl ? undefined : (result.payloadText ?? result.payloadBase64),
        blob_path: blobPath,
        blob_sha256: external ? (job.blob_sha256 ?? undefined) : undefined,
        transcode_instructions: result.transcodeInstructions,
        dispatched_at_ms: now,
      });
    }
    if (!sent) {
      this.hold(job, printer, "held_agent_offline", "agent_offline");
      return;
    }

    this.sql.exec(
      `UPDATE jobs SET status = 'dispatched_to_agent', printer_id = ?, printer_name = ?, agent_id = ?,
              fault_reason = NULL, confirmation_tier = NULL, transcode_json = ?, hs_skip = ?,
              dispatched_at_ms = ?, cloud_ms = ?, completed_at_ms = NULL
        WHERE job_id = ?`,
      printer.printer_id,
      printer.name,
      printer.agent_id,
      JSON.stringify(result.summary),
      hsSkip,
      now,
      Math.max(0, now - job.created_at_ms),
      job.job_id,
    );
    this.setTimer(`jdt:${job.job_id}`, "job_dispatch_timeout", job.job_id, now + job.max_wait_ms);
    this.emit("job.dispatched", {
      job_id: job.job_id,
      bundle_id: job.bundle_id ?? undefined,
      printer_id: printer.printer_id,
      station_id: printer.station_id,
      transcode: result.summary,
    });
    this.broadcastJob(job.job_id);
  }

  private completeJob(
    job: JobRow,
    status: "spooled_to_os" | "device_verified_printed",
    tier: ConfirmationTier,
    timing: { agent_ms?: number; hardware_ms?: number },
  ): void {
    const now = Date.now();
    // Zero-persistence: label contents leave SQLite the moment paper is confirmed.
    this.sql.exec(
      `UPDATE jobs SET status = ?, confirmation_tier = ?, fault_reason = NULL,
              completed_at_ms = ?, agent_ms = COALESCE(?, agent_ms), hardware_ms = COALESCE(?, hardware_ms),
              payload_inline = NULL, doc_tab_json = NULL, hs_skip = 0
        WHERE job_id = ?`,
      status,
      tier,
      now,
      timing.agent_ms ?? null,
      timing.hardware_ms ?? null,
      job.job_id,
    );
    this.clearTimer(`jdt:${job.job_id}`);
    const record = this.mustGetJobRecord(job.job_id);
    this.emit("job.printed", {
      job_id: job.job_id,
      bundle_id: job.bundle_id ?? undefined,
      printer_id: record.printer_id,
      status,
      confirmation_tier: tier,
      latency: record.latency,
    });
    this.broadcast({ type: "job.updated", job: record });
    if (job.bundle_id) this.finishBundleIfDone(job.bundle_id);
  }

  private failJob(job: JobRow, reason: string): void {
    this.sql.exec(
      "UPDATE jobs SET status = 'failed', fault_reason = ?, completed_at_ms = ?, hs_skip = 0 WHERE job_id = ?",
      reason,
      Date.now(),
      job.job_id,
    );
    this.clearTimer(`jdt:${job.job_id}`);
    this.emit("job.failed", {
      job_id: job.job_id,
      bundle_id: job.bundle_id ?? undefined,
      printer_id: job.printer_id ?? undefined,
      fault_reason: reason,
    });
    this.broadcastJob(job.job_id);
    if (job.bundle_id) this.finishBundleIfDone(job.bundle_id);
  }

  private finishBundleIfDone(bundleId: string): void {
    const bundle = this.sql
      .exec<BundleRow>("SELECT * FROM bundles WHERE bundle_id = ?", bundleId)
      .toArray()[0];
    if (!bundle || bundle.status !== "open") return;
    const jobs = this.jobsOfBundle(bundleId);
    if (jobs.length === 0 || !jobs.every((job) => TERMINAL_STATUSES.includes(job.status))) return;

    const allPrinted = jobs.every(
      (job) => job.status === "spooled_to_os" || job.status === "device_verified_printed",
    );
    const status = allPrinted ? "completed" : "completed_with_failures";
    this.sql.exec(
      "UPDATE bundles SET status = ?, completed_at_ms = ? WHERE bundle_id = ?",
      status,
      Date.now(),
      bundleId,
    );
    this.emit("bundle.completed", {
      bundle_id: bundleId,
      station_id: bundle.station_id,
      status,
      jobs: jobs.map((job) => ({
        job_id: job.job_id,
        role: job.role,
        printer_id: job.printer_id ?? undefined,
        status: job.status,
        confirmation_tier: job.confirmation_tier ?? undefined,
      })),
    });
  }

  // -------------------------------------------------------------------------
  // Payload + blob tokens
  // -------------------------------------------------------------------------

  private async resolvePayload(
    prepared: PreparedPayload,
    source: DocumentSource,
  ): Promise<NewJobSpec["payload"] | null> {
    if (prepared.blobKey) {
      let blobPath = prepared.blobPath;
      let blobExpMs = blobPath ? parseBlobPathExpiry(blobPath) : 0;
      if (!blobPath) {
        const signed = await buildSignedBlobPath(prepared.blobKey, this.env.BLOB_SIGNING_SECRET);
        blobPath = signed.path;
        blobExpMs = signed.expMs;
      }
      return {
        blobKey: prepared.blobKey,
        blobPath,
        blobSha256: prepared.blobSha256,
        blobExpMs,
        bytes: prepared.payloadBytes,
      };
    }
    const inline = prepared.inlinePayload || inlineDataOf(source);
    if (!inline) return null;
    return { inline, blobExpMs: 0, bytes: prepared.payloadBytes };
  }

  /**
   * Blob tokens are short-lived but held jobs can wait for hours. Called
   * before any path that may resume a held job, so the dispatch itself can
   * stay synchronous.
   */
  private async refreshBlobTokens(): Promise<void> {
    const expiring = this.sql
      .exec<{ job_id: string; blob_key: string }>(
        `SELECT job_id, blob_key FROM jobs
          WHERE blob_key IS NOT NULL
            AND status IN ('queued', 'held_printer_fault', 'held_agent_offline')
            AND blob_exp_ms < ?`,
        Date.now() + BLOB_TOKEN_REFRESH_MARGIN_MS,
      )
      .toArray();
    for (const row of expiring) {
      const signed = await buildSignedBlobPath(row.blob_key, this.env.BLOB_SIGNING_SECRET);
      this.sql.exec(
        "UPDATE jobs SET blob_path = ?, blob_exp_ms = ? WHERE job_id = ?",
        signed.path,
        signed.expMs,
        row.job_id,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Storage helpers
  // -------------------------------------------------------------------------

  private insertJob(spec: NewJobSpec): JobRow {
    const jobId = newId("job");
    const pending: TranscodeSummary = {
      applied: false,
      operations: [],
      output_format:
        spec.source.type === "raw_zpl"
          ? "zpl"
          : spec.source.type === "raw_escpos"
            ? "escpos"
            : "pdf",
    };
    this.sql.exec(
      `INSERT INTO jobs (
         job_id, bundle_id, idempotency_key, org_id, station_id, role, status,
         failover_strategy, max_wait_ms, copies, payload_bytes,
         blob_key, blob_path, blob_sha256, blob_exp_ms,
         source_json, payload_inline, doc_tab_json, auto_transcode, transcode_json,
         metadata_json, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      jobId,
      spec.bundleId ?? null,
      spec.idempotencyKey ?? null,
      this.orgId,
      spec.stationId ?? null,
      spec.role,
      spec.strategy,
      spec.maxWaitMs,
      spec.copies,
      spec.payload.bytes,
      spec.payload.blobKey ?? null,
      spec.payload.blobPath ?? null,
      spec.payload.blobSha256 ?? null,
      spec.payload.blobExpMs,
      JSON.stringify(spec.source),
      spec.payload.blobKey ? null : (spec.payload.inline ?? null),
      spec.docTabOverlay ? JSON.stringify(spec.docTabOverlay) : null,
      spec.autoTranscode ? 1 : 0,
      JSON.stringify(pending),
      spec.metadata ? JSON.stringify(spec.metadata) : null,
      Date.now(),
    );
    return this.sql.exec<JobRow>("SELECT * FROM jobs WHERE job_id = ?", jobId).one();
  }

  private getJobRow(jobId: string): JobRow | null {
    return this.sql.exec<JobRow>("SELECT * FROM jobs WHERE job_id = ?", jobId).toArray()[0] ?? null;
  }

  private mustGetJobRecord(jobId: string): JobRecord {
    return this.toJobRecord(
      this.sql.exec<JobRow>("SELECT * FROM jobs WHERE job_id = ?", jobId).one(),
    );
  }

  private jobsOfBundle(bundleId: string): JobRow[] {
    return this.sql
      .exec<JobRow>("SELECT * FROM jobs WHERE bundle_id = ? ORDER BY rowid", bundleId)
      .toArray();
  }

  private recentJobs(limit: number): JobRecord[] {
    return this.sql
      .exec<JobRow>("SELECT * FROM jobs ORDER BY rowid DESC LIMIT ?", limit)
      .toArray()
      .map((row) => this.toJobRecord(row));
  }

  private toJobRecord(row: JobRow): JobRecord {
    return {
      job_id: row.job_id,
      bundle_id: row.bundle_id ?? undefined,
      idempotency_key: row.idempotency_key ?? undefined,
      org_id: row.org_id,
      location_id: this.locationId,
      station_id: row.station_id ?? undefined,
      role: row.role,
      printer_id: row.printer_id ?? undefined,
      printer_name: row.printer_name ?? undefined,
      agent_id: row.agent_id ?? undefined,
      status: row.status as JobStatus,
      confirmation_tier: (row.confirmation_tier ?? undefined) as ConfirmationTier | undefined,
      fault_reason: row.fault_reason ?? undefined,
      failover_strategy: row.failover_strategy as FailoverStrategy,
      copies: row.copies,
      payload_bytes: row.payload_bytes,
      blob_key: row.blob_key ?? undefined,
      transcode: JSON.parse(row.transcode_json) as TranscodeSummary,
      latency: {
        created_at_ms: row.created_at_ms,
        dispatched_at_ms: row.dispatched_at_ms ?? undefined,
        completed_at_ms: row.completed_at_ms ?? undefined,
        cloud_ms: row.cloud_ms ?? undefined,
        agent_ms: row.agent_ms ?? undefined,
        hardware_ms: row.hardware_ms ?? undefined,
      },
      metadata: row.metadata_json
        ? (JSON.parse(row.metadata_json) as Record<string, string>)
        : undefined,
    };
  }

  private toBundleRecord(row: BundleRow): BundleRecord {
    return {
      bundle_id: row.bundle_id,
      idempotency_key: row.idempotency_key ?? undefined,
      station_id: row.station_id,
      status: row.status as BundleRecord["status"],
      job_ids: JSON.parse(row.job_ids_json) as string[],
      created_at_ms: row.created_at_ms,
      completed_at_ms: row.completed_at_ms ?? undefined,
      metadata: row.metadata_json
        ? (JSON.parse(row.metadata_json) as Record<string, string>)
        : undefined,
    };
  }

  private toPrinterRecord(row: PrinterRow): PrinterRecord {
    return {
      printer_id: row.printer_id,
      agent_id: row.agent_id,
      location_id: this.locationId,
      station_id: row.station_id,
      name: row.name,
      model: row.model,
      roles: JSON.parse(row.roles_json) as string[],
      capabilities: JSON.parse(row.capabilities_json) as PrinterRecord["capabilities"],
      telemetry: JSON.parse(row.telemetry_json) as PrinterTelemetry,
    };
  }

  private getPrinter(printerId: string): PrinterRecord | null {
    const row = this.sql
      .exec<PrinterRow>("SELECT * FROM printers WHERE printer_id = ?", printerId)
      .toArray()[0];
    return row ? this.toPrinterRecord(row) : null;
  }

  private listPrinters(): PrinterRecord[] {
    return this.sql
      .exec<PrinterRow>("SELECT * FROM printers ORDER BY station_id, printer_id")
      .toArray()
      .map((row) => this.toPrinterRecord(row));
  }

  private printersOfAgent(agentId: string): PrinterRecord[] {
    return this.sql
      .exec<PrinterRow>("SELECT * FROM printers WHERE agent_id = ? ORDER BY printer_id", agentId)
      .toArray()
      .map((row) => this.toPrinterRecord(row));
  }

  private savePrinter(printer: PrinterRecord): void {
    this.sql.exec(
      `INSERT INTO printers
         (printer_id, agent_id, station_id, name, model, roles_json, capabilities_json, telemetry_json, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (printer_id) DO UPDATE SET
         agent_id = excluded.agent_id,
         station_id = excluded.station_id,
         name = excluded.name,
         model = excluded.model,
         roles_json = excluded.roles_json,
         capabilities_json = excluded.capabilities_json,
         telemetry_json = excluded.telemetry_json,
         status = excluded.status`,
      printer.printer_id,
      printer.agent_id,
      printer.station_id,
      printer.name,
      printer.model,
      JSON.stringify(printer.roles),
      JSON.stringify(printer.capabilities),
      JSON.stringify(printer.telemetry),
      printer.telemetry.status,
    );
  }

  private buildSnapshot(): SiteSnapshot {
    return {
      location_id: this.locationId,
      printers: this.listPrinters(),
      scales: this.sql
        .exec<{ reading_json: string }>("SELECT reading_json FROM scales ORDER BY scale_id")
        .toArray()
        .map((row) => JSON.parse(row.reading_json) as ScaleReading),
      recent_jobs: this.recentJobs(RECENT_JOBS_LIMIT),
    };
  }

  private getMeta(key: string): string | null {
    return (
      this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]
        ?.value ?? null
    );
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private getCounter(key: string): number {
    const parsed = Number.parseInt(this.getMeta(key) ?? "0", 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  private rememberIdentity(orgId: string, locationId: string): void {
    if (this.locationId !== locationId) {
      this.locationId = locationId;
      this.setMeta("location_id", locationId);
    }
    if (this.orgId !== orgId) {
      this.orgId = orgId;
      this.setMeta("org_id", orgId);
    }
  }

  // -------------------------------------------------------------------------
  // Outbox + sockets
  // -------------------------------------------------------------------------

  /** Records a webhook event; `seq_id` is the monotonic per-location sequence. */
  private emit(type: WebhookEventType, data: Record<string, unknown>): void {
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO outbox (type, data_json, created_at_ms) VALUES (?, ?, ?)",
      type,
      JSON.stringify(data),
      now,
    );
    // Keeps an existing (possibly backed-off) flush timer as is.
    this.sql.exec(
      "INSERT INTO timers (id, due_at_ms, kind, ref_id) VALUES (?, ?, ?, '') ON CONFLICT (id) DO NOTHING",
      OUTBOX_FLUSH_TIMER_ID,
      now + OUTBOX_FLUSH_DELAY_MS,
      OUTBOX_FLUSH_TIMER_ID,
    );
  }

  private broadcast(event: InspectorEvent): void {
    this.broadcastRaw(event);
  }

  private broadcastRaw(event: object): void {
    const sockets = this.ctx.getWebSockets(INSPECTOR_TAG);
    if (sockets.length === 0) return;
    const payload = JSON.stringify(event);
    for (const ws of sockets) this.trySend(ws, payload);
  }

  private broadcastJob(jobId: string): void {
    if (this.ctx.getWebSockets(INSPECTOR_TAG).length === 0) return;
    this.broadcast({ type: "job.updated", job: this.mustGetJobRecord(jobId) });
  }

  private sendTo(ws: WebSocket, message: RelayToAgentMessage): boolean {
    return this.trySend(ws, JSON.stringify(message));
  }

  private trySend(ws: WebSocket, payload: string): boolean {
    if (ws.readyState !== OPEN) return false;
    try {
      ws.send(payload);
      return true;
    } catch {
      return false;
    }
  }
}
