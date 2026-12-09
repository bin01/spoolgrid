import type { PrinterHealthStatus, PrinterTelemetry } from "./types.js";

export interface ZplHostStatus {
  paperOut: boolean;
  paused: boolean;
  labelLengthDots: number;
  formatsInReceiveBuffer: number;
  bufferFull: boolean;
  commDiagnosticMode: boolean;
  partialFormatInProgress: boolean;
  corruptRam: boolean;
  headUnderTemp: boolean;
  headOverTemp: boolean;
  headUp: boolean;
  ribbonOut: boolean;
  thermalTransferMode: boolean;
  labelsRemaining: number;
}

/**
 * Parses a standard 3-line Zebra ~HS (Host Status Return) payload.
 * Line 1: <STX>aaa,b,c,dddd,eee,f,g,h,iii,j,k,l<ETX><CR><LF>
 * Line 2: <STX>mmm,n,o,p,q,r,s,t,uuuuuuuu,v,www<ETX><CR><LF>
 * Line 3: <STX>xxxx,y<ETX><CR><LF>
 */
export function parseZplHostStatus(raw: string): ZplHostStatus | null {
  const cleanedLines = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/[\x02\x03]/g, "").trim())
    .filter((line) => line.length > 0);

  if (cleanedLines.length < 2) {
    return null;
  }

  const line1 = cleanedLines[0]!.split(",");
  const line2 = cleanedLines[1]!.split(",");

  if (line1.length < 12 || line2.length < 11) {
    return null;
  }

  const bit = (v: string | undefined): boolean => v?.trim() === "1";
  const num = (v: string | undefined): number => {
    const parsed = Number.parseInt(v?.trim() ?? "0", 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  };

  return {
    paperOut: bit(line1[1]),
    paused: bit(line1[2]),
    labelLengthDots: num(line1[3]),
    formatsInReceiveBuffer: num(line1[4]),
    bufferFull: bit(line1[5]),
    commDiagnosticMode: bit(line1[6]),
    partialFormatInProgress: bit(line1[7]),
    corruptRam: bit(line1[9]),
    headUnderTemp: bit(line1[10]),
    headOverTemp: bit(line1[11]),
    headUp: bit(line2[2]),
    ribbonOut: bit(line2[3]),
    thermalTransferMode: bit(line2[4]),
    labelsRemaining: num(line2[8]),
  };
}

export function zplHostStatusToTelemetry(
  hs: ZplHostStatus,
  rawHs: string,
  nowMs: number,
): PrinterTelemetry {
  let status: PrinterHealthStatus = "online";
  if (hs.headUp) {
    status = "cover_open";
  } else if (hs.paperOut) {
    status = "paper_out";
  } else if (hs.ribbonOut) {
    status = "ribbon_out";
  } else if (hs.headOverTemp) {
    status = "head_overheat";
  } else if (hs.paused) {
    status = "paused";
  } else if (hs.corruptRam) {
    status = "error";
  }

  return {
    status,
    paper_out: hs.paperOut,
    cover_open: hs.headUp,
    ribbon_out: hs.ribbonOut,
    paused: hs.paused,
    head_overheat: hs.headOverTemp,
    labels_remaining: hs.labelsRemaining,
    raw_hs: rawHs,
    updated_at_ms: nowMs,
  };
}

/**
 * Scales ZPL II coordinates, font sizes, line thicknesses, barcode widths/heights,
 * print width (^PW), and label length (^LL) between 203 DPI and 300 DPI.
 */
