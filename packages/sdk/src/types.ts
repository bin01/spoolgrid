import type {
  BundleDocumentSpecSchema,
  JobRecord,
  LocationHint,
  PrintBundleRequestSchema,
  PrintJobRequestSchema,
  PrinterRecord,
  SafeRpcAction,
  ScaleReading,
  ZplValidationResult,
} from "@spoolgrid/protocol";

// Only *types* are imported from @spoolgrid/protocol so the SDK ships with zero
// runtime dependencies (no zod in integrators' bundles).

/** Wire shape of `POST /v1/jobs` before server-side defaults are applied. */
type PrintJobWireInput = (typeof PrintJobRequestSchema)["_input"];
type PrintBundleWireInput = (typeof PrintBundleRequestSchema)["_input"];

/**
 * A print job request. `location_id` / `location_hint` may be omitted when the
 * client was constructed with `defaultLocationId` / `defaultLocationHint`.
 */
export type PrintJobInput = Omit<PrintJobWireInput, "location_id" | "location_hint"> & {
  location_id?: string;
  location_hint?: LocationHint;
};

export type BundleDocumentInput = (typeof BundleDocumentSpecSchema)["_input"];

/** An atomic multi-document bundle (e.g. 4×6 shipping label + packing slip). */
export type PrintBundleInput = Omit<PrintBundleWireInput, "location_id" | "location_hint"> & {
  location_id?: string;
  location_hint?: LocationHint;
};

export interface BundleRecord {
  bundle_id: string;
  idempotency_key?: string;
  station_id: string;
  status: "open" | "completed" | "completed_with_failures";
  job_ids: string[];
  created_at_ms: number;
  completed_at_ms?: number;
  metadata?: Record<string, string>;
}

/** Point-in-time view of one warehouse's `SiteRelayDO`. */
export interface SiteSnapshot {
  location_id: string;
  printers: PrinterRecord[];
  scales: ScaleReading[];
  recent_jobs: JobRecord[];
}

export interface HealthResponse {
  ok: boolean;
  service: string;
  environment?: string;
  time_ms: number;
}

export interface PrintJobResult {
  job: JobRecord;
  /** `true` when the Idempotency-Key matched an earlier request and the original job was replayed. */
  deduplicated: boolean;
}

export interface PrintBundleResult {
  bundle: BundleRecord;
  jobs: JobRecord[];
  deduplicated: boolean;
}

export interface PrinterRpcResult {
  rpc_id: string;
  action: SafeRpcAction;
}

export interface ZplConversion {
  source_dpi: 203 | 300;
  target_dpi: 203 | 300;
  converted: boolean;
  zpl: string;
}

export interface ValidateZplResult {
  validation: ZplValidationResult;
  conversion?: ZplConversion;
}

export interface MutationOptions {
  /**
   * Idempotency key sent as `Idempotency-Key`. Pass `false` to send none (and
   * thereby disable automatic retries for this call). When omitted the client
   * generates one if `autoIdempotencyKeys` is enabled (the default).
   */
  idempotencyKey?: string | false;
  signal?: AbortSignal;
}

export interface RequestOptions {
  signal?: AbortSignal;
}
