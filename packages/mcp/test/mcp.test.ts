import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { computeGs1CheckDigit, type JobRecord, type PrinterRecord } from "@spoolgrid/protocol";
import { SpoolGridApiError, type SiteSnapshot } from "@spoolgrid/sdk";
import { describe, expect, it, vi } from "vitest";
import { createSpoolGridMcpServer, createToolHandlers, recentFaultFor, type SpoolGridMcpClient } from "../src/server.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NOW = 1_765_000_000_000;

function printer(over: Partial<PrinterRecord> & { status?: PrinterRecord["telemetry"]["status"] } = {}): PrinterRecord {
  const { status = "online", ...rest } = over;
  return {
    printer_id: "prn_zebra_bench04",
    agent_id: "agent_bench04",
    location_id: "loc_nj_3pl_01",
    station_id: "bench_04",
    name: "Zebra ZD421 (Bench 04)",
    model: "Zebra ZD421-300",
    roles: ["shipping_label_4x6"],
    capabilities: { protocol: "zpl", transport: "tcp_9100", dpi: 300, media_width_mm: 101.6, media_height_mm: 152.4, supports_device_verification: true },
    telemetry: {
      status,
      paper_out: status === "paper_out",
      cover_open: status === "cover_open",
      ribbon_out: false,
      paused: status === "paused" || status === "cover_open",
      head_overheat: false,
      labels_remaining: status === "paper_out" ? 0 : 312,
      raw_hs: "\x02030,0,0,1218,000,0,0,0,000,0,0,0\x03",
      updated_at_ms: NOW - 2000,
    },
    ...rest,
  };
}

const rollo = printer({
  printer_id: "prn_rollo_bench04",
  name: "Rollo X1038 (Returns)",
  model: "Rollo X1038",
  roles: ["return_label_4x6"],
  capabilities: { protocol: "raster_thermal", transport: "winspool", dpi: 203, media_width_mm: 101.6, media_height_mm: 152.4, supports_device_verification: false },
});

const brother = printer({
  printer_id: "prn_brother_slips",
  name: "Brother HL-L6200DW (Packing Slips)",
  model: "Brother HL-L6200DW",
  roles: ["packing_slip_letter"],
  capabilities: { protocol: "pdf_laser", transport: "cups_ipp", dpi: 600, media_width_mm: 215.9, media_height_mm: 279.4, supports_device_verification: true },
  status: "paper_out",
});

function job(over: Partial<JobRecord> = {}): JobRecord {
  return {
    job_id: "job_01",
    org_id: "org_dev",
    location_id: "loc_nj_3pl_01",
    station_id: "bench_04",
    role: "shipping_label_4x6",
    printer_id: "prn_zebra_bench04",
    printer_name: "Zebra ZD421 (Bench 04)",
    status: "device_verified_printed",
    confirmation_tier: "device_verified",
    failover_strategy: "hold_and_notify_operator",
    copies: 1,
    payload_bytes: 900,
    idempotency_key: "order-1",
    transcode: { applied: true, operations: ["scale_203_to_300_dpi"], output_format: "zpl", source_dpi: 203, target_dpi: 300 },
    latency: { created_at_ms: NOW - 5000, dispatched_at_ms: NOW - 4990, completed_at_ms: NOW - 4800, cloud_ms: 10, agent_ms: 40, hardware_ms: 150 },
    ...over,
  };
}

const scale = {
  scale_id: "scale_dymo_bench04",
  agent_id: "agent_bench04",
  location_id: "loc_nj_3pl_01",
  station_id: "bench_04",
  model: "Dymo M25",
  weight_grams: 1360.78,
  weight_oz: 48,
  weight_lb: 3,
  stable: true,
  unit_native: "oz" as const,
  timestamp_ms: NOW - 1000,
};

function snapshot(over: Partial<SiteSnapshot> = {}): SiteSnapshot {
  return { location_id: "loc_nj_3pl_01", printers: [printer(), rollo, brother], scales: [scale], recent_jobs: [], ...over };
}

