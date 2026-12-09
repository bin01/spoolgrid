import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { validateZpl } from "@spoolgrid/protocol";
import { CircleCheck, CircleX, Printer, Sparkles, Trash2 } from "lucide-react";
import type { ControlPlaneView } from "../hooks/useControlPlane";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { useOptimisticCollection } from "../hooks/useOptimisticCollection";
import { explainError } from "../lib/api";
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
  type Gs1Check,
  type LabelDocument,
  type PresetId,
  type Variables,
} from "../lib/labelDsl";
import { newOptimisticId } from "../lib/optimistic";
import { useToast } from "./Toaster";
import { Badge, Button, Card, CodeBlock, CopyButton, Disclosure, IconButton, Label, RowChevron, Segmented, cx, inputClass } from "./ui";

const PRESET_LABEL: Record<PresetId, string> = {
  walmart_carton: "Walmart Carton",
  target_pallet: "Target Pallet",
  amazon_fba: "Amazon FBA",
};

const FIELD_LABEL: Record<(typeof CORE_VARIABLES)[number], string> = {
  sscc18: "Carton Barcode (SSCC-18)",
  po_number: "PO Number",
  ship_to: "Ship To",
  sku: "Item / SKU",
  qty: "Quantity",
};

const STANDARD_LABEL: Record<ComplianceStandard, string> = {
  retail_gs1_sscc18: "GS1 SSCC-18",
  amazon_fba: "Amazon FBA",
  shipping_4x6: "Shipping 4×6",
  internal_sku: "Internal SKU",
};

type CodeView = "zpl" | "json";

interface ActiveTemplate {
  id: string;
  name: string;
  version: number;
  store: "control" | "local";
}

