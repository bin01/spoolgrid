import { describe, expect, it } from "vitest";
import { PrinterHealthStatusSchema, type JobRecord, type PrinterRecord } from "@spoolgrid/protocol";
import { wireCommandFor } from "../components/DiagnosticsModal";
import {
  RECENT_FAULT_WINDOW_MS,
  activeFlags,
  availableActions,
  classifyPrinter,
  confirmationTierFor,
  diagnosePrinter,
  diagnosePrinterRecord,
  modelLabel,
  normalizeFaultReason,
  recentFaultFor,
  type DiagnosticInput,
} from "./diagnostics";

const NOW = 1_765_000_000_000;

const zebra = (status: DiagnosticInput["status"], over: Partial<DiagnosticInput> = {}): DiagnosticInput => ({
  model: "Zebra ZD421-300",
  protocol: "zpl",
  transport: "tcp_9100",
  status,
  telemetry: { [status]: true },
  ...over,
});
const rollo = (status: DiagnosticInput["status"], over: Partial<DiagnosticInput> = {}): DiagnosticInput => ({
  model: "Rollo X1038",
  protocol: "raster_thermal",
  transport: "winspool",
  status,
  supportsDeviceVerification: false,
  ...over,
});
const brother = (status: DiagnosticInput["status"], over: Partial<DiagnosticInput> = {}): DiagnosticInput => ({
  model: "Brother HL-L6200DW",
  protocol: "pdf_laser",
  transport: "cups_ipp",
  status,
  ...over,
});

function printerRecord(over: Partial<PrinterRecord> = {}, telemetry: Partial<PrinterRecord["telemetry"]> = {}): PrinterRecord {
  return {
    printer_id: "prn_zebra_bench04",
    agent_id: "agent_01",
    location_id: "loc_nj_3pl_01",
    station_id: "bench_04",
    name: "Zebra ZD421 (Bench 04)",
    model: "Zebra ZD421-300",
    roles: ["shipping_label_4x6"],
    capabilities: { protocol: "zpl", transport: "tcp_9100", dpi: 300, media_width_mm: 101.6, media_height_mm: 152.4, supports_device_verification: true },
    telemetry: { status: "online", paper_out: false, cover_open: false, ribbon_out: false, paused: false, head_overheat: false, labels_remaining: 300, updated_at_ms: NOW, ...telemetry },
    ...over,
  };
}

function job(over: Partial<JobRecord> = {}): JobRecord {
  return {
    job_id: "job_01",
    org_id: "org_dev",
    location_id: "loc_nj_3pl_01",
    role: "shipping_label_4x6",
    printer_id: "prn_zebra_bench04",
    status: "held_printer_fault",
    fault_reason: "cover_open",
    failover_strategy: "hold_and_notify_operator",
    copies: 1,
    payload_bytes: 100,
    transcode: { applied: false, operations: [], output_format: "zpl" },
    latency: { created_at_ms: NOW - 60_000 },
    ...over,
  };
}

describe("classification", () => {
  it("recognises the warehouse printer families", () => {
    expect(classifyPrinter("Zebra ZD421-300", "zpl")).toBe("zebra_zd");
    expect(classifyPrinter("Zebra ZT411", "zpl")).toBe("zebra");
    expect(classifyPrinter("Rollo X1038", "raster_thermal")).toBe("rollo");
    expect(classifyPrinter("Brother HL-L6200DW", "pdf_laser")).toBe("brother_laser");
    expect(classifyPrinter("DYMO LabelWriter 4XL", "raster_thermal")).toBe("dymo_labelwriter");
    expect(classifyPrinter("Honeywell PC42t", "zpl")).toBe("generic_zpl");
    expect(classifyPrinter("HP LaserJet", "pdf_laser")).toBe("generic_laser");
    expect(classifyPrinter("Munbyn", "raster_thermal")).toBe("generic_thermal");
  });

  it("strips DPI suffixes from model labels", () => {
    expect(modelLabel("Zebra ZD421-203")).toBe("Zebra ZD421");
    expect(modelLabel("Rollo X1038")).toBe("Rollo X1038");
  });

  it("is honest about confirmation tiers", () => {
    expect(confirmationTierFor("tcp_9100")).toBe("device_verified");
    expect(confirmationTierFor("zebra_weblink")).toBe("device_verified");
    expect(confirmationTierFor("cups_ipp")).toBe("device_verified");
    expect(confirmationTierFor("winspool")).toBe("spooled_to_os");
    expect(confirmationTierFor("tcp_9100", false)).toBe("spooled_to_os");
  });

  it("only offers ~JC calibration to ZPL printers", () => {
    expect(availableActions("zpl", "tcp_9100")).toEqual(["calibrate_zpl_media", "resume_printer", "refresh_telemetry"]);
    expect(availableActions("pdf_laser", "cups_ipp")).toEqual(["resume_printer", "refresh_telemetry"]);
    expect(availableActions("raster_thermal", "winspool")).toEqual(["refresh_telemetry"]);
  });

  it("normalizes fault reasons", () => {
    expect(normalizeFaultReason("cover_open_during_print")).toBe("cover_open");
    expect(normalizeFaultReason("blob_fetch_failed: 403 Forbidden")).toBe("blob_fetch_failed");
    expect(normalizeFaultReason("  ")).toBeUndefined();
    expect(normalizeFaultReason(undefined)).toBeUndefined();
  });

  it("collects ~HS flags from status, booleans and an empty roll", () => {
    expect(activeFlags("cover_open", { cover_open: true, paused: true })).toEqual(["cover_open", "paused"]);
    expect(activeFlags("online", { labels_remaining: 0 })).toEqual(["paper_out"]);
    expect(activeFlags("offline", {})).toEqual(["offline"]);
  });
});