function mockClient(over: Partial<{ [K in keyof SpoolGridMcpClient]: SpoolGridMcpClient[K] }> = {}) {
  const client = {
    getLocationStatus: vi.fn(async () => snapshot()),
    listJobs: vi.fn(async () => [job()]),
    getJob: vi.fn(async (id: string) => job({ job_id: id })),
    printJob: vi.fn(async () => ({ job: job({ status: "queued", confirmation_tier: undefined }), deduplicated: false })),
    printBundle: vi.fn(async () => ({
      bundle: { bundle_id: "bnd_1", station_id: "bench_04", status: "open" as const, job_ids: ["job_01", "job_02"], created_at_ms: NOW },
      jobs: [job({ status: "queued" }), job({ job_id: "job_02", role: "packing_slip_letter", printer_id: "prn_brother_slips", status: "held_printer_fault", fault_reason: "paper_out" })],
      deduplicated: false,
    })),
    ...over,
  };
  return client;
}

const handlers = (client: SpoolGridMcpClient) => createToolHandlers({ client, now: () => NOW });
const sc = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, any>;

const SSCC_BASE = "00012345600000001";
const SSCC_OK = `${SSCC_BASE}${computeGs1CheckDigit(SSCC_BASE)}`;
const SSCC_BAD = `${SSCC_BASE}${(computeGs1CheckDigit(SSCC_BASE) + 1) % 10}`;
const label = (sscc: string) => `^XA^PW812^LL1218^FO50,50^A0N,40,40^FDSHIP TO ACME^FS^FO50,200^BY3^BCN,200,Y,N,N^FD(00)${sscc}^FS^XZ`;

const offline = () => new SpoolGridApiError({ code: "NETWORK_ERROR", status: 0, message: "Network error: fetch failed" });

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

describe("spoolgrid_list_fleet", () => {
  it("summarizes printers with honest tiers, health and scales", async () => {
    const client = mockClient({ getLocationStatus: vi.fn(async () => snapshot({ recent_jobs: [job({ status: "held_printer_fault", fault_reason: "paper_out", printer_id: "prn_brother_slips" })] })) });
    const res = await handlers(client).spoolgrid_list_fleet({ location_id: "loc_nj_3pl_01", location_hint: "enam" });
    expect(res.isError).toBeUndefined();
    expect(client.getLocationStatus).toHaveBeenCalledWith("loc_nj_3pl_01", "enam");
    const data = sc(res);
    expect(data.summary).toEqual({ printers_total: 3, online: 2, faulted: 1, device_verified: 2, spooled_to_os: 1, scales: 1, held_jobs: 1 });
    const zebra = data.printers.find((p: any) => p.printer_id === "prn_zebra_bench04");
    expect(zebra).toMatchObject({ dpi: 300, media: "4×6 in", confirmation_tier: "device_verified", health: { status: "online", labels_remaining: 312, telemetry_age_s: 2 } });
    expect(data.printers.find((p: any) => p.printer_id === "prn_rollo_bench04").confirmation_tier).toBe("spooled_to_os");
    expect(data.scales[0]).toMatchObject({ model: "Dymo M25", weight_lb: 3, stable: true });
    expect((res.content[0] as { text: string }).text).toMatch(/2\/3 printers online.*Brother HL-L6200DW \(Packing Slips\): paper_out.*1 job\(s\) held/s);
  });

  it("returns a structured, hinted error when the relay is offline", async () => {
    const res = await handlers(mockClient({ getLocationStatus: vi.fn(async () => { throw offline(); }) })).spoolgrid_list_fleet({});
    expect(res.isError).toBe(true);
    expect(sc(res).error).toMatchObject({ code: "NETWORK_ERROR", hint: expect.stringMatching(/SPOOLGRID_BASE_URL/) });
  });

  it("handles an empty location", async () => {
    const res = await handlers(mockClient({ getLocationStatus: vi.fn(async () => snapshot({ printers: [], scales: [] })) })).spoolgrid_list_fleet({});
    expect(res.isError).toBeUndefined();
    expect((res.content[0] as { text: string }).text).toMatch(/No printers registered/);
  });
});

