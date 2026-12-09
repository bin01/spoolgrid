import { EventEmitter } from "node:events";
import WebSocket from "ws";
import {
  RelayToAgentMessageSchema,
  type AgentToRelayMessage,
  type PrinterTelemetry,
  type RelayToAgentMessage,
  type SafeRpcAction,
  type ScaleReading,
} from "@spoolgrid/protocol";
import {
  SIM_PRINTERS,
  SIM_SCALE,
  blockingFault,
  buildScaleReading,
  confirmationFor,
  detectZplDpi,
  extractDocTabLines,
  isZebraPrinter,
  randomInt,
  randomParcelGrams,
  sampleHardwareMs,
  settleSequence,
  telemetryFor,
  type SimFault,
  type SimPrinterDefinition,
} from "./fleet.js";
import { c, formatBytes, log } from "./log.js";

export interface SimulatorConfig {
  /** WebSocket base URL of the relay, e.g. `ws://127.0.0.1:8787`. */
  relayUrl: string;
  token: string;
  locationId: string;
  locationHint: string;
  stationId: string;
  agentId: string;
  agentVersion: string;
  pingIntervalMs: number;
  maxBackoffMs: number;
}

export const DEFAULT_CONFIG: SimulatorConfig = {
  relayUrl: "ws://127.0.0.1:8787",
  token: "sg_dev_local_key",
  locationId: "loc_nj_3pl_01",
  locationHint: "enam",
  stationId: "bench_04",
  agentId: "agt_sim_01",
  agentVersion: "0.1.0-sim",
  pingIntervalMs: 25_000,
  maxBackoffMs: 15_000,
};

export interface SimulatorOptions {
  rng?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Disable console output (useful in tests). */
  quiet?: boolean;
}

interface PrinterState {
  def: SimPrinterDefinition;
  fault: SimFault;
  mediaRemaining: number;
  telemetry: PrinterTelemetry;
  jobsPrinted: number;
  jobsHeld: number;
}

interface InflightJob {
  jobId: string;
  printerId: string;
  cancelled: boolean;
}

export interface PrinterStatusView {
  printer_id: string;
  name: string;
  model: string;
  station_id: string;
  roles: string[];
  capabilities: SimPrinterDefinition["capabilities"];
  telemetry: PrinterTelemetry;
  simulated_fault: SimFault;
  jobs_printed: number;
  jobs_held: number;
}

export interface SimulatorStatus {
  ok: true;
  simulator: "spoolgrid-sim";
  agent_id: string;
  location_id: string;
  location_hint: string;
  station_id: string;
  relay_url: string;
  connection: "connected" | "connecting" | "disconnected" | "suspended";
  connected_since_ms: number | null;
  reconnect_attempts: number;
  suspended_until_ms: number | null;
  uptime_ms: number;
  printers: PrinterStatusView[];
  scale: {
    scale_id: string;
    model: string;
    station_id: string;
    last_reading: ScaleReading | null;
  };
  stats: {
    jobs_received: number;
    jobs_printed: number;
    jobs_held: number;
    jobs_failed: number;
    rpcs_handled: number;
  };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A simulated packing-station agent: 4 printers + a USB HID shipping scale
 * behind a single outbound WebSocket to the SiteRelayDO.
 *
 * Emits `"outbound"` with every AgentToRelayMessage it produces (handy for tests).
 */
export class WarehouseSimulator extends EventEmitter {
  readonly config: SimulatorConfig;
  private readonly rng: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly quiet: boolean;

  private readonly printers = new Map<string, PrinterState>();
  private readonly inflight = new Map<string, InflightJob>();
  private readonly pendingOutbound: AgentToRelayMessage[] = [];

  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private connectedSince: number | null = null;
  private suspendedUntil = 0;
  private running = false;
  private readonly startedAt: number;
  private lastScaleReading: ScaleReading | null = null;
  private scaleTimers: NodeJS.Timeout[] = [];

  private readonly stats = { jobs_received: 0, jobs_printed: 0, jobs_held: 0, jobs_failed: 0, rpcs_handled: 0 };

