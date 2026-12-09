import type { PrinterRecord } from "@spoolgrid/protocol";
import { Crosshair, DoorOpen, FileX2, Printer, RefreshCw, ShieldCheck, ShieldAlert, Stethoscope, Power, Radio } from "lucide-react";
import type { OperatorActions } from "../hooks/useOperatorActions";
import {
  HEALTH_META,
  TIER_META,
  formatRelative,
  mediaLabel,
  protocolLabel,
  roleLabel,
  stationLabel,
  tierForCapabilities,
  transportLabel,
} from "../lib/format";
import type { SimStatus } from "../lib/types";
import { Button, Chip, Empty, Panel, PanelHeader, Pill, cx } from "./ui";

export function FleetGrid({
  printers,
  source,
  sim,
  simReachable,
  relayAvailable,
  actions,
  now,
  onDiagnose,
}: {
  printers: PrinterRecord[];
  source: "relay" | "simulator" | "none";
  sim: SimStatus | null;
  simReachable: boolean;
  relayAvailable: boolean;
  actions: OperatorActions;
  now: number;
  /** Opens the Print Doctor for a printer. */
  onDiagnose?: (printerId: string) => void;
}) {
  const online = printers.filter((p) => p.telemetry.status === "online").length;

  return (
    <Panel>
      <PanelHeader
        icon={<Printer className="size-4" />}
        title="Printer Fleet"
        subtitle={
          source === "simulator"
            ? "Relay unreachable — showing the simulator's local view"
            : `${online}/${printers.length} online · telemetry via Zebra ~HS, IPP and WinSpool`
        }
        actions={
          simReachable ? (
            <Pill tone="info" title="Chaos controls are enabled because the local simulator is reachable on :8789">
              Chaos controls armed
            </Pill>
          ) : undefined
        }
      />
      {printers.length === 0 ? (
        <Empty icon={<Radio className="size-6" />} title="No printers registered yet">
          Start the relay (<code className="font-mono">pnpm dev:relay</code>) and the agent simulator (<code className="font-mono">pnpm dev:sim</code>). Printers appear here
          the moment the agent sends <code className="font-mono">agent.hello</code>.
        </Empty>
      ) : (
        <div className="grid grid-cols-1 overflow-hidden sm:grid-cols-2 2xl:grid-cols-4">
          {printers.map((printer) => (
            <PrinterCard
              key={printer.printer_id}
              printer={printer}
              simulated={!!sim?.printers.some((p) => p.printer_id === printer.printer_id)}
              simReachable={simReachable}
              relayAvailable={relayAvailable}
              jobsPrinted={sim?.printers.find((p) => p.printer_id === printer.printer_id)?.jobs_printed}
              actions={actions}
              now={now}
              onDiagnose={onDiagnose}
            />
          ))}
        </div>
      )}
    </Panel>
  );
}

