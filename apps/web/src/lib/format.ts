import type {
  ConfirmationTier,
  JobRecord,
  JobStatus,
  PrinterCapabilities,
  PrinterHealthStatus,
  PrinterRecord,
} from "@spoolgrid/protocol";
import type { JobView, OperatorAlert, SimStatus, Tone } from "./types";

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
  dispatched_to_agent: { label: "Sent", tone: "info" },
  spooled_to_os: { label: "Sent to OS queue", tone: "neutral" },
  device_verified_printed: { label: "Verified on printer", tone: "ok" },
  held_printer_fault: { label: "Paused", tone: "bad" },
  held_agent_offline: { label: "Paused", tone: "warn" },
  rerouted: { label: "Moved to another bench", tone: "info" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  failed: { label: "Failed", tone: "bad" },
};

export const HEALTH_META: Record<PrinterHealthStatus, { label: string; tone: Tone }> = {
  online: { label: "Ready", tone: "ok" },
  offline: { label: "Offline", tone: "neutral" },
  paper_out: { label: "Out of paper", tone: "bad" },
  cover_open: { label: "Lid open", tone: "bad" },
  ribbon_out: { label: "Out of ribbon", tone: "bad" },
  paused: { label: "Paused", tone: "warn" },
  head_overheat: { label: "Overheated", tone: "bad" },
  error: { label: "Needs attention", tone: "bad" },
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

/** `bench_04` → `Bench 4`; `snehals_desk` → `Snehals Desk`. */
export function stationLabel(stationId: string | undefined): string {
  if (!stationId) return "—";
  const m = stationId.match(/^bench_0*(\d+)$/);
  if (m) return `Bench ${m[1]}`;
  return stationId
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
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

// ---------------------------------------------------------------------------
// Plain-English copy. Raw enum codes stay inside inspectors and Developers.
// ---------------------------------------------------------------------------

const DOCUMENTS: Record<string, { name: string; size?: string; fleet: string }> = {
  shipping_label_4x6: { name: "Shipping Label", size: "4×6", fleet: "Shipping Labels" },
  compliance_label_4x6: { name: "Compliance Label", size: "4×6", fleet: "Compliance" },
  return_label_4x6: { name: "Return Label", size: "4×6", fleet: "Returns" },
  packing_slip_letter: { name: "Packing Slip", size: "Letter", fleet: "Packing Slips" },
  product_label_2x1: { name: "Product Label", size: "2×1", fleet: "Product Labels" },
  parcel_weight: { name: "Parcel Weight", fleet: "Parcel Weight" },
};

const titleCase = (text: string) => text.replace(/_/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());

/** `shipping_label_4x6` → `Shipping Label` */
export function documentName(role: string): string {
  return DOCUMENTS[role]?.name ?? titleCase(role);
}

/** `shipping_label_4x6` → `Shipping Label (4×6)` */
export function documentLabel(role: string): string {
  const doc = DOCUMENTS[role];
  if (!doc) return titleCase(role);
  return doc.size ? `${doc.name} (${doc.size})` : doc.name;
}

export const roleLabel = documentLabel;

/** What a printer is for, e.g. `Shipping Labels, Compliance`. */
export function printerRolesLabel(roles: readonly string[]): string {
  if (roles.length === 0) return "No documents assigned";
  return roles.map((r) => DOCUMENTS[r]?.fleet ?? titleCase(r)).join(", ");
}

/** `1 shipping label`, `3 packing slips`, or `2 prints` when the documents differ. */
export function countDocuments(jobs: ReadonlyArray<Pick<JobRecord, "role">>): string {
  const n = jobs.length;
  const first = jobs[0]?.role;
  const same = first !== undefined && jobs.every((j) => j.role === first);
  const noun = same ? documentName(first).toLowerCase() : "print";
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** `Zebra ZD421 (Bench 04)` → `Zebra ZD421`. The bench is shown separately from the station. */
export function printerDisplayName(name: string | undefined): string {
  if (!name) return "Printer";
  return name.replace(/\s*\([^)]*\)\s*$/, "").trim() || name;
}

export function isBackupPrinter(name: string | undefined): boolean {
  return /\bbackup\b/i.test(name ?? "");
}

/** `Zebra ZD421 · Bench 4` */
export function printerPlace(name: string | undefined, stationId: string | undefined): string {
  if (!name && !stationId) return "Choosing a printer…";
  return [name ? printerDisplayName(name) : undefined, stationId ? stationLabel(stationId) : undefined].filter(Boolean).join(" · ");
}

const FAULT_SHORT: Record<string, string> = {
  cover_open: "Lid open",
  paper_out: "Out of paper",
  ribbon_out: "Out of ribbon",
  paused: "Printer paused",
  head_overheat: "Overheated",
  offline: "Printer offline",
  agent_offline: "Bench offline",
  error: "Printer error",
};

/** Short fault label for status cells: `cover_open_during_print` → `Lid open`. */
export function faultShort(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const base = reason.replace(/_during_print$/, "");
  return FAULT_SHORT[base] ?? titleCase(base).replace(/^(.)(.*)$/, (_m, a: string, b: string) => a + b.toLowerCase());
}

export interface StatusView {
  label: string;
  tone: Tone;
  /** In flight: shows the hairline progress bar. */
  busy: boolean;
  hint?: string;
}

/** The one status string a row shows, including what the operator just asked for. */
export function jobStatusView(job: JobView): StatusView {
  if (job.optimistic === "sending") return { label: "Sending…", tone: "neutral", busy: true };
  if (job.optimistic === "resuming") return { label: "Resuming…", tone: "neutral", busy: true };
  if (job.optimistic === "rerouting") return { label: "Printing…", tone: "neutral", busy: true };
  const meta = JOB_STATUS_META[job.status];
  switch (job.status) {
    case "held_printer_fault": {
      const why = faultShort(job.fault_reason);
      return { label: why ? `Paused · ${why}` : "Paused", tone: meta.tone, busy: false };
    }
    case "held_agent_offline":
      return { label: "Paused · Bench offline", tone: meta.tone, busy: false };
    case "device_verified_printed":
      return { ...meta, busy: false, hint: TIER_META.device_verified.hint };
    case "spooled_to_os":
      return { ...meta, busy: false, hint: TIER_META.spooled_to_os.hint };
    case "failed": {
      const why = faultShort(job.fault_reason);
      return { label: why ? `Failed · ${why}` : "Failed", tone: meta.tone, busy: false };
    }
    default:
      return { ...meta, busy: false };
  }
}

/** `Verified` when the printer itself confirms each label; `OS queue` when only the spooler can. */
export function verificationView(caps: PrinterCapabilities): { verified: boolean; label: string; hint: string } {
  const tier = tierForCapabilities(caps);
  return tier === "device_verified"
    ? { verified: true, label: "Verified", hint: "This printer confirms each label after it prints." }
    : { verified: false, label: "OS queue", hint: "This printer can't report back. A job counts as sent once the computer's print queue accepts it." };
}

/** `ZPL over TCP 9100` */
export function protocolSentence(caps: PrinterCapabilities): string {
  return `${protocolLabel(caps.protocol)} over ${transportLabel(caps.transport)}`;
}

const FAULT_CLAUSE: Record<string, string> = {
  cover_open: "lid is open",
  paper_out: "is out of paper",
  ribbon_out: "is out of ribbon",
  paused: "is paused",
  head_overheat: "printhead is too hot",
  offline: "is offline",
  error: "needs attention",
};

/**
 * The hold banner sentence, e.g.
 * `Zebra ZD421 (Bench 4) lid is open — 1 shipping label paused so it won't print on the wrong bench.`
 */
export function holdSentence(input: { printerName?: string; stationId?: string; reason?: string; jobs: ReadonlyArray<Pick<JobRecord, "role">> }): string {
  const count = countDocuments(input.jobs);
  const bench = input.stationId ? stationLabel(input.stationId) : undefined;
  const reason = input.reason?.replace(/_during_print$/, "");
  if (reason === "agent_offline") {
    return `${bench ?? "This bench"} is offline — ${count} paused until its computer reconnects.`;
  }
  const subject = input.printerName ? `${printerDisplayName(input.printerName)}${bench ? ` (${bench})` : ""}` : (bench ?? "A printer");
  const clause = (reason && FAULT_CLAUSE[reason]) ?? "needs attention";
  return `${subject} ${clause} — ${count} paused so ${input.jobs.length === 1 ? "it" : "they"} won't print on the wrong bench.`;
}

const OPERATION_COPY: Record<string, string> = {
  scale_203_to_300_dpi: "Resized from 203 to 300 DPI to match this printhead.",
  scale_300_to_203_dpi: "Resized from 300 to 203 DPI to match this printhead.",
  append_doc_tab_overlay: "Added the pick-list tab below the label.",
  zpl_to_thresholded_raster_203dpi: "Converted to an image, because this printer can't read ZPL.",
};

/** Plain-English explanation for a transcode operation code shown in the Job Inspector. */
export function describeOperation(op: string): string {
  return OPERATION_COPY[op] ?? `${titleCase(op).replace(/^(.)(.*)$/, (_m, a: string, b: string) => a + b.toLowerCase())}.`;
}

/** The one tag a document may carry in the activity table, and only when it applies. */
export function documentTag(job: Pick<JobRecord, "bundle_id" | "transcode" | "metadata">): string | undefined {
  if (job.bundle_id) return "Order Bundle";
  if (job.metadata?.reprint_of) return "Reprint";
  const scaled = job.transcode.operations.find((op) => /^scale_\d+_to_\d+_dpi$/.test(op));
  if (scaled) return `Auto-scaled ${scaled.match(/_to_(\d+)_dpi$/)?.[1] ?? job.transcode.target_dpi} DPI`;
  if (job.transcode.operations.some((op) => op.includes("raster"))) return "Converted to image";
  return undefined;
}
