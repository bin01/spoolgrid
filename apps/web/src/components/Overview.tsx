import type { PrinterRecord, ScaleReading } from "@spoolgrid/protocol";
import { ChevronDown, Shield, ShieldCheck, Stethoscope } from "lucide-react";
import { LOCATION_NAME } from "../config";
import type { OperatorActions } from "../hooks/useOperatorActions";
import type { RelayView } from "../hooks/useRelay";
import { HEALTH_META, isBackupPrinter, isHeld, printerDisplayName, printerRolesLabel, stationLabel, verificationView } from "../lib/format";
import { HoldBanner } from "./HoldBanner";
import { JobTable } from "./JobTable";
import { MenuItem, Popover } from "./Popover";
import { Button, Card, Code, Dot, Empty, RowChevron, buttonClass, cx } from "./ui";

/** The packing floor at rest: who's ready, what's paused, what just printed. */
export function Overview({
  relay,
  actions,
  now,
  relayAvailable,
  selectedJobId,
  onInspectJob,
  onInspectPrinter,
  onAddPrinter,
}: {
  relay: RelayView;
  actions: OperatorActions;
  now: number;
  relayAvailable: boolean;
  selectedJobId: string | null;
  onInspectJob: (jobId: string) => void;
  onInspectPrinter: (printerId: string) => void;
  onAddPrinter: () => void;
}) {
  const { printers, jobs } = relay;
  const ready = printers.filter((p) => p.telemetry.status === "online").length;
  const heldJobs = jobs.filter((j) => isHeld(j.status));

  return (
    <div className="space-y-8">
      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-[-0.01em] text-ink">{LOCATION_NAME}</h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted">
            <span>{fleetSummary(relay, ready)}</span>
            <span aria-hidden className="text-faint">
              ·
            </span>
            <ScaleInline reading={relay.scale} weighing={relay.weighing} now={now} />
          </p>
        </div>
        <SendTestPrint actions={actions} disabled={!relayAvailable} />
      </div>

      <HoldBanner heldJobs={heldJobs} printers={printers} alerts={relay.alerts} actions={actions} now={now} onInspectJob={onInspectJob} onInspectPrinter={onInspectPrinter} />

      <section aria-labelledby="printers-heading">
        <h2 id="printers-heading" className="text-base font-semibold text-ink">
          Printers
        </h2>
        <Card className="mt-3 overflow-hidden">
          {printers.length === 0 ? (
            relayAvailable ? (
              <Empty title="No printers yet" action={<Button onClick={onAddPrinter}>Add printer</Button>}>
                Connect a packing bench and its printers appear here within seconds.
              </Empty>
            ) : (
              <Empty title={relay.connection === "connecting" ? "Connecting to your warehouse…" : "Can't reach the print service"}>
                {relay.connection === "connecting" ? (
                  "Printers appear here as soon as the connection is up."
                ) : (
                  <>
                    Printers appear here as soon as it's back. Running locally? Start it with <Code>pnpm dev:relay</Code>.
                  </>
                )}
              </Empty>
            )
          ) : (
            <ul className="divide-y divide-line">
              {printers.map((printer) => (
                <PrinterRow key={printer.printer_id} printer={printer} onOpen={() => onInspectPrinter(printer.printer_id)} />
              ))}
            </ul>
          )}
        </Card>
      </section>

      <JobTable jobs={jobs} selectedId={selectedJobId} onSelect={onInspectJob} now={now} canSend={relayAvailable} onSendTest={actions.sendOrderBundle} />
    </div>
  );
}

function fleetSummary(relay: RelayView, ready: number): string {
  const total = relay.printers.length;
  if (total === 0) return relay.connection === "connecting" ? "Connecting…" : relay.connection === "offline" ? "Offline" : "No printers connected";
  const summary = `${ready} of ${total} printers ready`;
  return relay.fleetSource === "simulator" ? `${summary} (simulator view, relay unreachable)` : summary;
}

// ---------------------------------------------------------------------------
// Scale: one quiet inline reading, highlighted only while it has something to say
// ---------------------------------------------------------------------------

const FRESH_MS = 30_000;

