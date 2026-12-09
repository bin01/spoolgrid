import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Building2, Code2, LayoutGrid, ScanBarcode, Tag } from "lucide-react";
import { ApiPlayground } from "./components/ApiPlayground";
import { DiagnosticsModal } from "./components/DiagnosticsModal";
import { FleetGrid } from "./components/FleetGrid";
import { Header } from "./components/Header";
import { HoldBanner } from "./components/HoldBanner";
import { JobDrawer } from "./components/JobDrawer";
import { JobTable } from "./components/JobTable";
import { PrinterSetupModal } from "./components/PrinterSetupModal";
import { QuickDispatch } from "./components/QuickDispatch";
import { ToastProvider } from "./components/Toaster";
import { ZplValidator } from "./components/ZplValidator";
import { cx } from "./components/ui";
import { useControlPlane } from "./hooks/useControlPlane";
import { useNow } from "./hooks/useNow";
import { useOperatorActions } from "./hooks/useOperatorActions";
import { useRelay } from "./hooks/useRelay";
import { isHeld, printersFromSim } from "./lib/format";

// Code-split the Control Plane tabs: the packing floor loads without the label compiler.
const LabelStudio = lazy(() => import("./components/LabelStudio").then((m) => ({ default: m.LabelStudio })));
const TenantAdmin = lazy(() => import("./components/TenantAdmin").then((m) => ({ default: m.TenantAdmin })));

function TabFallback() {
  return <div className="flex h-64 items-center justify-center text-xs text-fg-subtle">Loading…</div>;
}

type TabId = "floor" | "zpl" | "api" | "studio" | "tenants";

const TABS: Array<{ id: TabId; label: string; short: string; icon: ReactNode; hint: string }> = [
  { id: "floor", label: "Packing Floor", short: "Floor", icon: <LayoutGrid className="size-3.5" />, hint: "Fleet · dispatch · live job inspector" },
  { id: "zpl", label: "ZPL & GS1-128 Validator", short: "ZPL", icon: <ScanBarcode className="size-3.5" />, hint: "In-browser compliance checks" },
  { id: "api", label: "API Playground", short: "API", icon: <Code2 className="size-3.5" />, hint: "Native API + PrintNode shim" },
  { id: "studio", label: "Label Studio", short: "Studio", icon: <Tag className="size-3.5" />, hint: "Retail compliance label DSL → native ZPL" },
  { id: "tenants", label: "Orgs, Keys & Billing", short: "Tenants", icon: <Building2 className="size-3.5" />, hint: "B2B2B sub-orgs · scoped API keys · plan usage" },
];

const TAB_IDS = new Set<string>(TABS.map((t) => t.id));

function tabFromHash(): TabId {
  const h = window.location.hash.replace("#", "").split("?")[0] ?? "";
  return TAB_IDS.has(h) ? (h as TabId) : "floor";
}

