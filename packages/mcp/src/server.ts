import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  LocationHintSchema,
  scaleZplDpi,
  validateZpl,
  type DocumentSource,
  type JobRecord,
  type JobStatus,
  type LocationHint,
  type PrinterRecord,
  type ScaleReading,
} from "@spoolgrid/protocol";
import {
  DIAGNOSTIC_ACTION_LABEL,
  SpoolGridApiError,
  confirmationTierFor,
  diagnosePrinterRecord,
  jobEventTime,
  type BundleDocumentInput,
  type SpoolGridClient,
} from "@spoolgrid/sdk";
import { z } from "zod";

export { recentFaultFor } from "@spoolgrid/sdk";

export const MCP_SERVER_NAME = "spoolgrid";
export const MCP_SERVER_VERSION = "0.1.0";

/** The slice of `SpoolGridClient` the MCP server uses (easy to mock in tests). */
export type SpoolGridMcpClient = Pick<SpoolGridClient, "getLocationStatus" | "listJobs" | "getJob" | "printJob" | "printBundle">;

export interface SpoolGridMcpOptions {
  client: SpoolGridMcpClient;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

const HELD_STATUSES: ReadonlySet<JobStatus> = new Set(["held_printer_fault", "held_agent_offline"]);
const PROBLEM_STATUSES: ReadonlySet<JobStatus> = new Set(["held_printer_fault", "held_agent_offline", "failed"]);

// ---------------------------------------------------------------------------
// Input schemas (Zod raw shapes → JSON Schema for MCP clients)
// ---------------------------------------------------------------------------

const locationId = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe("Warehouse location id, e.g. `loc_nj_3pl_01`. Defaults to SPOOLGRID_LOCATION_ID.");
const locationHint = LocationHintSchema.optional().describe("Durable Object placement region. Defaults to SPOOLGRID_LOCATION_HINT (enam).");
const dpi = z.union([z.literal(203), z.literal(300)]);
const pageSize = z.enum(["4x6", "letter", "a4"]);
const idempotencyKey = z
  .string()
  .min(1)
  .max(255)
  .optional()
  .describe("Reuse the same key when retrying so the label prints at most once (e.g. `order-10442-label`). Auto-generated if omitted.");
const docTabOverlay = z
  .object({
    lines: z.array(z.string().min(1).max(80)).min(1).max(4).describe("1–4 short lines printed on the peel-off doc tab (order #, SKU count…)."),
    label_height_inches: z.number().positive().optional(),
  })
  .optional()
  .describe("Optional doc-tab overlay appended to ZPL shipping labels.");

const documentFields = {
  zpl: z.string().min(1).max(1_048_576).optional().describe("Raw ZPL II (^XA … ^XZ). Provide exactly one of zpl / pdf_base64 / pdf_url."),
  pdf_base64: z.string().min(1).optional().describe("Base64-encoded PDF."),
  pdf_url: z.string().url().optional().describe("Public/presigned HTTPS URL of a PDF."),
  source_dpi: dpi.optional().describe("DPI the ZPL was designed for (default 203). The relay rescales to the printer's DPI."),
  page_size: pageSize.optional().describe("PDF page size (default letter; 4x6 for label PDFs)."),
  printer_id: z.string().min(1).optional().describe("Pin to a specific printer instead of role-based routing."),
  doc_tab_overlay: docTabOverlay,
  auto_transcode: z.boolean().optional().describe("Let the relay DPI-scale / crop / rasterize for the target printer (default true)."),
  copies: z.number().int().min(1).max(100).optional(),
};

export const listFleetShape = { location_id: locationId, location_hint: locationHint };

export const validateZplShape = {
  zpl: z.string().min(1).max(1_048_576).describe("ZPL II label source (^XA … ^XZ)."),
  source_dpi: dpi.optional().describe("DPI the label was designed for. Defaults to the ^PW-detected DPI, else 203."),
  target_dpi: dpi.optional().describe("If set, also return the label rescaled to this DPI."),
};

export const printLabelShape = {
  location_id: locationId,
  location_hint: locationHint,
  role: z.string().min(1).max(64).describe("Semantic printer role, e.g. `shipping_label_4x6`, `return_label_4x6`, `packing_slip_letter`."),
  station_id: z.string().min(1).max(128).optional().describe("Packing bench to print at, e.g. `bench_04`."),
  ...documentFields,
  idempotency_key: idempotencyKey,
  metadata: z.record(z.string(), z.string()).optional().describe("String key/values echoed on the job and webhooks (e.g. order_id)."),
  allow_invalid_zpl: z.boolean().optional().describe("Submit even if local ZPL / GS1 pre-flight finds errors. Default false."),
};

export const printBundleShape = {
  location_id: locationId,
  location_hint: locationHint,
  station_id: z.string().min(1).max(128).describe("All documents print at this bench, or none do."),
  documents: z
    .array(z.object({ role: z.string().min(1).max(64), ...documentFields }))
    .min(1)
    .max(10)
    .describe("e.g. [{ role: 'shipping_label_4x6', zpl }, { role: 'packing_slip_letter', pdf_base64 }]"),
  idempotency_key: idempotencyKey,
  metadata: z.record(z.string(), z.string()).optional(),
  allow_invalid_zpl: z.boolean().optional(),
};

export const inspectJobsShape = {
  location_id: locationId,
  job_id: z.string().min(1).optional().describe("Fetch a single job instead of the recent list."),
  printer_id: z.string().min(1).optional().describe("Only jobs routed to this printer."),
  limit: z.number().int().min(1).max(200).optional().describe("How many recent jobs to fetch (default 20)."),
  only_problems: z.boolean().optional().describe("Only held / failed jobs."),
};

export const diagnosePrinterShape = {
  location_id: locationId,
  location_hint: locationHint,
  printer_id: z.string().min(1).optional().describe("Printer to diagnose. Omit to diagnose every printer that isn't healthy."),
};

type Args<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

function ok(summary: string, data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }],
    structuredContent: data,
  };
}