describe("spoolgrid_validate_zpl", () => {
  it("validates GS1 SSCC-18 check digits locally without touching the network", async () => {
    const client = mockClient();
    const good = await handlers(client).spoolgrid_validate_zpl({ zpl: label(SSCC_OK) });
    expect(sc(good)).toMatchObject({ valid: true, errors: [], gs1_identifiers: [`(00)${SSCC_OK}`], detected_dpi_hint: 203 });

    const bad = await handlers(client).spoolgrid_validate_zpl({ zpl: label(SSCC_BAD) });
    expect(bad.isError).toBeUndefined(); // invalid ZPL is a successful validation result
    expect(sc(bad).valid).toBe(false);
    expect(sc(bad).errors[0].code).toBe("INVALID_SSCC18_CHECK_DIGIT");
    for (const fn of Object.values(client)) expect(fn).not.toHaveBeenCalled();
  });

  it("scales 203 → 300 DPI on request", async () => {
    const res = await handlers(mockClient()).spoolgrid_validate_zpl({ zpl: label(SSCC_OK), target_dpi: 300 });
    expect(sc(res).conversion).toMatchObject({ source_dpi: 203, target_dpi: 300, converted: true });
    expect(sc(res).conversion.zpl).toMatch(/\^PW1200\^LL1800/);
  });
});

describe("spoolgrid_print_label", () => {
  it("submits ZPL with overlay, station and idempotency key", async () => {
    const client = mockClient();
    const res = await handlers(client).spoolgrid_print_label({
      role: "shipping_label_4x6",
      station_id: "bench_04",
      zpl: label(SSCC_OK),
      doc_tab_overlay: { lines: ["ORDER #10442"] },
      auto_transcode: true,
      idempotency_key: "order-10442-label",
    });
    expect(res.isError).toBeUndefined();
    expect(client.printJob).toHaveBeenCalledWith(
      {
        role: "shipping_label_4x6",
        station_id: "bench_04",
        source: { type: "raw_zpl", data: label(SSCC_OK), source_dpi: 203 },
        doc_tab_overlay: { lines: ["ORDER #10442"] },
        auto_transcode: true,
      },
      { idempotencyKey: "order-10442-label" },
    );
    expect(sc(res)).toMatchObject({ deduplicated: false, job: { job_id: "job_01", status: "queued", transcode: { operations: ["scale_203_to_300_dpi"] } } });
  });

  it("blocks invalid ZPL before anything reaches a printer", async () => {
    const client = mockClient();
    const res = await handlers(client).spoolgrid_print_label({ role: "shipping_label_4x6", zpl: label(SSCC_BAD) });
    expect(res.isError).toBe(true);
    expect(sc(res).error.code).toBe("INVALID_REQUEST");
    expect(sc(res).error.details[0].code).toBe("INVALID_SSCC18_CHECK_DIGIT");
    expect(client.printJob).not.toHaveBeenCalled();
  });

  it("requires exactly one document source", async () => {
    const client = mockClient();
    const none = await handlers(client).spoolgrid_print_label({ role: "x" });
    const two = await handlers(client).spoolgrid_print_label({ role: "x", zpl: "^XA^XZ", pdf_url: "https://e.x/a.pdf" });
    expect(none.isError && two.isError).toBe(true);
    expect(client.printJob).not.toHaveBeenCalled();
  });

  it("sends PDFs and surfaces held jobs with diagnostics guidance", async () => {
    const client = mockClient({
      printJob: vi.fn(async () => ({ job: job({ status: "held_printer_fault", fault_reason: "cover_open" }), deduplicated: true })),
    });
    const res = await handlers(client).spoolgrid_print_label({ role: "packing_slip_letter", pdf_base64: "JVBERi0=", page_size: "letter" });
    expect(vi.mocked(client.printJob).mock.calls[0]![0]).toMatchObject({ source: { type: "pdf_base64", data: "JVBERi0=", page_size: "letter" } });
    expect(sc(res).deduplicated).toBe(true);
    expect(sc(res).note).toMatch(/never silently moved.*spoolgrid_diagnose_printer/);
  });

  it("maps relay errors (agent offline, no printer for role) to hinted errors", async () => {
    for (const code of ["AGENT_OFFLINE", "NO_ONLINE_PRINTER_FOR_ROLE"] as const) {
      const client = mockClient({ printJob: vi.fn(async () => { throw new SpoolGridApiError({ code, status: 409, message: code, requestId: "req_1" }); }) });
      const res = await handlers(client).spoolgrid_print_label({ role: "shipping_label_4x6", zpl: label(SSCC_OK) });
      expect(res.isError).toBe(true);
      expect(sc(res).error).toMatchObject({ code, status: 409, request_id: "req_1", hint: expect.any(String) });
    }
  });
});

