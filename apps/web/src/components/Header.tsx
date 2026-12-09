import type { PrinterRecord } from "@spoolgrid/protocol";
import { FlaskConical, KeyRound, LogOut, Plus } from "lucide-react";
import { CONTROL_HTTP, RELAY_HTTP, type ActiveLocation } from "../config";
import type { ControlStatus } from "../hooks/useControlPlane";
import type { OperatorActions } from "../hooks/useOperatorActions";
import type { AuthUser, Org } from "../lib/controlApi";
import { HEALTH_META, formatRelative, printerPlace } from "../lib/format";
import type { RelayConnection, SimStatus, Tone } from "../lib/types";
import { Popover } from "./Popover";
import { Button, Dot, Status, buttonClass, cx } from "./ui";

export type ViewId = "overview" | "labels" | "developers";

const NAV: Array<{ id: ViewId; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "labels", label: "Labels" },
  { id: "developers", label: "Developers" },
];

const CONNECTION: Record<RelayConnection, { pill: string; tone: Tone; detail: string }> = {
  live: { pill: "Connected", tone: "ok", detail: "Live over WebSocket" },
  polling: { pill: "Connected", tone: "warn", detail: "Polling every few seconds (WebSocket is down)" },
  connecting: { pill: "Connecting…", tone: "neutral", detail: "Opening the connection" },
  offline: { pill: "Offline", tone: "bad", detail: "Can't reach the relay" },
};

const CONTROL: Record<ControlStatus, { label: string; tone: Tone }> = {
  online: { label: "Online (D1)", tone: "ok" },
  checking: { label: "Checking…", tone: "neutral" },
  offline: { label: "Not reachable (preview data)", tone: "neutral" },
};

export function Logo() {
  return (
    <a href="#overview" className="flex items-center gap-2 rounded-md" aria-label="SpoolGrid, go to Overview">
      <svg viewBox="0 0 20 20" className="size-5" aria-hidden>
        {[0, 1, 2].map((r) =>
          [0, 1, 2].map((c) => {
            const on = (r + c) % 2 === 0 || (r === 1 && c === 2);
            const accent = r === 2 && c === 2;
            return <rect key={`${r}${c}`} x={1 + c * 6.3} y={1 + r * 6.3} width="5" height="5" rx="1.2" className={accent ? "fill-brand" : on ? "fill-ink" : "fill-line-strong"} />;
          }),
        )}
      </svg>
      <span className="text-base font-semibold tracking-[-0.01em] text-ink">SpoolGrid</span>
    </a>
  );
}

/**
 * Three zones, nothing more: brand + navigation on the left; one status pill, the simulator
 * (only when one is running) and the primary action on the right.
 */
