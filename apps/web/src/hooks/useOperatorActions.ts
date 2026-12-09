import { useMemo, useRef } from "react";
import type { JobRecord, PrinterRecord, PrinterTelemetry, SafeRpcAction, ScaleReading } from "@spoolgrid/protocol";
import { useToast, type ToastAction, type ToastHandle } from "../components/Toaster";
import { STATION_ID, getActiveLocation } from "../config";
import { explainError, newIdempotencyKey, relay, sim } from "../lib/api";
import { countDocuments, documentName, isHeld, printerDisplayName, printerPlace, stationLabel, type RerouteCandidate } from "../lib/format";
import { recallJob, rememberBundle, rememberJob } from "../lib/jobCache";
import { createOptimisticJob, newOptimisticId } from "../lib/optimistic";
import { demoBundleRequest, liveZplJobRequest, rolloReturnRequest, testPackingSlipRequest } from "../lib/samples";
import type { PrintJobInput, SimFault } from "../lib/types";
import type { RelayView } from "./useRelay";

const RPC_DONE: Record<SafeRpcAction, string> = {
  calibrate_zpl_media: "Media calibrated",
  resume_printer: "Printer resumed",
  refresh_telemetry: "Status refreshed",
  cancel_job: "Cancelled on the printer",
};

const RPC_FAILED: Record<SafeRpcAction, string> = {
  calibrate_zpl_media: "Couldn't calibrate media",
  resume_printer: "Couldn't resume the printer",
  refresh_telemetry: "Couldn't refresh status",
  cancel_job: "Couldn't cancel on the printer",
};

const READY: Partial<PrinterTelemetry> = { status: "online", cover_open: false, paper_out: false, ribbon_out: false, paused: false, head_overheat: false };

function telemetryFor(fault: SimFault): Partial<PrinterTelemetry> {
  return fault === "online" ? READY : { ...READY, status: fault, cover_open: fault === "cover_open", paper_out: fault === "paper_out", paused: fault === "paused" };
}

interface PrintCopy {
  sending: string;
  sent: string;
  paused: string;
  failed: string;
  /** Label for the toast's inspect action. */
  inspect?: string;
}

const BUNDLE_COPY: PrintCopy = { sending: "Sending order bundle…", sent: "Order bundle sent", paused: "Order bundle is paused", failed: "Order bundle wasn't sent" };
const SLIP_COPY: PrintCopy = { sending: "Sending test page…", sent: "Test page sent", paused: "Test page is paused", failed: "Test page wasn't sent" };
const RETURN_COPY: PrintCopy = { sending: "Sending return label…", sent: "Return label sent", paused: "Return label is paused", failed: "Return label wasn't sent" };
const LABEL_COPY: PrintCopy = { sending: "Sending label…", sent: "Label sent", paused: "Label is paused", failed: "Label wasn't sent", inspect: "Inspect job →" };
const FILE_COPY: PrintCopy = { sending: "Sending file…", sent: "File sent to printer", paused: "Print is paused", failed: "File wasn't sent", inspect: "Inspect →" };
const REPRINT_COPY: PrintCopy = { sending: "Sending reprint…", sent: "Reprint sent", paused: "Reprint is paused", failed: "Reprint wasn't sent" };

const sentenceCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

type PrinterRef = Pick<PrinterRecord, "printer_id" | "name">;

export type OperatorActions = ReturnType<typeof useOperatorActions>;

/**
 * Every operator, dispatch and simulator action.
 *
 * Each one paints its result on click through the optimistic layer, then either commits it
 * (the server agreed) or rolls it back with a toast that says what happened and what state
 * things are in now. Nothing here makes the operator wait on a spinner to see their click land.
 */
