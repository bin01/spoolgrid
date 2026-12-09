import { describe, expect, it, vi } from "vitest";
import openapi from "../openapi.json";
import {
  COMPLIANCE_STANDARDS,
  ControlPlaneClient,
  PLAN_TIERS,
  SpoolGridApiError,
  normalizePairingCode,
  type ApiKeyRecord,
  type ControlPlaneClientOptions,
  type LabelDocument,
  type LabelTemplate,
  type Org,
  type PlanSummary,
} from "../src/index.js";

// ---------------------------------------------------------------------------
// Fixtures & fetch mock
// ---------------------------------------------------------------------------

interface Call {
  url: URL;
  method: string;
  headers: Headers;
  body: unknown;
}

type Responder = (call: Call) => Response | Promise<Response>;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "X-Request-Id": "req_ctl", ...headers } });
}

function errorBody(code: string, message: string) {
  return { error: { code, message, request_id: "req_err" } };
}

function mockFetch(...responders: Responder[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call: Call = {
      url: new URL(String(input)),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const responder = responders[Math.min(calls.length - 1, responders.length - 1)];
    if (!responder) throw new Error("no responder");
    return responder(call);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

function client(fetchImpl: typeof fetch, over: Partial<ControlPlaneClientOptions> = {}) {
  return new ControlPlaneClient({
    apiKey: "sg_dev_local_key",
    baseUrl: "http://127.0.0.1:8788/",
    fetch: fetchImpl,
    retry: { baseDelayMs: 0, maxRetries: 2 },
    ...over,
  });
}

const org: Org = {
  org_id: "org_dev",
  parent_org_id: null,
  name: "Dev Warehouse Org",
  plan_tier: "warehouse",
  printer_limit: 10,
  scale_limit: 5,
  monthly_print_limit: 150_000,
  created_at_ms: 1_700_000_000_000,
};

const subOrg: Org = { ...org, org_id: "org_acme_3pl", parent_org_id: "org_dev", name: "Acme 3PL Customer", plan_tier: "starter", printer_limit: 2, scale_limit: 1, monthly_print_limit: 15_000 };

const key: ApiKeyRecord = { key_id: "key_01", org_id: "org_dev", label: "WMS prod", key_prefix: "sg_live_3f7c", active: true, created_at_ms: 1 };

const plan: PlanSummary = { tier: "3pl", name: "3PL", monthly_price_usd: 149, printer_limit: 40, scale_limit: 20, monthly_print_limit: null };

const doc: LabelDocument = {
  width_in: 4,
  height_in: 6,
  dpi: 203,
  variables: { sscc18: "106141411234567897" },
  root: { type: "box", children: [{ type: "barcode128", data: "(00){{sscc18}}", gs1: true }] },
};

const template: LabelTemplate = {
  template_id: "tpl_01",
  org_id: "org_dev",
  name: "Walmart carton",
  standard: "retail_gs1_sscc18",
  dsl_json: JSON.stringify(doc),
  version: 1,
  created_at_ms: 1,
  updated_at_ms: 1,
};

// ---------------------------------------------------------------------------
// Construction & transport
// ---------------------------------------------------------------------------

describe("ControlPlaneClient construction & transport", () => {
  it("rejects an empty apiKey but allows none (for unauthenticated pairing claims)", () => {
    expect(() => new ControlPlaneClient({ apiKey: "  " })).toThrow(SpoolGridApiError);
    expect(() => new ControlPlaneClient({ fetch: mockFetch().fetch })).not.toThrow();
  });

  it("refuses authenticated calls without an apiKey, without touching the network", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    const err = await new ControlPlaneClient({ fetch }).getOrg().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SpoolGridApiError);
    expect((err as SpoolGridApiError).code).toBe("CONFIGURATION_ERROR");
    expect(calls).toHaveLength(0);
  });

  it("strips trailing slashes from baseUrl and sends Bearer auth", async () => {
    const { fetch, calls } = mockFetch(() => json({ org, sub_orgs: [], locations: [], api_keys: [], plans: [] }));
    const c = client(fetch);
    expect(c.baseUrl).toBe("http://127.0.0.1:8788");
    await c.getOrg();
    expect(calls[0]!.url.toString()).toBe("http://127.0.0.1:8788/v1/org");
    expect(calls[0]!.headers.get("Authorization")).toBe("Bearer sg_dev_local_key");
    expect(calls[0]!.headers.get("Accept")).toBe("application/json");
  });

  it("health() is unauthenticated and normalizes the body", async () => {
    const { fetch, calls } = mockFetch(() => json({ ok: true, service: "spoolgrid-control", environment: "development", time_ms: 42 }));
    await expect(client(fetch).health()).resolves.toEqual({ ok: true, service: "spoolgrid-control", environment: "development", time_ms: 42 });
    expect(calls[0]!.headers.has("Authorization")).toBe(false);
  });

  it("retries idempotent GETs on 503 but never retries mutations", async () => {
    const get = mockFetch(
      () => json(errorBody("INTERNAL_ERROR", "warming up"), 503),
      () => json({ sub_orgs: [subOrg] }),
    );
    await expect(client(get.fetch).listSubOrgs()).resolves.toEqual([subOrg]);
    expect(get.calls).toHaveLength(2);

    const post = mockFetch(() => json(errorBody("INTERNAL_ERROR", "busy"), 503));
    const err = await client(post.fetch).createApiKey({ label: "x" }).catch((e: unknown) => e);
    expect((err as SpoolGridApiError).status).toBe(503);
    expect(post.calls).toHaveLength(1);
  });

  it("maps transport failures to NETWORK_ERROR", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof globalThis.fetch;
    const err = await client(fetch, { retry: { maxRetries: 0 } }).listTemplates().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SpoolGridApiError);
    expect((err as SpoolGridApiError).code).toBe("NETWORK_ERROR");
    expect((err as SpoolGridApiError).status).toBe(0);
  });

  it("maps timeouts to TIMEOUT", async () => {
    const fetch = vi.fn(
      (_: RequestInfo | URL, init: RequestInit = {}) =>
        new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    ) as unknown as typeof globalThis.fetch;
    const err = await client(fetch, { timeoutMs: 5, retry: { maxRetries: 0 } }).getOrg().catch((e: unknown) => e);
    expect((err as SpoolGridApiError).code).toBe("TIMEOUT");
  });

  it("surfaces structured error envelopes", async () => {
    const { fetch } = mockFetch(() => json(errorBody("UNAUTHORIZED", "Invalid API key"), 401));
    const err = (await client(fetch).getOrg().catch((e: unknown) => e)) as SpoolGridApiError;
    expect(err).toBeInstanceOf(SpoolGridApiError);
    expect(err).toMatchObject({ code: "UNAUTHORIZED", status: 401, message: "Invalid API key", requestId: "req_err" });
  });

  it("rejects non-JSON success bodies and malformed payloads with INVALID_RESPONSE", async () => {
    const html = mockFetch(() => new Response("<html>", { status: 200 }));
    expect(((await client(html.fetch).getOrg().catch((e: unknown) => e)) as SpoolGridApiError).code).toBe("INVALID_RESPONSE");
    const missing = mockFetch(() => json({ nope: true }));
    expect(((await client(missing.fetch).getOrg().catch((e: unknown) => e)) as SpoolGridApiError).code).toBe("INVALID_RESPONSE");
  });
});

