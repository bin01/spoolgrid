import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { LocationHintSchema, type LocationHint, type PrinterRecord } from "@spoolgrid/protocol";
import { ArrowUpRight } from "lucide-react";
import { CONTROL_HTTP } from "../config";
import type { ControlPlaneView } from "../hooks/useControlPlane";
import { useOptimisticCollection } from "../hooks/useOptimisticCollection";
import { explainError } from "../lib/api";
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
import { isOptimisticId, newOptimisticId } from "../lib/optimistic";
import { useToast } from "./Toaster";
import { Badge, Button, Card, Code, CopyButton, Empty, Label, ProgressHairline, cx, inputClass } from "./ui";

const UPGRADE_TIERS: PlanTier[] = ["starter", "warehouse", "3pl", "integrator"];
const TIER_RANK: Record<PlanTier, number> = { free: 0, starter: 1, warehouse: 2, "3pl": 3, integrator: 4 };

const REGION_LABEL: Record<LocationHint, string> = {
  wnam: "Western North America",
  enam: "Eastern North America",
  sam: "South America",
  weur: "Western Europe",
  eeur: "Eastern Europe",
  apac: "Asia-Pacific",
  oc: "Oceania",
  afr: "Africa",
  me: "Middle East",
};

const formatLimit = (n: number | null) => (n === null ? "Unlimited" : n.toLocaleString());
const orgId = (o: Org) => o.org_id;
const keyId = (k: ApiKeyRecord) => k.key_id;

// ---------------------------------------------------------------------------
// Account data shared by every Developers section
// ---------------------------------------------------------------------------

export interface OrgData {
  overview: OrgOverview | null;
  /** False when the control plane is unreachable and this is labelled preview data. */
  live: boolean;
  loading: boolean;
  reload: () => Promise<void>;
  /** Write a confirmed server result into the local copy (pairs with an optimistic `settle()`). */
  update: (fn: (overview: OrgOverview) => OrgOverview) => void;
}

export function useOrgOverview(controlPlane: ControlPlaneView): OrgData {
  const toast = useToast();
  const { status, recheck } = controlPlane;
  const [overview, setOverview] = useState<OrgOverview | null>(null);
  const [live, setLive] = useState(false);
  const [loading, setLoading] = useState(false);

  const reload = useCallback(async () => {
    if (status === "offline") {
      setOverview(demoOverview());
      setLive(false);
      return;
    }
    setLoading(true);
    try {
      setOverview(await control.getOrg());
      setLive(true);
    } catch (err) {
      setOverview(demoOverview());
      setLive(false);
      if (isControlOffline(err)) void recheck();
      else toast.error("Couldn't load your account", explainError(err));
    } finally {
      setLoading(false);
    }
  }, [status, recheck, toast]);

  useEffect(() => {
    if (status !== "checking") void reload();
  }, [status, reload]);

  const update = useCallback((fn: (overview: OrgOverview) => OrgOverview) => setOverview((o) => (o ? fn(o) : o)), []);
  return { overview, live, loading, reload, update };
}

/** Shown above account sections when the control plane can't be reached. */
export function PreviewNotice({ controlPlane, onRetry }: { controlPlane: ControlPlaneView; onRetry: () => Promise<void> }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg bg-tint px-4 py-3" role="status">
      <p className="min-w-0 text-sm text-muted">
        <span className="font-medium text-ink">Preview data.</span> The control plane at <Code>{CONTROL_HTTP}</Code> isn't reachable, so this is a sample account and changes are turned off.
      </p>
      <Button size="sm" onClick={async () => (await controlPlane.recheck()) && onRetry()}>
        Try again
      </Button>
    </div>
  );
}

