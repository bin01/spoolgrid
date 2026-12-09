import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { PLAN_CATALOG, control, controlEnrollCommand, demoOverview, isControlOffline, normalizeOverview, normalizePlan, planPriceLabel } from "./controlApi";

afterEach(() => vi.unstubAllGlobals());

function stubFetch(handler: (url: string, init: RequestInit) => Response) {
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => handler(String(input), init));
  vi.stubGlobal("fetch", fn);
  return fn;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("plan catalog", () => {
  it("matches the v2 pricing tiers", () => {
    expect(PLAN_CATALOG.map((p) => [p.tier, planPriceLabel(p), p.printer_limit, p.scale_limit, p.monthly_print_limit])).toEqual([
      ["free", "$0", 1, 1, 500],
      ["starter", "$15", 2, 1, 15_000],
      ["warehouse", "$49", 10, 5, 150_000],
      ["3pl", "$149", 40, 20, null],
      ["integrator", "$99+", 250, 100, null],
    ]);
  });

  it("normalizes plan payloads with alternate price fields", () => {
    expect(normalizePlan({ tier: "3pl", price_cents: 14900 }).monthly_price_usd).toBe(149);
    expect(normalizePlan({ tier: "starter", monthly_price_usd: 15, monthly_print_limit: null }).monthly_print_limit).toBeNull();
    expect(normalizePlan({ tier: "bogus" }).tier).toBe("free");
  });
});

describe("org overview", () => {
  it("normalizes a sparse payload and falls back to the catalog", () => {
    const o = normalizeOverview({ org: { org_id: "org_dev", plan_tier: "warehouse", printer_limit: 10, scale_limit: 5 }, api_keys: [{ key_id: "k1", active: 1 }] });
    expect(o.org).toMatchObject({ org_id: "org_dev", name: "org_dev", parent_org_id: null, plan_tier: "warehouse", monthly_print_limit: null });
    expect(o.api_keys[0]).toMatchObject({ key_id: "k1", active: true });
    expect(o.plans).toHaveLength(PLAN_CATALOG.length);
  });

  it("ships a clearly labelled demo tenant for the offline preview", () => {
    const d = demoOverview(1_000_000_000_000);
    expect(d.org.org_id).toBe("org_dev");
    expect(d.sub_orgs.every((s) => s.parent_org_id === "org_dev")).toBe(true);
    expect(d.api_keys.every((k) => k.key_prefix.startsWith("sg_live_"))).toBe(true);
  });
});

describe("offline detection", () => {
  it("separates unreachable from API errors", () => {
    expect(isControlOffline(new TypeError("Failed to fetch"))).toBe(true);
    expect(isControlOffline(new DOMException("timeout", "TimeoutError"))).toBe(true);
    expect(isControlOffline(new ApiError("nope", 401, "UNAUTHORIZED", null))).toBe(false);
    expect(isControlOffline(new Error("x"))).toBe(false);
  });

  it("surfaces a network failure as offline", async () => {
    stubFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    const err = await control.getOrg().catch((e: unknown) => e);
    expect(isControlOffline(err)).toBe(true);
  });
});

describe("control client", () => {
  it("creates pairing codes with Bearer auth and falls back to a local enroll command", async () => {
    const fetch = stubFetch(() => json({ code: "K7P-492", expires_at_ms: 42 }));
    const res = await control.createPairingCode({ location_id: "loc_nj_3pl_01", station_id: "bench_04", location_hint: "enam" });
    expect(res).toEqual({ code: "K7P-492", expires_at_ms: 42, enroll_command: controlEnrollCommand("K7P-492") });
    expect(controlEnrollCommand("K7P-492", "http://127.0.0.1:8788")).toBe("spoolgrid-agent enroll --pair K7P-492 --control http://127.0.0.1:8788");
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toMatch(/\/v1\/pairing-codes$/);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer sg_dev_local_key");
    expect(JSON.parse(String(init?.body))).toEqual({ location_id: "loc_nj_3pl_01", station_id: "bench_04", location_hint: "enam" });
  });

  it("polls pairing status", async () => {
    stubFetch(() => json({ code: "K7P-492", status: "claimed", location_id: "loc", station_id: "bench_04", expires_at_ms: 1, claimed_agent_id: "agent_bench04", claimed_at_ms: 5 }));
    await expect(control.getPairingCode("K7P-492")).resolves.toMatchObject({ status: "claimed", claimed_agent_id: "agent_bench04" });
  });

  it("revokes keys with DELETE and maps error envelopes to ApiError", async () => {
    const fetch = stubFetch((_url, init) => (init.method === "DELETE" ? json({ revoked: true, key_id: "key_1" }) : json({ error: { code: "FORBIDDEN", message: "Not your org" } }, 403)));
    await expect(control.revokeApiKey("key_1")).resolves.toEqual({ revoked: true, key_id: "key_1" });
    expect(fetch.mock.calls[0]![1]?.method).toBe("DELETE");
    await expect(control.createSubOrg({ name: "x" })).rejects.toMatchObject({ status: 403, code: "FORBIDDEN", message: "Not your org" });
  });

  it("generates labels and rejects responses without a document", async () => {
    stubFetch(() => json({ document: { root: { type: "box" } }, standard: "amazon_fba", warnings: ["w"], source: "ai" }));
    await expect(control.generateLabel({ prompt: "FBA" })).resolves.toEqual({ document: { root: { type: "box" } }, standard: "amazon_fba", warnings: ["w"], source: "ai" });
    stubFetch(() => json({ nope: true }));
    await expect(control.generateLabel({ prompt: "FBA" })).rejects.toBeInstanceOf(ApiError);
  });
});