describe("spoolgrid_print_bundle", () => {
  it("dispatches label + packing slip atomically and flags held documents", async () => {
    const client = mockClient();
    const res = await handlers(client).spoolgrid_print_bundle({
      station_id: "bench_04",
      documents: [
        { role: "shipping_label_4x6", zpl: label(SSCC_OK), doc_tab_overlay: { lines: ["#10442"] } },
        { role: "packing_slip_letter", pdf_url: "https://example.com/slip.pdf" },
      ],
      idempotency_key: "order-10442",
      metadata: { order_id: "10442" },
    });
    expect(res.isError).toBeUndefined();
    expect(client.printBundle).toHaveBeenCalledWith(
      {
        station_id: "bench_04",
        metadata: { order_id: "10442" },
        documents: [
          { role: "shipping_label_4x6", source: { type: "raw_zpl", data: label(SSCC_OK), source_dpi: 203 }, doc_tab_overlay: { lines: ["#10442"] } },
          { role: "packing_slip_letter", source: { type: "pdf_url", url: "https://example.com/slip.pdf", page_size: "letter" } },
        ],
      },
      { idempotencyKey: "order-10442" },
    );
    expect(sc(res).jobs).toHaveLength(2);
    expect(sc(res).note).toMatch(/1 document\(s\) held/);
  });

  it("rejects the whole bundle if any ZPL document fails pre-flight", async () => {
    const client = mockClient();
    const res = await handlers(client).spoolgrid_print_bundle({ station_id: "bench_04", documents: [{ role: "a", zpl: label(SSCC_OK) }, { role: "b", zpl: label(SSCC_BAD) }] });
    expect(res.isError).toBe(true);
    expect(sc(res).error.message).toMatch(/documents\[1\]/);
    expect(client.printBundle).not.toHaveBeenCalled();
  });
});

describe("spoolgrid_inspect_jobs", () => {
  it("returns latency waterfalls, transcode ops and status counts", async () => {
    const client = mockClient({
      listJobs: vi.fn(async () => [job(), job({ job_id: "job_02", status: "held_printer_fault", fault_reason: "cover_open_during_print", latency: { created_at_ms: NOW - 1000 } })]),
    });
    const res = await handlers(client).spoolgrid_inspect_jobs({ limit: 10 });
    expect(client.listJobs).toHaveBeenCalledWith({ locationId: undefined, limit: 10 });
    const data = sc(res);
    expect(data.status_counts).toEqual({ device_verified_printed: 1, held_printer_fault: 1 });
    expect(data.jobs[0].latency_waterfall).toEqual({ cloud_ms: 10, agent_ms: 40, hardware_ms: 150, total_ms: 200 });
    expect(data.jobs[0].transcode).toMatchObject({ operations: ["scale_203_to_300_dpi"], dpi: "203→300" });
    expect(data.jobs[1].latency_waterfall.total_ms).toBeNull();

    const problems = await handlers(client).spoolgrid_inspect_jobs({ only_problems: true });
    expect(sc(problems).jobs.map((j: any) => j.job_id)).toEqual(["job_02"]);
  });

  it("fetches one job by id and reports JOB_NOT_FOUND cleanly", async () => {
    const client = mockClient();
    const one = await handlers(client).spoolgrid_inspect_jobs({ job_id: "job_77", location_id: "loc_x" });
    expect(client.getJob).toHaveBeenCalledWith("job_77", "loc_x");
    expect(sc(one).jobs[0].job_id).toBe("job_77");

    const missing = mockClient({ getJob: vi.fn(async () => { throw new SpoolGridApiError({ code: "JOB_NOT_FOUND", status: 404, message: "Job job_x not found." }); }) });
    const res = await handlers(missing).spoolgrid_inspect_jobs({ job_id: "job_x" });
    expect(res.isError).toBe(true);
    expect(sc(res).error.code).toBe("JOB_NOT_FOUND");
  });
});

