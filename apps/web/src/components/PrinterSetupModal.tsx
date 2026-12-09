import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { PrinterRecord } from "@spoolgrid/protocol";
import { ArrowRight, CircleCheck, Loader2, Monitor, RefreshCw, Terminal, Wifi } from "lucide-react";
import { CONTROL_HTTP, RELAY_WS, type ActiveLocation } from "../config";
import type { ControlPlaneView } from "../hooks/useControlPlane";
import { explainError } from "../lib/api";
import { control, controlEnrollCommand, isControlOffline, type PairingStatus } from "../lib/controlApi";
import { HEALTH_META, printerDisplayName, stationLabel } from "../lib/format";
import {
  PAIRING_CODE_TTL_MS,
  enrollCommand,
  formatCountdown,
  generatePairingCode,
  weblinkSgdCommand,
  weblinkUrl,
  type InstallMethod,
} from "../lib/setup";
import { Dialog } from "./Dialog";
import { useToast } from "./Toaster";
import { Badge, Button, Code, CopyButton, Disclosure, Label, Status, cx, inputClass } from "./ui";

const METHODS: Array<{ id: InstallMethod; label: string; blurb: string; icon: ReactNode }> = [
  {
    id: "cli",
    label: "Mac / Linux",
    blurb: "Auto-discovers CUPS, USB & network printers",
    icon: <Terminal className="size-4" aria-hidden />,
  },
  {
    id: "windows_msi",
    label: "Windows",
    blurb: "Silent MSI service for bench PCs or Intune",
    icon: <Monitor className="size-4" aria-hidden />,
  },
  {
    id: "zebra_weblink",
    label: "Zebra (No PC)",
    blurb: "Direct Link-OS WebLink over WSS",
    icon: <Wifi className="size-4" aria-hidden />,
  },
];

function defaultMethod(): InstallMethod {
  if (typeof navigator !== "undefined" && /win/i.test(navigator.platform || navigator.userAgent)) {
    return "windows_msi";
  }
  return "cli";
}

