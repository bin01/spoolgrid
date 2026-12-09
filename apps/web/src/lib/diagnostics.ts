/**
 * Guided Print Diagnostics — deterministic, read-only knowledge base.
 *
 * Maps (model, protocol, transport, telemetry status, recent fault reason) to a plain-English
 * root cause, an ordered physical checklist, and at most one *safe, human-approved* RPC
 * suggestion. Pure and side-effect free: it never calls the network and never decides to act.
 *
 * NOTE: this is a verbatim mirror of `packages/sdk/src/diagnostics.ts` (the canonical copy, used
 * by the MCP server). The web app does not depend on @spoolgrid/sdk. Keep both in sync.
 */
import type {
  ConfirmationTier,
  JobRecord,
  JobStatus,
  PrinterHealthStatus,
  PrinterRecord,
  PrinterProtocol,
  PrinterTelemetry,
  PrinterTransport,
  SafeRpcAction,
} from "@spoolgrid/protocol";

export type PrinterFamily =
  | "zebra_zd"
  | "zebra"
  | "rollo"
  | "brother_laser"
  | "dymo_labelwriter"
  | "generic_zpl"
  | "generic_thermal"
  | "generic_laser";

export type DiagnosisIssue =
  | "healthy"
  | "recovered"
  | "cover_open"
  | "paper_out"
  | "ribbon_out"
  | "paused"
  | "head_overheat"
  | "offline"
  | "agent_offline"
  | "payload_fetch_failed"
  | "error";

export type DiagnosisSeverity = "ok" | "warning" | "critical";

/** Safe actions diagnostics may suggest. `cancel_job` is deliberately excluded. */
export type DiagnosticRpcAction = Extract<SafeRpcAction, "calibrate_zpl_media" | "resume_printer" | "refresh_telemetry">;

export interface RecommendedAction {
  action: DiagnosticRpcAction;
  label: string;
  rationale: string;
  /** Always true: diagnostics only *suggest*; an operator must click / approve. */
  requires_human_approval: true;
}

export interface DiagnosticInput {
  model: string;
  protocol: PrinterProtocol;
  transport: PrinterTransport;
  status: PrinterHealthStatus;
  telemetry?: Partial<PrinterTelemetry>;
  /** Most recent `fault_reason` from a held/failed job on this printer, if any. */
  recentFaultReason?: string;
  supportsDeviceVerification?: boolean;
}

export interface Diagnosis {
  family: PrinterFamily;
  /** Human model label, e.g. "Zebra ZD421". */
  model_label: string;
  issue: DiagnosisIssue;
  severity: DiagnosisSeverity;
  headline: string;
  root_cause: string;
  /** Ordered physical steps for the operator. */
  steps: string[];
  recommended_action?: RecommendedAction;
  /** Every safe action that makes sense for this printer's protocol/transport. */
  available_actions: DiagnosticRpcAction[];
  confirmation_tier: ConfirmationTier;
  /** Honest note about what SpoolGrid can and cannot observe on this transport. */
  verification_note: string;
  /** Active ~HS / spooler flags, e.g. ["cover_open", "paused"]. */
  active_flags: string[];
  /** Fault reason normalized (suffixes like `_during_print` stripped). */
  fault_reason?: string;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export function classifyPrinter(model: string, protocol: PrinterProtocol): PrinterFamily {
  const m = model.toLowerCase();
  if (m.includes("zebra") || /\bz[dt]\d{3}/.test(m)) return /\bzd\d{3}/.test(m) ? "zebra_zd" : "zebra";
  if (m.includes("rollo")) return "rollo";
  if (m.includes("brother") || /\bhl-?l?\d{4}/.test(m)) return "brother_laser";
  if (m.includes("dymo") || m.includes("labelwriter")) return "dymo_labelwriter";
  if (protocol === "zpl") return "generic_zpl";
  if (protocol === "pdf_laser") return "generic_laser";
  return "generic_thermal";
}

/** "Zebra ZD421-300" → "Zebra ZD421" (DPI suffix dropped). */
export function modelLabel(model: string): string {
  return model.replace(/-(203|300|600)(dpi)?$/i, "").trim() || model;
}

export function confirmationTierFor(transport: PrinterTransport, supportsDeviceVerification = true): ConfirmationTier {
  const canVerify = transport === "tcp_9100" || transport === "zebra_weblink" || transport === "cups_ipp";
  return canVerify && supportsDeviceVerification ? "device_verified" : "spooled_to_os";
}

export function availableActions(protocol: PrinterProtocol, transport: PrinterTransport): DiagnosticRpcAction[] {
  const actions: DiagnosticRpcAction[] = [];
  if (protocol === "zpl") actions.push("calibrate_zpl_media");
  if (protocol === "zpl" || transport === "cups_ipp" || transport === "zebra_weblink") actions.push("resume_printer");
  actions.push("refresh_telemetry");
  return actions;
}

export function normalizeFaultReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const trimmed = reason.trim();
  if (trimmed === "") return undefined;
  const base = trimmed.split(":")[0]!.trim();
  return base.replace(/_during_print$/, "");
}

