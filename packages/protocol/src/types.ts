import { z } from "zod";

export const LocationHintSchema = z.enum([
  "wnam",
  "enam",
  "sam",
  "weur",
  "eeur",
  "apac",
  "oc",
  "afr",
  "me",
]);
export type LocationHint = z.infer<typeof LocationHintSchema>;

export const PrinterProtocolSchema = z.enum([
  "zpl",
  "raster_thermal",
  "pdf_laser",
  "escpos",
  "tspl",
]);
export type PrinterProtocol = z.infer<typeof PrinterProtocolSchema>;

export const PrinterTransportSchema = z.enum([
  "tcp_9100",
  "winspool",
  "cups_ipp",
  "zebra_weblink",
]);
export type PrinterTransport = z.infer<typeof PrinterTransportSchema>;

export const PrinterHealthStatusSchema = z.enum([
  "online",
  "offline",
  "paper_out",
  "cover_open",
  "ribbon_out",
  "paused",
  "head_overheat",
  "error",
]);
export type PrinterHealthStatus = z.infer<typeof PrinterHealthStatusSchema>;

export const ConfirmationTierSchema = z.enum([
  "device_verified",
  "spooled_to_os",
]);
export type ConfirmationTier = z.infer<typeof ConfirmationTierSchema>;

export const FailoverStrategySchema = z.enum([
  "hold_and_notify_operator",
  "same_station_backup",
  "pool_round_robin",
  "fail_fast",
]);
export type FailoverStrategy = z.infer<typeof FailoverStrategySchema>;

export const JobStatusSchema = z.enum([
  "queued",
  "dispatched_to_agent",
  "spooled_to_os",
  "device_verified_printed",
  "held_printer_fault",
  "held_agent_offline",
  "rerouted",
  "cancelled",
  "failed",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const PrinterCapabilitiesSchema = z.object({
  protocol: PrinterProtocolSchema,
  transport: PrinterTransportSchema,
  dpi: z.union([z.literal(203), z.literal(300), z.literal(600)]),
  media_width_mm: z.number().positive(),
  media_height_mm: z.number().positive().optional(),
  supports_device_verification: z.boolean(),
});
export type PrinterCapabilities = z.infer<typeof PrinterCapabilitiesSchema>;

export const PrinterTelemetrySchema = z.object({
  status: PrinterHealthStatusSchema,
  paper_out: z.boolean().default(false),
  cover_open: z.boolean().default(false),
  ribbon_out: z.boolean().default(false),
  paused: z.boolean().default(false),
  head_overheat: z.boolean().default(false),
  labels_remaining: z.number().int().nonnegative().optional(),
  raw_hs: z.string().optional(),
  updated_at_ms: z.number().int(),
});
export type PrinterTelemetry = z.infer<typeof PrinterTelemetrySchema>;

export const PrinterRecordSchema = z.object({
  printer_id: z.string().min(1),
  agent_id: z.string().min(1),
  location_id: z.string().min(1),
  station_id: z.string().min(1),
  name: z.string().min(1),
  model: z.string().min(1),
  roles: z.array(z.string().min(1)).default([]),
  capabilities: PrinterCapabilitiesSchema,
  telemetry: PrinterTelemetrySchema,
});
export type PrinterRecord = z.infer<typeof PrinterRecordSchema>;

export const ScaleReadingSchema = z.object({
  scale_id: z.string().min(1),
  agent_id: z.string().min(1),
  location_id: z.string().min(1),
  station_id: z.string().min(1),
  model: z.string().min(1),
  weight_grams: z.number().nonnegative(),
  weight_oz: z.number().nonnegative(),
  weight_lb: z.number().nonnegative(),
  stable: z.boolean(),
  unit_native: z.enum(["g", "kg", "oz", "lb"]),
  timestamp_ms: z.number().int(),
});
export type ScaleReading = z.infer<typeof ScaleReadingSchema>;

export const DocumentSourceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("raw_zpl"),
    data: z.string().min(1),
    source_dpi: z.union([z.literal(203), z.literal(300)]).default(203),
  }),
  z.object({
    type: z.literal("pdf_base64"),
    data: z.string().min(1),
    page_size: z.enum(["4x6", "letter", "a4"]).default("letter"),
  }),
  z.object({
    type: z.literal("pdf_url"),
    url: z.string().url(),
    page_size: z.enum(["4x6", "letter", "a4"]).default("letter"),
  }),
  z.object({
    type: z.literal("raw_escpos"),
    data_base64: z.string().min(1),
  }),
]);
export type DocumentSource = z.infer<typeof DocumentSourceSchema>;

