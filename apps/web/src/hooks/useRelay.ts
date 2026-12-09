import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { InspectorEventSchema, type JobRecord, type PrinterRecord, type ScaleReading } from "@spoolgrid/protocol";
import { inspectorWsUrl, type ActiveLocation } from "../config";
import { normalizeSnapshot, relay, sim } from "../lib/api";
import { printersFromSim, sortJobs } from "../lib/format";
import {
  applyOptimistic,
  applyOptimisticOverlay,
  commitOptimistic,
  emptyOptimistic,
  hasOptimistic,
  reconcileOptimistic,
  resolveJobId,
  rollbackOptimistic,
  type OptimisticChange,
  type OptimisticState,
  type OverlayBase,
} from "../lib/optimistic";
import type { JobView, OperatorAlert, RelayConnection, SimStatus, Snapshot } from "../lib/types";

const MAX_JOBS = 200;
const PROTOCOL_RANK: Record<PrinterRecord["capabilities"]["protocol"], number> = { zpl: 0, tspl: 1, raster_thermal: 2, escpos: 3, pdf_laser: 4 };
const PING_INTERVAL_MS = 25_000;
const POLL_FAST_MS = 3_000;
const POLL_SLOW_MS = 8_000;
const SIM_PROBE_FAST_MS = 2_000;
const SIM_PROBE_SLOW_MS = 7_000;
const OPTIMISTIC_TICK_MS = 1_000;

interface State {
  wsOpen: boolean;
  wsEverOpened: boolean;
  restOk: boolean | null;
  lastSyncMs: number | null;
  lastEventMs: number | null;
  printers: Map<string, PrinterRecord>;
  jobs: Map<string, JobRecord>;
  scale: ScaleReading | null;
  alerts: Map<string, OperatorAlert>;
  sim: SimStatus | null;
  simReachable: boolean | null;
  /** What the operator just asked for and the server hasn't confirmed yet. */
  optimistic: OptimisticState;
}

type Action =
  | { type: "ws"; open: boolean }
  | { type: "rest"; ok: boolean }
  | { type: "snapshot"; snapshot: Snapshot; viaWs: boolean }
  | { type: "job"; jobs: JobRecord[] }
  | { type: "printer"; printer: PrinterRecord }
  | { type: "scale"; reading: ScaleReading }
  | { type: "alert"; alert: OperatorAlert }
  | { type: "sim"; status: SimStatus | null }
  | { type: "reset" }
  | { type: "opt.apply"; change: OptimisticChange }
  | { type: "opt.commit"; tx: string; jobs: JobRecord[] }
  | { type: "opt.rollback"; tx: string }
  | { type: "opt.tick" };

const initialState: State = {
  wsOpen: false,
  wsEverOpened: false,
  restOk: null,
  lastSyncMs: null,
  lastEventMs: null,
  printers: new Map(),
  jobs: new Map(),
  scale: null,
  alerts: new Map(),
  sim: null,
  simReachable: null,
  optimistic: emptyOptimistic(),
};

function newerReading(a: ScaleReading | null, b: ScaleReading | null): ScaleReading | null {
  if (!a) return b;
  if (!b) return a;
  return b.timestamp_ms >= a.timestamp_ms ? b : a;
}

function trimJobs(jobs: Map<string, JobRecord>): Map<string, JobRecord> {
  if (jobs.size <= MAX_JOBS) return jobs;
  return new Map(sortJobs(jobs.values()).slice(0, MAX_JOBS).map((j) => [j.job_id, j]));
}

const relayReachable = (state: State) => state.wsOpen || state.restOk === true;

/** The fleet as the server sees it. Falls back to the simulator's own view when the relay is unreachable. */
function fleetOf(state: State): { printers: PrinterRecord[]; source: FleetSource } {
  if (state.printers.size > 0 || relayReachable(state) || !state.sim) {
    return { printers: [...state.printers.values()].sort(byBench), source: state.printers.size > 0 ? "relay" : "none" };
  }
  return { printers: printersFromSim(state.sim), source: "simulator" };
}

