import type { ScaleReading } from "@spoolgrid/protocol";
import { PackagePlus, Scale } from "lucide-react";
import { formatRelative } from "../lib/format";
import { Button, Pill, cx } from "./ui";

export function ScaleReadout({
  reading,
  now,
  simReachable,
  onDropParcel,
}: {
  reading: ScaleReading | null;
  now: number;
  simReachable: boolean;
  onDropParcel: () => Promise<unknown>;
}) {
  const stable = reading?.stable ?? false;
  const fresh = reading ? now - reading.timestamp_ms < 30_000 : false;

  return (
    <div className="flex items-center gap-4 rounded-lg border border-ink-700 bg-ink-900 py-1.5 pl-3 pr-1.5">
      <div className="flex items-center gap-2.5">
        <Scale className="size-4 text-fg-subtle" />
        <div className="leading-tight">
          <div className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-fg-subtle">USB HID Scale</div>
          <div className="text-[11px] text-fg-faint">{reading ? `${reading.model} · ${reading.station_id}` : "Dymo M25 · bench_04"}</div>
        </div>
      </div>

      <div className="flex items-baseline gap-3 font-mono num" aria-live="polite">
        <span className={cx("text-[22px] font-semibold tracking-tight transition-colors", reading ? (stable ? "text-fg" : "text-warn") : "text-fg-faint")}>
          {reading ? reading.weight_lb.toFixed(2) : "0.00"}
          <span className="ml-1 text-xs font-normal text-fg-subtle">lb</span>
        </span>
        <span className="text-[13px] text-fg-muted">
          {reading ? reading.weight_oz.toFixed(1) : "0.0"}
          <span className="ml-0.5 text-[11px] text-fg-subtle">oz</span>
        </span>
        <span className="text-[13px] text-fg-muted">
          {reading ? Math.round(reading.weight_grams).toLocaleString() : "0"}
          <span className="ml-0.5 text-[11px] text-fg-subtle">g</span>
        </span>
      </div>

      <div className="flex w-[88px] flex-col items-start gap-0.5">
        {reading ? (
          <Pill tone={stable ? "ok" : "warn"} dot pulse={!stable}>
            {stable ? "STABLE" : "SETTLING"}
          </Pill>
        ) : (
          <Pill tone="neutral">NO READING</Pill>
        )}
        <span className={cx("text-[10px] num", fresh ? "text-fg-subtle" : "text-fg-faint")}>{reading ? formatRelative(reading.timestamp_ms, now) : "—"}</span>
      </div>

      <Button
        size="sm"
        variant="secondary"
        icon={<PackagePlus className="size-3.5" />}
        disabled={!simReachable}
        title={simReachable ? "Simulate placing a parcel on the USB scale" : "Start the simulator (pnpm dev:sim) to enable"}
        onClick={onDropParcel}
      >
        Drop Parcel on Scale
      </Button>
    </div>
  );
}