const FLAG_KEYS = ["cover_open", "paper_out", "ribbon_out", "paused", "head_overheat"] as const;

export function activeFlags(status: PrinterHealthStatus, telemetry: Partial<PrinterTelemetry> | undefined): string[] {
  const flags = new Set<string>();
  for (const key of FLAG_KEYS) if (telemetry?.[key]) flags.add(key);
  if (status !== "online" && status !== "error" && status !== "offline") flags.add(status);
  if (telemetry?.labels_remaining === 0) flags.add("paper_out");
  const ordered: string[] = FLAG_KEYS.filter((k) => flags.has(k));
  if (status === "offline" || status === "error") ordered.push(status);
  return ordered;
}

/** Priority: physical blockers first (an open head also reports paused on Zebras). */
function resolveIssue(input: DiagnosticInput, flags: string[], fault: string | undefined): DiagnosisIssue {
  if (input.status === "offline") return fault === "agent_offline" ? "agent_offline" : "offline";
  for (const key of ["cover_open", "paper_out", "ribbon_out", "head_overheat"] as const) if (flags.includes(key)) return key;
  if (flags.includes("paused")) return "paused";
  if (input.status === "error") return "error";
  if (fault === "agent_offline") return "agent_offline";
  if (fault === "blob_fetch_failed") return "payload_fetch_failed";
  if (fault && fault !== "cancelled_by_operator") return "recovered";
  return "healthy";
}

// ---------------------------------------------------------------------------
// Knowledge base
// ---------------------------------------------------------------------------

interface Playbook {
  headline: string;
  root_cause: string;
  steps: string[];
  action?: DiagnosticRpcAction;
  rationale?: string;
}

type FamilyBook = Partial<Record<DiagnosisIssue, Playbook>>;

