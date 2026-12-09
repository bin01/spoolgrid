import type { PrintBundleInput, PrintJobInput } from "./types";

/**
 * Remembers the exact request this browser submitted for each job, so the
 * inspector can offer a byte-identical "Safe Reprint" without the relay
 * retaining payloads (the relay purges printed payloads — zero persistence).
 */
const STORAGE_KEY = "spoolgrid.reprint-cache.v1";
const MAX_ENTRIES = 60;

type Entry = { job_id: string; request: PrintJobInput; stored_at: number };

function load(): Entry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as Entry[]) : [];
  } catch {
    return [];
  }
}

function save(entries: Entry[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
    // Storage full or disabled — reprint falls back to the relay endpoint.
  }
}

export function rememberJob(jobId: string, request: PrintJobInput): void {
  const entries = load().filter((e) => e.job_id !== jobId);
  entries.push({ job_id: jobId, request, stored_at: Date.now() });
  save(entries);
}

/** Maps each bundle document onto its resulting job by role. */
export function rememberBundle(jobs: Array<{ job_id: string; role: string }>, bundle: PrintBundleInput): void {
  for (const job of jobs) {
    const doc = bundle.documents.find((d) => d.role === job.role);
    if (!doc) continue;
    rememberJob(job.job_id, {
      location_id: bundle.location_id,
      location_hint: bundle.location_hint,
      station_id: bundle.station_id,
      role: doc.role,
      printer_id: doc.printer_id,
      source: doc.source,
      doc_tab_overlay: doc.doc_tab_overlay,
      auto_transcode: doc.auto_transcode,
      copies: doc.copies,
      on_printer_fault: bundle.on_printer_fault,
      metadata: bundle.metadata,
    });
  }
}

export function recallJob(jobId: string): PrintJobInput | undefined {
  return load().find((e) => e.job_id === jobId)?.request;
}