const ERROR_HINTS: Partial<Record<string, string>> = {
  UNAUTHORIZED: "Check SPOOLGRID_API_KEY in the MCP server's environment.",
  FORBIDDEN: "This API key isn't allowed to access that location.",
  CONFIGURATION_ERROR: "Pass `location_id`, or set SPOOLGRID_LOCATION_ID / SPOOLGRID_API_KEY in the MCP server's environment.",
  NETWORK_ERROR: "The relay is unreachable. Check SPOOLGRID_BASE_URL (local dev: `pnpm dev:relay`, http://127.0.0.1:8787).",
  TIMEOUT: "The relay did not answer in time. Retrying with the same idempotency_key is safe.",
  AGENT_OFFLINE: "The bench agent is offline. Jobs hold and resume when it reconnects. Run spoolgrid_diagnose_printer.",
  NO_ONLINE_PRINTER_FOR_ROLE: "No online printer serves that role. Run spoolgrid_list_fleet to see roles and health.",
  PRINTER_NOT_FOUND: "Run spoolgrid_list_fleet to list printer ids.",
  JOB_NOT_FOUND: "Run spoolgrid_inspect_jobs without job_id to list recent jobs.",
  IDEMPOTENCY_CONFLICT: "That idempotency_key was already used for a different request. Use a new key.",
  RATE_LIMITED: "Slow down and retry with the same idempotency_key.",
  INVALID_REQUEST: "Fix the arguments listed in details and retry.",
};

