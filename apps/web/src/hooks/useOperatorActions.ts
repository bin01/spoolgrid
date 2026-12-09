import { useMemo } from "react";
import type { JobRecord, PrinterRecord, SafeRpcAction } from "@spoolgrid/protocol";
import { useToast } from "../components/Toaster";
import { describeError, newIdempotencyKey, relay, sim } from "../lib/api";
import { describeFault, roleLabel, shortId } from "../lib/format";
import { recallJob, rememberBundle, rememberJob } from "../lib/jobCache";
import { demoBundleRequest, liveZplJobRequest, rolloReturnRequest } from "../lib/samples";
import type { PrintJobInput, SimFault } from "../lib/types";
import type { RelayView } from "./useRelay";

const RPC_LABEL: Record<SafeRpcAction, string> = {
  calibrate_zpl_media: "Media calibration (~JC)",
  resume_printer: "Resume",
  refresh_telemetry: "Telemetry refresh",
  cancel_job: "Cancel on device",
};

const FAULT_LABEL: Record<SimFault, string> = {
  online: "Restored online",
  cover_open: "Printhead lid opened",
  paper_out: "Label roll emptied",
  paused: "Printer paused",
};

export type OperatorActions = ReturnType<typeof useOperatorActions>;

/**
 * Every operator / chaos / dispatch action, with toast feedback and optimistic
 * job upserts. Each action re-throws so <Button> can stop its spinner.
 */
export function useOperatorActions(view: Pick<RelayView, "upsertJobs" | "refresh" | "refreshSim" | "simReachable" | "sim">) {
  const toast = useToast();
  const { upsertJobs, refresh, refreshSim, simReachable, sim: simStatus } = view;

  return useMemo(() => {
    const guard = async <T,>(label: string, fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        toast.error(label, describeError(err));
        throw err;
      }
    };

    const simOwns = (printerId: string | undefined) =>
      !!printerId && simReachable && !!simStatus?.printers.some((p) => p.printer_id === printerId);

    const submitJob = async (request: PrintJobInput, label: string, idempotencyKey?: string) => {
      const { jobs, idempotencyKey: key } = await relay.createJob(request, idempotencyKey);
      for (const job of jobs) rememberJob(job.job_id, request);
      upsertJobs(jobs);
      const job = jobs[0];
      toast.success(label, job ? `${job.job_id} · ${job.status}${job.transcode.operations.length ? ` · ${job.transcode.operations.join(", ")}` : ""}` : `Idempotency-Key ${key}`);
      if (jobs.length === 0) void refresh();
      return jobs;
    };

    return {
      rpc: (printer: PrinterRecord, action: SafeRpcAction) =>
        guard(`${RPC_LABEL[action]} failed`, async () => {
          const res = await relay.rpc(printer.printer_id, action);
          const body = res.body as { message?: unknown; result?: { message?: unknown } } | null;
          const msg = typeof body?.message === "string" ? body.message : typeof body?.result?.message === "string" ? body.result.message : undefined;
          toast.success(`${RPC_LABEL[action]} → ${printer.name}`, msg ?? `rpc accepted in ${res.ms} ms`);
        }),

      chaos: (printer: Pick<PrinterRecord, "printer_id" | "name">, fault: SimFault) =>
        guard("Fault injection failed", async () => {
          await sim.fault(printer.printer_id, fault);
          (fault === "online" ? toast.success : toast.info)(`${FAULT_LABEL[fault]} · ${printer.name}`, fault === "online" ? "~HS reports online — held jobs auto-resume" : `~HS now reports ${fault}`);
          void refreshSim();
        }),

      dropParcel: (grams?: number) =>
        guard("Scale simulation failed", async () => {
          await sim.parcel(grams);
          void refreshSim();
        }),

      disconnectAgent: (ms = 6000) =>
        guard("Disconnect simulation failed", async () => {
          await sim.disconnect(ms);
          toast.info("Agent network dropped", `Bench agent offline for ${ms / 1000}s — watch jobs hold, then recover`);
          void refreshSim();
        }),

      /** Operator cleared the jam / closed the lid → printer reports online → relay auto-resumes held jobs. */
      fixAndResume: (job: JobRecord) =>
        guard("Fix & resume failed", async () => {
          const printerId = job.printer_id;
          if (!printerId) throw new Error("Job has no assigned printer");
          if (simOwns(printerId)) {
            await sim.fault(printerId, "online");
            // Zebras stay paused after a lid/media fault until ~PS; send it, but don't block on it.
            relay.rpc(printerId, "resume_printer").catch(() => undefined);
          } else {
            await relay.rpc(printerId, "resume_printer");
          }
          toast.success(`Resuming ${shortId(job.job_id)}`, `${job.printer_name ?? printerId} back online — job will re-dispatch automatically`);
          void refreshSim();
        }),

      reroute: (job: JobRecord, targetPrinterId: string, targetName?: string) =>
        guard("Reroute failed", async () => {
          const { jobs } = await relay.reroute(job.job_id, targetPrinterId);
          upsertJobs(jobs);
          toast.success(`Rerouted ${shortId(job.job_id)}`, `Operator-approved → ${targetName ?? targetPrinterId}`);
          if (jobs.length === 0) void refresh();
        }),

      cancel: (job: JobRecord) =>
        guard("Cancel failed", async () => {
          const { jobs } = await relay.cancel(job.job_id);
          upsertJobs(jobs);
          toast.success(`Cancelled ${shortId(job.job_id)}`, `${roleLabel(job.role)}${job.fault_reason ? ` · was ${describeFault(job.fault_reason)}` : ""}`);
          if (jobs.length === 0) void refresh();
        }),

      /** Re-submits the exact original request under a fresh, traceable idempotency key. */
      reprint: (job: JobRecord) =>
        guard("Reprint failed", async () => {
          const original = recallJob(job.job_id);
          if (original) {
            await submitJob(
              { ...original, metadata: { ...original.metadata, reprint_of: job.job_id } },
              `Reprint queued for ${shortId(job.job_id)}`,
              newIdempotencyKey(`reprint_${job.job_id}`),
            );
            return;
          }
          const { jobs } = await relay.reprint(job.job_id);
          upsertJobs(jobs);
          toast.success(`Reprint queued for ${shortId(job.job_id)}`, "Relay re-dispatched the retained payload");
        }),

      dispatchBundle: () =>
        guard("Bundle failed", async () => {
          const request = demoBundleRequest(`-${Math.floor(Math.random() * 900 + 100)}`);
          const { jobs, idempotencyKey } = await relay.createBundle(request);
          rememberBundle(jobs, request);
          upsertJobs(jobs);
          toast.success(
            "Atomic bundle dispatched",
            jobs.length > 0 ? jobs.map((j) => `${roleLabel(j.role)} → ${j.printer_name ?? j.printer_id ?? "?"} (${j.status})`).join("\n") : `Idempotency-Key ${idempotencyKey}`,
          );
          if (jobs.length === 0) void refresh();
        }),

      dispatchRollo: () => guard("Rollo job failed", () => submitJob(rolloReturnRequest(), "ZPL → Rollo raster job submitted")),

      printZplLive: (zpl: string, sourceDpi: 203 | 300, source?: string, metadata?: Record<string, string>) =>
        guard("Live print failed", () => submitJob(liveZplJobRequest(zpl, sourceDpi, source, metadata), "Printing live to Bench 04")),
    };
  }, [toast, upsertJobs, refresh, refreshSim, simReachable, simStatus]);
}
