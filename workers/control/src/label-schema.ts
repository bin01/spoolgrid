/**
 * Zod mirror of the Rust label DSL (`agent/crates/label-dsl/src/schema.rs`).
 *
 * Every object is `.strict()` because the Rust structs are
 * `#[serde(deny_unknown_fields)]`, and the numeric bounds repeat
 * `LabelDocument::validate`. A document accepted here deserialises and
 * validates in the agent and in the `label-dsl-wasm` preview build.
 */
import { computeGs1CheckDigit } from "@spoolgrid/protocol";
import { z } from "zod";

export const LabelStandardSchema = z.enum([
  "retail_gs1_sscc18",
  "amazon_fba",
  "shipping_4x6",
  "internal_sku",
]);
export type LabelStandard = z.infer<typeof LabelStandardSchema>;

export type Direction = "row" | "column";
export type Justify = "start" | "center" | "end" | "space_between" | "space_around" | "space_evenly";
export type BoxAlign = "start" | "center" | "end" | "stretch";
export type TextAlign = "left" | "center" | "right";

export interface BoxNode {
  type: "box";
  direction?: Direction;
  gap_in?: number;
  padding_in?: number;
  border_pt?: number;
  justify?: Justify;
  align?: BoxAlign;
  grow?: number;
  width_in?: number;
  height_in?: number;
  children?: LabelNode[];
}
export interface TextNode {
  type: "text";
  content: string;
  font_pt?: number;
  bold?: boolean;
  align?: TextAlign;
  max_lines?: number;
}
export interface Barcode128Node {
  type: "barcode128";
  data: string;
  height_in?: number;
  module_width_dots?: number;
  show_text?: boolean;
  gs1?: boolean;
}
export interface QrCodeNode {
  type: "qr_code";
  data: string;
  magnification?: number;
}
export interface DividerNode {
  type: "divider";
  thickness_pt?: number;
}
export type LabelNode = BoxNode | TextNode | Barcode128Node | QrCodeNode | DividerNode;

export interface LabelDocument {
  width_in?: number;
  height_in?: number;
  dpi?: 203 | 300;
  padding_in?: number;
  variables?: Record<string, string>;
  root: LabelNode;
}

const num = () => z.number().finite();
const nonNegative = () => num().min(0);
const positive = () => num().gt(0);

const LabelNodeSchema: z.ZodType<LabelNode, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.discriminatedUnion("type", [
    BoxNodeSchema,
    TextNodeSchema,
    Barcode128NodeSchema,
    QrCodeNodeSchema,
    DividerNodeSchema,
  ]),
);

const BoxNodeSchema = z
  .object({
    type: z.literal("box"),
    direction: z.enum(["row", "column"]).optional(),
    gap_in: nonNegative().optional(),
    padding_in: nonNegative().optional(),
    border_pt: nonNegative().optional(),
    justify: z
      .enum(["start", "center", "end", "space_between", "space_around", "space_evenly"])
      .optional(),
    align: z.enum(["start", "center", "end", "stretch"]).optional(),
    grow: nonNegative().optional(),
    width_in: positive().optional(),
    height_in: positive().optional(),
    children: z.array(LabelNodeSchema).optional(),
  })
  .strict();

const TextNodeSchema = z
  .object({
    type: z.literal("text"),
    content: z.string().max(2000),
    font_pt: positive().optional(),
    bold: z.boolean().optional(),
    align: z.enum(["left", "center", "right"]).optional(),
    max_lines: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

const Barcode128NodeSchema = z
  .object({
    type: z.literal("barcode128"),
    data: z.string().min(1).max(500),
    height_in: positive().optional(),
    module_width_dots: z.number().int().min(1).max(10).optional(),
    show_text: z.boolean().optional(),
    gs1: z.boolean().optional(),
  })
  .strict();

const QrCodeNodeSchema = z
  .object({
    type: z.literal("qr_code"),
    data: z.string().min(1).max(2000),
    magnification: z.number().int().min(1).max(10).optional(),
  })
  .strict();

const DividerNodeSchema = z
  .object({
    type: z.literal("divider"),
    thickness_pt: positive().optional(),
  })
  .strict();

export const LabelDocumentSchema: z.ZodType<LabelDocument, z.ZodTypeDef, unknown> = z
  .object({
    width_in: positive().max(8.5).optional(),
    height_in: positive().max(40).optional(),
    dpi: z.union([z.literal(203), z.literal(300)]).optional(),
    padding_in: nonNegative().optional(),
    variables: z.record(z.string().max(2000)).optional(),
    root: LabelNodeSchema,
  })
  .strict()
  .superRefine((doc, ctx) => {
    const shortSide = Math.min(doc.width_in ?? 4, doc.height_in ?? 6);
    if ((doc.padding_in ?? 0) * 2 >= shortSide) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["padding_in"],
        message: "padding_in leaves no printable area",
      });
    }
  });

const MAX_NODES = 400;
const MAX_DEPTH = 24;

/** Data length of GS1 AIs with a predefined length (GS1 GenSpecs fig. 7.8.5-2). */
function predefinedValueLength(ai: string): number | null {
  const prefix = Number.parseInt(ai.slice(0, 2), 10);
  let total: number;
  if (prefix === 0) total = 20;
  else if (prefix >= 1 && prefix <= 3) total = 16;
  else if (prefix === 4) total = 18;
  else if (prefix >= 11 && prefix <= 19) total = 8;
  else if (prefix === 20) total = 4;
  else if (prefix >= 31 && prefix <= 36) total = 10;
  else if (prefix === 41) total = 16;
  else return null;
  return total - ai.length;
}

