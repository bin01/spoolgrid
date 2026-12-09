import { computeGs1CheckDigit, validateZpl } from "@spoolgrid/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CODE128_PATTERNS,
  COMPLIANCE_PRESETS,
  CORE_VARIABLES,
  LabelDslError,
  SAMPLE_SSCC,
  activeLabelEngine,
  buildPreset,
  code128Bars,
  compileLabelDsl,
  encodeCode128,
  formatSscc18,
  gs1Checks,
  layoutLabel,
  makeSscc18,
  parseGs1ElementString,
  parseLabelDocument,
  referencedVariables,
  registerWasmCompiler,
  substituteVariables,
  synthesizeLabelFromPrompt,
  withDpi,
  type LabelDocument,
} from "./labelDsl";

const tokens = (s: string, fnc1 = false) => [...(fnc1 ? [{ fnc1: true as const }] : []), ...Array.from(s, (c) => ({ char: c.charCodeAt(0) }))];

const simpleDoc = (over: Partial<LabelDocument> = {}): LabelDocument => ({
  width_in: 4,
  height_in: 6,
  dpi: 203,
  padding_in: 0.1,
  variables: { po: "PO-DEFAULT", sscc: SAMPLE_SSCC.walmart },
  root: {
    type: "box",
    direction: "column",
    gap_in: 0.1,
    children: [
      { type: "text", content: "PO {{po}}", font_pt: 14, bold: true },
      { type: "divider" },
      { type: "box", grow: 1, align: "center", children: [{ type: "barcode128", data: "(00){{sscc}}", gs1: true, module_width_dots: 4, height_in: 1 }] },
    ],
  },
  ...over,
});

afterEach(() => registerWasmCompiler(null));

describe("built-in compliance presets", () => {
  it("ships Walmart, Target and Amazon 4×6 presets", () => {
    expect(COMPLIANCE_PRESETS.map((p) => p.title)).toEqual([
      "Walmart EDI-856 GS1-128 Carton (4×6)",
      "Target DC SSCC-18 Pallet (4×6)",
      "Amazon FBA Box Label (4×6)",
    ]);
  });

  it("uses real GS1 Mod-10 check digits for every sample SSCC", () => {
    for (const sscc of Object.values(SAMPLE_SSCC)) {
      expect(sscc).toMatch(/^\d{18}$/);
      expect(Number(sscc[17])).toBe(computeGs1CheckDigit(sscc.slice(0, 17)));
    }
    // GS1 General Specifications worked example.
    expect(makeSscc18("10614141123456789")).toBe("106141411234567897");
    expect(formatSscc18("106141411234567897")).toBe("(00) 1 0614141 123456789 7");
  });

  for (const preset of COMPLIANCE_PRESETS) {
    for (const dpi of [203, 300] as const) {
      it(`${preset.id} @ ${dpi} DPI compiles to valid ZPL with no layout warnings`, () => {
        const doc = buildPreset(preset.id, dpi);
        expect(parseLabelDocument(JSON.stringify(doc)).ok).toBe(true);
        const out = compileLabelDsl(doc);
        expect(out.engine).toBe("ts");
        expect(out.widthDots).toBe(dpi === 203 ? 812 : 1200);
        expect(out.heightDots).toBe(dpi === 203 ? 1218 : 1800);
        expect(out.barcodeCount).toBe(2);
        expect(out.warnings).toEqual([]);

        const validation = validateZpl(out.zpl);
        expect(validation.valid).toBe(true);
        expect(validation.issues.filter((i) => i.severity === "error")).toEqual([]);
        expect(validation.field_count).toBe(out.fieldCount);
        // validateZpl counts every ^B* command, so ^BY + ^BC per Code 128 symbol.
        expect(validation.barcode_count).toBeGreaterThanOrEqual(out.barcodeCount);
        expect(validation.detected_dpi_hint).toBe(dpi);
      });
    }
  }

  it("references every core Studio variable (except SSCC on Amazon, which prints it as text)", () => {
    for (const p of COMPLIANCE_PRESETS) {
      const vars = referencedVariables(buildPreset(p.id));
      for (const v of CORE_VARIABLES) expect(vars, `${p.id} → ${v}`).toContain(v);
      for (const v of vars) expect(buildPreset(p.id).variables?.[v], `${p.id} default for ${v}`).toBeTypeOf("string");
    }
  });

  it("encodes the SSCC as GS1-128 with FNC1 and widens bars at 300 DPI", () => {
    const zpl203 = compileLabelDsl(buildPreset("walmart_carton", 203)).zpl;
    const zpl300 = compileLabelDsl(buildPreset("walmart_carton", 300)).zpl;
    expect(zpl203).toContain(`^BY4,3,254^BCN,254,N,N,N,N^FD>;>800${SAMPLE_SSCC.walmart}^FS`);
    expect(zpl300).toContain(`^BY6,3,375^BCN,375,N,N,N,N^FD>;>800${SAMPLE_SSCC.walmart}^FS`);
    expect(validateZpl(zpl203).gs1_identifiers).toContain(`(00)${SAMPLE_SSCC.walmart}`);
  });
});

