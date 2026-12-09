import { useEffect, useState, type ReactNode } from "react";
import type { JobRecord, PrinterRecord } from "@spoolgrid/protocol";
import { AlertTriangle, ArrowRight, Cloud, Cpu, Printer, RotateCcw, X } from "lucide-react";
import type { OperatorActions } from "../hooks/useOperatorActions";
import {
  TIER_META,
  describeFault,
  formatBytes,
  formatClock,
  formatMs,
  isHeld,
  isPrinted,
  latencyHops,
  roleLabel,
  stationLabel,
  totalLatency,
  type LatencyHop,
} from "../lib/format";
import { recallJob } from "../lib/jobCache";
import { JobStatusPill } from "./JobTable";
import { Button, Chip, CopyButton, KeyValue, Label, cx } from "./ui";

const HOP_STYLE: Record<LatencyHop["key"], { bar: string; icon: ReactNode }> = {
  cloud: { bar: "bg-info", icon: <Cloud className="size-3.5" /> },
  agent: { bar: "bg-fg-muted", icon: <Cpu className="size-3.5" /> },
  hardware: { bar: "bg-ok", icon: <Printer className="size-3.5" /> },
};

function Waterfall({ job }: { job: JobRecord }) {
  const hops = latencyHops(job);
  const total = Math.max(1, hops.reduce((acc, h) => acc + (h.ms ?? 0), 0));
  const end = totalLatency(job);

  return (
    <div>
      <div className="flex items-baseline justify-between">
        <Label>Hop-by-hop latency</Label>
        <span className="font-mono text-xs text-fg num">
          {formatMs(end)} <span className="text-fg-subtle">end-to-end</span>
        </span>
      </div>
      <div className="mt-3 space-y-2.5">
        {hops.map((hop, i) => (
          <div key={hop.key} className="grid grid-cols-[196px_minmax(0,1fr)_64px] items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="text-fg-subtle">{HOP_STYLE[hop.key].icon}</span>
              <div className="min-w-0 leading-tight">
                <div className="text-[12.5px] text-fg">{hop.label}</div>
                <div className="truncate text-[10.5px] text-fg-subtle">{hop.detail}</div>
              </div>
            </div>
            <div className="relative h-5 rounded bg-ink-800">
              {/* grid ticks */}
              <div className="pointer-events-none absolute inset-0 flex justify-between px-px">
                {[0, 1, 2, 3, 4].map((t) => (
                  <span key={t} className="h-full w-px bg-ink-700/70" />
                ))}
              </div>
              {hop.ms !== undefined ? (
                <span
                  className={cx("absolute top-1 bottom-1 rounded-[3px] transition-all duration-500", HOP_STYLE[hop.key].bar)}
                  style={{
                    left: `${(hop.offset / total) * 100}%`,
                    width: `max(3px, ${(hop.ms / total) * 100}%)`,
                  }}
                />
              ) : (
                <span className="absolute inset-y-0 left-2 flex items-center text-[10.5px] text-fg-faint">{i === 0 ? "awaiting dispatch" : "pending"}</span>
              )}
            </div>
            <span className={cx("text-right font-mono text-xs num", hop.ms === undefined ? "text-fg-faint" : "text-fg")}>{formatMs(hop.ms)}</span>
          </div>
        ))}
      </div>
      <div className="mt-3 flex items-center gap-1.5 text-[11px] text-fg-subtle">
        <span>API</span>
        <ArrowRight className="size-3" />
        <span>SiteRelayDO</span>
        <ArrowRight className="size-3" />
        <span>Bench agent</span>
        <ArrowRight className="size-3" />
        <span>{job.printer_name ?? "printer"}</span>
      </div>
    </div>
  );
}

