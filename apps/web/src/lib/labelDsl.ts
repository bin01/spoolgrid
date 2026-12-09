/**
 * Flexbox Label DSL — TypeScript renderer + compiler interface.
 *
 * The interfaces mirror `agent/crates/label-dsl/src/schema.rs` field for field (serde
 * `snake_case`, `type`-tagged nodes, `deny_unknown_fields`). `compileLabelDsl()` prefers an
 * injected WASM build of the Rust compiler (`registerWasmCompiler`, wasm-pack output of
 * `agent/crates/label-dsl-wasm`) and otherwise falls back to the pure-TS flexbox layout,
 * SVG renderer and native ZPL II emitter below, so the Studio and tests behave the same
 * with or without WASM loaded.
 */
import { computeGs1CheckDigit } from "@spoolgrid/protocol";

// ---------------------------------------------------------------------------
// Schema (agent/crates/label-dsl/src/schema.rs)
// ---------------------------------------------------------------------------

export type Dpi = 203 | 300;
export type Direction = "row" | "column";
export type Justify = "start" | "center" | "end" | "space_between" | "space_around" | "space_evenly";
export type BoxAlign = "start" | "center" | "end" | "stretch";
export type TextAlign = "left" | "center" | "right";

/** Flexbox container. */
export interface BoxNode {
  type: "box";
  /** Default `column`. */
  direction?: Direction;
  gap_in?: number;
  padding_in?: number;
  /** Outline drawn on the box's border edge, in points. `0` draws nothing. */
  border_pt?: number;
  /** Default `start`. */
  justify?: Justify;
  /** Default `stretch`. */
  align?: BoxAlign;
  /** `flex-grow` factor inside the parent box. */
  grow?: number;
  width_in?: number;
  height_in?: number;
  children?: LabelNode[];
}

/** Text rendered with the scalable ZPL font `0`. Wraps on whitespace; `\n` forces a break. */
export interface TextNode {
  type: "text";
  content: string;
  /** Default `10`. */
  font_pt?: number;
  bold?: boolean;
  /** Default `left`. */
  align?: TextAlign;
  max_lines?: number;
}

/** Code 128. With `gs1: true` the data is a GS1 element string such as `(00)106141411234567897`. */
export interface Barcode128Node {
  type: "barcode128";
  data: string;
  /** Default `1.0`. */
  height_in?: number;
  /** Narrow-bar width in dots (1..=10). Defaults to 2 at 203 DPI and 3 at 300 DPI. */
  module_width_dots?: number;
  /** Default `true`. */
  show_text?: boolean;
  gs1?: boolean;
}

/** QR Code (model 2, error correction level M). */
export interface QrCodeNode {
  type: "qr_code";
  data: string;
  /** Dots per module (1..=10). Default `4`. */
  magnification?: number;
}

/** A solid rule: horizontal inside a column box, vertical inside a row box. */
export interface DividerNode {
  type: "divider";
  /** Default `1.0`. */
  thickness_pt?: number;
}

export type LabelNode = BoxNode | TextNode | Barcode128Node | QrCodeNode | DividerNode;

/** A complete label: physical media description plus a node tree. */
export interface LabelDocument {
  /** Default `4.0`. */
  width_in?: number;
  /** Default `6.0`. */
  height_in?: number;
  /** Default `203`. */
  dpi?: Dpi;
  /** Unprinted margin on all four sides. */
  padding_in?: number;
  /** Defaults for `{{var}}` references; compile-time `vars` take precedence. */
  variables?: Record<string, string>;
  root: LabelNode;
}

export type Variables = Record<string, string>;

export type LabelDslErrorCode =
  | "INVALID_DOCUMENT"
  | "MISSING_VARIABLE"
  | "UNTERMINATED_VARIABLE"
  | "INVALID_GS1"
  | "INVALID_GS1_CHECK_DIGIT"
  | "INVALID_BARCODE_DATA"
  | "WASM_ERROR";

export class LabelDslError extends Error {
  constructor(
    readonly code: LabelDslErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LabelDslError";
  }
}

export type LabelWarningCode = "OVERFLOW" | "TEXT_TRUNCATED" | "TEXT_OVERFLOW" | "NARROW_BARCODE_300DPI" | "BARCODE_QUIET_ZONE";

export interface LabelWarning {
  code: LabelWarningCode | (string & {});
  /** Node path such as `root/2/0`. */
  path: string;
  message: string;
}

export interface CompiledLabelDsl {
  svg: string;
  zpl: string;
  widthDots: number;
  heightDots: number;
  fieldCount: number;
  barcodeCount: number;
  warnings: LabelWarning[];
  engine: "wasm" | "ts";
}

// ---------------------------------------------------------------------------
// Parsing & structural validation (mirrors serde + LabelDocument::validate)
// ---------------------------------------------------------------------------

const DOC_KEYS = new Set(["width_in", "height_in", "dpi", "padding_in", "variables", "root"]);
const NODE_KEYS: Record<LabelNode["type"], Set<string>> = {
  box: new Set(["type", "direction", "gap_in", "padding_in", "border_pt", "justify", "align", "grow", "width_in", "height_in", "children"]),
  text: new Set(["type", "content", "font_pt", "bold", "align", "max_lines"]),
  barcode128: new Set(["type", "data", "height_in", "module_width_dots", "show_text", "gs1"]),
  qr_code: new Set(["type", "data", "magnification"]),
  divider: new Set(["type", "thickness_pt"]),
};
const ENUMS = {
  direction: ["row", "column"],
  justify: ["start", "center", "end", "space_between", "space_around", "space_evenly"],
  boxAlign: ["start", "center", "end", "stretch"],
  textAlign: ["left", "center", "right"],
} as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function invalid(message: string): never {
  throw new LabelDslError("INVALID_DOCUMENT", message);
}

function checkNode(node: unknown, path: string): void {
  if (!isRecord(node)) invalid(`${path}: node must be an object`);
  const type = node.type;
  if (typeof type !== "string" || !(type in NODE_KEYS)) invalid(`${path}: unknown node type ${JSON.stringify(type)} (expected box, text, barcode128, qr_code or divider)`);
  const keys = NODE_KEYS[type as LabelNode["type"]];
  for (const k of Object.keys(node)) if (!keys.has(k)) invalid(`${path}: unknown field \`${k}\` on ${type} node`);

  const num = (k: string, rule: "nonneg" | "pos") => {
    const v = node[k];
    if (v === undefined) return;
    if (!isFiniteNum(v) || (rule === "pos" ? v <= 0 : v < 0)) invalid(`${path}: ${k} must be a ${rule === "pos" ? "positive" : "non-negative"} number, got ${JSON.stringify(v)}`);
  };
  const oneOf = (k: string, allowed: readonly string[]) => {
    const v = node[k];
    if (v !== undefined && (typeof v !== "string" || !allowed.includes(v))) invalid(`${path}: ${k} must be one of ${allowed.join(", ")}`);
  };
  const bool = (k: string) => {
    if (node[k] !== undefined && typeof node[k] !== "boolean") invalid(`${path}: ${k} must be a boolean`);
  };
  const str = (k: string) => {
    if (typeof node[k] !== "string") invalid(`${path}: ${k} must be a string`);
  };
  const intRange = (k: string, lo: number, hi: number, label: string) => {
    const v = node[k];
    if (v === undefined) return;
    if (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi) invalid(`${path}: ${k} must be ${lo}..=${hi} (${label}), got ${JSON.stringify(v)}`);
  };

  switch (type) {
    case "box": {
      for (const k of ["gap_in", "padding_in", "border_pt", "grow"]) num(k, "nonneg");
      for (const k of ["width_in", "height_in"]) num(k, "pos");
      oneOf("direction", ENUMS.direction);
      oneOf("justify", ENUMS.justify);
      oneOf("align", ENUMS.boxAlign);
      const children = node.children;
      if (children !== undefined) {
        if (!Array.isArray(children)) invalid(`${path}: children must be an array`);
        children.forEach((c, i) => checkNode(c, `${path}/${i}`));
      }
      return;
    }
    case "text":
      str("content");
      num("font_pt", "pos");
      bool("bold");
      oneOf("align", ENUMS.textAlign);
      if (node.max_lines !== undefined && (!Number.isInteger(node.max_lines) || (node.max_lines as number) < 1)) invalid(`${path}: max_lines must be at least 1`);
      return;
    case "barcode128":
      str("data");
      num("height_in", "pos");
      bool("show_text");
      bool("gs1");
      intRange("module_width_dots", 1, 10, "ZPL ^BY range");
      return;
    case "qr_code":
      str("data");
      intRange("magnification", 1, 10, "ZPL ^BQ range");
      return;
    case "divider":
      num("thickness_pt", "pos");
      return;
  }
}