export const DocTabOverlaySchema = z.object({
  lines: z.array(z.string().min(1).max(80)).min(1).max(4),
  label_height_inches: z.number().positive().default(6),
});
export type DocTabOverlay = z.infer<typeof DocTabOverlaySchema>;

export const PrintFaultPolicySchema = z.object({
  strategy: FailoverStrategySchema.default("hold_and_notify_operator"),
  max_wait_ms: z.number().int().min(1000).max(60_000).default(8000),
});
export type PrintFaultPolicy = z.infer<typeof PrintFaultPolicySchema>;

export const PrintJobRequestSchema = z.object({
  location_id: z.string().min(1).max(128),
  location_hint: LocationHintSchema.default("enam"),
  station_id: z.string().min(1).max(128).optional(),
  role: z.string().min(1).max(64),
  printer_id: z.string().min(1).optional(),
  source: DocumentSourceSchema,
  doc_tab_overlay: DocTabOverlaySchema.optional(),
  auto_transcode: z.boolean().default(true),
  copies: z.number().int().min(1).max(100).default(1),
  on_printer_fault: PrintFaultPolicySchema.default({}),
  metadata: z.record(z.string(), z.string()).optional(),
});
export type PrintJobRequest = z.infer<typeof PrintJobRequestSchema>;

export const BundleDocumentSpecSchema = z.object({
  role: z.string().min(1).max(64),
  printer_id: z.string().min(1).optional(),
  source: DocumentSourceSchema,
  doc_tab_overlay: DocTabOverlaySchema.optional(),
  auto_transcode: z.boolean().default(true),
  copies: z.number().int().min(1).max(100).default(1),
});
export type BundleDocumentSpec = z.infer<typeof BundleDocumentSpecSchema>;

export const PrintBundleRequestSchema = z.object({
  location_id: z.string().min(1).max(128),
  location_hint: LocationHintSchema.default("enam"),
  station_id: z.string().min(1).max(128),
  documents: z.array(BundleDocumentSpecSchema).min(1).max(10),
  on_printer_fault: PrintFaultPolicySchema.default({}),
  metadata: z.record(z.string(), z.string()).optional(),
});
export type PrintBundleRequest = z.infer<typeof PrintBundleRequestSchema>;

export const TranscodeSummarySchema = z.object({
  applied: z.boolean(),
  operations: z.array(z.string()),
  output_format: z.enum(["zpl", "pdf", "raster_instructions", "escpos"]),
  source_dpi: z.number().int().optional(),
  target_dpi: z.number().int().optional(),
});
export type TranscodeSummary = z.infer<typeof TranscodeSummarySchema>;

export const JobLatencySchema = z.object({
  created_at_ms: z.number().int(),
  dispatched_at_ms: z.number().int().optional(),
  completed_at_ms: z.number().int().optional(),
  cloud_ms: z.number().int().nonnegative().optional(),
  agent_ms: z.number().int().nonnegative().optional(),
  hardware_ms: z.number().int().nonnegative().optional(),
});
export type JobLatency = z.infer<typeof JobLatencySchema>;

export const JobRecordSchema = z.object({
  job_id: z.string(),
  bundle_id: z.string().optional(),
  idempotency_key: z.string().optional(),
  org_id: z.string(),
  location_id: z.string(),
  station_id: z.string().optional(),
  role: z.string(),
  printer_id: z.string().optional(),
  printer_name: z.string().optional(),
  agent_id: z.string().optional(),
  status: JobStatusSchema,
  confirmation_tier: ConfirmationTierSchema.optional(),
  fault_reason: z.string().optional(),
  failover_strategy: FailoverStrategySchema,
  copies: z.number().int(),
  payload_bytes: z.number().int().nonnegative(),
  blob_key: z.string().optional(),
  transcode: TranscodeSummarySchema,
  latency: JobLatencySchema,
  metadata: z.record(z.string(), z.string()).optional(),
});
export type JobRecord = z.infer<typeof JobRecordSchema>;

export const WebhookEventTypeSchema = z.enum([
  "job.queued",
  "job.dispatched",
  "job.printed",
  "job.held_fault",
  "job.rerouted",
  "job.cancelled",
  "job.failed",
  "bundle.completed",
  "printer.alert",
  "agent.connected",
  "agent.offline",
  "scale.reading",
]);
export type WebhookEventType = z.infer<typeof WebhookEventTypeSchema>;

export const WebhookEventSchema = z.object({
  event_id: z.string(),
  sequence_id: z.number().int().positive(),
  type: WebhookEventTypeSchema,
  org_id: z.string(),
  location_id: z.string(),
  timestamp_ms: z.number().int(),
  data: z.record(z.string(), z.unknown()),
});
export type WebhookEvent = z.infer<typeof WebhookEventSchema>;

