import { describe, expect, it } from "vitest";
import type { JobRecord, PrinterRecord, ScaleReading } from "@spoolgrid/protocol";
import { holdSentence, isHeld, jobStatusView } from "./format";
import {
  SETTLE_GRACE_MS,
  UNSETTLED_TTL_MS,
  applyCollectionOverlay,
  applyOptimistic,
  applyOptimisticOverlay,
  commitOptimistic,
  createOptimisticJob,
  emptyCollectionOverlay,
  emptyOptimistic,
  hasOptimistic,
  isOptimisticId,
  newOptimisticId,
  reconcileOptimistic,
  resolveJobId,
  rollbackOptimistic,
  type OverlayBase,
} from "./optimistic";

const NOW = 1_800_000_000_000;

const job = (over: Partial<JobRecord> = {}): JobRecord => ({
  job_id: "job_real_1",
  org_id: "org_dev",
  location_id: "loc_nj_3pl_01",
  station_id: "bench_04",
  role: "shipping_label_4x6",
  printer_id: "prn_zebra_bench04",
  printer_name: "Zebra ZD421 (Bench 04)",
  status: "device_verified_printed",
  failover_strategy: "hold_and_notify_operator",
  copies: 1,
  payload_bytes: 1200,
  transcode: { applied: true, operations: ["scale_203_to_300_dpi"], output_format: "zpl", source_dpi: 203, target_dpi: 300 },
  latency: { created_at_ms: NOW - 60_000, completed_at_ms: NOW - 59_900, cloud_ms: 12, agent_ms: 4, hardware_ms: 84 },
  ...over,
});

const printer = (id: string, station: string, status: PrinterRecord["telemetry"]["status"] = "online"): PrinterRecord => ({
  printer_id: id,
  agent_id: "agt_sim_01",
  location_id: "loc_nj_3pl_01",
  station_id: station,
  name: id === "prn_zebra_bench04" ? "Zebra ZD421 (Bench 04)" : "Zebra ZD421 (Bench 05 Backup)",
  model: "Zebra ZD421",
  roles: ["shipping_label_4x6"],
  capabilities: { protocol: "zpl", transport: "tcp_9100", dpi: 300, media_width_mm: 101.6, supports_device_verification: true },
  telemetry: { status, paper_out: status === "paper_out", cover_open: status === "cover_open", ribbon_out: false, paused: false, head_overheat: false, updated_at_ms: NOW - 1000 },
});

const reading = (over: Partial<ScaleReading> = {}): ScaleReading => ({
  scale_id: "scl_dymo_bench04",
  agent_id: "agt_sim_01",
  location_id: "loc_nj_3pl_01",
  station_id: "bench_04",
  model: "Dymo M25",
  weight_grams: 0,
  weight_oz: 0,
  weight_lb: 0,
  stable: true,
  unit_native: "g",
  timestamp_ms: NOW - 5000,
  ...over,
});

const base = (over: Partial<OverlayBase> = {}): OverlayBase => ({
  printers: [printer("prn_zebra_bench04", "bench_04"), printer("prn_zebra_bench05", "bench_05")],
  jobs: [job()],
  scale: reading(),
  ...over,
});

const pendingLabel = (tx: string, key: string, tempId: string, role = "shipping_label_4x6") =>
  createOptimisticJob({ tx, tempId, idempotencyKey: key, role, locationId: "loc_nj_3pl_01", stationId: "bench_04", now: NOW, printer: printer("prn_zebra_bench04", "bench_04") });

const ids = (jobs: Array<{ job_id: string }>) => jobs.map((j) => j.job_id);

