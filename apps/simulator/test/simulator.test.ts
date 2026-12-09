import { describe, expect, it } from "vitest";
import {
  AgentToRelayMessageSchema,
  appendDocTabOverlay,
  parseZplHostStatus,
  type AgentToRelayMessage,
} from "@spoolgrid/protocol";
import {
  GRAMS_PER_LB,
  GRAMS_PER_OZ,
  SIM_PRINTERS,
  buildScaleReading,
  buildZebraHostStatus,
  confirmationFor,
  convertGrams,
  extractDocTabLines,
  hardwareTimingRange,
  sampleHardwareMs,
  settleSequence,
  telemetryFor,
  zebraTelemetry,
} from "../src/fleet.js";
import { WarehouseSimulator } from "../src/simulator.js";

const printer = (id: string) => {
  const def = SIM_PRINTERS.find((p) => p.printer_id === id);
  if (!def) throw new Error(`missing ${id}`);
  return def;
};

describe("Zebra ~HS fault generation", () => {
  it("builds a genuine 3-line STX/ETX framed payload", () => {
    const raw = buildZebraHostStatus({ fault: "online", dpi: 300, labelsRemaining: 475 });
    const lines = raw.split("\r\n").filter(Boolean);
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.startsWith("\x02")).toBe(true);
      expect(line.endsWith("\x03")).toBe(true);
    }
    expect(lines[0]!.slice(1, -1).split(",")).toHaveLength(12);
    expect(lines[1]!.slice(1, -1).split(",")).toHaveLength(11);
    // 6" label at 300 dpi
    expect(parseZplHostStatus(raw)?.labelLengthDots).toBe(1800);
    expect(parseZplHostStatus(raw)?.labelsRemaining).toBe(475);
  });

  it.each([
    ["online", "online", { paper_out: false, cover_open: false, paused: false }],
    ["cover_open", "cover_open", { paper_out: false, cover_open: true, paused: true }],
    ["paper_out", "paper_out", { paper_out: true, cover_open: false, paused: true }],
    ["paused", "paused", { paper_out: false, cover_open: false, paused: true }],
  ] as const)("fault %s round-trips through parseZplHostStatus → %s", (fault, status, flags) => {
    const telemetry = zebraTelemetry({ fault, dpi: 203, labelsRemaining: 100 }, 1_700_000_000_000);
    expect(telemetry.status).toBe(status);
    expect(telemetry).toMatchObject(flags);
    expect(telemetry.raw_hs).toContain("\x02");
    expect(telemetry.updated_at_ms).toBe(1_700_000_000_000);
  });

  it("uses ~HS for Zebra printers but direct spooler status for Rollo/Brother", () => {
    expect(telemetryFor(printer("prn_zebra_bench04"), "cover_open", 10, 1).raw_hs).toBeDefined();
    const rollo = telemetryFor(printer("prn_rollo_bench04"), "paper_out", 0, 1);
    expect(rollo.raw_hs).toBeUndefined();
    expect(rollo.status).toBe("paper_out");
  });
});

describe("honest confirmation tiers", () => {
  it("Zebra TCP 9100 is device verified", () => {
    expect(confirmationFor(printer("prn_zebra_bench04").capabilities)).toEqual({
      status: "device_verified_printed",
      confirmation_tier: "device_verified",
    });
  });

  it("Brother CUPS/IPP is device verified", () => {
    expect(confirmationFor(printer("prn_brother_slips").capabilities).confirmation_tier).toBe("device_verified");
  });

  it("Rollo WinSpool only ever claims spooled_to_os", () => {
    expect(confirmationFor(printer("prn_rollo_bench04").capabilities)).toEqual({
      status: "spooled_to_os",
      confirmation_tier: "spooled_to_os",
    });
  });

  it("never lets WinSpool claim device verification even if the flag is set", () => {
    const caps = { ...printer("prn_rollo_bench04").capabilities, supports_device_verification: true };
    expect(confirmationFor(caps).confirmation_tier).toBe("spooled_to_os");
  });

  it("samples hardware timing inside the per-protocol envelope", () => {
    const expected: Record<string, [number, number]> = {
      prn_zebra_bench04: [45, 140],
      prn_rollo_bench04: [90, 180],
      prn_brother_slips: [180, 350],
    };
    for (const [id, range] of Object.entries(expected)) {
      const caps = printer(id).capabilities;
      expect(hardwareTimingRange(caps)).toEqual(range);
      expect(sampleHardwareMs(caps, 1, () => 0)).toBe(range[0]);
      expect(sampleHardwareMs(caps, 1, () => 0.9999)).toBe(range[1]);
    }
  });
});