  constructor(config: Partial<SimulatorConfig> = {}, options: SimulatorOptions = {}) {
    super();
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.rng = options.rng ?? Math.random;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
    this.quiet = options.quiet ?? false;
    this.startedAt = this.now();

    for (const def of SIM_PRINTERS) {
      this.printers.set(def.printer_id, {
        def,
        fault: "online",
        mediaRemaining: def.media_capacity,
        telemetry: telemetryFor(def, "online", def.media_capacity, this.now()),
        jobsPrinted: 0,
        jobsHeld: 0,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------

  get agentSocketUrl(): string {
    const base = this.config.relayUrl.replace(/\/+$/, "");
    const params = new URLSearchParams({
      location_id: this.config.locationId,
      station_id: this.config.stationId,
      agent_id: this.config.agentId,
      location_hint: this.config.locationHint,
      token: this.config.token,
    });
    return `${base}/v1/ws/agent?${params.toString()}`;
  }

  get httpBase(): string {
    return this.config.relayUrl.replace(/^ws(s?):\/\//, "http$1://").replace(/\/+$/, "");
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  stop(): void {
    this.running = false;
    this.clearReconnect();
    this.stopPing();
    for (const t of this.scaleTimers) clearTimeout(t);
    this.scaleTimers = [];
    const socket = this.ws;
    this.ws = null;
    socket?.close(1000, "simulator_shutdown");
  }

  private connect(): void {
    if (!this.running) return;
    const waitMs = this.suspendedUntil - this.now();
    if (waitMs > 0) {
      this.scheduleReconnect(waitMs);
      return;
    }

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.agentSocketUrl, {
        headers: { Authorization: `Bearer ${this.config.token}` },
        handshakeTimeout: 8_000,
      });
    } catch (err) {
      this.info("error", `Invalid relay URL ${this.config.relayUrl}: ${(err as Error).message}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    this.info("relay", `Connecting to ${c.bold(this.config.relayUrl)} ${c.gray(`(attempt ${this.reconnectAttempts + 1})`)}`);

    let opened = false;
    socket.on("open", () => {
      if (this.ws !== socket) return;
      opened = true;
      this.reconnectAttempts = 0;
      this.connectedSince = this.now();
      this.info("relay", `${c.green("Connected")} as ${c.bold(this.config.agentId)} · ${this.config.locationId}/${this.config.stationId}`);
      this.startPing(socket);
      this.sendHello();
      this.flushPending();
    });

    socket.on("message", (data) => {
      if (this.ws !== socket) return;
      const text = data.toString();
      if (text === "pong") return;
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        this.info("error", `Ignoring non-JSON frame from relay: ${text.slice(0, 80)}`);
        return;
      }
      const parsed = RelayToAgentMessageSchema.safeParse(json);
      if (!parsed.success) {
        this.info("error", `Ignoring unrecognised relay message`, [parsed.error.issues[0]?.message ?? "schema mismatch"]);
        return;
      }
      void this.handleRelayMessage(parsed.data);
    });

    socket.on("close", (code, reason) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.connectedSince = null;
      this.stopPing();
      if (opened) {
        const why = reason.toString() || "no reason";
        this.info("relay", `${c.yellow("Disconnected")} ${c.gray(`(${code} · ${why})`)}`);
      }
      this.scheduleReconnect();
    });

    socket.on("error", (err) => {
      if (this.ws !== socket) return;
      this.info("error", opened ? `WebSocket error: ${err.message}` : `Relay unreachable: ${err.message}`);
      // A 'close' event always follows 'error' in ws, which triggers reconnect.
    });
  }

  private scheduleReconnect(delayOverride?: number): void {
    if (!this.running || this.reconnectTimer) return;
    let delay: number;
    const suspendedFor = this.suspendedUntil - this.now();
    if (delayOverride !== undefined) {
      delay = delayOverride;
    } else if (suspendedFor > 0) {
      delay = suspendedFor;
    } else {
      const base = Math.min(this.config.maxBackoffMs, 500 * 2 ** this.reconnectAttempts);
      delay = Math.round(base * (0.8 + this.rng() * 0.4));
      this.reconnectAttempts++;
      this.info("relay", `Reconnecting in ${c.bold(`${delay}ms`)} ${c.gray("(exponential backoff)")}`);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private startPing(socket: WebSocket): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send("ping");
    }, this.config.pingIntervalMs);
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  /**
   * Abruptly drops the relay socket (like a pulled Ethernet cable) and keeps it
   * down for `durationMs` before reconnecting, to exercise the relay's
   * dead-man's switch and `held_agent_offline` recovery.
   */
  simulateDisconnect(durationMs: number): { suspended_until_ms: number } {
    const duration = Math.max(0, Math.min(120_000, Math.round(durationMs)));
    this.suspendedUntil = this.now() + duration;
    this.clearReconnect();
    const socket = this.ws;
    this.ws = null;
    this.connectedSince = null;
    this.stopPing();
    if (socket) {
      socket.removeAllListeners("close");
      socket.on("error", () => undefined);
      socket.terminate();
    }
    this.info("sim", `${c.red("Network cable pulled")} — staying offline for ${c.bold(`${duration}ms`)}`);
    this.scheduleReconnect(duration);
    return { suspended_until_ms: this.suspendedUntil };
  }

  // -------------------------------------------------------------------------
  // Outbound
  // -------------------------------------------------------------------------

  private send(message: AgentToRelayMessage): boolean {
    this.emit("outbound", message);
    const socket = this.ws;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
      return true;
    }
    // Acks and RPC results must survive brief disconnects; telemetry/scale
    // readings are stale by the time we reconnect (hello carries fresh state).
    if (message.type === "job.ack" || message.type === "rpc.result") {
      this.pendingOutbound.push(message);
      if (this.pendingOutbound.length > 500) this.pendingOutbound.shift();
    }
    return false;
  }

  private flushPending(): void {
    if (this.pendingOutbound.length === 0) return;
    const queued = this.pendingOutbound.splice(0);
    this.info("relay", `Flushing ${queued.length} buffered ack(s) after reconnect`);
    for (const msg of queued) this.send(msg);
  }

  sendHello(): void {
    const nowMs = this.now();
    this.send({
      type: "agent.hello",
      agent_id: this.config.agentId,
      station_id: this.config.stationId,
      agent_version: this.config.agentVersion,
      os: `${process.platform}-${process.arch} (spoolgrid-sim)`,
      printers: [...this.printers.values()].map((p) => {
        p.telemetry = telemetryFor(p.def, p.fault, p.mediaRemaining, nowMs);
        return {
          printer_id: p.def.printer_id,
          station_id: p.def.station_id,
          name: p.def.name,
          model: p.def.model,
          roles: [...p.def.roles],
          capabilities: { ...p.def.capabilities },
          telemetry: p.telemetry,
        };
      }),
    });
    this.info("relay", `Sent ${c.bold("agent.hello")} with ${this.printers.size} printers + ${SIM_SCALE.model} scale`, [
      ...[...this.printers.values()].map(
        (p) =>
          `${p.def.printer_id.padEnd(18)} ${p.def.capabilities.protocol.padEnd(14)} ${String(p.def.capabilities.dpi).padStart(3)} dpi  ${p.def.capabilities.transport.padEnd(9)}  ${statusColor(p.telemetry.status)}`,
      ),
    ]);
  }

  private emitTelemetry(state: PrinterState): PrinterTelemetry {
    state.telemetry = telemetryFor(state.def, state.fault, state.mediaRemaining, this.now());
    this.send({ type: "printer.telemetry", printer_id: state.def.printer_id, telemetry: state.telemetry });
    return state.telemetry;
  }

  // -------------------------------------------------------------------------
  // Inbound
  // -------------------------------------------------------------------------

  async handleRelayMessage(message: RelayToAgentMessage): Promise<void> {
    switch (message.type) {
      case "relay.welcome": {
        const skew = this.now() - message.server_time_ms;
        this.info("relay", `${c.green("relay.welcome")} for ${message.location_id} ${c.gray(`(clock skew ${skew}ms)`)}`);
        return;
      }
      case "job.dispatch":
        await this.handleJobDispatch(message);
        return;
      case "rpc.invoke":
        await this.handleRpc(message.rpc_id, message.printer_id, message.action);
        return;
    }
  }

  private async resolvePayload(message: Extract<RelayToAgentMessage, { type: "job.dispatch" }>): Promise<string> {
    if (message.payload_inline !== undefined) return message.payload_inline;
    if (!message.blob_path) return "";
    const url = new URL(message.blob_path, this.httpBase);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${this.config.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`blob fetch ${res.status}`);
    return await res.text();
  }

  private async handleJobDispatch(message: Extract<RelayToAgentMessage, { type: "job.dispatch" }>): Promise<void> {
    const received = performance.now();
    this.stats.jobs_received++;
    const state = this.printers.get(message.printer_id);

    let payload = "";
    try {
      payload = await this.resolvePayload(message);
    } catch (err) {
      this.stats.jobs_failed++;
      this.info("error", `Job ${message.job_id}: could not fetch blob payload (${(err as Error).message})`);
      this.send({
        type: "job.ack",
        job_id: message.job_id,
        status: "failed",
        fault_reason: `blob_fetch_failed: ${(err as Error).message}`,
        agent_ms: Math.round(performance.now() - received),
      });
      return;
    }

    this.logJob(message, state, payload);

    if (!state) {
      this.stats.jobs_failed++;
      this.send({
        type: "job.ack",
        job_id: message.job_id,
        status: "failed",
        fault_reason: "unknown_printer",
        agent_ms: Math.round(performance.now() - received),
      });
      return;
    }

    const fault = blockingFault(state.telemetry);
    if (fault) {
      this.hold(state, message.job_id, fault, received);
      return;
    }

    // Agent-side work: payload decode, optional ZPL → thresholded raster, PDF crop.
    const instr = message.transcode_instructions;
    let agentWork = randomInt(2, 6, this.rng);
    if (instr?.rasterize_zpl_threshold) agentWork += randomInt(12, 28, this.rng);
    if (instr?.crop_to_4x6) agentWork += randomInt(8, 16, this.rng);

    const job: InflightJob = { jobId: message.job_id, printerId: state.def.printer_id, cancelled: false };
    this.inflight.set(job.jobId, job);
    try {
      await this.sleep(agentWork);
      const agentMs = Math.round(performance.now() - received);

      const hardwareMs = sampleHardwareMs(state.def.capabilities, message.copies, this.rng);
      await this.sleep(hardwareMs);

      if (job.cancelled) {
        this.stats.jobs_failed++;
        this.info("ack", `${c.bold(message.job_id)} ${c.red("cancelled")} on device by operator RPC`);
        this.send({ type: "job.ack", job_id: message.job_id, status: "failed", fault_reason: "cancelled_by_operator", agent_ms: agentMs });
        return;
      }

      // The operator may have opened the lid while the label was mid-print.
      const midPrintFault = blockingFault(state.telemetry);
      if (midPrintFault) {
        this.hold(state, message.job_id, `${midPrintFault}_during_print`, received);
        return;
      }

      const confirmation = confirmationFor(state.def.capabilities);
      state.jobsPrinted++;
      this.stats.jobs_printed++;
      state.mediaRemaining = Math.max(0, state.mediaRemaining - Math.max(1, message.copies));

      this.send({
        type: "job.ack",
        job_id: message.job_id,
        status: confirmation.status,
        confirmation_tier: confirmation.confirmation_tier,
        agent_ms: agentMs,
        hardware_ms: hardwareMs,
      });

      const tier =
        confirmation.confirmation_tier === "device_verified"
          ? c.green("device_verified")
          : c.yellow("spooled_to_os");
      this.info(
        "ack",
        `${c.bold(message.job_id)} → ${confirmation.status === "device_verified_printed" ? c.green(confirmation.status) : c.yellow(confirmation.status)} ${c.gray("·")} tier ${tier} ${c.gray("·")} agent ${agentMs}ms ${c.gray("·")} hw ${hardwareMs}ms`,
      );

      if (state.mediaRemaining === 0 && state.fault === "online") {
        state.fault = "paper_out";
        this.info("fault", `${state.def.name} ran out of media`);
        this.emitTelemetry(state);
      }
    } finally {
      this.inflight.delete(job.jobId);
    }
  }

  private hold(state: PrinterState, jobId: string, faultReason: string, receivedAt: number): void {
    state.jobsHeld++;
    this.stats.jobs_held++;
    this.send({
      type: "job.ack",
      job_id: jobId,
      status: "held_printer_fault",
      fault_reason: faultReason,
      agent_ms: Math.round(performance.now() - receivedAt),
    });
    this.info("hold", `${c.bold(jobId)} ${c.yellow("held_printer_fault")} · ${c.red(faultReason)} on ${state.def.name} — waiting for operator`);
  }

  private logJob(
    message: Extract<RelayToAgentMessage, { type: "job.dispatch" }>,
    state: PrinterState | undefined,
    payload: string,
  ): void {
    if (this.quiet) return;
    const details: string[] = [];
    const flags: string[] = [`format=${message.format}`];
    const instr = message.transcode_instructions;
    if (instr?.rasterize_zpl_threshold) flags.push(c.magenta("rasterize_zpl_threshold"));
    if (instr?.crop_to_4x6) flags.push(c.magenta("crop_to_4x6"));
    if (instr?.target_dpi) flags.push(`target_dpi=${instr.target_dpi}`);
    if (message.format === "zpl" || instr?.rasterize_zpl_threshold) {
      const dpi = detectZplDpi(payload);
      if (dpi) flags.push(`payload≈${dpi}dpi`);
    }
    details.push(`transcode  ${flags.join(c.gray(" · "))}`);
    if (message.bundle_id) details.push(`bundle     ${message.bundle_id}`);
    const transport = message.blob_path ? `R2 blob ${c.gray(message.blob_sha256?.slice(0, 12) ?? "")}` : "inline";
    details.push(`payload    ${formatBytes(Buffer.byteLength(payload))} ${c.gray(`(${transport})`)} · ${message.copies} cop${message.copies === 1 ? "y" : "ies"}`);
    if (message.format === "zpl" || message.format === "raster_instructions") {
      const docTab = extractDocTabLines(payload);
      for (const [i, line] of docTab.entries()) {
        details.push(`${i === 0 ? "doc-tab   " : "          "} ${c.cyan(line)}`);
      }
    }
    const latency = this.now() - message.dispatched_at_ms;
    details.push(`wire       ${latency >= 0 ? `${latency}ms relay→agent` : "clock skew"}`);
    this.info(
      "job",
      `${c.bold(message.job_id)} → ${state ? c.bold(state.def.name) : c.red(`unknown printer ${message.printer_id}`)}`,
      details,
    );
  }

  private async handleRpc(rpcId: string, printerId: string, action: SafeRpcAction): Promise<void> {
    this.stats.rpcs_handled++;
    const state = this.printers.get(printerId);
    this.info("rpc", `${c.bold(action)} → ${state?.def.name ?? printerId} ${c.gray(`(${rpcId})`)}`);
    if (!state) {
      this.send({ type: "rpc.result", rpc_id: rpcId, ok: false, message: `Printer ${printerId} is not attached to ${this.config.agentId}` });
      return;
    }
    const zebra = isZebraPrinter(state.def);

    switch (action) {
      case "calibrate_zpl_media":
      case "resume_printer": {
        if (action === "calibrate_zpl_media" && !zebra) {
          this.send({ type: "rpc.result", rpc_id: rpcId, ok: false, message: `${state.def.name} is not a ZPL printer; media calibration is unsupported.` });
          return;
        }
        // ~JC feeds a few labels to find the gap; ~PS is near-instant.
        await this.sleep(action === "calibrate_zpl_media" ? randomInt(450, 750, this.rng) : randomInt(40, 90, this.rng));
        const previous = state.fault;
        state.fault = "online";
        if (previous === "paper_out") state.mediaRemaining = state.def.media_capacity;
        const telemetry = this.emitTelemetry(state);
        const command = zebra ? (action === "calibrate_zpl_media" ? "~JC" : "~PS") : "IPP Resume-Printer";
        this.send({
          type: "rpc.result",
          rpc_id: rpcId,
          ok: true,
          message: `${command} sent to ${state.def.name}; printer reports ${telemetry.status} (was ${previous}).`,
          details: { command, previous_state: previous, status: telemetry.status, raw_hs: telemetry.raw_hs ?? null },
        });
        return;
      }
      case "refresh_telemetry": {
        await this.sleep(randomInt(8, 25, this.rng));
        const telemetry = this.emitTelemetry(state);
        this.send({
          type: "rpc.result",
          rpc_id: rpcId,
          ok: true,
          message: zebra
            ? `~HS read from ${state.def.name}: ${telemetry.status}`
            : `${state.def.capabilities.transport === "cups_ipp" ? "IPP Get-Printer-Attributes" : "WinSpool GetPrinter"} for ${state.def.name}: ${telemetry.status}`,
          details: { status: telemetry.status, labels_remaining: telemetry.labels_remaining ?? null, raw_hs: telemetry.raw_hs ?? null },
        });
        return;
      }
      case "cancel_job": {
        let cancelled = 0;
        for (const job of this.inflight.values()) {
          if (job.printerId === printerId && !job.cancelled) {
            job.cancelled = true;
            cancelled++;
          }
        }
        this.send({
          type: "rpc.result",
          rpc_id: rpcId,
          ok: true,
          message: zebra ? `~JA cancel-all sent; ${cancelled} in-flight job(s) cleared` : `${cancelled} in-flight job(s) removed from spooler`,
          details: { cancelled },
        });
        return;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Chaos controls (used by the local HTTP control server)
  // -------------------------------------------------------------------------

  setFault(printerId: string, fault: SimFault): PrinterStatusView | null {
    const state = this.printers.get(printerId);
    if (!state) return null;
    const previous = state.fault;
    state.fault = fault;
    if (fault === "online" && previous === "paper_out") state.mediaRemaining = state.def.media_capacity;
    if (fault === "paper_out") state.mediaRemaining = 0;
    const telemetry = this.emitTelemetry(state);
    const label = fault === "online" ? c.green("online") : c.red(fault);
    this.info(fault === "online" ? "sim" : "fault", `${state.def.name}: ${previous} → ${label}`, telemetry.raw_hs ? [`~HS ${c.gray(JSON.stringify(telemetry.raw_hs))}`] : []);
    return this.viewPrinter(state);
  }

  /** Simulates a parcel landing on the Dymo M25 platter with a ~250ms settle. */
  placeParcel(weightGrams?: number): { target_grams: number; sequence: ScaleReading[] } {
    for (const t of this.scaleTimers) clearTimeout(t);
    this.scaleTimers = [];
    const target = Math.min(SIM_SCALE.max_grams, Math.max(1, weightGrams ?? randomParcelGrams(this.rng)));
    const identity = { agent_id: this.config.agentId, location_id: this.config.locationId, station_id: SIM_SCALE.station_id };
    const steps = settleSequence(target, this.rng);
    const sequence: ScaleReading[] = [];
    for (const step of steps) {
      const fire = () => {
        const reading = buildScaleReading(identity, step.grams, step.stable, this.now());
        this.lastScaleReading = reading;
        sequence.push(reading);
        this.send({ type: "scale.reading", reading });
        if (step.stable) {
          this.info("scale", `${c.green("STABLE")} ${c.bold(`${reading.weight_lb.toFixed(2)} lb`)} ${c.gray("·")} ${reading.weight_oz.toFixed(1)} oz ${c.gray("·")} ${reading.weight_grams.toFixed(0)} g`);
        } else {
          this.info("scale", `${c.yellow("settling")} ${c.gray(`${reading.weight_grams.toFixed(0)} g`)}`);
        }
      };
      if (step.at_ms === 0) fire();
      else this.scaleTimers.push(setTimeout(fire, step.at_ms));
    }
    return { target_grams: Math.round(target * 10) / 10, sequence };
  }

  // -------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------

  private viewPrinter(p: PrinterState): PrinterStatusView {
    return {
      printer_id: p.def.printer_id,
      name: p.def.name,
      model: p.def.model,
      station_id: p.def.station_id,
      roles: [...p.def.roles],
      capabilities: { ...p.def.capabilities },
      telemetry: p.telemetry,
      simulated_fault: p.fault,
      jobs_printed: p.jobsPrinted,
      jobs_held: p.jobsHeld,
    };
  }

  getPrinterTelemetry(printerId: string): PrinterTelemetry | undefined {
    return this.printers.get(printerId)?.telemetry;
  }

  getStatus(): SimulatorStatus {
    const nowMs = this.now();
    let connection: SimulatorStatus["connection"];
    if (this.isConnected) connection = "connected";
    else if (this.suspendedUntil > nowMs) connection = "suspended";
    else if (this.ws) connection = "connecting";
    else connection = "disconnected";

    return {
      ok: true,
      simulator: "spoolgrid-sim",
      agent_id: this.config.agentId,
      location_id: this.config.locationId,
      location_hint: this.config.locationHint,
      station_id: this.config.stationId,
      relay_url: this.config.relayUrl,
      connection,
      connected_since_ms: this.connectedSince,
      reconnect_attempts: this.reconnectAttempts,
      suspended_until_ms: this.suspendedUntil > nowMs ? this.suspendedUntil : null,
      uptime_ms: nowMs - this.startedAt,
      printers: [...this.printers.values()].map((p) => this.viewPrinter(p)),
      scale: {
        scale_id: SIM_SCALE.scale_id,
        model: SIM_SCALE.model,
        station_id: SIM_SCALE.station_id,
        last_reading: this.lastScaleReading,
      },
      stats: { ...this.stats },
    };
  }

  private info(tag: Parameters<typeof log>[0], message: string, details?: string[]): void {
    if (!this.quiet) log(tag, message, details);
  }
}

function statusColor(status: string): string {
  return status === "online" ? c.green(status) : c.red(status);
}
