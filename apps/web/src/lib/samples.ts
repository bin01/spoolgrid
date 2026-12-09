import { computeGs1CheckDigit } from "@spoolgrid/protocol";
import { STATION_ID, getActiveLocation } from "../config";
import type { PrintBundleInput, PrintJobInput } from "./types";

// ---------------------------------------------------------------------------
// GS1 identifiers (check digits computed, never hard-coded)
// ---------------------------------------------------------------------------

/** SSCC-18: extension digit 0 + GS1 company prefix 0614141 + serial reference 000001234 */
const SSCC_BASE = "00614141000001234";
export const SSCC_CHECK = computeGs1CheckDigit(SSCC_BASE);
export const SSCC_VALID = `${SSCC_BASE}${SSCC_CHECK}`;
export const SSCC_CORRUPT = `${SSCC_BASE}${(SSCC_CHECK + 3) % 10}`;

/** GTIN-14 for the case contents: indicator 1 + 0614141 + item 00512 */
const GTIN_BASE = "1061414100512";
export const GTIN_VALID = `${GTIN_BASE}${computeGs1CheckDigit(GTIN_BASE)}`;

const ssccHuman = (sscc: string) => `(00) ${sscc[0]} ${sscc.slice(1, 8)} ${sscc.slice(8, 17)} ${sscc[17]}`;

// ---------------------------------------------------------------------------
// ZPL presets
// ---------------------------------------------------------------------------

function retailCartonLabel(sscc: string): string {
  return `^XA
^CI28
^PW812
^LL1218
^LH0,0
^FX -- Ship from / ship to --
^FO30,30^GB752,1158,3^FS
^FO50,50^A0N,22,22^FDSHIP FROM^FS
^FO50,76^A0N,28,28^FDNORTHGATE 3PL^FS
^FO50,108^A0N,24,24^FD1200 Logistics Pkwy^FS
^FO50,136^A0N,24,24^FDEdison, NJ 08817^FS
^FO400,30^GB3,160,3^FS
^FO420,50^A0N,22,22^FDSHIP TO^FS
^FO420,76^A0N,28,28^FDRETAIL DC #6094^FS
^FO420,108^A0N,24,24^FD3801 Distribution Dr^FS
^FO420,136^A0N,24,24^FDBentonville, AR 72712^FS
^FO30,188^GB752,3,3^FS
^FX -- Carrier / PO zone --
^FO50,206^A0N,22,22^FDSHIP TO POSTAL CODE^FS
^FO50,234^BY3^BCN,90,N,N,N^FD>;42072712^FS
^FO50,330^A0N,26,26^FD(420) 72712^FS
^FO420,206^A0N,22,22^FDCARRIER^FS
^FO420,234^A0N,30,30^FDLTL FREIGHT^FS
^FO420,272^A0N,24,24^FDPRO: 8841-22917^FS
^FO420,300^A0N,24,24^FDB/L: 4410293^FS
^FO30,372^GB752,3,3^FS
^FO50,390^A0N,22,22^FDPO NUMBER^FS
^FO50,416^A0N,40,40^FD4501928311^FS
^FO420,390^A0N,22,22^FDDEPT / TYPE^FS
^FO420,416^A0N,40,40^FD092 / 0033^FS
^FO50,472^A0N,22,22^FDCARTON^FS
^FO50,498^A0N,32,32^FD3 OF 12^FS
^FO30,548^GB752,3,3^FS
^FX -- Contents GTIN-14 --
^FO50,566^A0N,22,22^FDCONTENTS (01) GTIN-14 · QTY 24^FS
^FO50,594^BY2^BCN,90,N,N,N^FD>;>801${GTIN_VALID}^FS
^FO50,690^A0N,24,24^FD(01) ${GTIN_VALID}^FS
^FO30,730^GB752,3,3^FS
^FX -- GS1-128 SSCC-18 --
^FO50,750^A0N,22,22^FDSERIAL SHIPPING CONTAINER CODE (SSCC-18)^FS
^FO80,790^BY3^BCN,260,N,N,N^FD>;>800${sscc}^FS
^FO130,1064^A0N,40,40^FD${ssccHuman(sscc)}^FS
^XZ`;
}