/** Throws {@link LabelDslError} unless `value` is a structurally valid `LabelDocument`. */
export function assertLabelDocument(value: unknown): asserts value is LabelDocument {
  if (!isRecord(value)) invalid("document must be a JSON object");
  for (const k of Object.keys(value)) if (!DOC_KEYS.has(k)) invalid(`unknown field \`${k}\` on LabelDocument`);
  const w = value.width_in ?? 4;
  const h = value.height_in ?? 6;
  const pad = value.padding_in ?? 0;
  if (!isFiniteNum(w) || w <= 0 || w > 8.5) invalid(`width_in must be in (0, 8.5] inches, got ${JSON.stringify(w)}`);
  if (!isFiniteNum(h) || h <= 0 || h > 40) invalid(`height_in must be in (0, 40] inches, got ${JSON.stringify(h)}`);
  if (!isFiniteNum(pad) || pad < 0 || pad * 2 >= Math.min(w, h)) invalid(`padding_in ${JSON.stringify(pad)} leaves no printable area`);
  if (value.dpi !== undefined && value.dpi !== 203 && value.dpi !== 300) invalid(`unsupported dpi ${JSON.stringify(value.dpi)} (expected 203 or 300)`);
  if (value.variables !== undefined) {
    if (!isRecord(value.variables)) invalid("variables must be an object of strings");
    for (const [k, v] of Object.entries(value.variables)) if (typeof v !== "string") invalid(`variables.${k} must be a string`);
  }
  if (value.root === undefined) invalid("missing field `root`");
  checkNode(value.root, "root");
}

export type ParseResult = { ok: true; doc: LabelDocument } | { ok: false; error: string };

/** Parses JSON text (or an already-parsed value) into a validated `LabelDocument`. */
export function parseLabelDocument(input: string | unknown): ParseResult {
  let value: unknown = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch (e) {
      return { ok: false, error: `Invalid JSON: ${(e as Error).message}` };
    }
  }
  try {
    assertLabelDocument(value);
    return { ok: true, doc: value };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ---------------------------------------------------------------------------
// {{var}} interpolation (vars.rs)
// ---------------------------------------------------------------------------

/** Replaces every `{{ name }}`; `overrides` beat `defaults`; undefined variables are errors, never blanks. */
export function substituteVariables(template: string, defaults: Variables = {}, overrides: Variables = {}): string {
  let out = "";
  let rest = template;
  for (;;) {
    const start = rest.indexOf("{{");
    if (start === -1) break;
    out += rest.slice(0, start);
    const after = rest.slice(start + 2);
    const end = after.indexOf("}}");
    if (end === -1) throw new LabelDslError("UNTERMINATED_VARIABLE", `unterminated {{variable}} in "${template}"`);
    const name = after.slice(0, end).trim();
    const value = Object.hasOwn(overrides, name) ? overrides[name] : Object.hasOwn(defaults, name) ? defaults[name] : undefined;
    if (value === undefined) throw new LabelDslError("MISSING_VARIABLE", `missing variable {{${name}}}`);
    out += value;
    rest = after.slice(end + 2);
  }
  return out + rest;
}

/** Variable names referenced anywhere in the document, in first-use order. */
export function referencedVariables(doc: LabelDocument): string[] {
  const seen = new Set<string>();
  const scan = (s: string) => {
    for (const m of s.matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)) seen.add(m[1]!);
  };
  const walk = (n: LabelNode) => {
    if (n.type === "box") n.children?.forEach(walk);
    else if (n.type === "text") scan(n.content);
    else if (n.type === "barcode128" || n.type === "qr_code") scan(n.data);
  };
  walk(doc.root);
  return [...seen];
}

// ---------------------------------------------------------------------------
// GS1 element strings (gs1.rs)
// ---------------------------------------------------------------------------

export interface Gs1Element {
  ai: string;
  value: string;
}

function predefinedValueLen(ai: string): number | null {
  const prefix = Number.parseInt(ai.slice(0, 2), 10);
  if (!Number.isFinite(prefix) || ai.length < 2) return null;
  let total: number;
  if (prefix === 0) total = 20;
  else if (prefix >= 1 && prefix <= 3) total = 16;
  else if (prefix === 4) total = 18;
  else if (prefix >= 11 && prefix <= 19) total = 8;
  else if (prefix === 20) total = 4;
  else if (prefix >= 31 && prefix <= 36) total = 10;
  else if (prefix === 41) total = 16;
  else return null;
  return total - ai.length >= 0 ? total - ai.length : null;
}

/** Parses `(00)106141411234567897`, `(01)…(10)LOT`, or the bare `00`+18 / `01`+14 digit forms. */
export function parseGs1ElementString(data: string): Gs1Element[] {
  const err = (reason: string): never => {
    throw new LabelDslError("INVALID_GS1", `invalid GS1 element string "${data}": ${reason}`);
  };
  const s = data.trim();
  if (!s) err("element string is empty");
  if (!s.startsWith("(")) {
    if (/^\d+$/.test(s) && ((s.length === 20 && s.startsWith("00")) || (s.length === 16 && s.startsWith("01")))) return [{ ai: s.slice(0, 2), value: s.slice(2) }];
    err("write application identifiers in parentheses, e.g. (00)106141411234567897");
  }
  const out: Gs1Element[] = [];
  let rest = s;
  while (rest.length > 0) {
    if (!rest.startsWith("(")) err("expected `(` at the start of an application identifier");
    const close = rest.indexOf(")");
    if (close === -1) err("unterminated application identifier");
    const ai = rest.slice(1, close);
    if (!/^\d{2,4}$/.test(ai)) err("application identifiers are 2-4 digits");
    const afterAi = rest.slice(close + 1);
    const next = afterAi.indexOf("(");
    const value = next === -1 ? afterAi : afterAi.slice(0, next);
    if (!value) err("application identifier has no data");
    out.push({ ai, value });
    rest = next === -1 ? "" : afterAi.slice(next);
  }
  return out;
}

/** Validates lengths, charsets and the Mod-10 check digit of `(00)` SSCC-18 and `(01)`/`(02)` GTIN-14. */
export function validateGs1Elements(data: string, elements: Gs1Element[]): void {
  for (const el of elements) {
    const digits = /^\d+$/.test(el.value);
    const len = predefinedValueLen(el.ai);
    if (len !== null) {
      if (el.value.length !== len || !digits) throw new LabelDslError("INVALID_GS1", `invalid GS1 element string "${data}": AI (${el.ai}) requires exactly ${len} digits, got \`${el.value}\``);
    } else if (el.value.length > 90 || !/^[\x21-\x7e]+$/.test(el.value)) {
      throw new LabelDslError("INVALID_GS1", `invalid GS1 element string "${data}": AI (${el.ai}) data must be 1-90 printable ASCII characters without spaces`);
    }
    if (el.ai === "00" || el.ai === "01" || el.ai === "02") {
      const expected = computeGs1CheckDigit(el.value.slice(0, -1));
      const actual = Number(el.value.slice(-1));
      if (expected !== actual) {
        throw new LabelDslError("INVALID_GS1_CHECK_DIGIT", `GS1 (${el.ai}) ${el.value} has check digit ${actual}, expected ${expected}`);
      }
    }
  }
}

export interface Gs1Check {
  path: string;
  /** Element string after `{{var}}` substitution. */
  data: string;
  ai: string;
  kind: "SSCC-18" | "GTIN-14" | "Other";
  value: string;
  expected?: number;
  actual?: number;
  ok: boolean;
  error?: string;
}

/** Check-digit diagnostics for every `gs1: true` barcode, without failing the whole compile. */
export function gs1Checks(doc: LabelDocument, vars: Variables = {}): Gs1Check[] {
  const out: Gs1Check[] = [];
  const walk = (n: LabelNode, path: string) => {
    if (n.type === "box") n.children?.forEach((c, i) => walk(c, `${path}/${i}`));
    if (n.type !== "barcode128" || !n.gs1) return;
    let data = n.data;
    try {
      data = substituteVariables(n.data, doc.variables, vars);
      const els = parseGs1ElementString(data);
      for (const el of els) {
        const kind = el.ai === "00" ? "SSCC-18" : el.ai === "01" || el.ai === "02" ? "GTIN-14" : "Other";
        const len = predefinedValueLen(el.ai);
        const lenOk = len === null || (el.value.length === len && /^\d+$/.test(el.value));
        if (kind === "Other" || !lenOk) {
          out.push({ path, data, ai: el.ai, kind, value: el.value, ok: lenOk, error: lenOk ? undefined : `AI (${el.ai}) requires exactly ${len} digits` });
          continue;
        }
        const expected = computeGs1CheckDigit(el.value.slice(0, -1));
        const actual = Number(el.value.slice(-1));
        out.push({ path, data, ai: el.ai, kind, value: el.value, expected, actual, ok: expected === actual });
      }
    } catch (e) {
      out.push({ path, data, ai: "?", kind: "Other", value: data, ok: false, error: (e as Error).message });
    }
  };
  walk(doc.root, "root");
  return out;
}

/** Builds an 18-digit SSCC from a 17-digit body by appending the GS1 Mod-10 check digit. */
export function makeSscc18(body17: string): string {
  if (!/^\d{17}$/.test(body17)) throw new LabelDslError("INVALID_GS1", `SSCC body must be 17 digits, got "${body17}"`);
  return `${body17}${computeGs1CheckDigit(body17)}`;
}