describe("spoolgrid_diagnose_printer", () => {
  it("Zebra ZD421 cover_open → latch steps + human-approved resume, never executes RPC", async () => {
    const client = mockClient({
      getLocationStatus: vi.fn(async () => snapshot({ printers: [printer({ status: "cover_open" })] })),
      listJobs: vi.fn(async () => [job({ status: "held_printer_fault", fault_reason: "cover_open" })]),
    });
    const res = await handlers(client).spoolgrid_diagnose_printer({ printer_id: "prn_zebra_bench04" });
    expect(res.isError).toBeUndefined();
    const data = sc(res);
    expect(data.read_only).toBe(true);
    const [report] = data.diagnoses;
    expect(report.diagnosis).toMatchObject({ issue: "cover_open", severity: "critical", confirmation_tier: "device_verified" });
    expect(report.diagnosis.steps[0]).toMatch(/green side clips click/);
    expect(report.telemetry.flags).toEqual(["cover_open", "paused"]);
    expect(report.recent_faulted_jobs[0]).toMatchObject({ job_id: "job_01", fault_reason: "cover_open" });
    expect(report.suggested_safe_rpc).toMatchObject({ action: "resume_printer", requires_human_approval: true });
    // The client interface has no RPC method at all, and nothing else was called.
    expect(Object.keys(client)).not.toContain("triggerPrinterRpc");
  });

  it("Zebra paper_out → reload + ~JC calibration", async () => {
    const client = mockClient({ getLocationStatus: vi.fn(async () => snapshot({ printers: [printer({ status: "paper_out" })] })) });
    const res = await handlers(client).spoolgrid_diagnose_printer({ printer_id: "prn_zebra_bench04" });
    const report = sc(res).diagnoses[0];
    expect(report.diagnosis.issue).toBe("paper_out");
    expect(report.diagnosis.steps.join(" ")).toMatch(/4×6 direct thermal.*~JC/s);
    expect(report.suggested_safe_rpc.action).toBe("calibrate_zpl_media");
  });

  it("Rollo WinSpool guidance is honest about spooled_to_os", async () => {
    const client = mockClient({ getLocationStatus: vi.fn(async () => snapshot({ printers: [{ ...rollo, telemetry: { ...rollo.telemetry, status: "offline" } }] })) });
    const report = sc(await handlers(client).spoolgrid_diagnose_printer({ printer_id: "prn_rollo_bench04" })).diagnoses[0];
    expect(report.diagnosis.confirmation_tier).toBe("spooled_to_os");
    expect(report.diagnosis.steps.join(" ")).toMatch(/Use Printer Offline/);
    expect(report.diagnosis.verification_note).toMatch(/WinSpool/);
    expect(report.suggested_safe_rpc.action).toBe("refresh_telemetry");
  });

  it("without printer_id, reports only unhealthy printers", async () => {
    const res = await handlers(mockClient()).spoolgrid_diagnose_printer({});
    const data = sc(res);
    expect(data.printers_checked).toBe(3);
    expect(data.diagnoses.map((d: any) => d.printer_id)).toEqual(["prn_brother_slips"]);
    expect(data.diagnoses[0].diagnosis.steps.join(" ")).toMatch(/Tray 1/);
  });

  it("detects an offline bench agent from held jobs", async () => {
    const client = mockClient({ listJobs: vi.fn(async () => [job({ status: "held_agent_offline", fault_reason: undefined })]) });
    const report = sc(await handlers(client).spoolgrid_diagnose_printer({ printer_id: "prn_zebra_bench04" })).diagnoses[0];
    expect(report.diagnosis.issue).toBe("agent_offline");
    expect(report.diagnosis.steps.join(" ")).toMatch(/systemctl status spoolgrid-agent/);
  });

  it("falls back to snapshot jobs when listJobs fails, and errors for unknown printers", async () => {
    const client = mockClient({ listJobs: vi.fn(async () => { throw offline(); }) });
    const res = await handlers(client).spoolgrid_diagnose_printer({ printer_id: "prn_zebra_bench04" });
    expect(res.isError).toBeUndefined();

    const missing = await handlers(mockClient()).spoolgrid_diagnose_printer({ printer_id: "prn_nope" });
    expect(missing.isError).toBe(true);
    expect(sc(missing).error).toMatchObject({ code: "PRINTER_NOT_FOUND" });
    expect(sc(missing).error.details.available).toHaveLength(3);
  });

  it("surfaces relay outages as structured errors", async () => {
    const res = await handlers(mockClient({ getLocationStatus: vi.fn(async () => { throw offline(); }) })).spoolgrid_diagnose_printer({ printer_id: "x" });
    expect(res.isError).toBe(true);
    expect(sc(res).error.code).toBe("NETWORK_ERROR");
  });

  it("ignores stale faults but keeps still-held ones", () => {
    const stale = job({ status: "failed", fault_reason: "paper_out", latency: { created_at_ms: NOW - 3_600_000 } });
    expect(recentFaultFor("prn_zebra_bench04", [stale], NOW).reason).toBeUndefined();
    const held = job({ status: "held_printer_fault", fault_reason: "paper_out", latency: { created_at_ms: NOW - 3_600_000 } });
    expect(recentFaultFor("prn_zebra_bench04", [held], NOW).reason).toBe("paper_out");
  });
});

