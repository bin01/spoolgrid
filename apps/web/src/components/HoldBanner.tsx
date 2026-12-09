import { useState } from "react";
import type { JobRecord, PrinterRecord } from "@spoolgrid/protocol";
import { ArrowRightLeft, OctagonAlert, Stethoscope, Wrench, X } from "lucide-react";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { describeFault, formatRelative, rerouteCandidates, roleLabel, shortId, stationLabel } from "../lib/format";
import type { OperatorAlert } from "../lib/types";
import { Button, Chip, Pill } from "./ui";

export function HoldBanner({
  heldJobs,
  printers,
  alerts,
  actions,
  now,
  onInspect,
  onDiagnose,
}: {
  heldJobs: JobRecord[];
  printers: PrinterRecord[];
  alerts: Map<string, OperatorAlert>;
  actions: OperatorActions;
  now: number;
  onInspect: (jobId: string) => void;
  /** Opens the Print Doctor for a printer. */
  onDiagnose?: (printerId: string) => void;
}) {
  if (heldJobs.length === 0) return null;

  return (
    <section className="overflow-hidden rounded-lg border border-bad/35 bg-[linear-gradient(180deg,#f0524b0d,transparent_70%)]" role="alert">
      <header className="flex items-center justify-between gap-4 border-b border-bad/20 px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <OctagonAlert className="size-4 text-bad" />
          <h2 className="text-[13px] font-semibold text-fg">
            {heldJobs.length} job{heldJobs.length === 1 ? "" : "s"} held for operator
          </h2>
          <span className="text-xs text-fg-subtle">
            Hold-and-notify policy · labels are never silently moved to another packer's bench
          </span>
        </div>
      </header>
      <ul className="divide-y divide-bad/15">
        {heldJobs.map((job) => (
          <HeldJobRow
            key={job.job_id}
            job={job}
            alert={alerts.get(job.job_id)}
            printers={printers}
            actions={actions}
            now={now}
            onInspect={onInspect}
            onDiagnose={onDiagnose}
          />
        ))}
      </ul>
    </section>
  );
}

function HeldJobRow({
  job,
  alert,
  printers,
  actions,
  now,
  onInspect,
  onDiagnose,
}: {
  job: JobRecord;
  alert: OperatorAlert | undefined;
  printers: PrinterRecord[];
  actions: OperatorActions;
  now: number;
  onInspect: (jobId: string) => void;
  onDiagnose?: (printerId: string) => void;
}) {
  const candidates = rerouteCandidates(job, printers, alert);
  const [target, setTarget] = useState<string>("");
  const [confirming, setConfirming] = useState(false);
  const selected = candidates.find((c) => c.printer_id === target) ?? candidates[0];
  const agentOffline = job.status === "held_agent_offline";
  const reason = job.fault_reason ?? alert?.fault_reason ?? (agentOffline ? "agent_offline" : undefined);
  const printer = printers.find((p) => p.printer_id === job.printer_id);
  const station = job.station_id ?? printer?.station_id ?? alert?.station_id;
  const heldSince = alert?.timestamp_ms ?? job.latency.completed_at_ms ?? job.latency.dispatched_at_ms ?? job.latency.created_at_ms;

  return (
    <li className="grid grid-cols-1 items-center gap-4 px-4 py-3 lg:grid-cols-[minmax(0,1fr)_auto]">
      <div className="flex min-w-0 items-start gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Pill tone="bad" dot pulse>
              {agentOffline ? "AGENT OFFLINE" : (reason ?? "fault").toUpperCase()}
            </Pill>
            <span className="text-[13px] font-medium text-fg">{describeFault(reason)}</span>
            <span className="text-fg-faint">·</span>
            <span className="text-[13px] text-fg-muted">{roleLabel(job.role)}</span>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-subtle">
            <button type="button" className="font-mono text-fg-muted underline decoration-ink-500 underline-offset-2 hover:text-fg" onClick={() => onInspect(job.job_id)}>
              {shortId(job.job_id, 14)}
            </button>
            <span>
              {stationLabel(station)} · <span className="text-fg-muted">{job.printer_name ?? printer?.name ?? job.printer_id ?? "unassigned"}</span>
            </span>
            {job.metadata?.order_id && <Chip>order {job.metadata.order_id}</Chip>}
            <span className="num">held {formatRelative(heldSince, now)}</span>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 lg:justify-end">
        {onDiagnose && job.printer_id && (
          <Button
            variant="secondary"
            size="sm"
            icon={<Stethoscope className="size-3.5" />}
            title="Model-specific root cause and step-by-step fix for this printer"
            onClick={() => onDiagnose(job.printer_id!)}
          >
            Run Print Doctor
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          icon={<Wrench className="size-3.5" />}
          disabled={agentOffline || !job.printer_id}
          title={agentOffline ? "The bench agent is offline — the job auto-resumes when it reconnects" : "Clear the fault on the printer; held jobs re-dispatch automatically"}
          onClick={() => actions.fixAndResume(job)}
        >
          Fix &amp; Auto-Resume
        </Button>

        <div className="flex items-center rounded-md ring-1 ring-inset ring-ink-600">
          <select
            aria-label="Backup printer"
            className="h-7 max-w-[220px] cursor-pointer rounded-l-md bg-ink-800 pl-2 pr-1 text-xs text-fg outline-none disabled:cursor-not-allowed disabled:text-fg-faint"
            value={selected?.printer_id ?? ""}
            disabled={candidates.length === 0}
            onChange={(e) => {
              setTarget(e.target.value);
              setConfirming(false);
            }}
          >
            {candidates.length === 0 && <option value="">No online backup for {job.role}</option>}
            {candidates.map((c) => (
              <option key={c.printer_id} value={c.printer_id}>
                {stationLabel(c.station_id)} · {c.name}
              </option>
            ))}
          </select>
          {confirming && selected ? (
            <div className="flex items-center">
              <Button
                variant="warn"
                size="sm"
                className="rounded-none"
                onClick={async () => {
                  await actions.reroute(job, selected.printer_id, selected.name);
                  setConfirming(false);
                }}
              >
                Confirm · move parcel to {stationLabel(selected.station_id)}
              </Button>
              <Button variant="ghost" size="sm" className="rounded-l-none" aria-label="Cancel reroute" onClick={() => setConfirming(false)}>
                <X className="size-3.5" />
              </Button>
            </div>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              className="rounded-l-none ring-0"
              icon={<ArrowRightLeft className="size-3.5" />}
              disabled={!selected}
              onClick={() => setConfirming(true)}
            >
              Reroute to Backup Bench
            </Button>
          )}
        </div>

        <Button variant="danger" size="sm" onClick={() => actions.cancel(job)}>
          Cancel Job
        </Button>
      </div>
    </li>
  );
}
