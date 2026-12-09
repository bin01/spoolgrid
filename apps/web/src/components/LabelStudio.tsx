import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { validateZpl } from "@spoolgrid/protocol";
import {
  Braces,
  ChevronDown,
  CircleCheck,
  CircleX,
  CloudOff,
  Cpu,
  FileCode2,
  FolderOpen,
  Printer,
  RotateCcw,
  Ruler,
  Save,
  Sparkles,
  Tag,
  Trash2,
  TriangleAlert,
  WandSparkles,
} from "lucide-react";
import { CONTROL_HTTP } from "../config";
import type { ControlPlaneView } from "../hooks/useControlPlane";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { describeError } from "../lib/api";
import { control, isControlOffline, localTemplates, type LabelTemplate } from "../lib/controlApi";
import {
  COMPLIANCE_PRESETS,
  CORE_VARIABLES,
  LabelDslError,
  activeLabelEngine,
  buildPreset,
  compileLabelDsl,
  gs1Checks,
  loadWasmCompiler,
  makeSscc18,
  parseLabelDocument,
  referencedVariables,
  synthesizeLabelFromPrompt,
  withDpi,
  type CompiledLabelDsl,
  type ComplianceStandard,
  type Dpi,
  type LabelDocument,
  type PresetId,
  type Variables,
} from "../lib/labelDsl";
import { useToast } from "./Toaster";
import { Button, Chip, CopyButton, Label, Panel, PanelHeader, Pill, cx } from "./ui";

const PROMPT_PLACEHOLDER = "e.g. Walmart DC 6021 carton label with PO#, Dept, Carton X of Y, and SSCC-18 barcode";

const VAR_LABELS: Record<string, string> = {
  sscc18: "SSCC-18",
  po_number: "PO number",
  ship_to: "Ship to",
  sku: "SKU / item",
  qty: "Quantity",
};

const STANDARD_LABEL: Record<ComplianceStandard, string> = {
  retail_gs1_sscc18: "GS1 SSCC-18",
  amazon_fba: "Amazon FBA",
  shipping_4x6: "Shipping 4×6",
  internal_sku: "Internal SKU",
};

type Origin = { kind: "preset"; id: PresetId } | { kind: "generated"; source: "ai" | "deterministic" | "local" } | { kind: "template"; name: string } | { kind: "edited" };

interface ActiveTemplate {
  id: string;
  name: string;
  version: number;
  store: "control" | "local";
}

const pretty = (doc: LabelDocument) => JSON.stringify(doc, null, 2);