// ---------------------------------------------------------------------------
// Real MCP round-trip (in-memory transport)
// ---------------------------------------------------------------------------

describe("MCP server", () => {
  async function connect(client: SpoolGridMcpClient) {
    const server = createSpoolGridMcpServer({ client, now: () => NOW });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
    return mcp;
  }

  it("registers exactly the six documented tools with JSON input schemas", async () => {
    const mcp = await connect(mockClient());
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "spoolgrid_diagnose_printer",
      "spoolgrid_inspect_jobs",
      "spoolgrid_list_fleet",
      "spoolgrid_print_bundle",
      "spoolgrid_print_label",
      "spoolgrid_validate_zpl",
    ]);
    for (const tool of tools) {
      expect(tool.description!.length).toBeGreaterThan(80);
      expect(tool.inputSchema.type).toBe("object");
    }
    const print = tools.find((t) => t.name === "spoolgrid_print_label")!;
    expect(print.inputSchema.required).toEqual(["role"]);
    expect(Object.keys(print.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["role", "station_id", "doc_tab_overlay", "auto_transcode", "idempotency_key"]));
    expect(tools.find((t) => t.name === "spoolgrid_diagnose_printer")!.annotations?.readOnlyHint).toBe(true);
    await mcp.close();
  });

  it("calls a tool end-to-end and rejects schema-invalid arguments", async () => {
    const mcp = await connect(mockClient());
    const res = await mcp.callTool({ name: "spoolgrid_validate_zpl", arguments: { zpl: label(SSCC_OK), target_dpi: 300 } });
    expect((res.structuredContent as any).valid).toBe(true);

    const bad = await mcp.callTool({ name: "spoolgrid_validate_zpl", arguments: { zpl: label(SSCC_OK), target_dpi: 250 } });
    expect(bad.isError).toBe(true);
    await mcp.close();
  });
});

// ---------------------------------------------------------------------------
// The web dashboard keeps a mirror of the SDK's diagnostics knowledge base.
// ---------------------------------------------------------------------------

describe("diagnostics knowledge base mirror", () => {
  it("apps/web/src/lib/diagnostics.ts matches packages/sdk/src/diagnostics.ts (ignoring the header note)", async () => {
    const { readFileSync } = await import("node:fs");
    const strip = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/ \* NOTE:[\s\S]*?Keep (?:them|both) in sync[^\n]*\n/, "");
    expect(strip("../../../apps/web/src/lib/diagnostics.ts")).toBe(strip("../../sdk/src/diagnostics.ts"));
  });
});