function fail(error: unknown, context: string): CallToolResult {
  const e =
    error instanceof SpoolGridApiError
      ? error
      : new SpoolGridApiError({ code: "INTERNAL_ERROR", status: 0, message: error instanceof Error ? error.message : String(error) });
  const payload = {
    error: {
      code: e.code,
      message: e.message,
      status: e.status,
      request_id: e.requestId,
      details: e.details,
      hint: ERROR_HINTS[e.code],
    },
  };
  return {
    isError: true,
    content: [{ type: "text", text: `${context} failed: ${e.code}: ${e.message}${payload.error.hint ? `\nHint: ${payload.error.hint}` : ""}\n\n${JSON.stringify(payload, null, 2)}` }],
    structuredContent: payload,
  };
}

function invalid(message: string, details?: unknown): SpoolGridApiError {
  return new SpoolGridApiError({ code: "INVALID_REQUEST", status: 0, message, details });
}

// ---------------------------------------------------------------------------
// Presenters
// ---------------------------------------------------------------------------

function mediaLabel(p: PrinterRecord): string {
  const fmt = (mm: number) => {
    const inches = mm / 25.4;
    return Math.abs(inches - Math.round(inches)) < 0.05 ? String(Math.round(inches)) : inches.toFixed(1);
  };
  const h = p.capabilities.media_height_mm;
  return h ? `${fmt(p.capabilities.media_width_mm)}×${fmt(h)} in` : `${fmt(p.capabilities.media_width_mm)} in`;
}

function healthFlags(p: PrinterRecord): string[] {
  const t = p.telemetry;
  return (["cover_open", "paper_out", "ribbon_out", "paused", "head_overheat"] as const).filter((k) => t[k]);
}

function presentPrinter(p: PrinterRecord, now: number) {
  return {
    printer_id: p.printer_id,
    name: p.name,
    model: p.model,
    station_id: p.station_id,
    agent_id: p.agent_id,
    roles: p.roles,
    protocol: p.capabilities.protocol,
    transport: p.capabilities.transport,
    dpi: p.capabilities.dpi,
    media: mediaLabel(p),
    confirmation_tier: confirmationTierFor(p.capabilities.transport, p.capabilities.supports_device_verification),
    health: {
      status: p.telemetry.status,
      flags: healthFlags(p),
      labels_remaining: p.telemetry.labels_remaining ?? null,
      telemetry_age_s: Math.max(0, Math.round((now - p.telemetry.updated_at_ms) / 1000)),
    },
  };
}

function presentScale(s: ScaleReading, now: number) {
  return {
    scale_id: s.scale_id,
    model: s.model,
    station_id: s.station_id,
    weight_grams: s.weight_grams,
    weight_oz: Math.round(s.weight_oz * 100) / 100,
    weight_lb: Math.round(s.weight_lb * 1000) / 1000,
    stable: s.stable,
    age_s: Math.max(0, Math.round((now - s.timestamp_ms) / 1000)),
  };
}

function totalLatency(job: JobRecord): number | null {
  const l = job.latency;
  if (l.completed_at_ms !== undefined) return l.completed_at_ms - l.created_at_ms;
  const parts = [l.cloud_ms, l.agent_ms, l.hardware_ms].filter((v): v is number => v !== undefined);
  return parts.length > 0 ? parts.reduce((a, b) => a + b, 0) : null;
}

export function presentJob(job: JobRecord) {
  return {
    job_id: job.job_id,
    bundle_id: job.bundle_id,
    status: job.status,
    confirmation_tier: job.confirmation_tier ?? null,
    role: job.role,
    station_id: job.station_id,
    printer_id: job.printer_id,
    printer_name: job.printer_name,
    fault_reason: job.fault_reason ?? null,
    failover_strategy: job.failover_strategy,
    copies: job.copies,
    payload_bytes: job.payload_bytes,
    idempotency_key: job.idempotency_key,
    transcode: {
      applied: job.transcode.applied,
      operations: job.transcode.operations,
      output_format: job.transcode.output_format,
      dpi: job.transcode.source_dpi && job.transcode.target_dpi ? `${job.transcode.source_dpi}→${job.transcode.target_dpi}` : null,
    },
    latency_waterfall: {
      cloud_ms: job.latency.cloud_ms ?? null,
      agent_ms: job.latency.agent_ms ?? null,
      hardware_ms: job.latency.hardware_ms ?? null,
      total_ms: totalLatency(job),
    },
    created_at: new Date(job.latency.created_at_ms).toISOString(),
    metadata: job.metadata,
  };
}