const CARRIER_203 = `^XA
^CI28
^PW812
^LL1218
^LH0,0
^CF0,28
^FO40,40^GB732,1138,4^FS
^FO60,60^A0N,24,24^FDFROM: NORTHGATE 3PL - BENCH 04^FS
^FO60,90^A0N,24,24^FD1200 LOGISTICS PKWY, EDISON NJ 08817^FS
^FO40,130^GB732,4,4^FS
^FO60,150^A0N,28,28^FDSHIP TO:^FS
^FO100,190^A0N,40,40^FDJORDAN ALVAREZ^FS
^FO100,240^A0N,40,40^FD418 MAPLE GROVE RD APT 2^FS
^FO100,290^A0N,40,40^FDCOLUMBUS OH 43215-4401^FS
^FO40,350^GB732,4,4^FS
^FO60,370^BQN,2,5^FDQA,SG-1Z-4410293-OH432^FS
^FO300,380^A0N,90,90^FDOH 432^FS
^FO300,480^A0N,28,28^FDGROUND · 2 LBS · 1 OF 1^FS
^FO40,560^GB732,4,4^FS
^FO60,580^A0N,28,28^FDTRACKING #: 1Z 4410 293 03 0042 9921^FS
^FO100,630^BY3,3,220^BCN,220,N,N,N^FD1Z4410293030042992^FS
^FO40,880^GB732,4,4^FS
^FO60,900^A0N,24,24^FDREF 1: ORD-SG-10482^FS
^FO60,932^A0N,24,24^FDREF 2: WAVE 0812 / TOTE T-118^FS
^FO60,1100^A0N,20,20^FDBILLING: P/P   DIMS: 12x9x4 IN^FS
^XZ`;

const NARROW_300 = `^XA
^PW1218
^LL1827
^FO60,60^A0N,42,42^FDINBOUND ASN · DOCK 3^FS
^FO60,140^BY1^BCN,180,Y,N,N^FD>;>800${SSCC_VALID}^FS
^FO60,420^A0N,36,36^FD${ssccHuman(SSCC_VALID)}^FS
^XZ`;

export interface ZplPreset {
  id: string;
  label: string;
  description: string;
  zpl: string;
}

export const ZPL_PRESETS: ZplPreset[] = [
  {
    id: "walmart_sscc",
    label: "Valid Walmart SSCC-18",
    description: "GS1-128 retail carton label · 203 DPI · SSCC-18 + GTIN-14 with correct Mod-10 check digits.",
    zpl: retailCartonLabel(SSCC_VALID),
  },
  {
    id: "corrupt_check",
    label: "Corrupted Check Digit",
    description: "Same carton label with a transposed SSCC check digit — the #1 cause of retailer chargebacks.",
    zpl: retailCartonLabel(SSCC_CORRUPT),
  },
  {
    id: "carrier_203",
    label: "203→300 DPI Carrier Label",
    description: "Carrier 4×6 rendered for 203 DPI. Scale it for the 300 DPI ZD421 at Bench 04.",
    zpl: CARRIER_203,
  },
  {
    id: "narrow_300",
    label: "^BY1 on 300 DPI",
    description: "A 300 DPI ASN label using a 1-dot module width — prints, but fails high-speed scanners.",
    zpl: NARROW_300,
  },
];

export const DEFAULT_ZPL = ZPL_PRESETS[0]!.zpl;
export const CARRIER_LABEL_203 = CARRIER_203;

const RETURN_LABEL_203 = `^XA
^CI28
^PW812
^LL1218
^FO40,40^GB732,1138,4^FS
^FO60,64^A0N,56,56^FDRETURN AUTHORIZED^FS
^FO60,140^A0N,28,28^FDRMA: RMA-77120 · ORD-SG-10311^FS
^FO40,190^GB732,4,4^FS
^FO60,214^A0N,26,26^FDFROM: CUSTOMER RETURN^FS
^FO60,250^A0N,26,26^FDTO: NORTHGATE 3PL RETURNS DOCK^FS
^FO60,282^A0N,26,26^FD1200 LOGISTICS PKWY, EDISON NJ 08817^FS
^FO40,330^GB732,4,4^FS
^FO100,370^BY3^BCN,240,Y,N,N^FDRMA77120SG10311^FS
^FO40,700^GB732,4,4^FS
^FO60,730^GB300,300,150^FS
^FO400,760^A0N,30,30^FDINSPECT ON ARRIVAL^FS
^FO400,800^A0N,26,26^FDBIN: RTN-A-04^FS
^XZ`;

// ---------------------------------------------------------------------------
// A real (tiny) PDF packing slip, generated in-browser with exact xref offsets
// ---------------------------------------------------------------------------

const pdfEscape = (s: string) => s.replace(/[\\()]/g, (m) => `\\${m}`);

