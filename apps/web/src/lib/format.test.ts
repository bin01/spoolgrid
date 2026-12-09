import { describe, expect, it } from "vitest";
import { PrintBundleRequestSchema, PrintJobRequestSchema, validateZpl, type JobRecord, type PrinterRecord } from "@spoolgrid/protocol";
import { gs1Diagnostics } from "../components/ZplValidator";
import { extractJobs, normalizeSnapshot } from "./api";
import { capabilityBadge, describeFault, formatMs, latencyHops, rerouteCandidates, shortId, tierForCapabilities, totalLatency } from "./format";
import { ZPL_PRESETS, buildPackingSlipPdf, demoBundleRequest, liveZplJobRequest, rolloReturnRequest } from "./samples";
import { utf8ToBase64 } from "./snippets";

const job = (over: Partial<JobRecord> = {}): JobRecord => ({
  job_id: "job_01JABCDEF",
  org_id: "org_dev",
  location_id: "loc_nj_3pl_01",
  station_id: "bench_04",
  role: "shipping_label_4x6",
  printer_id: "prn_zebra_bench04",
  status: "device_verified_printed",
  failover_strategy: "hold_and_notify_operator",
  copies: 1,
  payload_bytes: 1200,
  transcode: { applied: true, operations: ["scale_203_to_300_dpi"], output_format: "zpl", source_dpi: 203, target_dpi: 300 },
  latency: { created_at_ms: 1000, dispatched_at_ms: 1012, completed_at_ms: 1150, cloud_ms: 12, agent_ms: 4, hardware_ms: 96 },
  ...over,
});

const printer = (id: string, station: string, status: PrinterRecord["telemetry"]["status"], roles = ["shipping_label_4x6"]): PrinterRecord => ({
  printer_id: id,
  agent_id: "agt_sim_01",
  location_id: "loc_nj_3pl_01",
  station_id: station,
  name: id,
  model: "Zebra ZD421",
  roles,
  capabilities: { protocol: "zpl", transport: "tcp_9100", dpi: 203, media_width_mm: 101.6, supports_device_verification: true },
  telemetry: { status, paper_out: false, cover_open: false, ribbon_out: false, paused: false, head_overheat: false, updated_at_ms: 1 },
});

describe("honest capability badges", () => {
  it("labels Zebra TCP 9100 as device verified", () => {
    expect(capabilityBadge({ protocol: "zpl", transport: "tcp_9100", dpi: 300, media_width_mm: 101.6, supports_device_verification: true })).toBe(
      "ZPL · 300 DPI · TCP 9100 · Device Verified",
    );
  });
  it("labels Rollo WinSpool as OS spooled", () => {
    const caps = { protocol: "raster_thermal", transport: "winspool", dpi: 203, media_width_mm: 101.6, supports_device_verification: false } as const;
    expect(capabilityBadge(caps)).toBe("Raster · 203 DPI · WinSpool · OS Spooled");
    expect(tierForCapabilities({ ...caps, supports_device_verification: true })).toBe("spooled_to_os");
  });
});

describe("latency", () => {
  it("builds a cumulative waterfall", () => {
    const hops = latencyHops(job());
    expect(hops.map((h) => [h.key, h.offset, h.ms])).toEqual([
      ["cloud", 0, 12],
      ["agent", 12, 4],
      ["hardware", 16, 96],
    ]);
    expect(totalLatency(job())).toBe(150);
  });
  it("falls back to summed hops and derives cloud time from dispatch", () => {
    const j = job({ latency: { created_at_ms: 1000, dispatched_at_ms: 1020 } });
    expect(latencyHops(j)[0]!.ms).toBe(20);
    expect(totalLatency(j)).toBeUndefined();
    expect(totalLatency(job({ latency: { created_at_ms: 1, agent_ms: 5, hardware_ms: 50 } }))).toBe(55);
  });
  it("formats milliseconds", () => {
    expect(formatMs(undefined)).toBe("—");
    expect(formatMs(87.4)).toBe("87 ms");
    expect(formatMs(1534)).toBe("1.53 s");
  });
});