function jobNote(job: JobRecord): string {
  if (HELD_STATUSES.has(job.status)) {
    return `Held for an operator (${job.fault_reason ?? job.status}). By policy it is never silently moved to another bench. Run spoolgrid_diagnose_printer for printer ${job.printer_id ?? "?"}.`;
  }
  if (job.status === "spooled_to_os") return "Spooled to the OS only. This printer can't confirm the physical print.";
  if (job.status === "device_verified_printed") return "The printer confirmed the label printed.";
  return `Job is ${job.status}. Poll spoolgrid_inspect_jobs with job_id to follow it.`;
}

// ---------------------------------------------------------------------------
// Document building + local ZPL pre-flight
// ---------------------------------------------------------------------------

interface DocFields {
  zpl?: string;
  pdf_base64?: string;
  pdf_url?: string;
  source_dpi?: 203 | 300;
  page_size?: "4x6" | "letter" | "a4";
}

function buildSource(doc: DocFields, label: string): DocumentSource {
  const given = [doc.zpl, doc.pdf_base64, doc.pdf_url].filter((v) => v !== undefined).length;
  if (given !== 1) throw invalid(`${label}: provide exactly one of zpl, pdf_base64 or pdf_url (got ${given}).`);
  if (doc.zpl !== undefined) return { type: "raw_zpl", data: doc.zpl, source_dpi: doc.source_dpi ?? 203 };
  if (doc.pdf_base64 !== undefined) return { type: "pdf_base64", data: doc.pdf_base64, page_size: doc.page_size ?? "letter" };
  return { type: "pdf_url", url: doc.pdf_url!, page_size: doc.page_size ?? "letter" };
}

function preflight(doc: DocFields, label: string, allowInvalid: boolean | undefined): string[] {
  if (doc.zpl === undefined) return [];
  const result = validateZpl(doc.zpl);
  const errors = result.issues.filter((i) => i.severity === "error");
  if (errors.length > 0 && !allowInvalid) {
    throw invalid(`${label}: ZPL pre-flight failed. Nothing was sent to the printer.`, errors);
  }
  return result.issues.map((i) => `${label}: ${i.severity} ${i.code}: ${i.message}`);
}

