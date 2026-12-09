import { useState } from "react";
import { LocationHintSchema, type LocationHint, type PrinterRecord, type ScaleReading } from "@spoolgrid/protocol";
import { Check, ChevronDown, CircleCheck, Pencil, Plus, Shield, ShieldCheck, Stethoscope } from "lucide-react";
import type { ActiveLocation } from "../config";
import type { OperatorActions } from "../hooks/useOperatorActions";
import type { RelayView } from "../hooks/useRelay";
import { explainError } from "../lib/api";
import type { OrgLocation } from "../lib/controlApi";
import { HEALTH_META, isBackupPrinter, isHeld, printerDisplayName, printerRolesLabel, stationLabel, verificationView } from "../lib/format";
import { guessRegion } from "./AuthScreen";
import { HoldBanner } from "./HoldBanner";
import { JobTable } from "./JobTable";
import { MenuItem, Popover } from "./Popover";
import { useToast } from "./Toaster";
import { Button, Card, Code, Dot, Empty, Label, RowChevron, buttonClass, cx, inputClass } from "./ui";

const REGIONS: Array<{ id: LocationHint; label: string }> = [
  { id: "wnam", label: "Western North America" },
  { id: "enam", label: "Eastern North America" },
  { id: "weur", label: "Western Europe" },
  { id: "eeur", label: "Eastern Europe" },
  { id: "apac", label: "Asia-Pacific" },
  { id: "oc", label: "Oceania" },
  { id: "sam", label: "South America" },
  { id: "afr", label: "Africa" },
  { id: "me", label: "Middle East" },
];