export function LabelStudio({ actions, relayAvailable, controlPlane }: { actions: OperatorActions; relayAvailable: boolean; controlPlane: ControlPlaneView }) {
  const toast = useToast();
  const controlOnline = controlPlane.status === "online";

  // ---------------- Document state ----------------
  const [presetId, setPresetId] = useState<PresetId>("walmart_carton");
  const [standard, setStandard] = useState<ComplianceStandard>("retail_gs1_sscc18");
  const [dpi, setDpi] = useState<Dpi>(203);
  const [doc, setDoc] = useState<LabelDocument>(() => buildPreset("walmart_carton", 203));
  const [docText, setDocText] = useState(() => pretty(buildPreset("walmart_carton", 203)));
  const [docError, setDocError] = useState<string | null>(null);
  const [origin, setOrigin] = useState<Origin>({ kind: "preset", id: "walmart_carton" });
  const [vars, setVars] = useState<Variables>({});
  const [prompt, setPrompt] = useState("");
  const [genWarnings, setGenWarnings] = useState<string[]>([]);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [zplOpen, setZplOpen] = useState(false);
  const [moreVarsOpen, setMoreVarsOpen] = useState(false);
  const [engine, setEngine] = useState(activeLabelEngine);

  const loadDoc = useCallback((next: LabelDocument, nextOrigin: Origin, resetVars = true) => {
    setDoc(next);
    setDocText(pretty(next));
    setDocError(null);
    setOrigin(nextOrigin);
    setDpi(next.dpi ?? 203);
    if (resetVars) setVars({});
  }, []);

  // Load the compiled Rust taffy WASM compiler (falls back cleanly to pure TS if unavailable).
  useEffect(() => {
    const url = import.meta.env.VITE_LABEL_DSL_WASM_URL ?? "/wasm/label_dsl_wasm.js";
    if (!url) return;
    void loadWasmCompiler(url).then((ok) => {
      if (ok) setEngine(activeLabelEngine());
    });
  }, []);

  // ---------------- Compile ----------------
  const deferredDoc = useDeferredValue(doc);
  const deferredVars = useDeferredValue(vars);
  const lastGood = useRef<CompiledLabelDsl | null>(null);
  const { compiled, compileError, compileMs } = useMemo(() => {
    const t0 = performance.now();
    try {
      const out = compileLabelDsl(deferredDoc, deferredVars);
      lastGood.current = out;
      return { compiled: out, compileError: null as string | null, compileMs: performance.now() - t0 };
    } catch (e) {
      const msg = e instanceof LabelDslError ? `${e.code}: ${e.message}` : (e as Error).message;
      return { compiled: null, compileError: msg, compileMs: performance.now() - t0 };
    }
    // `engine` forces a recompile once WASM finishes loading.
  }, [deferredDoc, deferredVars, engine]);
  const shown = compiled ?? lastGood.current;
  const validation = useMemo(() => (compiled ? validateZpl(compiled.zpl) : null), [compiled]);
  const checks = useMemo(() => gs1Checks(deferredDoc, deferredVars), [deferredDoc, deferredVars]);

  const referenced = useMemo(() => referencedVariables(doc), [doc]);
  const extraVars = referenced.filter((v) => !(CORE_VARIABLES as readonly string[]).includes(v));
  const valueOf = (name: string) => vars[name] ?? doc.variables?.[name] ?? "";
  const setVar = (name: string, value: string) => setVars((v) => ({ ...v, [name]: value }));

  // ---------------- Presets / DPI / JSON ----------------
  const selectPreset = (id: PresetId) => {
    const meta = COMPLIANCE_PRESETS.find((p) => p.id === id)!;
    setPresetId(id);
    setStandard(meta.standard);
    setGenWarnings([]);
    setActiveTemplate(null);
    loadDoc(buildPreset(id, dpi), { kind: "preset", id });
  };

  const changeDpi = (next: Dpi) => {
    if (next === dpi) return;
    const retargeted = withDpi(doc, next);
    setDpi(next);
    setDoc(retargeted);
    setDocText(pretty(retargeted));
    setDocError(null);
  };

  const editJson = (text: string) => {
    setDocText(text);
    const parsed = parseLabelDocument(text);
    if (parsed.ok) {
      setDoc(parsed.doc);
      setDpi(parsed.doc.dpi ?? 203);
      setDocError(null);
      setOrigin((o) => (o.kind === "edited" ? o : { kind: "edited" }));
    } else {
      setDocError(parsed.error);
    }
  };

  // ---------------- AI routing-guide generation ----------------
  const retailer = COMPLIANCE_PRESETS.find((p) => p.id === presetId)?.retailer;
  const generate = async () => {
    const text = prompt.trim() || PROMPT_PLACEHOLDER.replace(/^e\.g\. /, "");
    const fallbackLocal = (reason: string) => {
      const local = synthesizeLabelFromPrompt(text, { standard, dpi, retailer });
      setPresetId(local.presetId);
      setStandard(local.standard);
      setGenWarnings([reason, ...local.warnings]);
      setActiveTemplate(null);
      loadDoc(local.document, { kind: "generated", source: "local" });
    };
    if (controlPlane.status === "offline") {
      fallbackLocal(`Control Plane offline (${CONTROL_HTTP}): generated with the in-browser routing-guide synthesizer.`);
      return;
    }
    try {
      const res = await control.generateLabel({ prompt: text, standard, dpi, retailer });
      const parsed = parseLabelDocument(res.document);
      if (!parsed.ok) {
        fallbackLocal(`Control Plane returned a document that fails schema validation (${parsed.error}); used the local synthesizer instead.`);
        return;
      }
      setStandard(res.standard);
      setGenWarnings(res.warnings);
      setActiveTemplate(null);
      loadDoc(parsed.doc, { kind: "generated", source: res.source });
      toast.success("Label DSL generated", `${STANDARD_LABEL[res.standard] ?? res.standard} · ${res.source === "ai" ? "AI synthesized" : "deterministic synthesizer"}`);
    } catch (err) {
      if (isControlOffline(err)) {
        fallbackLocal(`Control Plane unreachable (${CONTROL_HTTP}): generated with the in-browser synthesizer.`);
        void controlPlane.recheck();
      } else {
        toast.error("Generate DSL failed", describeError(err));
      }
    }
  };

  // ---------------- Templates ----------------
  const [templates, setTemplates] = useState<LabelTemplate[]>([]);
  const [templateStore, setTemplateStore] = useState<"control" | "local">("local");
  const [activeTemplate, setActiveTemplate] = useState<ActiveTemplate | null>(null);
  const [templateName, setTemplateName] = useState("");

  const refreshTemplates = useCallback(async () => {
    if (controlOnline) {
      try {
        setTemplates(await control.listTemplates());
        setTemplateStore("control");
        return;
      } catch (err) {
        if (!isControlOffline(err)) toast.error("Could not load templates", describeError(err));
      }
    }
    setTemplates(localTemplates.list());
    setTemplateStore("local");
  }, [controlOnline, toast]);

  useEffect(() => {
    if (controlPlane.status !== "checking") void refreshTemplates();
  }, [controlPlane.status, refreshTemplates]);

  const docForSave = (): string => JSON.stringify({ ...doc, variables: { ...doc.variables, ...vars } });
  const defaultName = () => templateName.trim() || activeTemplate?.name || COMPLIANCE_PRESETS.find((p) => p.id === presetId)?.title || "Compliance label";

  const saveTemplate = async (asNew: boolean) => {
    if (docError) {
      toast.error("Fix the DSL JSON before saving", docError);
      return;
    }
    const name = defaultName();
    const dsl_json = docForSave();
    const update = !asNew && activeTemplate?.store === templateStore ? activeTemplate : null;
    try {
      const saved =
        templateStore === "control"
          ? update
            ? await control.updateTemplate(update.id, { name, dsl_json })
            : await control.saveTemplate({ name, standard, dsl_json })
          : update
            ? localTemplates.update(update.id, { name, dsl_json })
            : localTemplates.save({ name, standard, dsl_json });
      setActiveTemplate({ id: saved.template_id, name: saved.name, version: saved.version, store: templateStore });
      setTemplateName(saved.name);
      toast.success(`${update ? "Updated" : "Saved"} “${saved.name}” · v${saved.version}`, templateStore === "control" ? "Stored in Control Plane D1" : "Stored in this browser (Control Plane offline)");
      await refreshTemplates();
    } catch (err) {
      toast.error("Save failed", describeError(err));
    }
  };

  const loadTemplate = (t: LabelTemplate) => {
    const parsed = parseLabelDocument(t.dsl_json);
    if (!parsed.ok) {
      toast.error(`Template “${t.name}” is not a valid label document`, parsed.error);
      return;
    }
    setStandard(t.standard);
    setGenWarnings([]);
    setActiveTemplate({ id: t.template_id, name: t.name, version: t.version, store: templateStore });
    setTemplateName(t.name);
    loadDoc(parsed.doc, { kind: "template", name: t.name });
  };

  const deleteTemplate = async (t: LabelTemplate) => {
    try {
      if (templateStore === "control") await control.deleteTemplate(t.template_id);
      else localTemplates.remove(t.template_id);
      if (activeTemplate?.id === t.template_id) setActiveTemplate(null);
      toast.info(`Deleted “${t.name}”`);
      await refreshTemplates();
    } catch (err) {
      toast.error("Delete failed", describeError(err));
    }
  };

  // ---------------- Print ----------------
  const printable = !!compiled && !!validation?.valid && !docError;
  const print = () => {
    if (!compiled) return Promise.resolve();
    return actions.printZplLive(compiled.zpl, dpi, "label-studio", {
      label_standard: standard,
      ...(activeTemplate ? { template_id: activeTemplate.id, template_version: String(activeTemplate.version) } : {}),
    });
  };

  const originLabel =
    origin.kind === "preset"
      ? "Built-in preset"
      : origin.kind === "generated"
        ? origin.source === "ai"
          ? "AI generated"
          : origin.source === "deterministic"
            ? "Control Plane synthesizer"
            : "Local synthesizer"
        : origin.kind === "template"
          ? `Template · ${origin.name}`
          : "Edited JSON";

  const ssccValue = valueOf("sscc18");
  const ssccBody = /^\d{17}$/.test(ssccValue) ? ssccValue : null;

  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,460px)_minmax(0,1fr)]">
      {/* ====================== Left pane: authoring ====================== */}
      <div className="space-y-4">
        <Panel>
          <PanelHeader
            icon={<Tag className="size-4" />}
            title="Retail Compliance Label Studio"
            subtitle="Flexbox label DSL → native ZPL II · GS1-128 checked before it prints"
            actions={
              controlOnline ? (
                <Pill tone="ok" dot>
                  Control Plane
                </Pill>
              ) : (
                <Pill tone="neutral" title={`Not reachable at ${CONTROL_HTTP}`}>
                  <CloudOff className="size-3" /> Local
                </Pill>
              )
            }
          />
          <div className="space-y-4 p-4">
            <div>
              <Label>Retailer standard</Label>
              <div className="mt-2 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Compliance preset">
                {COMPLIANCE_PRESETS.map((p) => {
                  const active = origin.kind === "preset" ? origin.id === p.id : presetId === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      title={`${p.title} · ${p.blurb}`}
                      onClick={() => selectPreset(p.id)}
                      className={cx(
                        "inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-medium ring-1 ring-inset transition-colors",
                        active ? "bg-fg text-ink-950 ring-fg" : "bg-ink-850 text-fg-muted ring-ink-600 hover:text-fg hover:ring-ink-500",
                      )}
                    >
                      {p.retailer}
                      <span className={cx("font-mono text-[10px]", active ? "text-ink-700" : "text-fg-faint")}>{p.id === "amazon_fba" ? "FBA" : p.id === "target_pallet" ? "PALLET" : "CARTON"}</span>
                    </button>
                  );
                })}
              </div>
              <p className="mt-1.5 text-[11px] text-fg-subtle">{COMPLIANCE_PRESETS.find((p) => p.id === presetId)?.title}</p>
            </div>

            <div>
              <div className="flex items-center justify-between">
                <Label className="flex items-center gap-1.5">
                  <Sparkles className="size-3" /> AI routing-guide prompt
                </Label>
                <select
                  aria-label="Compliance standard"
                  value={standard}
                  onChange={(e) => setStandard(e.target.value as ComplianceStandard)}
                  className="h-6 rounded-[5px] border border-ink-600 bg-ink-900 px-1.5 font-mono text-[10.5px] text-fg-muted outline-none focus:border-ink-500"
                >
                  {(Object.keys(STANDARD_LABEL) as ComplianceStandard[]).map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void generate();
                }}
                rows={3}
                placeholder={PROMPT_PLACEHOLDER}
                className="mt-2 w-full resize-none rounded-md border border-ink-600 bg-ink-950 px-3 py-2 text-[13px] leading-relaxed text-fg outline-none placeholder:text-fg-faint focus:border-ink-500"
              />
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="text-[11px] text-fg-subtle">
                  {controlOnline ? (
                    <>
                      <span className="font-mono">POST /v1/studio/generate</span> · ⌘↵
                    </>
                  ) : (
                    "Offline: uses the in-browser synthesizer"
                  )}
                </span>
                <Button size="sm" variant="primary" icon={<WandSparkles className="size-3.5" />} onClick={generate}>
                  Generate DSL
                </Button>
              </div>
              {genWarnings.length > 0 && (
                <ul className="mt-2 space-y-1 rounded-md bg-warn-soft px-3 py-2 text-[11px] leading-relaxed text-warn ring-1 ring-inset ring-warn/25">
                  {genWarnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between">
                <Label>Live variables</Label>
                {Object.keys(vars).length > 0 && (
                  <Button size="xs" variant="ghost" icon={<RotateCcw className="size-3" />} onClick={() => setVars({})}>
                    Reset to defaults
                  </Button>
                )}
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2">
                {CORE_VARIABLES.map((name) => {
                  const used = referenced.includes(name);
                  const check = name === "sscc18" ? checks.find((c) => c.kind === "SSCC-18") : undefined;
                  return (
                    <label key={name} className={cx("block text-[11px]", name === "sscc18" || name === "ship_to" ? "col-span-2" : "", used ? "text-fg-muted" : "text-fg-faint")}>
                      <span className="flex items-center justify-between">
                        <span>
                          {VAR_LABELS[name]} <span className="font-mono text-fg-faint">{`{{${name}}}`}</span>
                        </span>
                        {!used && <span className="text-fg-faint">not on this label</span>}
                        {check && used && (
                          <span className={check.ok ? "text-ok" : "text-bad"}>{check.ok ? `check digit ${check.actual} ✓` : check.expected !== undefined ? `check digit should be ${check.expected}` : "needs 18 digits"}</span>
                        )}
                      </span>
                      <div className="mt-1 flex gap-1">
                        <input
                          value={valueOf(name)}
                          onChange={(e) => setVar(name, name === "sscc18" ? e.target.value.replace(/\D/g, "").slice(0, 18) : e.target.value)}
                          disabled={!used}
                          inputMode={name === "sscc18" || name === "qty" ? "numeric" : undefined}
                          spellCheck={false}
                          className={cx(
                            "h-8 w-full min-w-0 rounded-md border bg-ink-950 px-2 font-mono text-[12px] text-fg outline-none focus:border-ink-500 disabled:opacity-50",
                            check && !check.ok ? "border-bad/60" : "border-ink-600",
                          )}
                        />
                        {name === "sscc18" && ssccBody && (
                          <Button size="sm" variant="secondary" onClick={() => setVar("sscc18", makeSscc18(ssccBody))} title="Append the GS1 Mod-10 check digit">
                            + check digit
                          </Button>
                        )}
                      </div>
                    </label>
                  );
                })}
              </div>
              {extraVars.length > 0 && (
                <div className="mt-2">
                  <button type="button" onClick={() => setMoreVarsOpen((o) => !o)} className="flex items-center gap-1 text-[11px] text-fg-subtle hover:text-fg-muted" aria-expanded={moreVarsOpen}>
                    <ChevronDown className={cx("size-3 transition-transform", !moreVarsOpen && "-rotate-90")} />
                    {extraVars.length} more field{extraVars.length === 1 ? "" : "s"} on this label
                  </button>
                  {moreVarsOpen && (
                    <div className="mt-2 grid grid-cols-2 gap-2">
                      {extraVars.map((name) => (
                        <label key={name} className="block min-w-0 text-[10.5px] text-fg-subtle">
                          <span className="font-mono">{name}</span>
                          <input
                            value={valueOf(name)}
                            onChange={(e) => setVar(name, e.target.value)}
                            spellCheck={false}
                            className="mt-0.5 h-7 w-full rounded-md border border-ink-600 bg-ink-950 px-2 font-mono text-[11.5px] text-fg outline-none focus:border-ink-500"
                          />
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* DSL JSON drawer */}
          <div className="border-t border-ink-700">
            <button type="button" onClick={() => setJsonOpen((o) => !o)} aria-expanded={jsonOpen} className="flex w-full items-center justify-between px-4 py-2.5 text-left hover:bg-ink-850">
              <span className="flex items-center gap-2 text-[12px] font-medium text-fg">
                <Braces className="size-3.5 text-fg-subtle" /> Label DSL JSON
                <Chip>{originLabel}</Chip>
              </span>
              <span className="flex items-center gap-2">
                {docError ? <Pill tone="bad">invalid</Pill> : <span className="font-mono text-[10.5px] text-fg-subtle num">{docText.length.toLocaleString()} B</span>}
                <ChevronDown className={cx("size-3.5 text-fg-subtle transition-transform", !jsonOpen && "-rotate-90")} />
              </span>
            </button>
            {jsonOpen && (
              <div className="px-4 pb-4">
                <textarea
                  aria-label="Label DSL JSON"
                  value={docText}
                  onChange={(e) => editJson(e.target.value)}
                  spellCheck={false}
                  wrap="off"
                  className={cx(
                    "h-[340px] w-full resize-y rounded-md border bg-ink-950 p-3 font-mono text-[11px] leading-[17px] text-fg outline-none",
                    docError ? "border-bad/60" : "border-ink-600 focus:border-ink-500",
                  )}
                />
                <div className="mt-1.5 flex items-start justify-between gap-2 text-[11px]">
                  {docError ? <span className="text-bad">{docError}</span> : <span className="text-fg-subtle">Matches agent/crates/label-dsl schema.rs · unknown fields rejected</span>}
                  <CopyButton value={docText} />
                </div>
              </div>
            )}
          </div>
        </Panel>

        {/* Saved templates */}
        <Panel>
          <PanelHeader
            icon={<FolderOpen className="size-4" />}
            title="Saved templates"
            subtitle={templateStore === "control" ? "Control Plane D1 · versioned per org" : "This browser only (Control Plane offline)"}
            actions={<Chip>{templates.length}</Chip>}
          />
          <div className="space-y-3 p-4">
            <div className="flex gap-1.5">
              <input
                value={templateName}
                onChange={(e) => setTemplateName(e.target.value)}
                placeholder={defaultName()}
                aria-label="Template name"
                className="h-7 min-w-0 flex-1 rounded-md border border-ink-600 bg-ink-950 px-2 text-[12px] text-fg outline-none placeholder:text-fg-faint focus:border-ink-500"
              />
              <Button size="sm" variant="secondary" icon={<Save className="size-3.5" />} onClick={() => saveTemplate(false)} disabled={!!docError}>
                {activeTemplate && activeTemplate.store === templateStore ? `Save v${activeTemplate.version + 1}` : "Save Template"}
              </Button>
              {activeTemplate && activeTemplate.store === templateStore && (
                <Button size="sm" variant="ghost" onClick={() => saveTemplate(true)} disabled={!!docError}>
                  Save as new
                </Button>
              )}
            </div>
            {templates.length === 0 ? (
              <p className="text-[11.5px] text-fg-subtle">No saved templates yet. Save the current label to reuse it across benches and integrations.</p>
            ) : (
              <ul className="divide-y divide-ink-700 overflow-hidden rounded-md border border-ink-700">
                {templates.map((t) => (
                  <li key={t.template_id} className={cx("flex items-center gap-2 px-3 py-2", activeTemplate?.id === t.template_id && "bg-ink-850")}>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12.5px] text-fg">{t.name}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10.5px] text-fg-subtle">
                        <span>{STANDARD_LABEL[t.standard] ?? t.standard}</span>·<span>v{t.version}</span>·<span>{new Date(t.updated_at_ms).toLocaleDateString()}</span>
                      </div>
                    </div>
                    <Button size="xs" variant="secondary" onClick={() => loadTemplate(t)}>
                      Load
                    </Button>
                    <Button size="xs" variant="ghost" aria-label={`Delete ${t.name}`} icon={<Trash2 className="size-3" />} onClick={() => deleteTemplate(t)} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Panel>
      </div>

      {/* ====================== Right pane: preview ====================== */}
      <div className="min-w-0 space-y-4">
        <Panel className="overflow-hidden">
          <PanelHeader
            icon={<Ruler className="size-4" />}
            title="Live preview · thermal stock"
            subtitle={
              shown
                ? `${(doc.width_in ?? 4).toFixed(2)} × ${(doc.height_in ?? 6).toFixed(2)} in · ${shown.widthDots} × ${shown.heightDots} dots @ ${dpi} DPI`
                : "Fix the errors below to render"
            }
            actions={
              <>
                <Pill tone={engine === "wasm" ? "info" : "neutral"} title={engine === "wasm" ? "Rust label-dsl (taffy) compiled to WASM" : "Pure TypeScript flexbox + ZPL fallback compiler"}>
                  <Cpu className="size-3" />
                  {engine === "wasm" ? "WASM · Rust" : "TS engine"}
                </Pill>
                <div className="flex rounded-md bg-ink-800 p-0.5 ring-1 ring-inset ring-ink-600" role="radiogroup" aria-label="Print head resolution">
                  {([203, 300] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      role="radio"
                      aria-checked={dpi === d}
                      onClick={() => changeDpi(d)}
                      className={cx("h-6 rounded-[5px] px-2 font-mono text-[11px] transition-colors", dpi === d ? "bg-ink-600 text-fg" : "text-fg-subtle hover:text-fg-muted")}
                    >
                      {d} DPI
                    </button>
                  ))}
                </div>
              </>
            }
          />
          <LabelCanvas svg={shown?.svg ?? null} widthIn={doc.width_in ?? 4} heightIn={doc.height_in ?? 6} stale={!compiled && !!shown} />
          <DiagnosticsBar compiled={compiled} compileError={compileError} validation={validation} checks={checks} compileMs={compileMs} />
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink-700 px-4 py-3">
            <div className="text-[11px] leading-relaxed text-fg-subtle">
              Dispatches native ZPL to <span className="font-mono text-fg-muted">prn_zebra_bench04</span> via <span className="font-mono text-fg-muted">POST /v1/jobs</span> · faults hold for the operator
            </div>
            <Button
              size="md"
              variant="primary"
              icon={<Printer className="size-4" />}
              disabled={!printable || !relayAvailable}
              title={!relayAvailable ? "Relay offline: run pnpm dev:relay" : !printable ? "Resolve the errors in the diagnostics bar first" : `Print ${dpi} DPI ZPL to Zebra Bench 04`}
              onClick={print}
            >
              Print Live to Zebra Bench 04
            </Button>
          </div>
        </Panel>

        <Panel>
          <button type="button" onClick={() => setZplOpen((o) => !o)} aria-expanded={zplOpen} className="flex w-full items-center justify-between px-4 py-3 text-left hover:bg-ink-850">
            <span className="flex items-center gap-2 text-[13px] font-semibold text-fg">
              <FileCode2 className="size-4 text-fg-subtle" /> Generated native ZPL
            </span>
            <span className="flex items-center gap-2 font-mono text-[10.5px] text-fg-subtle num">
              {shown && (
                <>
                  {shown.zpl.trim().split("\n").length} lines · {new TextEncoder().encode(shown.zpl).length.toLocaleString()} B
                </>
              )}
              <ChevronDown className={cx("size-3.5 transition-transform", !zplOpen && "-rotate-90")} />
            </span>
          </button>
          {zplOpen && shown && (
            <div className="border-t border-ink-700">
              <div className="flex items-center justify-end px-3 py-1.5">
                <CopyButton value={shown.zpl} label="Copy ZPL" />
              </div>
              <pre className="max-h-[380px] overflow-auto bg-ink-950 px-4 py-3 font-mono text-[11px] leading-[17px] text-fg-muted">{shown.zpl}</pre>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Preview canvas with inch rulers
// ---------------------------------------------------------------------------

function LabelCanvas({ svg, widthIn, heightIn, stale }: { svg: string | null; widthIn: number; heightIn: number; stale: boolean }) {
  const RULER = 18;
  const ticks = (inches: number) => Array.from({ length: Math.floor(inches * 4) + 1 }, (_, i) => i / 4);
  return (
    <div className="bg-[radial-gradient(circle_at_1px_1px,#20262d_1px,transparent_0)] bg-[length:16px_16px] px-6 py-6">
      <div className="mx-auto w-full max-w-[460px]">
        <div className="grid" style={{ gridTemplateColumns: `${RULER}px minmax(0,1fr)`, gridTemplateRows: `${RULER}px auto` }}>
          <div />
          {/* Horizontal ruler */}
          <div className="relative border-b border-ink-500" aria-hidden>
            {ticks(widthIn).map((t) => (
              <span key={t} className="absolute bottom-0" style={{ left: `${(t / widthIn) * 100}%` }}>
                <span className={cx("absolute bottom-0 w-px bg-fg-subtle", Number.isInteger(t) ? "h-2.5" : "h-1.5 bg-ink-500")} />
                {Number.isInteger(t) && t > 0 && t < widthIn && <span className="absolute bottom-2.5 -translate-x-1/2 font-mono text-[9px] text-fg-subtle">{t}″</span>}
              </span>
            ))}
          </div>
          {/* Vertical ruler */}
          <div className="relative border-r border-ink-500" aria-hidden>
            {ticks(heightIn).map((t) => (
              <span key={t} className="absolute right-0" style={{ top: `${(t / heightIn) * 100}%` }}>
                <span className={cx("absolute right-0 h-px bg-fg-subtle", Number.isInteger(t) ? "w-2.5" : "w-1.5 bg-ink-500")} />
                {Number.isInteger(t) && t > 0 && t < heightIn && <span className="absolute right-3 -translate-y-1/2 font-mono text-[9px] text-fg-subtle">{t}″</span>}
              </span>
            ))}
          </div>
          <div className="relative" style={{ aspectRatio: `${widthIn} / ${heightIn}` }}>
            <div className="absolute inset-0 rounded-[3px] bg-white shadow-[0_1px_0_#ffffff10,0_12px_32px_-8px_#000000c0] ring-1 ring-black/40" />
            {svg ? (
              <div
                className={cx("absolute inset-0 overflow-hidden rounded-[3px] [&>svg]:block [&>svg]:h-full [&>svg]:w-full", stale && "opacity-35 grayscale")}
                // The SVG is produced by our own compiler from escaped text; it never contains script.
                dangerouslySetInnerHTML={{ __html: svg }}
              />
            ) : null}
            {stale && (
              <div className="absolute inset-x-4 top-1/2 -translate-y-1/2 rounded-md bg-ink-950/90 px-3 py-2 text-center text-[11.5px] text-bad ring-1 ring-bad/40">
                Last good render shown. This label will not compile as-is.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// GS1-128 + validateZpl diagnostics bar
// ---------------------------------------------------------------------------

function DiagnosticsBar({
  compiled,
  compileError,
  validation,
  checks,
  compileMs,
}: {
  compiled: CompiledLabelDsl | null;
  compileError: string | null;
  validation: ReturnType<typeof validateZpl> | null;
  checks: ReturnType<typeof gs1Checks>;
  compileMs: number;
}) {
  const errors = validation?.issues.filter((i) => i.severity === "error") ?? [];
  const zplWarnings = validation?.issues.filter((i) => i.severity === "warning") ?? [];
  const layoutWarnings = compiled?.warnings ?? [];
  return (
    <div className="border-t border-ink-700 bg-ink-850">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 text-[11.5px]">
        {checks.length === 0 && <span className="text-fg-subtle">No GS1-128 symbols on this label</span>}
        {checks.map((c, i) => (
          <span key={`${c.path}-${i}`} className={cx("flex items-center gap-1.5", c.ok ? "text-ok" : "text-bad")} title={c.error ?? `${c.path} · ${c.data}`}>
            {c.ok ? <CircleCheck className="size-3.5" /> : <CircleX className="size-3.5" />}
            <span className="font-medium">{c.kind === "Other" ? `AI (${c.ai})` : c.kind}</span>
            {c.expected !== undefined ? (
              <span className="font-mono text-[11px]">
                {c.ok ? `Mod-10 check ${c.actual}` : `check ${c.actual} ≠ ${c.expected}`}
              </span>
            ) : (
              <span className="font-mono text-[11px]">{c.ok ? c.value : (c.error ?? "invalid")}</span>
            )}
          </span>
        ))}
        <span className="h-3.5 w-px bg-ink-600" />
        {validation ? (
          <span className={cx("flex items-center gap-1.5", validation.valid ? "text-ok" : "text-bad")}>
            {validation.valid ? <CircleCheck className="size-3.5" /> : <CircleX className="size-3.5" />}
            <span className="font-mono">validateZpl</span>
            <span>{validation.valid ? "valid" : `${errors.length} error${errors.length === 1 ? "" : "s"}`}</span>
          </span>
        ) : (
          <span className="flex items-center gap-1.5 text-bad">
            <CircleX className="size-3.5" /> compile failed
          </span>
        )}
        {compiled && (
          <span className="font-mono text-[11px] text-fg-subtle num">
            {compiled.fieldCount} fields · {compiled.barcodeCount} symbols · {compileMs.toFixed(1)} ms
          </span>
        )}
        {(layoutWarnings.length > 0 || zplWarnings.length > 0) && (
          <span className="flex items-center gap-1 text-warn" title={[...layoutWarnings.map((w) => `${w.code} at ${w.path}: ${w.message}`), ...zplWarnings.map((w) => w.message)].join("\n")}>
            <TriangleAlert className="size-3.5" />
            {layoutWarnings.length + zplWarnings.length} warning{layoutWarnings.length + zplWarnings.length === 1 ? "" : "s"}
          </span>
        )}
      </div>
      {(compileError || errors.length > 0 || layoutWarnings.length > 0) && (
        <ul className="space-y-1 border-t border-ink-700 px-4 py-2 font-mono text-[11px] leading-relaxed">
          {compileError && <li className="text-bad">{compileError}</li>}
          {errors.map((e, i) => (
            <li key={`e${i}`} className="text-bad">
              {e.code}: {e.message}
            </li>
          ))}
          {layoutWarnings.slice(0, 4).map((w, i) => (
            <li key={`w${i}`} className="text-warn">
              {w.code} · {w.path} · {w.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
