const trimSlash = (url: string) => url.replace(/\/+$/, "");

export const RELAY_HTTP = trimSlash(import.meta.env.VITE_RELAY_URL ?? "http://127.0.0.1:8787");
export const RELAY_WS = RELAY_HTTP.replace(/^http(s?):\/\//, "ws$1://");
export const SIM_HTTP = trimSlash(import.meta.env.VITE_SIM_URL ?? "http://127.0.0.1:8789");
export const API_KEY = import.meta.env.VITE_SPOOLGRID_KEY ?? "sg_dev_local_key";

export const LOCATION_ID = "loc_nj_3pl_01";
export const LOCATION_HINT = "enam" as const;
export const STATION_ID = "bench_04";

export const INSPECTOR_WS_URL = `${RELAY_WS}/v1/ws/inspector?${new URLSearchParams({
  location_id: LOCATION_ID,
  location_hint: LOCATION_HINT,
  token: API_KEY,
}).toString()}`;

export const STATUS_URL = `${RELAY_HTTP}/v1/locations/${LOCATION_ID}/status?location_hint=${LOCATION_HINT}`;