function PrinterCard({
  printer,
  simulated,
  simReachable,
  relayAvailable,
  jobsPrinted,
  actions,
  now,
  onDiagnose,
}: {
  printer: PrinterRecord;
  simulated: boolean;
  simReachable: boolean;
  relayAvailable: boolean;
  jobsPrinted: number | undefined;
  actions: OperatorActions;
  now: number;
  onDiagnose?: (printerId: string) => void;
}) {
  const caps = printer.capabilities;
  const health = HEALTH_META[printer.telemetry.status];
  const tier = tierForCapabilities(caps);
  const verified = tier === "device_verified";
  const zpl = caps.protocol === "zpl";
  const faulted = printer.telemetry.status !== "online";

  return (
    <article className={cx("flex flex-col bg-ink-900 p-4 shadow-[1px_0_0_0_var(--color-ink-700),0_1px_0_0_var(--color-ink-700)] transition-colors", faulted && "bg-[linear-gradient(180deg,#f0524b0a,transparent_60%)]")}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-[13px] font-semibold text-fg">{printer.name}</h3>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-fg-subtle">
            <span>{printer.model}</span>
            <span className="text-fg-faint">·</span>
            <span>{stationLabel(printer.station_id)}</span>
          </div>
        </div>
        <Pill tone={health.tone} dot pulse={faulted}>
          {health.label}
        </Pill>
      </div>

      {/* Honest capability badge */}
      <div
        className={cx(
          "mt-3 flex items-center gap-2 rounded-md px-2 py-1.5 text-[11.5px] ring-1 ring-inset",
          verified ? "bg-ok-soft ring-ok/20" : "bg-warn-soft ring-warn/20",
        )}
        title={TIER_META[tier].hint}
      >
        {verified ? <ShieldCheck className="size-3.5 shrink-0 text-ok" /> : <ShieldAlert className="size-3.5 shrink-0 text-warn" />}
        <span className="truncate font-mono text-fg-muted">
          {protocolLabel(caps.protocol)} · <span className="num">{caps.dpi}</span> DPI · {transportLabel(caps.transport)} ·{" "}
          <span className={verified ? "text-ok" : "text-warn"}>{TIER_META[tier].label}</span>
        </span>
      </div>

      <dl className="mt-3 grid grid-cols-3 gap-2 text-[11px]">
        <div>
          <dt className="text-fg-subtle">Media</dt>
          <dd className="mt-0.5 font-mono text-fg-muted num">{mediaLabel(caps)}</dd>
        </div>
        <div>
          <dt className="text-fg-subtle">{caps.protocol === "pdf_laser" ? "Sheets" : "Labels"} left</dt>
          <dd className={cx("mt-0.5 font-mono num", printer.telemetry.labels_remaining === 0 ? "text-bad" : "text-fg-muted")}>
            {printer.telemetry.labels_remaining ?? "—"}
          </dd>
        </div>
        <div>
          <dt className="text-fg-subtle">Telemetry</dt>
          <dd className="mt-0.5 font-mono text-fg-muted num">{formatRelative(printer.telemetry.updated_at_ms, now)}</dd>
        </div>
      </dl>

      <div className="mt-3 flex flex-wrap gap-1">
        {printer.roles.map((role) => (
          <Chip key={role} title={roleLabel(role)}>
            {role}
          </Chip>
        ))}
        {jobsPrinted !== undefined && <Chip className="text-fg-subtle">{jobsPrinted} printed</Chip>}
      </div>

      {printer.telemetry.raw_hs && (
        <details className="group mt-3">
          <summary className="cursor-pointer select-none text-[11px] text-fg-subtle hover:text-fg-muted">Raw ~HS response</summary>
          <pre className="mt-1.5 overflow-x-auto rounded bg-ink-950 p-2 font-mono text-[10px] leading-relaxed text-fg-subtle">
            {printer.telemetry.raw_hs
              .replace(/\x02/g, "␂")
              .replace(/\x03/g, "␃")
              .replace(/\r\n/g, "\n")
              .trim()}
          </pre>
        </details>
      )}

      <div className="mt-auto pt-4">
        <div className="flex flex-wrap gap-1.5">
          {zpl && (
            <Button size="xs" icon={<Crosshair className="size-3" />} disabled={!relayAvailable} onClick={() => actions.rpc(printer, "calibrate_zpl_media")} title="Safe RPC: ~JC media calibration">
              Calibrate
            </Button>
          )}
          <Button
            size="xs"
            icon={<RefreshCw className="size-3" />}
            disabled={!relayAvailable}
            onClick={() => actions.rpc(printer, "refresh_telemetry")}
            title={zpl ? "Safe RPC: query Zebra ~HS host status" : "Safe RPC: refresh spooler status"}
          >
            {zpl ? "Refresh ~HS" : "Refresh Status"}
          </Button>
          {onDiagnose && (
            <Button
              size="xs"
              variant={faulted ? "warn" : "ghost"}
              icon={<Stethoscope className="size-3" />}
              onClick={() => onDiagnose(printer.printer_id)}
              title="Print Doctor: model-specific root cause, fix steps and safe actions"
            >
              Diagnose
            </Button>
          )}
          {printer.telemetry.status === "paused" && (
            <Button size="xs" variant="warn" disabled={!relayAvailable} onClick={() => actions.rpc(printer, "resume_printer")}>
              Resume
            </Button>
          )}
        </div>

        {simReachable && simulated && (
          <div className="mt-2.5 flex items-center gap-1.5 border-t border-dashed border-ink-700 pt-2.5">
            <span className="mr-auto text-[10px] font-medium uppercase tracking-[0.08em] text-fg-faint">Chaos</span>
            <Button size="xs" variant="ghost" icon={<DoorOpen className="size-3" />} disabled={printer.telemetry.status === "cover_open"} onClick={() => actions.chaos(printer, "cover_open")}>
              Lid Open
            </Button>
            <Button size="xs" variant="ghost" icon={<FileX2 className="size-3" />} disabled={printer.telemetry.status === "paper_out"} onClick={() => actions.chaos(printer, "paper_out")}>
              Paper Out
            </Button>
            <Button size="xs" variant="ghost" icon={<Power className="size-3" />} className={faulted ? "text-ok hover:text-ok" : undefined} disabled={!faulted} onClick={() => actions.chaos(printer, "online")}>
              Restore Online
            </Button>
          </div>
        )}
      </div>
    </article>
  );
}