// ---------------------------------------------------------------------------
// Orgs
// ---------------------------------------------------------------------------

describe("orgs & sub-orgs", () => {
  it("getOrg() returns org + defaults missing lists to []", async () => {
    const { fetch } = mockFetch(() => json({ org, plans: [plan] }));
    await expect(client(fetch).getOrg()).resolves.toEqual({ org, sub_orgs: [], locations: [], api_keys: [], plans: [plan] });
  });

  it("createSubOrg() posts the body and returns org + location", async () => {
    const location = { location_id: "loc_acme_01", org_id: subOrg.org_id, name: "Acme Reno", location_hint: "wnam", timezone: "America/Los_Angeles", created_at_ms: 2 };
    const { fetch, calls } = mockFetch(() => json({ org: subOrg, location }, 201));
    const res = await client(fetch).createSubOrg({ name: "Acme 3PL Customer", plan_tier: "starter", location_name: "Acme Reno", location_hint: "wnam" });
    expect(res).toEqual({ org: subOrg, location });
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.pathname).toBe("/v1/orgs/sub-orgs");
    expect(calls[0]!.body).toEqual({ name: "Acme 3PL Customer", plan_tier: "starter", location_name: "Acme Reno", location_hint: "wnam" });
  });

  it("createSubOrg() validates name locally", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    await expect(client(fetch).createSubOrg({ name: " " })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(calls).toHaveLength(0);
  });

  it("listSubOrgs()", async () => {
    const { fetch, calls } = mockFetch(() => json({ sub_orgs: [subOrg] }));
    await expect(client(fetch).listSubOrgs()).resolves.toEqual([subOrg]);
    expect(calls[0]!.url.pathname).toBe("/v1/orgs/sub-orgs");
    expect(calls[0]!.method).toBe("GET");
  });
});

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

