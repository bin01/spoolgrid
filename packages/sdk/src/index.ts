export {
  DEFAULT_BASE_URL,
  SDK_VERSION,
  SpoolGridClient,
  newIdempotencyKey,
  normalizeSnapshot,
  type RetryOptions,
  type SpoolGridClientOptions,
} from "./client.js";
export {
  RETRYABLE_STATUSES,
  SpoolGridApiError,
  errorFromResponse,
  isSpoolGridApiError,
  type SpoolGridApiErrorCode,
  type SpoolGridApiErrorInit,
  type SpoolGridClientErrorCode,
} from "./errors.js";
export {
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  WEBHOOK_SIGNATURE_HEADER,
  signWebhookPayload,
  verifyWebhookSignature,
  type VerifyWebhookOptions,
} from "./webhooks.js";
export * from "./diagnostics.js";
export type * from "./types.js";

// Re-export the wire types integrators touch most, so `@spoolgrid/sdk` is a one-stop import.
export type {
  ConfirmationTier,
  DocumentSource,
  JobRecord,
  JobStatus,
  LocationHint,
  PrinterHealthStatus,
  PrinterRecord,
  SafeRpcAction,
  ScaleReading,
  SpoolGridErrorCode,
  WebhookEvent,
  WebhookEventType,
  ZplValidationResult,
} from "@spoolgrid/protocol";

// Control Plane (orgs, sub-orgs, API keys, pairing, billing, label studio).
export {
  ControlPlaneClient,
  DEFAULT_CONTROL_URL,
  normalizePairingCode,
  type ControlPlaneClientOptions,
} from "./control.js";
export { COMPLIANCE_STANDARDS, PLAN_TIERS } from "./controlTypes.js";
export type * from "./controlTypes.js";
