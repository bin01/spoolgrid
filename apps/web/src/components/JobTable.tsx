import { useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import { documentLabel, documentTag, formatMs, formatRelative, isHeld, isPrinted, jobStatusView, printerPlace, totalLatency } from "../lib/format";
import type { JobView } from "../lib/types";
import { Button, Card, Empty, ProgressHairline, RowChevron, Segmented, Status, Tag, cx, inputClass } from "./ui";

type Filter = "all" | "paused" | "completed";

const MATCH: Record<Filter, (j: JobView) => boolean> = {
  all: () => true,
  paused: (j) => isHeld(j.status),
  completed: (j) => isPrinted(j.status),
};

const PAGE = 25;
const COLUMNS = "grid-cols-[minmax(0,1.5fr)_minmax(0,1.15fr)_minmax(0,1fr)_minmax(0,0.85fr)_16px]";

/** Dot + plain-English status for a job, including what the operator just asked for. */
export function JobStatus({ job, className }: { job: JobView; className?: string }) {
  const view = jobStatusView(job);
  return (
    <Status tone={view.tone} title={view.hint} className={className}>
      {view.label}
    </Status>
  );
}

/** Recent prints: four columns, one line per print, a click away from the full story. */
export function JobTable({
  jobs,
  selectedId,
  onSelect,
  now,
  canSend,
  onSendTest,
}: {
  jobs: JobView[];
  selectedId: string | null;
  onSelect: (jobId: string) => void;
  now: number;
  canSend: boolean;
  onSendTest: () => void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const paused = useMemo(() => jobs.filter(MATCH.paused).length, [jobs]);
  const matching = useMemo(() => {
    const q = query.trim().toLowerCase();
    return jobs.filter((j) => {
      if (!MATCH[filter](j)) return false;
      if (!q) return true;
      const haystack = [
        documentLabel(j.role),
        j.printer_name ?? "",
        j.station_id ?? "",
        j.job_id,
        j.metadata?.order_id ?? "",
        j.metadata?.filename ?? "",
        jobStatusView(j).label,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [jobs, filter, query]);
  const visible = matching.slice(0, limit);

  return (
    <section aria-labelledby="prints-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="prints-heading" className="text-base font-semibold text-ink">
          Recent prints
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {jobs.length > 0 && (
            <div className="relative w-[220px]">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-subtle" aria-hidden />
              <input
                aria-label="Search recent prints"
                placeholder="Search order, printer, file…"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(PAGE);
                }}
                className={cx(inputClass, "h-7 pl-8 pr-7 text-xs")}
              />
              {query && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setQuery("")}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-subtle hover:text-ink"
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              )}
            </div>
          )}
          <Segmented
            ariaLabel="Filter prints"
            size="sm"
            value={filter}
            onChange={(f) => {
              setFilter(f);
              setLimit(PAGE);
            }}
            options={[
              { value: "all", label: "All" },
              {
                value: "paused",
                label: (
                  <>
                    Paused
                    {paused > 0 && <span className="num text-bad-ink">{paused}</span>}
                  </>
                ),
              },
              { value: "completed", label: "Completed" },
            ]}
          />
        </div>
      </div>

      <Card className="mt-3 overflow-hidden">
        {visible.length === 0 ? (
          jobs.length === 0 ? (
            <Empty
              title="No prints yet"
              action={
                <Button disabled={!canSend} onClick={onSendTest}>
                  Send test print
                </Button>
              }
            >
              Send a test print and watch it travel from the cloud to your printer.
            </Empty>
          ) : query.trim() ? (
            <Empty
              title={`No prints match “${query.trim()}”`}
              action={
                <Button size="sm" onClick={() => setQuery("")}>
                  Clear search
                </Button>
              }
            >
              Try searching by order number, filename, or printer name.
            </Empty>
          ) : (
            <Empty title={filter === "paused" ? "Nothing is paused" : "No completed prints yet"}>{filter === "paused" ? "Every print went straight through." : "Prints show up here once a printer confirms them."}</Empty>
          )
        ) : (
          <>
            <div aria-hidden className={cx("grid items-center gap-6 border-b border-line px-5 py-2.5 text-xs font-medium text-muted", COLUMNS)}>
              <span>Document</span>
              <span>Printer</span>
              <span>Status</span>
              <span className="text-right">Latency &amp; time</span>
              <span />
            </div>
            <ul className="divide-y divide-line">
              {visible.map((job) => (
                <JobRow key={job.client_key ?? job.job_id} job={job} selected={selectedId === job.job_id} onSelect={onSelect} now={now} />
              ))}
            </ul>
            {matching.length > limit && (
              <div className="border-t border-line px-5 py-2.5">
                <button type="button" className="text-xs font-medium text-muted hover:text-ink" onClick={() => setLimit((l) => l + PAGE)}>
                  Show {Math.min(PAGE, matching.length - limit)} more
                </button>
              </div>
            )}
          </>
        )}
      </Card>
    </section>
  );
}

function JobRow({ job, selected, onSelect, now }: { job: JobView; selected: boolean; onSelect: (jobId: string) => void; now: number }) {
  const status = jobStatusView(job);
  const tag = documentTag(job);
  const latency = totalLatency(job);
  const when = formatRelative(job.latency.created_at_ms, now);
  const place = printerPlace(job.printer_name, job.station_id);
  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect(job.job_id)}
        aria-label={`${documentLabel(job.role)}, ${place}, ${status.label}, ${when}. Open job inspector`}
        className={cx("group relative grid w-full items-center gap-6 px-5 py-3 text-left hover:bg-tint/70 focus-visible:bg-tint/70 focus-visible:-outline-offset-2", COLUMNS, selected && "bg-tint/70")}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-ink">{job.metadata?.filename ?? documentLabel(job.role)}</span>
          {job.copies > 1 && <span className="num shrink-0 text-xs text-muted">×{job.copies}</span>}
          {tag && <Tag>{tag}</Tag>}
        </span>
        <span className="truncate text-sm text-muted">{place}</span>
        <Status tone={status.tone} title={status.hint}>
          {status.label}
        </Status>
        <span className="num truncate text-right text-sm text-muted">
          {latency !== undefined && !status.busy && (
            <>
              <span className="text-ink">{formatMs(latency)}</span>
              <span className="text-faint"> · </span>
            </>
          )}
          {when}
        </span>
        <RowChevron />
        {status.busy && <ProgressHairline />}
      </button>
    </li>
  );
}
