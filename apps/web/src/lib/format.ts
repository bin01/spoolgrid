import type {
  ConfirmationTier,
  JobRecord,
  JobStatus,
  PrinterCapabilities,
  PrinterHealthStatus,
  PrinterRecord,
} from "@spoolgrid/protocol";
import type { OperatorAlert, SimStatus, Tone } from "./types";

// ---------------------------------------------------------------------------
// Numbers & time
// ---------------------------------------------------------------------------

export function formatMs(ms: number | undefined | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatClock(ts: number | undefined): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export function formatRelative(ts: number | undefined | null, now: number): string {
  if (!ts) return "never";
  const diff = Math.max(0, now - ts);
  if (diff < 1500) return "just now";
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(ts).toLocaleDateString();
}

export function shortId(id: string | undefined, keep = 10): string {
  if (!id) return "—";
  if (id.length <= keep + 4) return id;
  const prefixEnd = id.indexOf("_");
  if (prefixEnd > 0 && prefixEnd < 8) {
    return `${id.slice(0, prefixEnd + 1)}…${id.slice(-Math.max(4, keep - prefixEnd - 1))}`;
  }
  return `${id.slice(0, 4)}…${id.slice(-6)}`;
}

// ---------------------------------------------------------------------------
// Status vocab
// ---------------------------------------------------------------------------

export const JOB_STATUS_META: Record<JobStatus, { label: string; tone: Tone }> = {
  queued: { label: "Queued", tone: "neutral" },
  dispatched_to_agent: { label: "Dispatched", tone: "info" },
  spooled_to_os: { label: "Spooled", tone: "warn" },
  device_verified_printed: { label: "Printed", tone: "ok" },
  held_printer_fault: { label: "Held · Fault", tone: "bad" },
  held_agent_offline: { label: "Held · Agent Offline", tone: "bad" },
  rerouted: { label: "Rerouted", tone: "info" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  failed: { label: "Failed", tone: "bad" },
};

export const HEALTH_META: Record<PrinterHealthStatus, { label: string; tone: Tone }> = {
  online: { label: "Online", tone: "ok" },
  offline: { label: "Offline", tone: "neutral" },
  paper_out: { label: "Paper Out", tone: "bad" },
  cover_open: { label: "Lid Open", tone: "bad" },
  ribbon_out: { label: "Ribbon Out", tone: "bad" },
  paused: { label: "Paused", tone: "warn" },
  head_overheat: { label: "Head Overheat", tone: "bad" },
  error: { label: "Error", tone: "bad" },
};

export const TIER_META: Record<ConfirmationTier, { label: string; tone: Tone; hint: string }> = {
  device_verified: {
    label: "Device Verified",
    tone: "ok",
    hint: "The printer itself confirmed the label left the head (Zebra ~HS / IPP job-completed).",
  },
  spooled_to_os: {
    label: "OS Spooled",
    tone: "warn",
    hint: "Only the OS spooler accepted the job. The driver cannot read back physical print state.",
  },
};

const FAULT_LABELS: Record<string, string> = {
  cover_open: "Printhead lid open",
  paper_out: "Out of labels",
  ribbon_out: "Ribbon out",
  paused: "Printer paused",
  head_overheat: "Printhead overheated",
  offline: "Printer offline",
  agent_offline: "Bench agent offline",
  error: "Printer error",
};

export function describeFault(reason: string | undefined): string {
  if (!reason) return "Unknown fault";
  const base = reason.replace(/_during_print$/, "");
  const label = FAULT_LABELS[base] ?? base.replace(/_/g, " ");
  return reason.endsWith("_during_print") ? `${label} (mid-print)` : label;
}

export function isHeld(status: JobStatus): boolean {
  return status === "held_printer_fault" || status === "held_agent_offline";
}

export function isTerminal(status: JobStatus): boolean {
  return status === "device_verified_printed" || status === "spooled_to_os" || status === "cancelled" || status === "failed";
}

export function isPrinted(status: JobStatus): boolean {
  return status === "device_verified_printed" || status === "spooled_to_os";
}

// ---------------------------------------------------------------------------
// Honest printer capability badges
// ---------------------------------------------------------------------------

const PROTOCOL_LABEL: Record<PrinterCapabilities["protocol"], string> = {
  zpl: "ZPL",
  raster_thermal: "Raster",
  pdf_laser: "PDF",
  escpos: "ESC/POS",
  tspl: "TSPL",
};

const TRANSPORT_LABEL: Record<PrinterCapabilities["transport"], string> = {
  tcp_9100: "TCP 9100",
  winspool: "WinSpool",
  cups_ipp: "CUPS IPP",
  zebra_weblink: "WebLink",
};

export const protocolLabel = (p: PrinterCapabilities["protocol"]) => PROTOCOL_LABEL[p] ?? p;
export const transportLabel = (t: PrinterCapabilities["transport"]) => TRANSPORT_LABEL[t] ?? t;

/** Mirrors the agent's honesty rule: only transports that read back device state may claim verification. */
export function tierForCapabilities(caps: PrinterCapabilities): ConfirmationTier {
  const canVerify = caps.transport === "tcp_9100" || caps.transport === "zebra_weblink" || caps.transport === "cups_ipp";
  return caps.supports_device_verification && canVerify ? "device_verified" : "spooled_to_os";
}

/** e.g. `ZPL · 300 DPI · TCP 9100 · Device Verified` */
export function capabilityBadge(caps: PrinterCapabilities): string {
  return [protocolLabel(caps.protocol), `${caps.dpi} DPI`, transportLabel(caps.transport), TIER_META[tierForCapabilities(caps)].label].join(" · ");
}

export function mediaLabel(caps: PrinterCapabilities): string {
  const w = caps.media_width_mm / 25.4;
  const h = caps.media_height_mm ? caps.media_height_mm / 25.4 : undefined;
  const fmt = (n: number) => (Math.abs(n - Math.round(n)) < 0.05 ? String(Math.round(n)) : n.toFixed(1));
  return h ? `${fmt(w)}×${fmt(h)} in` : `${fmt(w)} in`;
}

export function stationLabel(stationId: string | undefined): string {
  if (!stationId) return "—";
  const m = stationId.match(/^bench_(\d+)$/);
  return m ? `Bench ${m[1]}` : stationId;
}

// ---------------------------------------------------------------------------
// Latency
// ---------------------------------------------------------------------------

export interface LatencyHop {
  key: "cloud" | "agent" | "hardware";
  label: string;
  detail: string;
  ms: number | undefined;
  offset: number;
}

export function latencyHops(job: JobRecord): LatencyHop[] {
  const { cloud_ms, agent_ms, hardware_ms, created_at_ms, dispatched_at_ms } = job.latency;
  const cloud = cloud_ms ?? (dispatched_at_ms !== undefined ? Math.max(0, dispatched_at_ms - created_at_ms) : undefined);
  const hops: LatencyHop[] = [
    { key: "cloud", label: "Cloud Edge", detail: "Auth · route · transcode · DO dispatch", ms: cloud, offset: 0 },
    { key: "agent", label: "Local Agent", detail: "Receive · decode · local transcode", ms: agent_ms, offset: 0 },
    { key: "hardware", label: "Physical Hardware", detail: "Spool → printhead → confirmation", ms: hardware_ms, offset: 0 },
  ];
  let acc = 0;
  for (const hop of hops) {
    hop.offset = acc;
    acc += hop.ms ?? 0;
  }
  return hops;
}

export function totalLatency(job: JobRecord): number | undefined {
  const { created_at_ms, completed_at_ms, cloud_ms, agent_ms, hardware_ms } = job.latency;
  if (completed_at_ms !== undefined && completed_at_ms >= created_at_ms) return completed_at_ms - created_at_ms;
  if (cloud_ms === undefined && agent_ms === undefined && hardware_ms === undefined) return undefined;
  return (cloud_ms ?? 0) + (agent_ms ?? 0) + (hardware_ms ?? 0);
}

// ---------------------------------------------------------------------------
// Fleet helpers
// ---------------------------------------------------------------------------

export interface RerouteCandidate {
  printer_id: string;
  station_id: string;
  name: string;
}

/** Online printers that share the job's role, excluding the faulted printer. Prefers alert-provided candidates. */
export function rerouteCandidates(job: JobRecord, printers: PrinterRecord[], alert?: OperatorAlert): RerouteCandidate[] {
  const online = new Map(printers.filter((p) => p.telemetry.status === "online").map((p) => [p.printer_id, p]));
  const known = new Set(printers.map((p) => p.printer_id));
  if (alert && alert.candidate_printers.length > 0) {
    // Keep the relay's list but drop anything we can see has faulted since the alert fired.
    return alert.candidate_printers.filter(
      (c) => c.printer_id !== job.printer_id && (!known.has(c.printer_id) || online.has(c.printer_id)),
    );
  }
  return [...online.values()]
    .filter((p) => p.printer_id !== job.printer_id && p.roles.includes(job.role))
    .map((p) => ({ printer_id: p.printer_id, station_id: p.station_id, name: p.name }));
}

/** Converts the simulator's local view into PrinterRecords (used when the relay is unreachable). */
export function printersFromSim(status: SimStatus): PrinterRecord[] {
  return status.printers.map((p) => ({
    printer_id: p.printer_id,
    agent_id: status.agent_id,
    location_id: status.location_id,
    station_id: p.station_id,
    name: p.name,
    model: p.model,
    roles: p.roles,
    capabilities: p.capabilities,
    telemetry: p.telemetry,
  }));
}

export function sortJobs(jobs: Iterable<JobRecord>): JobRecord[] {
  return [...jobs].sort((a, b) => b.latency.created_at_ms - a.latency.created_at_ms || b.job_id.localeCompare(a.job_id));
}

export function roleLabel(role: string): string {
  const known: Record<string, string> = {
    shipping_label_4x6: "Shipping label 4×6",
    compliance_label_4x6: "Compliance label 4×6",
    return_label_4x6: "Return label 4×6",
    packing_slip_letter: "Packing slip 8.5×11",
  };
  return known[role] ?? role.replace(/_/g, " ");
}