describe("Zebra ZD421 playbooks", () => {
  it("cover_open → close latches until both green clips click, then resume", () => {
    const d = diagnosePrinter(zebra("cover_open", { telemetry: { cover_open: true, paused: true } }));
    expect(d).toMatchObject({ family: "zebra_zd", model_label: "Zebra ZD421", issue: "cover_open", severity: "critical", confirmation_tier: "device_verified" });
    expect(d.steps[0]).toBe("Close printhead latches firmly until both green side clips click, then press Feed or click Resume.");
    expect(d.recommended_action).toMatchObject({ action: "resume_printer", requires_human_approval: true });
  });

  it("paper_out → load 4×6 direct thermal roll face-up and run ~JC", () => {
    const d = diagnosePrinter(zebra("paper_out"));
    expect(d.issue).toBe("paper_out");
    expect(d.steps.join("\n")).toMatch(/4×6 direct thermal roll face-up.*media guides/);
    expect(d.steps.join("\n")).toMatch(/Media Calibration \(`~JC`\)/);
    expect(d.recommended_action?.action).toBe("calibrate_zpl_media");
  });

  it("paused (no physical fault) → press Pause / Resume (~PS)", () => {
    const d = diagnosePrinter(zebra("paused"));
    expect(d.issue).toBe("paused");
    expect(d.severity).toBe("warning");
    expect(d.recommended_action?.action).toBe("resume_printer");
  });

  it("a physical fault outranks the pause flag it causes", () => {
    expect(diagnosePrinter(zebra("paused", { telemetry: { paused: true, cover_open: true } })).issue).toBe("cover_open");
    expect(diagnosePrinter(zebra("paused", { telemetry: { paused: true, paper_out: true } })).issue).toBe("paper_out");
  });

  it("ribbon_out explains the direct-thermal ^MTD mode mismatch", () => {
    expect(diagnosePrinter(zebra("ribbon_out")).steps.join(" ")).toMatch(/\^MTD/);
  });

  it("offline → power / Ethernet / IP checks + telemetry refresh", () => {
    const d = diagnosePrinter(zebra("offline", { telemetry: {} }));
    expect(d.issue).toBe("offline");
    expect(d.steps.join(" ")).toMatch(/Ethernet link light/);
    expect(d.recommended_action?.action).toBe("refresh_telemetry");
  });
});

