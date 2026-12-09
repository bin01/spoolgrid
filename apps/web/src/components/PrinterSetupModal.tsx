import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import type { PrinterCapabilities, PrinterRecord, ScaleReading } from "@spoolgrid/protocol";
import { Check, ChevronLeft, ChevronRight, CircleCheck, CloudCog, Monitor, Palette, Plus, PlugZap, RefreshCw, Scale, ShieldAlert, ShieldCheck, Terminal, Wifi, X } from "lucide-react";
import { CONTROL_HTTP, LOCATION_HINT, LOCATION_ID, RELAY_WS, STATION_ID } from "../config";
import type { ControlPlaneView } from "../hooks/useControlPlane";
import { describeError } from "../lib/api";
import { control, controlEnrollCommand, isControlOffline, type PairingStatus } from "../lib/controlApi";
import { TIER_META, protocolLabel, tierForCapabilities, transportLabel } from "../lib/format";
import {
  PAIRING_CODE_TTL_MS,
  embedSnippet,
  enrollCommand,
  formatCountdown,
  generatePairingCode,
  normalizeHex,
  readableTextOn,
  weblinkSgdCommand,
  weblinkUrl,
  type InstallMethod,
} from "../lib/setup";
import { Dialog } from "./Dialog";
import { useToast } from "./Toaster";
import { Button, Chip, CopyButton, Label, Pill, cx } from "./ui";

const METHODS: Array<{ id: InstallMethod; title: string; blurb: string; icon: ReactNode; tag: string }> = [
  {
    id: "windows_msi",
    title: "Windows · Silent MSI / Intune",
    blurb: "One MSI with a pairing code baked into the command line. Push it to every packing-bench PC from Intune, SCCM or GPO.",
    icon: <Monitor className="size-4" />,
    tag: "Most 3PLs",
  },
  {
    id: "cli",
    title: "macOS / Linux CLI",
    blurb: "Single static binary, runs as a launchd / systemd service. Good for Raspberry Pi print servers and Mac benches.",
    icon: <Terminal className="size-4" />,
    tag: "Headless",
  },
  {
    id: "zebra_weblink",
    title: "Zero-PC · Zebra Link-OS WebLink",
    blurb: "The Zebra dials the relay itself over WSS. No PC, no driver, no agent. Supports device-verified ~HS readback.",
    icon: <Wifi className="size-4" />,
    tag: "No PC",
  },
];

const ROLE_CATALOG = [
  "shipping_label_4x6",
  "return_label_4x6",
  "compliance_label_4x6",
  "packing_slip_letter",
  "product_label_2x1",
  "parcel_weight",
] as const;

const ACCENTS = ["#3fb950", "#5aa7f0", "#7c5cff", "#f07c3c", "#e6e8eb"];

interface DetectedDevice {
  id: string;
  kind: "printer" | "scale";
  name: string;
  model: string;
  connection: string;
  dpi?: number;
  tier?: ReturnType<typeof tierForCapabilities>;
  roles: string[];
}

const DEMO_CAPS: Record<string, PrinterCapabilities> = {
  zebra: { protocol: "zpl", transport: "tcp_9100", dpi: 300, media_width_mm: 101.6, media_height_mm: 152.4, supports_device_verification: true },
  rollo: { protocol: "raster_thermal", transport: "winspool", dpi: 203, media_width_mm: 101.6, media_height_mm: 152.4, supports_device_verification: false },
  brother: { protocol: "pdf_laser", transport: "cups_ipp", dpi: 600, media_width_mm: 215.9, media_height_mm: 279.4, supports_device_verification: true },
};