export function scaleZplDpi(
  zpl: string,
  sourceDpi: 203 | 300,
  targetDpi: 203 | 300,
): string {
  if (sourceDpi === targetDpi) {
    return zpl;
  }

  const ratio = targetDpi / sourceDpi;
  const s = (raw: string): string => {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return raw;
    const scaled = Math.max(1, Math.round(Number.parseInt(trimmed, 10) * ratio));
    return String(scaled);
  };

  let out = zpl;

  // ^FOx,y[,z] and ^FTx,y[,z]
  out = out.replace(
    /(\^F[OT])(\d+),(\d+)(?:,(\d+))?/g,
    (_, cmd: string, x: string, y: string, z?: string) =>
      `${cmd}${s(x)},${s(y)}${z !== undefined ? `,${z}` : ""}`,
  );

  // ^PWwidth and ^LLlength
  out = out.replace(
    /(\^(?:PW|LL))(\d+)/g,
    (_, cmd: string, val: string) => `${cmd}${s(val)}`,
  );

  // ^GBwidth,height,thickness[,color[,rounding]]
  out = out.replace(
    /(\^GB)(\d+),(\d+),(\d+)([^\\^~]*)/g,
    (_, cmd: string, w: string, h: string, t: string, rest: string) =>
      `${cmd}${s(w)},${s(h)},${s(t)}${rest}`,
  );

  // ^BYwidth[,ratio[,height]]
  out = out.replace(
    /(\^BY)(\d+)(?:,([^,\^~]*)(?:,(\d+))?)?/g,
    (_, cmd: string, w: string, barRatio?: string, h?: string) => {
      const scaledW = s(w);
      if (barRatio === undefined) return `${cmd}${scaledW}`;
      if (h === undefined) return `${cmd}${scaledW},${barRatio}`;
      return `${cmd}${scaledW},${barRatio},${s(h)}`;
    },
  );

  // ^BCorientation,height,... (Code 128)
  out = out.replace(
    /(\^BC)([NRIB]?),(\d+)/g,
    (_, cmd: string, orient: string, h: string) => `${cmd}${orient},${s(h)}`,
  );

  // ^A<font><orient>,<height>[,<width>]
  out = out.replace(
    /(\^A[0-9A-Z][NRIB]?),(\d+)(?:,(\d+))?/g,
    (_, cmd: string, h: string, w?: string) =>
      `${cmd},${s(h)}${w !== undefined ? `,${s(w)}` : ""}`,
  );

  // ^CF<font>,<height>[,<width>]
  out = out.replace(
    /(\^CF[0-9A-Z]?),(\d+)(?:,(\d+))?/g,
    (_, cmd: string, h: string, w?: string) =>
      `${cmd},${s(h)}${w !== undefined ? `,${s(w)}` : ""}`,
  );

  // ^BQorientation,model,magnification
  out = out.replace(
    /(\^BQ)([NRIB]?),(\d+),(\d+)/g,
    (_, cmd: string, orient: string, model: string, mag: string) => {
      const scaledMag = Math.min(10, Math.max(1, Math.round(Number.parseInt(mag, 10) * ratio)));
      return `${cmd}${orient},${model},${scaledMag}`;
    },
  );

  return out;
}

/**
 * Safely appends pick/SKU/bin metadata into a bottom doc-tab region without
 * modifying any carrier barcode fields above it.
 */
export function appendDocTabOverlay(
  zpl: string,
  lines: string[],
  dpi: 203 | 300,
  labelHeightInches = 6,
): string {
  const sanitizedLines = lines
    .map((line) => line.replace(/[\^~]/g, " ").trim())
    .filter((line) => line.length > 0)
    .slice(0, 4);

  if (sanitizedLines.length === 0) {
    return zpl;
  }

  const baseHeightDots = Math.round(labelHeightInches * dpi);
  const lineStep = Math.round(0.18 * dpi);
  const fontH = Math.round(0.14 * dpi);
  const marginX = Math.round(0.15 * dpi);
  const dividerY = baseHeightDots + Math.round(0.08 * dpi);
  const totalHeightDots = dividerY + Math.round(0.12 * dpi) + sanitizedLines.length * lineStep + Math.round(0.12 * dpi);
  const widthDots = Math.round(3.7 * dpi);

  const overlayCommands: string[] = [
    `^LL${totalHeightDots}`,
    `^FO${marginX},${dividerY}^GB${widthDots},${Math.max(2, Math.round(dpi / 100))},${Math.max(2, Math.round(dpi / 100))}^FS`,
  ];

  sanitizedLines.forEach((line, idx) => {
    const y = dividerY + Math.round(0.12 * dpi) + idx * lineStep;
    overlayCommands.push(`^FO${marginX},${y}^A0N,${fontH},${fontH}^FD${line}^FS`);
  });

  const xzIndex = zpl.lastIndexOf("^XZ");
  if (xzIndex === -1) {
    return `${zpl}\n${overlayCommands.join("\n")}\n^XZ`;
  }

  return `${zpl.slice(0, xzIndex)}\n${overlayCommands.join("\n")}\n${zpl.slice(xzIndex)}`;
}

export interface ZplValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
}

export interface ZplValidationResult {
  valid: boolean;
  detected_dpi_hint?: 203 | 300;
  field_count: number;
  barcode_count: number;
  gs1_identifiers: string[];
  issues: ZplValidationIssue[];
}

