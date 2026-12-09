import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { InspectorEventSchema, type JobRecord, type PrinterRecord, type ScaleReading } from "@spoolgrid/protocol";
import { INSPECTOR_WS_URL } from "../config";
import { normalizeSnapshot, relay, sim } from "../lib/api";
import { sortJobs } from "../lib/format";
import type { OperatorAlert, RelayConnection, SimStatus, Snapshot } from "../lib/types";

const MAX_JOBS = 200;
const PROTOCOL_RANK: Record<PrinterRecord["capabilities"]["protocol"], number> = { zpl: 0, tspl: 1, raster_thermal: 2, escpos: 3, pdf_laser: 4 };
const PING_INTERVAL_MS = 25_000;
const POLL_FAST_MS = 3_000;
const POLL_SLOW_MS = 8_000;
const SIM_PROBE_FAST_MS = 2_000;
const SIM_PROBE_SLOW_MS = 7_000;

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
}

type Action =
  | { type: "ws"; open: boolean }
  | { type: "rest"; ok: boolean }
  | { type: "snapshot"; snapshot: Snapshot; viaWs: boolean }
  | { type: "job"; jobs: JobRecord[] }
  | { type: "printer"; printer: PrinterRecord }
  | { type: "scale"; reading: ScaleReading }
  | { type: "alert"; alert: OperatorAlert }
  | { type: "sim"; status: SimStatus | null };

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

function reducer(state: State, action: Action): State {
  const now = Date.now();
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
  }
}

export interface RelayView {
  connection: RelayConnection;
  lastSyncMs: number | null;
  lastEventMs: number | null;
  printers: PrinterRecord[];
  jobs: JobRecord[];
  scale: ScaleReading | null;
  alerts: Map<string, OperatorAlert>;
  sim: SimStatus | null;
  simReachable: boolean;
  /** Merge jobs returned from REST mutations (optimistic, before the WS echo arrives). */
  upsertJobs: (jobs: JobRecord[]) => void;
  refresh: () => Promise<void>;
  refreshSim: () => Promise<void>;
}

/**
 * Live relay connection:
 *  - Inspector WebSocket with exponential-backoff reconnect + 25s keepalive pings
 *  - REST polling fallback (`GET /v1/locations/:id/status`) whenever the socket is down
 *  - Live probe of the local simulator control server (`/sim/status`)
 */
export function useRelay(): RelayView {
  const [state, dispatch] = useReducer(reducer, initialState);
  const wsOpenRef = useRef(false);

  // --- Inspector WebSocket ------------------------------------------------
  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let attempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;

    const connect = () => {
      if (disposed) return;
      try {
        socket = new WebSocket(INSPECTOR_WS_URL);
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
  }, []);

  // --- REST fallback polling ---------------------------------------------
  const refresh = useCallback(async () => {
    try {
      const snapshot = await relay.status();
      dispatch({ type: "snapshot", snapshot, viaWs: false });
    } catch {
      dispatch({ type: "rest", ok: false });
    }
  }, []);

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

  const connection: RelayConnection = state.wsOpen
    ? "live"
    : state.restOk
      ? "polling"
      : state.restOk === null && !state.wsEverOpened
        ? "connecting"
        : "offline";

  const printers = useMemo(
    () =>
      [...state.printers.values()].sort(
        (a, b) =>
          a.station_id.localeCompare(b.station_id) ||
          PROTOCOL_RANK[a.capabilities.protocol] - PROTOCOL_RANK[b.capabilities.protocol] ||
          a.name.localeCompare(b.name),
      ),
    [state.printers],
  );
  const jobs = useMemo(() => sortJobs(state.jobs.values()), [state.jobs]);

  return {
    connection,
    lastSyncMs: state.lastSyncMs,
    lastEventMs: state.lastEventMs,
    printers,
    jobs,
    scale: state.scale,
    alerts: state.alerts,
    sim: state.sim,
    simReachable: state.simReachable === true,
    upsertJobs,
    refresh,
    refreshSim,
  };
}