/** `(00) 1 0614141 123456789 7` — the human-readable SSCC grouping used on carton labels. */
export function formatSscc18(sscc: string): string {
  return sscc.length === 18 ? `(00) ${sscc[0]} ${sscc.slice(1, 8)} ${sscc.slice(8, 17)} ${sscc[17]}` : sscc;
}

// ---------------------------------------------------------------------------
// Code 128 planning (code128.rs) + real symbol values for the SVG preview
// ---------------------------------------------------------------------------

type C128Token = { fnc1: true } | { char: number };

/** Standard Code 128 bar/space module widths for symbol values 0..=106 (106 = stop, 13 modules). */
export const CODE128_PATTERNS: readonly string[] = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
];

export interface Code128Encoding {
  /** `^FD` contents with explicit ZPL subset invocation codes (`>:` / `>;` / `>5` / `>6` / `>8`). */
  fieldData: string;
  /** Symbol values including the start character (excludes check + stop). */
  values: number[];
  symbolCount: number;
  /** Printed width in modules excluding quiet zones. */
  modules: number;
}

const isDigitTok = (t: C128Token | undefined): boolean => !!t && "char" in t && t.char >= 48 && t.char <= 57;
const digitsAhead = (tokens: C128Token[], from: number) => {
  let n = 0;
  while (isDigitTok(tokens[from + n])) n++;
  return n;
};

export function encodeCode128(tokens: C128Token[], display = ""): Code128Encoding {
  const bad = (reason: string): never => {
    throw new LabelDslError("INVALID_BARCODE_DATA", `invalid barcode data "${display}": ${reason}`);
  };
  if (!tokens.some((t) => "char" in t)) bad("barcode data is empty");
  if (tokens.some((t) => "char" in t && (t.char < 0x20 || t.char > 0x7e))) bad("Code 128 subset B/C supports printable ASCII (0x20-0x7E) only");

  const firstData = tokens[0] && "fnc1" in tokens[0] ? 1 : 0;
  const leading = digitsAhead(tokens, firstData);
  const dataChars = tokens.length - firstData;
  let subset: "B" | "C" = leading >= 4 || (leading === 2 && dataChars === 2) ? "C" : "B";
  let out = subset === "C" ? ">;" : ">:";
  const values = [subset === "C" ? 105 : 104];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if ("fnc1" in t) {
      out += ">8";
      values.push(102);
      i++;
      continue;
    }
    if (subset === "C") {
      if (digitsAhead(tokens, i) >= 2) {
        const d2 = (tokens[i + 1] as { char: number }).char;
        const pair = String.fromCharCode(t.char, d2);
        out += pair;
        values.push(Number(pair));
        i += 2;
      } else {
        out += ">6";
        values.push(100);
        subset = "B";
      }
      continue;
    }
    const run = digitsAhead(tokens, i);
    if (run >= 4 && run % 2 === 0) {
      out += ">5";
      values.push(99);
      subset = "C";
      continue;
    }
    const c = String.fromCharCode(t.char);
    out += c === ">" ? ">0" : c === "^" ? "><" : c === "~" ? ">=" : c;
    values.push(t.char - 32);
    i++;
  }
  return { fieldData: out, values, symbolCount: values.length, modules: (values.length + 1) * 11 + 13 };
}

const textTokens = (s: string): C128Token[] => Array.from(s, (c) => ({ char: c.charCodeAt(0) }));

function gs1Tokens(elements: Gs1Element[]): C128Token[] {
  const tokens: C128Token[] = [{ fnc1: true }];
  elements.forEach((el, i) => {
    tokens.push(...textTokens(el.ai), ...textTokens(el.value));
    if (i + 1 < elements.length && predefinedValueLen(el.ai) === null) tokens.push({ fnc1: true });
  });
  return tokens;
}

/** Module widths of the complete symbol: start…data, Mod-103 check, stop. */
export function code128Bars(values: number[]): number[] {
  const check = values.reduce((sum, v, i) => sum + (i === 0 ? v : v * i), 0) % 103;
  return [...values, check, 106].flatMap((v) => Array.from(CODE128_PATTERNS[v]!, Number));
}

// ---------------------------------------------------------------------------
// Text metrics (text.rs) — ZPL font 0 approximations
// ---------------------------------------------------------------------------

const BOLD_WIDTH_SCALE = 1.2;
const LINE_HEIGHT_FACTOR = 1.2;

function charWidthFactor(c: string): number {
  if (c === " ") return 0.26;
  if ("ijlI.,:;'!|`".includes(c)) return 0.24;
  if ('ftr()[]-/\\"*'.includes(c)) return 0.32;
  if ("mwMW@%".includes(c)) return 0.76;
  if (c >= "0" && c <= "9") return 0.5;
  if ((c >= "A" && c <= "Z") || "#&$+=<>?_".includes(c)) return 0.56;
  if (c >= "a" && c <= "z") return 0.48;
  return 0.58;
}

interface Font {
  height: number;
  width: number;
}

const makeFont = (heightDots: number, bold: boolean): Font => {
  const height = Math.max(1, Math.round(heightDots));
  return { height, width: bold ? Math.round(height * BOLD_WIDTH_SCALE) : height };
};
const lineHeight = (f: Font) => Math.round(f.height * LINE_HEIGHT_FACTOR);
const textWidth = (f: Font, s: string) => {
  let sum = 0;
  for (const c of s) sum += charWidthFactor(c);
  return sum * f.width;
};

function wrapText(text: string, f: Font, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let current = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (!current) {
        current = word;
        continue;
      }
      if (textWidth(f, current) + textWidth(f, " ") + textWidth(f, word) <= maxWidth) current += ` ${word}`;
      else {
        lines.push(current);
        current = word;
      }
    }
    lines.push(current);
  }
  return lines;
}

const minContentWidth = (text: string, f: Font) => Math.max(0, ...text.split(/\s+/).filter(Boolean).map((w) => textWidth(f, w)));
const maxContentWidth = (text: string, f: Font) => Math.max(0, ...text.split("\n").map((l) => textWidth(f, l.split(/\s+/).filter(Boolean).join(" "))));

function clampLines(lines: string[], maxLines: number | undefined): { lines: string[]; truncated: boolean } {
  if (maxLines !== undefined && lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[kept.length - 1] += "...";
    return { lines: kept, truncated: true };
  }
  return { lines, truncated: false };
}

// ---------------------------------------------------------------------------
// Layout (layout.rs) — a compact flexbox engine in printer dots
// ---------------------------------------------------------------------------

const BARCODE_TEXT_PT = 9;
const BARCODE_TEXT_GAP_IN = 0.03;
const CODE128_QUIET_ZONE_MODULES = 10;
const QR_BYTE_CAPACITY_M = [
  14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666, 711, 779, 857, 911, 997, 1059, 1125, 1190, 1264, 1370, 1452, 1538,
  1628, 1722, 1809, 1911, 1989, 2099, 2213, 2331,
];

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Placed =
  | { kind: "box"; borderDots: number }
  | { kind: "divider" }
  | { kind: "text"; lines: string[]; fontHeight: number; fontWidth: number; lineHeight: number; lineWidths: number[]; align: TextAlign; bold: boolean }
  | {
      kind: "barcode128";
      fieldData: string;
      values: number[];
      humanReadable: string;
      moduleWidth: number;
      barHeight: number;
      modules: number;
      showText: boolean;
      textHeight: number;
      textGap: number;
      gs1: boolean;
    }
  | { kind: "qr_code"; data: string; magnification: number; modules: number };

export interface PlacedItem {
  path: string;
  rect: Rect;
  node: Placed;
}

export interface LabelLayout {
  dpi: Dpi;
  widthDots: number;
  heightDots: number;
  items: PlacedItem[];
  warnings: LabelWarning[];
}

type Prep =
  | { t: "box"; path: string; node: BoxNode; children: Prep[]; inset: number; border: number; gap: number; w?: number; h?: number; grow: number }
  | { t: "text"; path: string; content: string; font: Font; align: TextAlign; bold: boolean; maxLines?: number }
  | { t: "barcode"; path: string; enc: Code128Encoding; human: string; mw: number; bar: number; showText: boolean; textH: number; textGap: number; gs1: boolean }
  | { t: "qr"; path: string; data: string; mag: number; modules: number }
  | { t: "divider"; path: string; thickness: number };

const inToDots = (dpi: Dpi, inches: number) => inches * dpi;
const ptToDots = (dpi: Dpi, pt: number) => (pt / 72) * dpi;

