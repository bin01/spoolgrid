import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeGs1CheckDigit, type ApiErrorBody } from "@spoolgrid/protocol";
import worker from "../src/index";
import { sha256Hex, toHex, type ControlEnv } from "../src/http";
import { LabelDocumentSchema, lintLabelDocument, type LabelDocument, type LabelNode } from "../src/label-schema";
import { normalizePairingCode } from "../src/pairing";
import { PLANS } from "../src/plans";
import { buildSscc, parseBrief } from "../src/studio";

const BASE = "https://control.test";
const DEV_KEY = "sg_dev_local_key";

function api(path: string, init: RequestInit & { key?: string | null } = {}): Promise<Response> {
  const { key = DEV_KEY, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (key && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${key}`);
  if (rest.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return exports.default.fetch(new Request(`${BASE}${path}`, { ...rest, headers }));
}

function send(method: string, path: string, body: unknown, key: string | null = DEV_KEY): Promise<Response> {
  return api(path, { method, body: JSON.stringify(body), key });
}

async function ok<T = Record<string, any>>(response: Response | Promise<Response>, status = 200): Promise<T> {
  const res = await response;
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text) as T;
}

async function fails(response: Response | Promise<Response>, status: number): Promise<ApiErrorBody["error"]> {
  const res = await response;
  const body = (await res.json()) as ApiErrorBody;
  expect(res.status, JSON.stringify(body)).toBe(status);
  expect(body.error.code).toEqual(expect.any(String));
  expect(body.error.message).toEqual(expect.any(String));
  expect(body.error.request_id).toBe(res.headers.get("X-Request-Id"));
  return body.error;
}

/** Creates a sub-org of org_dev and an admin key for it. */
async function createTenant(name: string) {
  const { org, location } = await ok(send("POST", "/v1/orgs/sub-orgs", { name }), 201);
  const key = await ok(
    send("POST", "/v1/api-keys", { label: `${name} admin`, target_org_id: org.org_id, scopes: ["admin", "print"] }),
    201,
  );
  return { orgId: org.org_id as string, locationId: location.location_id as string, key: key.api_key as string, keyId: key.key_id as string };
}

function relayRecord(apiKey: string) {
  return sha256Hex(apiKey).then((hash) => env.API_KEYS.get(`key:${hash}`, "json"));
}

function collect(node: LabelNode, out: LabelNode[] = []): LabelNode[] {
  out.push(node);
  if (node.type === "box") for (const child of node.children ?? []) collect(child, out);
  return out;
}

function expectValidSscc(document: LabelDocument): string {
  const barcode = collect(document.root).find((n) => n.type === "barcode128" && n.data === "(00){{sscc}}");
  expect(barcode, "document has an SSCC-18 GS1-128 barcode").toMatchObject({ gs1: true });
  const sscc = document.variables?.sscc ?? "";
  expect(sscc).toMatch(/^\d{18}$/);
  expect(computeGs1CheckDigit(sscc.slice(0, 17))).toBe(Number(sscc[17]));
  return sscc;
}

function expectCompilable(document: unknown): LabelDocument {
  const parsed = LabelDocumentSchema.parse(document);
  expect(lintLabelDocument(parsed)).toEqual({ errors: [], warnings: [] });
  return parsed;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("org bootstrap", () => {
  it("auto-bootstraps org_dev and returns plan limits on GET /v1/org", async () => {
    expect((await api("/health", { key: null })).status).toBe(200);
    await fails(api("/v1/org", { key: null }), 401);
    await fails(api("/v1/org", { key: "sg_live_00000000000000000000000000000000" }), 401);

    const body = await ok(api("/v1/org"));
    expect(body.org).toMatchObject({
      org_id: "org_dev",
      parent_org_id: null,
      name: "Dev Warehouse Org",
      plan_tier: "warehouse",
      printer_limit: 10,
      scale_limit: 5,
      monthly_print_limit: 150000,
    });
    expect(body.limits).toEqual({ printer_limit: 10, scale_limit: 5, monthly_print_limit: 150000 });
    expect(body.plan).toMatchObject({ tier: "warehouse", monthly_price_usd: 49 });
    expect(body.plans.map((p: { tier: string; monthly_price_usd: number }) => [p.tier, p.monthly_price_usd])).toEqual([
      ["free", 0],
      ["starter", 15],
      ["warehouse", 49],
      ["3pl", 149],
      ["integrator", 99],
    ]);
    expect(body.locations).toEqual([expect.objectContaining({ location_id: "loc_dev", org_id: "org_dev" })]);
    expect(body.sub_orgs).toEqual(expect.any(Array));
    expect(JSON.stringify(body.api_keys)).not.toContain("key_hash");

    // Bootstrapping is idempotent.
    await ok(api("/v1/org"));
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM orgs WHERE org_id = 'org_dev'").first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("prices the v2 plan catalog exactly", () => {
    const row = (t: keyof typeof PLANS) => {
      const p = PLANS[t];
      return [p.price_cents_monthly, p.printer_limit, p.scale_limit, p.monthly_print_limit];
    };
    expect(row("free")).toEqual([0, 1, 1, 500]);
    expect(row("starter")).toEqual([1500, 2, 1, 15000]);
    expect(row("warehouse")).toEqual([4900, 10, 5, 150000]);
    expect(row("3pl")).toEqual([14900, 40, 20, null]);
    expect(row("integrator")).toEqual([9900, 250, 100, null]);
    expect(PLANS.integrator.included_sites).toBe(10);
  });

  it("answers CORS preflight and unknown routes consistently", async () => {
    const preflight = await api("/v1/api-keys", { method: "OPTIONS", key: null });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("DELETE");
    const missing = await api("/v1/nope");
    expect(missing.headers.get("Access-Control-Allow-Origin")).toBe("*");
    await fails(missing, 404);
    await fails(api("/v1/api-keys", { method: "POST", body: "{not json" }), 400);
  });
});

describe("sub-orgs and API keys", () => {
  it("creates a sub-org, mints a scoped key into relay-format KV, and revokes it immediately", async () => {
    const created = await ok(
      send("POST", "/v1/orgs/sub-orgs", {
        name: "Acme Fulfilment",
        plan_tier: "starter",
        location_name: "Reno DC",
        location_hint: "wnam",
      }),
      201,
    );
    expect(created.org).toMatchObject({
      parent_org_id: "org_dev",
      name: "Acme Fulfilment",
      plan_tier: "starter",
      printer_limit: 2,
      scale_limit: 1,
      monthly_print_limit: 15000,
    });
    expect(created.org.org_id).toMatch(/^org_[0-9a-f]{16}$/);
    expect(created.location).toMatchObject({ org_id: created.org.org_id, name: "Reno DC", location_hint: "wnam" });

    const listed = await ok(api("/v1/orgs/sub-orgs"));
    expect(listed.sub_orgs.map((o: { org_id: string }) => o.org_id)).toContain(created.org.org_id);

    // A sub-org can never out-rank the plan its parent pays for.
    await fails(send("POST", "/v1/orgs/sub-orgs", { name: "Too Big", plan_tier: "integrator" }), 400);

    const minted = await ok(
      send("POST", "/v1/api-keys", { label: "WMS integration", target_org_id: created.org.org_id, scopes: ["print"] }),
      201,
    );
    expect(minted.api_key).toMatch(/^sg_live_[0-9a-f]{32}$/);
    expect(minted).toMatchObject({ org_id: created.org.org_id, label: "WMS integration", scopes: ["print"], active: true });
    expect(minted.key_prefix).toBe(minted.api_key.slice(0, 12));
    expect(minted.key).toMatchObject({ key_id: minted.key_id, org_id: created.org.org_id, active: true });
    expect(JSON.stringify(minted.key)).not.toContain(minted.api_key);

    // Exactly what workers/relay/src/auth.ts reads: key:<sha256 hex> -> { orgId, keyId, active }.
    const hash = toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(minted.api_key)));
    expect(await env.API_KEYS.get(`key:${hash}`, "json")).toEqual({
      orgId: created.org.org_id,
      keyId: minted.key_id,
      active: true,
    });

    // D1 holds the digest only; no listing ever returns the secret.
    const stored = await env.DB.prepare("SELECT * FROM api_keys WHERE key_id = ?").bind(minted.key_id).first();
    expect(stored).toMatchObject({ key_hash: hash, active: 1 });
    expect(JSON.stringify(stored)).not.toContain(minted.api_key);
    const keys = await ok(api(`/v1/api-keys?org_id=${created.org.org_id}`));
    expect(keys.api_keys).toEqual([expect.objectContaining({ key_id: minted.key_id, active: true })]);
    expect(JSON.stringify(keys)).not.toContain(minted.api_key);
    expect(JSON.stringify(keys)).not.toContain(hash);

    // The minted key authenticates, limited to its scopes.
    expect((await ok(api("/v1/org", { key: minted.api_key }))).org.org_id).toBe(created.org.org_id);
    await fails(api("/v1/api-keys", { key: minted.api_key }), 403);

    const revoked = await ok(api(`/v1/api-keys/${minted.key_id}`, { method: "DELETE" }));
    expect(revoked).toMatchObject({ revoked: true, active: false, revoked_at_ms: expect.any(Number) });
    expect(await env.API_KEYS.get(`key:${hash}`)).toBeNull();
    expect(
      await env.DB.prepare("SELECT active, revoked_at_ms FROM api_keys WHERE key_id = ?").bind(minted.key_id).first(),
    ).toEqual({ active: 0, revoked_at_ms: revoked.revoked_at_ms });
    await fails(api("/v1/org", { key: minted.api_key }), 401);

    // The POST alias is idempotent and keeps the original revocation time.
    const again = await ok(api(`/v1/api-keys/${minted.key_id}/revoke`, { method: "POST" }));
    expect(again.revoked_at_ms).toBe(revoked.revoked_at_ms);
  });
});

describe("cross-tenant isolation", () => {
  it("stops org A from listing or revoking org B's keys and templates", async () => {
    const a = await createTenant("Tenant A");
    const b = await createTenant("Tenant B");
    const studio = await ok(send("POST", "/v1/studio/generate", { prompt: "internal SKU label" }, b.key));
    const { template } = await ok(
      send("POST", "/v1/templates", { name: "B's label", standard: "internal_sku", document: studio.document }, b.key),
      201,
    );

    // Keys: siblings, and a child reaching up to its parent.
    await fails(api(`/v1/api-keys?org_id=${b.orgId}`, { key: a.key }), 403);
    await fails(api("/v1/api-keys?org_id=org_dev", { key: a.key }), 403);
    await fails(api("/v1/api-keys?org_id=org_does_not_exist", { key: a.key }), 403);
    await fails(send("POST", "/v1/api-keys", { label: "sneaky", target_org_id: b.orgId }, a.key), 403);
    await fails(api(`/v1/api-keys/${b.keyId}`, { method: "DELETE", key: a.key }), 404);
    await fails(api(`/v1/api-keys/${b.keyId}/revoke`, { method: "POST", key: a.key }), 404);
    const ownKeys = await ok(api("/v1/api-keys", { key: a.key }));
    expect(ownKeys.api_keys.map((k: { key_id: string }) => k.key_id)).toEqual([a.keyId]);
    expect((await ok(api("/v1/orgs/sub-orgs", { key: a.key }))).sub_orgs).toEqual([]);

    // B's key survived every attempt, in D1 and in the relay's KV.
    expect(await relayRecord(b.key)).toEqual({ orgId: b.orgId, keyId: b.keyId, active: true });
    expect((await ok(api("/v1/org", { key: b.key }))).org.org_id).toBe(b.orgId);

    // Templates.
    expect((await ok(api("/v1/templates", { key: a.key }))).templates).toEqual([]);
    await fails(api(`/v1/templates/${template.template_id}`, { key: a.key }), 404);
    await fails(send("PUT", `/v1/templates/${template.template_id}`, { name: "hijacked" }, a.key), 404);
    await fails(api(`/v1/templates/${template.template_id}`, { method: "DELETE", key: a.key }), 404);
    // Not even the parent org reads a sub-org's templates through its own key.
    await fails(api(`/v1/templates/${template.template_id}`), 404);
    const intact = await ok(api(`/v1/templates/${template.template_id}`, { key: b.key }));
    expect(intact.template).toMatchObject({ name: "B's label", version: 1, org_id: b.orgId });

    // Pairing codes are private to the org that created them.
    const pairing = await ok(
      send("POST", "/v1/pairing-codes", { location_id: b.locationId, station_id: "pack-01" }, b.key),
      201,
    );
    await fails(api(`/v1/pairing-codes/${pairing.code}`, { key: a.key }), 404);
    await fails(send("POST", "/v1/pairing-codes", { location_id: b.locationId, station_id: "pack-01" }, a.key), 403);

    // The parent can manage its own sub-org's keys.
    await ok(api(`/v1/api-keys/${b.keyId}`, { method: "DELETE" }));
    expect(await relayRecord(b.key)).toBeNull();
  });
});

describe("pairing codes", () => {
  it("runs the full lifecycle: generate, poll, claim once, reject reuse and expiry", async () => {
    const created = await ok(
      send("POST", "/v1/pairing-codes", { location_id: "loc_dev", station_id: "pack-07" }),
      201,
    );
    expect(created.code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{3}-\d{3}$/);
    expect(created.expires_at_ms - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(created.expires_at_ms - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    expect(created.enroll_command).toBe(`spoolgrid-agent enroll --pair ${created.code} --control ${BASE}`);

    const pending = await ok(api(`/v1/pairing-codes/${created.code}`));
    expect(pending).toMatchObject({ status: "pending", location_id: "loc_dev", station_id: "pack-07" });
    expect(pending.claimed_agent_id).toBeUndefined();

    await fails(send("POST", "/v1/pairing-codes/claim", { code: "ZZZ-999" }, null), 404);

    // Public endpoint: no Authorization header; operators may type it loosely.
    const typed = created.code.toLowerCase().replace("-", " ");
    const claim = await ok(
      send("POST", "/v1/pairing-codes/claim", { code: typed, hostname: "PACK-07.warehouse.lan", os: "linux" }, null),
    );
    expect(claim).toMatchObject({
      agent_id: "agent-pack-07",
      relay_url: "ws://127.0.0.1:8787",
      location_id: "loc_dev",
      location_hint: "enam",
      station_id: "pack-07",
    });
    expect(claim.api_key).toMatch(/^sg_live_[0-9a-f]{32}$/);
    expect(await relayRecord(claim.api_key)).toEqual({ orgId: "org_dev", keyId: claim.key_id, active: true });

    // The agent credential is scoped: it cannot drive the control plane.
    const row = await env.DB.prepare("SELECT scopes_json FROM api_keys WHERE key_id = ?").bind(claim.key_id).first();
    expect(row).toEqual({ scopes_json: '["agent"]' });
    await fails(api("/v1/org", { key: claim.api_key }), 403);
    await fails(send("POST", "/v1/api-keys", { label: "escalate" }, claim.api_key), 403);

    const claimed = await ok(api(`/v1/pairing-codes/${created.code}`));
    expect(claimed).toMatchObject({
      status: "claimed",
      claimed_agent_id: "agent-pack-07",
      claimed_at_ms: expect.any(Number),
    });

    const second = await fails(send("POST", "/v1/pairing-codes/claim", { code: created.code }, null), 409);
    expect(second.details).toEqual({ reason: "pairing_code_already_claimed" });
    // Storage is shared across the tests in this file, so count this station's keys only.
    const keyCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE label LIKE '%/pack-07'").first<{ n: number }>();
    expect(keyCount?.n).toBe(1);

    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO pairing_codes (code, org_id, location_id, station_id, location_hint, expires_at_ms, created_at_ms)
       VALUES ('EXP-001', 'org_dev', 'loc_dev', 'pack-08', 'enam', ?, ?)`,
    )
      .bind(now - 1000, now - 11 * 60_000)
      .run();
    expect((await ok(api("/v1/pairing-codes/EXP-001"))).status).toBe("expired");
    const expired = await fails(send("POST", "/v1/pairing-codes/claim", { code: "EXP-001" }, null), 410);
    expect(expired.details).toEqual({ reason: "pairing_code_expired" });
  });

  it("hands a code to exactly one of several racing agents", async () => {
    const { code } = await ok(send("POST", "/v1/pairing-codes", { location_id: "loc_dev", station_id: "pack-09" }), 201);
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        send("POST", "/v1/pairing-codes/claim", { code, agent_id: `agent-racer-${i}` }, null),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
    const keys = await env.DB.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE label LIKE '%/pack-09'").first<{ n: number }>();
    expect(keys?.n).toBe(1);
  });

  it("registers new locations and normalises typed codes", async () => {
    const created = await ok(
      send("POST", "/v1/pairing-codes", { location_id: "wh-memphis", station_id: "pack-01", location_hint: "wnam" }),
      201,
    );
    expect(created.location_hint).toBe("wnam");
    const org = await ok(api("/v1/org"));
    expect(org.locations.map((l: { location_id: string }) => l.location_id)).toContain("wh-memphis");
    await fails(send("POST", "/v1/pairing-codes", { location_id: "loc_dev", station_id: "has space" }), 400);

    expect(normalizePairingCode("k7p492")).toBe("K7P-492");
    expect(normalizePairingCode(" K7P-492 ")).toBe("K7P-492");
    expect(normalizePairingCode("K7P-49")).toBeNull();
    expect(normalizePairingCode("KOP-492")).toBeNull(); // O is not in the alphabet
  });
});