const ZEBRA_ZD: FamilyBook = {
  cover_open: {
    headline: "Printhead open",
    root_cause:
      "The ~HS host status reports the head-up flag: the ZD421's lid is not fully latched, so the printhead isn't pressing the media against the platen and the printer refuses to print.",
    steps: [
      "Close printhead latches firmly until both green side clips click, then press Feed or click Resume.",
      "Check that no label backing is caught between the lid and the platen roller.",
      "Watch the status light: solid green means ready. Held labels re-dispatch automatically.",
    ],
    action: "resume_printer",
    rationale: "Zebras stay paused after a head-open fault until they get ~PS, even once the lid is closed.",
  },
  paper_out: {
    headline: "Out of labels",
    root_cause:
      "The ~HS paper-out flag is set: the media sensor sees no label under the head. Either the roll ran out or the gap sensor lost track of label edges after a reload.",
    steps: [
      "Open the lid and load a 4×6 direct thermal roll face-up, threaded under the media guides.",
      "Slide the guides in until they just touch the roll edges, then close the lid until both clips click.",
      "Run Media Calibration (`~JC`) so the gap sensor re-learns the label length.",
      "Press Feed once: exactly one label should advance and stop at the tear bar.",
    ],
    action: "calibrate_zpl_media",
    rationale: "After a reload, ~JC re-learns the label gap so the next label doesn't print across a perforation.",
  },
  ribbon_out: {
    headline: "Ribbon out / wrong print mode",
    root_cause:
      "The ~HS ribbon-out flag is set. Most ZD421 shipping benches run direct thermal with no ribbon. If so, the printer has been switched to thermal-transfer mode by a template or driver.",
    steps: [
      "Thermal-transfer model: load a fresh ribbon, ink side facing the labels, and close the lid.",
      "Direct-thermal labels: have an admin set the print method to Direct Thermal (`^MTD`) in the label template or printer settings.",
      "Press Feed to confirm one clean label prints.",
    ],
    action: "refresh_telemetry",
    rationale: "Re-read ~HS to confirm the ribbon flag cleared before releasing held jobs.",
  },
  head_overheat: {
    headline: "Printhead over temperature",
    root_cause:
      "The ~HS head-over-temperature flag is set. Long high-darkness, high-speed batches can overheat the head, so the printer pauses to protect it.",
    steps: [
      "Leave the printer powered on with the lid closed for 5–10 minutes so the head can cool.",
      "If this keeps happening, have an admin lower darkness (`^MD`) or print speed (`^PR`) in the template.",
      "Make sure the vents aren't blocked and the printer isn't sitting next to a heat source.",
    ],
    action: "refresh_telemetry",
    rationale: "Poll ~HS until the over-temperature flag clears. Don't force a resume on a hot head.",
  },
  paused: {
    headline: "Printer paused",
    root_cause:
      "The ~HS pause flag is set with no physical fault. Someone pressed Pause, or the printer stayed paused after a fault that has since been fixed.",
    steps: [
      "Check that the lid is latched and labels are loaded.",
      "Press the Pause button once (the pause light goes off) or click Resume.",
    ],
    action: "resume_printer",
    rationale: "Sends ~PS, Zebra's documented 'start print' command. It is safe and doesn't discard jobs.",
  },
  offline: {
    headline: "Printer unreachable",
    root_cause:
      "The bench agent can't open TCP 9100 to the printer: it is powered off, unplugged, or its IP address changed (DHCP lease).",
    steps: [
      "Check the power switch and the status light.",
      "Check the Ethernet link light on the back of the printer, or reconnect the USB cable.",
      "Hold Feed for 2 seconds to print a configuration label and check the IP address against the agent config.",
      "Ask IT for a DHCP reservation so the address doesn't drift again.",
    ],
    action: "refresh_telemetry",
    rationale: "Re-probe ~HS once the cable/power is restored to confirm the printer is reachable.",
  },
  error: {
    headline: "Printer error",
    root_cause: "The printer reported a non-specific error state, for example a corrupt format, a buffer problem, or a hardware fault.",
    steps: [
      "Read the message on the printer's status lights (or its display, if it has one).",
      "Power-cycle the printer. Wait 10 seconds before switching it back on.",
      "If the error comes back, print a configuration label (hold Feed 2s) and contact support with it.",
    ],
    action: "refresh_telemetry",
  },
};

