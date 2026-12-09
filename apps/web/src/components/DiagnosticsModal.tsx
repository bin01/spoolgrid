import { useEffect, useMemo, useState } from "react";
import type { JobRecord, PrinterRecord } from "@spoolgrid/protocol";
import { CircleCheck, Crosshair, ListChecks, OctagonAlert, Play, RefreshCw, ShieldAlert, ShieldCheck, Stethoscope, TriangleAlert, X } from "lucide-react";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { DIAGNOSTIC_ACTION_LABEL, diagnosePrinterRecord, type DiagnosisSeverity, type DiagnosticRpcAction } from "../lib/diagnostics";
import { HEALTH_META, TIER_META, describeFault, formatRelative, protocolLabel, shortId, stationLabel, transportLabel } from "../lib/format";
import type { Tone } from "../lib/types";
import { Dialog } from "./Dialog";
import { Button, Chip, Label, Pill, cx } from "./ui";

const SEVERITY: Record<DiagnosisSeverity, { tone: Tone; ring: string; icon: typeof OctagonAlert; label: string }> = {
  critical: { tone: "bad", ring: "bg-bad-soft ring-bad/25", icon: OctagonAlert, label: "Needs hands-on fix" },
  warning: { tone: "warn", ring: "bg-warn-soft ring-warn/25", icon: TriangleAlert, label: "Attention" },
  ok: { tone: "ok", ring: "bg-ok-soft ring-ok/20", icon: CircleCheck, label: "Healthy" },
};

const ACTION_ICON: Record<DiagnosticRpcAction, typeof Crosshair> = {
  calibrate_zpl_media: Crosshair,
  resume_printer: Play,
  refresh_telemetry: RefreshCw,
};

/** What each safe action actually puts on the wire for this printer, so operators know exactly what they're approving. */
export function wireCommandFor(action: DiagnosticRpcAction, printer: PrinterRecord): string {
  const { protocol, transport } = printer.capabilities;
  switch (action) {
    case "calibrate_zpl_media":
      return "~JC";
    case "resume_printer":
      return protocol === "zpl" ? "~PS" : transport === "cups_ipp" ? "IPP Resume-Printer" : "resume";
    case "refresh_telemetry":
      return protocol === "zpl" ? "~HS" : transport === "cups_ipp" ? "IPP Get-Printer-Attributes" : "WinSpool queue status";
  }
}

const HS_FLAGS: Array<{ key: "cover_open" | "paper_out" | "ribbon_out" | "paused" | "head_overheat"; label: string }> = [
  { key: "cover_open", label: "Head open" },
  { key: "paper_out", label: "Paper out" },
  { key: "ribbon_out", label: "Ribbon out" },
  { key: "paused", label: "Paused" },
  { key: "head_overheat", label: "Head temp" },
];