function prepare(node: LabelNode, path: string, dpi: Dpi, defaults: Variables, vars: Variables): Prep {
  const subst = (s: string) => substituteVariables(s, defaults, vars);
  switch (node.type) {
    case "box": {
      const border = (node.border_pt ?? 0) > 0 ? Math.max(1, Math.round(ptToDots(dpi, node.border_pt!))) : 0;
      return {
        t: "box",
        path,
        node,
        children: (node.children ?? []).map((c, i) => prepare(c, `${path}/${i}`, dpi, defaults, vars)),
        border,
        inset: border + Math.round(inToDots(dpi, node.padding_in ?? 0)),
        gap: Math.round(inToDots(dpi, node.gap_in ?? 0)),
        w: node.width_in !== undefined ? Math.round(inToDots(dpi, node.width_in)) : undefined,
        h: node.height_in !== undefined ? Math.round(inToDots(dpi, node.height_in)) : undefined,
        grow: node.grow ?? 0,
      };
    }
    case "text": {
      const content = Array.from(subst(node.content))
        .filter((c) => c === "\n" || !/[\u0000-\u001f\u007f]/.test(c))
        .join("");
      return { t: "text", path, content, font: makeFont(ptToDots(dpi, node.font_pt ?? 10), !!node.bold), align: node.align ?? "left", bold: !!node.bold, maxLines: node.max_lines };
    }
    case "barcode128": {
      const data = subst(node.data);
      let enc: Code128Encoding;
      let human = data;
      if (node.gs1) {
        const els = parseGs1ElementString(data);
        validateGs1Elements(data, els);
        enc = encodeCode128(gs1Tokens(els), data);
        human = els.map((e) => `(${e.ai})${e.value}`).join("");
      } else {
        enc = encodeCode128(textTokens(data), data);
      }
      return {
        t: "barcode",
        path,
        enc,
        human,
        mw: node.module_width_dots ?? (dpi === 203 ? 2 : 3),
        bar: Math.max(1, Math.round(inToDots(dpi, node.height_in ?? 1))),
        showText: node.show_text ?? true,
        textH: Math.round(ptToDots(dpi, BARCODE_TEXT_PT)),
        textGap: Math.round(inToDots(dpi, BARCODE_TEXT_GAP_IN)),
        gs1: !!node.gs1,
      };
    }
    case "qr_code": {
      const data = subst(node.data);
      if (!data) throw new LabelDslError("INVALID_BARCODE_DATA", "QR data is empty");
      const bytes = new TextEncoder().encode(data).length;
      const version = QR_BYTE_CAPACITY_M.findIndex((cap) => bytes <= cap);
      if (version === -1) throw new LabelDslError("INVALID_BARCODE_DATA", `${bytes} bytes exceeds QR capacity at error correction level M`);
      return { t: "qr", path, data, mag: node.magnification ?? 4, modules: 17 + 4 * (version + 1) };
    }
    case "divider":
      return { t: "divider", path, thickness: Math.max(1, Math.round(ptToDots(dpi, node.thickness_pt ?? 1))) };
  }
}

interface Size {
  w: number;
  h: number;
}

/** Max-content size of `p` when at most `availW` dots wide (layout's intrinsic sizing). */
function measure(p: Prep, parentDir: Direction, availW: number): Size {
  switch (p.t) {
    case "text": {
      const natural = Math.ceil(maxContentWidth(p.content, p.font));
      const minimum = Math.ceil(minContentWidth(p.content, p.font));
      const w = Math.max(minimum, Math.min(availW, natural));
      return { w, h: textHeightAt(p, w) };
    }
    case "barcode":
      return { w: p.enc.modules * p.mw, h: p.bar + (p.showText ? p.textGap + p.textH : 0) };
    case "qr":
      return { w: p.modules * p.mag, h: p.modules * p.mag };
    case "divider":
      return parentDir === "column" ? { w: 0, h: p.thickness } : { w: p.thickness, h: 0 };
    case "box": {
      const innerAvail = Math.max(0, (p.w ?? availW) - 2 * p.inset);
      const r = arrange(p, innerAvail, p.h !== undefined ? Math.max(0, p.h - 2 * p.inset) : null, true);
      return { w: p.w ?? r.contentW + 2 * p.inset, h: p.h ?? r.contentH + 2 * p.inset };
    }
  }
}

function textHeightAt(p: Extract<Prep, { t: "text" }>, width: number): number {
  return clampLines(wrapText(p.content, p.font, width + 0.5), p.maxLines).lines.length * lineHeight(p.font);
}

interface FlexItem {
  basis: number;
  grow: number;
  shrink: number;
  min: number;
}

/** CSS flexible-length resolution (grow/shrink with min-size freezing). */
function distribute(items: FlexItem[], space: number): number[] {
  const hyp = items.map((it) => Math.max(it.basis, it.min));
  const growing = hyp.reduce((a, b) => a + b, 0) < space;
  const size = [...hyp];
  const frozen = items.map((it, i) => {
    const factor = growing ? it.grow : it.shrink;
    return factor === 0 || (growing ? it.basis > hyp[i]! : it.basis < hyp[i]!);
  });
  for (let iter = 0; iter <= items.length; iter++) {
    const open = items.map((_, i) => i).filter((i) => !frozen[i]);
    if (open.length === 0) break;
    const used = items.reduce((sum, it, i) => sum + (frozen[i] ? size[i]! : it.basis), 0);
    const free = space - used;
    const weight = (i: number) => (growing ? items[i]!.grow : items[i]!.shrink * items[i]!.basis);
    const total = open.reduce((s, i) => s + weight(i), 0);
    const target = new Map(open.map((i) => [i, items[i]!.basis + (total > 0 ? (free * weight(i)) / total : 0)]));
    const violators = open.filter((i) => target.get(i)! < items[i]!.min);
    if (violators.length === 0) {
      for (const i of open) size[i] = target.get(i)!;
      break;
    }
    for (const i of violators) {
      size[i] = items[i]!.min;
      frozen[i] = true;
    }
  }
  return size;
}

interface Arranged {
  sizes: Size[];
  offsets: Array<{ x: number; y: number }>;
  contentW: number;
  contentH: number;
}

/**
 * Sizes and positions the children of box `p` inside an inner content box of `innerW` x `innerH`
 * dots (`innerH === null` → content-sized). `intrinsic` = measuring max-content (no stretching).
 */
function arrange(p: Extract<Prep, { t: "box" }>, innerW: number, innerH: number | null, intrinsic: boolean): Arranged {
  const dir: Direction = p.node.direction ?? "column";
  const align: BoxAlign = p.node.align ?? "stretch";
  const kids = p.children;
  const gaps = Math.max(0, kids.length - 1) * p.gap;
  const sizes: Size[] = [];

  if (dir === "column") {
    // Cross axis (width) first: wrapping text height depends on it.
    const widths = kids.map((k) => {
      if (k.t === "divider") return intrinsic ? 0 : innerW;
      if (k.t === "box" && k.w !== undefined) return k.w;
      if (k.t === "barcode" || k.t === "qr") return measure(k, dir, innerW).w;
      if (align === "stretch" && !intrinsic) return innerW;
      return Math.min(innerW, measure(k, dir, innerW).w);
    });
    const items: FlexItem[] = kids.map((k, i) => {
      const contentH = measure(k, dir, widths[i]!).h;
      if (k.t === "box") {
        if (k.h !== undefined) return { basis: k.h, grow: k.grow, shrink: 0, min: 0 };
        if (k.grow > 0) return { basis: 0, grow: k.grow, shrink: 1, min: contentH };
        return { basis: contentH, grow: 0, shrink: 1, min: contentH };
      }
      return { basis: contentH, grow: 0, shrink: 0, min: contentH };
    });
    const heights = innerH === null ? items.map((it) => Math.max(it.basis, it.min)) : distribute(items, innerH - gaps);
    kids.forEach((_, i) => sizes.push({ w: widths[i]!, h: heights[i]! }));
  } else {
    const items: FlexItem[] = kids.map((k) => {
      if (k.t === "box") {
        const minW = k.w ?? measure(k, dir, 0).w;
        if (k.w !== undefined) return { basis: k.w, grow: k.grow, shrink: 0, min: 0 };
        if (k.grow > 0) return { basis: 0, grow: k.grow, shrink: 1, min: minW };
        return { basis: measure(k, dir, innerW).w, grow: 0, shrink: 1, min: minW };
      }
      if (k.t === "text") return { basis: measure(k, dir, innerW).w, grow: 0, shrink: 1, min: Math.ceil(minContentWidth(k.content, k.font)) };
      const w = measure(k, dir, innerW).w;
      return { basis: w, grow: 0, shrink: 0, min: w };
    });
    // Max-content sizing never grows items; it only shrinks when the row would overflow `innerW`.
    const naturalW = items.reduce((sum, it) => sum + it.basis, 0);
    const widths = distribute(items, intrinsic && !items.some((it) => it.grow > 0) ? Math.min(innerW - gaps, naturalW) : innerW - gaps);
    kids.forEach((k, i) => {
      const w = widths[i]!;
      let h: number;
      if (k.t === "divider") h = innerH ?? 0;
      else if (k.t === "box" && k.h !== undefined) h = k.h;
      else if (k.t === "barcode" || k.t === "qr") h = measure(k, dir, w).h;
      else if (align === "stretch" && innerH !== null && !intrinsic) h = innerH;
      else h = measure(k, dir, w).h;
      sizes.push({ w, h });
    });
    if (innerH === null) {
      const tallest = Math.max(0, ...sizes.map((s, i) => (kids[i]!.t === "divider" ? 0 : s.h)));
      kids.forEach((k, i) => {
        if (k.t === "divider") sizes[i]!.h = tallest;
      });
    }
  }

  const mainOf = (s: Size) => (dir === "column" ? s.h : s.w);
  const crossOf = (s: Size) => (dir === "column" ? s.w : s.h);
  const usedMain = sizes.reduce((sum, s) => sum + mainOf(s), 0) + gaps;
  const mainSpace = dir === "column" ? innerH : innerW;
  const crossSpace = dir === "column" ? innerW : (innerH ?? Math.max(0, ...sizes.map(crossOf)));
  const free = mainSpace === null || intrinsic ? 0 : Math.max(0, mainSpace - usedMain);
  const n = kids.length;
  let lead = 0;
  let between = p.gap;
  switch (p.node.justify ?? "start") {
    case "center":
      lead = free / 2;
      break;
    case "end":
      lead = free;
      break;
    case "space_between":
      between += n > 1 ? free / (n - 1) : 0;
      break;
    case "space_around":
      lead = n > 0 ? free / n / 2 : 0;
      between += n > 0 ? free / n : 0;
      break;
    case "space_evenly":
      lead = free / (n + 1);
      between += free / (n + 1);
      break;
    default:
      break;
  }
  const offsets: Array<{ x: number; y: number }> = [];
  let cursor = lead;
  sizes.forEach((s, i) => {
    const k = kids[i]!;
    const stretchy = k.t === "divider" || align === "stretch";
    const slack = stretchy ? 0 : crossSpace - crossOf(s);
    const cross = align === "center" ? slack / 2 : align === "end" ? slack : 0;
    offsets.push(dir === "column" ? { x: cross, y: cursor } : { x: cursor, y: cross });
    cursor += mainOf(s) + between;
  });
  return {
    sizes,
    offsets,
    contentW: dir === "column" ? Math.max(0, ...sizes.map((s) => s.w)) : usedMain,
    contentH: dir === "column" ? usedMain : Math.max(0, ...sizes.map((s) => s.h)),
  };
}