describe("optimistic job creation", () => {
  it("shows a Sending… row at the top of the list on click, before any response", () => {
    const b = base();
    const opt = applyOptimistic(emptyOptimistic(), b, { tx: "tx1", pendingJobs: [pendingLabel("tx1", "job_key_1", "opt_a")] }, NOW);
    const view = applyOptimisticOverlay(b, opt);

    expect(ids(view.jobs)).toEqual(["opt_a", "job_real_1"]);
    expect(view.jobs[0]!.optimistic).toBe("sending");
    expect(jobStatusView(view.jobs[0]!)).toMatchObject({ label: "Sending…", busy: true });
    expect(view.jobs[0]!.printer_name).toBe("Zebra ZD421 (Bench 04)");
    expect(hasOptimistic(opt)).toBe(true);
    // Server truth is never mutated.
    expect(ids(b.jobs)).toEqual(["job_real_1"]);
  });

  it("mints opt_<uuid> ids that can't collide with real job ids", () => {
    const a = newOptimisticId();
    expect(a).toMatch(/^opt_[0-9a-f-]{16,}$/);
    expect(newOptimisticId()).not.toBe(a);
    expect(isOptimisticId(a)).toBe(true);
    expect(isOptimisticId("job_01JABC")).toBe(false);
    expect(isOptimisticId(null)).toBe(false);
  });

  it("lists a two-document bundle newest-first, the way the server will", () => {
    const b = base();
    const opt = applyOptimistic(
      emptyOptimistic(),
      b,
      { tx: "tx1", pendingJobs: [pendingLabel("tx1", "bundle_k", "opt_label"), pendingLabel("tx1", "bundle_k", "opt_slip", "packing_slip_letter")] },
      NOW,
    );
    expect(ids(applyOptimisticOverlay(b, opt).jobs)).toEqual(["opt_slip", "opt_label", "job_real_1"]);
  });
});

