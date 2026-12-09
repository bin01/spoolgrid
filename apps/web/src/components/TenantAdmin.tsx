import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { LocationHintSchema, type LocationHint, type PrinterRecord } from "@spoolgrid/protocol";
import { ArrowUpRight, Ban, Building2, CloudOff, CreditCard, KeyRound, Plus, Printer, RefreshCw, Scale, ShieldCheck, Zap } from "lucide-react";
import { CONTROL_HTTP } from "../config";
import type { ControlPlaneView } from "../hooks/useControlPlane";
import { describeError } from "../lib/api";
import {
  PLAN_CATALOG,
  control,
  demoOverview,
  isControlOffline,
  planPriceLabel,
  type ApiKeyRecord,
  type BillingCheckout,
  type Org,
  type OrgOverview,
  type Plan,
  type PlanTier,
} from "../lib/controlApi";
import { formatRelative } from "../lib/format";
import { useToast } from "./Toaster";
import { Button, Chip, CopyButton, Empty, Label, Panel, PanelHeader, Pill, cx } from "./ui";

const UPGRADE_TIERS: PlanTier[] = ["starter", "warehouse", "3pl", "integrator"];
const TIER_RANK: Record<PlanTier, number> = { free: 0, starter: 1, warehouse: 2, "3pl": 3, integrator: 4 };

const formatLimit = (n: number | null) => (n === null ? "Unlimited" : n.toLocaleString());

