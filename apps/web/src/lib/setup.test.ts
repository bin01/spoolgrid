import { describe, expect, it } from "vitest";
import {
  PAIRING_CODE_PATTERN,
  contrastRatio,
  embedSnippet,
  enrollCommand,
  formatCountdown,
  generatePairingCode,
  normalizeHex,
  readableTextOn,
  weblinkSgdCommand,
  weblinkUrl,
} from "./setup";

const target = { code: "ABC-482", locationId: "loc_nj_3pl_01", stationId: "bench_04" };

describe("pairing codes", () => {
  it("generates unambiguous 6-character codes", () => {
    for (let i = 0; i < 200; i++) expect(generatePairingCode()).toMatch(PAIRING_CODE_PATTERN);
    expect(generatePairingCode(() => 0)).toBe("AAA-222");
    expect(generatePairingCode(() => 0.999999)).toBe("ZZZ-999");
  });

  it("formats the expiry countdown", () => {
    expect(formatCountdown(600_000)).toBe("10:00");
    expect(formatCountdown(61_001)).toBe("1:02");
    expect(formatCountdown(-5)).toBe("0:00");
  });
});

describe("enrollment commands", () => {
  it("builds the silent MSI and CLI commands", () => {
    expect(enrollCommand("windows_msi", target)).toBe("msiexec /i SpoolGridAgent-x64.msi /qn PAIRING_CODE=ABC-482 LOCATION_ID=loc_nj_3pl_01 STATION_ID=bench_04");
    expect(enrollCommand("cli", target)).toBe("spoolgrid-agent enroll --pair ABC-482 --location loc_nj_3pl_01 --station bench_04");
  });

  it("points live Control Plane codes at the control URL", () => {
    expect(enrollCommand("cli", target, "http://127.0.0.1:8788")).toBe("spoolgrid-agent enroll --pair ABC-482 --control http://127.0.0.1:8788");
    expect(enrollCommand("windows_msi", target, "http://127.0.0.1:8788")).toBe("msiexec /i SpoolGridAgent-x64.msi /qn PAIRING_CODE=ABC-482 CONTROL_URL=http://127.0.0.1:8788");
  });

  it("builds the Zebra WebLink WSS endpoint and SGD command", () => {
    const url = weblinkUrl("wss://relay.spoolgrid.io/", target);
    expect(url).toBe("wss://relay.spoolgrid.io/v1/ws/weblink?location_id=loc_nj_3pl_01&station_id=bench_04&pair=ABC-482");
    expect(weblinkSgdCommand(url)).toBe(`! U1 setvar "weblink.ip.conn1.location" "${url}"`);
  });
});

describe("white-label colour", () => {
  it("normalizes hex input", () => {
    expect(normalizeHex("#7C5CFF")).toBe("#7c5cff");
    expect(normalizeHex("abc")).toBe("#aabbcc");
    expect(normalizeHex("nope")).toBeNull();
  });

  it("picks readable text for any accent", () => {
    expect(readableTextOn("#ffffff")).toBe("#08090b");
    expect(readableTextOn("#1a1a40")).toBe("#ffffff");
    for (const accent of ["#3fb950", "#5aa7f0", "#7c5cff", "#f07c3c", "#e6e8eb", "#000000"]) {
      expect(contrastRatio(accent, readableTextOn(accent))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("emits an embed snippet with a server-minted session (never an API key)", () => {
    const snippet = embedSnippet({ brandName: 'Acme "WMS"', accentColor: "#7c5cff", locationId: "loc_1", methods: ["windows_msi", "zebra_weblink"], poweredBy: false });
    expect(snippet).toContain('brandName="Acme \\"WMS\\""');
    expect(snippet).toContain('methods={["windows_msi", "zebra_weblink"]}');
    expect(snippet).toContain("sessionToken=");
    expect(snippet).not.toMatch(/apiKey/i);
  });
});