describe("Stripe billing", () => {
  const SECRET = "whsec_dev_local_secret";

  async function sign(payload: string, timestamp: number, secret = SECRET): Promise<string> {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`));
    return `t=${timestamp},v1=${toHex(mac)}`;
  }

  function webhook(payload: string, signature?: string): Promise<Response> {
    return api("/v1/billing/webhook", {
      method: "POST",
      key: null,
      body: payload,
      headers: signature ? { "Stripe-Signature": signature } : {},
    });
  }

  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const dbOrg = (orgId: string) => env.DB.prepare("SELECT * FROM orgs WHERE org_id = ?").bind(orgId).first();

  it("verifies webhook signatures, upgrades on checkout and downgrades on cancellation", async () => {
    const tenant = await createTenant("Billing Tenant");
    await env.DB.prepare(
      "UPDATE orgs SET plan_tier = 'free', printer_limit = 1, scale_limit = 1, monthly_print_limit = 500 WHERE org_id = ?",
    )
      .bind(tenant.orgId)
      .run();

    const completed = JSON.stringify({
      id: "evt_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_1",
          client_reference_id: tenant.orgId,
          customer: "cus_123",
          subscription: "sub_123",
          payment_status: "paid",
          metadata: { org_id: tenant.orgId, plan_tier: "3pl" },
        },
      },
    });
    const t = nowSeconds();
    const good = await sign(completed, t);

    await fails(webhook(completed), 400); // no header
    await fails(webhook(completed, "garbage"), 400);
    await fails(webhook(completed, `t=${t},v1=nothex`), 400);
    await fails(webhook(completed, await sign(completed, t, "whsec_wrong")), 401);
    await fails(webhook(completed.replace('"3pl"', '"integrator"'), good), 401); // tampered body
    await fails(webhook(completed, good.replace(`t=${t}`, `t=${t + 1}`)), 401); // tampered timestamp
    await fails(webhook(completed, await sign(completed, t - 10 * 60)), 401); // replayed after 10 minutes
    expect(await dbOrg(tenant.orgId)).toMatchObject({ plan_tier: "free", stripe_customer_id: null });

    expect(await ok(webhook(completed, good))).toMatchObject({ received: true, handled: true, plan_tier: "3pl" });
    expect(await dbOrg(tenant.orgId)).toMatchObject({
      plan_tier: "3pl",
      printer_limit: 40,
      scale_limit: 20,
      monthly_print_limit: null,
      stripe_customer_id: "cus_123",
      stripe_subscription_id: "sub_123",
    });
    expect((await ok(api("/v1/org", { key: tenant.key }))).limits).toEqual({
      printer_limit: 40,
      scale_limit: 20,
      monthly_print_limit: null,
    });

    // Plan change, matched by subscription id alone; a rotated secret's extra v1 is tolerated.
    const updated = JSON.stringify({
      id: "evt_2",
      type: "customer.subscription.updated",
      data: { object: { id: "sub_123", customer: "cus_123", status: "active", metadata: { plan_tier: "starter" } } },
    });
    const rotated = `${await sign(updated, nowSeconds())},v1=${"0".repeat(64)}`;
    expect(await ok(webhook(updated, rotated))).toMatchObject({ handled: true, plan_tier: "starter" });
    expect(await dbOrg(tenant.orgId)).toMatchObject({ plan_tier: "starter", printer_limit: 2, monthly_print_limit: 15000 });

    const deleted = JSON.stringify({
      id: "evt_3",
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_123", customer: "cus_123", status: "canceled" } },
    });
    expect(await ok(webhook(deleted, await sign(deleted, nowSeconds())))).toMatchObject({ handled: true, plan_tier: "free" });
    expect(await dbOrg(tenant.orgId)).toMatchObject({
      plan_tier: "free",
      printer_limit: 1,
      scale_limit: 1,
      monthly_print_limit: 500,
      stripe_customer_id: "cus_123",
      stripe_subscription_id: null,
    });

    // Authentic events we cannot act on are acknowledged, never retried.
    const unknownOrg = completed.replaceAll(tenant.orgId, "org_missing");
    expect(await ok(webhook(unknownOrg, await sign(unknownOrg, nowSeconds())))).toMatchObject({ handled: false });
    const other = JSON.stringify({ id: "evt_4", type: "invoice.paid", data: { object: {} } });
    expect(await ok(webhook(other, await sign(other, nowSeconds())))).toMatchObject({ handled: false });
  });

  it("returns a test-mode checkout preview when Stripe is not configured", async () => {
    const checkout = await ok(send("POST", "/v1/billing/checkout", { plan_tier: "3pl" }));
    expect(checkout).toMatchObject({
      mode: "test_preview",
      livemode: false,
      org_id: "org_dev",
      plan: { tier: "3pl", monthly_price_usd: 149, printer_limit: 40, monthly_print_limit: null },
    });
    expect(checkout.session_id).toMatch(/^cs_test_preview_/);
    const preview = await ok(api(new URL(checkout.checkout_url).pathname + new URL(checkout.checkout_url).search, { key: null }));
    expect(preview).toMatchObject({ preview: true, plan: { tier: "3pl" } });

    await fails(send("POST", "/v1/billing/checkout", { plan_tier: "free" }), 400);
    await fails(send("POST", "/v1/billing/checkout", { plan_tier: "enterprise" }), 400);
    await fails(send("POST", "/v1/billing/checkout", { plan_tier: "starter", success_url: "javascript:alert(1)" }), 400);
    expect(await dbOrg("org_dev")).toMatchObject({ plan_tier: "warehouse" });
  });

  it("creates a real Stripe Checkout session when STRIPE_SECRET_KEY is set", async () => {
    await ok(api("/v1/org")); // bootstrap org_dev
    const calls: { url: string; auth: string | null; form: URLSearchParams }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      calls.push({
        url: request.url,
        auth: request.headers.get("Authorization"),
        form: new URLSearchParams(await request.text()),
      });
      return Response.json({ id: "cs_live_abc", url: "https://checkout.stripe.com/c/pay/cs_live_abc", livemode: true });
    });
    const stripeEnv = Object.assign(Object.create(env), { STRIPE_SECRET_KEY: "sk_test_123" }) as ControlEnv;
    const response = await worker.fetch(
      new Request(`${BASE}/v1/billing/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${DEV_KEY}` },
        body: JSON.stringify({ plan_tier: "warehouse", success_url: "https://app.example.com/done" }),
      }),
      stripeEnv,
    );
    expect(await ok(response)).toMatchObject({
      mode: "stripe",
      session_id: "cs_live_abc",
      checkout_url: "https://checkout.stripe.com/c/pay/cs_live_abc",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(calls[0]!.auth).toBe("Bearer sk_test_123");
    expect(Object.fromEntries(calls[0]!.form)).toMatchObject({
      mode: "subscription",
      client_reference_id: "org_dev",
      "metadata[plan_tier]": "warehouse",
      "subscription_data[metadata][org_id]": "org_dev",
      "line_items[0][price_data][unit_amount]": "4900",
      success_url: "https://app.example.com/done",
    });
  });
});

describe("AI compliance label studio", () => {
  it("generates valid Walmart/Target GS1-128 and Amazon FBA documents and versions templates", async () => {
    const walmart = await ok(
      send("POST", "/v1/studio/generate", {
        prompt:
          "Walmart carton label, PO 4500987654, dept 92, DC 6094, store 0042, SKU 000787420, carton 3 of 12, qty 24, company prefix 0614141 serial 42",
        standard: "retail_gs1_sscc18",
      }),
    );
    expect(walmart).toMatchObject({ standard: "retail_gs1_sscc18", source: "deterministic" });
    expect(walmart.warnings).toEqual(expect.arrayContaining([expect.stringContaining("WALMART")]));
    const walmartDoc = expectCompilable(walmart.document);
    expect(walmartDoc).toMatchObject({ width_in: 4, height_in: 6, dpi: 203 });
    expect(walmartDoc.variables).toMatchObject({
      po_number: "4500987654",
      department: "92",
      dc_number: "6094",
      store_number: "0042",
      item_number: "000787420",
      carton_number: "3",
      carton_count: "12",
      carton_quantity: "24",
      ship_to_name: "WALMART DC 6094",
    });
    // Extension digit 0 + prefix 0614141 + serial reference 000000042 + Mod-10 check digit.
    expect(expectValidSscc(walmartDoc)).toBe(`00614141000000042${computeGs1CheckDigit("00614141000000042")}`);
    const texts = collect(walmartDoc.root).flatMap((n) => (n.type === "text" ? [n.content] : []));
    expect(texts).toEqual(expect.arrayContaining(["PO: {{po_number}}", "WMT ITEM: {{item_number}}", "SSCC-18"]));
    expect(collect(walmartDoc.root).some((n) => n.type === "barcode128" && n.data === "(420){{ship_to_postal}}")).toBe(true);

    // Retailer and standard inferred from the prompt; dpi from the request.
    const target = await ok(
      send("POST", "/v1/studio/generate", {
        prompt: "GS1-128 compliance label for Target, PO# 0012345678, department 049, SSCC 006141411234567890",
        dpi: 300,
      }),
    );
    expect(target).toMatchObject({ standard: "retail_gs1_sscc18", source: "deterministic" });
    const targetDoc = expectCompilable(target.document);
    expect(targetDoc.dpi).toBe(300);
    expect(targetDoc.variables).toMatchObject({ po_number: "0012345678", department: "049" });
    expect(targetDoc.variables?.ship_to_name).toContain("TARGET");
    expect(expectValidSscc(targetDoc)).toBe("006141411234567890");

    // A wrong check digit is corrected and called out, never printed.
    const bad = await ok(
      send("POST", "/v1/studio/generate", { prompt: "Costco pallet label SSCC 106141411234567890", standard: "retail_gs1_sscc18" }),
    );
    expect(expectValidSscc(expectCompilable(bad.document))).toBe("106141411234567897");
    expect(bad.warnings).toEqual(expect.arrayContaining([expect.stringContaining("invalid check digit")]));

    const fba = await ok(
      send("POST", "/v1/studio/generate", {
        prompt: "Amazon FBA box label for shipment FBA15K7P492Q, FNSKU X00ABC1234, SKU WIDGET-12, box 2 of 5, with SSCC",
      }),
    );
    expect(fba).toMatchObject({ standard: "amazon_fba", source: "deterministic" });
    const fbaDoc = expectCompilable(fba.document);
    expect(fbaDoc.variables).toMatchObject({
      shipment_id: "FBA15K7P492Q",
      fba_box_id: "FBA15K7P492QU000002",
      fnsku: "X00ABC1234",
      sku: "WIDGET-12",
      carton_number: "2",
      carton_count: "5",
    });
    expectValidSscc(fbaDoc);
    expect(collect(fbaDoc.root).some((n) => n.type === "barcode128" && n.data === "{{fba_box_id}}" && !n.gs1)).toBe(true);

    await fails(send("POST", "/v1/studio/generate", { prompt: "" }), 400);
    await fails(send("POST", "/v1/studio/generate", { prompt: "x", standard: "ups_worldship" }), 400);
    await fails(send("POST", "/v1/studio/generate", { prompt: "x", dpi: 600 }), 400);

    // Persist, then edit: every PUT bumps the version.
    // The SDK and dashboard post the document as a `dsl_json` string.
    const created = await ok(
      send("POST", "/v1/templates", {
        name: "Walmart carton",
        standard: walmart.standard,
        dsl_json: JSON.stringify(walmart.document),
      }),
      201,
    );
    const saved = created.template;
    expect(created.warnings).toEqual([]);
    expect(saved).toMatchObject({ name: "Walmart carton", standard: "retail_gs1_sscc18", version: 1, org_id: "org_dev" });
    expect(saved.document).toEqual(walmart.document);
    expect(JSON.parse(saved.dsl_json)).toEqual(walmart.document);
    const stored = await env.DB.prepare("SELECT dsl_json, version FROM label_templates WHERE template_id = ?")
      .bind(saved.template_id)
      .first<{ dsl_json: string; version: number }>();
    expect(JSON.parse(stored!.dsl_json)).toEqual(walmart.document);

    const { template: renamed } = await ok(send("PUT", `/v1/templates/${saved.template_id}`, { name: "Walmart carton v2" }));
    expect(renamed).toMatchObject({ name: "Walmart carton v2", version: 2 });
    expect(renamed.document).toEqual(walmart.document);
    const { template: redrawn } = await ok(send("PUT", `/v1/templates/${saved.template_id}`, { document: target.document }));
    expect(redrawn).toMatchObject({ name: "Walmart carton v2", version: 3 });
    expect(redrawn.document).toEqual(target.document);
    expect(redrawn.updated_at_ms).toBeGreaterThanOrEqual(saved.updated_at_ms);

    const list = await ok(api("/v1/templates"));
    expect(list.templates).toEqual([expect.objectContaining({ template_id: saved.template_id, version: 3 })]);

    // Documents the Rust compiler would reject never reach D1.
    const unknownField = { ...walmart.document, root: { type: "text", content: "x", colour: "red" } };
    await fails(send("PUT", `/v1/templates/${saved.template_id}`, { document: unknownField }), 400);
    const badSscc = { ...walmart.document, variables: { ...walmart.document.variables, sscc: "106141411234567890" } };
    await fails(send("POST", "/v1/templates", { name: "bad", document: badSscc }), 400);
    await fails(send("PUT", `/v1/templates/${saved.template_id}`, {}), 400);
    await fails(send("PUT", `/v1/templates/${saved.template_id}`, { dsl_json: "{not json" }), 400);
    await fails(send("PUT", `/v1/templates/${saved.template_id}`, { dsl_json: JSON.stringify(badSscc) }), 400);
    await fails(send("POST", "/v1/templates", { name: "no label" }), 400);
    await fails(
      send("POST", "/v1/templates", { name: "both", document: walmart.document, dsl_json: walmart.document }),
      400,
    );
    expect((await ok(api(`/v1/templates/${saved.template_id}`))).template.version).toBe(3);

    await ok(api(`/v1/templates/${saved.template_id}`, { method: "DELETE" }));
    await fails(api(`/v1/templates/${saved.template_id}`), 404);
  });

  it("covers the remaining standards and prompt-derived sizes", async () => {
    const shipping = await ok(send("POST", "/v1/studio/generate", { prompt: "UPS shipping label, tracking 1Z999AA10123456784" }));
    expect(shipping.standard).toBe("shipping_4x6");
    expect(expectCompilable(shipping.document).variables).toMatchObject({ carrier: "UPS", tracking_number: "1Z999AA10123456784" });

    const sku = await ok(send("POST", "/v1/studio/generate", { prompt: "bin label 50 x 25 mm for SKU AB-1044 at 300 dpi" }));
    expect(sku.standard).toBe("internal_sku");
    expect(expectCompilable(sku.document)).toMatchObject({ width_in: 1.969, height_in: 0.984, dpi: 300, variables: { sku: "AB-1044" } });

    const oversize = await ok(send("POST", "/v1/studio/generate", { prompt: "shipping label 20 x 30 in" }));
    expect(oversize.document).toMatchObject({ width_in: 4, height_in: 6 });
    expect(oversize.warnings).toEqual(expect.arrayContaining([expect.stringContaining("outside the printable range")]));

    // Prose is never mistaken for field values.
    expect(parseBrief({ prompt: "Kroger label with PO and dept fields and a store number" }).fields).toMatchObject({
      po: undefined,
      dept: undefined,
      store: undefined,
    });
    const warnings: string[] = [];
    expect(buildSscc({ sscc: "10614141123456789" }, warnings)).toBe("106141411234567897");
    expect(buildSscc({ companyPrefix: "0614141", serial: "123456789" }, warnings)).toBe(
      `00614141123456789${computeGs1CheckDigit("00614141123456789")}`,
    );
    expect(warnings).toEqual([]);
  });

  it("uses the model when ANTHROPIC_API_KEY is set and falls back safely on invalid output", async () => {
    let reply = "";
    const requests: { url: string; headers: Headers; body: any }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push({ url: request.url, headers: request.headers, body: await request.json() });
      return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: reply }] });
    });
    const aiEnv = Object.assign(Object.create(env), { ANTHROPIC_API_KEY: "sk-ant-test" }) as ControlEnv;
    const generate = async () =>
      ok(
        await worker.fetch(
          new Request(`${BASE}/v1/studio/generate`, {
            method: "POST",
            headers: { Authorization: `Bearer ${DEV_KEY}` },
            body: JSON.stringify({ prompt: "Target carton label, PO 12345", standard: "retail_gs1_sscc18" }),
          }),
          aiEnv,
        ),
      );

    const custom: LabelDocument = {
      width_in: 4,
      height_in: 6,
      dpi: 203,
      padding_in: 0.1,
      variables: { sscc: "106141411234567897", po: "12345" },
      root: {
        type: "box",
        direction: "column",
        children: [
          { type: "text", content: "TARGET  PO {{po}}", font_pt: 14, bold: true },
          { type: "barcode128", data: "(00){{sscc}}", height_in: 1.25, module_width_dots: 4, gs1: true },
        ],
      },
    };
    reply = "```json\n" + JSON.stringify(custom) + "\n```";
    const ai = await generate();
    expect(ai).toMatchObject({ source: "ai", standard: "retail_gs1_sscc18" });
    expect(ai.document).toEqual(custom);
    expect(requests[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(requests[0]!.headers.get("x-api-key")).toBe("sk-ant-test");
    expect(requests[0]!.body).toMatchObject({ model: "claude-opus-5-5", max_tokens: 16000 });
    expect(requests[0]!.body.messages[0].content).toContain("Target carton label, PO 12345");

    // Unknown field (deny_unknown_fields), bad check digit, prose: all fall back.
    const invalidReplies = [
      JSON.stringify({ ...custom, root: { type: "text", content: "hi", color: "red" } }),
      JSON.stringify({ ...custom, variables: { ...custom.variables, sscc: "106141411234567890" } }),
      "I'm sorry, I can't produce that label.",
    ];
    for (const invalidReply of invalidReplies) {
      reply = invalidReply;
      const fallback = await generate();
      expect(fallback.source).toBe("deterministic");
      expect(fallback.warnings[0]).toContain("AI synthesis was not used");
      expectValidSscc(expectCompilable(fallback.document));
      expect(fallback.document.variables.po_number).toBe("12345");
    }
  });
});

describe("user accounts, sessions & warehouses CRUD", () => {
  it("signs up, syncs session to shared KV, logs in, reads /me, and revokes on logout", async () => {
    const signup = await ok(
      send(
        "POST",
        "/v1/auth/signup",
        {
          email: "Alice@Example.com",
          password: "correct-horse-battery",
          name: "Alice Rivera",
          company_name: "Rivera Fulfillment",
          warehouse_name: "Oakland Hub",
          location_hint: "wnam",
        },
        null,
      ),
      201,
    );

    expect(signup.token).toMatch(/^sg_sess_[0-9a-f]{48}$/);
    expect(signup.user).toMatchObject({ email: "alice@example.com", name: "Alice Rivera", role: "owner" });
    expect(signup.org).toMatchObject({ name: "Rivera Fulfillment", plan_tier: "free" });
    expect(signup.locations).toHaveLength(1);
    expect(signup.locations[0]).toMatchObject({ name: "Oakland Hub", location_hint: "wnam" });

    // Session token is immediately synced to shared KV for workers/relay.
    expect(await relayRecord(signup.token)).toMatchObject({ orgId: signup.org.org_id, active: true });

    // Duplicate email (case-insensitive) is rejected with 409.
    const dup = await fails(
      send("POST", "/v1/auth/signup", { email: "alice@example.com", password: "another-password", name: "Dup" }, null),
      409,
    );
    expect(dup.details).toMatchObject({ reason: "email_already_registered" });

    // /v1/auth/me works with the session token.
    const me = await ok(api("/v1/auth/me", { key: signup.token }));
    expect(me).toMatchObject({
      auth_type: "session",
      user: { email: "alice@example.com", name: "Alice Rivera" },
      org: { org_id: signup.org.org_id },
    });
    expect(me.locations).toHaveLength(1);

    // Wrong password and unknown email both return 401.
    await fails(send("POST", "/v1/auth/login", { email: "alice@example.com", password: "wrong-password" }, null), 401);
    await fails(send("POST", "/v1/auth/login", { email: "nobody@example.com", password: "wrong-password" }, null), 401);

    // Valid login mints a second working session.
    const login = await ok(
      send("POST", "/v1/auth/login", { email: "ALICE@example.com", password: "correct-horse-battery" }, null),
      200,
    );
    expect(login.token).not.toBe(signup.token);
    expect(await relayRecord(login.token)).toMatchObject({ orgId: signup.org.org_id, active: true });

    // Logout immediately invalidates that session in D1 AND removes it from shared KV.
    await ok(send("POST", "/v1/auth/logout", {}, login.token), 200);
    await fails(api("/v1/auth/me", { key: login.token }), 401);
    expect(await relayRecord(login.token)).toBeNull();

    // First session remains valid.
    await ok(api("/v1/auth/me", { key: signup.token }));
  });

  it("supports full warehouse locations CRUD with strict tenant isolation", async () => {
    const a = await ok(
      send("POST", "/v1/auth/signup", { email: "org-a@test.dev", password: "password-1234", name: "Org A" }, null),
      201,
    );
    const b = await ok(
      send("POST", "/v1/auth/signup", { email: "org-b@test.dev", password: "password-1234", name: "Org B" }, null),
      201,
    );

    expect(a.locations).toEqual([]);

    const created = await ok(
      send("POST", "/v1/locations", { name: "Home Office", location_hint: "wnam", timezone: "America/Los_Angeles" }, a.token),
      201,
    );
    expect(created.location).toMatchObject({
      org_id: a.org.org_id,
      name: "Home Office",
      location_hint: "wnam",
      timezone: "America/Los_Angeles",
    });

    const locId = created.location.location_id as string;
    const listed = await ok(api("/v1/locations", { key: a.token }));
    expect(listed.locations.map((l: { location_id: string }) => l.location_id)).toEqual([locId]);

    // Org B cannot rename or delete Org A's warehouse.
    await fails(send("PATCH", `/v1/locations/${locId}`, { name: "Hijacked" }, b.token), 404);
    await fails(api(`/v1/locations/${locId}`, { method: "DELETE", key: b.token }), 404);

    // Org A can rename and pair against its own warehouse, then delete it.
    const renamed = await ok(send("PATCH", `/v1/locations/${locId}`, { name: "SF Fulfillment Desk" }, a.token));
    expect(renamed.location.name).toBe("SF Fulfillment Desk");

    const pair = await ok(
      send("POST", "/v1/pairing-codes", { location_id: locId, station_id: "snehals_desk", location_hint: "wnam" }, a.token),
      201,
    );
    expect(pair).toMatchObject({ location_id: locId, station_id: "snehals_desk", location_hint: "wnam" });

    await ok(api(`/v1/locations/${locId}`, { method: "DELETE", key: a.token }));
    const afterDelete = await ok(api("/v1/locations", { key: a.token }));
    expect(afterDelete.locations).toEqual([]);
  });
});

describe("webhooks, SSRF protection, password rotation & rate limits", () => {
  it("manages webhook endpoints, syncs to shared KV, signs test deliveries, and isolates tenants", async () => {
    const a = await ok(
      send("POST", "/v1/auth/signup", { email: "wh-a@test.dev", password: "password-1234", name: "WH A" }, null),
      201,
    );
    const b = await ok(
      send("POST", "/v1/auth/signup", { email: "wh-b@test.dev", password: "password-1234", name: "WH B" }, null),
      201,
    );

    const created = await ok(
      send(
        "POST",
        "/v1/webhooks",
        {
          url: "https://hooks.example.com/spoolgrid",
          description: "WMS fulfillment updates",
          events: ["job.completed", "job.held_printer_fault"],
        },
        a.token,
      ),
      201,
    );
    expect(created.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(created.webhook).toMatchObject({
      url: "https://hooks.example.com/spoolgrid",
      events: ["job.completed", "job.held_printer_fault"],
      active: true,
    });

    // Shared KV immediately mirrors active subscriptions for workers/relay.
    const kvSubs = (await env.API_KEYS.get(`wh_org:${a.org.org_id}`, "json")) as Array<{
      webhook_id: string;
      secret: string;
      url: string;
    }>;
    expect(kvSubs).toHaveLength(1);
    expect(kvSubs[0]).toMatchObject({
      webhook_id: created.webhook.webhook_id,
      secret: created.secret,
      url: "https://hooks.example.com/spoolgrid",
    });

    // Tenant B cannot toggle, test, or delete Tenant A's webhook.
    await fails(send("PATCH", `/v1/webhooks/${created.webhook.webhook_id}`, { active: false }, b.token), 404);
    await fails(api(`/v1/webhooks/${created.webhook.webhook_id}`, { method: "DELETE", key: b.token }), 404);

    // Test delivery signs with `SpoolGrid-Signature: t=...,v1=...`.
    let capturedHeaders: Headers | null = null;
    let capturedBody = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      capturedHeaders = new Headers(init?.headers);
      capturedBody = String(init?.body ?? "");
      return new Response("ok", { status: 200 });
    });
    const testRes = await ok(send("POST", `/v1/webhooks/${created.webhook.webhook_id}/test`, {}, a.token));
    fetchSpy.mockRestore();
    expect(testRes).toMatchObject({ ok: true, status: 200 });
    expect(capturedHeaders!.get("SpoolGrid-Signature")).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(capturedHeaders!.get("X-SpoolGrid-Event")).toBe("webhook.test");
    expect(JSON.parse(capturedBody)).toMatchObject({ type: "webhook.test", org_id: a.org.org_id });

    // Pausing removes it from shared KV; deleting cleans up D1.
    await ok(send("PATCH", `/v1/webhooks/${created.webhook.webhook_id}`, { active: false }, a.token));
    expect(await env.API_KEYS.get(`wh_org:${a.org.org_id}`, "json")).toBeNull();
    await ok(api(`/v1/webhooks/${created.webhook.webhook_id}`, { method: "DELETE", key: a.token }));
    const listed = await ok(api("/v1/webhooks", { key: a.token }));
    expect(listed.webhooks).toEqual([]);
  });

  it("blocks SSRF webhook targets in production and attaches security headers", async () => {
    const { assertSafeWebhookUrl } = await import("../src/security");
    expect(() => assertSafeWebhookUrl("http://hooks.example.com/cb", false)).toThrow(/HTTPS/);
    expect(() => assertSafeWebhookUrl("https://169.254.169.254/latest/meta-data", false)).toThrow(/private networks/);
    expect(() => assertSafeWebhookUrl("https://127.0.0.1/internal", false)).toThrow(/localhost/);
    expect(() => assertSafeWebhookUrl("https://10.0.0.5/hook", false)).toThrow(/private networks/);
    expect(() => assertSafeWebhookUrl("https://user:pass@hooks.example.com/cb", false)).toThrow(/credentials/);
    expect(assertSafeWebhookUrl("https://hooks.example.com/spoolgrid", false).hostname).toBe("hooks.example.com");

    const res = await api("/health", { key: null });
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("changes password, revokes other sessions, and rate-limits repeated failed logins", async () => {
    const s1 = await ok(
      send("POST", "/v1/auth/signup", { email: "pw@test.dev", password: "old-password-1", name: "PW User" }, null),
      201,
    );
    const s2 = await ok(
      send("POST", "/v1/auth/login", { email: "pw@test.dev", password: "old-password-1" }, null),
      200,
    );

    const changed = await ok(
      send("POST", "/v1/auth/password", { current_password: "old-password-1", new_password: "new-password-2" }, s1.token),
    );
    expect(changed).toMatchObject({ updated: true, revoked_other_sessions: 1 });

    // Other session is revoked in both D1 and KV; current session still works.
    await fails(api("/v1/auth/me", { key: s2.token }), 401);
    expect(await relayRecord(s2.token)).toBeNull();
    await ok(api("/v1/auth/me", { key: s1.token }));

    // New password works, old password rejected.
    await fails(send("POST", "/v1/auth/login", { email: "pw@test.dev", password: "old-password-1" }, null), 401);
    await ok(send("POST", "/v1/auth/login", { email: "pw@test.dev", password: "new-password-2" }, null));

    // Repeated failed logins from one IP hit HTTP 429 RATE_LIMITED.
    for (let i = 0; i < 12; i++) {
      await api("/v1/auth/login", {
        method: "POST",
        key: null,
        headers: { "CF-Connecting-IP": "198.51.100.77" },
        body: JSON.stringify({ email: "ratelimit@test.dev", password: "wrong-password" }),
      });
    }
    const limited = await fails(
      api("/v1/auth/login", {
        method: "POST",
        key: null,
        headers: { "CF-Connecting-IP": "198.51.100.77" },
        body: JSON.stringify({ email: "ratelimit@test.dev", password: "wrong-password" }),
      }),
      429,
    );
    expect(limited.code).toBe("RATE_LIMITED");
  });
});
