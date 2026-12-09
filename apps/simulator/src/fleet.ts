/**
 * Pure, deterministic building blocks for the warehouse simulator:
 * printer fleet definitions, Zebra ~HS payload generation, honest
 * confirmation-tier mapping, hardware timing envelopes and USB scale maths.
 *
 * Everything in here is side-effect free so it can be unit tested directly.
 */
import {
  parseZplHostStatus,
  zplHostStatusToTelemetry,
  type ConfirmationTier,
  type PrinterCapabilities,
  type PrinterTelemetry,
  type ScaleReading,
} from "@spoolgrid/protocol";

export type SimFault = "online" | "cover_open" | "paper_out" | "paused";
export const SIM_FAULTS: readonly SimFault[] = ["online", "cover_open", "paper_out", "paused"];

export function isSimFault(value: unknown): value is SimFault {
  return typeof value === "string" && (SIM_FAULTS as readonly string[]).includes(value);
}

export interface SimPrinterDefinition {
  printer_id: string;
  name: string;
  model: string;
  station_id: string;
  roles: string[];
  capabilities: PrinterCapabilities;
  /** Labels (or sheets) on a fresh roll / tray. */
  media_capacity: number;
}

export const SIM_PRINTERS: readonly SimPrinterDefinition[] = [
  {
    printer_id: "prn_zebra_bench04",
    name: "Zebra ZD421 (Bench 04)",
    model: "Zebra ZD421-300",
    station_id: "bench_04",
    roles: ["shipping_label_4x6", "compliance_label_4x6"],
    capabilities: {
      protocol: "zpl",
      transport: "tcp_9100",
      dpi: 300,
      media_width_mm: 101.6,
      media_height_mm: 152.4,
      supports_device_verification: true,
    },
    media_capacity: 475,
  },
  {
    printer_id: "prn_zebra_bench05",
    name: "Zebra ZD421 (Bench 05 Backup)",
    model: "Zebra ZD421-203",
    station_id: "bench_05",
    roles: ["shipping_label_4x6"],
    capabilities: {
      protocol: "zpl",
      transport: "tcp_9100",
      dpi: 203,
      media_width_mm: 101.6,
      media_height_mm: 152.4,
      supports_device_verification: true,
    },
    media_capacity: 475,
  },
  {
    printer_id: "prn_rollo_bench04",
    name: "Rollo X1038 (Returns)",
    model: "Rollo X1038",
    station_id: "bench_04",
    roles: ["return_label_4x6"],
    capabilities: {
      protocol: "raster_thermal",
      transport: "winspool",
      dpi: 203,
      media_width_mm: 101.6,
      media_height_mm: 152.4,
      supports_device_verification: false,
    },
    media_capacity: 500,
  },
  {
    printer_id: "prn_brother_slips",
    name: "Brother HL-L6200DW (Packing Slips)",
    model: "Brother HL-L6200DW",
    station_id: "bench_04",
    roles: ["packing_slip_letter"],
    capabilities: {
      protocol: "pdf_laser",
      transport: "cups_ipp",
      dpi: 600,
      media_width_mm: 215.9,
      media_height_mm: 279.4,
      supports_device_verification: true,
    },
    media_capacity: 520,
  },
];

export const SIM_SCALE = {
  scale_id: "scale_dymo_bench04",
  model: "Dymo M25",
  station_id: "bench_04",
  /** Dymo M25 capacity: 25 lb. */
  max_grams: 11_339.8,
} as const;

/** True when the printer speaks ZPL and can therefore answer a Zebra `~HS` query. */
export function isZebraPrinter(def: Pick<SimPrinterDefinition, "capabilities">): boolean {
  return def.capabilities.protocol === "zpl";
}

// ---------------------------------------------------------------------------
// Zebra ~HS (Host Status Return) generation
// ---------------------------------------------------------------------------

const STX = "\x02";
const ETX = "\x03";

export interface ZebraHostStatusInput {
  fault: SimFault;
  dpi: number;
  labelsRemaining: number;
  /** Label length in inches (defaults to a 4x6 shipping label). */
  labelLengthInches?: number;
  formatsInBuffer?: number;
}

/**
 * Builds a genuine 3-line Zebra `~HS` response, byte-for-byte in the format a
 * ZD421 returns over TCP 9100:
 *
 *   <STX>aaa,b,c,dddd,eee,f,g,h,iii,j,k,l<ETX><CR><LF>
 *   <STX>mmm,n,o,p,q,r,s,t,uuuuuuuu,v,www<ETX><CR><LF>
 *   <STX>xxxx,y<ETX><CR><LF>
 *
 * Real Zebras also raise the pause flag when the head opens or media runs out,
 * so we mirror that behaviour.
 */