describe("USB HID scale weight conversion", () => {
  it("converts grams to oz and lb", () => {
    expect(convertGrams(GRAMS_PER_LB)).toEqual({ weight_grams: 453.6, weight_oz: 16, weight_lb: 1 });
    expect(convertGrams(GRAMS_PER_OZ * 8).weight_oz).toBe(8);
    expect(convertGrams(1000)).toEqual({ weight_grams: 1000, weight_oz: 35.3, weight_lb: 2.205 });
    expect(convertGrams(-5).weight_grams).toBe(0);
  });

  it("builds schema-valid scale.reading messages", () => {
    const reading = buildScaleReading({ agent_id: "agt", location_id: "loc", station_id: "bench_04" }, 2268, true, 42);
    expect(reading).toMatchObject({ scale_id: "scale_dymo_bench04", model: "Dymo M25", stable: true, weight_lb: 5 });
    const msg: AgentToRelayMessage = { type: "scale.reading", reading };
    expect(AgentToRelayMessageSchema.safeParse(msg).success).toBe(true);
  });

  it("caps readings at the Dymo M25 25 lb capacity", () => {
    const reading = buildScaleReading({ agent_id: "a", location_id: "l", station_id: "s" }, 50_000, true, 1);
    expect(reading.weight_lb).toBeCloseTo(25, 1);
  });

  it("settles from unstable overshoot to a stable target within 250ms", () => {
    const steps = settleSequence(1500, () => 0.5);
    expect(steps.map((s) => s.stable)).toEqual([false, false, true]);
    expect(steps[0]!.grams).toBeGreaterThan(1500);
    expect(steps.at(-1)).toEqual({ at_ms: 250, grams: 1500, stable: true });
  });
});

describe("doc-tab extraction", () => {
  it("recovers SKU lines appended by appendDocTabOverlay", () => {
    const zpl = appendDocTabOverlay("^XA^PW1218^FO50,50^A0N,40,40^FDSHIP TO^FS^XZ", ["ORD 1001", "SKU TEE-BLK-M x2"], 300);
    expect(extractDocTabLines(zpl)).toEqual(["ORD 1001", "SKU TEE-BLK-M x2"]);
    expect(extractDocTabLines("^XA^FO1,1^FDHELLO^FS^XZ")).toEqual([]);
  });
});

describe("WarehouseSimulator job handling", () => {
  const makeSim = () => {
    const sim = new WarehouseSimulator({}, { quiet: true, sleep: async () => undefined, rng: () => 0.5 });
    const out: AgentToRelayMessage[] = [];
    sim.on("outbound", (m: AgentToRelayMessage) => out.push(m));
    return { sim, out };
  };

  const dispatch = (printerId: string, format: "zpl" | "pdf" | "raster_instructions" = "zpl") => ({
    type: "job.dispatch" as const,
    job_id: `job_${printerId}`,
    printer_id: printerId,
    copies: 1,
    format,
    payload_inline: "^XA^FO10,10^FDTEST^FS^XZ",
    dispatched_at_ms: Date.now(),
  });

  it("holds jobs on a faulted Zebra instead of printing", async () => {
    const { sim, out } = makeSim();
    sim.setFault("prn_zebra_bench04", "cover_open");
    await sim.handleRelayMessage(dispatch("prn_zebra_bench04"));
    const ack = out.find((m) => m.type === "job.ack");
    expect(ack).toMatchObject({ status: "held_printer_fault", fault_reason: "cover_open" });
    const telemetry = out.find((m) => m.type === "printer.telemetry");
    expect(telemetry && AgentToRelayMessageSchema.safeParse(telemetry).success).toBe(true);
  });

  it("acks Zebra as device_verified and Rollo as spooled_to_os", async () => {
    const { sim, out } = makeSim();
    await sim.handleRelayMessage(dispatch("prn_zebra_bench04"));
    await sim.handleRelayMessage(dispatch("prn_rollo_bench04", "raster_instructions"));
    const acks = out.filter((m) => m.type === "job.ack");
    expect(acks[0]).toMatchObject({ status: "device_verified_printed", confirmation_tier: "device_verified" });
    expect(acks[1]).toMatchObject({ status: "spooled_to_os", confirmation_tier: "spooled_to_os" });
    for (const ack of acks) expect(AgentToRelayMessageSchema.safeParse(ack).success).toBe(true);
  });

  it("resume_printer RPC clears the fault and replies with fresh ~HS", async () => {
    const { sim, out } = makeSim();
    sim.setFault("prn_zebra_bench04", "paper_out");
    await sim.handleRelayMessage({ type: "rpc.invoke", rpc_id: "rpc_1", printer_id: "prn_zebra_bench04", action: "resume_printer" });
    expect(sim.getPrinterTelemetry("prn_zebra_bench04")?.status).toBe("online");
    expect(out.at(-1)).toMatchObject({ type: "rpc.result", rpc_id: "rpc_1", ok: true });
  });

  it("sends a schema-valid agent.hello with all 4 printers", () => {
    const { sim, out } = makeSim();
    sim.sendHello();
    const hello = out[0];
    expect(AgentToRelayMessageSchema.safeParse(hello).success).toBe(true);
    expect(hello?.type === "agent.hello" && hello.printers.map((p) => p.printer_id)).toEqual([
      "prn_zebra_bench04",
      "prn_zebra_bench05",
      "prn_rollo_bench04",
      "prn_brother_slips",
    ]);
  });
});