/**
 * Compact WebSocket attachment stored via ws.serializeAttachment().
 * MUST remain strictly < 256 bytes (Cloudflare DO hard ceiling is 16 KiB).
 */
export const WsAttachmentSchema = z.object({
  kind: z.enum(["agent", "zebra_weblink", "inspector"]),
  agent_id: z.string().max(64),
  station_id: z.string().max(64).optional(),
  protocol_version: z.literal(1),
});
export type WsAttachment = z.infer<typeof WsAttachmentSchema>;

/**
 * Messages sent FROM local Rust/Simulator Agent -> SiteRelayDO
 */
export const AgentToRelayMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("agent.hello"),
    agent_id: z.string().min(1),
    station_id: z.string().min(1),
    agent_version: z.string().min(1),
    os: z.string().min(1),
    printers: z.array(
      z.object({
        printer_id: z.string().min(1),
        station_id: z.string().min(1).optional(),
        name: z.string().min(1),
        model: z.string().min(1),
        roles: z.array(z.string().min(1)).default([]),
        capabilities: PrinterCapabilitiesSchema,
        telemetry: PrinterTelemetrySchema,
      }),
    ),
  }),
  z.object({
    type: z.literal("printer.telemetry"),
    printer_id: z.string().min(1),
    telemetry: PrinterTelemetrySchema,
  }),
  z.object({
    type: z.literal("job.ack"),
    job_id: z.string().min(1),
    status: z.enum([
      "spooled_to_os",
      "device_verified_printed",
      "held_printer_fault",
      "failed",
    ]),
    confirmation_tier: ConfirmationTierSchema.optional(),
    fault_reason: z.string().optional(),
    agent_ms: z.number().int().nonnegative().optional(),
    hardware_ms: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("scale.reading"),
    reading: ScaleReadingSchema,
  }),
  z.object({
    type: z.literal("rpc.result"),
    rpc_id: z.string().min(1),
    ok: z.boolean(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
]);
export type AgentToRelayMessage = z.infer<typeof AgentToRelayMessageSchema>;

/**
 * Messages sent FROM SiteRelayDO -> local Rust/Simulator Agent
 */
export const SafeRpcActionSchema = z.enum([
  "cancel_job",
  "calibrate_zpl_media",
  "resume_printer",
  "refresh_telemetry",
]);
export type SafeRpcAction = z.infer<typeof SafeRpcActionSchema>;

export const RelayToAgentMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("relay.welcome"),
    location_id: z.string(),
    server_time_ms: z.number().int(),
  }),
  z.object({
    type: z.literal("job.dispatch"),
    job_id: z.string(),
    bundle_id: z.string().optional(),
    printer_id: z.string(),
    copies: z.number().int(),
    format: z.enum(["zpl", "pdf", "raster_instructions", "escpos"]),
    payload_inline: z.string().optional(),
    blob_path: z.string().optional(),
    blob_sha256: z.string().optional(),
    transcode_instructions: z
      .object({
        crop_to_4x6: z.boolean().optional(),
        rasterize_zpl_threshold: z.boolean().optional(),
        target_dpi: z.number().int().optional(),
      })
      .optional(),
    dispatched_at_ms: z.number().int(),
  }),
  z.object({
    type: z.literal("rpc.invoke"),
    rpc_id: z.string(),
    printer_id: z.string(),
    action: SafeRpcActionSchema,
  }),
]);
export type RelayToAgentMessage = z.infer<typeof RelayToAgentMessageSchema>;

/**
 * Live Inspector WebSocket events (SiteRelayDO -> Web Dashboard)
 */
export const InspectorEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"),
    location_id: z.string(),
    printers: z.array(PrinterRecordSchema),
    scales: z.array(ScaleReadingSchema),
    recent_jobs: z.array(JobRecordSchema),
  }),
  z.object({
    type: z.literal("job.updated"),
    job: JobRecordSchema,
  }),
  z.object({
    type: z.literal("printer.updated"),
    printer: PrinterRecordSchema,
  }),
  z.object({
    type: z.literal("scale.updated"),
    reading: ScaleReadingSchema,
  }),
  z.object({
    type: z.literal("operator.alert"),
    job_id: z.string(),
    station_id: z.string().optional(),
    printer_id: z.string(),
    printer_name: z.string(),
    fault_reason: z.string(),
    candidate_printers: z.array(
      z.object({
        printer_id: z.string(),
        station_id: z.string(),
        name: z.string(),
      }),
    ),
    timestamp_ms: z.number().int(),
  }),
]);
export type InspectorEvent = z.infer<typeof InspectorEventSchema>;

export const InlinePayloadLimitBytes = 256 * 1024; // 256 KiB inline SQLite cap; larger blobs go to R2
