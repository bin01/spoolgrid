import { describe, expect, it } from "vitest";
import {
  WsAttachmentSchema,
  appendDocTabOverlay,
  computeGs1CheckDigit,
  parseZplHostStatus,
  scaleZplDpi,
  validateZpl,
  zplHostStatusToTelemetry,
} from "../src/index.js";

describe("ZPL ~HS telemetry parser", () => {
  it("parses normal online Zebra ~HS response", () => {
    const raw =
      "\x02030,0,0,1218,000,0,0,0,000,0,0,0\x03\r\n" +
      "\x02001,0,0,0,1,2,6,0,00000000,1,000\x03\r\n" +
      "\x021234,0\x03\r\n";

    const hs = parseZplHostStatus(raw);
    expect(hs).not.toBeNull();
    expect(hs!.paperOut).toBe(false);
    expect(hs!.headUp).toBe(false);
    expect(hs!.paused).toBe(false);
    expect(hs!.labelLengthDots).toBe(1218);
    expect(hs!.labelsRemaining).toBe(0);

    const telemetry = zplHostStatusToTelemetry(hs!, raw, 1_700_000_000_000);
    expect(telemetry.status).toBe("online");
    expect(telemetry.cover_open).toBe(false);
    expect(telemetry.paper_out).toBe(false);
  });

  it("detects headUp (cover_open) and paperOut faults", () => {
    const raw =
      "\x02030,1,1,1218,001,0,0,0,000,0,0,0\x03\r\n" +
      "\x02001,0,1,0,1,2,6,0,00000003,1,000\x03\r\n" +
      "\x021234,0\x03\r\n";

    const hs = parseZplHostStatus(raw)!;
    const telemetry = zplHostStatusToTelemetry(hs, raw, 1_700_000_000_000);
    expect(telemetry.status).toBe("cover_open");
    expect(telemetry.paper_out).toBe(true);
    expect(telemetry.paused).toBe(true);
    expect(telemetry.labels_remaining).toBe(3);
  });
});

describe("ZPL DPI scaling & doc-tab overlay", () => {
  it("scales 203 DPI ZPL cleanly to 300 DPI", () => {
    const zpl203 =
      "^XA^PW812^LL1218^FO50,100^A0N,40,40^FDSHIP TO^FS^BY2,3,100^FO50,200^BCN,100,Y,N,N^FD123456^FS^XZ";
    const zpl300 = scaleZplDpi(zpl203, 203, 300);

    expect(zpl300).toContain("^PW1200");
    expect(zpl300).toContain("^LL1800");
    expect(zpl300).toContain("^FO74,148");
    expect(zpl300).toContain("^A0N,59,59");
    expect(zpl300).toContain("^BY3,3,148");
    expect(zpl300).toContain("^BCN,148,Y,N,N");
  });

  it("appends sanitized doc-tab metadata before ^XZ", () => {
    const base = "^XA^PW812^LL1218^FO50,50^A0N,30,30^FDCARRIER^FS^XZ";
    const result = appendDocTabOverlay(
      base,
      ["SKU: WIDGET-XL x2 | BIN: A-14", "ORDER #98234"],
      203,
      6,
    );
    expect(result).toContain("SKU: WIDGET-XL x2 | BIN: A-14");
    expect(result).toContain("ORDER #98234");
    expect(result.trim().endsWith("^XZ")).toBe(true);
  });
});

describe("GS1-128 & ZPL Validator", () => {
  it("validates valid SSCC-18 and rejects corrupted check digits", () => {
    const body17 = "00123456000000001";
    const check = computeGs1CheckDigit(body17);
    const validSscc = `${body17}${check}`;
    const badSscc = `${body17}${(check + 1) % 10}`;

    const ok = validateZpl(
      `^XA^PW812^FO40,40^BY2^BCN,120,Y,N,N^FD>;>800${validSscc}^FS^XZ`,
    );
    expect(ok.valid).toBe(true);
    expect(ok.detected_dpi_hint).toBe(203);
    expect(ok.gs1_identifiers).toContain(`(00)${validSscc}`);

    const bad = validateZpl(
      `^XA^PW812^FO40,40^BY2^BCN,120,Y,N,N^FD>;>800${badSscc}^FS^XZ`,
    );
    expect(bad.valid).toBe(false);
    expect(bad.issues.some((i) => i.code === "INVALID_SSCC18_CHECK_DIGIT")).toBe(
      true,
    );
  });
});

describe("WebSocket Attachment size invariant", () => {
  it("serializes well under 256 bytes (Cloudflare 16 KiB limit safety)", () => {
    const att = WsAttachmentSchema.parse({
      kind: "agent",
      agent_id: "agt_nj_bench_04_9f8a7b",
      station_id: "bench_04",
      protocol_version: 1,
    });
    const bytes = new TextEncoder().encode(JSON.stringify(att)).byteLength;
    expect(bytes).toBeLessThan(256);
  });
});
