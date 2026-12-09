import { SpoolGridErrorCode } from "@spoolgrid/protocol";
import { z } from "zod";
import type { AuthContext } from "./auth";
import { HttpError, fromHex, invalid, logJson, notFound, randomHex, type ControlEnv } from "./http";
import { getOrg, type OrgRow } from "./orgs";
import { PLANS, PlanTierSchema, parsePlanTier, planSummary, type PlanTier } from "./plans";

export const STRIPE_TOLERANCE_SECONDS = 5 * 60;

const HttpUrlSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      return ["http:", "https:"].includes(new URL(value).protocol);
    } catch {
      return false;
    }
  }, "must be an http(s) URL");

export const CheckoutSchema = z
  .object({
    plan_tier: PlanTierSchema,
    success_url: HttpUrlSchema.optional(),
    cancel_url: HttpUrlSchema.optional(),
  })
  .strict();

export async function handleCheckout(
  env: ControlEnv,
  auth: AuthContext,
  body: z.infer<typeof CheckoutSchema>,
  origin: string,
) {
  const org = await getOrg(env, auth.orgId);
  if (!org) throw notFound("Organization", "org_not_found");
  const plan = PLANS[body.plan_tier];
  if (plan.price_cents_monthly === 0) {
    throw invalid("The free plan needs no checkout.", { reason: "plan_is_free" });
  }
  const successUrl = body.success_url ?? `${origin}/v1/billing/checkout/preview?status=success`;
  const cancelUrl = body.cancel_url ?? `${origin}/v1/billing/checkout/preview?status=cancelled`;

  if (!env.STRIPE_SECRET_KEY) {
    // Test mode: nothing is charged and no state changes. The preview URL
    // resolves to a public JSON summary of the selected plan.
    const sessionId = `cs_test_preview_${randomHex(12)}`;
    const preview = new URL(`${origin}/v1/billing/checkout/preview`);
    preview.searchParams.set("plan_tier", plan.tier);
    preview.searchParams.set("session_id", sessionId);
    return {
      mode: "test_preview" as const,
      livemode: false,
      session_id: sessionId,
      checkout_url: preview.toString(),
      org_id: org.org_id,
      plan: planSummary(plan.tier),
      success_url: successUrl,
      cancel_url: cancelUrl,
      note: "STRIPE_SECRET_KEY is not configured; this is a checkout preview and no payment will be taken.",
    };
  }

  const form = new URLSearchParams({
    mode: "subscription",
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: org.org_id,
    "metadata[org_id]": org.org_id,
    "metadata[plan_tier]": plan.tier,
    "subscription_data[metadata][org_id]": org.org_id,
    "subscription_data[metadata][plan_tier]": plan.tier,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(plan.price_cents_monthly),
    "line_items[0][price_data][recurring][interval]": "month",
    "line_items[0][price_data][product_data][name]": `SpoolGrid ${plan.name}`,
  });
  if (org.stripe_customer_id) form.set("customer", org.stripe_customer_id);

  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form,
    signal: AbortSignal.timeout(15_000),
  });
  const session = (await response.json().catch(() => null)) as
    | { id?: string; url?: string; livemode?: boolean; error?: { message?: string } }
    | null;
  if (!response.ok || !session?.id || !session.url) {
    logJson("error", "stripe checkout failed", { status: response.status, org_id: org.org_id });
    throw new HttpError(
      SpoolGridErrorCode.INTERNAL_ERROR,
      "Stripe could not create a checkout session.",
      { stripe_status: response.status, stripe_message: session?.error?.message },
      502,
    );
  }
  return {
    mode: "stripe" as const,
    livemode: session.livemode ?? false,
    session_id: session.id,
    checkout_url: session.url,
    org_id: org.org_id,
    plan: planSummary(plan.tier),
    success_url: successUrl,
    cancel_url: cancelUrl,
  };
}

/** Public: describes a plan for the test-mode checkout preview link. */
export function handleCheckoutPreview(url: URL) {
  const tier = parsePlanTier(url.searchParams.get("plan_tier"));
  return {
    preview: true,
    livemode: false,
    session_id: url.searchParams.get("session_id"),
    status: url.searchParams.get("status") ?? "open",
    plan: tier ? planSummary(tier) : null,
  };
}

const encoder = new TextEncoder();

/**
 * Verifies a `Stripe-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>...]`
 * header: HMAC-SHA256 over `<t>.<raw body>`, constant-time comparison, and a
 * replay window around `t`.
 */
