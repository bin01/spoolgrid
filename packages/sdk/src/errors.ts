import type { SpoolGridErrorCode } from "@spoolgrid/protocol";

/** Client-side failure codes that never come from the relay itself. */
export type SpoolGridClientErrorCode = "NETWORK_ERROR" | "TIMEOUT" | "INVALID_RESPONSE" | "CONFIGURATION_ERROR";

export type SpoolGridApiErrorCode = SpoolGridErrorCode | SpoolGridClientErrorCode;

export interface SpoolGridApiErrorInit {
  code: SpoolGridApiErrorCode;
  message: string;
  /** HTTP status; `0` when no response was received. */
  status: number;
  requestId?: string;
  details?: unknown;
  idempotencyKey?: string;
  /** Number of attempts made (1 = no retries). */
  attempts?: number;
  cause?: unknown;
}

/** Every non-2xx response and transport failure surfaces as a `SpoolGridApiError`. */
export class SpoolGridApiError extends Error {
  readonly code: SpoolGridApiErrorCode;
  readonly status: number;
  readonly requestId: string | undefined;
  readonly details: unknown;
  readonly idempotencyKey: string | undefined;
  readonly attempts: number;

  constructor(init: SpoolGridApiErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "SpoolGridApiError";
    this.code = init.code;
    this.status = init.status;
    this.requestId = init.requestId;
    this.details = init.details;
    this.idempotencyKey = init.idempotencyKey;
    this.attempts = init.attempts ?? 1;
  }

  /** True for statuses the client may retry when the request is idempotent. */
  get retryable(): boolean {
    return RETRYABLE_STATUSES.has(this.status) || this.code === "NETWORK_ERROR" || this.code === "TIMEOUT";
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      status: this.status,
      request_id: this.requestId,
      details: this.details,
      idempotency_key: this.idempotencyKey,
      attempts: this.attempts,
    };
  }
}

export const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

export function isSpoolGridApiError(value: unknown): value is SpoolGridApiError {
  return value instanceof SpoolGridApiError;
}

const STATUS_FALLBACK_CODE: Record<number, SpoolGridErrorCode> = {
  400: "INVALID_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "INVALID_REQUEST",
  409: "INVALID_JOB_TRANSITION",
  413: "INVALID_REQUEST",
  422: "TRANSCODE_FAILED",
  429: "RATE_LIMITED",
};

/** Builds a structured error from a relay error envelope (`{ error: { code, message, … } }`) or any other body. */
export function errorFromResponse(
  status: number,
  body: unknown,
  headerRequestId: string | undefined,
  extra: { idempotencyKey?: string; attempts?: number } = {},
): SpoolGridApiError {
  const envelope =
    body && typeof body === "object" && "error" in body && body.error && typeof body.error === "object"
      ? (body.error as Record<string, unknown>)
      : undefined;
  const code =
    typeof envelope?.code === "string"
      ? (envelope.code as SpoolGridErrorCode)
      : (STATUS_FALLBACK_CODE[status] ?? "INTERNAL_ERROR");
  const message =
    typeof envelope?.message === "string"
      ? envelope.message
      : typeof body === "string" && body.length > 0
        ? body.slice(0, 500)
        : `SpoolGrid API request failed with HTTP ${status}.`;
  const requestId = typeof envelope?.request_id === "string" ? envelope.request_id : headerRequestId;
  return new SpoolGridApiError({
    code,
    message,
    status,
    requestId,
    details: envelope?.details,
    idempotencyKey: extra.idempotencyKey,
    attempts: extra.attempts,
  });
}