/** Substitutes variables, validates barcodes and resolves every node to an exact dot rectangle. */
export function layoutLabel(doc: LabelDocument, vars: Variables = {}): LabelLayout {
  assertLabelDocument(doc);
  const dpi: Dpi = doc.dpi ?? 203;
  const widthDots = Math.round(inToDots(dpi, doc.width_in ?? 4));
  const heightDots = Math.round(inToDots(dpi, doc.height_in ?? 6));
  const pad = Math.round(inToDots(dpi, doc.padding_in ?? 0));
  const root = prepare(doc.root, "root", dpi, doc.variables ?? {}, vars);
  const label: Rect = { x: 0, y: 0, width: widthDots, height: heightDots };
  const page: Rect = { x: pad, y: pad, width: widthDots - 2 * pad, height: heightDots - 2 * pad };
  const items: PlacedItem[] = [];
  const warnings: LabelWarning[] = [];

  // The root sits in a column "page" and grows to fill it unless it has an explicit height.
  let rootW = page.width;
  let rootH: number;
  if (root.t === "box") {
    rootW = root.w ?? page.width;
    const content = measure(root, "column", rootW).h;
    rootH = root.h ?? Math.max(content, page.height);
  } else {
    const m = measure(root, "column", page.width);
    if (root.t === "barcode" || root.t === "qr") rootW = m.w;
    rootH = m.h;
  }

  const place = (p: Prep, x: number, y: number, w: number, h: number, parentInner: Rect) => {
    const rect: Rect = { x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h) };
    const worst = Math.max(
      rect.x + rect.width - (parentInner.x + parentInner.width),
      rect.y + rect.height - (parentInner.y + parentInner.height),
      parentInner.x - rect.x,
      parentInner.y - rect.y,
    );
    if (worst > 1) {
      const outside = rect.x < 0 || rect.y < 0 || rect.x + rect.width > label.width || rect.y + rect.height > label.height;
      warnings.push({
        code: "OVERFLOW",
        path: p.path,
        message: `${rect.width}x${rect.height} dot node at (${rect.x}, ${rect.y}) overflows its container by ${worst} dots${outside ? " and extends beyond the printable label" : ""}`,
      });
    }
    switch (p.t) {
      case "box": {
        items.push({ path: p.path, rect, node: { kind: "box", borderDots: p.border } });
        const inner: Rect = { x: x + p.inset, y: y + p.inset, width: Math.max(0, w - 2 * p.inset), height: Math.max(0, h - 2 * p.inset) };
        const r = arrange(p, inner.width, inner.height, false);
        const innerRounded: Rect = { x: Math.round(inner.x), y: Math.round(inner.y), width: Math.round(inner.width), height: Math.round(inner.height) };
        p.children.forEach((c, i) => place(c, inner.x + r.offsets[i]!.x, inner.y + r.offsets[i]!.y, r.sizes[i]!.w, r.sizes[i]!.h, innerRounded));
        return;
      }
      case "text": {
        const { lines, truncated } = clampLines(wrapText(p.content, p.font, rect.width + 0.5), p.maxLines);
        if (truncated) warnings.push({ code: "TEXT_TRUNCATED", path: p.path, message: `text was truncated to ${p.maxLines ?? 0} line(s)` });
        const lineWidths = lines.map((l) => Math.ceil(textWidth(p.font, l)));
        const widest = Math.max(0, ...lineWidths);
        if (widest > rect.width + 1) warnings.push({ code: "TEXT_OVERFLOW", path: p.path, message: `a ${widest} dot wide line does not fit the ${rect.width} dots available` });
        items.push({
          path: p.path,
          rect,
          node: { kind: "text", lines, fontHeight: p.font.height, fontWidth: p.font.width, lineHeight: lineHeight(p.font), lineWidths, align: p.align, bold: p.bold },
        });
        return;
      }
      case "barcode": {
        if (dpi === 300 && p.mw === 1) {
          warnings.push({
            code: "NARROW_BARCODE_300DPI",
            path: p.path,
            message: "^BY1 module width on a 300 DPI printer produces ~3.3 mil bars which frequently fail carrier/retail scanners. Consider 2 or 3 dots.",
          });
        }
        const quiet = CODE128_QUIET_ZONE_MODULES * p.mw;
        if (rect.x - label.x < quiet || label.width - (rect.x + rect.width) < quiet) {
          warnings.push({
            code: "BARCODE_QUIET_ZONE",
            path: p.path,
            message: `barcode needs ${quiet} dots of quiet zone on each side but sits at x=${rect.x}..${rect.x + rect.width} on a ${label.width} dot wide label`,
          });
        }
        items.push({
          path: p.path,
          rect,
          node: {
            kind: "barcode128",
            fieldData: p.enc.fieldData,
            values: p.enc.values,
            humanReadable: p.human,
            moduleWidth: p.mw,
            barHeight: p.bar,
            modules: p.enc.modules,
            showText: p.showText,
            textHeight: p.textH,
            textGap: p.textGap,
            gs1: p.gs1,
          },
        });
        return;
      }
      case "qr":
        items.push({ path: p.path, rect, node: { kind: "qr_code", data: p.data, magnification: p.mag, modules: p.modules } });
        return;
      case "divider":
        items.push({ path: p.path, rect, node: { kind: "divider" } });
        return;
    }
  };
  place(root, page.x, page.y, rootW, rootH, page);
  return { dpi, widthDots, heightDots, items, warnings };
}

// ---------------------------------------------------------------------------
// ZPL II emission (zpl.rs)
// ---------------------------------------------------------------------------

function escapeFieldData(text: string, inFieldBlock: boolean): { fh: boolean; data: string } {
  const fh = /[\^~_]/.test(text);
  let data = "";
  for (const c of text) {
    if (fh && c === "^") data += "_5E";
    else if (fh && c === "~") data += "_7E";
    else if (fh && c === "_") data += "_5F";
    else if (inFieldBlock && c === "\\") data += "\\\\";
    else if (/[\u0000-\u001f\u007f]/.test(c)) continue;
    else data += c;
  }
  return { fh, data };
}

