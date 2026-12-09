/**
 * AI Retail Compliance Label Studio.
 *
 * `synthesizeDeterministic` is pure (no bindings, no I/O): it parses the
 * prompt and builds a label from fixed layouts. It is the default in local
 * dev and tests, and the safety net whenever the model's output is unusable.
 */
import { computeGs1CheckDigit } from "@spoolgrid/protocol";
import { z } from "zod";
import { logJson, type ControlEnv } from "./http";
import {
  LabelDocumentSchema,
  LabelStandardSchema,
  lintLabelDocument,
  type BoxNode,
  type LabelDocument,
  type LabelNode,
  type LabelStandard,
  type TextNode,
} from "./label-schema";

export const StudioRequestSchema = z
  .object({
    prompt: z.string().trim().min(1).max(4000),
    standard: LabelStandardSchema.optional(),
    dpi: z.union([z.literal(203), z.literal(300)]).optional(),
    retailer: z.string().trim().min(1).max(80).optional(),
  })
  .strict();
export type StudioRequest = z.infer<typeof StudioRequestSchema>;

export interface StudioResult {
  document: LabelDocument;
  standard: LabelStandard;
  warnings: string[];
  source: "ai" | "deterministic";
}

// ---------------------------------------------------------------------------
// Prompt parsing
// ---------------------------------------------------------------------------

interface RetailerProfile {
  key: string;
  display: string;
  pattern: RegExp;
  /** Caption of the retailer's item identifier on the carton label. */
  itemLabel: string;
  cityStateZip: string;
  postal: string;
}