export function buildZebraHostStatus(input: ZebraHostStatusInput): string {
  const paperOut = input.fault === "paper_out" ? 1 : 0;
  const headUp = input.fault === "cover_open" ? 1 : 0;
  const paused = input.fault === "online" ? 0 : 1;
  const labelLengthDots = Math.round((input.labelLengthInches ?? 6) * input.dpi);
  const formats = Math.max(0, Math.min(999, input.formatsInBuffer ?? 0));
  const labels = Math.max(0, Math.min(99_999_999, Math.floor(input.labelsRemaining)));

  const pad = (n: number, width: number): string => String(n).padStart(width, "0");

  // a=comm settings, b=paper out, c=pause, d=label length (dots), e=formats in buffer,
  // f=buffer full, g=comm diag mode, h=partial format, i=unused, j=corrupt RAM,
  // k=under temp, l=over temp
  const line1 = ["030", paperOut, paused, pad(labelLengthDots, 4), pad(formats, 3), 0, 0, 0, "000", 0, 0, 0].join(",");
  // m=function settings, n=unused, o=head up, p=ribbon out, q=thermal transfer,
  // r=print mode (2=tear-off), s=print width mode, t=label waiting,
  // u=labels remaining in batch, v=format while printing, w=graphics stored
  const line2 = ["001", 0, headUp, 0, 0, 2, 6, 0, pad(labels, 8), 1, "000"].join(",");
  // x=password, y=static RAM installed
  const line3 = "1234,0";

  return [line1, line2, line3].map((line) => `${STX}${line}${ETX}\r\n`).join("");
}

/** Generates a `~HS` payload and runs it through the shared protocol parser. */
export function zebraTelemetry(input: ZebraHostStatusInput, nowMs: number): PrinterTelemetry {
  const raw = buildZebraHostStatus(input);
  const parsed = parseZplHostStatus(raw);
  if (!parsed) {
    throw new Error("Simulator produced an unparseable ~HS payload");
  }
  return zplHostStatusToTelemetry(parsed, raw, nowMs);
}

/**
 * Telemetry for non-ZPL printers (WinSpool / CUPS IPP). These can't answer
 * `~HS`, so the status is reported directly from the OS spooler / IPP attributes.
 */
export function directTelemetry(fault: SimFault, labelsRemaining: number, nowMs: number): PrinterTelemetry {
  return {
    status: fault,
    paper_out: fault === "paper_out",
    cover_open: fault === "cover_open",
    ribbon_out: false,
    paused: fault !== "online",
    head_overheat: false,
    labels_remaining: Math.max(0, Math.floor(labelsRemaining)),
    updated_at_ms: nowMs,
  };
}

export function telemetryFor(
  def: SimPrinterDefinition,
  fault: SimFault,
  labelsRemaining: number,
  nowMs: number,
): PrinterTelemetry {
  if (isZebraPrinter(def)) {
    return zebraTelemetry(
      {
        fault,
        dpi: def.capabilities.dpi,
        labelsRemaining,
        labelLengthInches: (def.capabilities.media_height_mm ?? 152.4) / 25.4,
      },
      nowMs,
    );
  }
  return directTelemetry(fault, labelsRemaining, nowMs);
}

/** Returns the blocking fault reason for a telemetry frame, or `null` if the printer can print. */
export function blockingFault(telemetry: PrinterTelemetry): string | null {
  if (telemetry.status === "online") return null;
  return telemetry.status;
}

// ---------------------------------------------------------------------------
// Honest confirmation tiers + hardware timing
// ---------------------------------------------------------------------------

export interface PrintConfirmation {
  status: "device_verified_printed" | "spooled_to_os";
  confirmation_tier: ConfirmationTier;
}

/**
 * Honest hardware confirmation. Only transports that can read back the
 * physical device state (Zebra TCP 9100 `~HS`, Zebra WebLink, IPP job
 * completion) may claim `device_verified`. WinSpool-driven printers such as
 * Rollo/Dymo only ever know the job reached the OS spooler.
 */
export function confirmationFor(caps: PrinterCapabilities): PrintConfirmation {
  const transportCanVerify = caps.transport === "tcp_9100" || caps.transport === "zebra_weblink" || caps.transport === "cups_ipp";
  if (caps.supports_device_verification && transportCanVerify) {
    return { status: "device_verified_printed", confirmation_tier: "device_verified" };
  }
  return { status: "spooled_to_os", confirmation_tier: "spooled_to_os" };
}