function Dashboard() {
  const relay = useRelay();
  const controlPlane = useControlPlane();
  const actions = useOperatorActions(relay);
  const now = useNow(1000);
  const [tab, setTab] = useState<TabId>(tabFromHash);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(() => new URLSearchParams(window.location.search).get("job"));
  const [diagnosePrinterId, setDiagnosePrinterId] = useState<string | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);

  // Keep ?job=<id> in the URL so an inspector drawer can be shared with a teammate.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (selectedJobId) url.searchParams.set("job", selectedJobId);
    else url.searchParams.delete("job");
    window.history.replaceState(null, "", url);
  }, [selectedJobId]);

  useEffect(() => {
    const onHash = () => setTab(tabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const selectTab = (id: TabId) => {
    setTab(id);
    const url = new URL(window.location.href);
    url.hash = id === "floor" ? "" : id;
    window.history.replaceState(null, "", url);
  };

  const relayAvailable = relay.connection === "live" || relay.connection === "polling";

  const { fleet, fleetSource } = useMemo(() => {
    if (relay.printers.length > 0) return { fleet: relay.printers, fleetSource: "relay" as const };
    if (!relayAvailable && relay.sim) return { fleet: printersFromSim(relay.sim), fleetSource: "simulator" as const };
    return { fleet: relay.printers, fleetSource: "none" as const };
  }, [relay.printers, relay.sim, relayAvailable]);

  const heldJobs = useMemo(() => relay.jobs.filter((j) => isHeld(j.status)), [relay.jobs]);
  const selectedJob = useMemo(() => relay.jobs.find((j) => j.job_id === selectedJobId) ?? null, [relay.jobs, selectedJobId]);
  const closeDrawer = useCallback(() => setSelectedJobId(null), []);
  const closeDiagnostics = useCallback(() => setDiagnosePrinterId(null), []);
  const closeSetup = useCallback(() => setSetupOpen(false), []);
  // Resolved from the live fleet each render so the Print Doctor tracks telemetry in real time.
  const diagnosedPrinter = useMemo(() => fleet.find((p) => p.printer_id === diagnosePrinterId) ?? null, [fleet, diagnosePrinterId]);

  return (
    <div className="min-h-full">
      <Header
        connection={relay.connection}
        lastSyncMs={relay.lastSyncMs}
        now={now}
        scale={relay.scale}
        sim={relay.sim}
        simReachable={relay.simReachable}
        onDropParcel={() => actions.dropParcel()}
        onDisconnectAgent={() => actions.disconnectAgent(6000)}
        onOpenSetup={() => setSetupOpen(true)}
        controlStatus={controlPlane.status}
      />

      <div className="border-b border-ink-700 bg-ink-950">
        <nav className="mx-auto flex max-w-[1480px] items-center gap-1 overflow-x-auto px-6 [scrollbar-width:none]" role="tablist" aria-label="Workspace">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              type="button"
              aria-selected={tab === t.id}
              title={t.hint}
              onClick={() => selectTab(t.id)}
              className={cx(
                "relative flex h-10 shrink-0 items-center gap-2 whitespace-nowrap px-3 text-[13px] transition-colors",
                tab === t.id ? "text-fg" : "text-fg-subtle hover:text-fg-muted",
              )}
            >
              {t.icon}
              <span className="hidden lg:inline">{t.label}</span>
              <span className="lg:hidden">{t.short}</span>
              {t.id === "floor" && heldJobs.length > 0 && (
                <span className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-bad px-1 font-mono text-[10px] font-semibold text-ink-950 num">
                  {heldJobs.length}
                </span>
              )}
              {tab === t.id && <span className="absolute inset-x-2 -bottom-px h-px bg-fg" />}
            </button>
          ))}
        </nav>
      </div>

      <main className="mx-auto max-w-[1480px] px-6 py-5">
        {tab === "floor" && (
          <div className="space-y-4">
            <HoldBanner
              heldJobs={heldJobs}
              printers={fleet}
              alerts={relay.alerts}
              actions={actions}
              now={now}
              onInspect={setSelectedJobId}
              onDiagnose={setDiagnosePrinterId}
            />
            <FleetGrid
              printers={fleet}
              source={fleetSource}
              sim={relay.sim}
              simReachable={relay.simReachable}
              relayAvailable={relayAvailable}
              actions={actions}
              now={now}
              onDiagnose={setDiagnosePrinterId}
            />
            <QuickDispatch actions={actions} relayAvailable={relayAvailable} />
            <JobTable jobs={relay.jobs} selectedId={selectedJobId} onSelect={setSelectedJobId} now={now} />
          </div>
        )}
        {tab === "zpl" && <ZplValidator actions={actions} relayAvailable={relayAvailable} />}
        {tab === "api" && <ApiPlayground upsertJobs={relay.upsertJobs} relayAvailable={relayAvailable} />}
        <Suspense fallback={<TabFallback />}>
          {tab === "studio" && <LabelStudio actions={actions} relayAvailable={relayAvailable} controlPlane={controlPlane} />}
          {tab === "tenants" && <TenantAdmin controlPlane={controlPlane} printers={fleet} scaleCount={relay.scale ? 1 : 0} now={now} />}
        </Suspense>
      </main>

      <footer className="mx-auto flex max-w-[1480px] items-center justify-between px-6 pb-6 pt-2 text-[11px] text-fg-faint">
        <span>SpoolGrid · sub-300ms deterministic edge relay · zero-persistence payloads</span>
        <span className="font-mono num">
          {relay.lastEventMs ? `last event ${new Date(relay.lastEventMs).toLocaleTimeString()}` : "awaiting events"}
        </span>
      </footer>

      <JobDrawer job={selectedJob} printers={fleet} actions={actions} onClose={closeDrawer} />
      <DiagnosticsModal
        printer={diagnosedPrinter}
        jobs={relay.jobs}
        actions={actions}
        relayAvailable={relayAvailable}
        now={now}
        onClose={closeDiagnostics}
        onInspectJob={setSelectedJobId}
      />
      <PrinterSetupModal open={setupOpen} onClose={closeSetup} printers={fleet} scale={relay.scale} now={now} controlPlane={controlPlane} />
    </div>
  );
}

export function App() {
  return (
    <ToastProvider>
      <Dashboard />
    </ToastProvider>
  );
}