/**
 * Computes GS1 Mod-10 check digit for GTIN-14 / SSCC-18 strings (digits without check digit).
 */
export function computeGs1CheckDigit(digitsWithoutCheck: string): number {
  let sum = 0;
  const reversed = digitsWithoutCheck.split("").reverse();
  for (let i = 0; i < reversed.length; i++) {
    const d = Number.parseInt(reversed[i]!, 10);
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10;
}

export function validateZpl(zpl: string): ZplValidationResult {
  const issues: ZplValidationIssue[] = [];
  const trimmed = zpl.trim();

  if (!trimmed.includes("^XA")) {
    issues.push({
      severity: "error",
      code: "MISSING_XA",
      message: "ZPL payload is missing opening ^XA command.",
    });
  }
  if (!trimmed.includes("^XZ")) {
    issues.push({
      severity: "error",
      code: "MISSING_XZ",
      message: "ZPL payload is missing closing ^XZ command.",
    });
  }

  const fdCount = (trimmed.match(/\^FD/g) ?? []).length;
  const fsCount = (trimmed.match(/\^FS/g) ?? []).length;
  if (fdCount > fsCount) {
    issues.push({
      severity: "error",
      code: "UNCLOSED_FIELD",
      message: `Found ${fdCount} ^FD field starts but only ${fsCount} ^FS terminators.`,
    });
  }

  const barcodeCount = (trimmed.match(/\^B[A-Z0-9]/g) ?? []).length;

  let detectedDpiHint: 203 | 300 | undefined;
  const pwMatch = trimmed.match(/\^PW(\d+)/);
  if (pwMatch) {
    const pw = Number.parseInt(pwMatch[1]!, 10);
    if (pw >= 1100 && pw <= 1300) detectedDpiHint = 300;
    else if (pw >= 750 && pw <= 850) detectedDpiHint = 203;
  }

  // Inspect GS1-128 SSCC-18 (AI 00 + 18 digits) and GTIN-14 (AI 01 + 14 digits) inside ^FD...^FS
  const gs1Identifiers: string[] = [];
  const fdRegex = /\^FD([^\^]+)\^FS/g;
  let match: RegExpExecArray | null;
  while ((match = fdRegex.exec(trimmed)) !== null) {
    const rawVal = match[1]!.replace(/>[5678:;]/g, "").trim();

    const ssccMatch = rawVal.match(/^(?:\(00\)|00)(\d{18})$/);
    if (ssccMatch) {
      const digits = ssccMatch[1]!;
      gs1Identifiers.push(`(00)${digits}`);
      const expected = computeGs1CheckDigit(digits.slice(0, 17));
      const actual = Number.parseInt(digits[17]!, 10);
      if (expected !== actual) {
        issues.push({
          severity: "error",
          code: "INVALID_SSCC18_CHECK_DIGIT",
          message: `SSCC-18 ${digits} has invalid check digit ${actual} (expected ${expected}).`,
        });
      }
    }

    const gtinMatch = rawVal.match(/^(?:\(01\)|01)(\d{14})/);
    if (gtinMatch) {
      const digits = gtinMatch[1]!;
      gs1Identifiers.push(`(01)${digits}`);
      const expected = computeGs1CheckDigit(digits.slice(0, 13));
      const actual = Number.parseInt(digits[13]!, 10);
      if (expected !== actual) {
        issues.push({
          severity: "error",
          code: "INVALID_GTIN14_CHECK_DIGIT",
          message: `GTIN-14 ${digits} has invalid check digit ${actual} (expected ${expected}).`,
        });
      }
    }
  }

  // Warn if ^BY bar width is 1 at 300 DPI (frequently unscannable at high speed)
  if (detectedDpiHint === 300 && /\^BY1(?:,|\^|$)/.test(trimmed)) {
    issues.push({
      severity: "warning",
      code: "NARROW_BARCODE_300DPI",
      message:
        "^BY1 module width on a 300 DPI printer produces ~3.3 mil bars which frequently fail carrier/retail scanners. Consider ^BY2 or ^BY3.",
    });
  }

  return {
    valid: issues.every((i) => i.severity !== "error"),
    detected_dpi_hint: detectedDpiHint,
    field_count: fdCount,
    barcode_count: barcodeCount,
    gs1_identifiers: gs1Identifiers,
    issues,
  };
}