export function SectionTitle({ title, children, actions }: { title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-6">
      <div className="min-w-0">
        <h2 className="text-lg font-semibold text-ink">{title}</h2>
        {children && <p className="mt-1 max-w-[62ch] text-sm text-muted">{children}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// API keys: create, copy once, revoke on click
// ---------------------------------------------------------------------------

export function ApiKeysSection({ data, now }: { data: OrgData & { overview: OrgOverview }; now: number }) {
  const toast = useToast();
  const { overview, live, update } = data;
  const [label, setLabel] = useState("");
  const [targetOrg, setTargetOrg] = useState("");
  const [viewOrg, setViewOrg] = useState("");
  const [subKeys, setSubKeys] = useState<ApiKeyRecord[] | null>(null);
  const [secret, setSecret] = useState<{ value: string; label: string; orgId: string } | null>(null);
  const pending = useOptimisticCollection<ApiKeyRecord>(keyId);
  const orgs = [overview.org, ...overview.sub_orgs];
  const orgName = (id: string) => orgs.find((o) => o.org_id === id)?.name ?? id;
  const viewingSubOrg = viewOrg !== "" && viewOrg !== overview.org.org_id;

  useEffect(() => {
    if (!live || !viewingSubOrg) {
      setSubKeys(null);
      return;
    }
    let cancelled = false;
    control
      .listApiKeys(viewOrg)
      .then((keys) => !cancelled && setSubKeys(keys))
      .catch((err) => {
        if (cancelled) return;
        setSubKeys([]);
        toast.error("Couldn't load keys for that account", explainError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [live, viewOrg, viewingSubOrg, toast]);

  /** Writes a confirmed change into whichever list is on screen. */
  const writeKeys = (fn: (keys: ApiKeyRecord[]) => ApiKeyRecord[]) => {
    if (viewingSubOrg) setSubKeys((keys) => fn(keys ?? []));
    else update((o) => ({ ...o, api_keys: fn(o.api_keys) }));
  };

  const shownOrg = viewingSubOrg ? viewOrg : overview.org.org_id;
  const keys = pending
    .view(subKeys ?? overview.api_keys)
    .filter((k) => k.org_id === shownOrg || !isOptimisticId(k.key_id))
    .sort((a, b) => Number(b.active) - Number(a.active) || b.created_at_ms - a.created_at_ms);

  const create = async () => {
    const name = label.trim();
    if (!name) return;
    const forOrg = targetOrg || overview.org.org_id;
    // The row shows up on click; the secret arrives with the response.
    const settle = pending.insert({ key_id: newOptimisticId(), org_id: forOrg, label: name, key_prefix: "", active: true, created_at_ms: Date.now() });
    setLabel("");
    try {
      const res = await control.createApiKey({ label: name, target_org_id: targetOrg || undefined });
      if (res.key.org_id === shownOrg) writeKeys((list) => [res.key, ...list.filter((k) => k.key_id !== res.key.key_id)]);
      settle();
      setSecret({ value: res.api_key, label: res.key.label, orgId: res.key.org_id });
    } catch (err) {
      settle();
      setLabel(name);
      toast.error(`Couldn't create “${name}”`, `${explainError(err)} No key was created.`);
    }
  };

  const revoke = async (key: ApiKeyRecord) => {
    const revokedAt = Date.now();
    const settle = pending.patch(key.key_id, { active: false, revoked_at_ms: revokedAt });
    try {
      await control.revokeApiKey(key.key_id);
      writeKeys((list) => list.map((k) => (k.key_id === key.key_id ? { ...k, active: false, revoked_at_ms: revokedAt } : k)));
      settle();
      if (secret && key.key_prefix && secret.value.startsWith(key.key_prefix)) setSecret(null);
      toast.success(`Revoked “${key.label}”`, "Every edge location rejects it from the next request on.");
    } catch (err) {
      settle();
      toast.error(`Couldn't revoke “${key.label}”`, `${explainError(err)} The key still works.`);
    }
  };

  return (
    <div className="space-y-5">
      <SectionTitle title="API keys">Create one key per integration, so you can revoke one without breaking the others. A revoked key stops working at every edge location on the very next request.</SectionTitle>

      <Card>
        <form
          className="flex flex-wrap items-end gap-3 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <div className="min-w-[200px] flex-1">
            <Label htmlFor="key-label">Name</Label>
            <input id="key-label" className={cx(inputClass, "mt-1")} placeholder="e.g. Shopify app (production)" value={label} onChange={(e) => setLabel(e.target.value)} disabled={!live} />
          </div>
          {overview.sub_orgs.length > 0 && (
            <div className="w-[220px]">
              <Label htmlFor="key-org">For</Label>
              <select id="key-org" className={cx(inputClass, "mt-1")} value={targetOrg} onChange={(e) => setTargetOrg(e.target.value)} disabled={!live}>
                <option value="">{overview.org.name} (you)</option>
                {overview.sub_orgs.map((o) => (
                  <option key={o.org_id} value={o.org_id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <Button type="submit" variant="primary" disabled={!live || !label.trim()}>
            Create key
          </Button>
        </form>

        {secret && (
          <div className="border-t border-line bg-ok-soft px-4 py-3" role="alert">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-ok-ink">Copy “{secret.label}” now. You won't see it again.</span>
              <Button size="sm" variant="ghost" onClick={() => setSecret(null)}>
                I've stored it
              </Button>
            </div>
            <div className="mt-2 flex items-center gap-2 rounded-md border border-line bg-surface py-1 pl-3 pr-1">
              <code className="min-w-0 flex-1 break-all font-mono text-xs text-ink">{secret.value}</code>
              <CopyButton value={secret.value} label="Copy key" />
            </div>
            <p className="mt-1.5 text-xs text-muted">For {orgName(secret.orgId)}. Only a SHA-256 hash is stored.</p>
          </div>
        )}
      </Card>

      <div>
        <div className="flex items-center justify-between gap-4">
          <h3 className="shrink-0 whitespace-nowrap text-sm font-semibold text-ink">
            Keys <span className="num font-normal text-muted">· {keys.filter((k) => k.active).length} active</span>
          </h3>
          {overview.sub_orgs.length > 0 && (
            <div className="w-[220px] shrink-0">
              <select aria-label="Show keys for" value={viewOrg} onChange={(e) => setViewOrg(e.target.value)} disabled={!live} className={cx(inputClass, "h-7 text-xs")}>
                <option value="">{overview.org.name}</option>
                {overview.sub_orgs.map((o) => (
                  <option key={o.org_id} value={o.org_id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        <Card className="mt-3 overflow-hidden">
          {keys.length === 0 ? (
            <Empty title="No API keys yet">Create a key above to start sending prints from your own software.</Empty>
          ) : (
            <ul className="divide-y divide-line">
              {keys.map((k) => {
                const creating = isOptimisticId(k.key_id);
                return (
                  <li key={k.key_id} className="relative flex items-center gap-4 px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className={cx("truncate text-sm font-medium", k.active ? "text-ink" : "text-subtle line-through decoration-line-strong")}>{k.label}</span>
                        {!k.active && <Badge>Revoked</Badge>}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted">
                        {creating ? (
                          "Creating…"
                        ) : (
                          <>
                            <span className="font-mono">{k.key_prefix}…</span> · {orgName(k.org_id)} · <span className="num">created {formatRelative(k.created_at_ms, now)}</span>
                            {k.revoked_at_ms ? <span className="num"> · revoked {formatRelative(k.revoked_at_ms, now)}</span> : null}
                          </>
                        )}
                      </div>
                    </div>
                    {k.active && !creating && (
                      <Button size="sm" variant="danger" disabled={!live} title="Stops this key working everywhere, immediately" onClick={() => void revoke(k)}>
                        Revoke key
                      </Button>
                    )}
                    {creating && <ProgressHairline />}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Customer warehouses (isolated sub-accounts for a 3PL's clients)
// ---------------------------------------------------------------------------

export function CustomerWarehousesSection({ data, now }: { data: OrgData & { overview: OrgOverview }; now: number }) {
  const toast = useToast();
  const { overview, live, update, reload } = data;
  const [name, setName] = useState("");
  const [tier, setTier] = useState<PlanTier>("starter");
  const [locationName, setLocationName] = useState("");
  const [hint, setHint] = useState<LocationHint>("enam");
  const pending = useOptimisticCollection<Org>(orgId);
  const accounts = pending.view(overview.sub_orgs);
  const planName = (t: PlanTier) => PLAN_CATALOG.find((p) => p.tier === t)?.name ?? t;

  const create = async () => {
    const customer = name.trim();
    if (!customer) return;
    const warehouse = locationName.trim();
    const plan = PLAN_CATALOG.find((p) => p.tier === tier) ?? PLAN_CATALOG[0]!;
    // The account appears in the list on click and is replaced by the real one when the server answers.
    const settle = pending.insert({
      org_id: newOptimisticId(),
      parent_org_id: overview.org.org_id,
      name: customer,
      plan_tier: tier,
      printer_limit: plan.printer_limit,
      scale_limit: plan.scale_limit,
      monthly_print_limit: plan.monthly_print_limit,
      created_at_ms: Date.now(),
    });
    setName("");
    setLocationName("");
    try {
      const res = await control.createSubOrg({ name: customer, plan_tier: tier, location_name: warehouse || undefined, location_hint: hint });
      update((o) => ({ ...o, sub_orgs: [res.org, ...o.sub_orgs.filter((x) => x.org_id !== res.org.org_id)], locations: res.location ? [...o.locations, res.location] : o.locations }));
      settle();
      toast.success(`${res.org.name} is ready`, res.location ? `Warehouse “${res.location.name}” is waiting for its first printer.` : "It has its own printers, keys and usage.");
      void reload();
    } catch (err) {
      settle();
      setName(customer);
      setLocationName(warehouse);
      toast.error(`Couldn't create ${customer}`, `${explainError(err)} Nothing was created.`);
    }
  };

  return (
    <div className="space-y-5">
      <SectionTitle title="Customer warehouses">Give each of your customers their own account. Their printers, API keys and usage stay separate from yours and from each other.</SectionTitle>

      <Card>
        <form
          className="grid grid-cols-2 gap-x-3 gap-y-3 p-4 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.3fr)_minmax(0,0.9fr)_minmax(0,1.2fr)_auto] md:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <div className="min-w-0">
            <Label htmlFor="customer-name">Customer</Label>
            <input id="customer-name" className={cx(inputClass, "mt-1")} placeholder="e.g. Acme Outdoor" value={name} onChange={(e) => setName(e.target.value)} disabled={!live} />
          </div>
          <div className="min-w-0">
            <Label htmlFor="customer-warehouse">Warehouse (optional)</Label>
            <input id="customer-warehouse" className={cx(inputClass, "mt-1")} placeholder="e.g. Reno DC" value={locationName} onChange={(e) => setLocationName(e.target.value)} disabled={!live} />
          </div>
          <div className="min-w-0">
            <Label htmlFor="customer-plan">Plan</Label>
            <select id="customer-plan" className={cx(inputClass, "mt-1")} value={tier} onChange={(e) => setTier(e.target.value as PlanTier)} disabled={!live}>
              {PLAN_CATALOG.map((p) => (
                <option key={p.tier} value={p.tier}>
                  {p.name} · {planPriceLabel(p)}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-0">
            <Label htmlFor="customer-region">Region</Label>
            <select id="customer-region" className={cx(inputClass, "mt-1")} value={hint} onChange={(e) => setHint(e.target.value as LocationHint)} disabled={!live} title="Where this warehouse's relay runs. Pick the region closest to the building.">
              {LocationHintSchema.options.map((h) => (
                <option key={h} value={h}>
                  {REGION_LABEL[h]}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" variant="primary" className="col-span-2 md:col-span-1" disabled={!live || !name.trim()}>
            Create account
          </Button>
        </form>
      </Card>

      <div>
        <h3 className="text-sm font-semibold text-ink">
          Accounts <span className="num font-normal text-muted">· {accounts.length}</span>
        </h3>
        <Card className="mt-3 overflow-hidden">
          {accounts.length === 0 ? (
            <Empty title="No customer accounts yet">Create one for each client you ship for. It takes a few seconds.</Empty>
          ) : (
            <ul className="divide-y divide-line">
              {accounts.map((o) => {
                const creating = isOptimisticId(o.org_id);
                return (
                  <li key={o.org_id} className="relative flex items-center gap-4 px-4 py-3">
                    <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-tint text-sm font-semibold text-muted">
                      {(o.name[0] ?? "?").toUpperCase()}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-ink">{o.name}</div>
                      <div className="mt-0.5 truncate text-xs text-muted">
                        {creating ? (
                          "Creating…"
                        ) : (
                          <>
                            <span className="font-mono">{o.org_id}</span> · <span className="num">created {formatRelative(o.created_at_ms, now)}</span>
                          </>
                        )}
                      </div>
                    </div>
                    <span className="num hidden shrink-0 text-xs text-muted sm:inline">
                      {o.printer_limit} printers · {o.scale_limit} {o.scale_limit === 1 ? "scale" : "scales"}
                    </span>
                    <Badge>{planName(o.plan_tier)}</Badge>
                    {creating && <ProgressHairline />}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Plan & usage
// ---------------------------------------------------------------------------

function Meter({ label, used, limit, hint }: { label: string; used: number; limit: number | null; hint?: string }) {
  const pct = limit === null || limit === 0 ? 0 : Math.min(100, (used / limit) * 100);
  const over = limit !== null && used > limit;
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-sm text-muted">{label}</span>
        {hint && <span className="num truncate text-xs text-subtle">{hint}</span>}
      </div>
      <div className="num mt-1.5 flex items-baseline gap-1.5">
        <span className={cx("text-xl font-semibold", over ? "text-bad-ink" : "text-ink")}>{used.toLocaleString()}</span>
        <span className="text-sm text-muted">of {formatLimit(limit)}</span>
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-tint" role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={limit ?? undefined}>
        <div className={cx("h-full rounded-full", over ? "bg-bad" : pct >= 80 ? "bg-warn" : "bg-ink/70")} style={{ width: limit === null ? "0%" : `max(${used > 0 ? 4 : 0}px, ${pct}%)` }} />
      </div>
    </div>
  );
}

export function PlanUsageSection({ data, printers, scaleCount }: { data: OrgData & { overview: OrgOverview }; printers: PrinterRecord[]; scaleCount: number }) {
  const toast = useToast();
  const { overview, live } = data;
  const [checkout, setCheckout] = useState<BillingCheckout | null>(null);
  const { org } = overview;
  const plans = useMemo(() => {
    const byTier = new Map<PlanTier, Plan>(PLAN_CATALOG.map((p) => [p.tier, p]));
    for (const p of overview.plans) byTier.set(p.tier, p);
    return byTier;
  }, [overview.plans]);
  const current = plans.get(org.plan_tier) ?? PLAN_CATALOG[0]!;
  const ready = printers.filter((p) => p.telemetry.status === "online").length;

  const choose = async (tier: PlanTier) => {
    try {
      const base = `${window.location.origin}${window.location.pathname}#developers/plan`;
      const res = await control.createBillingCheckout({ plan_tier: tier, success_url: `${base}?checkout=success`, cancel_url: `${base}?checkout=cancelled` });
      setCheckout(res);
      if (res.mode === "stripe") {
        window.open(res.checkout_url, "_blank", "noopener,noreferrer");
        toast.success(`Checkout opened for ${res.plan.name}`, "Your plan changes as soon as the payment goes through.");
      } else {
        toast.info(`Checkout preview ready for ${res.plan.name}`, "Billing is in test mode. No card will be charged.");
      }
    } catch (err) {
      toast.error("Couldn't start checkout", `${explainError(err)} Your plan is unchanged.`);
    }
  };

  return (
    <div className="space-y-5">
      <SectionTitle title="Plan & usage">
        {org.name} is on <span className="font-medium text-ink">{current.name}</span> at <span className="num">{planPriceLabel(current)}</span> a month.
      </SectionTitle>

      <Card className="grid grid-cols-1 gap-6 p-5 sm:grid-cols-3">
        <Meter label="Active printers" used={printers.length} limit={org.printer_limit} hint={printers.length > 0 ? `${ready} ready` : undefined} />
        <Meter label="Active scales" used={scaleCount} limit={org.scale_limit} />
        <div className="min-w-0">
          <span className="text-sm text-muted">Prints included</span>
          <div className="num mt-1.5 text-xl font-semibold text-ink">{formatLimit(org.monthly_print_limit)}</div>
          <div className="mt-2 text-xs text-subtle">per month</div>
        </div>
      </Card>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {UPGRADE_TIERS.map((tier) => {
          const plan = plans.get(tier)!;
          const isCurrent = tier === org.plan_tier;
          const isUpgrade = TIER_RANK[tier] > TIER_RANK[org.plan_tier];
          return (
            <Card key={tier} className={cx("flex flex-col p-4", isCurrent && "border-ink")}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-base font-semibold text-ink">{plan.name}</span>
                {isCurrent && <Badge tone="ok">Current</Badge>}
              </div>
              <div className="num mt-1 text-sm text-muted">
                <span className="text-lg font-semibold text-ink">{planPriceLabel(plan)}</span> / month
              </div>
              <ul className="num mt-3 space-y-1 text-sm text-muted">
                <li>{plan.printer_limit.toLocaleString()} printers</li>
                <li>
                  {plan.scale_limit.toLocaleString()} {plan.scale_limit === 1 ? "scale" : "scales"}
                </li>
                <li>{plan.monthly_print_limit === null ? "Unlimited prints" : `${plan.monthly_print_limit.toLocaleString()} prints a month`}</li>
                {plan.description && <li>{plan.description.replace(/^./, (c) => c.toUpperCase())}</li>}
              </ul>
              <div className="mt-auto pt-4">
                {isCurrent ? (
                  <span className="flex h-8 items-center text-sm text-subtle">Your plan</span>
                ) : (
                  <Button className="w-full" variant={isUpgrade ? "secondary" : "ghost"} disabled={!live} title={live ? undefined : "Changes are turned off in preview"} onClick={() => choose(tier)}>
                    {isUpgrade ? "Upgrade" : "Switch"} to {plan.name}
                  </Button>
                )}
              </div>
            </Card>
          );
        })}
      </div>

      {checkout && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-tint px-4 py-3" role="status">
          <span className="text-sm text-muted">
            <span className="font-medium text-ink">Checkout for {checkout.plan.name} is ready.</span> {checkout.mode === "stripe" ? "It opened in a new tab." : "This is a test-mode preview, so no card is charged."}
          </span>
          <a href={checkout.checkout_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:text-brand-strong">
            {checkout.mode === "stripe" ? "Open Stripe Checkout" : "Open checkout preview"}
            <ArrowUpRight className="size-4" aria-hidden />
          </a>
        </div>
      )}
    </div>
  );
}