export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowMs: number = Date.now(),
): Promise<{ ok: true } | { ok: false; status: 400 | 401; message: string }> {
  if (!header) return { ok: false, status: 400, message: "Missing Stripe-Signature header." };
  let timestamp: string | undefined;
  const candidates: Uint8Array[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name === "t") timestamp = value;
    if (name === "v1") {
      const bytes = fromHex(value);
      if (bytes?.byteLength === 32) candidates.push(bytes);
    }
  }
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || candidates.length === 0) {
    return { ok: false, status: 400, message: "Malformed Stripe-Signature header." };
  }

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${payload}`));
  let matched = false;
  for (const candidate of candidates) {
    // Both sides are exactly 32 bytes, as timingSafeEqual requires.
    if (crypto.subtle.timingSafeEqual(expected, candidate)) matched = true;
  }
  if (!matched) return { ok: false, status: 401, message: "Stripe signature verification failed." };

  // Checked after the MAC so an attacker cannot learn anything from the clock.
  const ageSeconds = Math.abs(nowMs / 1000 - Number.parseInt(timestamp, 10));
  if (ageSeconds > STRIPE_TOLERANCE_SECONDS) {
    return { ok: false, status: 401, message: "Stripe signature timestamp is outside the 5 minute tolerance." };
  }
  return { ok: true };
}

const StripeEventSchema = z.object({
  id: z.string().optional(),
  type: z.string(),
  data: z.object({ object: z.record(z.unknown()) }),
});

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function metadataOf(object: Record<string, unknown>): Record<string, unknown> {
  const metadata = object.metadata;
  return metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : {};
}

async function applyPlan(
  env: ControlEnv,
  orgId: string,
  tier: PlanTier,
  stripe: { customerId?: string | null; subscriptionId?: string | null; clearSubscription?: boolean },
): Promise<void> {
  const plan = PLANS[tier];
  await env.DB.prepare(
    `UPDATE orgs SET plan_tier = ?, printer_limit = ?, scale_limit = ?, monthly_print_limit = ?,
       stripe_customer_id = COALESCE(?, stripe_customer_id),
       stripe_subscription_id = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, stripe_subscription_id) END
     WHERE org_id = ?`,
  )
    .bind(
      plan.tier,
      plan.printer_limit,
      plan.scale_limit,
      plan.monthly_print_limit,
      stripe.customerId ?? null,
      stripe.clearSubscription ? 1 : 0,
      stripe.subscriptionId ?? null,
      orgId,
    )
    .run();
}

/** Finds the org a subscription event belongs to. */
async function orgForSubscription(env: ControlEnv, object: Record<string, unknown>): Promise<OrgRow | null> {
  const byMetadata = str(metadataOf(object).org_id);
  if (byMetadata) {
    const org = await getOrg(env, byMetadata);
    if (org) return org;
  }
  const subscriptionId = str(object.id);
  const customerId = str(object.customer);
  return env.DB.prepare(
    "SELECT * FROM orgs WHERE stripe_subscription_id = ?1 OR stripe_customer_id = ?2 ORDER BY (stripe_subscription_id = ?1) DESC LIMIT 1",
  )
    .bind(subscriptionId, customerId)
    .first<OrgRow>();
}

export async function handleStripeWebhook(env: ControlEnv, request: Request, payload: string) {
  const secret: string = env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    throw new HttpError(SpoolGridErrorCode.INTERNAL_ERROR, "Stripe webhook secret is not configured.");
  }
  const verdict = await verifyStripeSignature(payload, request.headers.get("Stripe-Signature"), secret);
  if (!verdict.ok) {
    throw new HttpError(
      verdict.status === 401 ? SpoolGridErrorCode.UNAUTHORIZED : SpoolGridErrorCode.INVALID_REQUEST,
      verdict.message,
      undefined,
      verdict.status,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    throw invalid("Webhook payload is not valid JSON.");
  }
  const parsed = StripeEventSchema.safeParse(raw);
  if (!parsed.success) throw invalid("Webhook payload is not a Stripe event.");
  const event = parsed.data;
  const object = event.data.object;

  // From here on the event is authentic. Anything we cannot act on is
  // acknowledged with 200 (`handled: false`) so Stripe does not retry forever.
  const ack = (handled: boolean, extra: Record<string, unknown> = {}) => {
    logJson("info", "stripe webhook", { event_id: event.id, type: event.type, handled, ...extra });
    return { received: true, handled, type: event.type, ...extra };
  };

  switch (event.type) {
    case "checkout.session.completed": {
      const metadata = metadataOf(object);
      const orgId = str(object.client_reference_id) ?? str(metadata.org_id);
      const tier = parsePlanTier(metadata.plan_tier);
      if (!orgId || !tier) return ack(false, { reason: "missing_org_or_plan_metadata" });
      const paymentStatus = str(object.payment_status);
      if (paymentStatus === "unpaid") return ack(false, { reason: "payment_not_completed" });
      if (!(await getOrg(env, orgId))) return ack(false, { reason: "org_not_found" });
      await applyPlan(env, orgId, tier, {
        customerId: str(object.customer),
        subscriptionId: str(object.subscription),
      });
      return ack(true, { org_id: orgId, plan_tier: tier });
    }
    case "customer.subscription.updated": {
      const org = await orgForSubscription(env, object);
      if (!org) return ack(false, { reason: "org_not_found" });
      const status = str(object.status);
      const stripeIds = { customerId: str(object.customer), subscriptionId: str(object.id) };
      if (status === "canceled" || status === "unpaid" || status === "incomplete_expired") {
        await applyPlan(env, org.org_id, "free", { ...stripeIds, clearSubscription: status !== "unpaid" });
        return ack(true, { org_id: org.org_id, plan_tier: "free" });
      }
      const tier = parsePlanTier(metadataOf(object).plan_tier);
      if ((status === "active" || status === "trialing") && tier) {
        await applyPlan(env, org.org_id, tier, stripeIds);
        return ack(true, { org_id: org.org_id, plan_tier: tier });
      }
      // e.g. past_due: Stripe is still retrying payment, keep the current plan.
      return ack(false, { org_id: org.org_id, reason: "no_plan_change" });
    }
    case "customer.subscription.deleted": {
      const org = await orgForSubscription(env, object);
      if (!org) return ack(false, { reason: "org_not_found" });
      await applyPlan(env, org.org_id, "free", { clearSubscription: true });
      return ack(true, { org_id: org.org_id, plan_tier: "free" });
    }
    default:
      return ack(false, { reason: "event_type_ignored" });
  }
}