describe("{{var}} substitution", () => {
  it("overrides beat defaults and whitespace is ignored", () => {
    expect(substituteVariables("PO {{po}} / STORE {{ store }}", { po: "DEFAULT", store: "0042" }, { po: "PO-991" })).toBe("PO PO-991 / STORE 0042");
    expect(substituteVariables("plain {text}")).toBe("plain {text}");
  });

  it("rejects missing and unterminated variables instead of printing blanks", () => {
    expect(() => substituteVariables("{{nope}}")).toThrow(expect.objectContaining({ code: "MISSING_VARIABLE" }));
    expect(() => substituteVariables("oops {{nope")).toThrow(expect.objectContaining({ code: "UNTERMINATED_VARIABLE" }));
  });

  it("applies compile-time vars to text and barcodes", () => {
    const sscc = makeSscc18("00614141000009999");
    const out = compileLabelDsl(simpleDoc(), { po: "PO-4471", sscc });
    expect(out.zpl).toContain("^FDPO PO-4471^FS");
    expect(out.zpl).toContain(`>;>800${sscc}`);
    expect(out.svg).toContain(">PO PO-4471</text>");
    expect(out.svg).toContain(`(00)${sscc}`);
    expect(compileLabelDsl(simpleDoc()).zpl).toContain("^FDPO PO-DEFAULT^FS");
  });

  it("lists referenced variables in first-use order", () => {
    expect(referencedVariables(simpleDoc())).toEqual(["po", "sscc"]);
  });
});