const ROLLO: FamilyBook = {
  offline: {
    headline: "Rollo not reachable via Windows spooler",
    root_cause:
      "The Rollo X1038 is a USB raster printer driven through WinSpool. SpoolGrid can only see what the Windows spooler sees, and the spooler reports the queue offline or the device missing.",
    steps: [
      "Check the USB cable at both ends and that the Rollo's light is on (solid, not blinking).",
      "In Windows → Printers & scanners → Rollo X1038 → Open queue, clear any stuck or errored jobs.",
      "In the queue's Printer menu, make sure 'Use Printer Offline' and 'Pause Printing' are both unchecked.",
      "If the queue is still stuck, restart the 'Print Spooler' service (services.msc).",
    ],
    action: "refresh_telemetry",
    rationale: "Re-read the WinSpool queue status after the operator fixes the cable/queue.",
  },
  paper_out: {
    headline: "Rollo out of labels or mis-calibrated",
    root_cause:
      "The Windows spooler reports a paper problem. A Rollo also does this when it loses the label gap after a reload. It has no ~HS, so SpoolGrid can't read the sensor directly.",
    steps: [
      "Feed the 4×6 fanfold/roll in from the back, face-up, and let the Rollo grab it and auto-feed.",
      "If it feeds several blank labels, hold the top button until it beeps once and release. It will re-learn the label size.",
      "Clear any errored job in Windows → Printers & scanners → Rollo X1038 → Open queue.",
    ],
    action: "refresh_telemetry",
  },
  cover_open: {
    headline: "Rollo lid open",
    root_cause: "The spooler reports a door/cover problem on the Rollo.",
    steps: [
      "Press the top cover down until it clicks shut on both sides.",
      "Make sure the labels sit under the guide and aren't pinched by the lid.",
      "Clear any errored job in the Windows print queue.",
    ],
    action: "refresh_telemetry",
  },
  paused: {
    headline: "Windows print queue paused",
    root_cause: "The WinSpool queue for the Rollo is paused, so jobs are accepted but held by Windows.",
    steps: [
      "Open Windows → Printers & scanners → Rollo X1038 → Open queue.",
      "Uncheck Printer → 'Pause Printing' and 'Use Printer Offline'.",
    ],
    action: "refresh_telemetry",
  },
  error: {
    headline: "Rollo spooler error",
    root_cause: "WinSpool reports an error for the Rollo queue. Usually a driver hiccup or a job stuck in 'Error – Printing'.",
    steps: [
      "Open the Rollo's print queue and cancel the job showing 'Error'.",
      "Unplug the USB cable, wait 5 seconds and plug it back in.",
      "If it persists, restart the 'Print Spooler' service or reinstall the Rollo driver.",
    ],
    action: "refresh_telemetry",
  },
};

const BROTHER: FamilyBook = {
  paper_out: {
    headline: "Tray empty or mis-seated",
    root_cause:
      "IPP reports media-empty. The Brother HL-L6200DW's paper tray is empty, or isn't pushed in far enough to engage the sensor.",
    steps: [
      "Pull out Tray 1 and load Letter paper below the max-fill mark (▼▼▼).",
      "Slide the paper guides against the stack, then push the tray in fully until it clicks.",
      "Check that the LCD no longer shows 'No Paper T1'.",
    ],
    action: "refresh_telemetry",
    rationale: "Re-query IPP printer-state-reasons to confirm the tray is detected.",
  },
  cover_open: {
    headline: "Cover open",
    root_cause: "IPP reports door-open. The front or back cover of the HL-L6200DW isn't fully closed.",
    steps: [
      "Close the front cover firmly, and the back output cover if it was opened to clear a jam.",
      "Check the LCD no longer shows 'Cover is Open'.",
    ],
    action: "refresh_telemetry",
  },
  ribbon_out: {
    headline: "Toner or drum end of life",
    root_cause: "IPP reports a marker-supply problem. The toner cartridge or drum unit needs replacing.",
    steps: [
      "Check the LCD for 'Replace Toner' or 'Replace Drum'.",
      "Open the front cover and replace the toner cartridge (TN-820/850 series) or the drum unit.",
      "If you changed the drum, reset the drum counter from the LCD menu.",
    ],
    action: "refresh_telemetry",
  },
  paused: {
    headline: "IPP queue paused",
    root_cause: "The printer or its CUPS/IPP queue is in a paused (stopped) state.",
    steps: ["Check the LCD for any message and clear it.", "Resume the printer to restart the IPP queue."],
    action: "resume_printer",
    rationale: "IPP Resume-Printer restarts the queue without discarding jobs.",
  },
  offline: {
    headline: "Laser printer unreachable",
    root_cause: "The bench agent can't reach the HL-L6200DW over IPP: it's asleep in deep-sleep mode, powered off, or its IP address changed.",
    steps: [
      "Wake the printer by pressing any button on the panel, and check that it's powered on.",
      "Check the network cable / Wi-Fi status on the LCD (Menu → Network).",
      "Print a network configuration report and check the IP address against the agent config.",
    ],
    action: "refresh_telemetry",
  },
  error: {
    headline: "Paper jam or printer error",
    root_cause: "IPP reports an error state. On the HL-L6200DW this is usually a jam ('Jam Inside', 'Jam Rear' or 'Jam Tray1').",
    steps: [
      "Read the jam location on the LCD.",
      "Open the indicated cover or tray and pull the jammed sheet out slowly with both hands.",
      "Close all covers. The printer resumes automatically once it detects no jam.",
    ],
    action: "refresh_telemetry",
  },
};