describe("reroute candidates", () => {
  const fleet = [
    printer("prn_zebra_bench04", "bench_04", "cover_open"),
    printer("prn_zebra_bench05", "bench_05", "online"),
    printer("prn_rollo_bench04", "bench_04", "online", ["return_label_4x6"]),
  ];
  it("offers only online printers sharing the job's role", () => {
    const held = job({ status: "held_printer_fault", fault_reason: "cover_open" });
    expect(rerouteCandidates(held, fleet).map((c) => c.printer_id)).toEqual(["prn_zebra_bench05"]);
  });
  it("drops alert candidates that have since faulted", () => {
    const held = job({ status: "held_printer_fault" });
    const faulted = fleet.map((p) => (p.printer_id === "prn_zebra_bench05" ? { ...p, telemetry: { ...p.telemetry, status: "paper_out" as const } } : p));
    const alert = {
      type: "operator.alert" as const,
      job_id: held.job_id,
      printer_id: "prn_zebra_bench04",
      printer_name: "Zebra",
      fault_reason: "cover_open",
      candidate_printers: [{ printer_id: "prn_zebra_bench05", station_id: "bench_05", name: "Backup" }],
      timestamp_ms: 1,
    };
    expect(rerouteCandidates(held, faulted, alert)).toEqual([]);
    expect(rerouteCandidates(held, fleet, alert)).toHaveLength(1);
  });
});

describe("misc formatting", () => {
  it("describes faults", () => {
    expect(describeFault("cover_open")).toBe("Printhead lid open");
    expect(describeFault("paper_out_during_print")).toBe("Out of labels (mid-print)");
  });
  it("shortens ids", () => {
    expect(shortId("job_01JABCDEFGHJKMNPQRS", 10)).toMatch(/^job_…/);
    expect(shortId("short")).toBe("short");
  });
});

describe("relay payload normalisation", () => {
  it("accepts wrapped snapshots and drops malformed rows", () => {
    const snap = normalizeSnapshot({ snapshot: { location_id: "loc", printers: [printer("a", "b", "online"), { nope: true }], scales: [], recent_jobs: [job()] } });
    expect(snap?.printers).toHaveLength(1);
    expect(snap?.recent_jobs).toHaveLength(1);
    expect(normalizeSnapshot("nope")).toBeNull();
  });
  it("extracts jobs from varied response shapes", () => {
    expect(extractJobs(job())).toHaveLength(1);
    expect(extractJobs({ job: job() })).toHaveLength(1);
    expect(extractJobs({ bundle_id: "b", jobs: [job(), job({ job_id: "job_2" })] })).toHaveLength(2);
    expect(extractJobs({ bundle: { jobs: [job()] } })).toHaveLength(1);
    expect(extractJobs({ ok: true })).toEqual([]);
  });
});

describe("demo payloads", () => {
  it("produces schema-valid bundle and job requests", () => {
    expect(PrintBundleRequestSchema.safeParse(demoBundleRequest()).success).toBe(true);
    expect(PrintJobRequestSchema.safeParse(rolloReturnRequest()).success).toBe(true);
    expect(PrintJobRequestSchema.safeParse(liveZplJobRequest("^XA^XZ", 203)).success).toBe(true);
  });

  it("builds a structurally valid PDF with a correct xref offset", () => {
    const pdf = atob(buildPackingSlipPdf({ orderId: "X-1", shipTo: ["A (B)"], lines: [{ sku: "S", description: "D", qty: 1, bin: "B" }] }));
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    const startxref = Number(pdf.match(/startxref\n(\d+)/)![1]);
    expect(pdf.slice(startxref, startxref + 4)).toBe("xref");
    expect(pdf).toContain("A \\(B\\)");
  });

  it("ships presets that exercise pass, check-digit failure, DPI scaling and ^BY1 warnings", () => {
    const [valid, corrupt, carrier, narrow] = ZPL_PRESETS.map((p) => validateZpl(p.zpl));
    expect(valid!.valid).toBe(true);
    expect(gs1Diagnostics(valid!).every((d) => d.ok)).toBe(true);
    expect(gs1Diagnostics(valid!).map((d) => d.kind).sort()).toEqual(["GTIN-14", "SSCC-18"]);
    expect(corrupt!.valid).toBe(false);
    expect(corrupt!.issues.map((i) => i.code)).toContain("INVALID_SSCC18_CHECK_DIGIT");
    expect(carrier!.detected_dpi_hint).toBe(203);
    expect(narrow!.issues.map((i) => i.code)).toContain("NARROW_BARCODE_300DPI");
  });

  it("base64-encodes UTF-8 for the PrintNode shim", () => {
    expect(utf8ToBase64("·")).toBe("wrc=");
  });
});
