import type { ScaleReading } from "@spoolgrid/protocol";
import { CloudCog, Cpu, MapPin, PlugZap, Unplug } from "lucide-react";
import { CONTROL_HTTP, LOCATION_HINT, LOCATION_ID, RELAY_HTTP } from "../config";
import type { ControlStatus } from "../hooks/useControlPlane";
import { formatRelative } from "../lib/format";
import type { RelayConnection, SimStatus } from "../lib/types";
import { ScaleReadout } from "./ScaleReadout";
import { Button, Dot, cx } from "./ui";

const CONNECTION_META: Record<RelayConnection, { label: string; tone: "ok" | "warn" | "bad" | "neutral"; hint: string }> = {
  live: { label: "Live · WebSocket", tone: "ok", hint: "Streaming inspector events over WSS" },
  polling: { label: "Polling · REST", tone: "warn", hint: "WebSocket down — falling back to REST status polling" },
  connecting: { label: "Connecting…", tone: "neutral", hint: "Opening inspector WebSocket" },
  offline: { label: "Relay offline", tone: "bad", hint: `Cannot reach ${RELAY_HTTP} — run pnpm dev:relay` },
};

export function Logo() {
  return (
    <div className="flex items-center gap-2">
      <svg viewBox="0 0 20 20" className="size-5" aria-hidden>
        {[0, 1, 2].map((r) =>
          [0, 1, 2].map((c) => {
            const on = (r + c) % 2 === 0 || (r === 1 && c === 2);
            const accent = r === 2 && c === 2;
            return (
              <rect
                key={`${r}${c}`}
                x={1 + c * 6.3}
                y={1 + r * 6.3}
                width="5"
                height="5"
                rx="1"
                className={accent ? "fill-ok" : on ? "fill-fg" : "fill-ink-500"}
              />
            );
          }),
        )}
      </svg>
      <span className="text-[14px] font-semibold tracking-[-0.01em]">SpoolGrid</span>
    </div>
  );
}

export function Header({
  connection,
  lastSyncMs,
  now,
  scale,
  sim,
  simReachable,
  onDropParcel,
  onDisconnectAgent,
  onOpenSetup,
  controlStatus,
}: {
  connection: RelayConnection;
  lastSyncMs: number | null;
  now: number;
  scale: ScaleReading | null;
  sim: SimStatus | null;
  simReachable: boolean;
  onDropParcel: () => Promise<unknown>;
  onDisconnectAgent: () => Promise<unknown>;
  /** Opens the white-label <PrinterSetup /> preview. */
  onOpenSetup?: () => void;
  /** Reachability of the Control Plane (`workers/control`). */
  controlStatus?: ControlStatus;
}) {
  const conn = CONNECTION_META[connection];
  const agentState = sim?.connection;

  return (
    <header className="sticky top-0 z-30 border-b border-ink-700 bg-ink-950/85 backdrop-blur-md">
      <div className="mx-auto flex max-w-[1480px] flex-wrap items-center justify-between gap-x-6 gap-y-3 px-6 py-3">
        <div className="flex items-center gap-3.5">
          <Logo />
          <div className="h-5 w-px bg-ink-700" />
          <div className="flex items-center gap-1.5 text-[12px] text-fg-muted">
            <MapPin className="size-3.5 text-fg-subtle" />
            <span className="font-mono text-fg">{LOCATION_ID}</span>
            <span className="text-fg-faint">·</span>
            <span className="font-mono">{LOCATION_HINT}</span>
          </div>

          <div
            className="flex items-center gap-2 rounded-md border border-ink-700 bg-ink-900 px-2 py-1"
            title={`${conn.hint}${lastSyncMs ? ` · last REST sync ${formatRelative(lastSyncMs, now)}` : ""}`}
          >
            <Dot tone={conn.tone} pulse={connection === "live"} />
            <span className="text-[12px] font-medium text-fg">{conn.label}</span>
          </div>

          <div
            className={cx("flex items-center gap-2 rounded-md border px-2 py-1", simReachable ? "border-ink-700 bg-ink-900" : "border-dashed border-ink-700")}
            title={simReachable ? `Simulator agent ${sim?.agent_id} → ${sim?.relay_url}` : "Simulator control server not detected on :8789"}
          >
            <Cpu className={cx("size-3.5", simReachable ? "text-fg-muted" : "text-fg-faint")} />
            <span className={cx("text-[12px]", simReachable ? "text-fg" : "text-fg-subtle")}>
              {simReachable ? "Sim" : "No simulator"}
            </span>
            {simReachable && agentState && (
              <span
                className={cx(
                  "text-[11px] font-mono",
                  agentState === "connected" ? "text-ok" : agentState === "suspended" ? "text-bad" : "text-warn",
                )}
              >
                {agentState}
              </span>
            )}
            {simReachable && (
              <Button
                size="xs"
                variant="ghost"
                className="-my-0.5 -mr-1"
                icon={<Unplug className="size-3" />}
                title="Pull the agent's network cable for 6 seconds"
                disabled={agentState === "suspended"}
                onClick={onDisconnectAgent}
              >
                Drop link
              </Button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-3">
          {controlStatus && (
            <div
              className={cx("hidden items-center gap-1.5 rounded-md border px-2 py-1 md:flex", controlStatus === "online" ? "border-ink-700 bg-ink-900" : "border-dashed border-ink-700")}
              title={
                controlStatus === "online"
                  ? `Control Plane live at ${CONTROL_HTTP}: orgs, keys, pairing, templates`
                  : controlStatus === "checking"
                    ? `Probing ${CONTROL_HTTP}/health`
                    : `Control Plane not reachable at ${CONTROL_HTTP}; Studio and Tenants run as a local preview`
              }
            >
              <CloudCog className={cx("size-3.5", controlStatus === "online" ? "text-fg-muted" : "text-fg-faint")} />
              <span className={cx("text-[12px]", controlStatus === "online" ? "text-fg" : "text-fg-subtle")}>
                {controlStatus === "online" ? "Control" : controlStatus === "checking" ? "Control…" : "Control offline"}
              </span>
              {controlStatus === "online" && <Dot tone="ok" />}
            </div>
          )}
          <ScaleReadout reading={scale} now={now} simReachable={simReachable} onDropParcel={onDropParcel} />
          {onOpenSetup && (
            <Button size="sm" variant="secondary" icon={<PlugZap className="size-3.5" />} onClick={onOpenSetup} title="Preview the embeddable pairing flow for SaaS integrators">
              Connect Printer
              <span className="hidden text-fg-subtle 2xl:inline">/ White-Label Setup</span>
            </Button>
          )}
        </div>
      </div>
    </header>
  );
}