export function TenantAdmin({ controlPlane, printers, scaleCount, now }: { controlPlane: ControlPlaneView; printers: PrinterRecord[]; scaleCount: number; now: number }) {
  const toast = useToast();
  const [overview, setOverview] = useState<OrgOverview | null>(null);
  const [source, setSource] = useState<"live" | "demo">("demo");
  const [loading, setLoading] = useState(false);
  const live = source === "live";

  const load = useCallback(async () => {
    if (controlPlane.status === "offline") {
      setOverview(demoOverview());
      setSource("demo");
      return;
    }
    setLoading(true);
    try {
      setOverview(await control.getOrg());
      setSource("live");
    } catch (err) {
      setOverview(demoOverview());
      setSource("demo");
      if (isControlOffline(err)) void controlPlane.recheck();
      else toast.error("Failed to load org from the Control Plane", describeError(err));
    } finally {
      setLoading(false);
    }
  }, [controlPlane, toast]);

  useEffect(() => {
    if (controlPlane.status !== "checking") void load();
    // Reload when connectivity flips, not on every render of the view object.
  }, [controlPlane.status]);

  if (!overview) {
    return (
      <Panel>
        <Empty icon={<RefreshCw className="size-5 animate-spin" />} title="Connecting to the Control Plane…">
          Probing {CONTROL_HTTP}/health
        </Empty>
      </Panel>
    );
  }

  return (
    <div className="space-y-4">
      {!live && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-ink-600 bg-ink-900 px-4 py-3 text-xs text-fg-muted">
          <CloudOff className="size-4 text-fg-subtle" />
          <span>
            <span className="font-medium text-fg">Local Preview.</span> The Control Plane isn't reachable at <span className="font-mono text-fg">{CONTROL_HTTP}</span>, so this is a demo tenant and
            changes are disabled. Start it with <span className="font-mono text-fg">pnpm --filter @spoolgrid/control dev</span>.
          </span>
          <Button size="xs" variant="secondary" className="ml-auto" icon={<RefreshCw className="size-3" />} onClick={async () => (await controlPlane.recheck()) && load()}>
            Retry
          </Button>
        </div>
      )}
      <PlanStrip overview={overview} live={live} printers={printers} scaleCount={scaleCount} loading={loading} onRefresh={load} />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <SubOrgsPanel overview={overview} live={live} now={now} onChanged={load} />
        <ApiKeysPanel overview={overview} live={live} now={now} onChanged={load} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Plan & station usage
// ---------------------------------------------------------------------------

function Meter({ icon, label, used, limit, hint }: { icon: ReactNode; label: string; used: number; limit: number | null; hint?: string }) {
  const pct = limit === null || limit === 0 ? 0 : Math.min(100, (used / limit) * 100);
  const over = limit !== null && used > limit;
  const tone = over ? "bg-bad" : pct >= 80 ? "bg-warn" : "bg-ok";
  return (
    <div className="min-w-0">
      <div className="flex items-center justify-between gap-2">
        <Label className="flex items-center gap-1.5">
          {icon}
          {label}
        </Label>
        {hint && <span className="truncate text-[10.5px] text-fg-subtle">{hint}</span>}
      </div>
      <div className="mt-1.5 flex items-baseline gap-1 font-mono num">
        <span className={cx("text-[20px] font-semibold", over ? "text-bad" : "text-fg")}>{used.toLocaleString()}</span>
        <span className="text-[12px] text-fg-subtle">/ {formatLimit(limit)}</span>
      </div>
      <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-ink-700" role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={limit ?? undefined}>
        <div className={cx("h-full rounded-full transition-[width]", limit === null ? "bg-ok/40" : tone)} style={{ width: limit === null ? "100%" : `${pct}%` }} />
      </div>
    </div>
  );
}

function PlanStrip({
  overview,
  live,
  printers,
  scaleCount,
  loading,
  onRefresh,
}: {
  overview: OrgOverview;
  live: boolean;
  printers: PrinterRecord[];
  scaleCount: number;
  loading: boolean;
  onRefresh: () => Promise<void>;
}) {
  const toast = useToast();
  const [checkout, setCheckout] = useState<BillingCheckout | null>(null);
  const { org } = overview;
  const plans = useMemo(() => {
    const byTier = new Map<PlanTier, Plan>(PLAN_CATALOG.map((p) => [p.tier, p]));
    for (const p of overview.plans) byTier.set(p.tier, p);
    return byTier;
  }, [overview.plans]);
  const current = plans.get(org.plan_tier) ?? PLAN_CATALOG[0]!;
  const online = printers.filter((p) => p.telemetry.status !== "offline").length;

  const upgrade = async (tier: PlanTier) => {
    try {
      const base = `${window.location.origin}${window.location.pathname}#tenants`;
      const res = await control.createBillingCheckout({ plan_tier: tier, success_url: `${base}?checkout=success`, cancel_url: `${base}?checkout=cancelled` });
      setCheckout(res);
      if (res.mode === "stripe") {
        window.open(res.checkout_url, "_blank", "noopener,noreferrer");
        toast.success(`Stripe Checkout opened for ${res.plan.name}`, "Your plan updates when Stripe confirms the subscription.");
      } else {
        toast.info(`Test-mode checkout for ${res.plan.name}`, "STRIPE_SECRET_KEY isn't set on the Control Plane; no card is charged.");
      }
    } catch (err) {
      toast.error("Checkout failed", describeError(err));
    }
  };

  return (
    <Panel>
      <PanelHeader
        icon={<CreditCard className="size-4" />}
        title="Plan & station usage"
        subtitle={
          <>
            <span className="text-fg-muted">{org.name}</span> · <span className="font-mono">{org.org_id}</span>
          </>
        }
        actions={
          <>
            {live ? (
              <Pill tone="ok" dot>
                Live Control Plane
              </Pill>
            ) : (
              <Pill tone="neutral">Local Preview</Pill>
            )}
            <Button size="xs" variant="ghost" icon={<RefreshCw className={cx("size-3", loading && "animate-spin")} />} onClick={onRefresh} aria-label="Refresh org" />
          </>
        }
      />
      <div className="grid grid-cols-1 gap-5 p-4 md:grid-cols-[220px_repeat(3,minmax(0,1fr))]">
        <div className="rounded-md bg-ink-850 px-3 py-2.5 ring-1 ring-inset ring-ink-700">
          <Label>Current plan</Label>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-[20px] font-semibold tracking-[-0.01em] text-fg">{current.name}</span>
            <span className="font-mono text-[13px] text-fg-muted num">{planPriceLabel(current)}/mo</span>
          </div>
          <div className="mt-0.5 text-[11px] text-fg-subtle">{current.description ?? `${current.printer_limit} printers · ${current.scale_limit} scales`}</div>
        </div>
        <Meter icon={<Printer className="size-3" />} label="Active printers" used={printers.length} limit={org.printer_limit} hint={`${online} online`} />
        <Meter icon={<Scale className="size-3" />} label="Active scales" used={scaleCount} limit={org.scale_limit} />
        <div className="min-w-0">
          <Label className="flex items-center gap-1.5">
            <Zap className="size-3" /> Monthly prints
          </Label>
          <div className="mt-1.5 font-mono text-[20px] font-semibold text-fg num">{formatLimit(org.monthly_print_limit)}</div>
          <div className="mt-1 text-[10.5px] text-fg-subtle">included per month</div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-ink-700 px-4 py-3">
        <span className="mr-1 text-[11px] text-fg-subtle">Change plan</span>
        {UPGRADE_TIERS.map((tier) => {
          const plan = plans.get(tier)!;
          const isCurrent = tier === org.plan_tier;
          const isUpgrade = TIER_RANK[tier] > TIER_RANK[org.plan_tier];
          return (
            <Button
              key={tier}
              size="sm"
              variant={isCurrent ? "ghost" : isUpgrade ? "secondary" : "ghost"}
              disabled={isCurrent || !live}
              title={
                !live
                  ? "Control Plane offline"
                  : `${plan.printer_limit} printers · ${plan.scale_limit} scales · ${formatLimit(plan.monthly_print_limit)} prints/mo${plan.description ? ` · ${plan.description}` : ""}`
              }
              onClick={() => upgrade(tier)}
              icon={isCurrent ? <ShieldCheck className="size-3.5 text-ok" /> : isUpgrade ? <ArrowUpRight className="size-3.5" /> : undefined}
            >
              {plan.name} <span className="font-mono text-fg-subtle num">{planPriceLabel(plan)}</span>
              {isCurrent && <span className="text-[10.5px] text-ok">current</span>}
            </Button>
          );
        })}
        {checkout && (
          <a
            href={checkout.checkout_url}
            target="_blank"
            rel="noopener noreferrer"
            className="ml-auto inline-flex items-center gap-1 rounded-md bg-info-soft px-2.5 py-1 text-[11.5px] text-info ring-1 ring-inset ring-info/25 hover:bg-info/20"
          >
            {checkout.mode === "stripe" ? "Open Stripe Checkout" : "Open test-mode checkout preview"} · {checkout.plan.name}
            <ArrowUpRight className="size-3" />
          </a>
        )}
      </div>
    </Panel>
  );
}

// ---------------------------------------------------------------------------
// B2B2B customer sub-orgs
// ---------------------------------------------------------------------------

const inputCls = "h-8 w-full min-w-0 rounded-md border border-ink-600 bg-ink-950 px-2 text-[12.5px] text-fg outline-none placeholder:text-fg-faint focus:border-ink-500 disabled:opacity-50";

function SubOrgsPanel({ overview, live, now, onChanged }: { overview: OrgOverview; live: boolean; now: number; onChanged: () => Promise<void> }) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [tier, setTier] = useState<PlanTier>("starter");
  const [locationName, setLocationName] = useState("");
  const [hint, setHint] = useState<LocationHint>("enam");

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error("Give the customer warehouse a name");
      return;
    }
    try {
      const res = await control.createSubOrg({ name: trimmed, plan_tier: tier, location_name: locationName.trim() || undefined, location_hint: hint });
      toast.success(`Created ${res.org.name}`, `${res.org.org_id}${res.location ? ` · ${res.location.location_id} (${res.location.location_hint})` : ""}`);
      setName("");
      setLocationName("");
      await onChanged();
    } catch (err) {
      toast.error("Could not create sub-org", describeError(err));
    }
  };

  return (
    <Panel>
      <PanelHeader icon={<Building2 className="size-4" />} title="Customer sub-orgs" subtitle="B2B2B: each 3PL customer gets an isolated org, warehouse and keys" actions={<Chip>{overview.sub_orgs.length}</Chip>} />
      <form
        className="grid grid-cols-2 gap-2 border-b border-ink-700 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Label className="col-span-2">Create customer warehouse sub-org</Label>
        <input className={cx(inputCls, "col-span-2")} placeholder="Customer name, e.g. Acme Outdoor" value={name} onChange={(e) => setName(e.target.value)} disabled={!live} aria-label="Sub-org name" />
        <input className={inputCls} placeholder="Warehouse name (optional)" value={locationName} onChange={(e) => setLocationName(e.target.value)} disabled={!live} aria-label="Location name" />
        <div className="flex gap-2">
          <select className={inputCls} value={tier} onChange={(e) => setTier(e.target.value as PlanTier)} disabled={!live} aria-label="Plan tier">
            {PLAN_CATALOG.map((p) => (
              <option key={p.tier} value={p.tier}>
                {p.name} {planPriceLabel(p)}
              </option>
            ))}
          </select>
          <select className={cx(inputCls, "w-[84px] font-mono")} value={hint} onChange={(e) => setHint(e.target.value as LocationHint)} disabled={!live} aria-label="Location hint" title="Durable Object placement hint for the warehouse relay">
            {LocationHintSchema.options.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </div>
        <div className="col-span-2 flex justify-end">
          <Button type="button" size="sm" variant="secondary" icon={<Plus className="size-3.5" />} disabled={!live || !name.trim()} onClick={create}>
            Create Customer Warehouse Sub-Org
          </Button>
        </div>
      </form>
      {overview.sub_orgs.length === 0 ? (
        <Empty icon={<Building2 className="size-5" />} title="No customer sub-orgs yet">
          Create one per 3PL client so their benches, keys and billing stay isolated from yours.
        </Empty>
      ) : (
        <ul className="divide-y divide-ink-700">
          {overview.sub_orgs.map((o) => (
            <SubOrgRow key={o.org_id} org={o} now={now} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

function SubOrgRow({ org, now }: { org: Org; now: number }) {
  return (
    <li className="flex items-center gap-3 px-4 py-2.5">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-ink-750 text-[11px] font-semibold text-fg-muted ring-1 ring-inset ring-ink-600">{(org.name[0] ?? "?").toUpperCase()}</span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] text-fg">{org.name}</div>
        <div className="truncate font-mono text-[10.5px] text-fg-subtle">
          {org.org_id} · created {formatRelative(org.created_at_ms, now)}
        </div>
      </div>
      <span className="hidden font-mono text-[10.5px] text-fg-subtle sm:inline num">
        {org.printer_limit}P · {org.scale_limit}S
      </span>
      <Pill tone="info">{PLAN_CATALOG.find((p) => p.tier === org.plan_tier)?.name ?? org.plan_tier}</Pill>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Scoped API keys
// ---------------------------------------------------------------------------

function ApiKeysPanel({ overview, live, now, onChanged }: { overview: OrgOverview; live: boolean; now: number; onChanged: () => Promise<void> }) {
  const toast = useToast();
  const [label, setLabel] = useState("");
  const [targetOrg, setTargetOrg] = useState<string>("");
  const [viewOrg, setViewOrg] = useState<string>("");
  const [subKeys, setSubKeys] = useState<ApiKeyRecord[] | null>(null);
  const [secret, setSecret] = useState<{ value: string; label: string; orgId: string } | null>(null);
  const orgs = [overview.org, ...overview.sub_orgs];
  const orgName = (id: string) => orgs.find((o) => o.org_id === id)?.name ?? id;

  const refreshView = useCallback(
    async (orgId: string) => {
      if (!orgId || orgId === overview.org.org_id) {
        setSubKeys(null);
        return;
      }
      try {
        setSubKeys(await control.listApiKeys(orgId));
      } catch (err) {
        setSubKeys([]);
        toast.error("Could not list keys", describeError(err));
      }
    },
    [overview.org.org_id, toast],
  );

  useEffect(() => {
    if (live) void refreshView(viewOrg);
  }, [live, viewOrg, refreshView]);

  const keys = (subKeys ?? overview.api_keys).slice().sort((a, b) => Number(b.active) - Number(a.active) || b.created_at_ms - a.created_at_ms);

  const mint = async () => {
    const trimmed = label.trim();
    if (!trimmed) {
      toast.error("Label the key so you can recognise it later");
      return;
    }
    try {
      const res = await control.createApiKey({ label: trimmed, target_org_id: targetOrg || undefined });
      setSecret({ value: res.api_key, label: res.key.label, orgId: res.key.org_id });
      setLabel("");
      toast.success(`Minted ${res.key.key_prefix}…`, "Live on every relay edge now. Copy the secret: it won't be shown again.");
      await onChanged();
      await refreshView(viewOrg);
    } catch (err) {
      toast.error("Could not mint key", describeError(err));
    }
  };

  const revoke = async (key: ApiKeyRecord) => {
    try {
      await control.revokeApiKey(key.key_id);
      toast.success(`Revoked ${key.label}`, "Edge KV entry deleted: relays reject this key on the very next request.");
      if (secret && key.key_prefix && secret.value.startsWith(key.key_prefix)) setSecret(null);
      await onChanged();
      await refreshView(viewOrg);
    } catch (err) {
      toast.error("Revoke failed", describeError(err));
    }
  };

  return (
    <Panel>
      <PanelHeader
        icon={<KeyRound className="size-4" />}
        title="Scoped API keys"
        subtitle="sg_live_ keys · SHA-256 hashed at rest · revocation propagates to edge KV instantly"
        actions={
          overview.sub_orgs.length > 0 ? (
            <select
              aria-label="Show keys for org"
              value={viewOrg}
              onChange={(e) => setViewOrg(e.target.value)}
              disabled={!live}
              className="h-6 max-w-[160px] rounded-[5px] border border-ink-600 bg-ink-900 px-1.5 text-[11px] text-fg-muted outline-none"
            >
              <option value="">{overview.org.name}</option>
              {overview.sub_orgs.map((o) => (
                <option key={o.org_id} value={o.org_id}>
                  {o.name}
                </option>
              ))}
            </select>
          ) : (
            <Chip>{keys.filter((k) => k.active).length} active</Chip>
          )
        }
      />
      <form
        className="flex flex-wrap gap-2 border-b border-ink-700 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          void mint();
        }}
      >
        <input className={cx(inputCls, "min-w-[160px] flex-1")} placeholder="Key label, e.g. Shopify app (prod)" value={label} onChange={(e) => setLabel(e.target.value)} disabled={!live} aria-label="Key label" />
        <select className={cx(inputCls, "w-auto max-w-[180px]")} value={targetOrg} onChange={(e) => setTargetOrg(e.target.value)} disabled={!live} aria-label="Key org">
          <option value="">{overview.org.name} (you)</option>
          {overview.sub_orgs.map((o) => (
            <option key={o.org_id} value={o.org_id}>
              {o.name}
            </option>
          ))}
        </select>
        <Button type="button" size="md" variant="primary" icon={<KeyRound className="size-3.5" />} disabled={!live || !label.trim()} onClick={mint}>
          Mint live key
        </Button>
      </form>

      {secret && (
        <div className="border-b border-ok/30 bg-ok-soft px-4 py-3" role="alert">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-ok">Copy this key now. It is shown exactly once.</span>
            <Button size="xs" variant="ghost" onClick={() => setSecret(null)}>
              I've stored it
            </Button>
          </div>
          <div className="mt-2 flex items-center gap-2 rounded-md bg-ink-950 px-3 py-2 ring-1 ring-inset ring-ok/30">
            <code className="min-w-0 flex-1 break-all font-mono text-[12px] text-fg">{secret.value}</code>
            <CopyButton value={secret.value} label="Copy secret" />
          </div>
          <div className="mt-1.5 text-[11px] text-fg-subtle">
            {secret.label} · {orgName(secret.orgId)} · only the SHA-256 hash is stored
          </div>
        </div>
      )}

      {keys.length === 0 ? (
        <Empty icon={<KeyRound className="size-5" />} title="No API keys">
          Mint a key per integration so you can revoke one without breaking the others.
        </Empty>
      ) : (
        <ul className="divide-y divide-ink-700">
          {keys.map((k) => (
            <li key={k.key_id} className={cx("flex items-center gap-3 px-4 py-2.5", !k.active && "opacity-55")}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[13px] text-fg">{k.label}</span>
                  {k.active ? <Pill tone="ok">active</Pill> : <Pill tone="neutral">revoked</Pill>}
                </div>
                <div className="mt-0.5 truncate font-mono text-[10.5px] text-fg-subtle">
                  {k.key_prefix}… · {orgName(k.org_id)} · created {formatRelative(k.created_at_ms, now)}
                  {k.revoked_at_ms ? ` · revoked ${formatRelative(k.revoked_at_ms, now)}` : ""}
                </div>
              </div>
              {k.active && (
                <Button size="xs" variant="danger" icon={<Ban className="size-3" />} disabled={!live} title="Deletes the key's edge KV entry: relays reject it immediately" onClick={() => revoke(k)}>
                  Revoke
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