describe("reconciliation without duplicates", () => {
  it("REST response first: the pending row becomes the real row in one step", () => {
    const b0 = base();
    let opt = applyOptimistic(emptyOptimistic(), b0, { tx: "tx1", pendingJobs: [pendingLabel("tx1", "job_key_1", "opt_a")] }, NOW);

    const real = job({ job_id: "job_new", idempotency_key: "job_key_1", status: "dispatched_to_agent", latency: { created_at_ms: NOW + 40 } });
    opt = commitOptimistic(opt, "tx1", [real], NOW + 50);
    const b1 = base({ jobs: [real, ...b0.jobs] });

    // Even before reconcile runs, the overlay shows exactly one row for this print.
    const view = applyOptimisticOverlay(b1, opt);
    expect(ids(view.jobs)).toEqual(["job_new", "job_real_1"]);
    expect(view.jobs[0]!.optimistic).toBeUndefined();
    expect(jobStatusView(view.jobs[0]!).label).toBe("Sent");
    // The row keeps its React key, so it morphs instead of remounting.
    expect(view.jobs[0]!.client_key).toBe("opt_a");

    opt = reconcileOptimistic(b1, opt, NOW + 50);
    expect(opt.pendingJobs.size).toBe(0);
    expect(ids(applyOptimisticOverlay(b1, opt).jobs)).toEqual(["job_new", "job_real_1"]);
    // An inspector opened on the pending row follows it to the real job.
    expect(resolveJobId(opt, "opt_a")).toBe("job_new");
    expect(resolveJobId(opt, "job_real_1")).toBe("job_real_1");
  });

  it("WebSocket first: the echo replaces the pending row, and the later REST response adds nothing", () => {
    const b0 = base();
    let opt = applyOptimistic(emptyOptimistic(), b0, { tx: "tx1", pendingJobs: [pendingLabel("tx1", "job_key_1", "opt_a")] }, NOW);

    const echoed = job({ job_id: "job_new", idempotency_key: "job_key_1", status: "dispatched_to_agent", latency: { created_at_ms: NOW + 20 } });
    const b1 = base({ jobs: [echoed, ...b0.jobs] });
    expect(ids(applyOptimisticOverlay(b1, opt).jobs)).toEqual(["job_new", "job_real_1"]);

    opt = reconcileOptimistic(b1, opt, NOW + 25);
    expect(opt.pendingJobs.size).toBe(0);

    // REST response lands afterwards with the same record.
    opt = commitOptimistic(opt, "tx1", [echoed], NOW + 80);
    opt = reconcileOptimistic(b1, opt, NOW + 80);
    expect(ids(applyOptimisticOverlay(b1, opt).jobs)).toEqual(["job_new", "job_real_1"]);
    expect(resolveJobId(opt, "opt_a")).toBe("job_new");
  });

  it("bundle jobs (no idempotency_key on the record) reconcile by client_ref, one document at a time", () => {
    const b0 = base();
    let opt = applyOptimistic(
      emptyOptimistic(),
      b0,
      { tx: "tx1", pendingJobs: [pendingLabel("tx1", "bundle_k", "opt_label"), pendingLabel("tx1", "bundle_k", "opt_slip", "packing_slip_letter")] },
      NOW,
    );
    const label = job({ job_id: "job_b_label", bundle_id: "bnd_1", metadata: { client_ref: "bundle_k" }, status: "dispatched_to_agent", latency: { created_at_ms: NOW + 10 } });
    const slip = job({ job_id: "job_b_slip", bundle_id: "bnd_1", role: "packing_slip_letter", metadata: { client_ref: "bundle_k" }, status: "dispatched_to_agent", latency: { created_at_ms: NOW + 10 } });

    // Only the label has been echoed so far: the slip is still pending, the label is real.
    const b1 = base({ jobs: [label, ...b0.jobs] });
    expect(ids(applyOptimisticOverlay(b1, opt).jobs)).toEqual(["opt_slip", "job_b_label", "job_real_1"]);
    opt = reconcileOptimistic(b1, opt, NOW + 15);
    expect([...opt.pendingJobs.keys()]).toEqual(["opt_slip"]);

    const b2 = base({ jobs: [slip, label, ...b0.jobs] });
    const rows = ids(applyOptimisticOverlay(b2, opt).jobs);
    expect(rows).toEqual(["job_b_slip", "job_b_label", "job_real_1"]);
    expect(new Set(rows).size).toBe(rows.length);

    opt = commitOptimistic(opt, "tx1", [label, slip], NOW + 90);
    opt = reconcileOptimistic(b2, opt, NOW + 90);
    expect(hasOptimistic(opt)).toBe(false);
    expect(resolveJobId(opt, "opt_slip")).toBe("job_b_slip");
    expect(resolveJobId(opt, "opt_label")).toBe("job_b_label");
  });

  it("pairs a REST bundle response with its pending rows by document role", () => {
    const b0 = base();
    let opt = applyOptimistic(
      emptyOptimistic(),
      b0,
      { tx: "tx1", pendingJobs: [pendingLabel("tx1", "bundle_k", "opt_label"), pendingLabel("tx1", "bundle_k", "opt_slip", "packing_slip_letter")] },
      NOW,
    );
    // The response lists the slip first and carries no client_ref at all.
    const slip = job({ job_id: "job_b_slip", role: "packing_slip_letter", latency: { created_at_ms: NOW + 10 } });
    const label = job({ job_id: "job_b_label", latency: { created_at_ms: NOW + 10 } });
    opt = commitOptimistic(opt, "tx1", [slip, label], NOW + 60);
    expect(opt.pendingJobs.get("opt_label")!.reconciledJobId).toBe("job_b_label");
    expect(opt.pendingJobs.get("opt_slip")!.reconciledJobId).toBe("job_b_slip");

    const b1 = base({ jobs: [slip, label, ...b0.jobs] });
    expect(ids(applyOptimisticOverlay(b1, opt).jobs)).toEqual(["job_b_slip", "job_b_label", "job_real_1"]);
  });

  it("never mistakes an older job for a pending relay-side reprint", () => {
    const original = job({ job_id: "job_orig" });
    const earlierReprint = job({ job_id: "job_reprint_old", metadata: { reprint_of: "job_orig" } });
    const b0 = base({ jobs: [earlierReprint, original] });
    const pending = createOptimisticJob({ tx: "tx1", tempId: "opt_r", idempotencyKey: "reprint_local", role: original.role, locationId: original.location_id, now: NOW, reprintOf: "job_orig", ignoreJobIds: ["job_reprint_old"] });
    let opt = applyOptimistic(emptyOptimistic(), b0, { tx: "tx1", pendingJobs: [pending] }, NOW);
    expect(ids(applyOptimisticOverlay(b0, opt).jobs)).toEqual(["opt_r", "job_reprint_old", "job_orig"]);

    const fresh = job({ job_id: "job_reprint_new", metadata: { reprint_of: "job_orig" }, status: "dispatched_to_agent", latency: { created_at_ms: NOW + 30 } });
    const b1 = base({ jobs: [fresh, earlierReprint, original] });
    expect(ids(applyOptimisticOverlay(b1, opt).jobs)).toEqual(["job_reprint_new", "job_reprint_old", "job_orig"]);
    opt = reconcileOptimistic(b1, opt, NOW + 30);
    expect(hasOptimistic(opt)).toBe(false);
  });

  it("gives up on a committed row the server never shows, instead of leaving a ghost", () => {
    const b = base();
    let opt = applyOptimistic(emptyOptimistic(), b, { tx: "tx1", pendingJobs: [pendingLabel("tx1", "job_key_1", "opt_a")] }, NOW);
    opt = commitOptimistic(opt, "tx1", [], NOW + 100); // 2xx, but the body named no job
    expect(ids(applyOptimisticOverlay(b, opt).jobs)).toContain("opt_a");
    expect(reconcileOptimistic(b, opt, NOW + 100 + SETTLE_GRACE_MS - 1).pendingJobs.size).toBe(1);
    expect(reconcileOptimistic(b, opt, NOW + 100 + SETTLE_GRACE_MS).pendingJobs.size).toBe(0);
  });

  it("returns the same state object when there is nothing to reconcile", () => {
    const empty = emptyOptimistic();
    expect(reconcileOptimistic(base(), empty, NOW)).toBe(empty);
    const b = base();
    const opt = applyOptimistic(empty, b, { tx: "tx1", pendingJobs: [pendingLabel("tx1", "k", "opt_a")] }, NOW);
    expect(reconcileOptimistic(b, opt, NOW + 10)).toBe(opt);
    expect(commitOptimistic(opt, "some_other_tx", [], NOW)).toBe(opt);
    expect(rollbackOptimistic(opt, "some_other_tx")).toBe(opt);
  });
});

