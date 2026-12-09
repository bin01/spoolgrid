import { Building2, Code2, CreditCard, KeyRound, Layers, ScanBarcode, Webhook } from "lucide-react";
import type { ActiveLocation } from "../config";
import type { ControlPlaneView } from "../hooks/useControlPlane";
import type { OperatorActions } from "../hooks/useOperatorActions";
import type { RelayView } from "../hooks/useRelay";
import { ApiPlayground } from "./ApiPlayground";
import { EmbedSetupSection } from "./EmbedSetupSection";
import { ApiKeysSection, CustomerWarehousesSection, PlanUsageSection, PreviewNotice, SectionTitle, useOrgOverview } from "./TenantAdmin";
import { WebhooksSection } from "./WebhooksSection";
import { ZplValidator } from "./ZplValidator";
import { Card, cx } from "./ui";

export type DeveloperSection = "keys" | "webhooks" | "quickstart" | "zpl" | "warehouses" | "embed" | "plan";

const SECTIONS: Array<{ id: DeveloperSection; label: string; icon: typeof KeyRound }> = [
  { id: "keys", label: "API Keys", icon: KeyRound },
  { id: "webhooks", label: "Webhooks", icon: Webhook },
  { id: "quickstart", label: "Quickstart & Migration", icon: Code2 },
  { id: "zpl", label: "ZPL Validator", icon: ScanBarcode },
  { id: "warehouses", label: "Customer Warehouses", icon: Building2 },
  { id: "embed", label: "Embed Setup", icon: Layers },
  { id: "plan", label: "Plan & Usage", icon: CreditCard },
];

/** Unified settings & developer hub with a quiet Stripe-style left sub-navigation. */
export function Developers({
  section,
  onSectionChange,
  activeLocation,
  relay,
  actions,
  relayAvailable,
  controlPlane,
  now,
  onInspectJob,
}: {
  section: DeveloperSection;
  onSectionChange: (section: DeveloperSection) => void;
  activeLocation: ActiveLocation;
  relay: RelayView;
  actions: OperatorActions;
  relayAvailable: boolean;
  controlPlane: ControlPlaneView;
  now: number;
  onInspectJob: (jobId: string) => void;
}) {
  const orgData = useOrgOverview(controlPlane);
  const { overview } = orgData;
  const scaleCount = relay.scale ? 1 : 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-[-0.01em] text-ink">Developers</h1>
        <p className="mt-1 text-sm text-muted">Manage API keys, test endpoints or ZPL payloads, isolate customer accounts, and embed setup.</p>
      </div>

      <div className="grid grid-cols-1 gap-8 md:grid-cols-[200px_minmax(0,1fr)] md:items-start">
        <nav aria-label="Developer sections" className="flex gap-1 overflow-x-auto pb-1 md:sticky md:top-20 md:flex-col md:overflow-visible md:pb-0">
          {SECTIONS.map((item) => {
            const Icon = item.icon;
            const active = item.id === section;
            return (
              <a
                key={item.id}
                href={`#developers/${item.id}`}
                aria-current={active ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  onSectionChange(item.id);
                }}
                className={cx(
                  "flex shrink-0 items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors",
                  active ? "bg-brand-soft text-brand" : "text-muted hover:bg-tint hover:text-ink",
                )}
              >
                <Icon className={cx("size-4 shrink-0", active ? "text-brand" : "text-subtle")} aria-hidden />
                <span className="truncate">{item.label}</span>
              </a>
            );
          })}
        </nav>

        <div className="min-w-0 space-y-5">
          {section === "quickstart" ? (
            <ApiPlayground activeLocation={activeLocation} upsertJobs={relay.upsertJobs} relayAvailable={relayAvailable} onInspectJob={onInspectJob} />
          ) : section === "webhooks" ? (
            <WebhooksSection controlPlane={controlPlane} now={now} />
          ) : section === "zpl" ? (
            <div className="space-y-5">
              <SectionTitle title="Raw ZPL validator">
                Paste raw ZPL II to verify syntax, inspect GS1-128 barcode check digits, and preview how it rescales between 203 and 300 DPI printheads.
              </SectionTitle>
              <ZplValidator actions={actions} relayAvailable={relayAvailable} />
            </div>
          ) : section === "embed" ? (
            <EmbedSetupSection activeLocation={activeLocation} printers={relay.printers} scale={relay.scale} />
          ) : !overview ? (
            <Card className="px-6 py-14 text-center text-sm text-muted">Loading account details…</Card>
          ) : (
            <>
              {!orgData.live && <PreviewNotice controlPlane={controlPlane} onRetry={orgData.reload} />}
              {section === "keys" && <ApiKeysSection data={{ ...orgData, overview }} now={now} />}
              {section === "warehouses" && <CustomerWarehousesSection data={{ ...orgData, overview }} now={now} />}
              {section === "plan" && <PlanUsageSection data={{ ...orgData, overview }} printers={relay.printers} scaleCount={scaleCount} />}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
