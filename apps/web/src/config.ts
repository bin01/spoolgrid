import type { LocationHint } from "@spoolgrid/protocol";

const trimSlash = (url: string) => url.replace(/\/+$/, "");

export const RELAY_HTTP = trimSlash(import.meta.env.VITE_RELAY_URL ?? "http://127.0.0.1:8787");
export const RELAY_WS = RELAY_HTTP.replace(/^http(s?):\/\//, "ws$1://");
export const CONTROL_HTTP = trimSlash(import.meta.env.VITE_CONTROL_URL ?? "http://127.0.0.1:8788");
export const SIM_HTTP = trimSlash(import.meta.env.VITE_SIM_URL ?? "http://127.0.0.1:8789");

const TOKEN_STORAGE_KEY = "spoolgrid_auth_token";
const LEGACY_KEY_STORAGE = "spoolgrid_api_key";
const SIGNED_OUT_STORAGE = "spoolgrid_signed_out";
const LOCATION_STORAGE_KEY = "spoolgrid_active_location";

export const IS_LOCAL_CONTROL = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(CONTROL_HTTP);

export interface ActiveLocation {
  location_id: string;
  name: string;
  location_hint: LocationHint;
}

export const DEFAULT_LOCATION: ActiveLocation = {
  location_id: "loc_nj_3pl_01",
  name: "Main Warehouse",
  location_hint: "enam",
};

/** Legacy defaults kept exported for unit tests & offline local-dev fallbacks. */
export const LOCATION_ID = DEFAULT_LOCATION.location_id;
export const LOCATION_NAME = DEFAULT_LOCATION.name;
export const LOCATION_HINT: LocationHint = DEFAULT_LOCATION.location_hint;
export const STATION_ID = "bench_01";

function loadInitialToken(): string | null {
  if (typeof window !== "undefined") {
    try {
      const url = new URL(window.location.href);
      const fromQuery = url.searchParams.get("key");
      if (fromQuery) {
        window.localStorage.setItem(TOKEN_STORAGE_KEY, fromQuery);
        window.localStorage.removeItem(SIGNED_OUT_STORAGE);
        url.searchParams.delete("key");
        window.history.replaceState({}, "", url.toString());
        return fromQuery;
      }
      const stored = window.localStorage.getItem(TOKEN_STORAGE_KEY) ?? window.localStorage.getItem(LEGACY_KEY_STORAGE);
      if (stored) {
        window.localStorage.setItem(TOKEN_STORAGE_KEY, stored);
        return stored;
      }
      if (window.localStorage.getItem(SIGNED_OUT_STORAGE) === "1") {
        return null;
      }
    } catch {
      // Ignore storage/URL access errors in restricted frames or tests.
    }
  }
  if (import.meta.env.VITE_SPOOLGRID_KEY) return import.meta.env.VITE_SPOOLGRID_KEY;
  return IS_LOCAL_CONTROL ? "sg_dev_local_key" : null;
}

let currentAuthToken: string | null = loadInitialToken();

export function getAuthToken(): string | null {
  return currentAuthToken;
}

export function setAuthToken(token: string | null): void {
  currentAuthToken = token;
  if (typeof window === "undefined") return;
  try {
    if (token) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
      window.localStorage.removeItem(LEGACY_KEY_STORAGE);
      window.localStorage.removeItem(SIGNED_OUT_STORAGE);
    } else {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_KEY_STORAGE);
      window.localStorage.setItem(SIGNED_OUT_STORAGE, "1");
    }
  } catch {
    // Ignore storage errors.
  }
}

function loadSavedLocation(): ActiveLocation {
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(LOCATION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<ActiveLocation>;
        if (typeof parsed.location_id === "string" && typeof parsed.name === "string" && typeof parsed.location_hint === "string") {
          return {
            location_id: parsed.location_id,
            name: parsed.name,
            location_hint: parsed.location_hint as LocationHint,
          };
        }
      }
    } catch {
      // Ignore malformed stored location.
    }
  }
  return DEFAULT_LOCATION;
}

let currentLocation: ActiveLocation = loadSavedLocation();

export function getActiveLocation(): ActiveLocation {
  return currentLocation;
}

export function setActiveLocation(location: ActiveLocation): void {
  currentLocation = location;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LOCATION_STORAGE_KEY, JSON.stringify(location));
  } catch {
    // Ignore storage errors.
  }
}

export function inspectorWsUrl(loc: ActiveLocation = currentLocation, token: string | null = currentAuthToken): string {
  const params = new URLSearchParams({
    location_id: loc.location_id,
    location_hint: loc.location_hint,
  });
  if (token) params.set("token", token);
  return `${RELAY_WS}/v1/ws/inspector?${params.toString()}`;
}

export function statusUrl(loc: ActiveLocation = currentLocation): string {
  return `${RELAY_HTTP}/v1/locations/${encodeURIComponent(loc.location_id)}/status?location_hint=${loc.location_hint}`;
}

/** Legacy exports kept for tests. */
export const API_KEY = currentAuthToken ?? "sg_dev_local_key";
export const INSPECTOR_WS_URL = inspectorWsUrl();
export const STATUS_URL = statusUrl();