export function useOperatorActions(view: RelayView, onInspectJob: (jobId: string) => void) {
  const toast = useToast();
  const { optimistic, refresh, refreshSim } = view;

  // Read the latest fleet inside handlers without rebuilding the actions object on every telemetry tick.
  const live = useRef(view);
  live.current = view;
  const inspectRef = useRef(onInspectJob);
  inspectRef.current = onInspectJob;

  return useMemo(() => {
    const inspect = (jobId: string | undefined, label = "Inspect →"): ToastAction | undefined => (jobId ? { label, onClick: () => inspectRef.current(jobId) } : undefined);

    const simOwns = (printerId: string) => live.current.simReachable && !!live.current.sim?.printers.some((p) => p.printer_id === printerId);

    /** Best guess at where the relay will route a document, so the pending row can name its printer. */
    const likelyPrinter = (role: string, stationId: string | undefined, printerId: string | undefined): PrinterRecord | undefined => {
      const fleet = live.current.printers;
      if (printerId) return fleet.find((p) => p.printer_id === printerId);
      const candidates = fleet.filter((p) => p.roles.includes(role) && (!stationId || p.station_id === stationId));
      return candidates.find((p) => p.telemetry.status === "online") ?? candidates[0];
    };

    const heldOn = (printerId: string) => live.current.jobs.filter((j) => isHeld(j.status) && j.printer_id === printerId);

    /**
     * A dispatch toast appears on click with a working `Inspect →` (it opens the pending row, which
     * then becomes the real job), and is rewritten in place once the print service answers.
     */
    const settleToast = (handle: ToastHandle, jobs: JobRecord[], copy: PrintCopy, where: string) => {
      const held = jobs.find((j) => isHeld(j.status));
      if (held) handle.update("info", copy.paused, "The printer needs attention before it can print.", inspect(held.job_id, copy.inspect));
      else handle.update("success", copy.sent, where, inspect(jobs[0]?.job_id, copy.inspect));
    };

    const submitJob = async (request: PrintJobInput, copy: PrintCopy, idempotencyKey = newIdempotencyKey("job")) => {
      const tx = newOptimisticId();
      const req: PrintJobInput = { ...request, metadata: { ...request.metadata, client_ref: idempotencyKey } };
      const printer = likelyPrinter(req.role, req.station_id, req.printer_id);
      const pending = createOptimisticJob({ tx, idempotencyKey, role: req.role, locationId: req.location_id, stationId: req.station_id, printer, copies: req.copies, metadata: req.metadata, now: Date.now() });
      optimistic.apply({ tx, pendingJobs: [pending] });
      const where = (name?: string, station?: string) => `${documentName(req.role)} → ${printerPlace(name ?? printer?.name, station ?? printer?.station_id ?? req.station_id)}`;
      const handle = toast.info(copy.sending, where(), inspect(pending.tempId, copy.inspect));
      try {
        const { jobs } = await relay.createJob(req, idempotencyKey);
        for (const job of jobs) rememberJob(job.job_id, req);
        optimistic.commit(tx, jobs);
        settleToast(handle, jobs, copy, where(jobs[0]?.printer_name, jobs[0]?.station_id));
        if (jobs.length === 0) void refresh();
      } catch (err) {
        optimistic.rollback(tx);
        handle.dismiss();
        toast.error(copy.failed, `${explainError(err)} Nothing was printed.`);
      }
    };

    const activeStation = (preferredRole?: string): string => {
      const fleet = live.current.printers;
      if (preferredRole) {
        const match = fleet.find((p) => p.roles.includes(preferredRole) && p.telemetry.status === "online") ?? fleet.find((p) => p.roles.includes(preferredRole));
        if (match) return match.station_id;
      }
      return fleet[0]?.station_id ?? STATION_ID;
    };

    const sendOrderBundle = async () => {
      const tx = newOptimisticId();
      const idempotencyKey = newIdempotencyKey("bundle");
      const base = demoBundleRequest(`-${Math.floor(Math.random() * 900 + 100)}`, activeStation("shipping_label_4x6"));
      const request = { ...base, metadata: { ...base.metadata, client_ref: idempotencyKey } };
      const now = Date.now();
      const pending = request.documents.map((doc) =>
        createOptimisticJob({
          tx,
          idempotencyKey,
          role: doc.role,
          locationId: request.location_id,
          stationId: request.station_id,
          printer: likelyPrinter(doc.role, request.station_id, doc.printer_id),
          bundleId: tx,
          copies: doc.copies,
          metadata: request.metadata,
          now,
        }),
      );
      optimistic.apply({ tx, pendingJobs: pending });
      const where = `Shipping label + packing slip → ${stationLabel(request.station_id)}`;
      const isLabel = (role: string) => role === "shipping_label_4x6";
      const handle = toast.info(BUNDLE_COPY.sending, where, inspect((pending.find((p) => isLabel(p.record.role)) ?? pending[0])?.tempId));
      try {
        const { jobs } = await relay.createBundle(request, idempotencyKey);
        rememberBundle(jobs, request);
        optimistic.commit(tx, jobs);
        const label = jobs.find((j) => isLabel(j.role)) ?? jobs[0];
        settleToast(handle, label ? [label, ...jobs.filter((j) => j !== label)] : [], BUNDLE_COPY, where);
        if (jobs.length === 0) void refresh();
      } catch (err) {
        optimistic.rollback(tx);
        handle.dismiss();
        toast.error(BUNDLE_COPY.failed, `${explainError(err)} Nothing was printed.`);
      }
    };

    const resume = async (printer: PrinterRef) => {
      const tx = newOptimisticId();
      const name = printerDisplayName(printer.name);
      const held = heldOn(printer.printer_id);
      optimistic.apply({
        tx,
        printerPatches: [{ printerId: printer.printer_id, patch: READY }],
        jobPatches: held.map((j) => ({ jobId: j.job_id, patch: { status: "dispatched_to_agent", fault_reason: undefined }, intent: "resuming" })),
      });
      try {
        if (simOwns(printer.printer_id)) {
          await sim.fault(printer.printer_id, "online");
          // Zebras stay paused after a lid or media fault until told to resume. Send it, but don't block on it.
          relay.rpc(printer.printer_id, "resume_printer").catch(() => undefined);
          void refreshSim();
        } else {
          await relay.rpc(printer.printer_id, "resume_printer");
        }
        optimistic.commit(tx);
        toast.success(`${name} is ready`, held.length > 0 ? `${sentenceCase(countDocuments(held))} resuming.` : undefined, inspect(held[0]?.job_id));
      } catch (err) {
        optimistic.rollback(tx);
        toast.error(`Couldn't resume ${name}`, `${explainError(err)}${held.length > 0 ? ` ${sentenceCase(countDocuments(held))} still paused.` : ""}`);
      }
    };

    /** One job, one transaction, so a partial failure only rolls back the rows that failed. */
    const settleEach = async (jobs: JobRecord[], paint: (job: JobRecord) => Partial<JobRecord>, intent: "rerouting" | undefined, send: (job: JobRecord) => Promise<{ jobs: JobRecord[] }>) => {
      const txs = jobs.map(() => newOptimisticId());
      jobs.forEach((job, i) => optimistic.apply({ tx: txs[i]!, jobPatches: [{ jobId: job.job_id, patch: paint(job), intent }] }));
      const done: JobRecord[] = [];
      let failure: unknown;
      await Promise.all(
        jobs.map(async (job, i) => {
          try {
            const res = await send(job);
            optimistic.commit(txs[i]!, res.jobs);
            done.push(job);
          } catch (err) {
            optimistic.rollback(txs[i]!);
            failure = err;
          }
        }),
      );
      if (done.length > 0 && done.length < jobs.length) void refresh();
      return { done, failed: jobs.filter((j) => !done.includes(j)), failure };
    };

    return {
      /** Smart default test print: sends an Order Bundle if both roles exist, otherwise a test page or label for whatever printer is connected. */
      sendSmartTestPrint: () => {
        const fleet = live.current.printers;
        const hasLabel = fleet.some((p) => p.roles.includes("shipping_label_4x6"));
        const hasSlip = fleet.some((p) => p.roles.includes("packing_slip_letter"));
        if (hasLabel && hasSlip) {
          void sendOrderBundle();
          return;
        }
        if (hasSlip) {
          const printer = fleet.find((p) => p.roles.includes("packing_slip_letter"));
          void submitJob(testPackingSlipRequest(`-${Math.floor(Math.random() * 900 + 100)}`, printer?.station_id ?? activeStation(), printer?.printer_id), SLIP_COPY);
          return;
        }
        void sendOrderBundle();
      },

      /** Order Bundle: shipping label + packing slip for one order, together or not at all. */
      sendOrderBundle: () => void sendOrderBundle(),

      /** Single letter packing slip / test page for laser & office printers (like a Brother CUPS printer). */
      sendTestPage: () => {
        const printer = live.current.printers.find((p) => p.roles.includes("packing_slip_letter"));
        void submitJob(testPackingSlipRequest(`-${Math.floor(Math.random() * 900 + 100)}`, printer?.station_id ?? activeStation(), printer?.printer_id), SLIP_COPY);
      },

      /** Return label: ZPL converted for a printer that can't read ZPL. */
      sendReturnLabel: () => {
        const printer = live.current.printers.find((p) => p.roles.includes("return_label_4x6"));
        void submitJob(rolloReturnRequest(printer?.station_id ?? activeStation(), printer?.printer_id), RETURN_COPY);
      },

      /** Print a user-dropped PDF or ZPL file directly to a chosen printer. */
      printFile: (input: { kind: "pdf" | "zpl"; content: string; fileName: string; printer: PrinterRecord; copies: number }) => {
        const loc = getActiveLocation();
        const role = input.printer.roles[0] ?? (input.kind === "zpl" ? "shipping_label_4x6" : "packing_slip_letter");
        const pageSize = input.printer.capabilities.media_width_mm <= 110 ? "4x6" : "letter";
        const req: PrintJobInput = {
          location_id: loc.location_id,
          location_hint: loc.location_hint,
          station_id: input.printer.station_id,
          role,
          printer_id: input.printer.printer_id,
          copies: input.copies,
          source:
            input.kind === "zpl"
              ? { type: "raw_zpl", data: input.content, source_dpi: 203 }
              : { type: "pdf_base64", data: input.content, page_size: pageSize },
          auto_transcode: true,
          on_printer_fault: { strategy: "hold_and_notify_operator" },
          metadata: { filename: input.fileName, source: "spoolgrid-web-upload" },
        };
        void submitJob(req, FILE_COPY);
      },

      /** Label Studio / ZPL validator: print this ZPL on a connected label printer (or active bench). */
      printLabel: (zpl: string, sourceDpi: 203 | 300, source?: string, metadata?: Record<string, string>) => {
        const printer =
          live.current.printers.find((p) => p.roles.includes("shipping_label_4x6") && p.telemetry.status === "online") ??
          live.current.printers.find((p) => p.roles.includes("shipping_label_4x6"));
        void submitJob(liveZplJobRequest(zpl, sourceDpi, source, metadata, printer?.station_id ?? activeStation(), printer?.printer_id), LABEL_COPY);
      },

      /** The operator closed the lid / loaded paper: mark the printer ready and resume everything it was holding. */
      fixAndResume: (printer: PrinterRef) => void resume(printer),

      /** Operator-approved move of paused jobs to another bench. */
      moveToBench: async (jobs: JobRecord[], target: RerouteCandidate) => {
        const bench = stationLabel(target.station_id);
        const { done, failed, failure } = await settleEach(
          jobs,
          () => ({ status: "dispatched_to_agent", printer_id: target.printer_id, printer_name: target.name, station_id: target.station_id, fault_reason: undefined }),
          "rerouting",
          (job) => relay.reroute(job.job_id, target.printer_id),
        );
        if (done.length > 0) toast.success(`Moved to ${bench}`, `${sentenceCase(countDocuments(done))} printing on ${printerDisplayName(target.name)}.`, inspect(done[0]!.job_id));
        if (failed.length > 0) toast.error(`Couldn't move to ${bench}`, `${explainError(failure)} ${sentenceCase(countDocuments(failed))} still paused.`, inspect(failed[0]!.job_id, "Inspect →"));
      },

      cancel: async (jobs: JobRecord[]) => {
        const { done, failed, failure } = await settleEach(jobs, () => ({ status: "cancelled" }), undefined, (job) => relay.cancel(job.job_id));
        if (done.length > 0) toast.success(`Cancelled ${countDocuments(done)}`, "Nothing will print for this request.", inspect(done[0]!.job_id));
        if (failed.length > 0) toast.error("Couldn't cancel", `${explainError(failure)} ${sentenceCase(countDocuments(failed))} still paused.`, inspect(failed[0]!.job_id));
      },

      /** Prints the same document again under a fresh, traceable idempotency key. */
      reprint: (job: JobRecord) => {
        const copy = REPRINT_COPY;
        const original = recallJob(job.job_id);
        if (original) {
          void submitJob({ ...original, metadata: { ...original.metadata, reprint_of: job.job_id } }, copy, newIdempotencyKey(`reprint_${job.job_id}`));
          return;
        }
        // This browser didn't submit the original: ask the relay to re-dispatch what it retained.
        void (async () => {
          const tx = newOptimisticId();
          const printer = job.printer_id ? { printer_id: job.printer_id, name: job.printer_name ?? job.printer_id, station_id: job.station_id ?? STATION_ID } : undefined;
          const pending = createOptimisticJob({
            tx,
            idempotencyKey: newIdempotencyKey("reprint"),
            role: job.role,
            locationId: job.location_id || getActiveLocation().location_id,
            stationId: job.station_id,
            printer,
            copies: job.copies,
            metadata: { ...job.metadata, reprint_of: job.job_id },
            reprintOf: job.job_id,
            ignoreJobIds: live.current.jobs.filter((j) => j.metadata?.reprint_of === job.job_id).map((j) => j.job_id),
            now: Date.now(),
          });
          optimistic.apply({ tx, pendingJobs: [pending] });
          const where = `${documentName(job.role)} → ${printerPlace(job.printer_name, job.station_id)}`;
          const handle = toast.info(copy.sending, where, inspect(pending.tempId));
          try {
            const { jobs } = await relay.reprint(job.job_id);
            optimistic.commit(tx, jobs);
            settleToast(handle, jobs, copy, where);
            if (jobs.length === 0) void refresh();
          } catch (err) {
            optimistic.rollback(tx);
            handle.dismiss();
            toast.error(copy.failed, `${explainError(err)} Nothing was printed.`);
          }
        })();
      },

      /** Safe, human-approved printer command. Not optimistic: there is nothing to show until the printer answers. */
      rpc: async (printer: PrinterRef, action: Exclude<SafeRpcAction, "resume_printer">) => {
        try {
          const res = await relay.rpc(printer.printer_id, action);
          const body = res.body as { message?: unknown; result?: { message?: unknown } } | null;
          const msg = typeof body?.message === "string" ? body.message : typeof body?.result?.message === "string" ? body.result.message : undefined;
          toast.success(`${RPC_DONE[action]} · ${printerDisplayName(printer.name)}`, msg ?? `The printer answered in ${res.ms} ms.`);
        } catch (err) {
          toast.error(RPC_FAILED[action], explainError(err));
        }
      },

      // ---- Simulator (demo) controls -------------------------------------------------

      simulateFault: (printer: PrinterRef, fault: SimFault) => {
        void (async () => {
          const tx = newOptimisticId();
          optimistic.apply({
            tx,
            printerPatches: [{ printerId: printer.printer_id, patch: telemetryFor(fault) }],
            jobPatches: fault === "online" ? heldOn(printer.printer_id).map((j) => ({ jobId: j.job_id, patch: { status: "dispatched_to_agent", fault_reason: undefined }, intent: "resuming" as const })) : [],
          });
          try {
            await sim.fault(printer.printer_id, fault);
            optimistic.commit(tx);
            void refreshSim();
          } catch (err) {
            optimistic.rollback(tx);
            toast.error(`Couldn't change ${printerDisplayName(printer.name)}`, explainError(err));
          }
        })();
      },

      dropParcel: (grams?: number) => {
        void (async () => {
          const tx = newOptimisticId();
          const last = live.current.scale;
          const settling: ScaleReading = {
            scale_id: last?.scale_id ?? "scale_pending",
            agent_id: last?.agent_id ?? "agent_pending",
            location_id: last?.location_id ?? getActiveLocation().location_id,
            station_id: last?.station_id ?? STATION_ID,
            model: last?.model ?? "Scale",
            weight_grams: last?.weight_grams ?? 0,
            weight_oz: last?.weight_oz ?? 0,
            weight_lb: last?.weight_lb ?? 0,
            unit_native: last?.unit_native ?? "g",
            stable: false,
            timestamp_ms: Date.now(),
          };
          optimistic.apply({ tx, scale: settling });
          try {
            await sim.parcel(grams);
            optimistic.commit(tx);
            void refreshSim();
          } catch (err) {
            optimistic.rollback(tx);
            toast.error("Couldn't drop a parcel on the scale", explainError(err));
          }
        })();
      },

      disconnectAgent: async (ms = 6000) => {
        try {
          await sim.disconnect(ms);
          toast.info(`Bench network dropped for ${ms / 1000}s`, "New prints pause, then resume on their own when it reconnects.");
          void refreshSim();
        } catch (err) {
          toast.error("Couldn't drop the bench network", explainError(err));
        }
      },
    };
  }, [toast, optimistic, refresh, refreshSim]);
}