describe("printer patch overlay", () => {
  const faulted = () => base({ printers: [printer("prn_zebra_bench04", "bench_04", "cover_open"), printer("prn_zebra_bench05", "bench_05")] });
  const ready = { status: "online", cover_open: false, paper_out: false, paused: false } as const;

  it("flips the printer to Ready on click and leaves other printers alone", () => {
    const b = faulted();
    const opt = applyOptimistic(emptyOptimistic(), b, { tx: "tx1", printerPatches: [{ printerId: "prn_zebra_bench04", patch: ready }] }, NOW);
    const view = applyOptimisticOverlay(b, opt);
    expect(view.printers[0]!.telemetry).toMatchObject({ status: "online", cover_open: false });
    expect(view.printers[1]).toBe(b.printers[1]);
    expect(b.printers[0]!.telemetry.status).toBe("cover_open");
  });

  it("keeps the patch while the server still reports the old state, then clears it once telemetry catches up", () => {
    const b0 = faulted();
    let opt = applyOptimistic(emptyOptimistic(), b0, { tx: "tx1", printerPatches: [{ printerId: "prn_zebra_bench04", patch: ready }] }, NOW);

    // A routine telemetry tick that still says "lid open" must not undo the click.
    const tick = faulted();
    tick.printers[0] = { ...tick.printers[0]!, telemetry: { ...tick.printers[0]!.telemetry, updated_at_ms: NOW + 500 } };
    opt = reconcileOptimistic(tick, opt, NOW + 500);
    expect(opt.printerPatches.size).toBe(1);
    expect(applyOptimisticOverlay(tick, opt).printers[0]!.telemetry.status).toBe("online");

    const caughtUp = base();
    opt = reconcileOptimistic(caughtUp, opt, NOW + 900);
    expect(opt.printerPatches.size).toBe(0);
    expect(opt.patchMeta.size).toBe(0);
    expect(applyOptimisticOverlay(caughtUp, opt).printers[0]).toBe(caughtUp.printers[0]);
  });

  it("lets server truth win when the printer moves to a different fault", () => {
    const b0 = faulted();
    let opt = applyOptimistic(emptyOptimistic(), b0, { tx: "tx1", printerPatches: [{ printerId: "prn_zebra_bench04", patch: ready }] }, NOW);
    const paperOut = base({ printers: [printer("prn_zebra_bench04", "bench_04", "paper_out"), printer("prn_zebra_bench05", "bench_05")] });
    expect(applyOptimisticOverlay(paperOut, opt).printers[0]!.telemetry.status).toBe("paper_out");
    opt = reconcileOptimistic(paperOut, opt, NOW + 300);
    expect(hasOptimistic(opt)).toBe(false);
  });

  it("stops claiming Ready if the server never confirms it", () => {
    const b = faulted();
    let opt = applyOptimistic(emptyOptimistic(), b, { tx: "tx1", printerPatches: [{ printerId: "prn_zebra_bench04", patch: ready }] }, NOW);
    // Request still in flight: generous safety net.
    expect(reconcileOptimistic(b, opt, NOW + UNSETTLED_TTL_MS - 1).printerPatches.size).toBe(1);
    // Request succeeded: a short grace period for telemetry to arrive.
    opt = commitOptimistic(opt, "tx1", [], NOW + 200);
    expect(reconcileOptimistic(b, opt, NOW + 200 + SETTLE_GRACE_MS - 1).printerPatches.size).toBe(1);
    opt = reconcileOptimistic(b, opt, NOW + 200 + SETTLE_GRACE_MS);
    expect(opt.printerPatches.size).toBe(0);
    expect(applyOptimisticOverlay(b, opt).printers[0]!.telemetry.status).toBe("cover_open");
  });

  it("shows a simulated fault on click", () => {
    const b = base();
    const opt = applyOptimistic(emptyOptimistic(), b, { tx: "tx1", printerPatches: [{ printerId: "prn_zebra_bench05", patch: { status: "paper_out", paper_out: true } }] }, NOW);
    expect(applyOptimisticOverlay(b, opt).printers[1]!.telemetry).toMatchObject({ status: "paper_out", paper_out: true });
  });
});

