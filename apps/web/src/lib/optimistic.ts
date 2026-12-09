/**
 * Optimistic state layer.
 *
 * Every mutation in the console paints its result on click, before the network answers.
 * This module is the pure core of that: it holds what the operator just asked for
 * (pending jobs, job/printer patches, a settling scale preview), overlays it on server
 * truth, and drops each piece the moment the server catches up, moves on, or the request
 * fails. No React, no I/O, so every rule here is unit tested.
 *
 * Lifecycle of one user action (a "transaction", `tx`):
 *   applyOptimistic()    on click, synchronously
 *   commitOptimistic()   when the request succeeds (pairs pending rows with real jobs)
 *   rollbackOptimistic() when it fails
 *   reconcileOptimistic() whenever server state changes (REST or WebSocket), and on a timer
 */
import type { JobRecord, PrinterRecord, PrinterTelemetry, ScaleReading } from "@spoolgrid/protocol";
import type { JobView, OptimisticIntent } from "./types";

export const OPTIMISTIC_PREFIX = "opt_";
/** After a request succeeds, how long we keep showing the intent while the server catches up. */
export const SETTLE_GRACE_MS = 8_000;
/** Safety net for a patch whose request never settles (requests time out well before this). */
export const UNSETTLED_TTL_MS = 30_000;
const MAX_ALIASES = 64;

export interface OptimisticJob {
  /** Temporary `opt_<uuid>` id; also the row's `job_id` until the real record arrives. */
  tempId: string;
  /** Sent as `Idempotency-Key` and `metadata.client_ref`, so the real record can be recognised on any channel. */
  idempotencyKey: string;
  /** Set once the REST response names the real job. */
  reconciledJobId?: string;
  createdAtMs: number;
  /** The user action this row belongs to. */
  tx: string;
  /** Placeholder shown until the real record arrives. */
  record: JobRecord;
  /** Relay-side reprints carry no client key; they are recognised by `metadata.reprint_of` instead. */
  reprintOf?: string;
  /** Jobs that already existed when this row was created and must never be mistaken for it. */
  ignoreJobIds?: string[];
  /** Set on commit when the response named no job: wait this long for the WebSocket, then give up. */
  expiresAtMs?: number;
}

interface PatchMeta {
  tx: string;
  /** What the server said for each patched field when the patch was applied. */
  baseline: Record<string, unknown>;
  intent?: OptimisticIntent;
  expiresAtMs: number;
}

export interface OptimisticState {
  pendingJobs: Map<string, OptimisticJob>;
  jobPatches: Map<string, Partial<JobRecord>>;
  printerPatches: Map<string, Partial<PrinterTelemetry>>;
  /** "Weighing…" preview shown from the click until the scale reports. */
  pendingScale: ScaleReading | null;
  /** Bookkeeping for patches, keyed `job:<id>`, `printer:<id>` or `scale`. */
  patchMeta: Map<string, PatchMeta>;
  /** `opt_…` id → real job id, so an open inspector follows the row when it becomes real. */
  aliases: Map<string, string>;
}

export interface OverlayBase {
  printers: PrinterRecord[];
  /** Newest first. */
  jobs: JobRecord[];
  scale: ScaleReading | null;
}

export interface OverlayView {
  printers: PrinterRecord[];
  jobs: JobView[];
  scale: ScaleReading | null;
  /** True while the scale reading is an optimistic "Weighing…" preview. */
  weighing: boolean;
}

export interface OptimisticChange {
  tx: string;
  pendingJobs?: OptimisticJob[];
  jobPatches?: Array<{ jobId: string; patch: Partial<JobRecord>; intent?: OptimisticIntent }>;
  printerPatches?: Array<{ printerId: string; patch: Partial<PrinterTelemetry> }>;
  scale?: ScaleReading;
}

const jobKey = (id: string) => `job:${id}`;
const printerKey = (id: string) => `printer:${id}`;
const SCALE_KEY = "scale";