describe("API keys", () => {
  it("createApiKey() returns the once-only secret and metadata", async () => {
    const { fetch, calls } = mockFetch(() => json({ api_key: "sg_live_0123456789abcdef0123456789abcdef", key }, 201));
    const res = await client(fetch).createApiKey({ label: "WMS prod", target_org_id: "org_acme_3pl", scopes: ["jobs:write"] });
    expect(res.api_key).toMatch(/^sg_live_/);
    expect(res.key).toEqual(key);
    expect(calls[0]!.body).toEqual({ label: "WMS prod", target_org_id: "org_acme_3pl", scopes: ["jobs:write"] });
  });

  it("listApiKeys() supports an org_id filter", async () => {
    const { fetch, calls } = mockFetch(() => json({ api_keys: [key] }));
    await expect(client(fetch).listApiKeys({ orgId: "org_acme_3pl" })).resolves.toEqual([key]);
    expect(calls[0]!.url.searchParams.get("org_id")).toBe("org_acme_3pl");
    await client(fetch).listApiKeys();
    expect(calls[1]!.url.search).toBe("");
  });

  it("revokeApiKey() sends DELETE with an encoded id", async () => {
    const { fetch, calls } = mockFetch(() => json({ revoked: true, key_id: "key/01" }));
    await expect(client(fetch).revokeApiKey("key/01")).resolves.toEqual({ revoked: true, key_id: "key/01" });
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url.pathname).toBe("/v1/api-keys/key%2F01");
  });

  it("revokeApiKey() surfaces 404 for another tenant's key", async () => {
    const { fetch } = mockFetch(() => json(errorBody("INVALID_REQUEST", "API key not found"), 404));
    await expect(client(fetch).revokeApiKey("key_other_org")).rejects.toMatchObject({ status: 404, message: "API key not found" });
  });
});

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

