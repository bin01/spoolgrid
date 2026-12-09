import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { control } from "../lib/controlApi";

export type ControlStatus = "checking" | "online" | "offline";

export interface ControlPlaneView {
  status: ControlStatus;
  environment: string | undefined;
  lastCheckedMs: number | null;
  /** Re-probe `GET /health` now; resolves to whether the control plane is reachable. */
  recheck: () => Promise<boolean>;
}

const POLL_ONLINE_MS = 30_000;
const POLL_OFFLINE_MS = 10_000;

/** Tracks whether `workers/control` is reachable so the UI can switch between live and local preview. */
export function useControlPlane(): ControlPlaneView {
  const [status, setStatus] = useState<ControlStatus>("checking");
  const [environment, setEnvironment] = useState<string | undefined>();
  const [lastCheckedMs, setLastCheckedMs] = useState<number | null>(null);
  const mounted = useRef(true);

  const recheck = useCallback(async () => {
    let ok = false;
    try {
      const res = await control.health();
      ok = res.ok;
      if (mounted.current) setEnvironment(res.environment);
    } catch {
      ok = false;
    }
    if (mounted.current) {
      setStatus(ok ? "online" : "offline");
      setLastCheckedMs(Date.now());
    }
    return ok;
  }, []);

  useEffect(() => {
    mounted.current = true;
    void recheck();
    return () => {
      mounted.current = false;
    };
  }, [recheck]);

  useEffect(() => {
    if (status === "checking") return;
    const id = setInterval(() => void recheck(), status === "online" ? POLL_ONLINE_MS : POLL_OFFLINE_MS);
    return () => clearInterval(id);
  }, [status, recheck]);

  return useMemo(() => ({ status, environment, lastCheckedMs, recheck }), [status, environment, lastCheckedMs, recheck]);
}