export function TopBar({
  view,
  attention,
  connection,
  lastActivityMs,
  now,
  controlStatus,
  activeLocation,
  user,
  org,
  onLogout,
  sim,
  simReachable,
  printers,
  actions,
  onAddPrinter,
}: {
  view: ViewId;
  /** A printer is faulted or a print is paused: show the dot on Overview. */
  attention: boolean;
  connection: RelayConnection;
  lastActivityMs: number | null;
  now: number;
  controlStatus: ControlStatus;
  activeLocation: ActiveLocation;
  user: AuthUser | null;
  org: Org | null;
  onLogout: () => void;
  sim: SimStatus | null;
  simReachable: boolean;
  printers: PrinterRecord[];
  actions: OperatorActions;
  onAddPrinter: () => void;
}) {
  const conn = CONNECTION[connection];
  const initials = (user?.name ?? org?.name ?? "S").trim().slice(0, 1).toUpperCase();
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-surface">
      <div className="mx-auto flex h-14 max-w-[1200px] items-center justify-between gap-6 px-8">
        <div className="flex h-full items-center gap-8">
          <Logo />
          <nav aria-label="Primary" className="flex h-full items-stretch gap-1">
            {NAV.map((item) => {
              const active = item.id === view;
              return (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  aria-current={active ? "page" : undefined}
                  className={cx("relative flex items-center gap-1.5 rounded-md px-3 text-sm font-medium", active ? "text-ink" : "text-muted hover:text-ink")}
                >
                  {item.label}
                  {item.id === "overview" && attention && (
                    <span className="size-1.5 rounded-full bg-bad" role="img" aria-label="Needs attention" title="A printer needs attention or a print is paused" />
                  )}
                  {active && <span aria-hidden className="absolute inset-x-3 -bottom-px h-0.5 rounded-full bg-brand" />}
                </a>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2">
          <Popover
            label="System health"
            width={340}
            trigger={(props) => (
              <button type="button" {...props} className={buttonClass("ghost", "md", "font-normal")} title="System health">
                <Dot tone={conn.tone} />
                {conn.pill}
              </button>
            )}
          >
            <div className="px-4 pb-3 pt-3.5">
              <h2 className="text-sm font-semibold text-ink">System health</h2>
              <dl className="mt-2 divide-y divide-line">
                <HealthRow label="Relay" tone={conn.tone} value={conn.detail} mono={RELAY_HTTP} />
                <HealthRow label="Control plane" tone={CONTROL[controlStatus].tone} value={CONTROL[controlStatus].label} mono={CONTROL_HTTP} />
                {simReachable && sim && <HealthRow label="Bench agent" tone={sim.connection === "connected" ? "ok" : sim.connection === "suspended" ? "bad" : "warn"} value={AGENT_COPY[sim.connection]} mono={sim.agent_id} />}
                <HealthRow label="Location" value={activeLocation.name} mono={`${activeLocation.location_id} · ${activeLocation.location_hint}`} />
                <HealthRow label="Last sync" value={<span className="num">{formatRelative(lastActivityMs, now)}</span>} />
              </dl>
            </div>
          </Popover>

          {simReachable && sim && (
            <Popover
              label="Simulator"
              width={380}
              trigger={(props) => (
                <button type="button" {...props} className={buttonClass("ghost", "md", "font-normal")}>
                  <FlaskConical className="size-4" aria-hidden />
                  Simulator
                </button>
              )}
            >
              <SimulatorPanel sim={sim} printers={printers} actions={actions} />
            </Popover>
          )}

          <Button variant="primary" icon={<Plus className="size-4" aria-hidden />} onClick={onAddPrinter} className="ml-1">
            Add printer
          </Button>

          <Popover
            label="Account"
            width={240}
            trigger={(props) => (
              <button
                type="button"
                {...props}
                aria-label="Account menu"
                title={user ? `${user.name} (${user.email})` : org?.name ?? "Account"}
                className="ml-1 inline-flex size-8 items-center justify-center rounded-full border border-line-strong bg-tint text-xs font-semibold text-ink hover:bg-tint-strong"
              >
                {user ? initials : <KeyRound className="size-3.5 text-muted" aria-hidden />}
              </button>
            )}
          >
            {(close) => (
              <div className="p-2">
                <div className="px-2.5 py-2">
                  <div className="truncate text-sm font-medium text-ink">{user?.name ?? org?.name ?? "API key session"}</div>
                  <div className="truncate text-xs text-muted">{user?.email ?? (org ? `${org.name} · API key` : "Signed in with API key")}</div>
                </div>
                <div className="my-1 border-t border-line" />
                <button
                  type="button"
                  onClick={() => {
                    close();
                    onLogout();
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm text-muted hover:bg-tint hover:text-ink"
                >
                  <LogOut className="size-4" aria-hidden />
                  Sign out
                </button>
              </div>
            )}
          </Popover>
        </div>
      </div>
    </header>
  );
}

const AGENT_COPY: Record<SimStatus["connection"], string> = {
  connected: "Connected",
  connecting: "Reconnecting…",
  disconnected: "Disconnected",
  suspended: "Network dropped (simulated)",
};

function HealthRow({ label, tone, value, mono }: { label: string; tone?: Tone; value?: React.ReactNode; mono?: string }) {
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <dt className="shrink-0 text-sm text-muted">{label}</dt>
      <dd className="min-w-0 text-right">
        {value !== undefined && (tone ? <Status tone={tone}>{value}</Status> : <span className="text-sm text-ink">{value}</span>)}
        {mono && <div className="truncate font-mono text-xs text-subtle">{mono}</div>}
      </dd>
    </div>
  );
}

/** Every demo / chaos control lives here, one click from the bar and nowhere on the packing floor. */
function SimulatorPanel({ sim, printers, actions }: { sim: SimStatus; printers: PrinterRecord[]; actions: OperatorActions }) {
  const simulated = printers.filter((p) => sim.printers.some((s) => s.printer_id === p.printer_id));
  return (
    <div>
      <div className="px-4 pb-3 pt-3.5">
        <h2 className="text-sm font-semibold text-ink">Simulator</h2>
        <p className="mt-0.5 text-xs text-muted">Demo controls for the local simulator. Nothing here touches real hardware.</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => actions.dropParcel()}>
            Drop parcel on scale
          </Button>
          <Button size="sm" disabled={sim.connection === "suspended"} onClick={() => actions.disconnectAgent(6000)}>
            Drop agent network 6s
          </Button>
        </div>
      </div>
      <ul className="divide-y divide-line border-t border-line">
        {simulated.map((p) => {
          const status = p.telemetry.status;
          const health = HEALTH_META[status];
          return (
            <li key={p.printer_id} className="px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <span className="truncate text-sm font-medium text-ink">{printerPlace(p.name, p.station_id)}</span>
                <Status tone={health.tone} className="shrink-0 text-xs">
                  {health.label}
                </Status>
              </div>
              <div className="mt-2 flex gap-1.5">
                <Button size="sm" disabled={status === "cover_open"} onClick={() => actions.simulateFault(p, "cover_open")} aria-label={`Open lid on ${printerPlace(p.name, p.station_id)}`}>
                  Open lid
                </Button>
                <Button size="sm" disabled={status === "paper_out"} onClick={() => actions.simulateFault(p, "paper_out")} aria-label={`Run ${printerPlace(p.name, p.station_id)} out of paper`}>
                  Paper out
                </Button>
                <Button size="sm" variant="ghost" disabled={status === "online"} onClick={() => actions.simulateFault(p, "online")} aria-label={`Restore ${printerPlace(p.name, p.station_id)}`}>
                  Restore
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