const DYMO: FamilyBook = {
  paper_out: {
    headline: "LabelWriter out of labels",
    root_cause: "The Windows spooler reports a paper problem on the Dymo LabelWriter. The roll is empty or not seated in the feed slot.",
    steps: [
      "Open the cover and seat the label spool so the first label sits in the feed slot.",
      "Press the form-feed button so the printer pulls the label to the start position.",
      "Clear any errored job in the Windows print queue.",
    ],
    action: "refresh_telemetry",
  },
  offline: {
    headline: "LabelWriter not reachable",
    root_cause: "The spooler reports the Dymo queue offline. Usually the USB cable is unplugged or the printer is switched off.",
    steps: ["Check the USB cable and the power light.", "Open the Dymo print queue and clear any stuck jobs."],
    action: "refresh_telemetry",
  },
};

function genericBook(protocol: PrinterProtocol, transport: PrinterTransport): FamilyBook {
  const verifiable = transport !== "winspool";
  const probe = protocol === "zpl" ? "~HS host status" : transport === "cups_ipp" ? "IPP printer-state-reasons" : "spooler status";
  return {
    cover_open: {
      headline: "Cover / printhead open",
      root_cause: `The ${probe} reports the cover or printhead open.`,
      steps: ["Close the cover or printhead until it latches on both sides.", "Resume or press Feed to continue."],
      action: protocol === "zpl" ? "resume_printer" : "refresh_telemetry",
    },
    paper_out: {
      headline: "Out of media",
      root_cause: `The ${probe} reports no media.`,
      steps: [
        "Load a new roll or stack of media under the guides.",
        protocol === "zpl" ? "Run Media Calibration (`~JC`) so the printer re-learns the label length." : "Feed one label or sheet to confirm alignment.",
      ],
      action: protocol === "zpl" ? "calibrate_zpl_media" : "refresh_telemetry",
    },
    ribbon_out: {
      headline: "Ribbon / supply out",
      root_cause: `The ${probe} reports a ribbon or supply problem.`,
      steps: ["Replace the ribbon / toner / supply.", "Feed once to confirm a clean print."],
      action: "refresh_telemetry",
    },
    head_overheat: {
      headline: "Printhead over temperature",
      root_cause: `The ${probe} reports the printhead too hot.`,
      steps: ["Let the printer cool for 5–10 minutes.", "Lower darkness or speed if this keeps happening."],
      action: "refresh_telemetry",
    },
    paused: {
      headline: "Printer paused",
      root_cause: `The ${probe} reports the printer paused with no physical fault.`,
      steps: ["Check there is no physical fault.", verifiable ? "Resume the printer." : "Un-pause the printer's queue in the OS print settings."],
      action: verifiable ? "resume_printer" : "refresh_telemetry",
    },
    offline: {
      headline: "Printer unreachable",
      root_cause: "The bench agent can't reach the printer.",
      steps: ["Check power and the cable or network link.", "Confirm the printer's address matches the agent configuration."],
      action: "refresh_telemetry",
    },
    error: {
      headline: "Printer error",
      root_cause: `The ${probe} reports an unspecified error.`,
      steps: ["Read the printer's panel or status light.", "Power-cycle the printer and retry."],
      action: "refresh_telemetry",
    },
  };
}

const FAMILY_BOOKS: Partial<Record<PrinterFamily, FamilyBook>> = {
  zebra_zd: ZEBRA_ZD,
  zebra: ZEBRA_ZD,
  rollo: ROLLO,
  brother_laser: BROTHER,
  dymo_labelwriter: DYMO,
};

const ACTION_LABEL: Record<DiagnosticRpcAction, string> = {
  calibrate_zpl_media: "Run Media Calibration (~JC)",
  resume_printer: "Resume printer",
  refresh_telemetry: "Refresh live status",
};