/** The packing floor at rest: who's ready, what's paused, what just printed. */
export function Overview({
  activeLocation,
  locations,
  canCreateLocation,
  onSelectLocation,
  onCreateLocation,
  onRenameLocation,
  relay,
  actions,
  now,
  relayAvailable,
  selectedJobId,
  onInspectJob,
  onInspectPrinter,
  onAddPrinter,
  onPrintFile,
}: {
  activeLocation: ActiveLocation;
  locations: OrgLocation[];
  canCreateLocation: boolean;
  onSelectLocation: (locationId: string) => void;
  onCreateLocation: (input: { name: string; location_hint: LocationHint }) => Promise<OrgLocation>;
  onRenameLocation: (locationId: string, name: string) => Promise<OrgLocation>;
  relay: RelayView;
  actions: OperatorActions;
  now: number;
  relayAvailable: boolean;
  selectedJobId: string | null;
  onInspectJob: (jobId: string) => void;
  onInspectPrinter: (printerId: string) => void;
  onAddPrinter: () => void;
  onPrintFile: () => void;
}) {
  const { printers, jobs } = relay;
  const ready = printers.filter((p) => p.telemetry.status === "online").length;
  const heldJobs = jobs.filter((j) => isHeld(j.status));
  const showQuickstart = relayAvailable && (printers.length === 0 || jobs.length === 0);

  return (
    <div className="space-y-8">
      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0">
          <LocationSwitcher
            activeLocation={activeLocation}
            locations={locations}
            canCreate={canCreateLocation}
            onSelect={onSelectLocation}
            onCreate={onCreateLocation}
            onRename={onRenameLocation}
          />
          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted">
            <span>{fleetSummary(relay, ready)}</span>
            <span aria-hidden className="text-faint">
              ·
            </span>
            <ScaleInline reading={relay.scale} weighing={relay.weighing} now={now} />
          </p>
        </div>
        <SendTestPrint actions={actions} printers={printers} disabled={!relayAvailable} onPrintFile={onPrintFile} />
      </div>

      {showQuickstart && (
        <GettingStartedStrip
          locationName={activeLocation.name}
          hasPrinters={printers.length > 0}
          onAddPrinter={onAddPrinter}
          onPrintFile={onPrintFile}
          onSendTest={actions.sendSmartTestPrint}
        />
      )}

      <HoldBanner heldJobs={heldJobs} printers={printers} alerts={relay.alerts} actions={actions} now={now} onInspectJob={onInspectJob} onInspectPrinter={onInspectPrinter} />

      <section aria-labelledby="printers-heading">
        <h2 id="printers-heading" className="text-base font-semibold text-ink">
          Printers
        </h2>
        <Card className="mt-3 overflow-hidden">
          {printers.length === 0 ? (
            relayAvailable ? (
              <Empty title="No printers yet" action={<Button onClick={onAddPrinter}>Add printer</Button>}>
                Connect a computer or Zebra printer to {activeLocation.name} and it appears here within seconds.
              </Empty>
            ) : (
              <Empty title={relay.connection === "connecting" ? "Connecting to your location…" : "Can't reach the print service"}>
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

      <JobTable jobs={jobs} selectedId={selectedJobId} onSelect={onInspectJob} now={now} canSend={relayAvailable && printers.length > 0} onSendTest={actions.sendSmartTestPrint} />
    </div>
  );
}

function GettingStartedStrip({
  locationName,
  hasPrinters,
  onAddPrinter,
  onPrintFile,
  onSendTest,
}: {
  locationName: string;
  hasPrinters: boolean;
  onAddPrinter: () => void;
  onPrintFile: () => void;
  onSendTest: () => void;
}) {
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <ol className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
          <li className="flex items-center gap-2 text-muted">
            <CircleCheck className="size-4 text-ok-ink" aria-hidden />
            <span>Location ready ({locationName})</span>
          </li>
          <li className={cx("flex items-center gap-2", hasPrinters ? "text-muted" : "font-medium text-ink")}>
            {hasPrinters ? (
              <CircleCheck className="size-4 text-ok-ink" aria-hidden />
            ) : (
              <span className="num flex size-4 items-center justify-center rounded-full bg-brand text-2xs font-semibold text-white">2</span>
            )}
            <span>Connect a printer</span>
          </li>
          <li className={cx("flex items-center gap-2", hasPrinters ? "font-medium text-ink" : "text-subtle")}>
            <span className={cx("num flex size-4 items-center justify-center rounded-full text-2xs font-semibold", hasPrinters ? "bg-brand text-white" : "border border-line-strong text-subtle")}>
              3
            </span>
            <span>Send your first print</span>
          </li>
        </ol>
        <div className="flex items-center gap-2">
          {!hasPrinters ? (
            <Button size="sm" variant="primary" onClick={onAddPrinter}>
              Add printer
            </Button>
          ) : (
            <>
              <Button size="sm" onClick={onPrintFile}>
                Print a file
              </Button>
              <Button size="sm" variant="primary" onClick={onSendTest}>
                Send test print
              </Button>
            </>
          )}
        </div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Warehouse / Location switcher (backed by real D1 locations)
// ---------------------------------------------------------------------------

function LocationSwitcher({
  activeLocation,
  locations,
  canCreate,
  onSelect,
  onCreate,
  onRename,
}: {
  activeLocation: ActiveLocation;
  locations: OrgLocation[];
  canCreate: boolean;
  onSelect: (locationId: string) => void;
  onCreate: (input: { name: string; location_hint: LocationHint }) => Promise<OrgLocation>;
  onRename: (locationId: string, name: string) => Promise<OrgLocation>;
}) {
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState(activeLocation.name);
  const [name, setName] = useState("");
  const [region, setRegion] = useState<LocationHint>(guessRegion);
  const [saving, setSaving] = useState(false);

  const submitRename = async (e: React.FormEvent, close: () => void) => {
    e.preventDefault();
    const trimmed = renameText.trim();
    if (!trimmed) return;
    setSaving(true);
    try {
      const updated = await onRename(activeLocation.location_id, trimmed);
      setRenaming(false);
      close();
      toast.success(`Renamed to ${updated.name}`);
    } catch (err) {
      toast.error("Couldn't rename location", explainError(err));
    } finally {
      setSaving(false);
    }
  };

  const submit = async (e: React.FormEvent, close: () => void) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setSaving(true);
    try {
      const created = await onCreate({ name: trimmed, location_hint: region });
      setName("");
      setCreating(false);
      close();
      toast.success(`Switched to ${created.name}`, "Ready to connect benches and printers.");
    } catch (err) {
      toast.error("Couldn't create location", explainError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover
      label="Switch location"
      align="start"
      width={300}
      trigger={(props) => (
        <button
          type="button"
          {...props}
          className="group -ml-2 inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-0.5 text-left hover:bg-tint"
        >
          <h1 className="truncate text-xl font-semibold tracking-[-0.01em] text-ink">{activeLocation.name}</h1>
          <ChevronDown className="size-4 shrink-0 text-subtle group-hover:text-ink" aria-hidden />
        </button>
      )}
    >
      {(close) => (
        <div className="p-1.5">
          <div className="px-2.5 py-1.5 text-2xs font-medium text-subtle">Locations</div>
          <ul className="space-y-0.5">
            {locations.map((loc) => {
              const active = loc.location_id === activeLocation.location_id;
              return (
                <li key={loc.location_id}>
                  <button
                    type="button"
                    onClick={() => {
                      onSelect(loc.location_id);
                      close();
                    }}
                    className={cx(
                      "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-sm",
                      active ? "bg-tint font-medium text-ink" : "text-muted hover:bg-tint hover:text-ink",
                    )}
                  >
                    <span className="truncate">{loc.name}</span>
                    {active && <Check className="size-4 shrink-0 text-brand" aria-hidden />}
                  </button>
                </li>
              );
            })}
          </ul>

          {canCreate && (
            <div className="mt-1.5 border-t border-line pt-1.5">
              {!creating && !renaming ? (
                <div className="space-y-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setRenameText(activeLocation.name);
                      setRenaming(true);
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-muted hover:bg-tint hover:text-ink"
                  >
                    <Pencil className="size-3.5" aria-hidden />
                    Rename “{activeLocation.name}”
                  </button>
                  <button
                    type="button"
                    onClick={() => setCreating(true)}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm font-medium text-brand hover:bg-brand-soft/70"
                  >
                    <Plus className="size-4" aria-hidden />
                    New location
                  </button>
                </div>
              ) : renaming ? (
                <form className="space-y-2 p-2" onSubmit={(e) => void submitRename(e, close)}>
                  <div>
                    <Label htmlFor="rename-loc-name">Rename location</Label>
                    <input
                      id="rename-loc-name"
                      autoFocus
                      required
                      value={renameText}
                      onChange={(e) => setRenameText(e.target.value)}
                      className={cx(inputClass, "mt-1")}
                    />
                  </div>
                  <div className="flex justify-end gap-1.5">
                    <Button size="sm" variant="ghost" onClick={() => setRenaming(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" size="sm" variant="primary" loading={saving} disabled={!renameText.trim()}>
                      Save
                    </Button>
                  </div>
                </form>
              ) : (
                <form className="space-y-2.5 p-2" onSubmit={(e) => void submit(e, close)}>
                  <div>
                    <Label htmlFor="new-loc-name">Location name</Label>
                    <input
                      id="new-loc-name"
                      autoFocus
                      required
                      placeholder="e.g. West Coast Hub"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className={cx(inputClass, "mt-1")}
                    />
                  </div>
                  <div>
                    <Label htmlFor="new-loc-region">Region</Label>
                    <select
                      id="new-loc-region"
                      value={region}
                      onChange={(e) => setRegion(LocationHintSchema.catch("enam").parse(e.target.value))}
                      className={cx(inputClass, "mt-1")}
                    >
                      {REGIONS.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex justify-end gap-1.5 pt-1">
                    <Button size="sm" variant="ghost" onClick={() => setCreating(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" size="sm" variant="primary" loading={saving} disabled={!name.trim()}>
                      Create
                    </Button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      )}
    </Popover>
  );
}

function fleetSummary(relay: RelayView, ready: number): string {
  const total = relay.printers.length;
  if (total === 0) return relay.connection === "connecting" ? "Connecting…" : relay.connection === "offline" ? "Offline" : "No printers connected";
  const summary = `${ready} of ${total} ${total === 1 ? "printer" : "printers"} ready`;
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
// Send test print: smart primary action; explicit options behind the chevron
// ---------------------------------------------------------------------------

function SendTestPrint({
  actions,
  printers,
  disabled,
  onPrintFile,
}: {
  actions: OperatorActions;
  printers: PrinterRecord[];
  disabled: boolean;
  onPrintFile: () => void;
}) {
  const noPrinters = printers.length === 0;
  const off = disabled || noPrinters;
  const why = disabled ? "The print service isn't reachable right now" : noPrinters ? "Connect a printer first" : undefined;
  const hasLabel = printers.some((p) => p.roles.includes("shipping_label_4x6"));
  const hasSlip = printers.some((p) => p.roles.includes("packing_slip_letter"));
  const primaryHint = hasLabel && hasSlip ? "Sends an Order Bundle: shipping label + packing slip" : hasSlip ? "Sends a test packing slip PDF to your printer" : "Sends a test print";

  return (
    <div className="flex shrink-0" title={why}>
      <button type="button" disabled={off} onClick={actions.sendSmartTestPrint} className={buttonClass("primary", "md", "rounded-r-none")} title={why ?? primaryHint}>
        Send test print
      </button>
      <Popover
        label="Print options"
        role="menu"
        width={340}
        trigger={(props) => (
          <button type="button" {...props} disabled={off} aria-label="More print options" className={buttonClass("primary", "md", "rounded-l-none border-l border-white/25 px-2")}>
            <ChevronDown className="size-4" aria-hidden />
          </button>
        )}
      >
        {(close) => (
          <div className="p-1.5">
            <MenuItem
              title="Print a PDF or ZPL file…"
              description="Drop any PDF document or thermal ZPL label from your computer."
              onSelect={() => {
                close();
                onPrintFile();
              }}
            />
            <div className="my-1 border-t border-line" />
            <MenuItem
              title="Test Packing Slip (PDF)"
              description="Prints a sample letter-size packing slip on a laser or office printer."
              onSelect={() => {
                close();
                actions.sendTestPage();
              }}
            />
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