function withOptional<T extends Record<string, unknown>>(base: T, extra: Record<string, unknown>): T {
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) (base as Record<string, unknown>)[k] = v;
  return base;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export function createToolHandlers({ client, now: clock = Date.now }: SpoolGridMcpOptions) {
  return {
    async spoolgrid_list_fleet(args: Args<typeof listFleetShape>): Promise<CallToolResult> {
      try {
        const snap = await client.getLocationStatus(args.location_id, args.location_hint as LocationHint | undefined);
        const now = clock();
        const printers = snap.printers.map((p) => presentPrinter(p, now));
        const held = snap.recent_jobs.filter((j) => HELD_STATUSES.has(j.status));
        const summary = {
          printers_total: printers.length,
          online: printers.filter((p) => p.health.status === "online").length,
          faulted: printers.filter((p) => p.health.status !== "online").length,
          device_verified: printers.filter((p) => p.confirmation_tier === "device_verified").length,
          spooled_to_os: printers.filter((p) => p.confirmation_tier === "spooled_to_os").length,
          scales: snap.scales.length,
          held_jobs: held.length,
        };
        const data = {
          location_id: snap.location_id,
          summary,
          printers,
          scales: snap.scales.map((s) => presentScale(s, now)),
          held_jobs: held.map((j) => ({ job_id: j.job_id, printer_id: j.printer_id, status: j.status, fault_reason: j.fault_reason ?? null })),
        };
        const headline =
          printers.length === 0
            ? `No printers registered at ${snap.location_id}. Is a bench agent connected?`
            : `${summary.online}/${summary.printers_total} printers online at ${snap.location_id}` +
              (summary.faulted > 0 ? `; ${summary.faulted} faulted (${printers.filter((p) => p.health.status !== "online").map((p) => `${p.name}: ${p.health.status}`).join(", ")})` : "") +
              (summary.held_jobs > 0 ? `; ${summary.held_jobs} job(s) held for an operator` : "") +
              ".";
        return ok(headline, data);
      } catch (error) {
        return fail(error, "spoolgrid_list_fleet");
      }
    },

    async spoolgrid_validate_zpl(args: Args<typeof validateZplShape>): Promise<CallToolResult> {
      try {
        const validation = validateZpl(args.zpl);
        const sourceDpi = (args.source_dpi ?? validation.detected_dpi_hint ?? 203) as 203 | 300;
        const errors = validation.issues.filter((i) => i.severity === "error");
        const warnings = validation.issues.filter((i) => i.severity === "warning");
        const data: Record<string, unknown> = {
          valid: validation.valid,
          errors,
          warnings,
          gs1_identifiers: validation.gs1_identifiers,
          detected_dpi_hint: validation.detected_dpi_hint ?? null,
          field_count: validation.field_count,
          barcode_count: validation.barcode_count,
        };
        if (args.target_dpi !== undefined) {
          data.conversion = {
            source_dpi: sourceDpi,
            target_dpi: args.target_dpi,
            converted: sourceDpi !== args.target_dpi,
            zpl: scaleZplDpi(args.zpl, sourceDpi, args.target_dpi as 203 | 300),
          };
        }
        const headline = validation.valid
          ? `ZPL is valid. ${validation.gs1_identifiers.length} GS1 identifier(s) check out${warnings.length ? `, ${warnings.length} warning(s)` : ""}.`
          : `ZPL has ${errors.length} error(s): ${errors.map((e) => e.code).join(", ")}.`;
        return ok(headline, data);
      } catch (error) {
        return fail(error, "spoolgrid_validate_zpl");
      }
    },

    async spoolgrid_print_label(args: Args<typeof printLabelShape>): Promise<CallToolResult> {
      try {
        const source = buildSource(args, "document");
        const warnings = preflight(args, "document", args.allow_invalid_zpl);
        const request = withOptional(
          { role: args.role, source },
          {
            location_id: args.location_id,
            location_hint: args.location_hint,
            station_id: args.station_id,
            printer_id: args.printer_id,
            doc_tab_overlay: args.doc_tab_overlay,
            auto_transcode: args.auto_transcode,
            copies: args.copies,
            metadata: args.metadata,
          },
        );
        const { job, deduplicated } = await client.printJob(request, args.idempotency_key ? { idempotencyKey: args.idempotency_key } : {});
        const data = { job: presentJob(job), deduplicated, idempotency_key: job.idempotency_key ?? args.idempotency_key ?? null, preflight_warnings: warnings, note: jobNote(job) };
        const headline = `${deduplicated ? "Replayed existing job" : "Submitted"} ${job.job_id} → ${job.printer_name ?? job.printer_id ?? "routing"} (${job.status}).`;
        return ok(headline, data);
      } catch (error) {
        return fail(error, "spoolgrid_print_label");
      }
    },

    async spoolgrid_print_bundle(args: Args<typeof printBundleShape>): Promise<CallToolResult> {
      try {
        const warnings: string[] = [];
        const documents: BundleDocumentInput[] = args.documents.map((doc, i) => {
          const label = `documents[${i}] (${doc.role})`;
          const source = buildSource(doc, label);
          warnings.push(...preflight(doc, label, args.allow_invalid_zpl));
          return withOptional<BundleDocumentInput>(
            { role: doc.role, source },
            { printer_id: doc.printer_id, doc_tab_overlay: doc.doc_tab_overlay, auto_transcode: doc.auto_transcode, copies: doc.copies },
          );
        });
        const request = withOptional(
          { station_id: args.station_id, documents },
          { location_id: args.location_id, location_hint: args.location_hint, metadata: args.metadata },
        );
        const result = await client.printBundle(request, args.idempotency_key ? { idempotencyKey: args.idempotency_key } : {});
        const held = result.jobs.filter((j) => HELD_STATUSES.has(j.status));
        const data = {
          bundle: result.bundle,
          jobs: result.jobs.map(presentJob),
          deduplicated: result.deduplicated,
          preflight_warnings: warnings,
          note: held.length > 0 ? `${held.length} document(s) held for an operator. Run spoolgrid_diagnose_printer.` : "All documents routed to one station.",
        };
        return ok(
          `${result.deduplicated ? "Replayed" : "Dispatched"} bundle ${result.bundle.bundle_id} at ${args.station_id}: ${result.jobs.map((j) => `${j.role}→${j.printer_name ?? j.printer_id ?? "?"} (${j.status})`).join(", ")}.`,
          data,
        );
      } catch (error) {
        return fail(error, "spoolgrid_print_bundle");
      }
    },

    async spoolgrid_inspect_jobs(args: Args<typeof inspectJobsShape>): Promise<CallToolResult> {
      try {
        if (args.job_id) {
          const job = await client.getJob(args.job_id, args.location_id);
          return ok(`${job.job_id}: ${job.status}${job.fault_reason ? ` (${job.fault_reason})` : ""}. ${jobNote(job)}`, { jobs: [presentJob(job)] });
        }
        let jobs = await client.listJobs({ locationId: args.location_id, limit: args.limit ?? 20 });
        if (args.printer_id) jobs = jobs.filter((j) => j.printer_id === args.printer_id);
        if (args.only_problems) jobs = jobs.filter((j) => PROBLEM_STATUSES.has(j.status));
        const counts: Record<string, number> = {};
        for (const j of jobs) counts[j.status] = (counts[j.status] ?? 0) + 1;
        const totals = jobs.map(totalLatency).filter((v): v is number => v !== null).sort((a, b) => a - b);
        const p50 = totals.length ? totals[Math.floor((totals.length - 1) / 2)]! : null;
        const data = { count: jobs.length, status_counts: counts, median_total_latency_ms: p50, jobs: jobs.map(presentJob) };
        const problems = jobs.filter((j) => PROBLEM_STATUSES.has(j.status)).length;
        return ok(
          jobs.length === 0
            ? "No matching jobs."
            : `${jobs.length} job(s)${problems ? `, ${problems} held/failed` : ""}${p50 !== null ? `, median end-to-end ${p50} ms` : ""}.`,
          data,
        );
      } catch (error) {
        return fail(error, "spoolgrid_inspect_jobs");
      }
    },

    async spoolgrid_diagnose_printer(args: Args<typeof diagnosePrinterShape>): Promise<CallToolResult> {
      try {
        const snap = await client.getLocationStatus(args.location_id, args.location_hint as LocationHint | undefined);
        let jobs: JobRecord[];
        try {
          jobs = await client.listJobs({ locationId: snap.location_id, limit: 100 });
        } catch {
          jobs = snap.recent_jobs; // degrade gracefully: the snapshot still carries recent jobs
        }
        const now = clock();

        let targets: PrinterRecord[];
        if (args.printer_id) {
          const printer = snap.printers.find((p) => p.printer_id === args.printer_id);
          if (!printer) {
            throw new SpoolGridApiError({
              code: "PRINTER_NOT_FOUND",
              status: 404,
              message: `Printer ${args.printer_id} is not registered at ${snap.location_id}.`,
              details: { available: snap.printers.map((p) => ({ printer_id: p.printer_id, name: p.name })) },
            });
          }
          targets = [printer];
        } else {
          targets = snap.printers;
        }

        const reports = targets.map((p) => {
          const diagnosis = diagnosePrinterRecord(p, jobs, now);
          const rec = diagnosis.recommended_action;
          return {
            printer_id: p.printer_id,
            name: p.name,
            model: p.model,
            station_id: p.station_id,
            telemetry: {
              status: p.telemetry.status,
              flags: diagnosis.active_flags,
              labels_remaining: p.telemetry.labels_remaining ?? null,
              raw_hs: p.telemetry.raw_hs ?? null,
              telemetry_age_s: Math.max(0, Math.round((now - p.telemetry.updated_at_ms) / 1000)),
            },
            recent_faulted_jobs: diagnosis.recent_faulted_jobs.map((j) => ({ job_id: j.job_id, status: j.status, fault_reason: j.fault_reason ?? null, at: new Date(jobEventTime(j)).toISOString() })),
            diagnosis: {
              issue: diagnosis.issue,
              severity: diagnosis.severity,
              headline: diagnosis.headline,
              root_cause: diagnosis.root_cause,
              steps: diagnosis.steps,
              confirmation_tier: diagnosis.confirmation_tier,
              verification_note: diagnosis.verification_note,
            },
            suggested_safe_rpc: rec
              ? {
                  action: rec.action,
                  label: rec.label,
                  rationale: rec.rationale,
                  requires_human_approval: true,
                  how_to_run: `After the operator approves: POST /v1/locations/${snap.location_id}/printers/${p.printer_id}/rpc {"action":"${rec.action}"}, or click "${DIAGNOSTIC_ACTION_LABEL[rec.action]}" in the dashboard's Print Doctor.`,
                }
              : null,
          };
        });

        const shown = args.printer_id ? reports : reports.filter((r) => r.diagnosis.issue !== "healthy");
        const data = {
          location_id: snap.location_id,
          read_only: true,
          note: "Diagnostics are read-only. No RPC was sent. Suggested actions need a human to approve them.",
          printers_checked: targets.length,
          diagnoses: shown,
        };
        const headline =
          shown.length === 0
            ? `All ${targets.length} printer(s) at ${snap.location_id} are healthy.`
            : shown.map((r) => `${r.name}: ${r.diagnosis.headline}${r.suggested_safe_rpc ? ` (suggest: ${r.suggested_safe_rpc.label}, needs approval)` : ""}`).join("\n");
        return ok(headline, data);
      } catch (error) {
        return fail(error, "spoolgrid_diagnose_printer");
      }
    },
  };
}