describe("job patches: fix & resume, move, cancel", () => {
  const held = job({ job_id: "job_held", status: "held_printer_fault", fault_reason: "cover_open", latency: { created_at_ms: NOW - 20_000 } });
  const heldBase = () => base({ jobs: [held, job()], printers: [printer("prn_zebra_bench04", "bench_04", "cover_open"), printer("prn_zebra_bench05", "bench_05")] });

  it("Fix & resume clears the hold and shows Resuming… on click", () => {
    const b = heldBase();
    expect(holdSentence({ printerName: b.printers[0]!.name, stationId: "bench_04", reason: "cover_open", jobs: [held] })).toBe(
      "Zebra ZD421 (Bench 4) lid is open — 1 shipping label paused so it won't print on the wrong bench.",
    );
    const opt = applyOptimistic(
      emptyOptimistic(),
      b,
      {
        tx: "tx1",
        printerPatches: [{ printerId: "prn_zebra_bench04", patch: { status: "online", cover_open: false } }],
        jobPatches: [{ jobId: "job_held", patch: { status: "dispatched_to_agent", fault_reason: undefined }, intent: "resuming" }],
      },
      NOW,
    );
    const view = applyOptimisticOverlay(b, opt);
    expect(view.jobs.filter((j) => isHeld(j.status))).toEqual([]);
    expect(jobStatusView(view.jobs[0]!)).toMatchObject({ label: "Resuming…", busy: true });
    expect(view.printers[0]!.telemetry.status).toBe("online");
    // Untouched rows keep their identity (no needless re-render).
    expect(view.jobs[1]).toBe(b.jobs[1]);
  });

  it("drops the Resuming… label as soon as the server reports anything newer", () => {
    const b0 = heldBase();
    let opt = applyOptimistic(emptyOptimistic(), b0, { tx: "tx1", jobPatches: [{ jobId: "job_held", patch: { status: "dispatched_to_agent", fault_reason: undefined }, intent: "resuming" }] }, NOW);
    opt = commitOptimistic(opt, "tx1", [], NOW + 100);

    // The server skipped straight to printed: never show a stale "Resuming…" over it.
    const printed = base({ jobs: [{ ...held, status: "device_verified_printed", fault_reason: undefined }, job()] });
    const view = applyOptimisticOverlay(printed, opt);
    expect(view.jobs[0]!.optimistic).toBeUndefined();
    expect(jobStatusView(view.jobs[0]!).label).toBe("Verified on printer");
    opt = reconcileOptimistic(printed, opt, NOW + 150);
    expect(hasOptimistic(opt)).toBe(false);
  });

  it("Move to Bench 5 re-homes the row on click", () => {
    const b = heldBase();
    const opt = applyOptimistic(
      emptyOptimistic(),
      b,
      { tx: "tx1", jobPatches: [{ jobId: "job_held", patch: { status: "dispatched_to_agent", printer_id: "prn_zebra_bench05", printer_name: "Zebra ZD421 (Bench 05 Backup)", station_id: "bench_05", fault_reason: undefined }, intent: "rerouting" }] },
      NOW,
    );
    const row = applyOptimisticOverlay(b, opt).jobs[0]!;
    expect(row).toMatchObject({ printer_id: "prn_zebra_bench05", station_id: "bench_05" });
    expect(jobStatusView(row).label).toBe("Printing…");
    expect(isHeld(row.status)).toBe(false);
  });

  it("Cancel shows Cancelled on click and settles when the server agrees", () => {
    const b0 = heldBase();
    let opt = applyOptimistic(emptyOptimistic(), b0, { tx: "tx1", jobPatches: [{ jobId: "job_held", patch: { status: "cancelled" } }] }, NOW);
    expect(jobStatusView(applyOptimisticOverlay(b0, opt).jobs[0]!).label).toBe("Cancelled");

    const cancelled = { ...held, status: "cancelled" as const };
    opt = commitOptimistic(opt, "tx1", [cancelled], NOW + 70);
    const b1 = base({ jobs: [cancelled, job()] });
    opt = reconcileOptimistic(b1, opt, NOW + 70);
    expect(hasOptimistic(opt)).toBe(false);
    expect(applyOptimisticOverlay(b1, opt).jobs[0]).toBe(cancelled);
  });
});