const RETAILERS: RetailerProfile[] = [
  { key: "walmart", display: "WALMART", pattern: /\bwal-?mart\b/i, itemLabel: "WMT ITEM", cityStateZip: "BENTONVILLE, AR 72716", postal: "72716" },
  { key: "sams_club", display: "SAM'S CLUB", pattern: /\bsam'?s\s+club\b/i, itemLabel: "ITEM", cityStateZip: "BENTONVILLE, AR 72716", postal: "72716" },
  { key: "target", display: "TARGET", pattern: /\btarget\b/i, itemLabel: "DPCI", cityStateZip: "MINNEAPOLIS, MN 55403", postal: "55403" },
  { key: "amazon", display: "AMAZON", pattern: /\bamazon\b/i, itemLabel: "ASIN", cityStateZip: "SEATTLE, WA 98109", postal: "98109" },
  { key: "costco", display: "COSTCO", pattern: /\bcostco\b/i, itemLabel: "ITEM", cityStateZip: "ISSAQUAH, WA 98027", postal: "98027" },
  { key: "home_depot", display: "THE HOME DEPOT", pattern: /\bhome\s+depot\b/i, itemLabel: "SKU", cityStateZip: "ATLANTA, GA 30339", postal: "30339" },
  { key: "lowes", display: "LOWE'S", pattern: /\blowe'?s\b/i, itemLabel: "ITEM", cityStateZip: "MOORESVILLE, NC 28117", postal: "28117" },
  { key: "kroger", display: "KROGER", pattern: /\bkroger\b/i, itemLabel: "ITEM", cityStateZip: "CINCINNATI, OH 45202", postal: "45202" },
  { key: "best_buy", display: "BEST BUY", pattern: /\bbest\s+buy\b/i, itemLabel: "SKU", cityStateZip: "RICHFIELD, MN 55423", postal: "55423" },
  { key: "cvs", display: "CVS", pattern: /\bcvs\b/i, itemLabel: "ITEM", cityStateZip: "WOONSOCKET, RI 02895", postal: "02895" },
  { key: "walgreens", display: "WALGREENS", pattern: /\bwalgreens\b/i, itemLabel: "ITEM", cityStateZip: "DEERFIELD, IL 60015", postal: "60015" },
  { key: "kohls", display: "KOHL'S", pattern: /\bkohl'?s\b/i, itemLabel: "SKU", cityStateZip: "MENOMONEE FALLS, WI 53051", postal: "53051" },
  { key: "macys", display: "MACY'S", pattern: /\bmacy'?s\b/i, itemLabel: "SKU", cityStateZip: "NEW YORK, NY 10001", postal: "10001" },
];

const CARRIERS: [RegExp, string][] = [
  [/\bups\b/i, "UPS"],
  [/\bfed\s?ex\b/i, "FEDEX"],
  [/\busps\b/i, "USPS"],
  [/\bdhl\b/i, "DHL"],
  [/\bxpo\b/i, "XPO"],
  [/\bold\s+dominion\b/i, "OLD DOMINION"],
  [/\bestes\b/i, "ESTES"],
  [/\bsaia\b/i, "SAIA"],
];

// An identifier must contain at least one digit so that prose such as
// "PO and dept fields" is never mistaken for a value.
const ID = (max: number) => `((?=[A-Z0-9._-]*\\d)[A-Z0-9][A-Z0-9._-]{1,${max - 1}})`;
const LABELLED = "\\s*(?:number|num|no\\.?|#)?\\s*[:#=]?\\s*";

function capture(prompt: string, source: string): string | undefined {
  return new RegExp(source, "i").exec(prompt)?.[1]?.replace(/[.-]+$/, "").toUpperCase();
}

interface Brief {
  standard: LabelStandard;
  dpi: 203 | 300;
  widthIn: number;
  heightIn: number;
  retailer: RetailerProfile | { key: "custom"; display: string; itemLabel: string; cityStateZip: string; postal: string } | null;
  wantsSscc: boolean;
  fields: {
    po?: string;
    dept?: string;
    dc?: string;
    store?: string;
    item?: string;
    sscc?: string;
    companyPrefix?: string;
    serial?: string;
    cartonNumber?: string;
    cartonCount?: string;
    quantity?: string;
    postal?: string;
    carrier?: string;
    fnsku?: string;
    shipmentId?: string;
    tracking?: string;
  };
  warnings: string[];
}

const DEFAULT_SIZE: Record<LabelStandard, [number, number]> = {
  retail_gs1_sscc18: [4, 6],
  amazon_fba: [4, 6],
  shipping_4x6: [4, 6],
  internal_sku: [2.25, 1.25],
};

function parseDimensions(prompt: string, warnings: string[]): [number, number] | null {
  const match = /(\d+(?:\.\d+)?)\s*(?:x|×|by)\s*(\d+(?:\.\d+)?)\s*(mm|cm|in(?:ch(?:es)?)?|")?/i.exec(prompt);
  if (!match) return null;
  const unit = (match[3] ?? "in").toLowerCase();
  const factor = unit === "mm" ? 1 / 25.4 : unit === "cm" ? 1 / 2.54 : 1;
  const width = Math.round(Number(match[1]) * factor * 1000) / 1000;
  const height = Math.round(Number(match[2]) * factor * 1000) / 1000;
  if (!(width >= 0.5 && width <= 8.5 && height >= 0.5 && height <= 40)) {
    warnings.push(
      `Requested size ${match[0].trim()} is outside the printable range (0.5-8.5 in wide, 0.5-40 in long); used the default size.`,
    );
    return null;
  }
  return [width, height];
}

function inferStandard(prompt: string, retailer: Brief["retailer"]): LabelStandard {
  if (/\b(fba|fnsku|seller\s+central|fulfil?lment\s+by\s+amazon)\b/i.test(prompt)) return "amazon_fba";
  if (/\b(sscc|gs1|ucc-?128|carton\s+label|compliance|routing\s+guide|pallet)\b/i.test(prompt)) {
    return "retail_gs1_sscc18";
  }
  if (retailer?.key === "amazon") return "amazon_fba";
  if (retailer) return "retail_gs1_sscc18";
  if (/\b(sku|bin|shelf|inventory|internal|rack)\b/i.test(prompt)) return "internal_sku";
  return "shipping_4x6";
}

export function parseBrief(request: StudioRequest): Brief {
  const { prompt } = request;
  const warnings: string[] = [];

  let retailer: Brief["retailer"] = null;
  const named = request.retailer;
  if (named) {
    retailer =
      RETAILERS.find((r) => r.pattern.test(named)) ?? {
        key: "custom",
        display: named.toUpperCase().slice(0, 28),
        itemLabel: "ITEM",
        cityStateZip: "ANYTOWN, ST 12345",
        postal: "12345",
      };
  } else {
    retailer = RETAILERS.find((r) => r.pattern.test(prompt)) ?? null;
  }

  const standard = request.standard ?? inferStandard(prompt, retailer);
  const dpiMatch = /\b(203|300)\s*-?\s*dpi\b/i.exec(prompt);
  const dpi = request.dpi ?? (dpiMatch?.[1] === "300" ? 300 : 203);
  const [widthIn, heightIn] = parseDimensions(prompt, warnings) ?? DEFAULT_SIZE[standard];

  const carton = /\b(?:carton|box|case|ctn)\s*#?\s*(\d{1,4})\s*(?:of|\/)\s*(\d{1,4})\b/i.exec(prompt);
  const fields: Brief["fields"] = {
    po: capture(prompt, `\\bP\\.?O\\b\\.?${LABELLED}${ID(20)}`) ?? capture(prompt, `\\bpurchase\\s+order${LABELLED}${ID(20)}`),
    dept: capture(prompt, `\\bdep(?:t|artment)\\.?${LABELLED}(\\d{1,6})\\b`),
    dc: capture(prompt, `\\b(?:DC|distribution\\s+cent(?:er|re))\\b${LABELLED}(\\d{2,6})\\b`),
    store: capture(prompt, `\\bstore${LABELLED}(?:T-?)?(\\d{1,6})\\b`),
    item: capture(prompt, `\\b(?:SKU|DPCI|UPC|ASIN|item)\\b${LABELLED}${ID(30)}`),
    sscc: /\bSSCC(?:-?18)?\D{0,12}(\d{17,18})\b/i.exec(prompt)?.[1] ?? /\(00\)\s*(\d{18})\b/.exec(prompt)?.[1],
    companyPrefix: capture(prompt, `\\b(?:GS1\\s+)?(?:company\\s+)?prefix${LABELLED}(\\d{6,12})\\b`),
    serial: capture(prompt, `\\bserial(?:\\s+reference)?${LABELLED}(\\d{1,16})\\b`),
    cartonNumber: carton?.[1],
    cartonCount: carton?.[2],
    quantity: capture(prompt, `\\b(?:qty|quantity)${LABELLED}(\\d{1,6})\\b`),
    postal: capture(prompt, `\\b(?:zip|postal)(?:\\s*code)?${LABELLED}(\\d{5})\\b`),
    carrier: CARRIERS.find(([pattern]) => pattern.test(prompt))?.[1],
    fnsku: capture(prompt, `\\bFNSKU${LABELLED}([A-Z0-9]{10})\\b`),
    shipmentId: /\b(FBA[A-Z0-9]{6,12})\b/i.exec(prompt)?.[1]?.toUpperCase(),
    tracking: capture(prompt, `\\btracking${LABELLED}([A-Z0-9]{8,34})\\b`),
  };

  return {
    standard,
    dpi,
    widthIn,
    heightIn,
    retailer,
    wantsSscc: /\bsscc\b/i.test(prompt) || fields.sscc !== undefined,
    fields,
    warnings,
  };
}

/**
 * Builds an 18-digit SSCC with a valid GS1 Mod-10 check digit from whatever
 * the prompt supplied: a full SSCC, 17 digits, or a company prefix + serial.
 */
export function buildSscc(fields: Brief["fields"], warnings: string[]): string {
  const withCheck = (body17: string) => `${body17}${computeGs1CheckDigit(body17)}`;
  if (fields.sscc?.length === 18) {
    const corrected = withCheck(fields.sscc.slice(0, 17));
    if (corrected !== fields.sscc) {
      warnings.push(
        `SSCC ${fields.sscc} has an invalid check digit; corrected to ${corrected}. Verify the serial reference.`,
      );
    }
    return corrected;
  }
  if (fields.sscc?.length === 17) return withCheck(fields.sscc);
  if (fields.companyPrefix) {
    // Extension digit + GS1 company prefix + serial reference = 17 digits.
    const serialLength = 16 - fields.companyPrefix.length;
    const serial = (fields.serial ?? "1").slice(-serialLength).padStart(serialLength, "0");
    return withCheck(`0${fields.companyPrefix}${serial}`);
  }
  warnings.push(
    "No SSCC or GS1 company prefix was given; the default uses the GS1 sample prefix 0614141. Supply a real {{sscc}} per carton before production.",
  );
  return withCheck("10614141123456789");
}

// ---------------------------------------------------------------------------
// Layout builders
// ---------------------------------------------------------------------------

const round = (value: number) => Math.round(value * 1000) / 1000;

function text(content: string, fontPt: number, extra: Partial<Omit<TextNode, "type" | "content">> = {}): LabelNode {
  return { type: "text", content, font_pt: round(fontPt), ...extra };
}
const oneLine = (content: string, fontPt: number, bold = false): LabelNode =>
  text(content, fontPt, bold ? { bold: true, max_lines: 1 } : { max_lines: 1 });
const caption = (content: string, fontPt: number): LabelNode => text(content, fontPt, { bold: true });
const rule = (): LabelNode => ({ type: "divider", thickness_pt: 1.5 });

function box(props: Omit<BoxNode, "type">): LabelNode {
  return { type: "box", ...props };
}

/** Layout scale relative to the 4x6 in reference designs. */
interface Scale {
  x: (inches: number) => number;
  y: (inches: number) => number;
  font: (points: number) => number;
  module: (dots203: number, dots300: number) => number;
}

function scaleFor(brief: Brief, refWidth = 4, refHeight = 6): Scale {
  const sx = brief.widthIn / refWidth;
  const sy = brief.heightIn / refHeight;
  const sf = Math.min(sx, sy);
  return {
    x: (inches) => round(inches * sx),
    y: (inches) => round(inches * sy),
    font: (points) => round(Math.max(4, points * Math.min(sf, 2))),
    module: (dots203, dots300) => {
      const base = brief.dpi === 300 ? dots300 : dots203;
      return Math.max(1, Math.min(10, Math.round(base * Math.min(1, sx))));
    },
  };
}

function zone(s: Scale, children: LabelNode[], extra: Omit<BoxNode, "type" | "children"> = {}): LabelNode {
  return box({ direction: "column", padding_in: s.x(0.06), gap_in: s.y(0.025), ...extra, children });
}

function row(heightIn: number, children: LabelNode[]): LabelNode {
  return box({ direction: "row", height_in: heightIn, children });
}

function ssccZone(s: Scale, heightIn: number): LabelNode {
  return zone(
    s,
    [
      text("SSCC-18", s.font(7), { bold: true, align: "center" }),
      {
        type: "barcode128",
        data: "(00){{sscc}}",
        height_in: heightIn,
        module_width_dots: s.module(4, 6),
        show_text: true,
        gs1: true,
      },
    ],
    { grow: 1, align: "center", justify: "center", gap_in: s.y(0.05) },
  );
}

function shipFromVariables(): Record<string, string> {
  return {
    ship_from_name: "ACME SUPPLY CO",
    ship_from_address: "1200 INDUSTRIAL PKWY",
    ship_from_city_state_zip: "MEMPHIS, TN 38118",
  };
}

const SAMPLE_NOTE =
  "Ship-from, ship-to, carrier and order values are sample defaults; pass real values as variables at print time.";

/** GS1 Logistic Label zone layout (A-I), matching the agent's built-in preset. */
function retailGs1(brief: Brief): { root: LabelNode; variables: Record<string, string> } {
  const s = scaleFor(brief);
  const f = brief.fields;
  const retailer = brief.retailer;
  const itemLabel = retailer?.itemLabel ?? "ITEM";
  const dc = f.dc ?? "6094";

  const root = box({
    direction: "column",
    border_pt: 1.5,
    children: [
      row(s.y(0.95), [
        zone(
          s,
          [
            caption("SHIP FROM", s.font(6)),
            oneLine("{{ship_from_name}}", s.font(8)),
            oneLine("{{ship_from_address}}", s.font(8)),
            oneLine("{{ship_from_city_state_zip}}", s.font(8)),
          ],
          { width_in: s.x(1.45) },
        ),
        rule(),
        zone(
          s,
          [
            caption("SHIP TO", s.font(6)),
            oneLine("{{ship_to_name}}", s.font(12), true),
            oneLine("{{ship_to_address}}", s.font(10)),
            oneLine("{{ship_to_city_state_zip}}", s.font(10)),
          ],
          { grow: 1 },
        ),
      ]),
      rule(),
      row(s.y(1.0), [
        zone(
          s,
          [
            caption("SHIP TO POSTAL CODE", s.font(6)),
            text("(420) {{ship_to_postal}}", s.font(10)),
            {
              type: "barcode128",
              data: "(420){{ship_to_postal}}",
              height_in: s.y(0.5),
              module_width_dots: s.module(3, 4),
              show_text: false,
              gs1: true,
            },
          ],
          { grow: 1, align: "center" },
        ),
        rule(),
        zone(
          s,
          [
            caption("CARRIER", s.font(6)),
            oneLine("{{carrier}}", s.font(11), true),
            oneLine("PRO: {{pro_number}}", s.font(8)),
            oneLine("B/L: {{bol_number}}", s.font(8)),
          ],
          { width_in: s.x(1.7) },
        ),
      ]),
      rule(),
      row(s.y(0.85), [
        zone(
          s,
          [
            oneLine("PO: {{po_number}}", s.font(13), true),
            oneLine("DEPT: {{department}}   TYPE: {{po_type}}", s.font(9)),
            oneLine(`${itemLabel}: {{item_number}}`, s.font(9)),
          ],
          { grow: 1 },
        ),
        rule(),
        zone(
          s,
          [
            caption("CARTON", s.font(6)),
            oneLine("{{carton_number}} OF {{carton_count}}", s.font(14), true),
            oneLine("QTY: {{carton_quantity}}", s.font(9)),
          ],
          { width_in: s.x(1.3), align: "center" },
        ),
      ]),
      rule(),
      row(s.y(0.85), [
        zone(s, [caption("STORE NUMBER", s.font(6)), oneLine("{{store_number}}", s.font(30), true)], {
          grow: 1,
        }),
        rule(),
        zone(
          s,
          [caption("DISTRIBUTION CENTER", s.font(6)), oneLine("{{dc_number}}", s.font(22), true)],
          { width_in: s.x(1.7) },
        ),
      ]),
      rule(),
      ssccZone(s, s.y(1.25)),
    ],
  });

  const variables: Record<string, string> = {
    ...shipFromVariables(),
    ship_to_name: `${retailer?.display ?? "RETAIL"} DC ${dc}`,
    ship_to_address: "5000 DISTRIBUTION WAY",
    ship_to_city_state_zip: retailer?.cityStateZip ?? "ANYTOWN, ST 12345",
    ship_to_postal: f.postal ?? retailer?.postal ?? "12345",
    carrier: f.carrier ?? "ACME FREIGHT",
    pro_number: "4471002219",
    bol_number: "BOL00044710",
    po_number: f.po ?? "4500123456",
    department: f.dept ?? "0092",
    po_type: "0033",
    item_number: f.item ?? "000787420",
    carton_number: f.cartonNumber ?? "1",
    carton_count: f.cartonCount ?? "12",
    carton_quantity: f.quantity ?? "24",
    store_number: f.store ?? "0042",
    dc_number: dc,
    sscc: buildSscc(f, brief.warnings),
  };
  brief.warnings.push(SAMPLE_NOTE);
  brief.warnings.push(
    `Zone layout follows the GS1 Logistic Label; confirm zone content against ${
      retailer ? `${retailer.display}'s` : "the retailer's"
    } current routing guide before going live.`,
  );
  return { root, variables };
}

function amazonFba(brief: Brief): { root: LabelNode; variables: Record<string, string> } {
  const s = scaleFor(brief);
  const f = brief.fields;
  const shipment = f.shipmentId ?? "FBA15K7P492Q";

  const children: LabelNode[] = [
    row(s.y(1.0), [
      zone(
        s,
        [
          caption("SHIP FROM", s.font(6)),
          oneLine("{{ship_from_name}}", s.font(8)),
          oneLine("{{ship_from_address}}", s.font(8)),
          oneLine("{{ship_from_city_state_zip}}", s.font(8)),
        ],
        { width_in: s.x(1.45) },
      ),
      rule(),
      zone(
        s,
        [
          caption("SHIP TO", s.font(6)),
          oneLine("FBA: {{merchant_name}}", s.font(9)),
          oneLine("{{ship_to_name}}", s.font(12), true),
          oneLine("{{ship_to_city_state_zip}}", s.font(8)),
        ],
        { grow: 1 },
      ),
    ]),
    rule(),
    zone(
      s,
      [
        oneLine("{{shipment_id}}", s.font(16), true),
        {
          type: "barcode128",
          data: "{{fba_box_id}}",
          height_in: s.y(brief.wantsSscc ? 0.75 : 1.1),
          module_width_dots: s.module(2, 3),
          show_text: true,
        },
      ],
      { grow: 1, align: "center", justify: "center", gap_in: s.y(0.06) },
    ),
    rule(),
    row(s.y(0.75), [
      zone(
        s,
        [
          oneLine("FNSKU: {{fnsku}}", s.font(10), true),
          oneLine("SKU: {{sku}}", s.font(9)),
          oneLine("QTY: {{carton_quantity}}", s.font(9)),
        ],
        { grow: 1 },
      ),
      rule(),
      zone(
        s,
        [caption("BOX", s.font(6)), oneLine("{{carton_number}} OF {{carton_count}}", s.font(14), true)],
        { width_in: s.x(1.3), align: "center" },
      ),
    ]),
  ];
  if (brief.wantsSscc) children.push(rule(), ssccZone(s, s.y(0.9)));
  children.push(
    rule(),
    zone(s, [text("PLEASE LEAVE THIS LABEL UNCOVERED", s.font(9), { bold: true, align: "center" })]),
  );

  const variables: Record<string, string> = {
    ...shipFromVariables(),
    merchant_name: "ACME SUPPLY CO",
    ship_to_name: "AMAZON FC",
    ship_to_city_state_zip: "ANYTOWN, ST 12345",
    shipment_id: shipment,
    fba_box_id: `${shipment}U${(f.cartonNumber ?? "1").padStart(6, "0")}`,
    fnsku: f.fnsku ?? "X001ABC123",
    sku: f.item ?? "SKU-10442",
    carton_number: f.cartonNumber ?? "1",
    carton_count: f.cartonCount ?? "12",
    carton_quantity: f.quantity ?? "24",
  };
  if (brief.wantsSscc) variables.sscc = buildSscc(f, brief.warnings);
  brief.warnings.push(SAMPLE_NOTE);
  brief.warnings.push(
    "Amazon issues the authoritative FBA box ID for each carton in Seller Central; set {{fba_box_id}} from the shipment plan rather than deriving it.",
  );
  return { root: box({ direction: "column", border_pt: 1.5, children }), variables };
}

function shipping(brief: Brief): { root: LabelNode; variables: Record<string, string> } {
  const s = scaleFor(brief);
  const f = brief.fields;
  const root = box({
    direction: "column",
    border_pt: 1.5,
    children: [
      zone(s, [
        caption("FROM", s.font(6)),
        oneLine("{{ship_from_name}}", s.font(9)),
        oneLine("{{ship_from_address}}", s.font(9)),
        oneLine("{{ship_from_city_state_zip}}", s.font(9)),
      ]),
      rule(),
      zone(
        s,
        [
          caption("SHIP TO", s.font(7)),
          oneLine("{{ship_to_name}}", s.font(16), true),
          oneLine("{{ship_to_address}}", s.font(13)),
          oneLine("{{ship_to_city_state_zip}}", s.font(13)),
        ],
        { height_in: s.y(1.5) },
      ),
      rule(),
      row(s.y(0.7), [
        zone(s, [caption("CARRIER", s.font(6)), oneLine("{{carrier}} {{service}}", s.font(13), true)], {
          grow: 1,
        }),
        rule(),
        zone(s, [caption("WEIGHT", s.font(6)), oneLine("{{weight}}", s.font(13), true)], {
          width_in: s.x(1.3),
        }),
      ]),
      rule(),
      zone(
        s,
        [
          caption("TRACKING #", s.font(7)),
          {
            type: "barcode128",
            data: "{{tracking_number}}",
            height_in: s.y(1.2),
            module_width_dots: s.module(2, 3),
            show_text: true,
          },
        ],
        { grow: 1, align: "center", justify: "center", gap_in: s.y(0.06) },
      ),
      rule(),
      zone(s, [oneLine("REF: {{order_reference}}", s.font(9))]),
    ],
  });
  const variables: Record<string, string> = {
    ...shipFromVariables(),
    ship_to_name: "JORDAN SAMPLE",
    ship_to_address: "742 EVERGREEN TERRACE",
    ship_to_city_state_zip: `ANYTOWN, ST ${f.postal ?? "12345"}`,
    carrier: f.carrier ?? "UPS",
    service: "GROUND",
    weight: "12.4 LB",
    tracking_number: f.tracking ?? "1Z999AA10123456784",
    order_reference: f.po ?? "ORDER-1001",
  };
  brief.warnings.push(SAMPLE_NOTE);
  brief.warnings.push(
    "This is a generic 4x6 shipping layout, not a carrier-certified label; carriers require their own certified formats for tendered parcels.",
  );
  return { root, variables };
}

function internalSku(brief: Brief): { root: LabelNode; variables: Record<string, string> } {
  const s = scaleFor(brief, 2.25, 1.25);
  const root = box({
    direction: "column",
    padding_in: s.x(0.04),
    gap_in: s.y(0.03),
    children: [
      oneLine("{{sku}}", s.font(12), true),
      oneLine("{{description}}", s.font(7)),
      // Centred so the symbol keeps its quiet zone clear of the label edge.
      box({
        direction: "column",
        align: "center",
        children: [
          {
            type: "barcode128",
            data: "{{sku}}",
            height_in: s.y(0.4),
            module_width_dots: s.module(2, 3),
            show_text: false,
          },
        ],
      }),
      oneLine("BIN: {{bin_location}}", s.font(7)),
    ],
  });
  return {
    root,
    variables: {
      sku: brief.fields.item ?? "SKU-10442",
      description: "SAMPLE ITEM DESCRIPTION",
      bin_location: "A-01-01",
    },
  };
}

export function synthesizeDeterministic(request: StudioRequest): StudioResult {
  const brief = parseBrief(request);
  const built =
    brief.standard === "retail_gs1_sscc18"
      ? retailGs1(brief)
      : brief.standard === "amazon_fba"
        ? amazonFba(brief)
        : brief.standard === "shipping_4x6"
          ? shipping(brief)
          : internalSku(brief);
  const document: LabelDocument = {
    width_in: brief.widthIn,
    height_in: brief.heightIn,
    dpi: brief.dpi,
    padding_in: round(Math.min(0.1, Math.min(brief.widthIn, brief.heightIn) * 0.04)),
    variables: built.variables,
    root: built.root,
  };
  return { document, standard: brief.standard, warnings: brief.warnings, source: "deterministic" };
}

// ---------------------------------------------------------------------------
// Anthropic-backed synthesis
// ---------------------------------------------------------------------------

const ANTHROPIC_MODEL = "claude-opus-5-5";

const SYSTEM_PROMPT = `You design thermal-printer labels for warehouse and retail-compliance use. You reply with one JSON object, a LabelDocument, and nothing else: no prose, no markdown fences.

A separate Rust compiler turns the document into ZPL. It rejects any field that is not listed here, so use only these fields.

LabelDocument: { "width_in": number (0-8.5], "height_in": number (0-40], "dpi": 203 | 300, "padding_in": number >= 0, "variables": { name: string value }, "root": Node }

Node is one of:
- { "type": "box", "direction": "row" | "column", "gap_in", "padding_in", "border_pt", "justify": "start" | "center" | "end" | "space_between" | "space_around" | "space_evenly", "align": "start" | "center" | "end" | "stretch", "grow", "width_in", "height_in", "children": [Node] }  (flexbox container; every field optional)
- { "type": "text", "content": string, "font_pt": number > 0, "bold": boolean, "align": "left" | "center" | "right", "max_lines": integer >= 1 }  (content required)
- { "type": "barcode128", "data": string, "height_in": number > 0, "module_width_dots": integer 1-10, "show_text": boolean, "gs1": boolean }  (data required)
- { "type": "qr_code", "data": string, "magnification": integer 1-10 }  (data required)
- { "type": "divider", "thickness_pt": number > 0 }  (horizontal in a column box, vertical in a row box)

Rules the compiler enforces:
- Text and barcode data may reference {{variable_name}}. Every referenced variable needs a default in "variables"; all values are strings. Make each field that changes per carton or per order a variable so the template is reusable.
- With "gs1": true, data is a GS1 element string with application identifiers in parentheses, such as "(00){{sscc}}" or "(420){{ship_to_postal}}". An SSCC is exactly 18 digits and its last digit must be a correct GS1 Mod-10 check digit. If you are not certain of a check digit, reuse the SSCC from the baseline document unchanged.
- Everything must fit inside the label: the sum of fixed heights in a column cannot exceed the label height minus padding, and a barcode must be narrower than its box. A GS1-128 SSCC is about 156 modules wide, so at 203 dpi on a 4 inch label use module_width_dots 4 or less.

You are given a baseline document that already compiles. Adapt it to the request (zones, captions, emphasis, extra fields) rather than starting over, and keep the requested size, dpi and standard.`;

function extractJsonObject(textOut: string): unknown {
  const start = textOut.indexOf("{");
  const end = textOut.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("no JSON object in model output");
  return JSON.parse(textOut.slice(start, end + 1));
}

const AnthropicResponseSchema = z.object({
  stop_reason: z.string().nullable().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()),
});

/** Returns a validated document, or a short reason the model's answer was unusable. */
async function synthesizeWithAi(
  apiKey: string,
  request: StudioRequest,
  baseline: StudioResult,
): Promise<{ document: LabelDocument; warnings: string[] } | { failure: string }> {
  const userMessage = [
    `Request: ${request.prompt}`,
    request.retailer ? `Retailer: ${request.retailer}` : null,
    `Standard: ${baseline.standard}`,
    `Label: ${baseline.document.width_in} x ${baseline.document.height_in} in at ${baseline.document.dpi} dpi`,
    "Baseline document:",
    JSON.stringify(baseline.document),
  ]
    .filter((line) => line !== null)
    .join("\n");

  let response: Response;
  try {
    // Raw HTTP: the Anthropic SDK is not a dependency of this Worker.
    response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        // Lets the API re-run a safety-declined request on a fallback model.
        "anthropic-beta": "server-side-fallback-2026-07-01",
      },
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        max_tokens: 16000,
        fallbacks: "default",
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: userMessage }],
      }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (error) {
    return { failure: `request failed (${error instanceof Error ? error.name : "error"})` };
  }
  if (!response.ok) return { failure: `HTTP ${response.status}` };

  const parsed = AnthropicResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return { failure: "unexpected response shape" };
  if (parsed.data.stop_reason === "refusal") return { failure: "the model declined the request" };
  if (parsed.data.stop_reason === "max_tokens") return { failure: "the answer was cut off" };

  const textOut = parsed.data.content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
  let raw: unknown;
  try {
    raw = extractJsonObject(textOut);
  } catch {
    return { failure: "the answer was not valid JSON" };
  }
  const document = LabelDocumentSchema.safeParse(raw);
  if (!document.success) {
    const issue = document.error.issues[0];
    return { failure: `schema violation at ${issue?.path.join(".") || "document"}: ${issue?.message}` };
  }
  const lint = lintLabelDocument(document.data);
  if (lint.errors.length > 0) return { failure: lint.errors[0]! };
  return { document: document.data, warnings: lint.warnings };
}

export async function handleStudioGenerate(env: ControlEnv, request: StudioRequest): Promise<StudioResult> {
  const baseline = synthesizeDeterministic(request);
  if (!env.ANTHROPIC_API_KEY) return baseline;

  const ai = await synthesizeWithAi(env.ANTHROPIC_API_KEY, request, baseline);
  if ("failure" in ai) {
    logJson("warn", "studio ai synthesis fell back", { reason: ai.failure });
    return {
      ...baseline,
      warnings: [
        `AI synthesis was not used (${ai.failure}); returned the deterministic layout instead.`,
        ...baseline.warnings,
      ],
    };
  }
  return {
    document: ai.document,
    standard: baseline.standard,
    warnings: [
      ...ai.warnings,
      "AI-generated layout: preview it and verify it against the retailer's routing guide before production use.",
    ],
    source: "ai",
  };
}
