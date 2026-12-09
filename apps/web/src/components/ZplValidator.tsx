import { useDeferredValue, useMemo, useRef, useState } from "react";
import { computeGs1CheckDigit, scaleZplDpi, validateZpl, type ZplValidationResult } from "@spoolgrid/protocol";
import { ArrowRightLeft, CheckCircle2, CircleAlert, CircleX, Printer, ScanBarcode, ServerCog, TriangleAlert } from "lucide-react";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { describeError, relay } from "../lib/api";
import { ZPL_PRESETS } from "../lib/samples";
import { Button, Chip, CopyButton, Label, Panel, PanelHeader, Pill, cx } from "./ui";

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

function CodeEditor({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const gutter = useRef<HTMLDivElement>(null);
  const lines = value.split("\n").length;
  return (
    <div className="relative flex h-full min-h-[420px] overflow-hidden bg-ink-950 font-mono text-[12px] leading-[20px]">
      <div ref={gutter} aria-hidden className="w-11 shrink-0 select-none overflow-hidden border-r border-ink-750 py-3 pr-2.5 text-right text-fg-faint num">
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
        className="h-full flex-1 resize-none whitespace-pre bg-transparent px-3 py-3 text-fg outline-none placeholder:text-fg-faint"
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
    <div className="grid grid-cols-2 divide-x divide-ink-700">
      {[
        { title: "Source", lines: a, side: "before" as const },
        { title: "Scaled", lines: b, side: "after" as const },
      ].map((pane) => (
        <div key={pane.side} className="min-w-0">
          <div className="flex items-center justify-between border-b border-ink-700 px-3 py-1.5 text-[10.5px] font-medium uppercase tracking-[0.08em] text-fg-subtle">
            <span>{pane.title}</span>
            {pane.side === "after" && (
              <span className="normal-case tracking-normal text-fg-faint">
                <span className="num">{changed}</span> line{changed === 1 ? "" : "s"} rescaled
              </span>
            )}
          </div>
          <pre className="max-h-[340px] overflow-auto bg-ink-950 py-2 font-mono text-[11px] leading-[18px]">
            {pane.lines.map((line, i) => {
              const diff = line !== (pane.side === "after" ? a[i] : b[i]);
              return (
                <div
                  key={i}
                  className={cx(
                    "px-3",
                    diff && pane.side === "after" && "bg-ok-soft text-ok",
                    diff && pane.side === "before" && "bg-bad-soft text-fg-muted",
                    !diff && "text-fg-subtle",
                  )}
                >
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

export function ZplValidator({ actions, relayAvailable }: { actions: OperatorActions; relayAvailable: boolean }) {
  const [presetId, setPresetId] = useState(ZPL_PRESETS[0]!.id);
  const [zpl, setZpl] = useState(ZPL_PRESETS[0]!.zpl);
  const [sourceOverride, setSourceOverride] = useState<Dpi | null>(null);
  const [edgeResult, setEdgeResult] = useState<{ ms: number; valid: boolean | null; error?: string } | null>(null);
  const deferred = useDeferredValue(zpl);

  const { result, validateMs } = useMemo(() => {
    const t0 = performance.now();
    const r = validateZpl(deferred);
    return { result: r, validateMs: performance.now() - t0 };
  }, [deferred]);
  const sourceDpi: Dpi = sourceOverride ?? result.detected_dpi_hint ?? 203;
  const targetDpi: Dpi = sourceDpi === 203 ? 300 : 203;
  const { scaled, scaleMs } = useMemo(() => {
    const t0 = performance.now();
    const out = scaleZplDpi(deferred, sourceDpi, targetDpi);
    return { scaled: out, scaleMs: performance.now() - t0 };
  }, [deferred, sourceDpi, targetDpi]);
  const elapsed = validateMs + scaleMs;

  const diagnostics = gs1Diagnostics(result);
  const errors = result.issues.filter((i) => i.severity === "error");
  const warnings = result.issues.filter((i) => i.severity === "warning");
  const preset = ZPL_PRESETS.find((p) => p.id === presetId);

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
      setEdgeResult({ ms: 0, valid: null, error: describeError(err) });
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-fg">ZPL &amp; GS1-128 Compliance Validator</h1>
          <p className="mt-1 max-w-2xl text-[13px] text-fg-subtle">
            Runs <code className="font-mono text-fg-muted">validateZpl()</code> and <code className="font-mono text-fg-muted">scaleZplDpi()</code> from{" "}
            <code className="font-mono text-fg-muted">@spoolgrid/protocol</code> directly in your browser — the exact code the edge relay runs. Nothing leaves this tab until you
            print.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1 rounded-lg bg-ink-900 p-1 ring-1 ring-inset ring-ink-700">
          {ZPL_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => loadPreset(p.id)}
              className={cx(
                "h-7 rounded-md px-2.5 text-xs transition-colors",
                presetId === p.id ? "bg-ink-700 text-fg" : "text-fg-subtle hover:text-fg-muted",
              )}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      <Panel className="overflow-hidden">
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
          {/* Editor */}
          <div className="flex min-w-0 flex-col border-b border-ink-700 lg:border-r lg:border-b-0">
            <div className="flex items-center justify-between gap-3 border-b border-ink-700 px-4 py-2.5">
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-fg">label.zpl</div>
                <div className="truncate text-[11.5px] text-fg-subtle">{presetId === "custom" ? "Custom ZPL" : preset?.description}</div>
              </div>
              <div className="flex items-center gap-1">
                <CopyButton value={zpl} />
              </div>
            </div>
            <CodeEditor
              value={zpl}
              onChange={(v) => {
                setZpl(v);
                setPresetId("custom");
                setEdgeResult(null);
              }}
            />
          </div>

          {/* Results */}
          <div className="flex min-w-0 flex-col">
            <div
              className={cx(
                "flex items-center justify-between gap-3 border-b px-4 py-3",
                result.valid ? (warnings.length ? "border-warn/25 bg-warn-soft" : "border-ok/25 bg-ok-soft") : "border-bad/25 bg-bad-soft",
              )}
            >
              <div className="flex items-center gap-2.5">
                {result.valid ? (
                  warnings.length ? (
                    <TriangleAlert className="size-5 text-warn" />
                  ) : (
                    <CheckCircle2 className="size-5 text-ok" />
                  )
                ) : (
                  <CircleX className="size-5 text-bad" />
                )}
                <div>
                  <div className="text-[14px] font-semibold text-fg">
                    {result.valid ? (warnings.length ? "Valid with warnings" : "Compliant") : "Rejected"}
                  </div>
                  <div className="text-[11.5px] text-fg-subtle">
                    {errors.length} error{errors.length === 1 ? "" : "s"} · {warnings.length} warning{warnings.length === 1 ? "" : "s"}
                  </div>
                </div>
              </div>
              <span className="font-mono text-[11px] text-fg-subtle num" title="In-browser validation + DPI scaling time">
                {elapsed < 1 ? "<1" : elapsed.toFixed(1)} ms · local
              </span>
            </div>

            <div className="grid grid-cols-3 divide-x divide-ink-700 border-b border-ink-700">
              <Stat label="Detected DPI" value={result.detected_dpi_hint ? `${result.detected_dpi_hint}` : "—"} hint={result.detected_dpi_hint ? "from ^PW" : "no ^PW"} />
              <Stat label="Fields" value={String(result.field_count)} hint="^FD … ^FS" />
              <Stat label="Barcodes" value={String(result.barcode_count)} hint="^B*" />
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto p-4">
              <div>
                <Label className="flex items-center gap-1.5">
                  <ScanBarcode className="size-3.5" /> GS1 check digits (Mod-10)
                </Label>
                {diagnostics.length === 0 ? (
                  <p className="mt-2 text-xs text-fg-subtle">No GS1-128 SSCC-18 (00) or GTIN-14 (01) application identifiers found in ^FD fields.</p>
                ) : (
                  <ul className="mt-2 divide-y divide-ink-750 rounded-md border border-ink-700">
                    {diagnostics.map((d, i) => (
                      <li key={`${d.digits}-${i}`} className="flex items-center gap-3 px-3 py-2">
                        {d.ok ? <CheckCircle2 className="size-4 shrink-0 text-ok" /> : <CircleX className="size-4 shrink-0 text-bad" />}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-fg">{d.kind}</span>
                            <Chip>AI ({d.ai})</Chip>
                          </div>
                          <div className="mt-1 font-mono text-[12px] text-fg-muted num">
                            ({d.ai}) {d.digits.slice(0, -1)}
                            <span className={cx("rounded-sm px-0.5", d.ok ? "bg-ok-soft text-ok" : "bg-bad-soft text-bad")}>{d.digits.slice(-1)}</span>
                          </div>
                        </div>
                        <div className="text-right font-mono text-[11px] num">
                          {d.ok ? (
                            <span className="text-ok">check {d.actual} ✓</span>
                          ) : (
                            <span className="text-bad">
                              got {d.actual} · expected {d.expected}
                            </span>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div>
                <Label>Diagnostics</Label>
                {result.issues.length === 0 ? (
                  <p className="mt-2 flex items-center gap-1.5 text-xs text-ok">
                    <CheckCircle2 className="size-3.5" /> ^XA/^XZ framing, field terminators, check digits and barcode module widths all pass.
                  </p>
                ) : (
                  <ul className="mt-2 space-y-1.5">
                    {result.issues.map((issue, i) => (
                      <li
                        key={`${issue.code}-${i}`}
                        className={cx(
                          "flex items-start gap-2 rounded-md px-2.5 py-2 ring-1 ring-inset",
                          issue.severity === "error" ? "bg-bad-soft ring-bad/20" : "bg-warn-soft ring-warn/20",
                        )}
                      >
                        {issue.severity === "error" ? <CircleAlert className="mt-px size-3.5 shrink-0 text-bad" /> : <TriangleAlert className="mt-px size-3.5 shrink-0 text-warn" />}
                        <div className="min-w-0">
                          <div className={cx("font-mono text-[11px] font-medium", issue.severity === "error" ? "text-bad" : "text-warn")}>{issue.code}</div>
                          <div className="mt-0.5 text-xs leading-relaxed text-fg-muted">{issue.message}</div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-ink-700 pt-4">
                <Button
                  variant="primary"
                  icon={<Printer className="size-3.5" />}
                  disabled={!relayAvailable || !result.valid}
                  title={!result.valid ? "Fix validation errors before printing" : relayAvailable ? "POST /v1/jobs → Zebra ZD421 (Bench 04), auto-transcoded to 300 DPI" : "Relay offline"}
                  onClick={() => actions.printZplLive(zpl, sourceDpi)}
                >
                  Print Live to Bench 04
                </Button>
                <Button variant="ghost" icon={<ServerCog className="size-3.5" />} disabled={!relayAvailable} onClick={crossCheck}>
                  Cross-check on edge
                </Button>
                {edgeResult && (
                  <span className="text-[11px] text-fg-subtle">
                    {edgeResult.error ? (
                      <span className="text-bad">{edgeResult.error}</span>
                    ) : (
                      <>
                        relay says{" "}
                        <span className={edgeResult.valid ? "text-ok" : edgeResult.valid === false ? "text-bad" : "text-fg-muted"}>
                          {edgeResult.valid === null ? "ok" : edgeResult.valid ? "valid" : "invalid"}
                        </span>{" "}
                        in <span className="num">{edgeResult.ms} ms</span>
                      </>
                    )}
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
      </Panel>

      <Panel className="overflow-hidden">
        <PanelHeader
          icon={<ArrowRightLeft className="size-4" />}
          title={
            <span>
              DPI Transcode Preview · <span className="font-mono num">{sourceDpi}</span> → <span className="font-mono num">{targetDpi}</span> DPI
            </span>
          }
          subtitle="Rescales ^FO/^FT, ^PW/^LL, ^GB, ^BY, ^BC, ^A, ^CF and ^BQ — identical to the relay's auto_transcode step"
          actions={
            <>
              <div className="flex items-center rounded-md bg-ink-850 p-0.5 ring-1 ring-inset ring-ink-700">
                {([203, 300] as const).map((dpi) => (
                  <button
                    key={dpi}
                    type="button"
                    onClick={() => setSourceOverride(dpi)}
                    className={cx("h-6 rounded-[5px] px-2 font-mono text-[11px] num", sourceDpi === dpi ? "bg-ink-700 text-fg" : "text-fg-subtle hover:text-fg-muted")}
                  >
                    from {dpi}
                  </button>
                ))}
              </div>
              <CopyButton value={scaled} label="Copy scaled" />
            </>
          }
        />
        <ScaledDiff before={deferred} after={scaled} />
        {result.detected_dpi_hint && sourceOverride && sourceOverride !== result.detected_dpi_hint && (
          <div className="border-t border-ink-700 px-4 py-2 text-[11.5px] text-warn">
            <Pill tone="warn">Heads up</Pill> <span className="ml-1.5">^PW suggests this label was authored for {result.detected_dpi_hint} DPI.</span>
          </div>
        )}
      </Panel>
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="px-4 py-3">
      <Label>{label}</Label>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="font-mono text-[18px] font-semibold text-fg num">{value}</span>
        <span className="text-[11px] text-fg-faint">{hint}</span>
      </div>
    </div>
  );
}