const pretty = (doc: LabelDocument) => JSON.stringify(doc, null, 2);
const templateId = (t: LabelTemplate) => t.template_id;
const humanizeField = (name: string) => name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Compliance Studio: pick a retailer, fill five fields, see the exact label, print it. */
export function LabelStudio({ actions, relayAvailable, controlPlane }: { actions: OperatorActions; relayAvailable: boolean; controlPlane: ControlPlaneView }) {
  const toast = useToast();
  const controlOnline = controlPlane.status === "online";

  // ---------------- Document state ----------------
  const [presetId, setPresetId] = useState<PresetId>("walmart_carton");
  const [presetActive, setPresetActive] = useState(true);
  const [standard, setStandard] = useState<ComplianceStandard>("retail_gs1_sscc18");
  const [dpi, setDpi] = useState<Dpi>(203);
  const [doc, setDoc] = useState<LabelDocument>(() => buildPreset("walmart_carton", 203));
  const [docText, setDocText] = useState(() => pretty(buildPreset("walmart_carton", 203)));
  const [docError, setDocError] = useState<string | null>(null);
  const [vars, setVars] = useState<Variables>({});
  const [prompt, setPrompt] = useState("");
  const [generating, setGenerating] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [codeTab, setCodeTab] = useState<CodeView>("zpl");
  const [engine, setEngine] = useState(activeLabelEngine);

  const loadDoc = useCallback((next: LabelDocument, resetVars = true) => {
    setDoc(next);
    setDocText(pretty(next));
    setDocError(null);
    setDpi(next.dpi ?? 203);
    if (resetVars) setVars({});
  }, []);

  // Load the compiled Rust compiler (falls back cleanly to the TypeScript one if unavailable).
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
  const { compiled, compileError } = useMemo(() => {
    try {
      const out = compileLabelDsl(deferredDoc, deferredVars);
      lastGood.current = out;
      return { compiled: out, compileError: null as string | null };
    } catch (e) {
      return { compiled: null, compileError: e instanceof LabelDslError ? e.message : (e as Error).message };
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
    setPresetActive(true);
    setStandard(meta.standard);
    setNotes([]);
    setActiveTemplate(null);
    loadDoc(buildPreset(id, dpi));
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
      setPresetActive(false);
    } else {
      setDocError(parsed.error);
    }
  };

  // ---------------- Generate from a description ----------------
  const retailer = COMPLIANCE_PRESETS.find((p) => p.id === presetId)?.retailer;
  const generate = async () => {
    const text = prompt.trim();
    if (!text) return;
    const useLocal = (note?: string) => {
      const local = synthesizeLabelFromPrompt(text, { standard, dpi, retailer });
      setPresetId(local.presetId);
      setPresetActive(false);
      setStandard(local.standard);
      setNotes([...(note ? [note] : []), ...local.warnings]);
      setActiveTemplate(null);
      loadDoc(local.document);
    };
    if (controlPlane.status === "offline") {
      useLocal();
      return;
    }
    setGenerating(true);
    try {
      const res = await control.generateLabel({ prompt: text, standard, dpi, retailer });
      const parsed = parseLabelDocument(res.document);
      if (!parsed.ok) {
        useLocal("The generated label wasn't valid, so a built-in layout was used instead.");
        return;
      }
      setStandard(res.standard);
      setPresetActive(false);
      setNotes(res.warnings);
      setActiveTemplate(null);
      loadDoc(parsed.doc);
    } catch (err) {
      if (isControlOffline(err)) {
        useLocal();
        void controlPlane.recheck();
      } else {
        toast.error("Couldn't generate a label", explainError(err));
      }
    } finally {
      setGenerating(false);
    }
  };

  // ---------------- Saved templates (optimistic) ----------------
  const [templates, setTemplates] = useState<LabelTemplate[]>([]);
  const [templateStore, setTemplateStore] = useState<"control" | "local">("local");
  const [activeTemplate, setActiveTemplate] = useState<ActiveTemplate | null>(null);
  const [templateName, setTemplateName] = useState("");
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const optimisticTemplates = useOptimisticCollection<LabelTemplate>(templateId);
  const shownTemplates = optimisticTemplates.view(templates);

  const refreshTemplates = useCallback(async () => {
    if (controlOnline) {
      try {
        setTemplates(await control.listTemplates());
        setTemplateStore("control");
        return;
      } catch (err) {
        if (!isControlOffline(err)) toast.error("Couldn't load saved templates", explainError(err));
      }
    }
    setTemplates(localTemplates.list());
    setTemplateStore("local");
  }, [controlOnline, toast]);

  useEffect(() => {
    if (controlPlane.status !== "checking") void refreshTemplates();
  }, [controlPlane.status, refreshTemplates]);

  const defaultName = () => templateName.trim() || activeTemplate?.name || COMPLIANCE_PRESETS.find((p) => p.id === presetId)?.title || "Compliance label";
  const canUpdate = !!activeTemplate && activeTemplate.store === templateStore;

  /** Saves on click: the row (or its new version) shows immediately and is rolled back if the save fails. */
  const saveTemplate = async (asNew: boolean) => {
    if (docError) {
      toast.error("Fix the label JSON before saving", docError);
      setCodeTab("json");
      return;
    }
    const name = defaultName();
    const dsl_json = JSON.stringify({ ...doc, variables: { ...doc.variables, ...vars } });
    const update = !asNew && canUpdate ? activeTemplate : null;
    const store = templateStore;
    const now = Date.now();
    setTemplatesOpen(true);

    const settle = update
      ? optimisticTemplates.patch(update.id, { name, dsl_json, version: update.version + 1, updated_at_ms: now })
      : optimisticTemplates.insert({ template_id: newOptimisticId(), org_id: "", name, standard, dsl_json, version: 1, created_at_ms: now, updated_at_ms: now });
    const previous = activeTemplate;
    if (update) setActiveTemplate({ ...update, name, version: update.version + 1 });
    setTemplateName(name);

    try {
      const saved =
        store === "control"
          ? update
            ? await control.updateTemplate(update.id, { name, dsl_json })
            : await control.saveTemplate({ name, standard, dsl_json })
          : update
            ? localTemplates.update(update.id, { name, dsl_json })
            : localTemplates.save({ name, standard, dsl_json });
      setTemplates((list) => [saved, ...list.filter((t) => t.template_id !== saved.template_id)]);
      setActiveTemplate({ id: saved.template_id, name: saved.name, version: saved.version, store });
      settle();
      toast.success(`Saved “${saved.name}”`, `Version ${saved.version}${store === "local" ? ", kept in this browser" : ""}.`);
    } catch (err) {
      settle();
      setActiveTemplate(previous);
      toast.error(`Couldn't save “${name}”`, `${explainError(err)} Your label is unchanged.`);
    }
  };

  const loadTemplate = (t: LabelTemplate) => {
    const parsed = parseLabelDocument(t.dsl_json);
    if (!parsed.ok) {
      toast.error(`“${t.name}” can't be opened`, parsed.error);
      return;
    }
    setStandard(t.standard);
    setPresetActive(false);
    setNotes([]);
    setActiveTemplate({ id: t.template_id, name: t.name, version: t.version, store: templateStore });
    setTemplateName(t.name);
    loadDoc(parsed.doc);
  };

  /** Deletes on click; the row comes back if the delete fails. */
  const deleteTemplate = async (t: LabelTemplate) => {
    const settle = optimisticTemplates.remove(t.template_id);
    const wasActive = activeTemplate?.id === t.template_id ? activeTemplate : null;
    if (wasActive) setActiveTemplate(null);
    try {
      if (templateStore === "control") await control.deleteTemplate(t.template_id);
      else localTemplates.remove(t.template_id);
      setTemplates((list) => list.filter((x) => x.template_id !== t.template_id));
      settle();
    } catch (err) {
      settle();
      if (wasActive) setActiveTemplate(wasActive);
      toast.error(`Couldn't delete “${t.name}”`, `${explainError(err)} It's still saved.`);
    }
  };

  // ---------------- Print ----------------
  const printable = !!compiled && !!validation?.valid && !docError;
  const print = () => {
    if (!compiled) return;
    actions.printLabel(compiled.zpl, dpi, "label-studio", {
      label_standard: standard,
      ...(activeTemplate ? { template_id: activeTemplate.id, template_version: String(activeTemplate.version) } : {}),
    });
  };

  const ssccValue = valueOf("sscc18");
  const ssccBody = /^\d{17}$/.test(ssccValue) ? ssccValue : null;
  const ssccCheck = checks.find((c) => c.kind === "SSCC-18");
  const errors = validation?.issues.filter((i) => i.severity === "error") ?? [];
  const warnings = [...(compiled?.warnings ?? []).map((w) => w.message), ...(validation?.issues.filter((i) => i.severity === "warning") ?? []).map((w) => w.message)];
  const widthIn = doc.width_in ?? 4;
  const heightIn = doc.height_in ?? 6;

  return (
    <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-[380px_minmax(0,1fr)]">
      {/* ====================== Left: what goes on the label ====================== */}
      <div className="space-y-6">
        <div>
          <Label>Retailer</Label>
          <div className="mt-2 flex flex-wrap gap-2" role="radiogroup" aria-label="Retailer preset">
            {COMPLIANCE_PRESETS.map((p) => {
              const active = presetActive && presetId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  title={p.title}
                  onClick={() => selectPreset(p.id)}
                  className={cx(
                    "inline-flex h-8 items-center rounded-full border px-3.5 text-sm font-medium transition-transform duration-100 active:scale-[0.98]",
                    active ? "border-ink bg-ink text-white" : "border-line-strong bg-surface text-ink hover:bg-tint",
                  )}
                >
                  {PRESET_LABEL[p.id]}
                </button>
              );
            })}
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void generate();
          }}
        >
          <Label htmlFor="label-prompt">Or describe it</Label>
          <div className="mt-2 flex gap-2">
            <div className="relative min-w-0 flex-1">
              <Sparkles className="pointer-events-none absolute left-2.5 top-2 size-4 text-faint" aria-hidden />
              <input id="label-prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Describe a retailer compliance label..." className={cx(inputClass, "pl-8")} />
            </div>
            <Button type="submit" loading={generating} disabled={!prompt.trim()}>
              Generate
            </Button>
          </div>
          {notes.length > 0 && (
            <ul className="mt-2 space-y-1 rounded-md bg-warn-soft px-3 py-2 text-xs text-warn-ink">
              {notes.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
        </form>

        <div>
          <div className="flex items-center justify-between">
            <Label>Label fields</Label>
            {Object.keys(vars).length > 0 && (
              <button type="button" className="text-xs font-medium text-muted hover:text-ink" onClick={() => setVars({})}>
                Reset fields
              </button>
            )}
          </div>
          <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-3">
            {CORE_VARIABLES.map((name) => {
              const used = referenced.includes(name);
              const check = name === "sscc18" && used ? ssccCheck : undefined;
              const wide = name === "sscc18" || name === "ship_to";
              const id = `field-${name}`;
              return (
                <div key={name} className={cx("min-w-0", wide && "col-span-2")}>
                  <div className="flex items-baseline justify-between gap-2">
                    <label htmlFor={id} className={cx("text-xs font-medium", used ? "text-ink" : "text-subtle")}>
                      {FIELD_LABEL[name]}
                    </label>
                    {!used && <span className="text-xs text-subtle">Not on this label</span>}
                    {check && <span className={cx("num text-xs", check.ok ? "text-ok-ink" : "text-bad-ink")}>{checkDigitCopy(check)}</span>}
                  </div>
                  <div className="mt-1 flex gap-2">
                    <input
                      id={id}
                      value={valueOf(name)}
                      onChange={(e) => setVar(name, name === "sscc18" ? e.target.value.replace(/\D/g, "").slice(0, 18) : e.target.value)}
                      disabled={!used}
                      inputMode={name === "sscc18" || name === "qty" ? "numeric" : undefined}
                      spellCheck={false}
                      aria-invalid={check ? !check.ok : undefined}
                      className={cx(inputClass, (name === "sscc18" || name === "qty") && "num", check && !check.ok && "border-bad focus:border-bad focus:ring-bad/15")}
                    />
                    {name === "sscc18" && ssccBody && (
                      <Button onClick={() => setVar("sscc18", makeSscc18(ssccBody))} title="Works out and appends the GS1 check digit">
                        Add check digit
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {extraVars.length > 0 && (
            <Disclosure className="mt-3" summary={`${extraVars.length} more ${extraVars.length === 1 ? "field" : "fields"} on this label`}>
              <div className="grid grid-cols-2 gap-x-3 gap-y-3">
                {extraVars.map((name) => (
                  <div key={name} className="min-w-0">
                    <label htmlFor={`field-${name}`} className="block truncate text-xs font-medium text-ink">
                      {humanizeField(name)}
                    </label>
                    <input id={`field-${name}`} value={valueOf(name)} onChange={(e) => setVar(name, e.target.value)} spellCheck={false} className={cx(inputClass, "mt-1")} />
                  </div>
                ))}
              </div>
            </Disclosure>
          )}
        </div>

        <div className="border-t border-line pt-3">
          <Disclosure summary="Saved templates" meta={shownTemplates.length > 0 ? String(shownTemplates.length) : undefined} open={templatesOpen} onToggle={setTemplatesOpen}>
            <div className="flex gap-2">
              <input value={templateName} onChange={(e) => setTemplateName(e.target.value)} placeholder={defaultName()} aria-label="Template name" className={inputClass} />
              <Button disabled={!!docError} onClick={() => void saveTemplate(true)}>
                Save as new
              </Button>
            </div>
            {shownTemplates.length === 0 ? (
              <p className="mt-3 text-sm text-muted">Nothing saved yet. Save this label to reuse it on any bench.</p>
            ) : (
              <ul className="mt-3 divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
                {shownTemplates.map((t) => (
                  <li key={t.template_id} className={cx("flex items-center", activeTemplate?.id === t.template_id && "bg-tint/70")}>
                    <button type="button" className="group flex min-w-0 flex-1 items-center justify-between gap-3 py-2.5 pl-3 pr-1 text-left hover:bg-tint/70" onClick={() => loadTemplate(t)} aria-label={`Open template ${t.name}`}>
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-ink">{t.name}</span>
                        <span className="num block truncate text-xs text-muted">
                          {STANDARD_LABEL[t.standard] ?? t.standard} · v{t.version} · {new Date(t.updated_at_ms).toLocaleDateString()}
                        </span>
                      </span>
                      <RowChevron />
                    </button>
                    <IconButton aria-label={`Delete template ${t.name}`} title="Delete template" className="mx-1" onClick={() => void deleteTemplate(t)}>
                      <Trash2 className="size-3.5" aria-hidden />
                    </IconButton>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-xs text-subtle">{templateStore === "control" ? "Shared with your whole organisation." : "Kept in this browser until the control plane is reachable."}</p>
          </Disclosure>
        </div>
      </div>

      {/* ====================== Right: the label itself ====================== */}
      <Card className="min-w-0 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <Gs1Badge checks={checks} valid={validation?.valid ?? false} compiled={!!compiled} />
            <span className="num text-xs text-muted">
              {widthIn} × {heightIn} in
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button disabled={!!docError} onClick={() => void saveTemplate(false)} title={canUpdate ? `Saves version ${activeTemplate.version + 1} of “${activeTemplate.name}”` : "Saves this label as a reusable template"}>
              Save
            </Button>
            <Button
              variant="primary"
              icon={<Printer className="size-4" aria-hidden />}
              disabled={!printable || !relayAvailable}
              title={!relayAvailable ? "The print service isn't reachable right now" : !printable ? "Fix the problems listed below first" : "Prints this label to your connected label printer"}
              onClick={print}
            >
              Print label
            </Button>
          </div>
        </div>

        <LabelStage svg={shown?.svg ?? null} widthIn={widthIn} heightIn={heightIn} stale={!compiled && !!shown} />

        {(compileError || errors.length > 0 || warnings.length > 0) && (
          <ul className="space-y-1 border-t border-line px-4 py-3 text-sm" aria-label="Problems with this label">
            {compileError && <li className="text-bad-ink">{compileError}</li>}
            {errors.map((e, i) => (
              <li key={`e${i}`} className="text-bad-ink">
                {e.message}
              </li>
            ))}
            {warnings.slice(0, 4).map((w, i) => (
              <li key={`w${i}`} className="text-warn-ink">
                {w}
              </li>
            ))}
          </ul>
        )}

        <div className="border-t border-line px-4 py-2.5">
          <Disclosure summary="Developer details" meta="ZPL · JSON · DPI">
            <div className="space-y-3 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Segmented
                    ariaLabel="Code format"
                    size="sm"
                    value={codeTab}
                    onChange={setCodeTab}
                    options={[
                      { value: "zpl", label: "ZPL" },
                      { value: "json", label: "JSON" },
                    ]}
                  />
                  <Segmented
                    ariaLabel="Printhead resolution"
                    size="sm"
                    value={dpi}
                    onChange={changeDpi}
                    options={[
                      { value: 203, label: <span className="num">203 DPI</span> },
                      { value: 300, label: <span className="num">300 DPI</span> },
                    ]}
                  />
                </div>
                <span className="num text-xs text-subtle">
                  {shown ? `${shown.widthDots} × ${shown.heightDots} dots · ` : ""}
                  {engine === "wasm" ? "Rust WASM" : "TypeScript engine"}
                </span>
              </div>

              {codeTab === "zpl" ? (
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <span className="num text-xs text-muted">{shown ? `${shown.zpl.trim().split("\n").length} lines of native ZPL II` : "Nothing to show yet"}</span>
                    {shown && <CopyButton value={shown.zpl} label="Copy ZPL" />}
                  </div>
                  <CodeBlock className="max-h-[360px]">{shown?.zpl ?? ""}</CodeBlock>
                </div>
              ) : (
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <span className={cx("text-xs", docError ? "text-bad-ink" : "text-muted")}>{docError ?? "Edit the label layout directly. The preview updates as you type."}</span>
                    <CopyButton value={docText} label="Copy JSON" />
                  </div>
                  <textarea
                    aria-label="Label layout JSON"
                    value={docText}
                    onChange={(e) => editJson(e.target.value)}
                    spellCheck={false}
                    wrap="off"
                    className={cx("block h-[360px] w-full resize-y rounded-md border bg-tint px-3 py-2.5 font-mono text-xs leading-5 text-ink outline-none focus:ring-2", docError ? "border-bad focus:ring-bad/15" : "border-line focus:border-brand focus:ring-brand/15")}
                  />
                </div>
              )}
            </div>
          </Disclosure>
        </div>
      </Card>
    </div>
  );
}

function checkDigitCopy(check: Gs1Check): string {
  if (check.ok) return `Check digit ${check.actual} ✓`;
  if (check.expected !== undefined) return `Check digit should be ${check.expected}`;
  return "Needs 18 digits";
}

/** Green when every GS1 barcode on the label passes, with the exact check digit; red with the reason when one doesn't. */
function Gs1Badge({ checks, valid, compiled }: { checks: Gs1Check[]; valid: boolean; compiled: boolean }) {
  if (!compiled) {
    return (
      <Badge tone="bad">
        <CircleX className="size-3" aria-hidden />
        Can't render this label
      </Badge>
    );
  }
  const failing = checks.find((c) => !c.ok);
  if (failing) {
    const kind = failing.kind === "Other" ? `AI (${failing.ai})` : failing.kind;
    return (
      <Badge tone="bad" title={failing.error}>
        <CircleX className="size-3" aria-hidden />
        <span className="num">
          GS1-128 Invalid · {kind} {failing.expected !== undefined ? `check digit is ${failing.actual}, should be ${failing.expected}` : (failing.error ?? "is malformed")}
        </span>
      </Badge>
    );
  }
  if (!valid) {
    return (
      <Badge tone="bad">
        <CircleX className="size-3" aria-hidden />
        Label has errors
      </Badge>
    );
  }
  if (checks.length === 0) {
    return (
      <Badge tone="ok">
        <CircleCheck className="size-3" aria-hidden />
        Ready to print
      </Badge>
    );
  }
  const withDigit = checks.find((c) => c.expected !== undefined) ?? checks[0]!;
  return (
    <Badge
      tone="ok"
      title={checks
        .map((c) => `${c.kind === "Other" ? `AI (${c.ai})` : c.kind}: ${c.value ?? c.data}${c.expected !== undefined ? ` (check digit ${c.actual} ✓)` : ""}`)
        .join("\n")}
    >
      <CircleCheck className="size-3" aria-hidden />
      <span>Ready to print · Barcode verified{withDigit.expected !== undefined ? "" : ""}</span>
    </Badge>
  );
}

/** A crisp white 4×6 thermal label lying on a soft dot-grid stage. */
function LabelStage({ svg, widthIn, heightIn, stale }: { svg: string | null; widthIn: number; heightIn: number; stale: boolean }) {
  return (
    <div className="dot-grid px-6 py-8">
      <div className="relative mx-auto w-full max-w-[340px]" style={{ aspectRatio: `${widthIn} / ${heightIn}` }}>
        <div className="absolute inset-0 rounded-[5px] bg-white shadow-[0_0_0_1px_oklch(0.19_0.012_255/0.1),0_1px_2px_oklch(0.19_0.012_255/0.08),0_14px_32px_-12px_oklch(0.19_0.012_255/0.28)]" />
        {svg && (
          <div
            role="img"
            aria-label={`Label preview, ${widthIn} by ${heightIn} inches`}
            className={cx("absolute inset-0 overflow-hidden rounded-[5px] [&>svg]:block [&>svg]:h-full [&>svg]:w-full", stale && "opacity-30")}
            // The SVG is produced by our own compiler from escaped text; it never contains script.
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        )}
        {stale && (
          <div className="absolute inset-x-5 top-1/2 -translate-y-1/2 rounded-md bg-surface px-3 py-2 text-center text-sm text-bad-ink shadow-pop">Showing the last version that worked. Fix the problems below to update it.</div>
        )}
      </div>
    </div>
  );
}