describe("GS1-128 validation", () => {
  it("parses bracketed and bare element strings", () => {
    expect(parseGs1ElementString("(00)106141411234567897")).toEqual([{ ai: "00", value: "106141411234567897" }]);
    expect(parseGs1ElementString("00106141411234567897")).toEqual([{ ai: "00", value: "106141411234567897" }]);
    expect(parseGs1ElementString("(01)10614141000415(10)LOT42")).toHaveLength(2);
    for (const bad of ["", "(00", "(0)123", "(00)", "123456", "(ab)123"]) expect(() => parseGs1ElementString(bad), bad).toThrow(LabelDslError);
  });

  it("refuses to compile an SSCC-18 with a bad check digit", () => {
    const wrong = `${SAMPLE_SSCC.walmart.slice(0, 17)}${(Number(SAMPLE_SSCC.walmart[17]) + 1) % 10}`;
    expect(() => compileLabelDsl(simpleDoc(), { sscc: wrong })).toThrow(expect.objectContaining({ code: "INVALID_GS1_CHECK_DIGIT" }));
    expect(() => compileLabelDsl(simpleDoc(), { sscc: "12345" })).toThrow(expect.objectContaining({ code: "INVALID_GS1" }));
  });

  it("reports check-digit diagnostics without throwing", () => {
    const ok = gs1Checks(buildPreset("walmart_carton"));
    expect(ok.map((c) => [c.ai, c.ok])).toEqual([
      ["420", true],
      ["00", true],
    ]);
    const bad = gs1Checks(simpleDoc(), { sscc: "106141411234567890" });
    expect(bad).toEqual([expect.objectContaining({ kind: "SSCC-18", ok: false, expected: 7, actual: 0 })]);
    expect(gs1Checks(simpleDoc(), { sscc: "1" })[0]).toMatchObject({ ok: false, error: expect.stringContaining("18 digits") });
  });

  it("plans Code 128 subsets exactly like the Rust encoder", () => {
    expect(encodeCode128(tokens("00106141411234567897", true))).toMatchObject({ fieldData: ">;>800106141411234567897", symbolCount: 12, modules: 13 * 11 + 13 });
    expect(encodeCode128(tokens("PO-4471")).fieldData).toBe(">:PO->54471");
    expect(encodeCode128(tokens("A12345")).fieldData).toBe(">:A1>52345");
    expect(encodeCode128(tokens("12345")).fieldData).toBe(">;1234>65");
    expect(encodeCode128(tokens("a>b^c~d")).fieldData).toBe(">:a>0b><c>=d");
    expect(() => encodeCode128([])).toThrow(LabelDslError);
  });

  it("draws real Code 128 symbols (11-module symbols, 13-module stop, valid Mod-103 check)", () => {
    expect(CODE128_PATTERNS).toHaveLength(107);
    expect(new Set(CODE128_PATTERNS).size).toBe(107);
    CODE128_PATTERNS.forEach((p, v) => expect([...p].reduce((s, d) => s + Number(d), 0), `value ${v}`).toBe(v === 106 ? 13 : 11));
    const enc = encodeCode128(tokens("PO-4471"));
    const bars = code128Bars(enc.values);
    expect(bars.reduce((a, b) => a + b, 0)).toBe(enc.modules);
    // "PJJ123C" in subset B: 104 + 1·48 + 2·42 + 3·42 + 4·17 + 5·18 + 6·19 + 7·35 = 879 ≡ 55 (mod 103).
    const ex = encodeCode128(tokens("PJJ123C"));
    expect(ex.fieldData).toBe(">:PJJ123C");
    expect(ex.values).toEqual([104, 48, 42, 42, 17, 18, 19, 35]);
    const exBars = code128Bars(ex.values);
    expect(exBars.slice(-7 - 6, -7).join("")).toBe(CODE128_PATTERNS[55]);
    expect(exBars.slice(0, 6).join("")).toBe("211214"); // Start B
  });
});