export type SpoolGridToolHandlers = ReturnType<typeof createToolHandlers>;
export type SpoolGridToolName = keyof SpoolGridToolHandlers;

// ---------------------------------------------------------------------------
// Tool catalogue
// ---------------------------------------------------------------------------

export const TOOL_DESCRIPTIONS: Record<SpoolGridToolName, { title: string; description: string }> = {
  spoolgrid_list_fleet: {
    title: "List warehouse printer fleet",
    description:
      "Inspect every printer and USB shipping scale connected at a SpoolGrid warehouse location: semantic roles (shipping_label_4x6, packing_slip_letter…), DPI, protocol/transport, live health (~HS flags, labels remaining, telemetry age), and the honest confirmation tier (`device_verified` for Zebra TCP 9100 / WebLink / IPP vs `spooled_to_os` for WinSpool / Rollo / Dymo). Read-only.",
  },
  spoolgrid_validate_zpl: {
    title: "Validate & scale ZPL",
    description:
      "Validate ZPL II locally (no network): ^XA/^XZ framing, unclosed ^FD fields, GS1-128 SSCC-18 (AI 00) and GTIN-14 (AI 01) mod-10 check digits, narrow-bar warnings at 300 DPI. Optionally rescale the label between 203 and 300 DPI (coordinates, fonts, barcode modules, ^PW/^LL).",
  },
  spoolgrid_print_label: {
    title: "Print a label or document",
    description:
      "Submit one ZPL / PDF print job to a semantic role at a location (optionally a specific station_id or printer_id). ZPL is pre-flighted locally and blocked on errors unless allow_invalid_zpl. Supports doc_tab_overlay, auto_transcode (DPI scaling / PDF→raster) and idempotency_key (reuse it on retry so the label prints at most once). Faulted printers hold the job for an operator. It is never silently moved to another bench.",
  },
  spoolgrid_print_bundle: {
    title: "Print an atomic order bundle",
    description:
      "Dispatch all documents for one order (e.g. 4×6 shipping label + letter packing slip) atomically to a single packing station. Either all documents route to that bench or none do. ZPL documents are pre-flighted locally. Use idempotency_key for safe retries.",
  },
  spoolgrid_inspect_jobs: {
    title: "Inspect recent print jobs",
    description:
      "Fetch recent print jobs (or one by job_id) with status, confirmation tier, fault reason, transcoding operations (e.g. scale_203_to_300_dpi, pdf_crop_to_4x6) and the hop-by-hop latency waterfall (cloud → agent → hardware). Filter by printer_id or only_problems. Read-only.",
  },
  spoolgrid_diagnose_printer: {
    title: "Guided print diagnostics",
    description:
      "Deterministic, read-only Print Doctor: reads live printer telemetry and recent faulted jobs, then returns a model-specific plain-English root cause and numbered physical fix steps. Examples: Zebra ZD421 cover_open vs paper_out vs paused, Rollo X1038 WinSpool queue checks, Brother HL-L6200DW IPP tray checks. May suggest one safe RPC (calibrate_zpl_media, resume_printer, refresh_telemetry) that a human must approve. It never runs it.",
  },
};