/** Realistic per-job hardware time envelopes (milliseconds, inclusive). */
export function hardwareTimingRange(caps: PrinterCapabilities): readonly [number, number] {
  switch (caps.protocol) {
    case "zpl":
      return [45, 140];
    case "raster_thermal":
      return [90, 180];
    case "pdf_laser":
      return [180, 350];
    default:
      return [80, 200];
  }
}

export function randomInt(min: number, max: number, rng: () => number = Math.random): number {
  return Math.floor(min + rng() * (max - min + 1));
}

export function sampleHardwareMs(caps: PrinterCapabilities, copies: number, rng: () => number = Math.random): number {
  const [min, max] = hardwareTimingRange(caps);
  const first = randomInt(min, max, rng);
  // Subsequent copies are already rasterised in printer RAM, so they're cheaper.
  const extra = Math.max(0, copies - 1) * Math.round(min * 0.6);
  return first + extra;
}

// ---------------------------------------------------------------------------
// USB HID scale maths
// ---------------------------------------------------------------------------

export const GRAMS_PER_OZ = 28.349523125;
export const GRAMS_PER_LB = 453.59237;

const round = (value: number, decimals: number): number => {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
};

export interface ScaleWeights {
  weight_grams: number;
  weight_oz: number;
  weight_lb: number;
}

/** Converts grams to the g / oz / lb triple reported by a Dymo M25 (0.1 oz resolution). */
export function convertGrams(grams: number): ScaleWeights {
  const g = Math.max(0, grams);
  return {
    weight_grams: round(g, 1),
    weight_oz: round(g / GRAMS_PER_OZ, 1),
    weight_lb: round(g / GRAMS_PER_LB, 3),
  };
}

export interface ScaleIdentity {
  agent_id: string;
  location_id: string;
  station_id: string;
}

export function buildScaleReading(
  identity: ScaleIdentity,
  grams: number,
  stable: boolean,
  nowMs: number,
): ScaleReading {
  return {
    scale_id: SIM_SCALE.scale_id,
    agent_id: identity.agent_id,
    location_id: identity.location_id,
    station_id: identity.station_id,
    model: SIM_SCALE.model,
    ...convertGrams(Math.min(grams, SIM_SCALE.max_grams)),
    stable,
    unit_native: "oz",
    timestamp_ms: nowMs,
  };
}

export interface SettleStep {
  at_ms: number;
  grams: number;
  stable: boolean;
}

/**
 * Physical settle sequence for a parcel dropped onto the platter: an initial
 * overshoot from the impact, a slight undershoot as the load cell rebounds,
 * then a stable reading at ~250ms.
 */
export function settleSequence(targetGrams: number, rng: () => number = Math.random): SettleStep[] {
  const overshoot = 1.04 + rng() * 0.05;
  const undershoot = 0.975 + rng() * 0.015;
  return [
    { at_ms: 0, grams: targetGrams * overshoot, stable: false },
    { at_ms: 120, grams: targetGrams * undershoot, stable: false },
    { at_ms: 250, grams: targetGrams, stable: true },
  ];
}

export function randomParcelGrams(rng: () => number = Math.random): number {
  return randomInt(120, 4500, rng);
}

// ---------------------------------------------------------------------------
// Payload inspection helpers (for logging)
// ---------------------------------------------------------------------------

/**
 * Extracts the human-readable pick/SKU lines from a doc-tab overlay appended by
 * `appendDocTabOverlay()` (an `^LL` re-size, a `^GB` divider, then `^A0N` text fields).
 */
export function extractDocTabLines(zpl: string): string[] {
  const xz = zpl.lastIndexOf("^XZ");
  const body = xz === -1 ? zpl : zpl.slice(0, xz);
  const llIndex = body.lastIndexOf("^LL");
  if (llIndex === -1) return [];
  const tail = body.slice(llIndex);
  if (!/\^GB\d+,\d+,\d+/.test(tail)) return [];
  const lines: string[] = [];
  const re = /\^A0N,\d+,\d+\^FD([^\^]*)\^FS/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tail)) !== null) {
    const text = m[1]?.trim();
    if (text) lines.push(text);
  }
  return lines;
}

/** Best-effort DPI hint for a ZPL payload, based on its `^PW` print width. */
export function detectZplDpi(zpl: string): 203 | 300 | undefined {
  const pw = zpl.match(/\^PW(\d+)/);
  if (!pw) return undefined;
  const width = Number.parseInt(pw[1]!, 10);
  if (width >= 1100 && width <= 1300) return 300;
  if (width >= 750 && width <= 850) return 203;
  return undefined;
}