const byBench = (a: PrinterRecord, b: PrinterRecord) =>
  a.station_id.localeCompare(b.station_id) || PROTOCOL_RANK[a.capabilities.protocol] - PROTOCOL_RANK[b.capabilities.protocol] || a.name.localeCompare(b.name);

/** Server truth, in the shape the optimistic layer overlays. */
function baseOf(state: State): OverlayBase {
  return { printers: fleetOf(state).printers, jobs: sortJobs(state.jobs.values()), scale: state.scale };
}

/** Every transition ends by dropping whatever the server has now confirmed or overtaken. */
function reducer(state: State, action: Action): State {
  const now = Date.now();
  const next = reduce(state, action, now);
  if (!hasOptimistic(next.optimistic)) return next;
  const optimistic = reconcileOptimistic(baseOf(next), next.optimistic, now);
  return optimistic === next.optimistic ? next : { ...next, optimistic };
}

function reduce(state: State, action: Action, now: number): State {
  switch (action.type) {
    case "ws":
      return { ...state, wsOpen: action.open, wsEverOpened: state.wsEverOpened || action.open };
    case "rest":
      return { ...state, restOk: action.ok };
    case "snapshot": {
      const { snapshot } = action;
      const jobs = new Map(state.jobs);
      for (const job of snapshot.recent_jobs) jobs.set(job.job_id, job);
      const scale = snapshot.scales.reduce<ScaleReading | null>((acc, r) => newerReading(acc, r), state.scale);
      return {
        ...state,
        restOk: action.viaWs ? state.restOk : true,
        lastSyncMs: now,
        printers: new Map(snapshot.printers.map((p) => [p.printer_id, p])),
        jobs: trimJobs(jobs),
        scale,
      };
    }
    case "job": {
      if (action.jobs.length === 0) return state;
      const jobs = new Map(state.jobs);
      for (const job of action.jobs) jobs.set(job.job_id, job);
      return { ...state, jobs: trimJobs(jobs), lastEventMs: now };
    }
    case "printer": {
      const printers = new Map(state.printers);
      printers.set(action.printer.printer_id, action.printer);
      return { ...state, printers, lastEventMs: now };
    }
    case "scale":
      return { ...state, scale: newerReading(state.scale, action.reading), lastEventMs: now };
    case "alert": {
      const alerts = new Map(state.alerts);
      alerts.set(action.alert.job_id, action.alert);
      return { ...state, alerts, lastEventMs: now };
    }
    case "sim": {
      const status = action.status;
      return {
        ...state,
        sim: status,
        simReachable: status !== null,
        scale: newerReading(state.scale, status?.scale.last_reading ?? null),
      };
    }
    case "reset":
      return {
        ...initialState,
        sim: state.sim,
        simReachable: state.simReachable,
      };
    case "opt.apply":
      return { ...state, optimistic: applyOptimistic(state.optimistic, baseOf(state), action.change, now) };
    case "opt.commit": {
      // The real records and the end of the pending rows land in one render: no gap, no duplicate.
      let jobs = state.jobs;
      if (action.jobs.length > 0) {
        jobs = new Map(state.jobs);
        for (const job of action.jobs) jobs.set(job.job_id, job);
        jobs = trimJobs(jobs);
      }
      return { ...state, jobs, lastEventMs: action.jobs.length > 0 ? now : state.lastEventMs, optimistic: commitOptimistic(state.optimistic, action.tx, action.jobs, now) };
    }
    case "opt.rollback":
      return { ...state, optimistic: rollbackOptimistic(state.optimistic, action.tx) };
    case "opt.tick":
      return state;
  }
}

export type FleetSource = "relay" | "simulator" | "none";