/** Converts a human desk/bench label ("Snehal's Desk" / "Packing Bench 1") into a safe station_id. */
function slugifyBench(label: string): string {
  const m = label.trim().match(/^bench\s*#?\s*(\d+)$/i);
  if (m) return `bench_${m[1]!.padStart(2, "0")}`;
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || "bench_01";
}

interface PairingSession {
  code: string;
  stationId: string;
  expiresAtMs: number;
  source: "live" | "local";
  enrollCommand?: string;
}

interface LivePairing {
  status: PairingStatus;
  agentId: string | null;
  lastPollMs: number | null;
  pollError: string | null;
}

const PAIRING_POLL_MS = 2_000;
const INITIAL_LIVE: LivePairing = { status: "pending", agentId: null, lastPollMs: null, pollError: null };
const localSession = (stationId: string): PairingSession => ({
  code: generatePairingCode(),
  stationId,
  expiresAtMs: Date.now() + PAIRING_CODE_TTL_MS,
  source: "local",
});

/**
 * Focused, single-purpose "Add a printer" flow:
 * lets the user name their bench/desk, picks the right OS automatically,
 * mints a real single-use pairing code for their active location, and watches it connect.
 */
export function PrinterSetupModal({
  open,
  onClose,
  location,
  printers,
  now,
  controlPlane,
  onOpenEmbedSetup,
}: {
  open: boolean;
  onClose: () => void;
  location: ActiveLocation;
  printers: PrinterRecord[];
  now: number;
  controlPlane?: Pick<ControlPlaneView, "status" | "recheck">;
  onOpenEmbedSetup?: () => void;
}) {
  const toast = useToast();
  const [method, setMethod] = useState<InstallMethod>(defaultMethod);
  const [benchName, setBenchName] = useState("Bench 1");
  const [pairing, setPairing] = useState<PairingSession | null>(null);
  const [minting, setMinting] = useState(false);
  const [live, setLive] = useState<LivePairing>(INITIAL_LIVE);

  const stationId = slugifyBench(benchName);
  const locId = location.location_id;
  const locHint = location.location_hint;

  const recheckRef = useRef(controlPlane?.recheck);
  recheckRef.current = controlPlane?.recheck;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const mintSeq = useRef(0);

  const mintCode = useCallback(
    async (targetStationId: string, silentFallback = false) => {
      const seq = ++mintSeq.current;
      setMinting(true);
      try {
        const res = await control.createPairingCode({
          location_id: locId,
          station_id: targetStationId,
          location_hint: locHint,
        });
        if (seq !== mintSeq.current) return;
        setPairing({
          code: res.code,
          stationId: targetStationId,
          expiresAtMs: res.expires_at_ms,
          source: "live",
          enrollCommand: res.enroll_command,
        });
        setLive(INITIAL_LIVE);
      } catch (err) {
        if (seq !== mintSeq.current) return;
        setPairing(localSession(targetStationId));
        setLive(INITIAL_LIVE);
        if (isControlOffline(err)) {
          void recheckRef.current?.();
        } else if (!silentFallback) {
          toastRef.current.error("Couldn't create a live pairing code", explainError(err));
        }
      } finally {
        if (seq === mintSeq.current) setMinting(false);
      }
    },
    [locId, locHint],
  );

  // Auto-mint once when opened (or when the user edits the bench name after a short pause).
  const initialMintDone = useRef(false);
  useEffect(() => {
    if (!open) {
      mintSeq.current++;
      initialMintDone.current = false;
      return;
    }
    if (!initialMintDone.current) {
      initialMintDone.current = true;
      setPairing(null);
      setLive(INITIAL_LIVE);
      void mintCode(stationId, true);
      return;
    }
    // Debounce re-minting when the user edits the bench/desk name.
    const timer = setTimeout(() => {
      void mintCode(stationId, true);
    }, 550);
    return () => clearTimeout(timer);
  }, [open, stationId, mintCode]);

  // Poll GET /v1/pairing-codes/:code every 2s until claimed or expired.
  const pairingCode = pairing?.code;
  const pairingSource = pairing?.source;
  const pairingStation = pairing?.stationId ?? stationId;
  useEffect(() => {
    if (!open || !pairingCode || pairingSource !== "live" || live.status !== "pending") return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await control.getPairingCode(pairingCode);
        if (cancelled) return;
        setLive({ status: res.status, agentId: res.claimed_agent_id ?? null, lastPollMs: Date.now(), pollError: null });
        if (res.status === "claimed") {
          toastRef.current.success(
            `Connected (${res.claimed_agent_id ?? "agent"})`,
            `Printers at ${stationLabel(pairingStation)} will appear on your Overview.`,
          );
        }
      } catch (err) {
        if (!cancelled) setLive((l) => ({ ...l, lastPollMs: Date.now(), pollError: explainError(err) }));
      }
    };
    void poll();
    const id = setInterval(() => void poll(), PAIRING_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [open, pairingCode, pairingSource, pairingStation, live.status]);

  const code = pairing?.code ?? "···-···";
  const isLive = pairing?.source === "live";
  const paired = isLive && live.status === "claimed";
  const remaining = pairing ? pairing.expiresAtMs - now : PAIRING_CODE_TTL_MS;
  const expired = !!pairing && !paired && (remaining <= 0 || (isLive && live.status === "expired"));

  const installOrigin = typeof window !== "undefined" ? window.location.origin : "https://spoolgrid-web.snehal-kumar.workers.dev";
  const installCmd = `curl -fsSL ${installOrigin}/install.sh | sh`;
  const target = { code, locationId: locId, stationId: pairingStation };
  const enrollCmd =
    isLive && pairing?.enrollCommand?.startsWith("spoolgrid-agent")
      ? pairing.enrollCommand
      : isLive
        ? controlEnrollCommand(code)
        : enrollCommand("cli", target);
  const cliPairAndRun = `${enrollCmd} &&\nspoolgrid-agent run`;
  const msiCmd = enrollCommand("windows_msi", target, isLive ? CONTROL_HTTP : undefined);
  const wssUrl = weblinkUrl(RELAY_WS, target);
  const localRepoCmd = [
    `./agent/target/debug/spoolgrid-agent enroll --pair ${code} --control ${CONTROL_HTTP} --config /tmp/spoolgrid.toml`,
    `./agent/target/debug/spoolgrid-agent run --config /tmp/spoolgrid.toml`,
  ].join("\n");

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add a printer"
      subtitle={`Connect a computer or Zebra printer to ${location.name}.`}
      className="max-w-[660px]"
      footer={
        <>
          {onOpenEmbedSetup ? (
            <button type="button" onClick={onOpenEmbedSetup} className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-ink">
              Building a SaaS? Embed this white-labeled
              <ArrowRight className="size-3.5" aria-hidden />
            </button>
          ) : (
            <span />
          )}
          <Button size="sm" variant={paired ? "primary" : "secondary"} onClick={onClose}>
            {paired ? "Done" : "Close"}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {/* Desk / bench name */}
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[200px] flex-1">
            <Label htmlFor="setup-bench-name">Desk or packing bench name</Label>
            <input
              id="setup-bench-name"
              placeholder="e.g. Snehal's Desk or Packing Bench 1"
              value={benchName}
              maxLength={48}
              onChange={(e) => setBenchName(e.target.value)}
              className={cx(inputClass, "mt-1")}
            />
          </div>
          <div className="pb-1.5 text-xs text-subtle">
            Saves as <Code>{stationId}</Code>
          </div>
        </div>

        {/* Platform selector */}
        <div role="radiogroup" aria-label="How this bench connects" className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          {METHODS.map((m) => {
            const active = m.id === method;
            return (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setMethod(m.id)}
                className={cx(
                  "flex flex-col rounded-lg border p-3 text-left transition-colors",
                  active ? "border-brand bg-brand-soft/60 shadow-[inset_0_0_0_1px_var(--color-brand)]" : "border-line bg-surface hover:border-line-strong hover:bg-tint/50",
                )}
              >
                <div className="flex items-center gap-2">
                  <span className={active ? "text-brand" : "text-muted"}>{m.icon}</span>
                  <span className="text-sm font-semibold text-ink">{m.label}</span>
                </div>
                <p className="mt-1 text-xs leading-snug text-muted">{m.blurb}</p>
              </button>
            );
          })}
        </div>

        {/* Step-by-step instructions tailored to the chosen platform */}
        {method === "cli" && (
          <div className="space-y-4">
            <StepBlock number={1} title="Install the agent" hint="Downloads the prebuilt macOS Apple Silicon binary (or builds from source on Linux / Intel)">
              <CommandBox value={installCmd} />
            </StepBlock>

            <StepBlock number={2} title="Pair and start it" hint="Auto-discovers local CUPS, USB, and TCP 9100 printers">
              <CommandBox value={cliPairAndRun} disabled={minting} />
              <Disclosure summary="Already have this repo cloned? Run the local binary" className="mt-2">
                <CommandBox value={localRepoCmd} disabled={minting} />
              </Disclosure>
            </StepBlock>
          </div>
        )}

        {method === "windows_msi" && (
          <div className="space-y-4">
            <StepBlock number={1} title="Install & pair silently (MSI or Intune)" hint="Run as Administrator or paste into Intune → Win32 app → Install command">
              <CommandBox value={msiCmd} disabled={minting} />
              <p className="mt-2 text-xs text-muted">Installs SpoolGrid Agent as a Windows service, claims the pairing code on first start, and auto-discovers USB, WinSpool, and network printers.</p>
              <Disclosure summary="Already installed? Pair from PowerShell" className="mt-2">
                <CommandBox value={enrollCmd} disabled={minting} />
              </Disclosure>
            </StepBlock>
          </div>
        )}

        {method === "zebra_weblink" && (
          <div className="space-y-4">
            <StepBlock number={1} title="Point WebLink Connection 1 at SpoolGrid" hint="No PC or driver needed — Link-OS printers connect directly and verify every print">
              <CommandBox label="WebLink URL" value={wssUrl} disabled={minting} />
              <Disclosure summary="Or send this Zebra SGD command over USB / TCP 9100" className="mt-2">
                <CommandBox value={weblinkSgdCommand(wssUrl)} disabled={minting} />
              </Disclosure>
            </StepBlock>
          </div>
        )}

        {/* Live pairing code & connection detector */}
        <div className={cx("rounded-lg border p-3.5", paired ? "border-ok/40 bg-ok-soft" : "border-line bg-tint")}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="num font-mono text-lg font-semibold tracking-[0.14em] text-ink" aria-label={`Pairing code ${code}`}>
                {minting && !pairing ? "···-···" : code}
              </span>
              <div className="text-xs text-muted">
                {minting ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Loader2 className="size-3.5 animate-spin" aria-hidden /> Generating live code…
                  </span>
                ) : paired ? (
                  <span className="font-medium text-ok-ink">Claimed · single use</span>
                ) : expired ? (
                  <span className="font-medium text-bad-ink">Code expired</span>
                ) : (
                  <>
                    Expires in <span className="num font-mono text-ink">{formatCountdown(remaining)}</span> · single use
                    {!isLive && <Badge className="ml-2">Offline preview</Badge>}
                  </>
                )}
              </div>
            </div>
            <div className="flex items-center gap-1">
              {pairing && <CopyButton value={pairing.code} label="Copy code" />}
              <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" aria-hidden />} disabled={minting} onClick={() => void mintCode(stationId, false)}>
                New code
              </Button>
            </div>
          </div>

          <div role="status" aria-live="polite" className="mt-2.5 flex items-center gap-2 border-t border-line/70 pt-2.5 text-xs">
            {paired ? (
              <>
                <CircleCheck className="size-4 shrink-0 text-ok-ink" aria-hidden />
                <span className="font-medium text-ok-ink">Connected to {live.agentId ?? "your bench"}</span>
                <span className="text-muted">· Scoped agent key synced to edge KV.</span>
              </>
            ) : expired ? (
              <span className="text-bad-ink">This code expired before a bench claimed it. Click “New code” to generate another.</span>
            ) : !isLive && pairing ? (
              <span className="text-muted">
                Control plane at <Code>{CONTROL_HTTP}</Code> isn't reachable right now — showing a preview code.
              </span>
            ) : (
              <>
                <span className="relative inline-flex size-2 shrink-0">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-brand opacity-50" />
                  <span className="relative inline-flex size-2 rounded-full bg-brand" />
                </span>
                <span className="text-ink">Waiting for {benchName.trim() || "your bench"} to connect…</span>
                <span className="num ml-auto font-mono text-2xs text-subtle">
                  {live.pollError ? <span className="text-warn-ink">retrying…</span> : "checking every 2s"}
                </span>
              </>
            )}
          </div>

          {paired && printers.length > 0 && (
            <ul className="mt-2.5 space-y-1 border-t border-ok/20 pt-2.5">
              {printers.slice(0, 4).map((p) => {
                const health = HEALTH_META[p.telemetry.status];
                return (
                  <li key={p.printer_id} className="flex items-center justify-between text-xs">
                    <span className="font-medium text-ink">
                      {printerDisplayName(p.name)} <span className="font-normal text-muted">· {stationLabel(p.station_id)}</span>
                    </span>
                    <Status tone={health.tone} className="text-xs">
                      {health.label}
                    </Status>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function StepBlock({ number, title, hint, children }: { number: number; title: string; hint?: string; children: ReactNode }) {
  return (
    <section>
      <div className="flex items-baseline gap-2.5">
        <span className="num flex size-5 shrink-0 items-center justify-center rounded-full bg-tint-strong text-2xs font-semibold text-ink">{number}</span>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-ink">{title}</h3>
          {hint && <p className="text-xs text-muted">{hint}</p>}
        </div>
      </div>
      <div className="mt-2 pl-7">{children}</div>
    </section>
  );
}

function CommandBox({ label, value, disabled }: { label?: string; value: string; disabled?: boolean }) {
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-tint">
      <div className="flex items-center justify-between gap-2 border-b border-line/70 bg-surface px-3 py-1">
        <span className="text-2xs font-medium text-muted">{label ?? "Terminal"}</span>
        <CopyButton value={value} />
      </div>
      <pre className={cx("overflow-x-auto whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-xs leading-5 text-ink", disabled && "opacity-50")}>{value}</pre>
    </div>
  );
}
