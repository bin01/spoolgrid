import type { PrinterRecord } from "@spoolgrid/protocol";
import { ChevronDown } from "lucide-react";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { countDocuments, formatRelative, holdSentence, printerDisplayName, rerouteCandidates, stationLabel, type RerouteCandidate } from "../lib/format";
import type { JobView, OperatorAlert } from "../lib/types";
import { MenuItem, Popover } from "./Popover";
import { Button, buttonClass, cx } from "./ui";

interface HoldGroup {
  key: string;
  printerId: string | undefined;
  printerName: string | undefined;
  stationId: string | undefined;
  reason: string | undefined;
  agentOffline: boolean;
  jobs: JobView[];
  /** Backup printers every paused job in the group could move to. */
  candidates: RerouteCandidate[];
  since: number;
}

/** One entry per printer that is holding prints, in plain English. */
export function groupHeldJobs(heldJobs: JobView[], printers: PrinterRecord[], alerts: Map<string, OperatorAlert>): HoldGroup[] {
  const groups = new Map<string, HoldGroup>();
  for (const job of heldJobs) {
    const alert = alerts.get(job.job_id);
    const printer = printers.find((p) => p.printer_id === job.printer_id);
    const agentOffline = job.status === "held_agent_offline";
    const key = `${agentOffline ? "agent" : "printer"}:${job.printer_id ?? job.station_id ?? "unassigned"}`;
    const since = alert?.timestamp_ms ?? job.latency.completed_at_ms ?? job.latency.dispatched_at_ms ?? job.latency.created_at_ms;
    const candidates = rerouteCandidates(job, printers, alert);
    const existing = groups.get(key);
    if (existing) {
      existing.jobs.push(job);
      existing.since = Math.min(existing.since, since);
      existing.candidates = existing.candidates.filter((c) => candidates.some((x) => x.printer_id === c.printer_id));
      continue;
    }
    groups.set(key, {
      key,
      printerId: job.printer_id,
      printerName: job.printer_name ?? printer?.name ?? alert?.printer_name,
      stationId: job.station_id ?? printer?.station_id ?? alert?.station_id,
      reason: agentOffline ? "agent_offline" : (job.fault_reason ?? alert?.fault_reason ?? (printer && printer.telemetry.status !== "online" ? printer.telemetry.status : undefined)),
      agentOffline,
      jobs: [job],
      candidates,
      since,
    });
  }
  return [...groups.values()];
}

/**
 * Renders only while something is paused. Says what happened in one sentence and offers the
 * operator's choices as verb + target buttons. Every choice lands on click.
 */
export function HoldBanner({
  heldJobs,
  printers,
  alerts,
  actions,
  now,
  onInspectJob,
  onInspectPrinter,
}: {
  heldJobs: JobView[];
  printers: PrinterRecord[];
  alerts: Map<string, OperatorAlert>;
  actions: OperatorActions;
  now: number;
  onInspectJob: (jobId: string) => void;
  onInspectPrinter: (printerId: string) => void;
}) {
  if (heldJobs.length === 0) return null;
  const groups = groupHeldJobs(heldJobs, printers, alerts);

  return (
    <section role="alert" aria-label="Paused prints" className="overflow-hidden rounded-lg border border-line bg-surface">
      {groups.map((g) => {
        const many = g.jobs.length > 1;
        const printerId = g.printerId;
        return (
          <div key={g.key} className="relative border-line py-4 pl-6 pr-5 [&+&]:border-t">
            <span aria-hidden className={cx("absolute inset-y-0 left-0 w-1", g.agentOffline ? "bg-warn" : "bg-bad")} />
            <p className="text-base font-medium text-ink">{holdSentence({ printerName: g.printerName, stationId: g.stationId, reason: g.reason, jobs: g.jobs })}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {!g.agentOffline && printerId && (
                <Button variant="primary" title="Use once the printer is fixed. Paused prints resume on this printer." onClick={() => actions.fixAndResume({ printer_id: printerId, name: g.printerName ?? printerId })}>
                  Fix &amp; resume
                </Button>
              )}
              {!g.agentOffline && <MoveButton group={g} onMove={(target) => void actions.moveToBench(g.jobs, target)} />}
              {!g.agentOffline && printerId && (
                <Button title="Open Print Doctor for this printer" onClick={() => onInspectPrinter(printerId)}>
                  Diagnose
                </Button>
              )}
              <Button variant="ghost" onClick={() => void actions.cancel(g.jobs)}>
                {many ? `Cancel ${countDocuments(g.jobs)}` : "Cancel print"}
              </Button>
              <span className="ml-auto flex items-center gap-3 text-xs text-subtle">
                <span className="num">Paused {formatRelative(g.since, now)}</span>
                <button type="button" className="font-medium text-muted hover:text-ink" onClick={() => onInspectJob(g.jobs[0]!.job_id)}>
                  Inspect →
                </button>
              </span>
            </div>
          </div>
        );
      })}
    </section>
  );
}

function MoveButton({ group, onMove }: { group: HoldGroup; onMove: (target: RerouteCandidate) => void }) {
  const { candidates } = group;
  if (candidates.length === 0) return null;
  if (candidates.length === 1) {
    const target = candidates[0]!;
    return (
      <Button title={`Print on ${printerDisplayName(target.name)} instead`} onClick={() => onMove(target)}>
        Move to {stationLabel(target.station_id)}
      </Button>
    );
  }
  return (
    <Popover
      label="Move to another bench"
      role="menu"
      align="start"
      width={280}
      trigger={(props) => (
        <button type="button" {...props} className={buttonClass("secondary", "md")}>
          Move to…
          <ChevronDown className="size-4 text-subtle" aria-hidden />
        </button>
      )}
    >
      {(close) => (
        <div className="p-1.5">
          {candidates.map((c) => (
            <MenuItem
              key={c.printer_id}
              title={`Move to ${stationLabel(c.station_id)}`}
              description={printerDisplayName(c.name)}
              onSelect={() => {
                close();
                onMove(c);
              }}
            />
          ))}
        </div>
      )}
    </Popover>
  );
}