export function emptyOptimistic(): OptimisticState {
  return { pendingJobs: new Map(), jobPatches: new Map(), printerPatches: new Map(), pendingScale: null, patchMeta: new Map(), aliases: new Map() };
}

export function newOptimisticId(): string {
  const uuid = typeof globalThis.crypto?.randomUUID === "function" ? globalThis.crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `${OPTIMISTIC_PREFIX}${uuid}`;
}

export const isOptimisticId = (id: string | null | undefined): boolean => !!id && id.startsWith(OPTIMISTIC_PREFIX);

/** Anything still waiting on the server? Drives the reconcile timer. */
export function hasOptimistic(state: OptimisticState): boolean {
  return state.pendingJobs.size > 0 || state.jobPatches.size > 0 || state.printerPatches.size > 0 || state.pendingScale !== null;
}

/** Follows a pending `opt_…` id to the real job it became (or returns the id unchanged). */
export function resolveJobId(state: OptimisticState, id: string | null): string | null {
  return id === null ? null : (state.aliases.get(id) ?? id);
}

/** Builds the placeholder row for a print that has been requested but not yet acknowledged. */
export function createOptimisticJob(input: {
  tx: string;
  idempotencyKey: string;
  role: string;
  locationId: string;
  now: number;
  stationId?: string;
  printer?: Pick<PrinterRecord, "printer_id" | "name" | "station_id">;
  bundleId?: string;
  copies?: number;
  metadata?: Record<string, string>;
  reprintOf?: string;
  ignoreJobIds?: string[];
  tempId?: string;
}): OptimisticJob {
  const tempId = input.tempId ?? newOptimisticId();
  return {
    tempId,
    idempotencyKey: input.idempotencyKey,
    createdAtMs: input.now,
    tx: input.tx,
    reprintOf: input.reprintOf,
    ignoreJobIds: input.ignoreJobIds,
    record: {
      job_id: tempId,
      bundle_id: input.bundleId,
      idempotency_key: input.idempotencyKey,
      org_id: "",
      location_id: input.locationId,
      station_id: input.printer?.station_id ?? input.stationId,
      role: input.role,
      printer_id: input.printer?.printer_id,
      printer_name: input.printer?.name,
      status: "queued",
      failover_strategy: "hold_and_notify_operator",
      copies: input.copies ?? 1,
      payload_bytes: 0,
      transcode: { applied: false, operations: [], output_format: "zpl" },
      latency: { created_at_ms: input.now },
      metadata: input.metadata,
    },
  };
}

// ---------------------------------------------------------------------------
// Recognising the real record behind a pending row
// ---------------------------------------------------------------------------

function isRealFor(pending: OptimisticJob, job: JobRecord): boolean {
  if (pending.reconciledJobId) return job.job_id === pending.reconciledJobId;
  if (pending.ignoreJobIds?.includes(job.job_id)) return false;
  if (job.role !== pending.record.role) return false;
  if (job.idempotency_key !== undefined && job.idempotency_key === pending.idempotencyKey) return true;
  if (job.metadata?.client_ref !== undefined && job.metadata.client_ref === pending.idempotencyKey) return true;
  return pending.reprintOf !== undefined && job.metadata?.reprint_of === pending.reprintOf;
}

/** Pairs each pending row with at most one real job (and vice versa): `tempId → job_id`. */
function matchPending(jobs: readonly JobRecord[], pending: ReadonlyMap<string, OptimisticJob>): Map<string, string> {
  const matched = new Map<string, string>();
  if (pending.size === 0) return matched;
  const claimed = new Set<string>();
  for (const p of pending.values()) {
    const real = jobs.find((j) => !claimed.has(j.job_id) && isRealFor(p, j));
    if (real) {
      claimed.add(real.job_id);
      matched.set(p.tempId, real.job_id);
    }
  }
  return matched;
}

// ---------------------------------------------------------------------------
// Patches
// ---------------------------------------------------------------------------

type Fields = Record<string, unknown>;

/**
 * A patch has done its job when the server agrees with it (caught up), or when the server has
 * changed any patched field since the click (moved on: server truth wins over a stale intent).
 */
