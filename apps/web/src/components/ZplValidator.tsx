import { useDeferredValue, useMemo, useRef, useState } from "react";
import { computeGs1CheckDigit, scaleZplDpi, validateZpl, type ZplValidationResult } from "@spoolgrid/protocol";
import { CircleAlert, CircleCheck, CircleX, Printer, TriangleAlert } from "lucide-react";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { explainError, relay } from "../lib/api";
import { ZPL_PRESETS } from "../lib/samples";
import { Button, Card, Code, CopyButton, Segmented, cx } from "./ui";

type Dpi = 203 | 300;

interface Gs1Diagnostic {
  ai: "00" | "01";
  kind: "SSCC-18" | "GTIN-14";
  digits: string;
  expected: number;
  actual: number;
  ok: boolean;
}

export function gs1Diagnostics(result: ZplValidationResult): Gs1Diagnostic[] {
  return result.gs1_identifiers.flatMap((id) => {
    const m = id.match(/^\((00|01)\)(\d+)$/);
    if (!m) return [];
    const ai = m[1] as "00" | "01";
    const digits = m[2]!;
    const expected = computeGs1CheckDigit(digits.slice(0, -1));
    const actual = Number.parseInt(digits.slice(-1), 10);
    return [{ ai, kind: ai === "00" ? "SSCC-18" : "GTIN-14", digits, expected, actual, ok: expected === actual }];
  });
}

const PRESET_LABEL: Record<string, string> = {
  walmart_sscc: "Valid carton label",
  corrupt_check: "Wrong check digit",
  carrier_203: "Carrier label, 203 DPI",
  narrow_300: "Barcode too narrow",
};

function CodeEditor({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const gutter = useRef<HTMLDivElement>(null);
  const lines = value.split("\n").length;
  return (
    <div className="relative flex h-full min-h-[440px] overflow-hidden bg-tint font-mono text-xs leading-5">
      <div ref={gutter} aria-hidden className="num w-11 shrink-0 select-none overflow-hidden border-r border-line py-3 pr-2.5 text-right text-faint">
        {Array.from({ length: lines }, (_, i) => (
          <div key={i}>{i + 1}</div>
        ))}
      </div>
      <textarea
        aria-label="ZPL source"
        value={value}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(e) => onChange(e.target.value)}
        onScroll={(e) => {
          if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
        }}
        className="h-full flex-1 resize-none whitespace-pre bg-transparent px-3 py-3 text-ink outline-none placeholder:text-faint focus-visible:-outline-offset-2"
        wrap="off"
        placeholder="^XA ... ^XZ"
      />
    </div>
  );
}

function ScaledDiff({ before, after }: { before: string; after: string }) {
  const a = before.split("\n");
  const b = after.split("\n");
  const changed = b.filter((line, i) => line !== a[i]).length;
  return (
    <div className="grid grid-cols-2 divide-x divide-line">
      {[
        { title: "Original", lines: a, side: "before" as const },
        { title: "Rescaled", lines: b, side: "after" as const },
      ].map((pane) => (
        <div key={pane.side} className="min-w-0">
          <div className="flex items-center justify-between border-b border-line px-4 py-2 text-xs font-medium text-muted">
            <span>{pane.title}</span>
            {pane.side === "after" && (
              <span className="num font-normal text-subtle">
                {changed} {changed === 1 ? "line" : "lines"} changed
              </span>
            )}
          </div>
          <pre className="max-h-[340px] overflow-auto bg-tint py-2 font-mono text-xs leading-5">
            {pane.lines.map((line, i) => {
              const diff = line !== (pane.side === "after" ? a[i] : b[i]);
              return (
                <div key={i} className={cx("px-4", diff && pane.side === "after" && "bg-ok-soft text-ok-ink", diff && pane.side === "before" && "bg-bad-soft text-bad-ink", !diff && "text-muted")}>
                  {line || " "}
                </div>
              );
            })}
          </pre>
        </div>
      ))}
    </div>
  );
}

