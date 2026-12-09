import type { ReactNode } from "react";
import { ArrowRight, Boxes, FileText, Layers, Tag, Zap } from "lucide-react";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { Button, Chip, Panel, PanelHeader } from "./ui";

export function QuickDispatch({ actions, relayAvailable }: { actions: OperatorActions; relayAvailable: boolean }) {
  return (
    <Panel>
      <PanelHeader icon={<Zap className="size-4" />} title="Quick Dispatch" subtitle="Real requests against the local relay" />
      <div className="grid grid-cols-1 divide-y divide-ink-700 md:grid-cols-2 md:divide-x md:divide-y-0">
        <DispatchCard
          icon={<Boxes className="size-4" />}
          title="Print Atomic Order Bundle"
          body="One POST /v1/bundles call. Both documents commit together or not at all."
          flows={[
            {
              icon: <Tag className="size-3.5" />,
              from: "Carrier ZPL @ 203 DPI",
              to: "Zebra ZD421 · 300 DPI",
              chips: ["scale_203_to_300_dpi", "append_doc_tab_overlay"],
              note: "4×6 label + 2″ SKU doc-tab (4×8 stock)",
            },
            {
              icon: <FileText className="size-3.5" />,
              from: "PDF packing slip · Letter",
              to: "Brother HL-L6200DW",
              chips: ["pdf → cups_ipp"],
            },
          ]}
          action={
            <Button variant="primary" icon={<Layers className="size-3.5" />} disabled={!relayAvailable} onClick={actions.dispatchBundle}>
              Print Atomic Order Bundle
            </Button>
          }
        />
        <DispatchCard
          icon={<Tag className="size-4" />}
          title="Print ZPL → Rollo (Raster Transcode)"
          body="The Rollo can't speak ZPL. The relay flags it for thresholded rasterisation and reports the honest tier."
          flows={[
            {
              icon: <Tag className="size-3.5" />,
              from: "Return label ZPL",
              to: "Rollo X1038 · WinSpool",
              chips: ["zpl_to_thresholded_raster_203dpi"],
              note: "Confirms as spooled_to_os — WinSpool can't see the printhead",
            },
          ]}
          action={
            <Button variant="secondary" disabled={!relayAvailable} onClick={actions.dispatchRollo}>
              Print ZPL → Rollo
            </Button>
          }
        />
      </div>
    </Panel>
  );
}

function DispatchCard({
  icon,
  title,
  body,
  flows,
  action,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  flows: Array<{ icon: ReactNode; from: string; to: string; chips: string[]; note?: string }>;
  action: ReactNode;
}) {
  return (
    <div className="flex flex-col p-4">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 text-fg-subtle">{icon}</span>
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] font-semibold text-fg">{title}</h3>
          <p className="mt-0.5 text-xs leading-relaxed text-fg-subtle">{body}</p>
        </div>
      </div>
      <ul className="mt-3 space-y-2">
        {flows.map((flow) => (
          <li key={flow.from} className="rounded-md border border-ink-700 bg-ink-850 px-2.5 py-2">
            <div className="flex items-start gap-2 text-xs">
              <span className="mt-px text-fg-subtle">{flow.icon}</span>
              <div className="min-w-0 leading-snug">
                <div className="text-fg-muted">{flow.from}</div>
                <div className="flex items-center gap-1.5 font-medium text-fg">
                  <ArrowRight className="size-3 shrink-0 text-fg-faint" />
                  {flow.to}
                </div>
              </div>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1 pl-[22px]">
              {flow.chips.map((chip) => (
                <Chip key={chip}>{chip}</Chip>
              ))}
            </div>
            {flow.note && <div className="mt-1 pl-[22px] text-[11px] text-fg-subtle">{flow.note}</div>}
          </li>
        ))}
      </ul>
      <div className="mt-auto pt-3">{action}</div>
    </div>
  );
}
