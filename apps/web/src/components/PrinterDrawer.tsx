import { useEffect, useMemo, useState } from "react";
import type { JobRecord, PrinterRecord } from "@spoolgrid/protocol";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { diagnosePrinterRecord, type DiagnosticRpcAction } from "../lib/diagnostics";
import { HEALTH_META, JOB_STATUS_META, documentLabel, formatRelative, isBackupPrinter, mediaLabel, printerDisplayName, printerRolesLabel, protocolSentence, stationLabel } from "../lib/format";
import { Drawer } from "./Dialog";
import { JobStatus } from "./JobTable";
import { Button, Code, Detail, Disclosure, RowChevron, Status, cx } from "./ui";

/** What each safe action actually puts on the wire for this printer, so operators know exactly what they're approving. */
export function wireCommandFor(action: DiagnosticRpcAction, printer: Pick<PrinterRecord, "capabilities">): string {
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

const ACTION_LABEL: Record<DiagnosticRpcAction, string> = {
  calibrate_zpl_media: "Calibrate media",
  refresh_telemetry: "Refresh status",
  resume_printer: "Resume printer",
};

const ACTION_ORDER: DiagnosticRpcAction[] = ["calibrate_zpl_media", "refresh_telemetry", "resume_printer"];

const FLAGS: Array<{ key: "cover_open" | "paper_out" | "ribbon_out" | "paused" | "head_overheat"; label: string }> = [
  { key: "cover_open", label: "Lid open" },
  { key: "paper_out", label: "Paper out" },
  { key: "ribbon_out", label: "Ribbon out" },
  { key: "paused", label: "Paused" },
  { key: "head_overheat", label: "Head too hot" },
];

/**
 * Printer inspector and Print Doctor. The row on the packing floor shows four calm facts;
 * everything an engineer might want (model, protocol, raw telemetry, safe commands) lives here.
 */
export function PrinterDrawer({
  printer,
  jobs,
  actions,
  relayAvailable,
  now,
  onClose,
  onInspectJob,
  onPrintFile,
}: {
  printer: PrinterRecord | null;
  jobs: JobRecord[];
  actions: OperatorActions;
  relayAvailable: boolean;
  now: number;
  onClose: () => void;
  onInspectJob: (jobId: string) => void;
  onPrintFile?: (printerId: string) => void;
}) {
  // Telemetry ages tick every second; diagnose against a minute-granular clock so the checklist doesn't churn.
  const minute = Math.floor(now / 60_000);
  const diagnosis = useMemo(() => (printer ? diagnosePrinterRecord(printer, jobs, minute * 60_000) : null), [printer, jobs, minute]);
  const [checked, setChecked] = useState<Set<number>>(new Set());

  const resetKey = `${printer?.printer_id}:${diagnosis?.issue}`;
  useEffect(() => setChecked(new Set()), [resetKey]);

  if (!printer || !diagnosis) return null;

  const caps = printer.capabilities;
  const telemetry = printer.telemetry;
  const health = HEALTH_META[telemetry.status];
  const healthy = diagnosis.severity === "ok";
  const verified = diagnosis.confirmation_tier === "device_verified";
  const zpl = caps.protocol === "zpl";
  const recommended = diagnosis.recommended_action?.action;
  const available = ACTION_ORDER.filter((a) => diagnosis.available_actions.includes(a));

  const toggle = (i: number) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  const run = (action: DiagnosticRpcAction) => (action === "resume_printer" ? actions.fixAndResume(printer) : actions.rpc(printer, action));

  return (
    <Drawer
      open
      onClose={onClose}
      label="Printer inspector"
      header={
        <>
          <Status tone={health.tone} className={cx(!healthy && health.tone === "bad" && "font-medium")}>
            {health.label}
          </Status>
          <h2 className="mt-2 truncate text-lg font-semibold text-ink">{printerDisplayName(printer.name)}</h2>
          <p className="mt-0.5 text-sm text-muted">
            {stationLabel(printer.station_id)}
            {isBackupPrinter(printer.name) && " · Backup"} · {printerRolesLabel(printer.roles)}
          </p>
        </>
      }
      footer={
        onPrintFile && relayAvailable ? (
          <Button variant="primary" onClick={() => onPrintFile(printer.printer_id)}>
            Print a file to this printer
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-7">
        {/* Diagnosis */}
        <section aria-labelledby="doctor-heading">
          <h3 id="doctor-heading" className="text-sm font-semibold text-ink">
            Print Doctor
          </h3>
          <div className={cx("mt-2 rounded-lg px-4 py-3", healthy ? "bg-tint" : diagnosis.severity === "critical" ? "bg-bad-soft" : "bg-warn-soft")} role="status">
            <div className={cx("text-sm font-medium", healthy ? "text-ink" : diagnosis.severity === "critical" ? "text-bad-ink" : "text-warn-ink")}>{diagnosis.headline}</div>
            <p className="mt-0.5 text-sm text-muted">{diagnosis.root_cause}</p>
          </div>

          {diagnosis.steps.length > 0 && (
            <>
              <div className="mt-4 flex items-baseline justify-between">
                <span className="text-xs font-medium text-muted">{healthy ? "Routine checks" : "Fix it, step by step"}</span>
                <span className="num text-xs text-subtle">
                  {checked.size} of {diagnosis.steps.length} done
                </span>
              </div>
              <ol className="mt-2 space-y-1">
                {diagnosis.steps.map((step, i) => {
                  const done = checked.has(i);
                  return (
                    <li key={i}>
                      <label className="flex cursor-pointer items-start gap-3 rounded-md px-2 py-2 hover:bg-tint">
                        <input type="checkbox" className="peer sr-only" checked={done} onChange={() => toggle(i)} />
                        <span
                          aria-hidden
                          className={cx(
                            "num mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-2xs font-semibold peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-brand",
                            done ? "bg-ok-soft text-ok-ink" : "border border-line-strong bg-surface text-muted",
                          )}
                        >
                          {done ? "✓" : i + 1}
                        </span>
                        <span className={cx("text-sm", done ? "text-subtle line-through decoration-line-strong" : "text-ink")}>
                          <StepText text={step} />
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ol>
            </>
          )}

          <div className="mt-4 text-xs font-medium text-muted">Safe actions</div>
          <div className="mt-2 flex flex-wrap gap-2">
            {available.map((action) => (
              <Button
                key={action}
                variant={action === recommended ? "primary" : "secondary"}
                disabled={!relayAvailable}
                title={relayAvailable ? `Sends ${wireCommandFor(action, printer)} to this printer` : "The print service isn't reachable right now"}
                onClick={() => run(action)}
              >
                {ACTION_LABEL[action]}
              </Button>
            ))}
          </div>
          <p className="mt-2 text-xs text-subtle">
            {diagnosis.recommended_action ? `${diagnosis.recommended_action.rationale} ` : ""}
            Each button sends one command ({available.map((a, i) => (
              <span key={a}>
                {i > 0 && ", "}
                <Code className="px-1 py-0">{wireCommandFor(a, printer)}</Code>
              </span>
            ))}
            ) and nothing else.
          </p>
        </section>

        {/* Facts */}
        <section aria-labelledby="printer-details-heading">
          <h3 id="printer-details-heading" className="text-sm font-semibold text-ink">
            Details
          </h3>
          <dl className="mt-1.5 divide-y divide-line">
            <Detail label="Model">{printer.model}</Detail>
            <Detail label="Resolution">
              <span className="num">{caps.dpi} DPI</span>
            </Detail>
            <Detail label="Media">
              <span className="num">{mediaLabel(caps)}</span>
            </Detail>
            <Detail label="Protocol">{protocolSentence(caps)}</Detail>
            <Detail label={caps.protocol === "pdf_laser" ? "Sheets remaining" : "Labels remaining"}>
              <span className={cx("num", telemetry.labels_remaining === 0 && "font-medium text-bad-ink")}>{telemetry.labels_remaining?.toLocaleString() ?? "Not reported"}</span>
            </Detail>
            <Detail label="Telemetry">
              <span className="num">Updated {formatRelative(telemetry.updated_at_ms, now)}</span>
            </Detail>
            <Detail label="Confirmation">{JOB_STATUS_META[verified ? "device_verified_printed" : "spooled_to_os"].label}</Detail>
          </dl>
          <p className="mt-2 text-xs text-subtle">{diagnosis.verification_note}</p>
        </section>

        {/* Recent trouble */}
        {diagnosis.recent_faulted_jobs.length > 0 && (
          <section aria-labelledby="printer-jobs-heading">
            <h3 id="printer-jobs-heading" className="text-sm font-semibold text-ink">
              Paused or failed here recently
            </h3>
            <ul className="mt-2 divide-y divide-line overflow-hidden rounded-lg border border-line">
              {diagnosis.recent_faulted_jobs.map((job) => (
                <li key={job.job_id}>
                  <button type="button" className="group flex w-full items-center justify-between gap-4 px-3 py-2.5 text-left hover:bg-tint/70" onClick={() => onInspectJob(job.job_id)}>
                    <span className="truncate text-sm font-medium text-ink">{documentLabel(job.role)}</span>
                    <span className="flex shrink-0 items-center gap-3">
                      <JobStatus job={job} />
                      <RowChevron />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Raw wire detail, closed by default */}
        <Disclosure summary={zpl ? "Raw ~HS telemetry" : caps.transport === "cups_ipp" ? "Raw IPP telemetry" : "Raw spooler telemetry"} meta={`Updated ${formatRelative(telemetry.updated_at_ms, now)}`}>
          <ul className="grid grid-cols-2 gap-x-6 gap-y-1 font-mono text-xs">
            {FLAGS.map((flag) => {
              const on = diagnosis.active_flags.includes(flag.key);
              return (
                <li key={flag.key} className="flex items-center justify-between">
                  <span className="text-muted">{flag.key}</span>
                  <span className={on ? "font-semibold text-bad-ink" : "text-subtle"}>{on ? "1" : "0"}</span>
                </li>
              );
            })}
            <li className="flex items-center justify-between">
              <span className="text-muted">printer_id</span>
              <span className="truncate text-subtle">{printer.printer_id}</span>
            </li>
          </ul>
          {telemetry.raw_hs ? (
            <pre className="mt-3 overflow-x-auto rounded-md border border-line bg-tint px-3 py-2.5 font-mono text-xs leading-5 text-ink">
              {telemetry.raw_hs.replace(/\x02/g, "␂").replace(/\x03/g, "␃").replace(/\r\n/g, "\n").trim()}
            </pre>
          ) : (
            <p className="mt-3 text-xs text-subtle">This printer doesn't send a raw status string. The flags above come from its print queue.</p>
          )}
        </Disclosure>
      </div>
    </Drawer>
  );
}

/** Renders `backtick` spans in knowledge-base steps as inline code. */
function StepText({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith("`") && part.endsWith("`") ? (
          <Code key={i} className="px-1 py-0 text-ink">
            {part.slice(1, -1)}
          </Code>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}