function patchSettled(base: Fields, patch: Fields, baseline: Fields): boolean {
  const keys = Object.keys(patch);
  const caughtUp = keys.every((k) => base[k] === patch[k]);
  const movedOn = keys.some((k) => base[k] !== baseline[k]);
  return caughtUp || movedOn;
}

/** The scale has spoken since the click (any new reading, so browser/agent clock skew can't matter). */
function scaleReported(base: OverlayBase, state: OptimisticState): boolean {
  const meta = state.patchMeta.get(SCALE_KEY);
  return base.scale !== null && base.scale.timestamp_ms !== meta?.baseline.timestamp_ms;
}

function baselineOf(base: Fields | undefined, patch: Fields, previous?: Fields): Fields {
  const out: Fields = {};
  for (const k of Object.keys(patch)) out[k] = previous && k in previous ? previous[k] : base?.[k];
  return out;
}

function withAlias(aliases: Map<string, string>, tempId: string, jobId: string): void {
  aliases.delete(tempId);
  aliases.set(tempId, jobId);
  while (aliases.size > MAX_ALIASES) {
    const oldest = aliases.keys().next().value;
    if (oldest === undefined) break;
    aliases.delete(oldest);
  }
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

/** On click: record what the operator asked for. `base` is server truth, used as the baseline. */
export function applyOptimistic(state: OptimisticState, base: OverlayBase, change: OptimisticChange, now: number): OptimisticState {
  const next: OptimisticState = {
    pendingJobs: new Map(state.pendingJobs),
    jobPatches: new Map(state.jobPatches),
    printerPatches: new Map(state.printerPatches),
    pendingScale: state.pendingScale,
    patchMeta: new Map(state.patchMeta),
    aliases: state.aliases,
  };
  const expiresAtMs = now + UNSETTLED_TTL_MS;

  for (const job of change.pendingJobs ?? []) next.pendingJobs.set(job.tempId, { ...job, tx: change.tx });

  for (const { jobId, patch, intent } of change.jobPatches ?? []) {
    const key = jobKey(jobId);
    const existing = next.jobPatches.get(jobId);
    const merged = { ...existing, ...patch };
    const server = base.jobs.find((j) => j.job_id === jobId) as Fields | undefined;
    next.jobPatches.set(jobId, merged);
    next.patchMeta.set(key, { tx: change.tx, intent, expiresAtMs, baseline: baselineOf(server, merged as Fields, next.patchMeta.get(key)?.baseline) });
  }

  for (const { printerId, patch } of change.printerPatches ?? []) {
    const key = printerKey(printerId);
    const existing = next.printerPatches.get(printerId);
    const merged = { ...existing, ...patch };
    const server = base.printers.find((p) => p.printer_id === printerId)?.telemetry as Fields | undefined;
    next.printerPatches.set(printerId, merged);
    next.patchMeta.set(key, { tx: change.tx, expiresAtMs, baseline: baselineOf(server, merged as Fields, next.patchMeta.get(key)?.baseline) });
  }

  if (change.scale) {
    next.pendingScale = change.scale;
    next.patchMeta.set(SCALE_KEY, { tx: change.tx, expiresAtMs, baseline: { timestamp_ms: base.scale?.timestamp_ms } });
  }
  return next;
}

/**
 * The request succeeded. Pending rows are paired with the real jobs the response named, and
 * patches get a short grace period to be confirmed by the server before server truth wins.
 */
export function commitOptimistic(state: OptimisticState, tx: string, realJobs: readonly JobRecord[], now: number): OptimisticState {
  const mine = [...state.pendingJobs.values()].filter((p) => p.tx === tx);
  const touchesPatches = [...state.patchMeta.values()].some((m) => m.tx === tx);
  if (mine.length === 0 && !touchesPatches) return state;

  const pendingJobs = new Map(state.pendingJobs);
  const aliases = new Map(state.aliases);
  const unclaimed = [...realJobs];
  for (const p of mine) {
    // Prefer the job with the same document role; fall back to response order.
    let index = unclaimed.findIndex((j) => j.role === p.record.role);
    if (index < 0 && unclaimed.length > 0) index = 0;
    if (index >= 0) {
      const real = unclaimed.splice(index, 1)[0]!;
      pendingJobs.set(p.tempId, { ...p, reconciledJobId: real.job_id });
      withAlias(aliases, p.tempId, real.job_id);
    } else {
      pendingJobs.set(p.tempId, { ...p, expiresAtMs: now + SETTLE_GRACE_MS });
    }
  }

  const patchMeta = new Map(state.patchMeta);
  for (const [key, meta] of patchMeta) {
    if (meta.tx === tx) patchMeta.set(key, { ...meta, expiresAtMs: Math.min(meta.expiresAtMs, now + SETTLE_GRACE_MS) });
  }
  return { ...state, pendingJobs, aliases, patchMeta };
}

/** The request failed: remove everything this action painted. Newer actions on the same row are left alone. */
export function rollbackOptimistic(state: OptimisticState, tx: string): OptimisticState {
  const pendingJobs = new Map(state.pendingJobs);
  const jobPatches = new Map(state.jobPatches);
  const printerPatches = new Map(state.printerPatches);
  const patchMeta = new Map(state.patchMeta);
  let pendingScale = state.pendingScale;
  let changed = false;

  for (const [tempId, p] of pendingJobs) {
    if (p.tx === tx) {
      pendingJobs.delete(tempId);
      changed = true;
    }
  }
  for (const [key, meta] of patchMeta) {
    if (meta.tx !== tx) continue;
    patchMeta.delete(key);
    changed = true;
    if (key === SCALE_KEY) pendingScale = null;
    else if (key.startsWith("job:")) jobPatches.delete(key.slice(4));
    else if (key.startsWith("printer:")) printerPatches.delete(key.slice(8));
  }
  return changed ? { ...state, pendingJobs, jobPatches, printerPatches, patchMeta, pendingScale } : state;
}

/**
 * Server state changed (or time passed): drop everything the server has confirmed, overtaken
 * or that has waited too long. Returns the same object when there is nothing to drop.
 */
export function reconcileOptimistic(base: OverlayBase, state: OptimisticState, now: number): OptimisticState {
  if (!hasOptimistic(state)) return state;
  let changed = false;

  const pendingJobs = new Map(state.pendingJobs);
  const aliases = new Map(state.aliases);
  const matched = matchPending(base.jobs, state.pendingJobs);
  for (const [tempId, p] of state.pendingJobs) {
    const realId = matched.get(tempId);
    if (realId !== undefined) {
      pendingJobs.delete(tempId);
      withAlias(aliases, tempId, realId);
      changed = true;
    } else if (p.expiresAtMs !== undefined && now >= p.expiresAtMs) {
      pendingJobs.delete(tempId);
      changed = true;
    }
  }

  const patchMeta = new Map(state.patchMeta);
  const jobPatches = new Map(state.jobPatches);
  for (const [jobId, patch] of state.jobPatches) {
    const meta = state.patchMeta.get(jobKey(jobId));
    const server = base.jobs.find((j) => j.job_id === jobId);
    if (!meta || !server || now >= meta.expiresAtMs || patchSettled(server as Fields, patch as Fields, meta.baseline)) {
      jobPatches.delete(jobId);
      patchMeta.delete(jobKey(jobId));
      changed = true;
    }
  }

  const printerPatches = new Map(state.printerPatches);
  for (const [printerId, patch] of state.printerPatches) {
    const meta = state.patchMeta.get(printerKey(printerId));
    const server = base.printers.find((p) => p.printer_id === printerId);
    if (!meta || !server || now >= meta.expiresAtMs || patchSettled(server.telemetry as Fields, patch as Fields, meta.baseline)) {
      printerPatches.delete(printerId);
      patchMeta.delete(printerKey(printerId));
      changed = true;
    }
  }

  let pendingScale = state.pendingScale;
  if (pendingScale) {
    const meta = state.patchMeta.get(SCALE_KEY);
    if (!meta || scaleReported(base, state) || now >= meta.expiresAtMs) {
      pendingScale = null;
      patchMeta.delete(SCALE_KEY);
      changed = true;
    }
  }

  return changed ? { pendingJobs, jobPatches, printerPatches, pendingScale, patchMeta, aliases } : state;
}

// ---------------------------------------------------------------------------
// Overlay
// ---------------------------------------------------------------------------

/**
 * What the operator should see right now: pending rows on top, patches applied, and never a
 * duplicate. A pending row disappears in the same render its real record shows up, whichever
 * channel (REST response or WebSocket) delivers it first.
 */
export function applyOptimisticOverlay(base: OverlayBase, opt: OptimisticState): OverlayView {
  const matched = matchPending(base.jobs, opt.pendingJobs);

  // Real job id → the `opt_…` id it replaced, so the row keeps its React key.
  const keyFor = new Map<string, string>();
  for (const [tempId, jobId] of opt.aliases) keyFor.set(jobId, tempId);
  for (const [tempId, jobId] of matched) keyFor.set(jobId, tempId);

  const pendingRows: JobView[] = [];
  for (const p of opt.pendingJobs.values()) {
    if (!matched.has(p.tempId)) pendingRows.push({ ...p.record, optimistic: "sending", client_key: p.tempId });
  }
  // Newest first, matching the server's own ordering so rows don't swap places when they become real.
  pendingRows.reverse();

  const realRows: JobView[] = base.jobs.map((job) => {
    const patch = opt.jobPatches.get(job.job_id);
    const meta = patch ? opt.patchMeta.get(jobKey(job.job_id)) : undefined;
    const live = patch && meta && !patchSettled(job as Fields, patch as Fields, meta.baseline);
    const clientKey = keyFor.get(job.job_id);
    if (!live && clientKey === undefined) return job;
    const view: JobView = live ? { ...job, ...patch } : { ...job };
    if (live && meta.intent) view.optimistic = meta.intent;
    if (clientKey !== undefined) view.client_key = clientKey;
    return view;
  });

  const printers = base.printers.map((printer) => {
    const patch = opt.printerPatches.get(printer.printer_id);
    const meta = patch ? opt.patchMeta.get(printerKey(printer.printer_id)) : undefined;
    if (!patch || !meta || patchSettled(printer.telemetry as Fields, patch as Fields, meta.baseline)) return printer;
    return { ...printer, telemetry: { ...printer.telemetry, ...patch } };
  });

  const weighing = opt.pendingScale !== null && !scaleReported(base, opt);

  return {
    printers,
    jobs: pendingRows.length > 0 ? [...pendingRows, ...realRows] : realRows,
    scale: weighing ? opt.pendingScale : base.scale,
    weighing,
  };
}

// ---------------------------------------------------------------------------
// Generic list overlay (customer accounts, API keys, saved templates)
// ---------------------------------------------------------------------------

export interface CollectionOverlay<T> {
  /** Rows shown before the server has created them. */
  inserts: T[];
  /** Field changes shown before the server has applied them (e.g. a key marked revoked). */
  patches: Map<string, Partial<T>>;
  /** Rows hidden before the server has deleted them. */
  removals: Set<string>;
}

export function emptyCollectionOverlay<T>(): CollectionOverlay<T> {
  return { inserts: [], patches: new Map(), removals: new Set() };
}

/** Server list + optimistic edits. Inserts go first and never duplicate a row the server already returned. */
export function applyCollectionOverlay<T>(base: readonly T[], overlay: CollectionOverlay<T>, idOf: (item: T) => string): T[] {
  const known = new Set(base.map(idOf));
  const inserts = overlay.inserts.filter((item) => !known.has(idOf(item)) && !overlay.removals.has(idOf(item)));
  const rows = base
    .filter((item) => !overlay.removals.has(idOf(item)))
    .map((item) => {
      const patch = overlay.patches.get(idOf(item));
      return patch ? { ...item, ...patch } : item;
    });
  return [...inserts, ...rows];
}
