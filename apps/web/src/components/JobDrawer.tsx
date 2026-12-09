import { useEffect, useState } from "react";
import type { JobRecord, PrinterRecord } from "@spoolgrid/protocol";
import type { OperatorActions } from "../hooks/useOperatorActions";
import {
  JOB_STATUS_META,
  TIER_META,
  describeFault,
  describeOperation,
  documentLabel,
  documentTag,
  formatBytes,
  formatClock,
  formatMs,
  formatRelative,
  isHeld,
  isPrinted,
  isTerminal,
  latencyHops,
  printerPlace,
  totalLatency,
} from "../lib/format";
import { recallJob } from "../lib/jobCache";
import { isOptimisticId } from "../lib/optimistic";
import type { JobView } from "../lib/types";
import { Drawer } from "./Dialog";
import { JobStatus } from "./JobTable";
import { Button, Code, CopyButton, Detail, Disclosure, Tag, cx } from "./ui";

const HOP_COPY: Record<"cloud" | "agent" | "hardware", string> = {
  cloud: "Checks the request, picks the printer, converts the document.",
  agent: "The bench computer receives the job and hands it to the printer.",
  hardware: "The printer prints, then reports back.",
};

function Journey({ job }: { job: JobRecord }) {
  const hops = latencyHops(job);
  const total = Math.max(1, hops.reduce((acc, h) => acc + (h.ms ?? 0), 0));
  const end = totalLatency(job);
  return (
    <section aria-labelledby="journey-heading">
      <div className="flex items-baseline justify-between">
        <h3 id="journey-heading" className="text-sm font-semibold text-ink">
          Journey
        </h3>
        <span className="num text-sm text-muted">{end === undefined ? "In progress" : `${formatMs(end)} end to end`}</span>
      </div>
      <ol className="mt-3 space-y-3.5">
        {hops.map((hop) => (
          <li key={hop.key}>
            <div className="flex items-baseline justify-between gap-4">
              <span className="text-sm font-medium text-ink">{hop.label}</span>
              <span className={cx("num text-sm", hop.ms === undefined ? "text-faint" : "text-ink")}>{hop.ms === undefined ? "Waiting" : formatMs(hop.ms)}</span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-tint" aria-hidden>
              {hop.ms !== undefined && <div className="h-full rounded-full bg-ink/70" style={{ marginLeft: `${(hop.offset / total) * 100}%`, width: `max(4px, ${(hop.ms / total) * 100}%)` }} />}
            </div>
            <p className="mt-1.5 text-xs text-subtle">{HOP_COPY[hop.key]}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Everything about one print: how long each hop took, what we changed, and how we know it printed. */
export function JobDrawer({
  job,
  printers,
  actions,
  now,
  onClose,
  onInspectPrinter,
}: {
  job: JobView | null;
  printers: PrinterRecord[];
  actions: OperatorActions;
  now: number;
  onClose: () => void;
  onInspectPrinter: (printerId: string) => void;
}) {
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const jobId = job?.job_id;
  useEffect(() => setConfirmDuplicate(false), [jobId]);

  if (!job) return null;

  const pending = isOptimisticId(job.job_id);
  const printer = printers.find((p) => p.printer_id === job.printer_id);
  const held = isHeld(job.status);
  const printed = isPrinted(job.status);
  const tier = job.confirmation_tier ? TIER_META[job.confirmation_tier] : undefined;
  const tag = documentTag(job);
  const t = job.transcode;
  const metadata = Object.entries(job.metadata ?? {});
  const printerId = job.printer_id;

  const reprint = () => {
    if (printed && !confirmDuplicate) {
      setConfirmDuplicate(true);
      return;
    }
    setConfirmDuplicate(false);
    actions.reprint(job);
  };

  return (
    <Drawer
      open
      onClose={onClose}
      label="Job inspector"
      header={
        <>
          <JobStatus job={job} />
          <h2 className="mt-2 truncate text-lg font-semibold text-ink">{documentLabel(job.role)}</h2>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
            <span>{printerPlace(job.printer_name ?? printer?.name, job.station_id ?? printer?.station_id)}</span>
            <span aria-hidden className="text-faint">
              ·
            </span>
            <span className="num">{formatRelative(job.latency.created_at_ms, now)}</span>
            {tag && <Tag>{tag}</Tag>}
          </p>
        </>
      }
      footer={
        pending ? (
          <span className="text-sm text-muted">Sending to the print service…</span>
        ) : confirmDuplicate ? (
          <>
            <span className="mr-auto text-sm text-ink">This one already printed. Print a duplicate?</span>
            <Button variant="ghost" onClick={() => setConfirmDuplicate(false)}>
              Keep one
            </Button>
            <Button variant="primary" onClick={reprint}>
              Print duplicate
            </Button>
          </>
        ) : (
          <>
            {held && job.status === "held_printer_fault" && printerId && (
              <Button variant="primary" onClick={() => actions.fixAndResume({ printer_id: printerId, name: job.printer_name ?? printerId })}>
                Fix &amp; resume
              </Button>
            )}
            {isTerminal(job.status) && (
              <Button
                variant={held ? "secondary" : "primary"}
                title={recallJob(job.job_id) ? "Sends the same document again under a new idempotency key" : "Asks the relay to send the document it kept"}
                onClick={reprint}
              >
                Reprint
              </Button>
            )}
            {held && printerId && <Button onClick={() => onInspectPrinter(printerId)}>Open Print Doctor</Button>}
            {(held || job.status === "queued") && (
              <Button variant="ghost" className="ml-auto" onClick={() => void actions.cancel([job])}>
                Cancel print
              </Button>
            )}
          </>
        )
      }
    >
      <div className="space-y-7">
        {job.fault_reason && (held || job.status === "failed") && (
          <div className="rounded-lg bg-bad-soft px-4 py-3">
            <div className="text-sm font-medium text-bad-ink">{describeFault(job.fault_reason)}</div>
            <p className="mt-0.5 text-sm text-muted">
              {held ? "Held here so it can't print on the wrong bench. It resumes as soon as the printer is ready." : "This print did not complete."} Printer reported <Code>{job.fault_reason}</Code>
            </p>
          </div>
        )}

        <Journey job={job} />

        <section aria-labelledby="confirm-heading">
          <h3 id="confirm-heading" className="text-sm font-semibold text-ink">
            How we know it printed
          </h3>
          <p className="mt-1.5 text-sm text-muted">
            {tier ? (
              <>
                <span className="font-medium text-ink">{JOB_STATUS_META[job.confirmation_tier === "device_verified" ? "device_verified_printed" : "spooled_to_os"].label}.</span> {tier.hint}
              </>
            ) : job.status === "cancelled" ? (
              "Cancelled before it reached a printer. Nothing printed."
            ) : (
              "Not confirmed yet. This fills in when the printer, or its print queue, answers."
            )}
          </p>
        </section>

        <section aria-labelledby="processing-heading">
          <h3 id="processing-heading" className="text-sm font-semibold text-ink">
            What we changed
          </h3>
          {t.operations.length === 0 ? (
            <p className="mt-1.5 text-sm text-muted">Nothing. The document was sent exactly as submitted.</p>
          ) : (
            <ul className="mt-2 space-y-2">
              {t.operations.map((op) => (
                <li key={op} className="text-sm text-muted">
                  <Code>{op}</Code>
                  <span className="mt-1 block">{describeOperation(op)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby="details-heading">
          <h3 id="details-heading" className="text-sm font-semibold text-ink">
            Details
          </h3>
          <dl className="mt-1.5 divide-y divide-line">
            <div className="flex items-center justify-between gap-6 py-1">
              <dt className="shrink-0 text-sm text-muted">Job ID</dt>
              <dd className="flex min-w-0 items-center gap-1">
                <span className="truncate font-mono text-xs text-ink">{pending ? "Assigned when sent" : job.job_id}</span>
                {!pending && <CopyButton value={job.job_id} className="-mr-2" />}
              </dd>
            </div>
            <Detail label="Idempotency key" mono>
              {job.idempotency_key ?? "None"}
            </Detail>
            {job.bundle_id && !isOptimisticId(job.bundle_id) && (
              <Detail label="Bundle" mono>
                {job.bundle_id}
              </Detail>
            )}
            {job.metadata?.order_id && <Detail label="Order">{job.metadata.order_id}</Detail>}
            <Detail label="Copies">
              <span className="num">{job.copies}</span>
            </Detail>
            {!pending && (
              <>
                <Detail label="Output" mono>
                  {t.output_format}
                  {t.source_dpi && t.target_dpi ? ` · ${t.source_dpi} → ${t.target_dpi} DPI` : t.target_dpi ? ` · ${t.target_dpi} DPI` : ""}
                </Detail>
                <Detail label="Payload">
                  <span className="num">{formatBytes(job.payload_bytes)}</span>
                  <span className="text-muted"> · {job.blob_key ? "stored in R2, signed link" : "inline, erased once printed"}</span>
                </Detail>
                <Detail label="If the printer faults" mono>
                  {job.failover_strategy}
                </Detail>
                <Detail label="Bench agent" mono>
                  {job.agent_id ?? "—"}
                </Detail>
              </>
            )}
            <Detail label="Created" mono>
              {formatClock(job.latency.created_at_ms)}
            </Detail>
            {job.latency.completed_at_ms !== undefined && (
              <Detail label="Completed" mono>
                {formatClock(job.latency.completed_at_ms)}
              </Detail>
            )}
          </dl>
        </section>

        {metadata.length > 0 && (
          <Disclosure summary="Metadata" meta={`${metadata.length} ${metadata.length === 1 ? "field" : "fields"}`}>
            <dl className="divide-y divide-line rounded-md border border-line bg-tint px-3">
              {metadata.map(([k, v]) => (
                <div key={k} className="flex items-baseline justify-between gap-6 py-1.5 font-mono text-xs">
                  <dt className="shrink-0 text-muted">{k}</dt>
                  <dd className="truncate text-ink">{v}</dd>
                </div>
              ))}
            </dl>
          </Disclosure>
        )}
      </div>
    </Drawer>
  );
}