/** Mirrors `parse_gs1_element_string` + `validate_gs1_elements`. Returns a problem or null. */
export function gs1Problem(data: string): string | null {
  const trimmed = data.trim();
  if (trimmed === "") return "GS1 element string is empty";
  const elements: { ai: string; value: string }[] = [];
  if (!trimmed.startsWith("(")) {
    if (/^00\d{18}$/.test(trimmed) || /^01\d{14}$/.test(trimmed)) {
      elements.push({ ai: trimmed.slice(0, 2), value: trimmed.slice(2) });
    } else {
      return "write application identifiers in parentheses, e.g. (00)106141411234567897";
    }
  } else {
    const pattern = /\((\d{2,4})\)([^(]+)/y;
    let offset = 0;
    while (offset < trimmed.length) {
      pattern.lastIndex = offset;
      const match = pattern.exec(trimmed);
      if (!match) return "malformed application identifier";
      elements.push({ ai: match[1]!, value: match[2]! });
      offset = pattern.lastIndex;
    }
  }
  for (const el of elements) {
    const expectedLength = predefinedValueLength(el.ai);
    if (expectedLength !== null) {
      if (!new RegExp(`^\\d{${expectedLength}}$`).test(el.value)) {
        return `AI (${el.ai}) requires exactly ${expectedLength} digits`;
      }
    } else if (el.value.length > 90 || !/^[\x21-\x7e]+$/.test(el.value)) {
      return `AI (${el.ai}) data must be 1-90 printable ASCII characters without spaces`;
    }
    if (el.ai === "00" || el.ai === "01" || el.ai === "02") {
      const expected = computeGs1CheckDigit(el.value.slice(0, -1));
      if (expected !== Number.parseInt(el.value.slice(-1), 10)) {
        return `AI (${el.ai}) value ${el.value} has an invalid check digit (expected ${expected})`;
      }
    }
  }
  return null;
}

type Substitution =
  | { ok: true; value: string; missing: string[] }
  | { ok: false; error: string };

/** `{{ name }}` interpolation with the same rules as `vars.rs`. */
function substitute(template: string, variables: Record<string, string>): Substitution {
  let out = "";
  let rest = template;
  const missing: string[] = [];
  for (;;) {
    const start = rest.indexOf("{{");
    if (start === -1) break;
    out += rest.slice(0, start);
    const after = rest.slice(start + 2);
    const end = after.indexOf("}}");
    if (end === -1) return { ok: false, error: `unterminated {{ in "${template}"` };
    const name = after.slice(0, end).trim();
    if (Object.hasOwn(variables, name)) out += variables[name]!;
    else missing.push(name);
    rest = after.slice(end + 2);
  }
  return { ok: true, value: out + rest, missing };
}

export interface LabelLint {
  /** Problems the Rust compiler would reject. */
  errors: string[];
  /** Things worth telling the author that do not prevent compilation. */
  warnings: string[];
}

/**
 * Semantic checks beyond the schema: tree size, `{{variable}}` references and
 * GS1 element strings (including SSCC-18 / GTIN-14 Mod-10 check digits) for
 * every barcode whose data is fully resolvable from the document's defaults.
 */
export function lintLabelDocument(doc: LabelDocument): LabelLint {
  const errors: string[] = [];
  const warnings: string[] = [];
  const variables = doc.variables ?? {};
  const undefinedVars = new Set<string>();
  let nodes = 0;

  const resolve = (path: string, template: string): string | null => {
    const result = substitute(template, variables);
    if (!result.ok) {
      errors.push(`${path}: ${result.error}`);
      return null;
    }
    for (const name of result.missing) undefinedVars.add(name);
    return result.missing.length === 0 ? result.value : null;
  };

  const walk = (node: LabelNode, path: string, depth: number): void => {
    nodes += 1;
    if (depth > MAX_DEPTH) {
      if (depth === MAX_DEPTH + 1) errors.push(`${path}: nesting deeper than ${MAX_DEPTH} levels`);
      return;
    }
    switch (node.type) {
      case "box":
        (node.children ?? []).forEach((child, i) => walk(child, `${path}/${i}`, depth + 1));
        break;
      case "text":
        resolve(path, node.content);
        break;
      case "qr_code": {
        const data = resolve(path, node.data);
        if (data !== null && data === "") errors.push(`${path}: QR data is empty`);
        break;
      }
      case "barcode128": {
        const data = resolve(path, node.data);
        if (data === null) break;
        if (node.gs1) {
          const problem = gs1Problem(data);
          if (problem) errors.push(`${path}: invalid GS1 element string "${data}": ${problem}`);
        } else if (data === "") {
          errors.push(`${path}: barcode data is empty`);
        }
        break;
      }
      case "divider":
        break;
    }
  };
  walk(doc.root, "root", 0);

  if (nodes > MAX_NODES) errors.push(`label has ${nodes} nodes; the limit is ${MAX_NODES}`);
  if (undefinedVars.size > 0) {
    warnings.push(
      `No default value for ${[...undefinedVars].map((v) => `{{${v}}}`).join(", ")}; supply ${
        undefinedVars.size === 1 ? "it" : "them"
      } at print time or the label will not compile.`,
    );
  }
  return { errors, warnings };
}