export function JobDrawer({
  job,
  printers,
  actions,
  onClose,
}: {
  job: JobRecord | null;
  printers: PrinterRecord[];
  actions: OperatorActions;
  onClose: () => void;
}) {
  const [confirmReprint, setConfirmReprint] = useState(false);

  useEffect(() => {
    setConfirmReprint(false);
  }, [job?.job_id]);

  useEffect(() => {
    if (!job) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [job, onClose]);

  if (!job) return null;

  const printer = printers.find((p) => p.printer_id === job.printer_id);
  const tier = job.confirmation_tier ? TIER_META[job.confirmation_tier] : undefined;
  const canReprintLocally = !!recallJob(job.job_id);
  const alreadyPrinted = isPrinted(job.status);
  const t = job.transcode;

  const reprint = async () => {
    if (alreadyPrinted && !confirmReprint) {
      setConfirmReprint(true);
      return;
    }
    await actions.reprint(job);
    setConfirmReprint(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={`Job ${job.job_id}`}>
      <button type="button" aria-label="Close" className="absolute inset-0 animate-fade-in bg-black/50 backdrop-blur-[1px]" onClick={onClose} />
      <aside className="relative flex h-full w-full max-w-[560px] animate-slide-in flex-col border-l border-ink-700 bg-ink-900 shadow-2xl shadow-black/50">
        {/* Header */}
        <header className="flex items-start justify-between gap-4 border-b border-ink-700 px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <JobStatusPill job={job} />
              {tier && (
                <span className={cx("text-[11.5px]", tier.tone === "ok" ? "text-ok" : "text-warn")} title={tier.hint}>
                  {tier.label}
                </span>
              )}
            </div>
            <div className="mt-2 flex items-center gap-1">
              <h2 className="truncate font-mono text-[13px] text-fg">{job.job_id}</h2>
              <CopyButton value={job.job_id} />
            </div>
            <p className="mt-0.5 text-xs text-fg-subtle">
              {roleLabel(job.role)} · {job.printer_name ?? job.printer_id ?? "unassigned"} · {stationLabel(job.station_id ?? printer?.station_id)}
            </p>
          </div>
          <button type="button" onClick={onClose} className="rounded p-1 text-fg-subtle hover:bg-ink-750 hover:text-fg" aria-label="Close drawer">
            <X className="size-4" />
          </button>
        </header>

        <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
          {job.fault_reason && (
            <div className={cx("flex items-start gap-2.5 rounded-md px-3 py-2.5 ring-1 ring-inset", isHeld(job.status) || job.status === "failed" ? "bg-bad-soft ring-bad/25" : "bg-ink-800 ring-ink-600")}>
              <AlertTriangle className={cx("mt-px size-4 shrink-0", isHeld(job.status) || job.status === "failed" ? "text-bad" : "text-fg-subtle")} />
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-fg">{describeFault(job.fault_reason)}</div>
                <div className="mt-0.5 font-mono text-[11px] text-fg-subtle">fault_reason: {job.fault_reason}</div>
              </div>
            </div>
          )}

          <Waterfall job={job} />

          {tier && (
            <div className="rounded-md border border-ink-700 bg-ink-850 px-3 py-2.5 text-xs leading-relaxed text-fg-muted">
              <span className={tier.tone === "ok" ? "text-ok" : "text-warn"}>{tier.label}.</span> {tier.hint}
            </div>
          )}

          <div>
            <Label>Transcode</Label>
            <div className="mt-2 rounded-md border border-ink-700 bg-ink-850 p-3">
              <div className="grid grid-cols-3 gap-3">
                <KeyValue label="Applied">{t.applied ? "Yes" : "Passthrough"}</KeyValue>
                <KeyValue label="Output" mono>
                  {t.output_format}
                </KeyValue>
                <KeyValue label="DPI" mono>
                  {t.source_dpi && t.target_dpi ? (
                    <span className="num">
                      {t.source_dpi} → {t.target_dpi}
                    </span>
                  ) : t.target_dpi ? (
                    <span className="num">{t.target_dpi} target</span>
                  ) : (
                    "—"
                  )}
                </KeyValue>
              </div>
              {t.operations.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-1">
                  {t.operations.map((op) => (
                    <Chip key={op}>{op}</Chip>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-x-4 gap-y-4">
            <KeyValue label="Idempotency key" mono>
              {job.idempotency_key ?? <span className="text-fg-faint">none</span>}
            </KeyValue>
            <KeyValue label="Bundle" mono>
              {job.bundle_id ?? <span className="text-fg-faint">—</span>}
            </KeyValue>
            <KeyValue label="Failover policy" mono>
              {job.failover_strategy}
            </KeyValue>
            <KeyValue label="Copies · payload" mono>
              <span className="num">
                {job.copies} · {formatBytes(job.payload_bytes)}
              </span>
            </KeyValue>
            <KeyValue label="Agent" mono>
              {job.agent_id ?? "—"}
            </KeyValue>
            <KeyValue label="Blob" mono>
              {job.blob_key ? "R2 (HMAC-signed)" : "inline (purged on print)"}
            </KeyValue>
            <KeyValue label="Created" mono>
              <span className="num">{formatClock(job.latency.created_at_ms)}</span>
            </KeyValue>
            <KeyValue label="Completed" mono>
              <span className="num">{formatClock(job.latency.completed_at_ms)}</span>
            </KeyValue>
          </div>

          {job.metadata && Object.keys(job.metadata).length > 0 && (
            <div>
              <Label>Metadata</Label>
              <dl className="mt-2 divide-y divide-ink-750 rounded-md border border-ink-700">
                {Object.entries(job.metadata).map(([k, v]) => (
                  <div key={k} className="flex items-center justify-between gap-4 px-3 py-1.5 font-mono text-[11.5px]">
                    <dt className="text-fg-subtle">{k}</dt>
                    <dd className="truncate text-fg-muted">{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>

        {/* Footer actions */}
        <footer className="flex flex-wrap items-center gap-2 border-t border-ink-700 bg-ink-900 px-5 py-3">
          <Button
            variant={confirmReprint ? "warn" : "primary"}
            icon={<RotateCcw className="size-3.5" />}
            onClick={reprint}
            title={canReprintLocally ? "Re-submits the original request with a new, traceable idempotency key" : "Asks the relay to re-dispatch its retained payload"}
          >
            {confirmReprint ? "Confirm — label already printed" : "Safe Reprint"}
          </Button>
          {confirmReprint && (
            <Button variant="ghost" onClick={() => setConfirmReprint(false)}>
              Keep
            </Button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {isHeld(job.status) && (
              <Button variant="secondary" disabled={!job.printer_id || job.status === "held_agent_offline"} onClick={() => actions.fixAndResume(job)}>
                Fix &amp; Resume
              </Button>
            )}
            {(isHeld(job.status) || job.status === "queued") && (
              <Button variant="danger" onClick={() => actions.cancel(job)}>
                Cancel
              </Button>
            )}
          </div>
        </footer>
      </aside>
    </div>
  );
}