describe("pairing codes", () => {
  it("normalizes codes", () => {
    expect(normalizePairingCode(" k7p-492 ")).toBe("K7P-492");
    expect(() => normalizePairingCode("")).toThrow(SpoolGridApiError);
  });

  it("createPairingCode()", async () => {
    const body = { code: "K7P-492", expires_at_ms: 1_700_000_600_000, enroll_command: "spoolgrid-agent enroll --pair K7P-492 --control http://127.0.0.1:8788" };
    const { fetch, calls } = mockFetch(() => json(body, 201));
    await expect(client(fetch).createPairingCode({ location_id: "loc_nj_3pl_01", station_id: "bench_04", location_hint: "enam" })).resolves.toEqual(body);
    expect(calls[0]!.body).toEqual({ location_id: "loc_nj_3pl_01", station_id: "bench_04", location_hint: "enam" });
  });

  it("createPairingCode() synthesizes enroll_command when the server omits it", async () => {
    const { fetch } = mockFetch(() => json({ code: "K7P-492", expires_at_ms: 5 }, 201));
    const res = await client(fetch).createPairingCode({ location_id: "loc", station_id: "bench" });
    expect(res.enroll_command).toBe("spoolgrid-agent enroll --pair K7P-492 --control http://127.0.0.1:8788");
  });

  it("getPairingCode() polls pending → claimed", async () => {
    const pending = { code: "K7P-492", status: "pending", location_id: "loc", station_id: "bench_04", expires_at_ms: 9 };
    const claimed = { ...pending, status: "claimed", claimed_at_ms: 5, claimed_agent_id: "agent_bench04" };
    const { fetch, calls } = mockFetch(
      () => json(pending),
      () => json(claimed),
    );
    const c = client(fetch);
    await expect(c.getPairingCode("k7p-492")).resolves.toEqual(pending);
    await expect(c.getPairingCode("K7P-492")).resolves.toEqual(claimed);
    expect(calls[0]!.url.pathname).toBe("/v1/pairing-codes/K7P-492");
  });

  it("getPairingCode() rejects unknown statuses", async () => {
    const { fetch } = mockFetch(() => json({ code: "K7P-492", status: "weird" }));
    await expect(client(fetch).getPairingCode("K7P-492")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("claimPairingCode() is unauthenticated and returns relay coordinates", async () => {
    const claim = { agent_id: "agent_bench04", api_key: "sg_live_agent", relay_url: "ws://127.0.0.1:8787", location_id: "loc", location_hint: "enam", station_id: "bench_04" };
    const { fetch, calls } = mockFetch(() => json(claim));
    const res = await new ControlPlaneClient({ baseUrl: "http://127.0.0.1:8788", fetch }).claimPairingCode({ code: "k7p-492", hostname: "bench04-pc", os: "windows" });
    expect(res).toEqual(claim);
    expect(calls[0]!.headers.has("Authorization")).toBe(false);
    expect(calls[0]!.body).toEqual({ code: "K7P-492", hostname: "bench04-pc", os: "windows" });
  });

  it("claimPairingCode() surfaces 409 double-claims and 410 expiry without retrying", async () => {
    const conflict = mockFetch(() => json(errorBody("INVALID_REQUEST", "Pairing code already claimed"), 409));
    const err409 = (await client(conflict.fetch).claimPairingCode({ code: "K7P-492" }).catch((e: unknown) => e)) as SpoolGridApiError;
    expect(err409).toMatchObject({ status: 409, message: "Pairing code already claimed" });
    expect(conflict.calls).toHaveLength(1);

    const gone = mockFetch(() => new Response("", { status: 410 }));
    const err410 = (await client(gone.fetch).claimPairingCode({ code: "K7P-492" }).catch((e: unknown) => e)) as SpoolGridApiError;
    expect(err410).toBeInstanceOf(SpoolGridApiError);
    expect(err410.status).toBe(410);
    expect(err410.message).toContain("410");
  });
});

// ---------------------------------------------------------------------------
// Billing
// ---------------------------------------------------------------------------

describe("billing", () => {
  it("createBillingCheckout() returns test-mode previews", async () => {
    const { fetch, calls } = mockFetch(() => json({ mode: "test_preview", checkout_url: "http://127.0.0.1:8788/billing/preview?plan=3pl", plan }));
    const res = await client(fetch).createBillingCheckout({ plan_tier: "3pl", success_url: "http://localhost:5173/#tenants" });
    expect(res).toEqual({ mode: "test_preview", checkout_url: "http://127.0.0.1:8788/billing/preview?plan=3pl", plan });
    expect(calls[0]!.body).toEqual({ plan_tier: "3pl", success_url: "http://localhost:5173/#tenants" });
  });

  it("createBillingCheckout() passes Stripe mode through", async () => {
    const { fetch } = mockFetch(() => json({ mode: "stripe", checkout_url: "https://checkout.stripe.com/c/pay/cs_test_1", plan }));
    await expect(client(fetch).createBillingCheckout({ plan_tier: "3pl" })).resolves.toMatchObject({ mode: "stripe" });
  });
});

// ---------------------------------------------------------------------------
// Label studio
// ---------------------------------------------------------------------------

describe("label studio", () => {
  it("generateComplianceLabel()", async () => {
    const { fetch, calls } = mockFetch(() => json({ document: doc, standard: "retail_gs1_sscc18", warnings: ["used sample SSCC"], source: "deterministic" }));
    const res = await client(fetch).generateComplianceLabel({ prompt: "Walmart DC 6021 carton label", standard: "retail_gs1_sscc18", dpi: 203, retailer: "walmart" });
    expect(res).toEqual({ document: doc, standard: "retail_gs1_sscc18", warnings: ["used sample SSCC"], source: "deterministic" });
    expect(calls[0]!.body).toEqual({ prompt: "Walmart DC 6021 carton label", standard: "retail_gs1_sscc18", dpi: 203, retailer: "walmart" });
  });

  it("generateComplianceLabel() rejects responses without a document root", async () => {
    const { fetch } = mockFetch(() => json({ document: { width_in: 4 } }));
    await expect(client(fetch).generateComplianceLabel({ prompt: "x" })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("generateComplianceLabel() surfaces 422", async () => {
    const { fetch } = mockFetch(() => json(errorBody("TRANSCODE_FAILED", "Could not synthesize a valid label"), 422));
    await expect(client(fetch).generateComplianceLabel({ prompt: "x" })).rejects.toMatchObject({ status: 422, code: "TRANSCODE_FAILED" });
  });

  it("listTemplates()", async () => {
    const { fetch } = mockFetch(() => json({ templates: [template] }));
    await expect(client(fetch).listTemplates()).resolves.toEqual([template]);
  });

  it("saveTemplate() serializes LabelDocument objects", async () => {
    const { fetch, calls } = mockFetch(() => json({ template }, 201));
    await expect(client(fetch).saveTemplate({ name: "Walmart carton", standard: "retail_gs1_sscc18", dsl_json: doc })).resolves.toEqual(template);
    expect(calls[0]!.body).toEqual({ name: "Walmart carton", standard: "retail_gs1_sscc18", dsl_json: JSON.stringify(doc) });
  });

  it("saveTemplate() rejects invalid JSON strings locally", async () => {
    const { fetch, calls } = mockFetch(() => json({ template }));
    await expect(client(fetch).saveTemplate({ name: "x", standard: "internal_sku", dsl_json: "{nope" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(calls).toHaveLength(0);
  });

  it("updateTemplate() sends PUT and returns the bumped version", async () => {
    const { fetch, calls } = mockFetch(() => json({ template: { ...template, version: 2, name: "Walmart carton v2" } }));
    const res = await client(fetch).updateTemplate("tpl_01", { name: "Walmart carton v2", dsl_json: JSON.stringify(doc) });
    expect(res.version).toBe(2);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url.pathname).toBe("/v1/templates/tpl_01");
    expect(calls[0]!.body).toEqual({ name: "Walmart carton v2", dsl_json: JSON.stringify(doc) });
  });

  it("updateTemplate() omits name when not renaming", async () => {
    const { fetch, calls } = mockFetch(() => json({ template }));
    await client(fetch).updateTemplate("tpl_01", { dsl_json: doc });
    expect(calls[0]!.body).toEqual({ dsl_json: JSON.stringify(doc) });
  });

  it("deleteTemplate()", async () => {
    const { fetch, calls } = mockFetch(() => json({ deleted: true }));
    await expect(client(fetch).deleteTemplate("tpl_01")).resolves.toEqual({ deleted: true });
    expect(calls[0]!.method).toBe("DELETE");
  });

  it("deleteTemplate() surfaces cross-tenant 404", async () => {
    const { fetch } = mockFetch(() => json(errorBody("INVALID_REQUEST", "Template not found"), 404));
    await expect(client(fetch).deleteTemplate("tpl_other")).rejects.toMatchObject({ status: 404 });
  });
});

// ---------------------------------------------------------------------------
// OpenAPI contract
// ---------------------------------------------------------------------------

describe("openapi.json control plane", () => {
  const spec = openapi as unknown as Record<string, any>;

  it("documents every control-plane route with its own servers", () => {
    const expected: Array<[string, string, string]> = [
      ["/v1/org", "get", "getOrg"],
      ["/v1/orgs/sub-orgs", "post", "createSubOrg"],
      ["/v1/orgs/sub-orgs", "get", "listSubOrgs"],
      ["/v1/api-keys", "post", "createApiKey"],
      ["/v1/api-keys", "get", "listApiKeys"],
      ["/v1/api-keys/{key_id}", "delete", "revokeApiKey"],
      ["/v1/api-keys/{key_id}/revoke", "post", "revokeApiKeyViaPost"],
      ["/v1/pairing-codes", "post", "createPairingCode"],
      ["/v1/pairing-codes/{code}", "get", "getPairingCode"],
      ["/v1/pairing-codes/claim", "post", "claimPairingCode"],
      ["/v1/billing/checkout", "post", "createBillingCheckout"],
      ["/v1/studio/generate", "post", "generateComplianceLabel"],
      ["/v1/templates", "get", "listTemplates"],
      ["/v1/templates", "post", "saveTemplate"],
      ["/v1/templates/{template_id}", "put", "updateTemplate"],
      ["/v1/templates/{template_id}", "delete", "deleteTemplate"],
    ];
    for (const [path, method, operationId] of expected) {
      const item = spec.paths[path];
      expect(item?.[method]?.operationId, `${method.toUpperCase()} ${path}`).toBe(operationId);
      expect(item[method].servers.some((s: { url: string }) => s.url === "http://127.0.0.1:8788")).toBe(true);
    }
  });

  it("maps every ControlPlaneClient method to an operation", () => {
    const ids = new Set<string>();
    for (const item of Object.values<Record<string, any>>(spec.paths)) for (const op of Object.values<any>(item)) if (op?.operationId) ids.add(op.operationId);
    const methods = Object.getOwnPropertyNames(ControlPlaneClient.prototype).filter((m) => m !== "constructor");
    expect(methods.length).toBeGreaterThanOrEqual(16);
    for (const m of methods) expect(ids.has(m), m).toBe(true);
  });

  it("marks the pairing claim as unauthenticated and keeps enums in lock-step", () => {
    expect(spec.paths["/v1/pairing-codes/claim"].post.security).toEqual([]);
    expect(spec.components.schemas.PlanTier.enum).toEqual([...PLAN_TIERS]);
    expect(spec.components.schemas.ComplianceStandard.enum).toEqual([...COMPLIANCE_STANDARDS]);
  });

  it("mirrors label-dsl schema.rs node types", () => {
    const s = spec.components.schemas;
    expect(Object.keys(s.LabelNode.discriminator.mapping).sort()).toEqual(["barcode128", "box", "divider", "qr_code", "text"]);
    expect(Object.keys(s.LabelDocument.properties).sort()).toEqual(["dpi", "height_in", "padding_in", "root", "variables", "width_in"]);
    expect(Object.keys(s.BoxNode.properties).sort()).toEqual(
      ["align", "border_pt", "children", "direction", "gap_in", "grow", "height_in", "justify", "padding_in", "type", "width_in"],
    );
    expect(Object.keys(s.Barcode128Node.properties).sort()).toEqual(["data", "gs1", "height_in", "module_width_dots", "show_text", "type"]);
    for (const n of ["LabelDocument", "BoxNode", "TextNode", "Barcode128Node", "QrCodeNode", "DividerNode"]) expect(s[n].additionalProperties).toBe(false);
  });
});