function demoHardware(): DetectedDevice[] {
  const printer = (id: string, name: string, model: string, caps: PrinterCapabilities, roles: string[]): DetectedDevice => ({
    id,
    kind: "printer",
    name,
    model,
    connection: `${protocolLabel(caps.protocol)} · ${transportLabel(caps.transport)}`,
    dpi: caps.dpi,
    tier: tierForCapabilities(caps),
    roles,
  });
  return [
    printer("usb_zebra_zd421", "Zebra ZD421", "ZD421-300 · S/N D7J21xxxx", DEMO_CAPS.zebra!, ["shipping_label_4x6"]),
    printer("usb_rollo_x1038", "Rollo X1038", "X1038 · USB", DEMO_CAPS.rollo!, ["return_label_4x6"]),
    printer("ipp_brother_l6200", "Brother HL-L6200DW", "HL-L6200DW · ipp://10.0.4.21", DEMO_CAPS.brother!, ["packing_slip_letter"]),
    { id: "hid_dymo_m25", kind: "scale", name: "Dymo M25 Scale", model: "M25 · USB HID", connection: "USB HID · 25 lb", roles: ["parcel_weight"] },
  ];
}

interface PairingSession {
  code: string;
  expiresAtMs: number;
  /** `live` = registered on the Control Plane (claimable by `spoolgrid-agent enroll --pair`); `local` = browser-only preview. */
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
const localSession = (): PairingSession => ({ code: generatePairingCode(), expiresAtMs: Date.now() + PAIRING_CODE_TTL_MS, source: "local" });

function detectedFromFleet(printers: PrinterRecord[], scale: ScaleReading | null): DetectedDevice[] {
  const devices: DetectedDevice[] = printers.map((p) => ({
    id: p.printer_id,
    kind: "printer",
    name: p.name,
    model: p.model,
    connection: `${protocolLabel(p.capabilities.protocol)} · ${transportLabel(p.capabilities.transport)}`,
    dpi: p.capabilities.dpi,
    tier: tierForCapabilities(p.capabilities),
    roles: [...p.roles],
  }));
  devices.push(
    scale
      ? { id: scale.scale_id, kind: "scale", name: `${scale.model} Scale`, model: `${scale.model} · USB HID`, connection: "USB HID", roles: ["parcel_weight"] }
      : demoHardware()[3]!,
  );
  return devices;
}

export function PrinterSetupModal({
  open,
  onClose,
  printers,
  scale,
  now,
  controlPlane,
}: {
  open: boolean;
  onClose: () => void;
  printers: PrinterRecord[];
  scale: ScaleReading | null;
  now: number;
  /** Control Plane reachability; enables live pairing codes. */
  controlPlane?: Pick<ControlPlaneView, "status" | "recheck">;
}) {
  const toast = useToast();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [method, setMethod] = useState<InstallMethod>("windows_msi");
  const [pairing, setPairing] = useState<PairingSession>(localSession);
  const [live, setLive] = useState<LivePairing>(INITIAL_LIVE);
  const [brandName, setBrandName] = useState("Acme WMS");
  const [accentInput, setAccentInput] = useState("#7c5cff");
  const [poweredBy, setPoweredBy] = useState(true);
  const [devices, setDevices] = useState<DetectedDevice[]>([]);

  const accent = normalizeHex(accentInput) ?? "#7c5cff";
  const onAccent = readableTextOn(accent);
  const liveFleet = printers.length > 0;

  // Fresh session every time the modal opens.
  useEffect(() => {
    if (!open) return;
    setStep(1);
    setPairing(localSession());
    setLive(INITIAL_LIVE);
  }, [open]);

  // Live codes: poll GET /v1/pairing-codes/:code every 2 s until the agent claims it (or it expires).
  useEffect(() => {
    if (!open || pairing.source !== "live" || live.status !== "pending") return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await control.getPairingCode(pairing.code);
        if (cancelled) return;
        setLive({ status: res.status, agentId: res.claimed_agent_id ?? null, lastPollMs: Date.now(), pollError: null });
        if (res.status === "claimed") toast.success(`Paired with ${res.claimed_agent_id ?? "agent"}!`, `${pairing.code} claimed · ${LOCATION_ID} / ${STATION_ID}`);
      } catch (err) {
        if (!cancelled) setLive((l) => ({ ...l, lastPollMs: Date.now(), pollError: describeError(err) }));
      }
    };
    void poll();
    const id = setInterval(() => void poll(), PAIRING_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [open, pairing.source, pairing.code, live.status, toast]);

  const generateLiveCode = async () => {
    try {
      const res = await control.createPairingCode({ location_id: LOCATION_ID, station_id: STATION_ID, location_hint: LOCATION_HINT });
      setPairing({ code: res.code, expiresAtMs: res.expires_at_ms, source: "live", enrollCommand: res.enroll_command });
      setLive(INITIAL_LIVE);
      toast.success(`Live pairing code ${res.code}`, "Registered on the Control Plane · single use · 10 min");
    } catch (err) {
      setPairing(localSession());
      setLive(INITIAL_LIVE);
      if (isControlOffline(err)) {
        toast.info("Control Plane offline: using a local preview code", `Start workers/control (${CONTROL_HTTP}) for live pairing.`);
        void controlPlane?.recheck();
      } else {
        toast.error("Could not create a live pairing code", describeError(err));
      }
    }
  };

  const newCode = () => {
    if (pairing.source === "live") return generateLiveCode();
    setPairing(localSession());
    setLive(INITIAL_LIVE);
  };

  useEffect(() => {
    if (open && step === 3) setDevices(liveFleet ? detectedFromFleet(printers, scale) : demoHardware());
    // Deliberately keyed on step only: re-detect when entering step 3, not on every telemetry tick
    // (that would wipe the operator's role edits).
  }, [open, step]);

  const isLive = pairing.source === "live";
  const paired = isLive && live.status === "claimed";
  const remaining = pairing.expiresAtMs - now;
  const expired = !paired && (remaining <= 0 || (isLive && live.status === "expired"));
  const controlOnline = controlPlane?.status === "online";
  const liveEnroll = pairing.enrollCommand?.startsWith("spoolgrid-agent") ? pairing.enrollCommand : controlEnrollCommand(pairing.code);
  const target = { code: pairing.code, locationId: LOCATION_ID, stationId: STATION_ID };
  const wssUrl = weblinkUrl(RELAY_WS, target);

  const brandStyle = { "--brand": accent, "--on-brand": onAccent } as CSSProperties;
  // Inline style beats the Button variant's own background/text classes.
  const primaryStyle: CSSProperties = { background: accent, color: onAccent };

  const setRoles = (id: string, update: (roles: string[]) => string[]) => setDevices((prev) => prev.map((d) => (d.id === id ? { ...d, roles: update(d.roles) } : d)));

  return (
    <Dialog
      open={open}
      onClose={onClose}
      icon={<PlugZap className="size-4" />}
      title="Connect Printer · White-Label Setup"
      subtitle="Preview of the embeddable <PrinterSetup /> flow SaaS integrators drop into their own product"
      className="max-w-[1080px]"
      style={brandStyle}
      footer={
        <>
          <span className="text-[11px] text-fg-subtle">
            {isLive
              ? `Live: ${pairing.code} is registered on the Control Plane (${CONTROL_HTTP}) and can be claimed once by spoolgrid-agent.`
              : "Local preview: this code was generated in your browser and is not registered. Use “Generate Live Pairing Code” with workers/control running."}
          </span>
          <Button size="sm" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        {/* ---------------- Embedded widget preview ---------------- */}
        <section className="overflow-hidden rounded-xl border border-ink-600 bg-ink-850" aria-label={`${brandName} printer setup preview`}>
          <header className="flex items-center justify-between gap-3 border-b border-ink-700 px-4 py-3">
            <div className="flex items-center gap-2.5">
              <span className="flex size-7 items-center justify-center rounded-md text-[12px] font-bold" style={{ background: accent, color: onAccent }}>
                {(brandName.trim()[0] ?? "A").toUpperCase()}
              </span>
              <div className="leading-tight">
                <div className="text-[13px] font-semibold text-fg">{brandName.trim() || "Your Brand"}</div>
                <div className="text-[11px] text-fg-subtle">Connect a printer to your warehouse</div>
              </div>
            </div>
            <Stepper step={step} accent={accent} onAccent={onAccent} />
          </header>

          <div className="min-h-[360px] p-4">
            {step === 1 && (
              <div>
                <Label>Step 1 · How will this bench connect?</Label>
                <div className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-3">
                  {METHODS.map((m) => {
                    const active = m.id === method;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setMethod(m.id)}
                        className={cx(
                          "flex h-full flex-col rounded-lg border p-3 text-left transition-colors",
                          active ? "border-[var(--brand)] bg-ink-800" : "border-ink-700 bg-ink-900 hover:border-ink-500",
                        )}
                      >
                        <div className="flex items-center justify-between">
                          <span className={active ? "text-[var(--brand)]" : "text-fg-subtle"}>{m.icon}</span>
                          <Chip>{m.tag}</Chip>
                        </div>
                        <div className="mt-2.5 text-[13px] font-medium text-fg">{m.title}</div>
                        <p className="mt-1 text-xs leading-relaxed text-fg-subtle">{m.blurb}</p>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {step === 2 && (
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label>Step 2 · Pair with this code</Label>
                  <div className="flex items-center gap-2">
                    {isLive ? (
                      <Pill tone="ok" dot pulse={!paired} title={`Registered on ${CONTROL_HTTP}; claimable by spoolgrid-agent`}>
                        Live Control Plane
                      </Pill>
                    ) : (
                      <Pill tone="neutral" title={controlOnline ? "Browser-generated preview code; not registered anywhere" : `Control Plane not reachable at ${CONTROL_HTTP}`}>
                        Local Preview
                      </Pill>
                    )}
                    <Button
                      size="xs"
                      variant={isLive ? "ghost" : "secondary"}
                      icon={<CloudCog className="size-3" />}
                      onClick={generateLiveCode}
                      title={controlOnline ? `POST ${CONTROL_HTTP}/v1/pairing-codes` : `Control Plane looks offline (${CONTROL_HTTP}); falls back to a local preview code`}
                    >
                      {isLive ? "Regenerate live code" : "Generate Live Pairing Code"}
                    </Button>
                  </div>
                </div>
                <div className={cx("mt-3 flex flex-wrap items-center gap-4 rounded-lg border bg-ink-900 px-4 py-3", paired ? "border-ok/50" : "border-ink-700")}>
                  <div className="font-mono text-[30px] font-semibold tracking-[0.18em] text-fg num" aria-label={`Pairing code ${pairing.code.split("").join(" ")}`}>
                    {pairing.code}
                  </div>
                  <div className="text-xs text-fg-subtle">
                    {paired ? (
                      <span className="text-ok">Claimed · single use</span>
                    ) : expired ? (
                      <span className="text-bad">Expired. Generate a new code.</span>
                    ) : (
                      <>
                        Expires in <span className="font-mono text-fg-muted num">{formatCountdown(remaining)}</span> · single use
                      </>
                    )}
                    <div className="mt-0.5">
                      Binds to <span className="font-mono text-fg-muted">{LOCATION_ID}</span> / <span className="font-mono text-fg-muted">{STATION_ID}</span>
                    </div>
                  </div>
                  <div className="ml-auto flex items-center gap-1">
                    <CopyButton value={pairing.code} label="Copy code" />
                    <Button size="xs" variant="ghost" icon={<RefreshCw className="size-3" />} onClick={newCode}>
                      New code
                    </Button>
                  </div>
                </div>

                {method === "zebra_weblink" ? (
                  <div className="mt-4 space-y-3">
                    <CommandBlock label="WebLink endpoint (Connection 1 URL)" value={wssUrl} />
                    <CommandBlock label="Or send this Zebra SGD command over USB / TCP 9100" value={weblinkSgdCommand(wssUrl)} />
                    <p className="text-xs leading-relaxed text-fg-subtle">
                      Link-OS printers (ZD421, ZT411, ZQ630…) reconnect on their own after power loss. Status comes back over the same socket, so these benches are <span className="text-ok">device verified</span> with no PC.
                    </p>
                  </div>
                ) : (
                  <div className="mt-4 space-y-3">
                    {isLive && method === "cli" ? (
                      <CommandBlock label="Enroll the agent (claims the code on the Control Plane)" value={liveEnroll} />
                    ) : (
                      <CommandBlock
                        label={method === "windows_msi" ? "Silent install (run as admin, or paste into Intune → Win32 app → Install command)" : "Enroll the agent"}
                        value={enrollCommand(method, target, isLive ? CONTROL_HTTP : undefined)}
                      />
                    )}
                    {isLive && method === "windows_msi" && <CommandBlock label="Or enroll an existing install from an elevated shell" value={liveEnroll} />}
                    <p className="text-xs leading-relaxed text-fg-subtle">
                      {method === "windows_msi"
                        ? "The MSI installs SpoolGrid Agent as a Windows service, enrolls with the pairing code on first start, then finds USB, WinSpool and network printers on its own."
                        : "Runs as a launchd / systemd service. Finds CUPS / IPP queues, raw TCP 9100 Zebras and USB HID scales."}
                    </p>
                  </div>
                )}

                {isLive ? (
                  <div
                    role="status"
                    aria-live="polite"
                    className={cx("mt-4 flex items-center gap-2 rounded-md px-3 py-2 text-xs", paired ? "bg-ok-soft text-ok ring-1 ring-inset ring-ok/30" : "bg-ink-900 text-fg-muted")}
                  >
                    {paired ? (
                      <>
                        <CircleCheck className="size-4" />
                        <span className="font-semibold">Paired with {live.agentId ?? "agent"}!</span>
                        <span className="text-ok/80">Agent key minted and pushed to edge KV.</span>
                      </>
                    ) : expired ? (
                      <span className="text-bad">Code expired before an agent claimed it.</span>
                    ) : (
                      <>
                        <span className="relative inline-flex size-2">
                          <span className="absolute inline-flex size-full animate-ping rounded-full opacity-60" style={{ background: accent }} />
                          <span className="relative inline-flex size-2 rounded-full" style={{ background: accent }} />
                        </span>
                        Waiting for spoolgrid-agent…
                        <span className="ml-auto font-mono text-[10.5px] text-fg-subtle">
                          {live.pollError ? <span className="text-warn">poll failed: {live.pollError}</span> : live.lastPollMs ? `polled ${Math.max(0, Math.round((now - live.lastPollMs) / 1000))}s ago · every 2s` : "polling…"}
                        </span>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="mt-4 flex items-center gap-2 rounded-md bg-ink-900 px-3 py-2 text-xs text-fg-muted">
                    <span className="relative inline-flex size-2">
                      <span className="absolute inline-flex size-full animate-ping rounded-full opacity-60" style={{ background: accent }} />
                      <span className="relative inline-flex size-2 rounded-full" style={{ background: accent }} />
                    </span>
                    {liveFleet ? `Agent handshake received: ${printers.length} printer(s) reported.` : "Waiting for the agent handshake…"}
                  </div>
                )}
              </div>
            )}

            {step === 3 && (
              <div>
                <div className="flex items-center justify-between">
                  <Label>Step 3 · Map detected hardware to roles</Label>
                  <span className="text-[11px] text-fg-subtle">{liveFleet ? "From your live fleet" : "Demo detection"}</span>
                </div>
                <div className="mt-3 overflow-x-auto rounded-lg border border-ink-700">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-ink-900 text-[10.5px] uppercase tracking-[0.08em] text-fg-subtle">
                      <tr>
                        <th className="px-3 py-2 font-medium">Device</th>
                        <th className="px-3 py-2 font-medium">Connection</th>
                        <th className="px-3 py-2 font-medium">Roles</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-ink-700">
                      {devices.map((d) => (
                        <tr key={d.id} className="align-top">
                          <td className="px-3 py-2.5">
                            <div className="flex items-center gap-1.5 font-medium text-fg">
                              {d.kind === "scale" && <Scale className="size-3.5 text-fg-subtle" />}
                              {d.name}
                            </div>
                            <div className="mt-0.5 font-mono text-[10.5px] text-fg-subtle">{d.model}</div>
                          </td>
                          <td className="px-3 py-2.5">
                            <div className="whitespace-nowrap font-mono text-[11px] text-fg-muted">
                              {d.connection}
                              {d.dpi ? <span className="num"> · {d.dpi} DPI</span> : null}
                            </div>
                            {d.tier && (
                              <div className={cx("mt-1 flex items-center gap-1 text-[11px]", d.tier === "device_verified" ? "text-ok" : "text-warn")} title={TIER_META[d.tier].hint}>
                                {d.tier === "device_verified" ? <ShieldCheck className="size-3" /> : <ShieldAlert className="size-3" />}
                                {TIER_META[d.tier].label}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2.5">
                            <RoleEditor
                              roles={d.roles}
                              kind={d.kind}
                              onRemove={(r) => setRoles(d.id, (roles) => roles.filter((x) => x !== r))}
                              onAdd={(r) => setRoles(d.id, (roles) => (roles.includes(r) ? roles : [...roles, r]))}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="mt-2.5 text-[11px] leading-relaxed text-fg-subtle">
                  Your app prints to <span className="font-mono text-fg-muted">role: "shipping_label_4x6"</span>, never to a printer name. Swap hardware on the bench without changing any code.
                </p>
              </div>
            )}
          </div>

          <footer className="flex items-center justify-between border-t border-ink-700 px-4 py-3">
            <Button size="sm" variant="ghost" icon={<ChevronLeft className="size-3.5" />} disabled={step === 1} onClick={() => setStep((s) => (s > 1 ? ((s - 1) as 1 | 2) : s))}>
              Back
            </Button>
            <div className="flex items-center gap-3">
              {poweredBy && <span className="text-[10.5px] text-fg-faint">Powered by SpoolGrid</span>}
              {step < 3 ? (
                <Button size="sm" variant="ghost" className="hover:opacity-90" style={primaryStyle} disabled={step === 2 && expired} onClick={() => setStep((s) => (s < 3 ? ((s + 1) as 2 | 3) : s))}>
                  {step === 1 ? "Continue" : "I've run it: detect hardware"}
                  <ChevronRight className="size-3.5" />
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="hover:opacity-90"
                  style={primaryStyle}
                  icon={<Check className="size-3.5" />}
                  onClick={() => {
                    toast.success("Role mapping saved (preview)", `${devices.length} device(s) mapped. Nothing was changed on the relay.`);
                    onClose();
                  }}
                >
                  Finish setup
                </Button>
              )}
            </div>
          </footer>
        </section>

        {/* ---------------- White-label controls ---------------- */}
        <aside className="space-y-4">
          <div className="rounded-lg border border-ink-700 bg-ink-850 p-3">
            <Label className="flex items-center gap-1.5">
              <Palette className="size-3.5" /> White-label
            </Label>
            <label className="mt-3 block text-[11.5px] text-fg-muted">
              Brand name
              <input
                value={brandName}
                maxLength={32}
                onChange={(e) => setBrandName(e.target.value)}
                className="mt-1 h-8 w-full rounded-md border border-ink-600 bg-ink-900 px-2 text-[13px] text-fg outline-none focus:border-ink-500"
              />
            </label>
            <div className="mt-3 text-[11.5px] text-fg-muted">Accent colour</div>
            <div className="mt-1.5 flex items-center gap-1.5">
              {ACCENTS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`Accent ${c}`}
                  aria-pressed={accent === c}
                  onClick={() => setAccentInput(c)}
                  className={cx("size-6 rounded-full ring-2 ring-offset-2 ring-offset-ink-850", accent === c ? "ring-fg" : "ring-transparent")}
                  style={{ background: c }}
                />
              ))}
              <input
                aria-label="Custom accent hex"
                value={accentInput}
                onChange={(e) => setAccentInput(e.target.value)}
                className={cx("ml-1 h-7 w-[84px] rounded-md border bg-ink-900 px-2 font-mono text-[11px] text-fg outline-none", normalizeHex(accentInput) ? "border-ink-600" : "border-bad/60")}
              />
            </div>
            <label className="mt-3 flex cursor-pointer items-center justify-between text-[11.5px] text-fg-muted">
              Show "Powered by SpoolGrid"
              <input type="checkbox" checked={poweredBy} onChange={(e) => setPoweredBy(e.target.checked)} className="accent-[var(--brand)]" />
            </label>
          </div>

          <div className="rounded-lg border border-ink-700 bg-ink-850 p-3">
            <div className="flex items-center justify-between">
              <Label>Embed it</Label>
              <CopyButton value={embedSnippet({ brandName, accentColor: accent, locationId: LOCATION_ID, methods: METHODS.map((m) => m.id), poweredBy })} />
            </div>
            <pre className="mt-2 max-h-[220px] overflow-auto rounded bg-ink-950 p-2.5 font-mono text-[10.5px] leading-relaxed text-fg-muted">
              {embedSnippet({ brandName, accentColor: accent, locationId: LOCATION_ID, methods: METHODS.map((m) => m.id), poweredBy })}
            </pre>
            <p className="mt-2 text-[11px] leading-relaxed text-fg-subtle">Mint a short-lived setup session on your backend. Your SpoolGrid API key never reaches the browser.</p>
          </div>
        </aside>
      </div>
    </Dialog>
  );
}

function Stepper({ step, accent, onAccent }: { step: 1 | 2 | 3; accent: string; onAccent: string }) {
  const labels = ["Install", "Pair", "Map roles"];
  return (
    <ol className="flex items-center gap-1.5" aria-label="Setup progress">
      {labels.map((label, i) => {
        const n = (i + 1) as 1 | 2 | 3;
        const done = n < step;
        const current = n === step;
        return (
          <li key={label} className="flex items-center gap-1.5" aria-current={current ? "step" : undefined}>
            <span
              className={cx("flex size-5 items-center justify-center rounded-full font-mono text-[10px] font-semibold", !(done || current) && "bg-ink-750 text-fg-subtle ring-1 ring-inset ring-ink-600")}
              style={done || current ? { background: accent, color: onAccent } : undefined}
            >
              {done ? <Check className="size-3" /> : n}
            </span>
            <span className={cx("hidden text-[11px] sm:inline", current ? "text-fg" : "text-fg-subtle")}>{label}</span>
            {n < 3 && <span className="mx-0.5 h-px w-3 bg-ink-600" />}
          </li>
        );
      })}
    </ol>
  );
}

function CommandBlock({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-[11px] text-fg-subtle">{label}</span>
        <CopyButton value={value} />
      </div>
      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-ink-700 bg-ink-950 px-3 py-2 font-mono text-[11.5px] leading-relaxed text-fg">{value}</pre>
    </div>
  );
}

function RoleEditor({ roles, kind, onRemove, onAdd }: { roles: string[]; kind: "printer" | "scale"; onRemove: (role: string) => void; onAdd: (role: string) => void }) {
  const options = ROLE_CATALOG.filter((r) => (kind === "scale" ? r === "parcel_weight" : r !== "parcel_weight")).filter((r) => !roles.includes(r));
  return (
    <div className="flex flex-wrap items-center gap-1">
      {roles.length === 0 && <span className="text-[11px] text-warn">Unassigned</span>}
      {roles.map((r) => (
        <span key={r} className="inline-flex h-6 items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--brand)_14%,transparent)] pl-1.5 pr-0.5 font-mono text-[10.5px] text-fg ring-1 ring-inset ring-[color-mix(in_srgb,var(--brand)_45%,transparent)]">
          {r}
          <button type="button" aria-label={`Remove ${r}`} className="rounded p-0.5 text-fg-subtle hover:text-fg" onClick={() => onRemove(r)}>
            <X className="size-3" />
          </button>
        </span>
      ))}
      {options.length > 0 && (
        <label className="relative inline-flex h-6 items-center gap-0.5 rounded-[5px] border border-dashed border-ink-600 px-1.5 text-[10.5px] text-fg-subtle hover:text-fg">
          <Plus className="size-3" />
          role
          <select
            aria-label="Add role"
            value=""
            onChange={(e) => {
              if (e.target.value) onAdd(e.target.value);
            }}
            className="absolute inset-0 cursor-pointer opacity-0"
          >
            <option value="">Add role…</option>
            {options.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
