import { useCallback, useEffect, useMemo, useState } from "react";
import type { LocationHint } from "@spoolgrid/protocol";
import {
  DEFAULT_LOCATION,
  IS_LOCAL_CONTROL,
  getActiveLocation,
  getAuthToken,
  setActiveLocation,
  setAuthToken,
  type ActiveLocation,
} from "../config";
import { ApiError, explainError } from "../lib/api";
import { control, isControlOffline, type AuthUser, type Org, type OrgLocation } from "../lib/controlApi";

export type SessionStatus = "loading" | "signed_out" | "ready";

export interface SessionState {
  status: SessionStatus;
  token: string | null;
  user: AuthUser | null;
  org: Org | null;
  locations: OrgLocation[];
  activeLocation: ActiveLocation | null;
  offlineFallback: boolean;
  login: (email: string, password: string) => Promise<void>;
  signup: (input: {
    email: string;
    password: string;
    name: string;
    company_name?: string;
    warehouse_name?: string;
    location_hint?: LocationHint;
  }) => Promise<void>;
  signInWithApiKey: (apiKey: string) => Promise<void>;
  logout: () => Promise<void>;
  selectLocation: (locationId: string) => void;
  createLocation: (input: { name: string; location_hint: LocationHint }) => Promise<OrgLocation>;
  renameLocation: (locationId: string, name: string) => Promise<OrgLocation>;
  reloadSession: () => Promise<void>;
}

function toActive(loc: OrgLocation): ActiveLocation {
  return {
    location_id: loc.location_id,
    name: loc.name,
    location_hint: loc.location_hint as LocationHint,
  };
}

function pickActiveLocation(locations: OrgLocation[]): ActiveLocation | null {
  if (locations.length === 0) return null;
  const saved = getActiveLocation();
  const match = locations.find((l) => l.location_id === saved.location_id);
  const chosen = toActive(match ?? locations[0]!);
  setActiveLocation(chosen);
  return chosen;
}

export function useSession(): SessionState {
  const [status, setStatus] = useState<SessionStatus>(() => (getAuthToken() ? "loading" : "signed_out"));
  const [token, setToken] = useState<string | null>(() => getAuthToken());
  const [user, setUser] = useState<AuthUser | null>(null);
  const [org, setOrg] = useState<Org | null>(null);
  const [locations, setLocations] = useState<OrgLocation[]>([]);
  const [activeLocation, setActiveLocState] = useState<ActiveLocation | null>(null);
  const [offlineFallback, setOfflineFallback] = useState(false);

  const hydrate = useCallback(async (tok: string | null) => {
    if (!tok) {
      setStatus("signed_out");
      setUser(null);
      setOrg(null);
      setLocations([]);
      setActiveLocState(null);
      setOfflineFallback(false);
      return;
    }

    setStatus("loading");
    try {
      const me = await control.me(tok);
      setToken(tok);
      setUser(me.user);
      setOrg(me.org);
      setLocations(me.locations);
      setActiveLocState(pickActiveLocation(me.locations));
      setOfflineFallback(false);
      setStatus("ready");
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setAuthToken(null);
        setToken(null);
        setUser(null);
        setOrg(null);
        setLocations([]);
        setActiveLocState(null);
        setOfflineFallback(false);
        setStatus("signed_out");
        return;
      }
      if (isControlOffline(err) || IS_LOCAL_CONTROL) {
        // Control plane offline in local dev/preview: keep working against relay/simulator.
        const fallback = getActiveLocation() ?? DEFAULT_LOCATION;
        setActiveLocation(fallback);
        setToken(tok);
        setUser(null);
        setOrg(null);
        setLocations([
          {
            location_id: fallback.location_id,
            org_id: "org_local",
            name: fallback.name,
            location_hint: fallback.location_hint,
            timezone: "UTC",
            created_at_ms: Date.now(),
          },
        ]);
        setActiveLocState(fallback);
        setOfflineFallback(true);
        setStatus("ready");
        return;
      }
      setStatus("signed_out");
    }
  }, []);

  useEffect(() => {
    void hydrate(getAuthToken());
  }, [hydrate]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await control.login({ email, password });
    setAuthToken(res.token);
    setToken(res.token);
    setUser(res.user);
    setOrg(res.org);
    setLocations(res.locations);
    setActiveLocState(pickActiveLocation(res.locations));
    setOfflineFallback(false);
    setStatus("ready");
  }, []);

  const signup = useCallback(
    async (input: {
      email: string;
      password: string;
      name: string;
      company_name?: string;
      warehouse_name?: string;
      location_hint?: LocationHint;
    }) => {
      const res = await control.signup(input);
      setAuthToken(res.token);
      setToken(res.token);
      setUser(res.user);
      setOrg(res.org);
      setLocations(res.locations);
      setActiveLocState(pickActiveLocation(res.locations));
      setOfflineFallback(false);
      setStatus("ready");
    },
    [],
  );

  const signInWithApiKey = useCallback(async (rawKey: string) => {
    const key = rawKey.trim();
    if (!key) throw new Error("Enter an API key.");
    try {
      const me = await control.me(key);
      setAuthToken(key);
      setToken(key);
      setUser(me.user);
      setOrg(me.org);
      setLocations(me.locations);
      setActiveLocState(pickActiveLocation(me.locations));
      setOfflineFallback(false);
      setStatus("ready");
    } catch (err) {
      throw new Error(explainError(err));
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      if (getAuthToken()) await control.logout();
    } catch {
      // Clear local session regardless of network errors.
    }
    setAuthToken(null);
    setToken(null);
    setUser(null);
    setOrg(null);
    setLocations([]);
    setActiveLocState(null);
    setOfflineFallback(false);
    setStatus("signed_out");
  }, []);

  const selectLocation = useCallback(
    (locationId: string) => {
      const match = locations.find((l) => l.location_id === locationId);
      if (!match) return;
      const next = toActive(match);
      setActiveLocation(next);
      setActiveLocState(next);
    },
    [locations],
  );

  const createLocation = useCallback(async (input: { name: string; location_hint: LocationHint }) => {
    const timezone = typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" : "UTC";
    const created = await control.createLocation({ name: input.name.trim(), location_hint: input.location_hint, timezone });
    setLocations((prev) => [...prev, created]);
    const next = toActive(created);
    setActiveLocation(next);
    setActiveLocState(next);
    return created;
  }, []);

  const renameLocation = useCallback(async (locationId: string, name: string) => {
    const updated = await control.updateLocation(locationId, { name: name.trim() });
    setLocations((prev) => prev.map((l) => (l.location_id === locationId ? updated : l)));
    setActiveLocState((curr) => {
      if (curr?.location_id !== locationId) return curr;
      const next = toActive(updated);
      setActiveLocation(next);
      return next;
    });
    return updated;
  }, []);

  const reloadSession = useCallback(() => hydrate(getAuthToken()), [hydrate]);

  return useMemo(
    () => ({
      status,
      token,
      user,
      org,
      locations,
      activeLocation,
      offlineFallback,
      login,
      signup,
      signInWithApiKey,
      logout,
      selectLocation,
      createLocation,
      renameLocation,
      reloadSession,
    }),
    [
      status,
      token,
      user,
      org,
      locations,
      activeLocation,
      offlineFallback,
      login,
      signup,
      signInWithApiKey,
      logout,
      selectLocation,
      createLocation,
      renameLocation,
      reloadSession,
    ],
  );
}