/** Raw ZPL in, a plain verdict out. Runs entirely in the browser until you print. */
export function ZplValidator({ actions, relayAvailable }: { actions: OperatorActions; relayAvailable: boolean }) {
  const [presetId, setPresetId] = useState(ZPL_PRESETS[0]!.id);
  const [zpl, setZpl] = useState(ZPL_PRESETS[0]!.zpl);
  const [sourceOverride, setSourceOverride] = useState<Dpi | null>(null);
  const [edgeResult, setEdgeResult] = useState<{ ms: number; valid: boolean | null; error?: string } | null>(null);
  const deferred = useDeferredValue(zpl);

  const result = useMemo(() => validateZpl(deferred), [deferred]);
  const sourceDpi: Dpi = sourceOverride ?? result.detected_dpi_hint ?? 203;
  const targetDpi: Dpi = sourceDpi === 203 ? 300 : 203;
  const scaled = useMemo(() => scaleZplDpi(deferred, sourceDpi, targetDpi), [deferred, sourceDpi, targetDpi]);

  const diagnostics = gs1Diagnostics(result);
  const errors = result.issues.filter((i) => i.severity === "error");
  const warnings = result.issues.filter((i) => i.severity === "warning");
  const preset = ZPL_PRESETS.find((p) => p.id === presetId);
  const verdict = !result.valid ? "bad" : warnings.length > 0 ? "warn" : "ok";

  const loadPreset = (id: string) => {
    const p = ZPL_PRESETS.find((x) => x.id === id);
    if (!p) return;
    setPresetId(id);
    setZpl(p.zpl);
    setSourceOverride(null);
    setEdgeResult(null);
  };

  const crossCheck = async () => {
    try {
      const { res, result: edge } = await relay.validateZpl(zpl, sourceDpi, targetDpi);
      setEdgeResult({ ms: res.ms, valid: edge?.valid ?? null });
    } catch (err) {
      setEdgeResult({ ms: 0, valid: null, error: explainError(err) });
    }
  };

  return (
    <div className="space-y-6">
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
            <span className="text-xs font-medium text-muted">Try an example</span>
            <div className="flex flex-wrap gap-1.5">
              {ZPL_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={presetId === p.id}
                  title={p.description}
                  onClick={() => loadPreset(p.id)}
                  className={cx(
                    "inline-flex h-7 items-center rounded-full border px-3 text-xs font-medium transition-transform duration-100 active:scale-[0.98]",
                    presetId === p.id ? "border-ink bg-ink text-white" : "border-line-strong bg-surface text-ink hover:bg-tint",
                  )}
                >
                  {PRESET_LABEL[p.id] ?? p.label}
                </button>
              ))}
            </div>
          </div>
          <CopyButton value={zpl} label="Copy ZPL" />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
          <div className="min-w-0 border-b border-line lg:border-b-0 lg:border-r">
            <CodeEditor
              value={zpl}
              onChange={(v) => {
                setZpl(v);
                setPresetId("custom");
                setEdgeResult(null);
              }}
            />
          </div>

          <div className="flex min-w-0 flex-col">
            <div className={cx("flex items-start gap-3 border-b border-line px-5 py-4", verdict === "ok" ? "bg-ok-soft" : verdict === "warn" ? "bg-warn-soft" : "bg-bad-soft")} role="status">
              {verdict === "ok" ? <CircleCheck className="mt-0.5 size-5 text-ok-ink" aria-hidden /> : verdict === "warn" ? <TriangleAlert className="mt-0.5 size-5 text-warn-ink" aria-hidden /> : <CircleX className="mt-0.5 size-5 text-bad-ink" aria-hidden />}
              <div className="min-w-0">
                <div className="text-base font-semibold text-ink">{verdict === "ok" ? "Ready to print" : verdict === "warn" ? "Prints, with warnings" : "Won't pass compliance"}</div>
                <p className="num mt-0.5 text-sm text-muted">
                  {errors.length} {errors.length === 1 ? "error" : "errors"} · {warnings.length} {warnings.length === 1 ? "warning" : "warnings"} · {result.field_count} fields · {result.barcode_count} barcodes
                  {result.detected_dpi_hint ? ` · written for ${result.detected_dpi_hint} DPI` : ""}
                </p>
                {presetId !== "custom" && preset && <p className="mt-1 text-xs text-subtle">{preset.description}</p>}
              </div>
            </div>

            <div className="flex-1 space-y-6 px-5 py-4">
              <section aria-labelledby="gs1-heading">
                <h3 id="gs1-heading" className="text-sm font-semibold text-ink">
                  GS1 check digits
                </h3>
                {diagnostics.length === 0 ? (
                  <p className="mt-1.5 text-sm text-muted">No SSCC-18 or GTIN-14 barcodes found in this label.</p>
                ) : (
                  <ul className="mt-2 divide-y divide-line rounded-lg border border-line">
                    {diagnostics.map((d, i) => (
                      <li key={`${d.digits}-${i}`} className="flex items-center gap-3 px-3 py-2.5">
                        {d.ok ? <CircleCheck className="size-4 shrink-0 text-ok-ink" aria-hidden /> : <CircleX className="size-4 shrink-0 text-bad-ink" aria-hidden />}
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium text-ink">{d.kind}</div>
                          <div className="mt-0.5 truncate font-mono text-xs text-muted">
                            ({d.ai}) {d.digits.slice(0, -1)}
                            <span className={cx("rounded-sm px-0.5 font-semibold", d.ok ? "bg-ok-soft text-ok-ink" : "bg-bad-soft text-bad-ink")}>{d.digits.slice(-1)}</span>
                          </div>
                        </div>
                        <span className={cx("num shrink-0 text-xs", d.ok ? "text-ok-ink" : "text-bad-ink")}>{d.ok ? `Check digit ${d.actual} ✓` : `Is ${d.actual}, should be ${d.expected}`}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section aria-labelledby="issues-heading">
                <h3 id="issues-heading" className="text-sm font-semibold text-ink">
                  {result.issues.length === 0 ? "No problems found" : "Problems"}
                </h3>
                {result.issues.length === 0 ? (
                  <p className="mt-1.5 text-sm text-muted">Label framing, field endings, check digits and barcode widths all pass.</p>
                ) : (
                  <ul className="mt-2 space-y-2">
                    {result.issues.map((issue, i) => (
                      <li key={`${issue.code}-${i}`} className="flex items-start gap-2.5">
                        {issue.severity === "error" ? <CircleAlert className="mt-0.5 size-4 shrink-0 text-bad-ink" aria-hidden /> : <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn-ink" aria-hidden />}
                        <div className="min-w-0">
                          <div className="text-sm text-ink">{issue.message}</div>
                          <Code className="mt-1 inline-block">{issue.code}</Code>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
              <Button
                variant="primary"
                icon={<Printer className="size-4" aria-hidden />}
                disabled={!relayAvailable || !result.valid}
                title={!result.valid ? "Fix the errors before printing" : relayAvailable ? "Prints on the Zebra at Bench 4, resized for its 300 DPI printhead" : "The print service isn't reachable right now"}
                onClick={() => actions.printLabel(zpl, sourceDpi)}
              >
                Print to Bench 4
              </Button>
              <Button variant="ghost" disabled={!relayAvailable} onClick={crossCheck} title="Runs the same checks on the relay and compares the verdict">
                Check on the relay
              </Button>
              {edgeResult && (
                <span className="text-xs text-muted" role="status">
                  {edgeResult.error ? (
                    <span className="text-bad-ink">{edgeResult.error}</span>
                  ) : (
                    <>
                      Relay agrees: <span className={edgeResult.valid === false ? "font-medium text-bad-ink" : "font-medium text-ok-ink"}>{edgeResult.valid === false ? "invalid" : "valid"}</span> <span className="num">in {edgeResult.ms} ms</span>
                    </>
                  )}
                </span>
              )}
            </div>
          </div>
        </div>
      </Card>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-2.5">
          <div className="min-w-0">
            <h2 className="num text-base font-semibold text-ink">
              Rescaled for a {targetDpi} DPI printhead
            </h2>
            <p className="text-sm text-muted">What the relay sends when the label and the printer don't match. Positions, fonts and barcode widths are all resized.</p>
          </div>
          <div className="flex items-center gap-2">
            <Segmented
              ariaLabel="Label was written for"
              size="sm"
              value={sourceDpi}
              onChange={(d) => setSourceOverride(d)}
              options={[
                { value: 203, label: <span className="num">From 203</span> },
                { value: 300, label: <span className="num">From 300</span> },
              ]}
            />
            <CopyButton value={scaled} label="Copy rescaled" />
          </div>
        </div>
        <ScaledDiff before={deferred} after={scaled} />
        {result.detected_dpi_hint && sourceOverride && sourceOverride !== result.detected_dpi_hint && (
          <div className="num border-t border-line bg-warn-soft px-4 py-2 text-xs text-warn-ink">This label's width setting suggests it was written for {result.detected_dpi_hint} DPI.</div>
        )}
      </Card>
    </div>
  );
}
