import { useState, type CSSProperties, type ReactNode } from "react";
import type { PrinterCapabilities, PrinterRecord, ScaleReading } from "@spoolgrid/protocol";
import { Check, ChevronLeft, ChevronRight, Monitor, Palette, Plus, Scale, ShieldAlert, ShieldCheck, Terminal, Wifi, X } from "lucide-react";
import { CONTROL_HTTP, RELAY_WS, STATION_ID, type ActiveLocation } from "../config";
import { TIER_META, documentName, protocolLabel, tierForCapabilities, transportLabel } from "../lib/format";
import {
  embedSnippet,
  enrollCommand,
  normalizeHex,
  readableTextOn,
  weblinkSgdCommand,
  weblinkUrl,
  type InstallMethod,
} from "../lib/setup";
import { SectionTitle } from "./TenantAdmin";
import { useToast } from "./Toaster";
import { Button, Card, Code, CopyButton, Label, Status, Tag, cx, inputClass } from "./ui";

const METHODS: Array<{ id: InstallMethod; title: string; blurb: string; icon: ReactNode; tag: string }> = [
  {
    id: "cli",
    title: "macOS / Linux CLI",
    blurb: "Single static binary, runs as a launchd / systemd service. Good for Raspberry Pi print servers and Mac benches.",
    icon: <Terminal className="size-4" aria-hidden />,
    tag: "Headless",
  },
  {
    id: "windows_msi",
    title: "Windows · Silent MSI / Intune",
    blurb: "One MSI with a pairing code baked into the command line. Push it to every packing-bench PC from Intune, SCCM or GPO.",
    icon: <Monitor className="size-4" aria-hidden />,
    tag: "Most 3PLs",
  },
  {
    id: "zebra_weblink",
    title: "Zero-PC · Zebra Link-OS WebLink",
    blurb: "The Zebra dials the relay itself over WSS. No PC, no driver, no agent. Supports device-verified ~HS readback.",
    icon: <Wifi className="size-4" aria-hidden />,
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

const ACCENTS = ["#4f46e5", "#0f766e", "#2563eb", "#d97706", "#18181b"];
const SAMPLE_CODE = "K7P-492";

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

function detectedFromFleet(printers: PrinterRecord[], scale: ScaleReading | null): DetectedDevice[] {
  if (printers.length === 0) return demoHardware();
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

const roleLabel = (role: string) => (role === "parcel_weight" ? "Parcel Weight" : documentName(role));

/** B2B2B white-label <PrinterSetup /> preview and React embed snippet for SaaS integrators. */
export function EmbedSetupSection({ activeLocation, printers, scale }: { activeLocation: ActiveLocation; printers: PrinterRecord[]; scale: ScaleReading | null }) {
  const toast = useToast();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [method, setMethod] = useState<InstallMethod>("windows_msi");
  const [brandName, setBrandName] = useState("Acme WMS");
  const [accentInput, setAccentInput] = useState("#4f46e5");
  const [poweredBy, setPoweredBy] = useState(true);
  const [devices, setDevices] = useState<DetectedDevice[]>(() => detectedFromFleet(printers, scale));

  const accent = normalizeHex(accentInput) ?? "#4f46e5";
  const onAccent = readableTextOn(accent);
  const brandStyle = { "--brand": accent, "--on-brand": onAccent } as CSSProperties;
  const primaryStyle: CSSProperties = { background: accent, color: onAccent };

  const target = { code: SAMPLE_CODE, locationId: activeLocation.location_id, stationId: STATION_ID };
  const wssUrl = weblinkUrl(RELAY_WS, target);
  const snippet = embedSnippet({
    brandName,
    accentColor: accent,
    locationId: activeLocation.location_id,
    methods: METHODS.map((m) => m.id),
    poweredBy,
  });

  const setRoles = (id: string, update: (roles: string[]) => string[]) =>
    setDevices((prev) => prev.map((d) => (d.id === id ? { ...d, roles: update(d.roles) } : d)));

  return (
    <div className="space-y-5" style={brandStyle}>
      <SectionTitle title="Embeddable printer setup">
        Drop <Code>&lt;PrinterSetup /&gt;</Code> straight into your WMS, ERP, or storefront admin so your customers connect printers under your brand — without ever seeing SpoolGrid API keys.
      </SectionTitle>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_280px]">
        {/* Interactive widget preview */}
        <section
          className="flex flex-col overflow-hidden rounded-xl border border-line-strong bg-surface shadow-[0_1px_2px_oklch(0.19_0.012_255/0.05)]"
          aria-label={`${brandName} embedded printer setup preview`}
        >
          <header className="flex items-center justify-between gap-3 border-b border-line bg-canvas px-4 py-3">
            <div className="flex items-center gap-2.5">
              <span className="flex size-7 items-center justify-center rounded-md text-xs font-semibold" style={{ background: accent, color: onAccent }}>
                {(brandName.trim()[0] ?? "A").toUpperCase()}
              </span>
              <div className="leading-tight">
                <div className="text-sm font-semibold text-ink">{brandName.trim() || "Your Brand"}</div>
                <div className="text-2xs text-muted">Connect a printer to your warehouse</div>
              </div>
            </div>
            <Stepper step={step} accent={accent} onAccent={onAccent} />
          </header>

          <div className="min-h-[330px] flex-1 p-5">
            {step === 1 && (
              <div>
                <Label>Step 1 · How will this bench connect?</Label>
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
                  {METHODS.map((m) => {
                    const active = m.id === method;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setMethod(m.id)}
                        className={cx(
                          "flex h-full flex-col rounded-lg border p-3.5 text-left transition-colors",
                          active ? "border-[var(--brand)] bg-tint/70 shadow-[inset_0_0_0_1px_var(--brand)]" : "border-line bg-surface hover:border-line-strong hover:bg-tint/40",
                        )}
                      >
                        <div className="flex items-center justify-between">
                          <span className={active ? "text-[var(--brand)]" : "text-muted"}>{m.icon}</span>
                          <Tag>{m.tag}</Tag>
                        </div>
                        <div className="mt-2.5 text-sm font-semibold text-ink">{m.title}</div>
                        <p className="mt-1 text-xs leading-relaxed text-muted">{m.blurb}</p>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {step === 2 && (
              <div className="space-y-4">
                <Label>Step 2 · Pair with a short-lived code</Label>
                <div className="flex flex-wrap items-center gap-4 rounded-lg border border-line bg-tint px-4 py-3">
                  <div className="num font-mono text-[26px] font-semibold tracking-[0.18em] text-ink">{SAMPLE_CODE}</div>
                  <div className="text-xs text-muted">
                    Expires in <span className="num font-mono text-ink">10:00</span> · single use
                    <div className="mt-0.5">
                      Binds to <Code>{activeLocation.location_id}</Code> / <Code>{STATION_ID}</Code>
                    </div>
                  </div>
                </div>
                {method === "zebra_weblink" ? (
                  <div className="space-y-3">
                    <SnippetBlock label="WebLink endpoint (Connection 1 URL)" value={wssUrl} />
                    <SnippetBlock label="Or send via Zebra SGD" value={weblinkSgdCommand(wssUrl)} />
                  </div>
                ) : (
                  <SnippetBlock
                    label={method === "windows_msi" ? "Silent MSI / Intune install command" : "Enroll command"}
                    value={enrollCommand(method, target, CONTROL_HTTP)}
                  />
                )}
                <div className="rounded-md border border-line bg-tint px-3 py-2">
                  <Status tone="info" className="text-xs">
                    Waiting for bench connection… (interactive preview)
                  </Status>
                </div>
              </div>
            )}

            {step === 3 && (
              <div>
                <div className="flex items-center justify-between">
                  <Label>Step 3 · Map detected hardware to roles</Label>
                  <span className="text-xs text-subtle">{printers.length > 0 ? "From your fleet" : "Sample devices"}</span>
                </div>
                <div className="mt-3 overflow-x-auto rounded-lg border border-line">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-line bg-tint text-2xs font-medium text-muted">
                      <tr>
                        <th className="px-3 py-2">Device</th>
                        <th className="px-3 py-2">Connection</th>
                        <th className="px-3 py-2">Assigned roles</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line bg-surface">
                      {devices.map((d) => (
                        <tr key={d.id} className="align-top">
                          <td className="px-3 py-2.5">
                            <div className="flex items-center gap-1.5 text-sm font-medium text-ink">
                              {d.kind === "scale" && <Scale className="size-3.5 text-subtle" aria-hidden />}
                              {d.name}
                            </div>
                            <div className="mt-0.5 font-mono text-2xs text-subtle">{d.model}</div>
                          </td>
                          <td className="px-3 py-2.5">
                            <div className="whitespace-nowrap font-mono text-xs text-muted">
                              {d.connection}
                              {d.dpi ? <span className="num"> · {d.dpi} DPI</span> : null}
                            </div>
                            {d.tier && (
                              <div className={cx("mt-1 flex items-center gap-1 text-2xs", d.tier === "device_verified" ? "text-ok-ink" : "text-warn-ink")} title={TIER_META[d.tier].hint}>
                                {d.tier === "device_verified" ? <ShieldCheck className="size-3.5" aria-hidden /> : <ShieldAlert className="size-3.5" aria-hidden />}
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
              </div>
            )}
          </div>

          <footer className="flex items-center justify-between border-t border-line bg-canvas px-4 py-3">
            <Button size="sm" variant="ghost" icon={<ChevronLeft className="size-3.5" aria-hidden />} disabled={step === 1} onClick={() => setStep((s) => (s > 1 ? ((s - 1) as 1 | 2) : s))}>
              Back
            </Button>
            <div className="flex items-center gap-3">
              {poweredBy && <span className="text-2xs text-subtle">Powered by SpoolGrid</span>}
              {step < 3 ? (
                <Button size="sm" variant="ghost" className="hover:opacity-90" style={primaryStyle} onClick={() => setStep((s) => (s < 3 ? ((s + 1) as 2 | 3) : s))}>
                  {step === 1 ? "Continue" : "Preview detection"}
                  <ChevronRight className="size-3.5" aria-hidden />
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="hover:opacity-90"
                  style={primaryStyle}
                  icon={<Check className="size-3.5" aria-hidden />}
                  onClick={() => {
                    toast.success("Preview complete", "In production, onPaired() fires as soon as your customer finishes.");
                    setStep(1);
                  }}
                >
                  Finish setup
                </Button>
              )}
            </div>
          </footer>
        </section>

        {/* Brand customization controls */}
        <aside className="space-y-4">
          <Card className="p-4">
            <Label className="flex items-center gap-1.5">
              <Palette className="size-3.5 text-subtle" aria-hidden /> Brand styling
            </Label>
            <label className="mt-3 block text-xs text-muted">
              Brand name
              <input value={brandName} maxLength={32} onChange={(e) => setBrandName(e.target.value)} className={cx(inputClass, "mt-1")} />
            </label>
            <div className="mt-3 text-xs text-muted">Accent colour</div>
            <div className="mt-1.5 flex items-center gap-1.5">
              {ACCENTS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`Accent ${c}`}
                  aria-pressed={accent === c}
                  onClick={() => setAccentInput(c)}
                  className={cx("size-6 rounded-full ring-2 ring-offset-2 ring-offset-surface", accent === c ? "ring-ink" : "ring-transparent")}
                  style={{ background: c }}
                />
              ))}
              <div className="ml-1 w-[82px] shrink-0">
                <input
                  aria-label="Custom accent hex"
                  value={accentInput}
                  onChange={(e) => setAccentInput(e.target.value)}
                  className={cx(inputClass, "h-7 px-2 font-mono text-2xs", !normalizeHex(accentInput) && "border-bad focus:border-bad")}
                />
              </div>
            </div>
            <label className="mt-3 flex cursor-pointer items-center justify-between text-xs text-muted">
              Show “Powered by SpoolGrid”
              <input type="checkbox" checked={poweredBy} onChange={(e) => setPoweredBy(e.target.checked)} className="accent-[var(--brand)]" />
            </label>
          </Card>

          <Card className="p-4">
            <div className="flex items-center justify-between">
              <Label>React snippet</Label>
              <CopyButton value={snippet} />
            </div>
            <pre className="mt-2 max-h-[240px] overflow-auto rounded-md border border-line bg-tint p-2.5 font-mono text-2xs leading-relaxed text-ink">{snippet}</pre>
            <p className="mt-2 text-2xs leading-relaxed text-muted">Mint a short-lived setup session on your backend so your SpoolGrid API key never reaches the browser.</p>
          </Card>
        </aside>
      </div>
    </div>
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
              className={cx("flex size-5 items-center justify-center rounded-full font-mono text-2xs font-semibold", !(done || current) && "border border-line-strong bg-surface text-subtle")}
              style={done || current ? { background: accent, color: onAccent } : undefined}
            >
              {done ? <Check className="size-3" aria-hidden /> : n}
            </span>
            <span className={cx("hidden text-xs sm:inline", current ? "font-medium text-ink" : "text-muted")}>{label}</span>
            {n < 3 && <span className="mx-0.5 h-px w-3 bg-line-strong" />}
          </li>
        );
      })}
    </ol>
  );
}

function SnippetBlock({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted">{label}</span>
        <CopyButton value={value} />
      </div>
      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-line bg-tint px-3 py-2 font-mono text-xs leading-5 text-ink">{value}</pre>
    </div>
  );
}

function RoleEditor({ roles, kind, onRemove, onAdd }: { roles: string[]; kind: "printer" | "scale"; onRemove: (role: string) => void; onAdd: (role: string) => void }) {
  const options = ROLE_CATALOG.filter((r) => (kind === "scale" ? r === "parcel_weight" : r !== "parcel_weight")).filter((r) => !roles.includes(r));
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {roles.length === 0 && <span className="text-xs text-warn-ink">Unassigned</span>}
      {roles.map((r) => (
        <span key={r} title={r} className="inline-flex h-6 items-center gap-1 rounded-md border border-line-strong bg-tint pl-2 pr-1 text-2xs font-medium text-ink">
          {roleLabel(r)}
          <button type="button" aria-label={`Remove ${roleLabel(r)}`} className="rounded p-0.5 text-subtle hover:bg-tint-strong hover:text-ink" onClick={() => onRemove(r)}>
            <X className="size-3" aria-hidden />
          </button>
        </span>
      ))}
      {options.length > 0 && (
        <label className="relative inline-flex h-6 cursor-pointer items-center gap-0.5 rounded-md border border-dashed border-line-strong px-2 text-2xs font-medium text-muted hover:border-ink hover:text-ink">
          <Plus className="size-3" aria-hidden />
          Add role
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
                {roleLabel(r)} ({r})
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