describe("error rollback", () => {
  it("removes the ghost row when a print request fails", () => {
    const b = base();
    let opt = applyOptimistic(emptyOptimistic(), b, { tx: "tx1", pendingJobs: [pendingLabel("tx1", "k1", "opt_a"), pendingLabel("tx1", "k1", "opt_b", "packing_slip_letter")] }, NOW);
    expect(applyOptimisticOverlay(b, opt).jobs).toHaveLength(3);
    opt = rollbackOptimistic(opt, "tx1");
    expect(ids(applyOptimisticOverlay(b, opt).jobs)).toEqual(["job_real_1"]);
    expect(hasOptimistic(opt)).toBe(false);
  });

  it("puts the hold back exactly as it was when Fix & resume fails", () => {
    const held = job({ job_id: "job_held", status: "held_printer_fault", fault_reason: "cover_open" });
    const b = base({ jobs: [held], printers: [printer("prn_zebra_bench04", "bench_04", "cover_open")] });
    let opt = applyOptimistic(
      emptyOptimistic(),
      b,
      {
        tx: "tx1",
        printerPatches: [{ printerId: "prn_zebra_bench04", patch: { status: "online", cover_open: false } }],
        jobPatches: [{ jobId: "job_held", patch: { status: "dispatched_to_agent", fault_reason: undefined }, intent: "resuming" }],
      },
      NOW,
    );
    opt = rollbackOptimistic(opt, "tx1");
    const view = applyOptimisticOverlay(b, opt);
    expect(view.jobs[0]).toBe(held);
    expect(view.printers[0]).toBe(b.printers[0]);
    expect(jobStatusView(view.jobs[0]!).label).toBe("Paused · Lid open");
    expect(opt.patchMeta.size).toBe(0);
  });

  it("only rolls back its own action: a failed request can't undo a newer click on the same row", () => {
    const held = job({ job_id: "job_held", status: "held_printer_fault", fault_reason: "cover_open" });
    const b = base({ jobs: [held] });
    let opt = applyOptimistic(emptyOptimistic(), b, { tx: "resume", jobPatches: [{ jobId: "job_held", patch: { status: "dispatched_to_agent" }, intent: "resuming" }] }, NOW);
    opt = applyOptimistic(opt, b, { tx: "cancel", jobPatches: [{ jobId: "job_held", patch: { status: "cancelled" } }] }, NOW + 10);
    opt = rollbackOptimistic(opt, "resume"); // the older request fails late
    expect(applyOptimisticOverlay(b, opt).jobs[0]!.status).toBe("cancelled");
    opt = rollbackOptimistic(opt, "cancel");
    expect(applyOptimisticOverlay(b, opt).jobs[0]).toBe(held);
  });

  it("leaves other in-flight actions untouched", () => {
    const b = base();
    let opt = applyOptimistic(emptyOptimistic(), b, { tx: "tx1", pendingJobs: [pendingLabel("tx1", "k1", "opt_a")] }, NOW);
    opt = applyOptimistic(opt, b, { tx: "tx2", pendingJobs: [pendingLabel("tx2", "k2", "opt_b")] }, NOW + 5);
    opt = rollbackOptimistic(opt, "tx1");
    expect(ids(applyOptimisticOverlay(b, opt).jobs)).toEqual(["opt_b", "job_real_1"]);
  });
});

