import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import { AuthScreen, WarehouseOnboarding } from "./components/AuthScreen";
import type { DeveloperSection } from "./components/Developers";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { TopBar, type ViewId } from "./components/Header";
import { JobDrawer } from "./components/JobDrawer";
import { Overview } from "./components/Overview";
import { PrintFileModal } from "./components/PrintFileModal";
import { PrinterDrawer } from "./components/PrinterDrawer";
import { PrinterSetupModal } from "./components/PrinterSetupModal";
import { ToastProvider } from "./components/Toaster";
import { useControlPlane } from "./hooks/useControlPlane";
import { useNow } from "./hooks/useNow";
import { useOperatorActions } from "./hooks/useOperatorActions";
import { useRelay } from "./hooks/useRelay";
import { useSession } from "./hooks/useSession";
import { isHeld } from "./lib/format";

// Code-split Labels (WASM compiler) and Developers so the Overview floor stays fast.
const Labels = lazy(() => import("./components/Labels").then((m) => ({ default: m.Labels })));
const Developers = lazy(() => import("./components/Developers").then((m) => ({ default: m.Developers })));

interface Route {
  view: ViewId;
  devSection: DeveloperSection;
}

const DEFAULT_ROUTE: Route = { view: "overview", devSection: "keys" };
const DEV_SECTIONS = new Set<string>(["keys", "webhooks", "quickstart", "zpl", "warehouses", "embed", "plan"]);

