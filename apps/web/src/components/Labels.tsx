import type { ControlPlaneView } from "../hooks/useControlPlane";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { LabelStudio } from "./LabelStudio";

/** Calm operator label studio: pick a template, fill the fields, print. */
export function Labels({
  actions,
  relayAvailable,
  controlPlane,
}: {
  actions: OperatorActions;
  relayAvailable: boolean;
  controlPlane: ControlPlaneView;
}) {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-[-0.01em] text-ink">Labels</h1>
        <p className="mt-1 text-sm text-muted">
          Create retail carton, pallet, or warehouse labels and print them to any bench. SpoolGrid scales to your printer automatically.
        </p>
      </div>
      <LabelStudio actions={actions} relayAvailable={relayAvailable} controlPlane={controlPlane} />
    </div>
  );
}
