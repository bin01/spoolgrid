import type {
  InspectorEvent,
  JobRecord,
  PrintBundleRequestSchema,
  PrintJobRequestSchema,
  PrinterCapabilities,
  PrinterRecord,
  PrinterTelemetry,
  ScaleReading,
} from "@spoolgrid/protocol";

/** Request bodies as accepted on the wire (defaults are optional). */
export type PrintJobInput = (typeof PrintJobRequestSchema)["_input"];
export type PrintBundleInput = (typeof PrintBundleRequestSchema)["_input"];

export type OperatorAlert = Extract<InspectorEvent, { type: "operator.alert" }>;

export interface Snapshot {
  location_id: string;
  printers: PrinterRecord[];
  scales: ScaleReading[];
  recent_jobs: JobRecord[];
}

export type SimFault = "online" | "cover_open" | "paper_out" | "paused";

/** Shape returned by the simulator's `GET /sim/status`. */
export interface SimStatus {
  ok: true;
  simulator: string;
  agent_id: string;
  location_id: string;
  station_id: string;
  relay_url: string;
  connection: "connected" | "connecting" | "disconnected" | "suspended";
  suspended_until_ms: number | null;
  reconnect_attempts: number;
  printers: Array<{
    printer_id: string;
    name: string;
    model: string;
    station_id: string;
    roles: string[];
    capabilities: PrinterCapabilities;
    telemetry: PrinterTelemetry;
    simulated_fault: SimFault;
    jobs_printed: number;
    jobs_held: number;
  }>;
  scale: {
    scale_id: string;
    model: string;
    station_id: string;
    last_reading: ScaleReading | null;
  };
  stats: {
    jobs_received: number;
    jobs_printed: number;
    jobs_held: number;
    jobs_failed: number;
    rpcs_handled: number;
  };
}

export type RelayConnection = "connecting" | "live" | "polling" | "offline";

export type Tone = "ok" | "warn" | "bad" | "info" | "neutral";

/** Why a row is showing something the server hasn't confirmed yet. */
export type OptimisticIntent = "sending" | "resuming" | "rerouting";

/** A job as rendered: server truth plus whatever the operator just asked for. */
export type JobView = JobRecord & {
  optimistic?: OptimisticIntent;
  /** Stable React key that survives the swap from a pending `opt_…` row to the real job. */
  client_key?: string;
};