function parseHash(rawHash = window.location.hash): Route {
  const clean = rawHash.replace(/^#\/?/, "").split("?")[0] ?? "";
  const [head = "", sub = ""] = clean.split("/");

  if (head === "" || head === "overview" || head === "floor") return DEFAULT_ROUTE;
  if (head === "labels") {
    if (sub === "validator") return { view: "developers", devSection: "zpl" };
    return { view: "labels", devSection: "keys" };
  }
  if (head === "studio") return { view: "labels", devSection: "keys" };
  if (head === "zpl") return { view: "developers", devSection: "zpl" };

  if (head === "developers") {
    return { view: "developers", devSection: DEV_SECTIONS.has(sub) ? (sub as DeveloperSection) : "keys" };
  }
  if (head === "api") return { view: "developers", devSection: "quickstart" };
  if (head === "tenants") return { view: "developers", devSection: "keys" };

  return DEFAULT_ROUTE;
}

function hashFor(route: Route): string {
  if (route.view === "overview") return "#overview";
  if (route.view === "labels") return "#labels";
  return route.devSection === "keys" ? "#developers" : `#developers/${route.devSection}`;
}

function ViewFallback() {
  return <div className="flex h-64 items-center justify-center text-sm text-muted">Loading…</div>;
}

function Console() {
  const session = useSession();
  const relay = useRelay(session.activeLocation, session.token);
  const controlPlane = useControlPlane();
  const now = useNow(1000);

  const [route, setRoute] = useState<Route>(() => parseHash());
  const [selectedJobId, setSelectedJobId] = useState<string | null>(() => new URLSearchParams(window.location.search).get("job"));
  const [selectedPrinterId, setSelectedPrinterId] = useState<string | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [printFileOpen, setPrintFileOpen] = useState(false);
  const [printFilePrinterId, setPrintFilePrinterId] = useState<string | null>(null);

  const openPrintFile = useCallback((printerId: string | null = null) => {
    setSelectedPrinterId(null);
    setPrintFilePrinterId(printerId);
    setPrintFileOpen(true);
  }, []);

  const inspectJob = useCallback((jobId: string) => {
    setSelectedPrinterId(null);
    setSelectedJobId(jobId);
  }, []);

  const inspectPrinter = useCallback((printerId: string) => {
    setSelectedJobId(null);
    setSelectedPrinterId(printerId);
  }, []);

  const actions = useOperatorActions(relay, inspectJob);

  // Follow optimistic opt_… IDs to their real server job ID so an open inspector never drops.
  const resolvedJobId = relay.resolveJobId(selectedJobId);
  useEffect(() => {
    if (resolvedJobId !== selectedJobId) setSelectedJobId(resolvedJobId);
  }, [resolvedJobId, selectedJobId]);

  // Keep ?job=<id> shareable in the URL bar without wiping other params.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (resolvedJobId) url.searchParams.set("job", resolvedJobId);
    else url.searchParams.delete("job");
    window.history.replaceState(null, "", url);
  }, [resolvedJobId]);

  // Sync top-level hash navigation (Header links, browser back/forward, Stripe return URL).
  useEffect(() => {
    const onHash = () => {
      const next = parseHash();
      setRoute((prev) => {
        if (prev.view !== next.view) {
          setSelectedPrinterId(null);
          setSelectedJobId(null);
          setSetupOpen(false);
        }
        return next;
      });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const navigate = useCallback((next: Route) => {
    setRoute(next);
    const url = new URL(window.location.href);
    url.hash = hashFor(next);
    window.history.replaceState(null, "", url);
  }, []);

  const setDevSection = useCallback(
    (devSection: DeveloperSection) => navigate({ view: "developers", devSection }),
    [navigate],
  );

  const relayAvailable = relay.connection === "live" || relay.connection === "polling";
  const attention = useMemo(
    () => relay.printers.some((p) => p.telemetry.status !== "online") || relay.jobs.some((j) => isHeld(j.status)),
    [relay.printers, relay.jobs],
  );
  const lastActivityMs = useMemo(() => {
    if (relay.lastSyncMs && relay.lastEventMs) return Math.max(relay.lastSyncMs, relay.lastEventMs);
    return relay.lastEventMs ?? relay.lastSyncMs;
  }, [relay.lastSyncMs, relay.lastEventMs]);

  const selectedJob = useMemo(() => relay.jobs.find((j) => j.job_id === resolvedJobId) ?? null, [relay.jobs, resolvedJobId]);
  const selectedPrinter = useMemo(() => relay.printers.find((p) => p.printer_id === selectedPrinterId) ?? null, [relay.printers, selectedPrinterId]);

  const closeJobDrawer = useCallback(() => setSelectedJobId(null), []);
  const closePrinterDrawer = useCallback(() => setSelectedPrinterId(null), []);
  const closeSetup = useCallback(() => setSetupOpen(false), []);
  const closePrintFile = useCallback(() => setPrintFileOpen(false), []);

  if (session.status === "loading") {
    return (
      <div className="flex min-h-full items-center justify-center bg-canvas text-sm text-muted">
        Loading workspace…
      </div>
    );
  }

  if (session.status === "signed_out") {
    return <AuthScreen session={session} />;
  }

  if (!session.activeLocation) {
    return <WarehouseOnboarding session={session} />;
  }

  const activeLocation = session.activeLocation;

  return (
    <div className="flex min-h-full flex-col bg-canvas text-ink">
      <TopBar
        view={route.view}
        attention={attention}
        connection={relay.connection}
        lastActivityMs={lastActivityMs}
        now={now}
        controlStatus={controlPlane.status}
        activeLocation={activeLocation}
        user={session.user}
        org={session.org}
        onLogout={() => void session.logout()}
        sim={relay.sim}
        simReachable={relay.simReachable}
        printers={relay.printers}
        actions={actions}
        onAddPrinter={() => setSetupOpen(true)}
      />

      <main className="mx-auto w-full max-w-[1200px] flex-1 px-8 py-8">
        {route.view === "overview" && (
          <Overview
            activeLocation={activeLocation}
            locations={session.locations}
            canCreateLocation={!session.offlineFallback}
            onSelectLocation={session.selectLocation}
            onCreateLocation={session.createLocation}
            onRenameLocation={session.renameLocation}
            relay={relay}
            actions={actions}
            now={now}
            relayAvailable={relayAvailable}
            selectedJobId={resolvedJobId}
            onInspectJob={inspectJob}
            onInspectPrinter={inspectPrinter}
            onAddPrinter={() => setSetupOpen(true)}
            onPrintFile={() => openPrintFile(null)}
          />
        )}

        <Suspense fallback={<ViewFallback />}>
          {route.view === "labels" && <Labels actions={actions} relayAvailable={relayAvailable} controlPlane={controlPlane} />}
          {route.view === "developers" && (
            <Developers
              section={route.devSection}
              onSectionChange={setDevSection}
              activeLocation={activeLocation}
              relay={relay}
              actions={actions}
              relayAvailable={relayAvailable}
              controlPlane={controlPlane}
              now={now}
              onInspectJob={inspectJob}
            />
          )}
        </Suspense>
      </main>

      <JobDrawer job={selectedJob} printers={relay.printers} actions={actions} now={now} onClose={closeJobDrawer} onInspectPrinter={inspectPrinter} />
      <PrinterDrawer
        printer={selectedPrinter}
        jobs={relay.jobs}
        actions={actions}
        relayAvailable={relayAvailable}
        now={now}
        onClose={closePrinterDrawer}
        onInspectJob={inspectJob}
        onPrintFile={(id) => openPrintFile(id)}
      />
      <PrintFileModal
        open={printFileOpen}
        onClose={closePrintFile}
        printers={relay.printers}
        defaultPrinterId={printFilePrinterId}
        actions={actions}
      />
      <PrinterSetupModal
        open={setupOpen}
        onClose={closeSetup}
        location={activeLocation}
        printers={relay.printers}
        now={now}
        controlPlane={controlPlane}
        onOpenEmbedSetup={() => {
          setSetupOpen(false);
          navigate({ view: "developers", devSection: "embed" });
        }}
      />
    </div>
  );
}

export function App() {
  return (
    <ErrorBoundary>
      <ToastProvider>
        <Console />
      </ToastProvider>
    </ErrorBoundary>
  );
}