/** Paint a change on click, then settle it when the request finishes. */
export interface OptimisticApi {
  apply: (change: OptimisticChange) => void;
  /** The request succeeded; `jobs` are the records its response returned. */
  commit: (tx: string, jobs?: JobRecord[]) => void;
  /** The request failed; remove everything this action painted. */
  rollback: (tx: string) => void;
}

export interface RelayView {
  connection: RelayConnection;
  lastSyncMs: number | null;
  lastEventMs: number | null;
  /** Server truth with the operator's unconfirmed changes overlaid. */
  printers: PrinterRecord[];
  jobs: JobView[];
  scale: ScaleReading | null;
  /** The scale reading is an optimistic "Weighing…" preview. */
  weighing: boolean;
  fleetSource: FleetSource;
  alerts: Map<string, OperatorAlert>;
  sim: SimStatus | null;
  simReachable: boolean;
  /** Merge jobs returned from ad-hoc REST calls (the API tester), before the WebSocket echo arrives. */
  upsertJobs: (jobs: JobRecord[]) => void;
  optimistic: OptimisticApi;
  /** Follows a pending `opt_…` row to the real job it became. */
  resolveJobId: (id: string | null) => string | null;
  refresh: () => Promise<void>;
  refreshSim: () => Promise<void>;
}

/**
 * Live relay connection:
 *  - Inspector WebSocket with exponential-backoff reconnect + 25s keepalive pings
 *  - REST polling fallback (`GET /v1/locations/:id/status`) whenever the socket is down
 *  - Live probe of the local simulator control server (`/sim/status`)
 *  - An optimistic overlay, so every click paints before the network answers
 */