/** Builds a ready-to-connect MCP server exposing the six SpoolGrid tools. */
export function createSpoolGridMcpServer(options: SpoolGridMcpOptions): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    {
      instructions:
        "SpoolGrid routes warehouse print jobs to semantic printer roles. Typical flow: spoolgrid_list_fleet → spoolgrid_validate_zpl → spoolgrid_print_label (with an idempotency_key) → spoolgrid_inspect_jobs. If a job is held, run spoolgrid_diagnose_printer and relay its steps to a human. Never retry a print without reusing its idempotency_key.",
    },
  );
  const h = createToolHandlers(options);
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
  // Not idempotent unless the caller reuses idempotency_key, so don't advertise it.
  const printing = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

  server.registerTool("spoolgrid_list_fleet", { ...TOOL_DESCRIPTIONS.spoolgrid_list_fleet, inputSchema: listFleetShape, annotations: readOnly }, (args) => h.spoolgrid_list_fleet(args));
  server.registerTool(
    "spoolgrid_validate_zpl",
    { ...TOOL_DESCRIPTIONS.spoolgrid_validate_zpl, inputSchema: validateZplShape, annotations: { ...readOnly, openWorldHint: false } },
    (args) => h.spoolgrid_validate_zpl(args),
  );
  server.registerTool("spoolgrid_print_label", { ...TOOL_DESCRIPTIONS.spoolgrid_print_label, inputSchema: printLabelShape, annotations: printing }, (args) => h.spoolgrid_print_label(args));
  server.registerTool("spoolgrid_print_bundle", { ...TOOL_DESCRIPTIONS.spoolgrid_print_bundle, inputSchema: printBundleShape, annotations: printing }, (args) => h.spoolgrid_print_bundle(args));
  server.registerTool("spoolgrid_inspect_jobs", { ...TOOL_DESCRIPTIONS.spoolgrid_inspect_jobs, inputSchema: inspectJobsShape, annotations: readOnly }, (args) => h.spoolgrid_inspect_jobs(args));
  server.registerTool("spoolgrid_diagnose_printer", { ...TOOL_DESCRIPTIONS.spoolgrid_diagnose_printer, inputSchema: diagnosePrinterShape, annotations: readOnly }, (args) =>
    h.spoolgrid_diagnose_printer(args),
  );
  return server;
}