export const DIAGNOSTIC_ACTION_LABEL: Readonly<Record<DiagnosticRpcAction, string>> = ACTION_LABEL;

function crossCuttingPlaybook(issue: DiagnosisIssue, fault: string | undefined, label: string, tier: ConfirmationTier): Playbook | undefined {
  switch (issue) {
    case "agent_offline":
      return {
        headline: "Bench agent offline",
        root_cause:
          "The SpoolGrid agent on this bench's PC isn't connected to the relay. Jobs are held safely and resume when it reconnects.",
        steps: [
          "Check the bench PC is awake and connected to the network. Disable sleep on packing-bench PCs.",
          "Check the agent service is running: `sc query SpoolGridAgent` (Windows) or `systemctl status spoolgrid-agent` (Linux).",
          "Make sure the firewall allows outbound WSS (443) to the relay.",
        ],
      };
    case "payload_fetch_failed":
      return {
        headline: "Agent couldn't download the document",
        root_cause:
          "The agent got the job but couldn't fetch the large document from the relay's signed `/v1/blobs/:id` URL. Usually a proxy or firewall is blocking it, or the signed link expired while the PC was offline.",
        steps: [
          "Check the bench PC can reach the relay over HTTPS (443) and isn't behind an SSL-inspecting proxy.",
          "Reprint the job. A fresh signed blob URL is issued on every dispatch.",
        ],
        action: "refresh_telemetry",
      };
    case "recovered":
      return {
        headline: `${label} is healthy now`,
        root_cause: `The printer reports online, but a recent job faulted with \`${fault}\`. Held jobs re-dispatch automatically once the fault clears.`,
        steps: [
          "Check the last label printed cleanly and scans.",
          tier === "spooled_to_os"
            ? "This printer can't confirm prints, so check the held jobs physically came out before reprinting."
            : "If a held job didn't resume, open it in the Job Inspector and reprint it.",
        ],
        action: "refresh_telemetry",
        rationale: "Re-read live status to confirm the fault has fully cleared.",
      };
    case "healthy":
      return {
        headline: `${label} is healthy`,
        root_cause: "No active faults in the live telemetry and no recent faulted jobs on this printer.",
        steps: ["Nothing to do. If labels look faint or misaligned, run a media calibration from the printer card."],
      };
    default:
      return undefined;
  }
}

function verificationNote(family: PrinterFamily, transport: PrinterTransport, tier: ConfirmationTier): string {
  if (tier === "device_verified") {
    if (transport === "cups_ipp") return "Device verified: IPP reports job-completed from the printer itself.";
    if (transport === "zebra_weblink") return "Device verified: the Zebra reports status over its own Link-OS WebLink socket.";
    return "Device verified: SpoolGrid reads Zebra ~HS host status over TCP 9100 before and after each label.";
  }
  const name = family === "rollo" ? "Rollo" : family === "dymo_labelwriter" ? "Dymo" : "This printer";
  return `Spooled to OS only: ${name} uses a Windows driver (WinSpool) that can't report the printer's physical state. Status reflects the spooler, so check physically that labels came out.`;
}

function severityFor(issue: DiagnosisIssue): DiagnosisSeverity {
  if (issue === "healthy") return "ok";
  if (issue === "recovered" || issue === "paused" || issue === "head_overheat") return "warning";
  return "critical";
}