export function useRelay(location: ActiveLocation | null, authToken: string | null): RelayView {
  const [state, dispatch] = useReducer(reducer, initialState);
  const wsOpenRef = useRef(false);
  const locId = location?.location_id ?? null;
  const locHint = location?.location_hint ?? null;
  const locName = location?.name ?? "";

  // Reset warehouse-scoped fleet/jobs whenever the active warehouse or session changes.
  useEffect(() => {
    dispatch({ type: "reset" });
  }, [locId, locHint, authToken]);

  // --- Inspector WebSocket ------------------------------------------------
  useEffect(() => {
    if (!locId || !locHint || !authToken) return;
    const wsUrl = inspectorWsUrl({ location_id: locId, location_hint: locHint, name: locName }, authToken);
    let disposed = false;
    let socket: WebSocket | null = null;
    let attempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;

    const connect = () => {
      if (disposed) return;
      try {
        socket = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }
      const ws = socket;

      ws.onopen = () => {
        attempt = 0;
        wsOpenRef.current = true;
        dispatch({ type: "ws", open: true });
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send("ping");
        }, PING_INTERVAL_MS);
      };

      ws.onmessage = (event: MessageEvent) => {
        if (typeof event.data !== "string" || event.data === "pong") return;
        let raw: unknown;
        try {
          raw = JSON.parse(event.data);
        } catch {
          return;
        }
        if (typeof raw === "object" && raw !== null && (raw as { type?: unknown }).type === "snapshot") {
          const snapshot = normalizeSnapshot(raw);
          if (snapshot) dispatch({ type: "snapshot", snapshot, viaWs: true });
          return;
        }
        const parsed = InspectorEventSchema.safeParse(raw);
        if (!parsed.success) return;
        const ev = parsed.data;
        switch (ev.type) {
          case "job.updated":
            dispatch({ type: "job", jobs: [ev.job] });
            break;
          case "printer.updated":
            dispatch({ type: "printer", printer: ev.printer });
            break;
          case "scale.updated":
            dispatch({ type: "scale", reading: ev.reading });
            break;
          case "operator.alert":
            dispatch({ type: "alert", alert: ev });
            break;
          case "snapshot":
            break;
        }
      };

      ws.onclose = () => {
        if (pingTimer) clearInterval(pingTimer);
        wsOpenRef.current = false;
        if (disposed) return;
        dispatch({ type: "ws", open: false });
        scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose follows and drives reconnection.
      };
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      const delay = Math.min(15_000, 750 * 2 ** attempt) * (0.85 + Math.random() * 0.3);
      attempt++;
      reconnectTimer = setTimeout(connect, delay);
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (socket) {
        socket.onclose = null;
        socket.close(1000, "unmount");
      }
      wsOpenRef.current = false;
    };
  }, [locId, locHint, locName, authToken]);

  // --- REST fallback polling ---------------------------------------------
  const refresh = useCallback(async () => {
    if (!locId || !locHint || !authToken) return;
    try {
      const snapshot = await relay.status({ location_id: locId, location_hint: locHint, name: locName });
      dispatch({ type: "snapshot", snapshot, viaWs: false });
    } catch {
      dispatch({ type: "rest", ok: false });
    }
  }, [locId, locHint, locName, authToken]);

  const restOkRef = useRef<boolean | null>(null);
  restOkRef.current = state.restOk;

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!wsOpenRef.current) await refresh();
      if (disposed) return;
      timer = setTimeout(tick, restOkRef.current === false ? POLL_SLOW_MS : POLL_FAST_MS);
    };
    void tick();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [refresh]);

  // --- Simulator probe ------------------------------------------------------
  const refreshSim = useCallback(async () => {
    try {
      dispatch({ type: "sim", status: await sim.status() });
    } catch {
      dispatch({ type: "sim", status: null });
    }
  }, []);

  const simReachableRef = useRef<boolean | null>(null);
  simReachableRef.current = state.simReachable;

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      await refreshSim();
      if (disposed) return;
      timer = setTimeout(tick, simReachableRef.current ? SIM_PROBE_FAST_MS : SIM_PROBE_SLOW_MS);
    };
    void tick();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [refreshSim]);

  const upsertJobs = useCallback((jobs: JobRecord[]) => dispatch({ type: "job", jobs }), []);

  // --- Optimistic overlay -----------------------------------------------------
  const optimistic = useMemo<OptimisticApi>(
    () => ({
      apply: (change) => dispatch({ type: "opt.apply", change }),
      commit: (tx, jobs = []) => dispatch({ type: "opt.commit", tx, jobs }),
      rollback: (tx) => dispatch({ type: "opt.rollback", tx }),
    }),
    [],
  );

  // While something is unconfirmed, re-check once a second so a patch the server never confirms expires.
  const unsettled = hasOptimistic(state.optimistic);
  useEffect(() => {
    if (!unsettled) return;
    const id = setInterval(() => dispatch({ type: "opt.tick" }), OPTIMISTIC_TICK_MS);
    return () => clearInterval(id);
  }, [unsettled]);

  const connection: RelayConnection = state.wsOpen
    ? "live"
    : state.restOk
      ? "polling"
      : state.restOk === null && !state.wsEverOpened
        ? "connecting"
        : "offline";

  const fleet = useMemo(() => fleetOf(state), [state.printers, state.sim, state.wsOpen, state.restOk]);
  const serverJobs = useMemo(() => sortJobs(state.jobs.values()), [state.jobs]);
  const view = useMemo(
    () => applyOptimisticOverlay({ printers: fleet.printers, jobs: serverJobs, scale: state.scale }, state.optimistic),
    [fleet, serverJobs, state.scale, state.optimistic],
  );
  const aliases = state.optimistic;
  const resolve = useCallback((id: string | null) => resolveJobId(aliases, id), [aliases]);

  return {
    connection,
    lastSyncMs: state.lastSyncMs,
    lastEventMs: state.lastEventMs,
    printers: view.printers,
    jobs: view.jobs,
    scale: view.scale,
    weighing: view.weighing,
    fleetSource: fleet.source,
    alerts: state.alerts,
    sim: state.sim,
    simReachable: state.simReachable === true,
    upsertJobs,
    optimistic,
    resolveJobId: resolve,
    refresh,
    refreshSim,
  };
}
