import { useMemo, useState } from "react";
import type { JobRecord } from "@spoolgrid/protocol";
import { Activity, ChevronRight, Inbox } from "lucide-react";
import { JOB_STATUS_META, TIER_META, formatClock, formatMs, formatRelative, isHeld, isPrinted, roleLabel, shortId, stationLabel, totalLatency } from "../lib/format";
import { Chip, Empty, Panel, PanelHeader, Pill, cx } from "./ui";

type Filter = "all" | "held" | "printed" | "failed";

const FILTERS: Array<{ id: Filter; label: string; match: (j: JobRecord) => boolean }> = [
  { id: "all", label: "All", match: () => true },
  { id: "held", label: "Held", match: (j) => isHeld(j.status) },
  { id: "printed", label: "Printed", match: (j) => isPrinted(j.status) },
  { id: "failed", label: "Failed / Cancelled", match: (j) => j.status === "failed" || j.status === "cancelled" },
];

export function JobStatusPill({ job }: { job: JobRecord }) {
  const meta = JOB_STATUS_META[job.status];
  return (
    <Pill tone={meta.tone} dot pulse={isHeld(job.status) || job.status === "dispatched_to_agent"}>
      {meta.label}
    </Pill>
  );
}

export function TierBadge({ job }: { job: JobRecord }) {
  if (!job.confirmation_tier) return <span className="text-xs text-fg-faint">—</span>;
  const meta = TIER_META[job.confirmation_tier];
  return (
    <span title={meta.hint} className={cx("inline-flex items-center gap-1 text-[11.5px]", meta.tone === "ok" ? "text-ok" : "text-warn")}>
      <span className={cx("size-1 rounded-full", meta.tone === "ok" ? "bg-ok" : "bg-warn")} />
      {meta.label}
    </span>
  );
}

function LatencyCell({ job }: { job: JobRecord }) {
  const total = totalLatency(job);
  const { cloud_ms = 0, agent_ms = 0, hardware_ms = 0 } = job.latency;
  const sum = cloud_ms + agent_ms + hardware_ms;
  return (
    <div className="flex items-center justify-end gap-2">
      {sum > 0 && (
        <div className="flex h-1 w-14 overflow-hidden rounded-full bg-ink-700" aria-hidden>
          <span className="bg-info" style={{ width: `${(cloud_ms / sum) * 100}%` }} />
          <span className="bg-fg-muted" style={{ width: `${(agent_ms / sum) * 100}%` }} />
          <span className="bg-ok" style={{ width: `${(hardware_ms / sum) * 100}%` }} />
        </div>
      )}
      <span className={cx("w-[60px] text-right font-mono text-xs num", total === undefined ? "text-fg-faint" : "text-fg")}>{formatMs(total)}</span>
    </div>
  );
}

export function JobTable({
  jobs,
  selectedId,
  onSelect,
  now,
}: {
  jobs: JobRecord[];
  selectedId: string | null;
  onSelect: (jobId: string) => void;
  now: number;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f.id, jobs.filter(f.match).length])) as Record<Filter, number>, [jobs]);
  const visible = useMemo(() => jobs.filter(FILTERS.find((f) => f.id === filter)!.match), [jobs, filter]);

  return (
    <Panel className="overflow-hidden">
      <PanelHeader
        icon={<Activity className="size-4" />}
        title="Live Job Inspector"
        subtitle="Every hop, every tier — click a row for the latency waterfall"
        actions={
          <div className="flex items-center rounded-md bg-ink-850 p-0.5 ring-1 ring-inset ring-ink-700">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                className={cx(
                  "flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-[11.5px] transition-colors",
                  filter === f.id ? "bg-ink-700 text-fg shadow-sm" : "text-fg-subtle hover:text-fg-muted",
                )}
              >
                {f.label}
                <span className={cx("font-mono text-[10px] num", f.id === "held" && counts.held > 0 ? "text-bad" : "text-fg-faint")}>{counts[f.id]}</span>
              </button>
            ))}
          </div>
        }
      />
      {visible.length === 0 ? (
        <Empty icon={<Inbox className="size-6" />} title={jobs.length === 0 ? "No jobs yet" : "No jobs match this filter"}>
          {jobs.length === 0 ? "Dispatch an atomic bundle or a Rollo transcode job to see it stream in live." : undefined}
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[960px] border-collapse text-left">
            <thead>
              <tr className="border-b border-ink-700 text-[10.5px] font-medium uppercase tracking-[0.08em] text-fg-subtle">
                <th className="px-4 py-2 font-medium">Job</th>
                <th className="px-3 py-2 font-medium">Printer</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Confirmation</th>
                <th className="px-3 py-2 font-medium">Transcode</th>
                <th className="px-3 py-2 text-right font-medium">Latency</th>
                <th className="px-4 py-2 text-right font-medium">Time</th>
                <th className="w-6" />
              </tr>
            </thead>
            <tbody>
              {visible.map((job) => (
                <tr
                  key={job.job_id}
                  onClick={() => onSelect(job.job_id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect(job.job_id);
                    }
                  }}
                  tabIndex={0}
                  className={cx(
                    "group cursor-pointer border-b border-ink-750 text-[13px] transition-colors last:border-0 hover:bg-ink-850 focus:bg-ink-850 focus:outline-none",
                    selectedId === job.job_id && "bg-ink-850",
                    isHeld(job.status) && "shadow-[inset_2px_0_0_0_var(--color-bad)]",
                  )}
                >
                  <td className="whitespace-nowrap px-4 py-2.5">
                    <div className="font-mono text-xs text-fg">{shortId(job.job_id, 14)}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 whitespace-nowrap text-[11.5px] text-fg-subtle">
                      {roleLabel(job.role)}
                      {job.bundle_id && <Chip className="h-4 px-1 text-[9.5px]">bundle</Chip>}
                      {job.copies > 1 && <span className="num">×{job.copies}</span>}
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="max-w-[200px] truncate text-fg-muted">{job.printer_name ?? job.printer_id ?? "—"}</div>
                    <div className="mt-0.5 text-[11.5px] text-fg-subtle">{stationLabel(job.station_id)}</div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">
                    <JobStatusPill job={job} />
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">
                    <TierBadge job={job} />
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex max-w-[280px] flex-wrap gap-1">
                      {job.transcode.operations.length > 0 ? (
                        job.transcode.operations.map((op) => <Chip key={op}>{op}</Chip>)
                      ) : (
                        <span className="text-xs text-fg-faint">passthrough</span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    <LatencyCell job={job} />
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right">
                    <div className="font-mono text-xs text-fg-muted num">{formatClock(job.latency.created_at_ms).slice(0, 8)}</div>
                    <div className="mt-0.5 text-[11px] text-fg-faint num">{formatRelative(job.latency.created_at_ms, now)}</div>
                  </td>
                  <td className="pr-3 text-fg-faint group-hover:text-fg-subtle">
                    <ChevronRight className="size-4" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