/** Runs the deterministic diagnostics knowledge base. Pure; safe to call on every render. */
export function diagnosePrinter(input: DiagnosticInput): Diagnosis {
  const family = classifyPrinter(input.model, input.protocol);
  const label = modelLabel(input.model);
  const tier = confirmationTierFor(input.transport, input.supportsDeviceVerification ?? true);
  const flags = activeFlags(input.status, input.telemetry);
  const fault = normalizeFaultReason(input.recentFaultReason);
  const issue = resolveIssue(input, flags, fault);
  const actions = availableActions(input.protocol, input.transport);

  const playbook =
    crossCuttingPlaybook(issue, fault, label, tier) ??
    FAMILY_BOOKS[family]?.[issue] ??
    genericBook(input.protocol, input.transport)[issue] ??
    genericBook(input.protocol, input.transport).error!;

  const steps = [...playbook.steps];
  if (tier === "spooled_to_os" && issue !== "healthy" && issue !== "recovered") {
    steps.push("When it's fixed, check physically that the held label printed. WinSpool can't confirm it.");
  }

  const action = playbook.action && actions.includes(playbook.action) ? playbook.action : playbook.action ? "refresh_telemetry" : undefined;
  const diagnosis: Diagnosis = {
    family,
    model_label: label,
    issue,
    severity: severityFor(issue),
    headline: playbook.headline,
    root_cause: playbook.root_cause,
    steps,
    available_actions: actions,
    confirmation_tier: tier,
    verification_note: verificationNote(family, input.transport, tier),
    active_flags: flags,
  };
  if (fault) diagnosis.fault_reason = fault;
  if (action) {
    diagnosis.recommended_action = {
      action,
      label: ACTION_LABEL[action],
      rationale: (action === playbook.action ? playbook.rationale : undefined) ?? defaultRationale(action),
      requires_human_approval: true,
    };
  }
  return diagnosis;
}

function defaultRationale(action: DiagnosticRpcAction): string {
  switch (action) {
    case "calibrate_zpl_media":
      return "Re-learns label length and gap after a media change. Feeds a few blank labels, nothing more.";
    case "resume_printer":
      return "Takes the printer out of pause. Held jobs resume; nothing is discarded.";
    case "refresh_telemetry":
      return "Read-only status probe to confirm the fix took effect.";
  }
}

// ---------------------------------------------------------------------------
// Record helpers (fleet snapshot + job history → diagnosis)
// ---------------------------------------------------------------------------

/** A fault older than this (on a job that is no longer held) no longer colours a diagnosis. */
export const RECENT_FAULT_WINDOW_MS = 15 * 60_000;

const HELD: ReadonlySet<JobStatus> = new Set(["held_printer_fault", "held_agent_offline"]);
const PROBLEM: ReadonlySet<JobStatus> = new Set(["held_printer_fault", "held_agent_offline", "failed"]);

export function jobEventTime(job: JobRecord): number {
  return job.latency.completed_at_ms ?? job.latency.dispatched_at_ms ?? job.latency.created_at_ms;
}

/**
 * Picks the fault that should inform a printer's diagnosis: a job still held on it, else a
 * fault from the last {@link RECENT_FAULT_WINDOW_MS}. Also returns up to 5 recent faulted jobs.
 */
export function recentFaultFor(printerId: string, jobs: readonly JobRecord[], now: number): { reason?: string; jobs: JobRecord[] } {
  const relevant = jobs
    .filter((j) => j.printer_id === printerId && (PROBLEM.has(j.status) || (!!j.fault_reason && j.status !== "cancelled")))
    .sort((a, b) => jobEventTime(b) - jobEventTime(a));
  const current = relevant.find((j) => HELD.has(j.status)) ?? relevant.find((j) => now - jobEventTime(j) <= RECENT_FAULT_WINDOW_MS);
  const reason = current ? (current.fault_reason ?? (current.status === "held_agent_offline" ? "agent_offline" : undefined)) : undefined;
  return reason === undefined ? { jobs: relevant.slice(0, 5) } : { reason, jobs: relevant.slice(0, 5) };
}

/** Diagnoses a live `PrinterRecord` using recent job history for context. */
export function diagnosePrinterRecord(printer: PrinterRecord, jobs: readonly JobRecord[], now: number): Diagnosis & { recent_faulted_jobs: JobRecord[] } {
  const fault = recentFaultFor(printer.printer_id, jobs, now);
  const diagnosis = diagnosePrinter({
    model: printer.model,
    protocol: printer.capabilities.protocol,
    transport: printer.capabilities.transport,
    status: printer.telemetry.status,
    telemetry: printer.telemetry,
    recentFaultReason: fault.reason,
    supportsDeviceVerification: printer.capabilities.supports_device_verification,
  });
  return { ...diagnosis, recent_faulted_jobs: fault.jobs };
}