export function buildPackingSlipPdf(order: {
  orderId: string;
  shipTo: string[];
  lines: Array<{ sku: string; description: string; qty: number; bin: string }>;
}): string {
  const ops: string[] = [];
  const text = (x: number, y: number, size: number, value: string, bold = false) =>
    ops.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${x} ${y} Td (${pdfEscape(value)}) Tj ET`);
  const rule = (y: number) => ops.push(`0.8 w 54 ${y} m 558 ${y} l S`);

  text(54, 730, 20, "PACKING SLIP", true);
  text(400, 734, 11, `Order ${order.orderId}`, true);
  text(400, 718, 9, "Northgate 3PL - Bench 04");
  rule(704);
  text(54, 684, 9, "SHIP TO", true);
  order.shipTo.forEach((line, i) => text(54, 668 - i * 14, 11, line));
  rule(610);
  text(54, 592, 9, "SKU", true);
  text(180, 592, 9, "DESCRIPTION", true);
  text(430, 592, 9, "BIN", true);
  text(520, 592, 9, "QTY", true);
  order.lines.forEach((line, i) => {
    const y = 570 - i * 20;
    text(54, y, 10, line.sku);
    text(180, y, 10, line.description);
    text(430, y, 10, line.bin);
    text(526, y, 10, String(line.qty));
  });
  rule(570 - order.lines.length * 20 + 4);
  text(54, 90, 9, "Thank you for your order. Returns accepted within 30 days with the enclosed return label.");

  const stream = ops.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  // Content is pure ASCII (· is avoided above), so btoa is byte-exact.
  return btoa(pdf);
}

// ---------------------------------------------------------------------------
// Demo requests
// ---------------------------------------------------------------------------

const DEMO_ORDER = {
  orderId: "SG-10482",
  shipTo: ["Jordan Alvarez", "418 Maple Grove Rd Apt 2", "Columbus, OH 43215"],
  lines: [
    { sku: "TEE-BLK-M", description: "Heavyweight Tee - Black / M", qty: 2, bin: "A-14-03" },
    { sku: "CAP-NVY-OS", description: "Field Cap - Navy", qty: 1, bin: "C-02-11" },
    { sku: "STK-PACK-3", description: "Sticker Pack (3)", qty: 1, bin: "F-09-01" },
  ],
};

export function demoBundleRequest(orderSuffix = "", stationId = STATION_ID): PrintBundleInput {
  const loc = getActiveLocation();
  const orderId = `${DEMO_ORDER.orderId}${orderSuffix}`;
  return {
    location_id: loc.location_id,
    location_hint: loc.location_hint,
    station_id: stationId,
    documents: [
      {
        role: "shipping_label_4x6",
        source: { type: "raw_zpl", data: CARRIER_203, source_dpi: 203 },
        auto_transcode: true,
        doc_tab_overlay: {
          lines: [
            `ORD ${orderId}  ·  4 UNITS  ·  WAVE 0812`,
            "TEE-BLK-M x2  A-14-03",
            "CAP-NVY-OS x1  C-02-11",
            "STK-PACK-3 x1  F-09-01",
          ],
          label_height_inches: 6,
        },
      },
      {
        role: "packing_slip_letter",
        source: {
          type: "pdf_base64",
          data: buildPackingSlipPdf({ ...DEMO_ORDER, orderId }),
          page_size: "letter",
        },
      },
    ],
    on_printer_fault: { strategy: "hold_and_notify_operator", max_wait_ms: 8000 },
    metadata: { order_id: orderId, source: "spoolgrid-web-demo" },
  };
}

export function testPackingSlipRequest(orderSuffix = "", stationId = STATION_ID, printerId?: string): PrintJobInput {
  const loc = getActiveLocation();
  const orderId = `${DEMO_ORDER.orderId}${orderSuffix}`;
  return {
    location_id: loc.location_id,
    location_hint: loc.location_hint,
    station_id: stationId,
    role: "packing_slip_letter",
    ...(printerId ? { printer_id: printerId } : {}),
    source: {
      type: "pdf_base64",
      data: buildPackingSlipPdf({ ...DEMO_ORDER, orderId }),
      page_size: "letter",
    },
    auto_transcode: true,
    on_printer_fault: { strategy: "hold_and_notify_operator" },
    metadata: { order_id: orderId, source: "spoolgrid-web-test" },
  };
}

export function rolloReturnRequest(stationId = STATION_ID, printerId?: string): PrintJobInput {
  const loc = getActiveLocation();
  return {
    location_id: loc.location_id,
    location_hint: loc.location_hint,
    station_id: stationId,
    role: "return_label_4x6",
    ...(printerId ? { printer_id: printerId } : {}),
    source: { type: "raw_zpl", data: RETURN_LABEL_203, source_dpi: 203 },
    auto_transcode: true,
    on_printer_fault: { strategy: "hold_and_notify_operator" },
    metadata: { rma: "RMA-77120", source: "spoolgrid-web-demo" },
  };
}

export function liveZplJobRequest(
  zpl: string,
  sourceDpi: 203 | 300,
  source = "zpl-validator",
  extraMetadata: Record<string, string> = {},
  stationId = STATION_ID,
  printerId?: string,
): PrintJobInput {
  const loc = getActiveLocation();
  return {
    location_id: loc.location_id,
    location_hint: loc.location_hint,
    station_id: stationId,
    role: "shipping_label_4x6",
    ...(printerId ? { printer_id: printerId } : {}),
    source: { type: "raw_zpl", data: zpl, source_dpi: sourceDpi },
    auto_transcode: true,
    on_printer_fault: { strategy: "hold_and_notify_operator" },
    metadata: { ...extraMetadata, source },
  };
}