export function renderZpl(layout: LabelLayout): { zpl: string; fieldCount: number; barcodeCount: number } {
  const out: string[] = ["^XA", "^CI28", `^PW${layout.widthDots}`, `^LL${layout.heightDots}`, "^LH0,0", "^PON"];
  let fieldCount = 0;
  let barcodeCount = 0;
  for (const { rect: r, node } of layout.items) {
    const x = Math.max(0, r.x);
    const y = Math.max(0, r.y);
    switch (node.kind) {
      case "box":
        if (node.borderDots > 0 && r.width > 0 && r.height > 0) out.push(`^FO${x},${y}^GB${r.width},${r.height},${Math.min(node.borderDots, r.width, r.height)},B,0^FS`);
        break;
      case "divider":
        if (r.width > 0 && r.height > 0) out.push(`^FO${x},${y}^GB${r.width},${r.height},${Math.min(r.width, r.height)},B,0^FS`);
        break;
      case "text":
        node.lines.forEach((line, i) => {
          if (!line) return;
          const block = node.align !== "left" && r.width > 0;
          const { fh, data } = escapeFieldData(line, block);
          let cmd = `^FO${x},${Math.max(0, r.y + i * node.lineHeight)}^A0N,${node.fontHeight},${node.fontWidth}`;
          if (block) cmd += `^FB${r.width},1,0,${node.align === "center" ? "C" : "R"},0`;
          if (fh) cmd += "^FH";
          out.push(`${cmd}^FD${data}^FS`);
          fieldCount++;
        });
        break;
      case "barcode128": {
        out.push(`^FO${x},${y}^BY${node.moduleWidth},3,${node.barHeight}^BCN,${node.barHeight},N,N,N,N^FD${node.fieldData}^FS`);
        fieldCount++;
        barcodeCount++;
        if (node.showText) {
          const { fh, data } = escapeFieldData(node.humanReadable, true);
          out.push(
            `^FO${x},${Math.max(0, r.y + node.barHeight + node.textGap)}^A0N,${node.textHeight},${node.textHeight}^FB${r.width},1,0,C,0${fh ? "^FH" : ""}^FD${data}^FS`,
          );
          fieldCount++;
        }
        break;
      }
      case "qr_code": {
        const { fh, data } = escapeFieldData(node.data, false);
        out.push(`^FO${x},${y}^BQN,2,${node.magnification}${fh ? "^FH" : ""}^FDMA,${data}^FS`);
        fieldCount++;
        barcodeCount++;
        break;
      }
    }
  }
  out.push("^XZ");
  return { zpl: `${out.join("\n")}\n`, fieldCount, barcodeCount };
}

// ---------------------------------------------------------------------------
// SVG preview (svg.rs). Code 128 bars are real (scannable) symbols; QR is a placeholder.
// ---------------------------------------------------------------------------

const FONT_STACK = "'Arial Narrow','Helvetica Neue',Helvetica,Arial,sans-serif";

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

export function renderSvg(layout: LabelLayout, widthIn: number, heightIn: number): string {
  const { widthDots: w, heightDots: h } = layout;
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${widthIn}in" height="${heightIn}in" viewBox="0 0 ${w} ${h}" data-dpi="${layout.dpi}" shape-rendering="crispEdges">`,
    `  <rect x="0" y="0" width="${w}" height="${h}" fill="#ffffff" stroke="#b0b0b0" stroke-width="1"/>`,
  ];
  for (const { path, rect: r, node } of layout.items) {
    const p = xmlEscape(path);
    switch (node.kind) {
      case "box":
        if (node.borderDots > 0) {
          const t = node.borderDots;
          out.push(
            `  <rect data-node="${p}" data-kind="box" x="${r.x + t / 2}" y="${r.y + t / 2}" width="${Math.max(0, r.width - t)}" height="${Math.max(0, r.height - t)}" fill="none" stroke="#000000" stroke-width="${t}"/>`,
          );
        }
        break;
      case "divider":
        out.push(`  <rect data-node="${p}" data-kind="divider" x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" fill="#000000"/>`);
        break;
      case "text": {
        const [anchor, x] = node.align === "center" ? ["middle", r.x + r.width / 2] : node.align === "right" ? ["end", r.x + r.width] : ["start", r.x];
        out.push(
          `  <g data-node="${p}" data-kind="text" font-family="${FONT_STACK}" font-size="${node.fontHeight}" font-weight="${node.bold ? 800 : 600}" fill="#000000" text-anchor="${anchor}">`,
        );
        node.lines.forEach((line, i) => {
          if (!line) return;
          const baseline = r.y + i * node.lineHeight + node.fontHeight * 0.8;
          out.push(`    <text x="${x}" y="${baseline}" textLength="${Math.max(1, node.lineWidths[i] ?? 0)}" lengthAdjust="spacingAndGlyphs">${xmlEscape(line)}</text>`);
        });
        out.push("  </g>");
        break;
      }
      case "barcode128": {
        out.push(`  <g data-node="${p}" data-kind="barcode128" data-gs1="${node.gs1}" data-modules="${node.modules}" data-placeholder="false" fill="#000000">`);
        let x = Math.max(0, r.x);
        code128Bars(node.values).forEach((mods, i) => {
          const width = mods * node.moduleWidth;
          if (i % 2 === 0) out.push(`    <rect x="${x}" y="${r.y}" width="${width}" height="${node.barHeight}"/>`);
          x += width;
        });
        if (node.showText) {
          out.push(
            `    <text x="${r.x + r.width / 2}" y="${r.y + node.barHeight + node.textGap + node.textHeight * 0.8}" font-family="${FONT_STACK}" font-size="${node.textHeight}" font-weight="600" text-anchor="middle">${xmlEscape(node.humanReadable)}</text>`,
          );
        }
        out.push("  </g>");
        break;
      }
      case "qr_code": {
        out.push(`  <g data-node="${p}" data-kind="qr_code" data-modules="${node.modules}" data-placeholder="true" fill="#000000">`);
        const m = node.modules;
        const mag = node.magnification;
        const seed = fnv1a(node.data);
        const finder = (mx: number, my: number): boolean | null => {
          for (const [cx, cy] of [
            [0, 0],
            [m - 7, 0],
            [0, m - 7],
          ] as const) {
            if (mx >= cx && mx < cx + 7 && my >= cy && my < cy + 7) {
              const dx = mx - cx;
              const dy = my - cy;
              return dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4);
            }
          }
          return null;
        };
        for (let my = 0; my < m; my++) {
          for (let mx = 0; mx < m; mx++) {
            const dark = finder(mx, my) ?? ((Math.imul(seed ^ Math.imul(mx + 1, 0x9e3779b1) ^ Math.imul(my + 1, 0x85ebca6b), 0xc2b2ae35) >>> 29) & 1) === 1;
            if (dark) out.push(`    <rect x="${Math.max(0, r.x) + mx * mag}" y="${Math.max(0, r.y) + my * mag}" width="${mag}" height="${mag}"/>`);
          }
        }
        out.push("  </g>");
        break;
      }
    }
  }
  out.push("</svg>");
  return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Compiler interface: WASM (label-dsl-wasm) when registered, pure TS otherwise
// ---------------------------------------------------------------------------

/** The wasm-bindgen exports of `agent/crates/label-dsl-wasm`. */
export interface WasmLabelCompiler {
  /** Returns JSON `{ zpl, width_dots, height_dots, field_count, barcode_count, warnings }`. */
  compile_dsl_to_zpl(dslJson: string, varsJson: string): string;
  compile_dsl_to_svg(dslJson: string, varsJson: string): string;
}

let wasmCompiler: WasmLabelCompiler | null = null;

/** Injects (or with `null`, removes) the WASM build of the Rust compiler. */
export function registerWasmCompiler(compiler: WasmLabelCompiler | null): void {
  wasmCompiler = compiler;
}

export function activeLabelEngine(): "wasm" | "ts" {
  return wasmCompiler ? "wasm" : "ts";
}

/**
 * Dynamically imports a wasm-pack `--target web` bundle (e.g. `/wasm/label_dsl_wasm.js`), runs its
 * default `init()` and registers it. Resolves `false` (TS fallback stays active) on any failure.
 */