export function DiagnosticsModal({
  printer,
  jobs,
  actions,
  relayAvailable,
  now,
  onClose,
  onInspectJob,
}: {
  printer: PrinterRecord | null;
  jobs: JobRecord[];
  actions: OperatorActions;
  relayAvailable: boolean;
  now: number;
  onClose: () => void;
  onInspectJob: (jobId: string) => void;
}) {
  // Telemetry ages tick every second; diagnose against a minute-granular clock so the playbook doesn't churn.
  const minute = Math.floor(now / 60_000);
  const diagnosis = useMemo(() => (printer ? diagnosePrinterRecord(printer, jobs, minute * 60_000) : null), [printer, jobs, minute]);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [confirming, setConfirming] = useState<DiagnosticRpcAction | null>(null);

  const resetKey = `${printer?.printer_id}:${diagnosis?.issue}`;
  useEffect(() => {
    setChecked(new Set());
    setConfirming(null);
  }, [resetKey]);

  if (!printer || !diagnosis) return null;

  const sev = SEVERITY[diagnosis.severity];
  const SevIcon = sev.icon;
  const health = HEALTH_META[printer.telemetry.status];
  const tier = TIER_META[diagnosis.confirmation_tier];
  const verified = diagnosis.confirmation_tier === "device_verified";
  const zpl = printer.capabilities.protocol === "zpl";
  const recommended = diagnosis.recommended_action?.action;
  const doneCount = checked.size;

  const toggle = (i: number) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  const run = async (action: DiagnosticRpcAction) => {
    await actions.rpc(printer, action);
    setConfirming(null);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      icon={<Stethoscope className="size-4" />}
      title={<>Print Doctor · {printer.name}</>}
      subtitle={
        <span className="font-mono">
          {diagnosis.model_label} · {stationLabel(printer.station_id)} · {protocolLabel(printer.capabilities.protocol)} · {transportLabel(printer.capabilities.transport)}
        </span>
      }
      headerExtra={
        <Pill tone={health.tone} dot pulse={printer.telemetry.status !== "online"}>
          {health.label}
        </Pill>
      }
      className="max-w-[880px]"
      footer={
        <>
          <span className="text-[11px] text-fg-subtle">Deterministic knowledge base, no AI guesswork. SpoolGrid never runs OS-level or destructive commands on its own.</span>
          <Button size="sm" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      {/* Root cause */}
      <div className={cx("flex items-start gap-3 rounded-lg px-4 py-3 ring-1 ring-inset", sev.ring)} role="status">
        <SevIcon className={cx("mt-0.5 size-5 shrink-0", sev.tone === "bad" ? "text-bad" : sev.tone === "warn" ? "text-warn" : "text-ok")} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[14px] font-semibold text-fg">{diagnosis.headline}</h3>
            <Pill tone={sev.tone}>{sev.label}</Pill>
            {diagnosis.fault_reason && <Chip title="Most recent fault_reason on this printer">{diagnosis.fault_reason}</Chip>}
          </div>
          <p className="mt-1 text-[13px] leading-relaxed text-fg-muted">{diagnosis.root_cause}</p>
        </div>
      </div>

      <div className="mt-5 grid grid-cols-1 gap-5 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        {/* Physical checklist */}
        <section>
          <div className="flex items-center justify-between">
            <Label className="flex items-center gap-1.5">
              <ListChecks className="size-3.5" /> Fix it: {diagnosis.model_label}
            </Label>
            <span className="font-mono text-[11px] text-fg-subtle num">
              {doneCount}/{diagnosis.steps.length} done
            </span>
          </div>
          <ol className="mt-2.5 space-y-1.5">
            {diagnosis.steps.map((step, i) => (
              <li key={i}>
                <label
                  className={cx(
                    "flex cursor-pointer items-start gap-3 rounded-md border px-3 py-2.5 transition-colors",
                    checked.has(i) ? "border-ok/25 bg-ok-soft" : "border-ink-700 bg-ink-850 hover:border-ink-600",
                  )}
                >
                  <input type="checkbox" className="peer sr-only" checked={checked.has(i)} onChange={() => toggle(i)} />
                  <span
                    className={cx(
                      "mt-px flex size-5 shrink-0 items-center justify-center rounded-full font-mono text-[10.5px] font-semibold ring-1 ring-inset peer-focus-visible:outline-2 peer-focus-visible:outline-info",
                      checked.has(i) ? "bg-ok text-ink-950 ring-ok" : "bg-ink-800 text-fg-muted ring-ink-600",
                    )}
                    aria-hidden
                  >
                    {checked.has(i) ? "✓" : i + 1}
                  </span>
                  <span className={cx("text-[13px] leading-relaxed", checked.has(i) ? "text-fg-subtle line-through decoration-ink-500" : "text-fg")}>
                    <StepText text={step} />
                  </span>
                </label>
              </li>
            ))}
          </ol>

          {/* Human-approved safe actions */}
          <div className="mt-5">
            <Label>Safe actions (you approve each one)</Label>
            <div className="mt-2.5 space-y-2">
              {diagnosis.available_actions.map((action) => {
                const Icon = ACTION_ICON[action];
                const isRec = action === recommended;
                const wire = wireCommandFor(action, printer);
                return (
                  <div
                    key={action}
                    className={cx("rounded-md border px-3 py-2.5", isRec ? "border-info/35 bg-info-soft" : "border-ink-700 bg-ink-850")}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <Icon className={cx("size-3.5 shrink-0", isRec ? "text-info" : "text-fg-subtle")} />
                        <span className="text-[13px] font-medium text-fg">{DIAGNOSTIC_ACTION_LABEL[action]}</span>
                        <Chip>{wire}</Chip>
                        {isRec && <Pill tone="info">Recommended</Pill>}
                      </div>
                      {confirming === action ? (
                        <div className="flex items-center gap-1">
                          <Button size="xs" variant="primary" disabled={!relayAvailable} onClick={() => run(action)}>
                            Approve &amp; send {wire}
                          </Button>
                          <Button size="xs" variant="ghost" aria-label="Cancel" onClick={() => setConfirming(null)}>
                            <X className="size-3" />
                          </Button>
                        </div>
                      ) : (
                        <Button
                          size="xs"
                          variant={isRec ? "secondary" : "ghost"}
                          disabled={!relayAvailable}
                          title={relayAvailable ? undefined : "Relay unreachable: start it with pnpm dev:relay"}
                          onClick={() => setConfirming(action)}
                        >
                          Run…
                        </Button>
                      )}
                    </div>
                    {isRec && diagnosis.recommended_action && <p className="mt-1.5 text-xs leading-relaxed text-fg-muted">{diagnosis.recommended_action.rationale}</p>}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Live telemetry */}
        <aside className="space-y-4">
          <section className="rounded-lg border border-ink-700 bg-ink-850 p-3">
            <div className="flex items-center justify-between">
              <Label>{zpl ? "Live ~HS host status" : printer.capabilities.transport === "cups_ipp" ? "Live IPP state" : "Spooler state"}</Label>
              <span className="font-mono text-[10.5px] text-fg-subtle num">{formatRelative(printer.telemetry.updated_at_ms, now)}</span>
            </div>
            <ul className="mt-2.5 grid grid-cols-2 gap-1.5">
              {HS_FLAGS.map((flag) => {
                const on = diagnosis.active_flags.includes(flag.key);
                return (
                  <li
                    key={flag.key}
                    className={cx("flex items-center justify-between rounded px-2 py-1 text-[11.5px] ring-1 ring-inset", on ? "bg-bad-soft text-bad ring-bad/25" : "bg-ink-800 text-fg-subtle ring-ink-700")}
                  >
                    <span>{flag.label}</span>
                    <span className="font-mono text-[10.5px]">{on ? "1" : "0"}</span>
                  </li>
                );
              })}
              <li className="flex items-center justify-between rounded bg-ink-800 px-2 py-1 text-[11.5px] text-fg-subtle ring-1 ring-inset ring-ink-700">
                <span>{printer.capabilities.protocol === "pdf_laser" ? "Sheets" : "Labels"} left</span>
                <span className={cx("font-mono text-[10.5px] num", printer.telemetry.labels_remaining === 0 ? "text-bad" : "text-fg-muted")}>
                  {printer.telemetry.labels_remaining ?? "—"}
                </span>
              </li>
            </ul>
            {printer.telemetry.raw_hs && (
              <pre className="mt-2.5 overflow-x-auto rounded bg-ink-950 p-2 font-mono text-[10px] leading-relaxed text-fg-subtle">
                {printer.telemetry.raw_hs.replace(/\x02/g, "␂").replace(/\x03/g, "␃").replace(/\r\n/g, "\n").trim()}
              </pre>
            )}
          </section>

          <section className={cx("rounded-lg px-3 py-2.5 ring-1 ring-inset", verified ? "bg-ok-soft ring-ok/20" : "bg-warn-soft ring-warn/20")}>
            <div className="flex items-center gap-2">
              {verified ? <ShieldCheck className="size-3.5 text-ok" /> : <ShieldAlert className="size-3.5 text-warn" />}
              <span className={cx("text-[12px] font-medium", verified ? "text-ok" : "text-warn")}>{tier.label}</span>
              <span className="font-mono text-[11px] text-fg-subtle">
                {protocolLabel(printer.capabilities.protocol)} · <span className="num">{printer.capabilities.dpi}</span> DPI
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-fg-muted">{diagnosis.verification_note}</p>
          </section>

          <section>
            <Label>Recent faulted jobs</Label>
            {diagnosis.recent_faulted_jobs.length === 0 ? (
              <p className="mt-2 text-xs text-fg-subtle">No held or failed jobs on this printer.</p>
            ) : (
              <ul className="mt-2 divide-y divide-ink-700 rounded-md border border-ink-700">
                {diagnosis.recent_faulted_jobs.map((job) => (
                  <li key={job.job_id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs">
                    <button
                      type="button"
                      className="font-mono text-fg-muted underline decoration-ink-500 underline-offset-2 hover:text-fg"
                      onClick={() => {
                        onClose();
                        onInspectJob(job.job_id);
                      }}
                    >
                      {shortId(job.job_id, 12)}
                    </button>
                    <span className="truncate text-fg-subtle">{describeFault(job.fault_reason ?? (job.status === "held_agent_offline" ? "agent_offline" : job.status))}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </Dialog>
  );
}

/** Renders `backtick` spans in knowledge-base steps as inline code. */
function StepText({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith("`") && part.endsWith("`") ? (
          <code key={i} className="rounded bg-ink-750 px-1 py-px font-mono text-[11.5px] text-fg">
            {part.slice(1, -1)}
          </code>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}