describe("scale preview", () => {
  const settling = reading({ scale_id: "pending", stable: false, timestamp_ms: NOW });

  it("shows Weighing… on click and yields to the first real reading", () => {
    const b0 = base();
    let opt = applyOptimistic(emptyOptimistic(), b0, { tx: "tx1", scale: settling }, NOW);
    const view = applyOptimisticOverlay(b0, opt);
    expect(view.weighing).toBe(true);
    expect(view.scale).toBe(settling);

    const b1 = base({ scale: reading({ weight_grams: 1049, weight_lb: 2.31, weight_oz: 37, stable: false, timestamp_ms: NOW + 120 }) });
    expect(applyOptimisticOverlay(b1, opt)).toMatchObject({ weighing: false, scale: b1.scale });
    opt = reconcileOptimistic(b1, opt, NOW + 120);
    expect(opt.pendingScale).toBeNull();
    expect(hasOptimistic(opt)).toBe(false);
  });

  it("rolls back to the last real reading when the request fails", () => {
    const b = base();
    let opt = applyOptimistic(emptyOptimistic(), b, { tx: "tx1", scale: settling }, NOW);
    opt = rollbackOptimistic(opt, "tx1");
    expect(applyOptimisticOverlay(b, opt)).toMatchObject({ weighing: false, scale: b.scale });
  });
});

describe("list overlay for accounts, keys and templates", () => {
  type Key = { key_id: string; label: string; active: boolean };
  const keys: Key[] = [
    { key_id: "key_1", label: "WMS production", active: true },
    { key_id: "key_2", label: "CI", active: true },
  ];
  const idOf = (k: Key) => k.key_id;

  it("inserts, patches and removes without touching the server list", () => {
    const overlay = emptyCollectionOverlay<Key>();
    overlay.inserts.push({ key_id: "opt_new", label: "Shopify app", active: true });
    overlay.patches.set("key_1", { active: false });
    overlay.removals.add("key_2");
    expect(applyCollectionOverlay(keys, overlay, idOf)).toEqual([
      { key_id: "opt_new", label: "Shopify app", active: true },
      { key_id: "key_1", label: "WMS production", active: false },
    ]);
    expect(keys[0]!.active).toBe(true);
    expect(applyCollectionOverlay(keys, emptyCollectionOverlay<Key>(), idOf)).toEqual(keys);
  });

  it("never shows an inserted row twice once the server returns it", () => {
    const overlay = emptyCollectionOverlay<Key>();
    overlay.inserts.push({ key_id: "key_2", label: "CI (optimistic)", active: true });
    expect(applyCollectionOverlay(keys, overlay, idOf).map(idOf)).toEqual(["key_1", "key_2"]);
  });
});