export async function loadWasmCompiler(moduleUrl: string): Promise<boolean> {
  try {
    let mod: Partial<WasmLabelCompiler> & { default?: (arg?: unknown) => Promise<unknown> };
    let wasmUrl: URL | undefined;
    if (typeof window !== "undefined" && typeof Blob !== "undefined" && typeof URL.createObjectURL === "function" && moduleUrl.startsWith("/")) {
      const resolved = new URL(moduleUrl, window.location.href);
      const res = await fetch(resolved);
      if (!res.ok) return false;
      const code = await res.text();
      const blobUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
      try {
        mod = (await import(/* @vite-ignore */ blobUrl)) as typeof mod;
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
      wasmUrl = new URL("label_dsl_wasm_bg.wasm", resolved);
    } else {
      mod = (await import(/* @vite-ignore */ moduleUrl)) as typeof mod;
    }
    if (typeof mod.default === "function") {
      await (wasmUrl ? mod.default({ module_or_path: wasmUrl }) : mod.default());
    }
    if (typeof mod.compile_dsl_to_zpl !== "function" || typeof mod.compile_dsl_to_svg !== "function") return false;
    registerWasmCompiler(mod as WasmLabelCompiler);
    return true;
  } catch {
    return false;
  }
}

function compileWithWasm(wasm: WasmLabelCompiler, doc: LabelDocument, vars: Variables): CompiledLabelDsl {
  const dsl = JSON.stringify(doc);
  const v = JSON.stringify(vars);
  try {
    const raw = JSON.parse(wasm.compile_dsl_to_zpl(dsl, v)) as Record<string, unknown>;
    const svg = wasm.compile_dsl_to_svg(dsl, v);
    const warnings = Array.isArray(raw.warnings)
      ? raw.warnings.map((w): LabelWarning => (isRecord(w) ? { code: String(w.code ?? "WARNING"), path: String(w.path ?? ""), message: String(w.message ?? "") } : { code: "WARNING", path: "", message: String(w) }))
      : [];
    return {
      svg,
      zpl: String(raw.zpl ?? ""),
      widthDots: Number(raw.width_dots ?? 0),
      heightDots: Number(raw.height_dots ?? 0),
      fieldCount: Number(raw.field_count ?? 0),
      barcodeCount: Number(raw.barcode_count ?? 0),
      warnings,
      engine: "wasm",
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/check digit/i.test(message)) throw new LabelDslError("INVALID_GS1_CHECK_DIGIT", message);
    if (/missing variable/i.test(message)) throw new LabelDslError("MISSING_VARIABLE", message);
    throw new LabelDslError("WASM_ERROR", message);
  }
}

/**
 * Compiles a label document to an SVG preview and native ZPL II. `vars` override
 * `doc.variables`. Throws {@link LabelDslError} for invalid documents, missing variables,
 * or invalid barcode / GS1 data (a compliance label never prints with a wrong check digit).
 */
export function compileLabelDsl(doc: LabelDocument, vars: Variables = {}): CompiledLabelDsl {
  if (wasmCompiler) return compileWithWasm(wasmCompiler, doc, vars);
  const layout = layoutLabel(doc, vars);
  const { zpl, fieldCount, barcodeCount } = renderZpl(layout);
  return {
    svg: renderSvg(layout, doc.width_in ?? 4, doc.height_in ?? 6),
    zpl,
    widthDots: layout.widthDots,
    heightDots: layout.heightDots,
    fieldCount,
    barcodeCount,
    warnings: layout.warnings,
    engine: "ts",
  };
}

// ---------------------------------------------------------------------------
// DPI conversion
// ---------------------------------------------------------------------------

/** Retargets a document to `dpi`, rescaling explicit barcode X-dimensions so bars keep their physical width. */
export function withDpi(doc: LabelDocument, dpi: Dpi): LabelDocument {
  const from: Dpi = doc.dpi ?? 203;
  if (from === dpi) return doc;
  const scale = (n: LabelNode): LabelNode => {
    if (n.type === "box") return { ...n, children: n.children?.map(scale) };
    if (n.type === "barcode128" && n.module_width_dots !== undefined) {
      return { ...n, module_width_dots: Math.min(10, Math.max(1, Math.round((n.module_width_dots * dpi) / from))) };
    }
    return n;
  };
  return { ...doc, dpi, root: scale(doc.root) };
}

// ---------------------------------------------------------------------------
// Built-in retail compliance presets
// ---------------------------------------------------------------------------

export type PresetId = "walmart_carton" | "target_pallet" | "amazon_fba";
export type ComplianceStandard = "retail_gs1_sscc18" | "amazon_fba" | "shipping_4x6" | "internal_sku";

export interface CompliancePreset {
  id: PresetId;
  retailer: string;
  title: string;
  standard: ComplianceStandard;
  blurb: string;
}

export const COMPLIANCE_PRESETS: readonly CompliancePreset[] = [
  { id: "walmart_carton", retailer: "Walmart", title: "Walmart EDI-856 GS1-128 Carton (4×6)", standard: "retail_gs1_sscc18", blurb: "Zones A–I · (420) postal + SSCC-18 · PO / Dept / Type" },
  { id: "target_pallet", retailer: "Target", title: "Target DC SSCC-18 Pallet (4×6)", standard: "retail_gs1_sscc18", blurb: "Pallet n of m · DPCI · DC number · pallet SSCC-18" },
  { id: "amazon_fba", retailer: "Amazon", title: "Amazon FBA Box Label (4×6)", standard: "amazon_fba", blurb: "FBA box ID Code 128 · single-SKU qty · shipment QR" },
];

/** Sample SSCC-18s with real Mod-10 check digits (GS1 company prefix 0614141). */
export const SAMPLE_SSCC = {
  walmart: makeSscc18("00614141000004471"),
  target: makeSscc18("10614141000009021"),
  amazon: makeSscc18("00614141000015530"),
} as const;

/** The live variables the Studio exposes as inputs on every preset. */
export const CORE_VARIABLES = ["sscc18", "po_number", "ship_to", "sku", "qty"] as const;

const t = (content: string, font_pt: number, extra: Partial<Omit<TextNode, "type" | "content" | "font_pt">> = {}): TextNode => ({ type: "text", content, font_pt, ...extra });
const line = (content: string, font_pt: number, bold = false): TextNode => t(content, font_pt, { max_lines: 1, ...(bold ? { bold: true } : {}) });
const rule = (thickness_pt = 1.5): DividerNode => ({ type: "divider", thickness_pt });
const zone = (children: LabelNode[], extra: Partial<Omit<BoxNode, "type" | "children">> = {}): BoxNode => ({ type: "box", direction: "column", padding_in: 0.06, gap_in: 0.025, ...extra, children });
const row = (height_in: number, children: LabelNode[]): BoxNode => ({ type: "box", direction: "row", height_in, children });
const shipFrom = (): BoxNode =>
  zone([t("SHIP FROM", 6, { bold: true }), line("{{ship_from_name}}", 8), line("{{ship_from_address}}", 8), line("{{ship_from_city_state_zip}}", 8)], { width_in: 1.45 });
const shipTo = (): BoxNode =>
  zone([t("SHIP TO", 6, { bold: true }), line("{{ship_to}}", 12, true), line("{{ship_to_address}}", 10), line("{{ship_to_city_state_zip}}", 10)], { grow: 1 });
const carrier = (): BoxNode =>
  zone([t("CARRIER", 6, { bold: true }), line("{{carrier}}", 11, true), line("PRO: {{pro_number}}", 8), line("B/L: {{bol_number}}", 8)], { width_in: 1.7 });
const postal = (moduleWidth: number): BoxNode =>
  zone(
    [
      t("SHIP TO POSTAL CODE", 6, { bold: true }),
      t("(420) {{ship_to_postal}}", 10),
      { type: "barcode128", data: "(420){{ship_to_postal}}", height_in: 0.5, module_width_dots: moduleWidth, show_text: false, gs1: true },
    ],
    { grow: 1, align: "center" },
  );
const ssccZone = (heading: string, moduleWidth: number): BoxNode =>
  zone(
    [t(heading, 7, { bold: true, align: "center" }), { type: "barcode128", data: "(00){{sscc18}}", height_in: 1.25, module_width_dots: moduleWidth, show_text: true, gs1: true }],
    { grow: 1, align: "center", justify: "center", gap_in: 0.05 },
  );

const SHIP_FROM_VARS = { ship_from_name: "ACME SUPPLY CO", ship_from_address: "1200 INDUSTRIAL PKWY", ship_from_city_state_zip: "MEMPHIS, TN 38118" };

function walmartCarton(dpi: Dpi): LabelDocument {
  const [postalMw, ssccMw] = dpi === 203 ? [3, 4] : [4, 6];
  return {
    width_in: 4,
    height_in: 6,
    dpi,
    padding_in: 0.1,
    variables: {
      ...SHIP_FROM_VARS,
      ship_to: "WALMART DC 6094",
      ship_to_address: "5000 DISTRIBUTION WAY",
      ship_to_city_state_zip: "BENTONVILLE, AR 72716",
      ship_to_postal: "72716",
      carrier: "ACME FREIGHT",
      pro_number: "4471002219",
      bol_number: "BOL00044710",
      po_number: "4500123456",
      department: "0092",
      po_type: "0033",
      sku: "000787420",
      carton_number: "1",
      carton_count: "12",
      qty: "24",
      store_number: "0042",
      dc_number: "6094",
      sscc18: SAMPLE_SSCC.walmart,
    },
    root: {
      type: "box",
      direction: "column",
      border_pt: 1.5,
      children: [
        row(0.95, [shipFrom(), rule(), shipTo()]),
        rule(),
        row(1.0, [postal(postalMw), rule(), carrier()]),
        rule(),
        row(0.85, [
          zone([line("PO: {{po_number}}", 13, true), line("DEPT: {{department}}   TYPE: {{po_type}}", 9), line("WMIT: {{sku}}", 9)], { grow: 1 }),
          rule(),
          zone([t("CARTON", 6, { bold: true }), line("{{carton_number}} OF {{carton_count}}", 14, true), line("QTY: {{qty}}", 9)], { width_in: 1.3, align: "center" }),
        ]),
        rule(),
        row(0.85, [
          zone([t("STORE NUMBER", 6, { bold: true }), line("{{store_number}}", 30, true)], { grow: 1 }),
          rule(),
          zone([t("DISTRIBUTION CENTER", 6, { bold: true }), line("{{dc_number}}", 22, true)], { width_in: 1.7 }),
        ]),
        rule(),
        ssccZone("SSCC-18", ssccMw),
      ],
    },
  };
}

function targetPallet(dpi: Dpi): LabelDocument {
  const [postalMw, ssccMw] = dpi === 203 ? [3, 4] : [4, 6];
  return {
    width_in: 4,
    height_in: 6,
    dpi,
    padding_in: 0.1,
    variables: {
      ...SHIP_FROM_VARS,
      ship_to: "TARGET DC T-3809",
      ship_to_address: "1000 LOGISTICS BLVD",
      ship_to_city_state_zip: "DENTON, TX 76207",
      ship_to_postal: "76207",
      carrier: "ACME FREIGHT LTL",
      pro_number: "7710032184",
      bol_number: "BOL00077102",
      po_number: "0039821177",
      department: "068",
      sku: "068-04-1188",
      pallet_number: "3",
      pallet_count: "8",
      qty: "48",
      dc_number: "3809",
      sscc18: SAMPLE_SSCC.target,
    },
    root: {
      type: "box",
      direction: "column",
      border_pt: 1.5,
      children: [
        row(0.95, [shipFrom(), rule(), shipTo()]),
        rule(),
        row(1.0, [postal(postalMw), rule(), carrier()]),
        rule(),
        row(0.9, [
          zone([line("PO: {{po_number}}", 13, true), line("DEPT: {{department}}", 9), line("DPCI: {{sku}}", 11, true)], { grow: 1 }),
          rule(),
          zone([t("PALLET", 6, { bold: true }), line("{{pallet_number}} OF {{pallet_count}}", 16, true), line("CARTONS: {{qty}}", 9)], { width_in: 1.4, align: "center" }),
        ]),
        rule(),
        zone([t("TARGET DISTRIBUTION CENTER", 6, { bold: true }), t("T-{{dc_number}}", 26, { bold: true, align: "center", max_lines: 1 })], { height_in: 0.75 }),
        rule(),
        ssccZone("PALLET SSCC-18", ssccMw),
      ],
    },
  };
}

function amazonFba(dpi: Dpi): LabelDocument {
  return {
    width_in: 4,
    height_in: 6,
    dpi,
    padding_in: 0.1,
    variables: {
      ...SHIP_FROM_VARS,
      ship_to: "AMAZON.COM - FTW1",
      ship_to_address: "33333 LBJ FWY",
      ship_to_city_state_zip: "DALLAS, TX 75241",
      shipment_name: "FBA STA (12/08/2026 10:14)-FTW1",
      shipment_id: "FBA15K7XJ2Q1",
      fba_box_id: "FBA15K7XJ2Q1U000001",
      po_number: "7HX29PQ1",
      sku: "ACME-WIDGET-BLU",
      qty: "24",
      box_number: "1",
      box_count: "6",
      weight_lb: "18.4",
      sscc18: SAMPLE_SSCC.amazon,
    },
    root: {
      type: "box",
      direction: "column",
      border_pt: 1.5,
      children: [
        {
          type: "box",
          direction: "row",
          height_in: 0.62,
          align: "center",
          children: [
            zone([t("FBA", 30, { bold: true })], { width_in: 1.05, align: "center" }),
            rule(),
            zone([line("{{shipment_name}}", 8, true), line("SHIPMENT: {{shipment_id}}   PO: {{po_number}}", 8)], { grow: 1 }),
          ],
        },
        rule(),
        row(1.05, [shipFrom(), rule(), shipTo()]),
        rule(),
        zone([t("FBA BOX ID", 7, { bold: true, align: "center" }), { type: "barcode128", data: "{{fba_box_id}}", height_in: 1.0, show_text: true }], { align: "center", gap_in: 0.04 }),
        rule(),
        row(0.95, [
          zone([t("SINGLE SKU", 6, { bold: true }), line("{{sku}}", 14, true), line("QTY: {{qty}}", 11, true)], { grow: 1 }),
          rule(),
          zone([t("BOX", 6, { bold: true }), line("{{box_number}} OF {{box_count}}", 16, true), line("{{weight_lb}} LB", 9)], { width_in: 1.3, align: "center" }),
        ]),
        rule(),
        {
          type: "box",
          direction: "row",
          grow: 1,
          align: "center",
          padding_in: 0.06,
          gap_in: 0.1,
          children: [
            zone(
              [
                t("PLEASE LEAVE THIS LABEL UNCOVERED", 9, { bold: true }),
                line("SSCC (00) {{sscc18}}", 8),
                t("Scan the box ID at the FC dock. Do not cover with tape or shrink-wrap.", 7),
              ],
              { grow: 1, padding_in: 0 },
            ),
            { type: "qr_code", data: "{{shipment_id}}|{{fba_box_id}}|{{sku}}|{{qty}}", magnification: dpi === 203 ? 3 : 4 },
          ],
        },
      ],
    },
  };
}

/** Builds a preset document for `dpi`. Every field is a `{{variable}}` with a valid sample default. */
export function buildPreset(id: PresetId, dpi: Dpi = 203): LabelDocument {
  switch (id) {
    case "walmart_carton":
      return walmartCarton(dpi);
    case "target_pallet":
      return targetPallet(dpi);
    case "amazon_fba":
      return amazonFba(dpi);
  }
}

// ---------------------------------------------------------------------------
// Offline "routing guide → DSL" synthesizer (fallback for POST /v1/studio/generate)
// ---------------------------------------------------------------------------

export interface LocalGenerateResult {
  document: LabelDocument;
  standard: ComplianceStandard;
  presetId: PresetId;
  warnings: string[];
  source: "local";
}

/** Deterministic prompt → preset + variables, used when the Control Plane is unreachable. */
export function synthesizeLabelFromPrompt(prompt: string, opts: { standard?: ComplianceStandard; dpi?: Dpi; retailer?: string } = {}): LocalGenerateResult {
  const text = prompt;
  const warnings: string[] = [];
  // A retailer named in the prompt wins over the UI's selected retailer / standard.
  const named = (s: string): PresetId | null =>
    /amazon|\bfba\b/i.test(s) ? "amazon_fba" : /target/i.test(s) ? "target_pallet" : /walmart/i.test(s) ? "walmart_carton" : null;
  let presetId: PresetId;
  const fromPrompt = named(prompt);
  const fromOpts = named(opts.retailer ?? "") ?? (opts.standard === "amazon_fba" ? "amazon_fba" : null);
  if (fromPrompt) presetId = fromPrompt;
  else if (fromOpts) presetId = fromOpts;
  else {
    presetId = /pallet/i.test(text) ? "target_pallet" : "walmart_carton";
    if (opts.standard === "shipping_4x6" || opts.standard === "internal_sku") warnings.push(`No offline template for ${opts.standard}; generated a GS1 logistic label instead.`);
    else warnings.push("No retailer recognized in the prompt; generated a GS1 logistic carton label.");
  }
  const doc = buildPreset(presetId, opts.dpi ?? 203);
  const vars = { ...doc.variables };
  const set = (key: string, value: string | undefined) => {
    if (value !== undefined && key in vars) vars[key] = value;
  };

  const dc = text.match(/\bDC\s*#?\s*[-:]?\s*T?-?(\d{3,5})\b/i)?.[1];
  if (dc) {
    set("dc_number", dc);
    if (presetId === "walmart_carton") set("ship_to", `WALMART DC ${dc}`);
    if (presetId === "target_pallet") set("ship_to", `TARGET DC T-${dc}`);
  }
  set("po_number", text.match(/\bPO\s*(?:#|number|no\.?)?\s*[:\-]?\s*([A-Z0-9]{6,12})\b/i)?.[1]?.toUpperCase());
  set("department", text.match(/\bdept\.?\s*(?:#|number)?\s*[:\-]?\s*(\d{1,4})\b/i)?.[1]);
  set("store_number", text.match(/\bstore\s*#?\s*[:\-]?\s*(\d{1,5})\b/i)?.[1]?.padStart(4, "0"));
  const ofMatch = text.match(/\b(?:carton|box|pallet)\s*(\d{1,3})\s*of\s*(\d{1,3})\b/i);
  if (ofMatch) {
    for (const [n, c] of [
      ["carton_number", "carton_count"],
      ["pallet_number", "pallet_count"],
      ["box_number", "box_count"],
    ] as const) {
      set(n, ofMatch[1]);
      set(c, ofMatch[2]);
    }
  }
  const sscc = text.match(/\b(\d{17,18})\b/)?.[1];
  if (sscc) {
    const fixed = sscc.length === 17 ? makeSscc18(sscc) : sscc;
    if (fixed !== sscc) warnings.push(`Appended GS1 check digit to SSCC body ${sscc} → ${fixed}.`);
    else if (computeGs1CheckDigit(sscc.slice(0, 17)) !== Number(sscc[17])) warnings.push(`SSCC ${sscc} in the prompt has an invalid check digit; kept the valid sample.`);
    if (fixed.length === 18 && computeGs1CheckDigit(fixed.slice(0, 17)) === Number(fixed[17])) set("sscc18", fixed);
  }
  const standard: ComplianceStandard = presetId === "amazon_fba" ? "amazon_fba" : "retail_gs1_sscc18";
  return { document: { ...doc, variables: vars }, standard, presetId, warnings, source: "local" };
}