function ScaleInline({ reading, weighing, now }: { reading: ScaleReading | null; weighing: boolean; now: number }) {
  const fresh = !!reading && now - reading.timestamp_ms < FRESH_MS;
  const settling = !weighing && !!reading && !reading.stable && fresh;
  const stable = !weighing && !!reading && reading.stable && fresh && reading.weight_grams > 0;
  const title = reading && !weighing ? `${reading.model} at ${stationLabel(reading.station_id)} · ${reading.weight_oz.toFixed(1)} oz · ${Math.round(reading.weight_grams).toLocaleString()} g` : undefined;
  return (
    <span className="inline-flex items-baseline gap-1.5" title={title} aria-live="polite">
      Scale
      {weighing ? (
        <span className="font-medium text-warn-ink">Weighing…</span>
      ) : (
        <>
          <span className={cx("num", settling ? "font-medium text-warn-ink" : stable ? "font-medium text-ink" : undefined)}>{(reading?.weight_lb ?? 0).toFixed(2)} lb</span>
          {settling && <span className="text-warn-ink">settling</span>}
        </>
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Send test print: one primary action; the alternatives sit behind the chevron
// ---------------------------------------------------------------------------

function SendTestPrint({ actions, disabled }: { actions: OperatorActions; disabled: boolean }) {
  const why = disabled ? "The print service isn't reachable right now" : undefined;
  return (
    <div className="flex shrink-0" title={why}>
      <button type="button" disabled={disabled} onClick={actions.sendOrderBundle} className={buttonClass("primary", "md", "rounded-r-none")} title={why ?? "Sends an Order Bundle: shipping label + packing slip"}>
        Send test print
      </button>
      <Popover
        label="Test prints"
        role="menu"
        width={340}
        trigger={(props) => (
          <button type="button" {...props} disabled={disabled} aria-label="Choose a test print" className={buttonClass("primary", "md", "rounded-l-none border-l border-white/25 px-2")}>
            <ChevronDown className="size-4" aria-hidden />
          </button>
        )}
      >
        {(close) => (
          <div className="p-1.5">
            <MenuItem
              title="Order Bundle (Shipping Label + Packing Slip)"
              description="Prints both documents for one order together, or neither."
              onSelect={() => {
                close();
                actions.sendOrderBundle();
              }}
            />
            <MenuItem
              title="Return Label (Rollo Raster)"
              description="Converts a ZPL label for a printer that can't read ZPL."
              onSelect={() => {
                close();
                actions.sendReturnLabel();
              }}
            />
          </div>
        )}
      </Popover>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Printers: one calm row each. Everything else is one click away in the inspector.
// ---------------------------------------------------------------------------

function PrinterRow({ printer, onOpen }: { printer: PrinterRecord; onOpen: () => void }) {
  const health = HEALTH_META[printer.telemetry.status];
  const faulted = printer.telemetry.status !== "online";
  const verification = verificationView(printer.capabilities);
  const name = printerDisplayName(printer.name);
  const bench = stationLabel(printer.station_id);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${name}, ${bench}: ${health.label}. ${faulted ? "Open Print Doctor" : "Open printer inspector"}`}
        className="group grid w-full grid-cols-[minmax(0,1.25fr)_minmax(0,1.15fr)_minmax(0,1fr)_auto] items-center gap-6 px-5 py-3.5 text-left hover:bg-tint/70 focus-visible:bg-tint/70 focus-visible:-outline-offset-2"
      >
        <span className="flex min-w-0 items-center gap-3">
          <Dot tone={health.tone} />
          <span className="truncate">
            <span className="text-sm font-medium text-ink">{name}</span>
            <span className="ml-2 text-sm text-muted">
              {bench}
              {isBackupPrinter(printer.name) && " · Backup"}
            </span>
          </span>
        </span>
        <span className="truncate text-sm text-muted">{printerRolesLabel(printer.roles)}</span>
        <span className="flex min-w-0 items-center gap-3">
          <span className={cx("truncate text-sm", faulted ? (health.tone === "bad" ? "font-medium text-bad-ink" : health.tone === "warn" ? "font-medium text-warn-ink" : "text-muted") : "text-ink")}>{health.label}</span>
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-subtle" title={verification.hint}>
            {verification.verified ? <ShieldCheck className="size-3.5" aria-hidden /> : <Shield className="size-3.5" aria-hidden />}
            {verification.label}
          </span>
        </span>
        <span className="flex items-center justify-end gap-3">
          {faulted && (
            <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-line-strong bg-surface px-2.5 text-xs font-medium text-ink">
              <Stethoscope className="size-3.5" aria-hidden />
              Diagnose
            </span>
          )}
          <RowChevron />
        </span>
      </button>
    </li>
  );
}
