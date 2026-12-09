import type { ControlPlaneView } from "../hooks/useControlPlane";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { LabelStudio } from "./LabelStudio";
import { ZplValidator } from "./ZplValidator";
import { Segmented } from "./ui";

export type LabelsMode = "studio" | "validator";

const COPY: Record<LabelsMode, string> = {
  studio: "Design a retailer compliance label and check its barcodes before it prints.",
  validator: "Paste raw ZPL to check it, and see how it rescales between 203 and 300 DPI printheads.",
};

/** One workspace for labels: the Compliance Studio and the raw ZPL validator, a switch apart. */
export function Labels({
  mode,
  onModeChange,
  actions,
  relayAvailable,
  controlPlane,
}: {
  mode: LabelsMode;
  onModeChange: (mode: LabelsMode) => void;
  actions: OperatorActions;
  relayAvailable: boolean;
  controlPlane: ControlPlaneView;
}) {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-[-0.01em] text-ink">Labels</h1>
          <p className="mt-1 text-sm text-muted">{COPY[mode]}</p>
        </div>
        <Segmented
          ariaLabel="Label workspace"
          value={mode}
          onChange={onModeChange}
          options={[
            { value: "studio", label: "Compliance Studio" },
            { value: "validator", label: "Raw ZPL Validator" },
          ]}
        />
      </div>
      {/* Both stay mounted so switching modes never loses work in progress. */}
      <div hidden={mode !== "studio"}>
        <LabelStudio actions={actions} relayAvailable={relayAvailable} controlPlane={controlPlane} />
      </div>
      <div hidden={mode !== "validator"}>
        <ZplValidator actions={actions} relayAvailable={relayAvailable} />
      </div>
    </div>
  );
}