describe("Rollo X1038 (WinSpool) playbooks", () => {
  it("offline → Windows queue / Use Printer Offline guidance, honest spooled_to_os", () => {
    const d = diagnosePrinter(rollo("offline"));
    expect(d.family).toBe("rollo");
    expect(d.confirmation_tier).toBe("spooled_to_os");
    expect(d.steps.join(" ")).toMatch(/Use Printer Offline/);
    expect(d.steps.join(" ")).toMatch(/Print Spooler/);
    expect(d.steps.at(-1)).toMatch(/WinSpool can't confirm/);
    expect(d.verification_note).toMatch(/WinSpool/);
    expect(d.recommended_action?.action).toBe("refresh_telemetry");
  });

  it("paper_out → re-learn label size via the top button", () => {
    expect(diagnosePrinter(rollo("paper_out")).steps.join(" ")).toMatch(/beeps once/);
  });

  it("never suggests ZPL-only or resume actions on WinSpool", () => {
    for (const status of PrinterHealthStatusSchema.options) {
      expect(diagnosePrinter(rollo(status)).recommended_action?.action ?? "refresh_telemetry").toBe("refresh_telemetry");
    }
  });
});

describe("Brother HL-L6200DW (IPP) playbooks", () => {
  it("paper_out → Tray 1 / paper guides check", () => {
    const d = diagnosePrinter(brother("paper_out"));
    expect(d.family).toBe("brother_laser");
    expect(d.headline).toMatch(/Tray/);
    expect(d.steps.join(" ")).toMatch(/Tray 1.*Letter paper/);
    expect(d.verification_note).toMatch(/IPP/);
  });

  it("error → jam clearing by LCD location", () => {
    expect(diagnosePrinter(brother("error")).steps.join(" ")).toMatch(/jam/i);
  });

  it("paused → IPP Resume-Printer is allowed", () => {
    expect(diagnosePrinter(brother("paused")).recommended_action?.action).toBe("resume_printer");
  });
});

describe("fault history", () => {
  it("online printer with a recent fault → recovered (warning)", () => {
    const d = diagnosePrinter(zebra("online", { telemetry: {}, recentFaultReason: "paper_out_during_print" }));
    expect(d.issue).toBe("recovered");
    expect(d.severity).toBe("warning");
    expect(d.fault_reason).toBe("paper_out");
  });

  it("agent_offline and blob fetch failures get cross-cutting playbooks", () => {
    expect(diagnosePrinter(zebra("online", { telemetry: {}, recentFaultReason: "agent_offline" })).steps.join(" ")).toMatch(/SpoolGridAgent/);
    expect(diagnosePrinter(zebra("offline", { telemetry: {}, recentFaultReason: "agent_offline" })).issue).toBe("agent_offline");
    expect(diagnosePrinter(zebra("online", { telemetry: {}, recentFaultReason: "blob_fetch_failed: 403" })).issue).toBe("payload_fetch_failed");
  });

  it("operator cancellations are not faults", () => {
    expect(diagnosePrinter(zebra("online", { telemetry: {}, recentFaultReason: "cancelled_by_operator" })).issue).toBe("healthy");
  });

  it("healthy printers get no recommended action", () => {
    const d = diagnosePrinter(zebra("online", { telemetry: {} }));
    expect(d.issue).toBe("healthy");
    expect(d.severity).toBe("ok");
    expect(d.recommended_action).toBeUndefined();
  });

  it("recentFaultFor prefers still-held jobs and ignores stale history", () => {
    const stale = job({ status: "failed", fault_reason: "paper_out", latency: { created_at_ms: NOW - RECENT_FAULT_WINDOW_MS - 1 } });
    expect(recentFaultFor("prn_zebra_bench04", [stale], NOW).reason).toBeUndefined();
    const held = job({ latency: { created_at_ms: NOW - 3_600_000 } });
    expect(recentFaultFor("prn_zebra_bench04", [stale, held], NOW)).toMatchObject({ reason: "cover_open", jobs: [stale, held] }) // newest first; held wins regardless;
    expect(recentFaultFor("prn_zebra_bench04", [job({ status: "held_agent_offline", fault_reason: undefined })], NOW).reason).toBe("agent_offline");
    expect(recentFaultFor("other_printer", [held], NOW).jobs).toEqual([]);
  });

  it("diagnosePrinterRecord combines live telemetry with job history", () => {
    const d = diagnosePrinterRecord(printerRecord({}, { status: "cover_open", cover_open: true, paused: true }), [job()], NOW);
    expect(d.issue).toBe("cover_open");
    expect(d.recent_faulted_jobs.map((j) => j.job_id)).toEqual(["job_01"]);
  });
});

describe("safety invariants", () => {
  it("every recommendation is a non-destructive action available on that printer and needs human approval", () => {
    const combos: Array<Pick<DiagnosticInput, "model" | "protocol" | "transport">> = [
      { model: "Zebra ZD421-300", protocol: "zpl", transport: "tcp_9100" },
      { model: "Zebra ZD621", protocol: "zpl", transport: "zebra_weblink" },
      { model: "Rollo X1038", protocol: "raster_thermal", transport: "winspool" },
      { model: "Brother HL-L6200DW", protocol: "pdf_laser", transport: "cups_ipp" },
      { model: "DYMO LabelWriter 5XL", protocol: "raster_thermal", transport: "winspool" },
      { model: "Generic ESC/POS", protocol: "escpos", transport: "tcp_9100" },
    ];
    for (const combo of combos) {
      for (const status of PrinterHealthStatusSchema.options) {
        for (const recentFaultReason of [undefined, "cover_open_during_print", "agent_offline"]) {
          const d = diagnosePrinter({ ...combo, status, recentFaultReason });
          expect(d.steps.length).toBeGreaterThan(0);
          expect(d.headline.length).toBeGreaterThan(0);
          if (d.recommended_action) {
            expect(d.available_actions).toContain(d.recommended_action.action);
            expect(d.recommended_action.action).not.toBe("cancel_job");
            expect(d.recommended_action.requires_human_approval).toBe(true);
          }
        }
      }
    }
  });

  it("shows the exact wire command an operator is approving", () => {
    const z = printerRecord();
    const ipp = printerRecord({ capabilities: { ...z.capabilities, protocol: "pdf_laser", transport: "cups_ipp" } });
    expect(wireCommandFor("calibrate_zpl_media", z)).toBe("~JC");
    expect(wireCommandFor("resume_printer", z)).toBe("~PS");
    expect(wireCommandFor("refresh_telemetry", z)).toBe("~HS");
    expect(wireCommandFor("resume_printer", ipp)).toBe("IPP Resume-Printer");
  });
});
