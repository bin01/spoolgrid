const trimSlash = (url: string) => url.replace(/\/+$/, "");

function resolveApiKey(): string {
  if (typeof window !== "undefined") {
    try {
      const url = new URL(window.location.href);
      const fromQuery = url.searchParams.get("key");
      if (fromQuery) {
        window.localStorage.setItem("spoolgrid_api_key", fromQuery);
        url.searchParams.delete("key");
        window.history.replaceState({}, "", url.toString());
        return fromQuery;
      }
      const fromStorage = window.localStorage.getItem("spoolgrid_api_key");
      if (fromStorage) return fromStorage;
    } catch {
      // Ignore storage/URL access errors in restricted frames or tests.
    }
  }
  return import.meta.env.VITE_SPOOLGRID_KEY ?? "sg_dev_local_key";
}

export const RELAY_HTTP = trimSlash(import.meta.env.VITE_RELAY_URL ?? "http://127.0.0.1:8787");
export const RELAY_WS = RELAY_HTTP.replace(/^http(s?):\/\//, "ws$1://");
export const CONTROL_HTTP = trimSlash(import.meta.env.VITE_CONTROL_URL ?? "http://127.0.0.1:8788");
export const SIM_HTTP = trimSlash(import.meta.env.VITE_SIM_URL ?? "http://127.0.0.1:8789");
export const API_KEY = resolveApiKey();

export const LOCATION_ID = "loc_nj_3pl_01";
/** What people on the floor call this warehouse. IDs stay inside inspectors and Developers. */
export const LOCATION_NAME = "NJ Fulfillment Hub";
export const LOCATION_HINT = "enam" as const;
export const STATION_ID = "bench_04";

export const INSPECTOR_WS_URL = `${RELAY_WS}/v1/ws/inspector?${new URLSearchParams({
  location_id: LOCATION_ID,
  location_hint: LOCATION_HINT,
  token: API_KEY,
}).toString()}`;

export const STATUS_URL = `${RELAY_HTTP}/v1/locations/${LOCATION_ID}/status?location_hint=${LOCATION_HINT}`;