describe("SVG + ZPL output", () => {
  it("renders a dimensionally exact SVG", () => {
    const out = compileLabelDsl(simpleDoc());
    expect(out.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="4in" height="6in" viewBox="0 0 812 1218" data-dpi="203"')).toBe(true);
    expect(out.svg).toContain('data-kind="barcode128" data-gs1="true"');
    expect(out.svg.trim().endsWith("</svg>")).toBe(true);
    expect(compileLabelDsl(withDpi(simpleDoc(), 300)).svg).toContain('viewBox="0 0 1200 1800" data-dpi="300"');
  });

  it("emits a complete ^XA…^XZ format with explicit origin and UTF-8", () => {
    const { zpl, fieldCount, barcodeCount } = compileLabelDsl(simpleDoc());
    const lines = zpl.trim().split("\n");
    expect(lines.slice(0, 6)).toEqual(["^XA", "^CI28", "^PW812", "^LL1218", "^LH0,0", "^PON"]);
    expect(lines.at(-1)).toBe("^XZ");
    expect(fieldCount).toBe(3); // text + bars + human-readable
    expect(barcodeCount).toBe(1);
    expect(validateZpl(zpl).valid).toBe(true);
  });

  it("escapes ZPL control characters in field data", () => {
    const doc = simpleDoc({ root: { type: "box", children: [{ type: "text", content: "A^B~C_D" }, { type: "qr_code", data: "x^y" }] } });
    const { zpl } = compileLabelDsl(doc);
    expect(zpl).toContain("^FH^FDA_5EB_7EC_5FD^FS");
    expect(zpl).toContain("^BQN,2,4^FH^FDMA,x_5Ey^FS");
    expect(validateZpl(zpl).valid).toBe(true);
  });

  it("lays out flexbox rows, grow and centring in printer dots", () => {
    const layout = layoutLabel(buildPreset("walmart_carton", 203));
    const root = layout.items.find((i) => i.path === "root")!;
    expect(root.rect).toEqual({ x: 20, y: 20, width: 772, height: 1178 });
    const shipFrom = layout.items.find((i) => i.path === "root/0/0")!;
    expect(shipFrom.rect.width).toBe(Math.round(1.45 * 203));
    expect(shipFrom.rect.height).toBe(Math.round(0.95 * 203));
    // The SSCC zone grows to the bottom of the label and centres its barcode.
    const ssccZone = layout.items.find((i) => i.path === "root/8")!;
    expect(ssccZone.rect.y + ssccZone.rect.height).toBe(1194);
    const sscc = layout.items.find((i) => i.path === "root/8/1")!;
    expect(Math.abs(sscc.rect.x + sscc.rect.width / 2 - 406)).toBeLessThanOrEqual(1);
  });

  it("warns on overflow, truncation and narrow 300 DPI bars", () => {
    const doc: LabelDocument = {
      dpi: 300,
      width_in: 2,
      height_in: 1,
      root: {
        type: "box",
        children: [
          { type: "text", content: "A VERY LONG LINE OF TEXT THAT WILL WRAP SEVERAL TIMES", font_pt: 12, max_lines: 1 },
          { type: "barcode128", data: "ABCDEFGHIJKLMNOP", module_width_dots: 1, height_in: 2 },
        ],
      },
    };
    const codes = compileLabelDsl(doc).warnings.map((w) => w.code);
    expect(codes).toContain("TEXT_TRUNCATED");
    expect(codes).toContain("NARROW_BARCODE_300DPI");
    expect(codes).toContain("OVERFLOW");
  });
});

describe("document parsing", () => {
  it("rejects unknown fields like serde deny_unknown_fields", () => {
    const r = parseLabelDocument({ root: { type: "text", content: "x", colour: "red" } });
    expect(r).toEqual({ ok: false, error: "root: unknown field `colour` on text node" });
    expect(parseLabelDocument({ root: { type: "box" }, margin: 1 })).toMatchObject({ ok: false });
  });

  it("enforces the Rust validate() ranges", () => {
    expect(parseLabelDocument({ dpi: 600, root: { type: "box" } })).toMatchObject({ ok: false, error: expect.stringContaining("dpi") });
    expect(parseLabelDocument({ width_in: 9, root: { type: "box" } })).toMatchObject({ ok: false });
    expect(parseLabelDocument({ padding_in: 2, root: { type: "box" } })).toMatchObject({ ok: false });
    expect(parseLabelDocument({ root: { type: "barcode128", data: "x", module_width_dots: 11 } })).toMatchObject({ ok: false, error: expect.stringContaining("^BY") });
    expect(parseLabelDocument({ root: { type: "qr_code", data: "x", magnification: 0 } })).toMatchObject({ ok: false });
    expect(parseLabelDocument({ root: { type: "text", content: "x", max_lines: 0 } })).toMatchObject({ ok: false });
    expect(parseLabelDocument({ root: { type: "circle" } })).toMatchObject({ ok: false });
    expect(parseLabelDocument("{nope")).toMatchObject({ ok: false, error: expect.stringContaining("Invalid JSON") });
  });

  it("applies schema defaults (4×6 in, 203 DPI)", () => {
    const out = compileLabelDsl({ root: { type: "text", content: "hi" } });
    expect([out.widthDots, out.heightDots]).toEqual([812, 1218]);
  });
});

describe("DPI retargeting", () => {
  it("rescales explicit X-dimensions so bars keep their physical width", () => {
    const doc300 = withDpi(buildPreset("walmart_carton", 203), 300);
    expect(doc300.dpi).toBe(300);
    expect(compileLabelDsl(doc300).zpl).toContain("^BY6,3,375");
    expect(withDpi(doc300, 300)).toBe(doc300);
  });
});

describe("WASM compiler hook", () => {
  it("uses a registered WASM compiler and normalizes its output", () => {
    const wasm = {
      compile_dsl_to_zpl: vi.fn(() => JSON.stringify({ zpl: "^XA^FDx^FS^XZ", width_dots: 812, height_dots: 1218, field_count: 1, barcode_count: 0, warnings: [{ code: "OVERFLOW", path: "root/0", message: "m" }] })),
      compile_dsl_to_svg: vi.fn(() => "<svg/>"),
    };
    registerWasmCompiler(wasm);
    expect(activeLabelEngine()).toBe("wasm");
    const out = compileLabelDsl(simpleDoc(), { po: "X" });
    expect(out).toEqual({ svg: "<svg/>", zpl: "^XA^FDx^FS^XZ", widthDots: 812, heightDots: 1218, fieldCount: 1, barcodeCount: 0, warnings: [{ code: "OVERFLOW", path: "root/0", message: "m" }], engine: "wasm" });
    expect(wasm.compile_dsl_to_zpl).toHaveBeenCalledWith(JSON.stringify(simpleDoc()), JSON.stringify({ po: "X" }));
  });

  it("maps WASM errors to LabelDslError and falls back to TS once unregistered", () => {
    registerWasmCompiler({
      compile_dsl_to_zpl: () => {
        throw new Error("invalid GS1 check digit for AI (00)");
      },
      compile_dsl_to_svg: () => "",
    });
    expect(() => compileLabelDsl(simpleDoc())).toThrow(expect.objectContaining({ code: "INVALID_GS1_CHECK_DIGIT" }));
    registerWasmCompiler(null);
    expect(activeLabelEngine()).toBe("ts");
    expect(compileLabelDsl(simpleDoc()).engine).toBe("ts");
  });
});

describe("offline routing-guide synthesizer", () => {
  it("parses retailer, DC, PO, dept and carton X of Y from the prompt", () => {
    const r = synthesizeLabelFromPrompt("Walmart DC 6021 carton label with PO# 4500998877, Dept 14, Carton 3 of 9, and SSCC-18 barcode");
    expect(r.presetId).toBe("walmart_carton");
    expect(r.standard).toBe("retail_gs1_sscc18");
    expect(r.document.variables).toMatchObject({ dc_number: "6021", ship_to: "WALMART DC 6021", po_number: "4500998877", department: "14", carton_number: "3", carton_count: "9" });
    expect(validateZpl(compileLabelDsl(r.document).zpl).valid).toBe(true);
  });

  it("routes Target and Amazon prompts and completes 17-digit SSCC bodies", () => {
    expect(synthesizeLabelFromPrompt("Target DC 3809 pallet").presetId).toBe("target_pallet");
    // The prompt's retailer beats the currently selected pill / standard.
    expect(synthesizeLabelFromPrompt("Target DC 3809 pallet", { retailer: "Amazon", standard: "amazon_fba" }).presetId).toBe("target_pallet");
    expect(synthesizeLabelFromPrompt("carton label, PO 4500123456", { retailer: "Amazon" }).presetId).toBe("amazon_fba");
    const fba = synthesizeLabelFromPrompt("Amazon FBA box label, SSCC 00614141000077770");
    expect(fba.presetId).toBe("amazon_fba");
    expect(fba.document.variables?.sscc18).toBe(makeSscc18("00614141000077770"));
    expect(fba.warnings[0]).toContain("check digit");
  });
});
