/**
 * Pure helpers behind the embeddable <PrinterSetup /> preview: pairing codes, per-platform
 * enrollment commands, the Zebra WebLink endpoint, and white-label colour handling.
 */

export type InstallMethod = "windows_msi" | "cli" | "zebra_weblink";

/** No I / O / 0 / 1, so codes read back unambiguously over the phone or off a sticky note. */
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";

export const PAIRING_CODE_TTL_MS = 10 * 60_000;
export const PAIRING_CODE_PATTERN = /^[A-HJ-NP-Z]{3}-[2-9]{3}$/;

function randomIndex(max: number, random: () => number): number {
  return Math.min(max - 1, Math.floor(random() * max));
}

function cryptoRandom(): number {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return buf[0]! / 0x1_0000_0000;
}

/** 6-character pairing code such as `ABC-482`. `random` is injectable for tests. */
export function generatePairingCode(random: () => number = cryptoRandom): string {
  let letters = "";
  let digits = "";
  for (let i = 0; i < 3; i++) letters += LETTERS[randomIndex(LETTERS.length, random)];
  for (let i = 0; i < 3; i++) digits += DIGITS[randomIndex(DIGITS.length, random)];
  return `${letters}-${digits}`;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export interface EnrollTarget {
  code: string;
  locationId: string;
  stationId: string;
}

/**
 * Per-platform enrollment command. With `controlUrl` (a code registered on the Control Plane) the
 * agent claims the code there and receives its location/station binding, so they aren't repeated.
 */
export function enrollCommand(method: Exclude<InstallMethod, "zebra_weblink">, t: EnrollTarget, controlUrl?: string): string {
  if (method === "windows_msi") {
    return controlUrl
      ? `msiexec /i SpoolGridAgent-x64.msi /qn PAIRING_CODE=${t.code} CONTROL_URL=${controlUrl}`
      : `msiexec /i SpoolGridAgent-x64.msi /qn PAIRING_CODE=${t.code} LOCATION_ID=${t.locationId} STATION_ID=${t.stationId}`;
  }
  return controlUrl
    ? `spoolgrid-agent enroll --pair ${t.code} --control ${controlUrl}`
    : `spoolgrid-agent enroll --pair ${t.code} --location ${t.locationId} --station ${t.stationId}`;
}

/** WSS endpoint a Zebra Link-OS printer dials directly: no PC, no driver. */
export function weblinkUrl(relayWsOrigin: string, t: EnrollTarget & { printerId?: string }): string {
  const url = new URL(`${relayWsOrigin.replace(/\/+$/, "")}/v1/ws/weblink`);
  url.searchParams.set("location_id", t.locationId);
  url.searchParams.set("station_id", t.stationId);
  if (t.printerId) url.searchParams.set("printer_id", t.printerId);
  url.searchParams.set("pair", t.code);
  return url.toString();
}

/** Zebra SGD command that points WebLink connection 1 at the relay. */
export function weblinkSgdCommand(url: string): string {
  return `! U1 setvar "weblink.ip.conn1.location" "${url}"`;
}

// ---------------------------------------------------------------------------
// White-label colour
// ---------------------------------------------------------------------------

export function normalizeHex(input: string): string | null {
  const m = input.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  const hex = m[1]!.length === 3 ? m[1]!.replace(/./g, (c) => c + c) : m[1]!;
  return `#${hex.toLowerCase()}`;
}

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
  const n = normalizeHex(hex);
  if (!n) return 0;
  const r = Number.parseInt(n.slice(1, 3), 16);
  const g = Number.parseInt(n.slice(3, 5), 16);
  const b = Number.parseInt(n.slice(5, 7), 16);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Picks near-black or white text for a brand accent, whichever contrasts more. */
export function readableTextOn(accent: string): "#08090b" | "#ffffff" {
  return contrastRatio(accent, "#08090b") >= contrastRatio(accent, "#ffffff") ? "#08090b" : "#ffffff";
}

/** JSX snippet integrators paste into their own product. */
export function embedSnippet(opts: { brandName: string; accentColor: string; locationId: string; methods: InstallMethod[]; poweredBy: boolean }): string {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return [
    `import { PrinterSetup } from "@spoolgrid/react";`,
    ``,
    `<PrinterSetup`,
    `  sessionToken={setupSession.token} // minted server-side; never ship an API key to the browser`,
    `  locationId="${esc(opts.locationId)}"`,
    `  brandName="${esc(opts.brandName)}"`,
    `  accentColor="${esc(opts.accentColor)}"`,
    `  methods={[${opts.methods.map((m) => `"${m}"`).join(", ")}]}`,
    `  showPoweredBy={${opts.poweredBy}}`,
    `  onPaired={(agent) => console.log("paired", agent.agent_id)}`,
    `/>`,
  ].join("\n");
}
