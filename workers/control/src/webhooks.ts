import { z } from "zod";
import type { AuthContext } from "./auth";
import { invalid, logJson, newId, notFound, randomHex, type ControlEnv } from "./http";
import { assertSafeWebhookUrl, signWebhookPayload } from "./security";

export const WEBHOOK_EVENT_TYPES = [
  "*",
  "job.created",
  "job.completed",
  "job.held_printer_fault",
  "job.held_agent_offline",
  "job.failed",
  "job.cancelled",
  "printer.faulted",
  "printer.online",
  "scale.reading",
] as const;

export const WebhookEventTypeSchema = z.enum(WEBHOOK_EVENT_TYPES);
export type SubscribedWebhookEvent = z.infer<typeof WebhookEventTypeSchema>;

interface WebhookRow {
  webhook_id: string;
  org_id: string;
  url: string;
  description: string;
  secret: string;
  events_json: string;
  active: number;
  created_at_ms: number;
  last_delivery_at_ms: number | null;
  last_delivery_status: number | null;
}

export interface WebhookPublic {
  webhook_id: string;
  org_id: string;
  url: string;
  description: string;
  secret_preview: string;
  events: SubscribedWebhookEvent[];
  active: boolean;
  created_at_ms: number;
  last_delivery_at_ms: number | null;
  last_delivery_status: number | null;
}

export interface KvWebhookEntry {
  webhook_id: string;
  url: string;
  secret: string;
  events: string[];
  active: boolean;
}

export const CreateWebhookSchema = z
  .object({
    url: z.string().trim().min(1).max(2048),
    description: z.string().trim().max(200).optional(),
    events: z.array(WebhookEventTypeSchema).min(1).max(16).optional(),
  })
  .strict();

export const UpdateWebhookSchema = z
  .object({
    url: z.string().trim().min(1).max(2048).optional(),
    description: z.string().trim().max(200).optional(),
    events: z.array(WebhookEventTypeSchema).min(1).max(16).optional(),
    active: z.boolean().optional(),
  })
  .strict();

function parseEvents(raw: string): SubscribedWebhookEvent[] {
  try {
    const parsed = z.array(WebhookEventTypeSchema).safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.length > 0 ? parsed.data : ["*"];
  } catch {
    return ["*"];
  }
}

function toPublic(row: WebhookRow): WebhookPublic {
  return {
    webhook_id: row.webhook_id,
    org_id: row.org_id,
    url: row.url,
    description: row.description,
    secret_preview: `${row.secret.slice(0, 12)}…`,
    events: parseEvents(row.events_json),
    active: row.active === 1,
    created_at_ms: row.created_at_ms,
    last_delivery_at_ms: row.last_delivery_at_ms,
    last_delivery_status: row.last_delivery_status,
  };
}

/** Syncs all active webhook subscriptions for an org into shared KV so workers/relay reads them in 1 lookup. */
export async function syncOrgWebhooksToKv(env: ControlEnv, orgId: string): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT webhook_id, url, secret, events_json, active FROM webhooks WHERE org_id = ? AND active = 1 ORDER BY created_at_ms",
  )
    .bind(orgId)
    .all<Pick<WebhookRow, "webhook_id" | "url" | "secret" | "events_json" | "active">>();

  const kvKey = `wh_org:${orgId}`;
  if (results.length === 0) {
    await env.API_KEYS.delete(kvKey);
    return;
  }
  const entries: KvWebhookEntry[] = results.map((r) => ({
    webhook_id: r.webhook_id,
    url: r.url,
    secret: r.secret,
    events: parseEvents(r.events_json),
    active: r.active === 1,
  }));
  await env.API_KEYS.put(kvKey, JSON.stringify(entries));
}

export async function handleListWebhooks(env: ControlEnv, auth: AuthContext) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM webhooks WHERE org_id = ? ORDER BY created_at_ms DESC",
  )
    .bind(auth.orgId)
    .all<WebhookRow>();
  return { webhooks: results.map(toPublic) };
}

export async function handleCreateWebhook(
  env: ControlEnv,
  auth: AuthContext,
  body: z.infer<typeof CreateWebhookSchema>,
) {
  const countRow = await env.DB.prepare("SELECT COUNT(*) as c FROM webhooks WHERE org_id = ?")
    .bind(auth.orgId)
    .first<{ c: number }>();
  if ((countRow?.c ?? 0) >= 20) {
    throw invalid("An organization can configure up to 20 webhook endpoints.");
  }

  const parsedUrl = assertSafeWebhookUrl(body.url, env.ENVIRONMENT === "development");
  const events: SubscribedWebhookEvent[] = body.events ? [...new Set(body.events)] : ["*"];
  const now = Date.now();
  const row: WebhookRow = {
    webhook_id: newId("wh"),
    org_id: auth.orgId,
    url: parsedUrl.toString(),
    description: body.description ?? "",
    secret: `whsec_${randomHex(24)}`,
    events_json: JSON.stringify(events),
    active: 1,
    created_at_ms: now,
    last_delivery_at_ms: null,
    last_delivery_status: null,
  };

  await env.DB.prepare(
    `INSERT INTO webhooks
       (webhook_id, org_id, url, description, secret, events_json, active, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
  )
    .bind(row.webhook_id, row.org_id, row.url, row.description, row.secret, row.events_json, now)
    .run();

  await syncOrgWebhooksToKv(env, auth.orgId);
  logJson("info", "webhook created", { org_id: auth.orgId, webhook_id: row.webhook_id, events });
  return { webhook: toPublic(row), secret: row.secret };
}

export async function handleUpdateWebhook(
  env: ControlEnv,
  auth: AuthContext,
  webhookId: string,
  body: z.infer<typeof UpdateWebhookSchema>,
) {
  const existing = await env.DB.prepare("SELECT * FROM webhooks WHERE webhook_id = ? AND org_id = ?")
    .bind(webhookId, auth.orgId)
    .first<WebhookRow>();
  if (!existing) throw notFound("Webhook", "webhook_not_found");

  const nextUrl = body.url
    ? assertSafeWebhookUrl(body.url, env.ENVIRONMENT === "development").toString()
    : existing.url;
  const nextDesc = body.description ?? existing.description;
  const nextEvents = body.events ? JSON.stringify([...new Set(body.events)]) : existing.events_json;
  const nextActive = body.active !== undefined ? (body.active ? 1 : 0) : existing.active;

  await env.DB.prepare(
    "UPDATE webhooks SET url = ?, description = ?, events_json = ?, active = ? WHERE webhook_id = ? AND org_id = ?",
  )
    .bind(nextUrl, nextDesc, nextEvents, nextActive, webhookId, auth.orgId)
    .run();

  await syncOrgWebhooksToKv(env, auth.orgId);
  return {
    webhook: toPublic({
      ...existing,
      url: nextUrl,
      description: nextDesc,
      events_json: nextEvents,
      active: nextActive,
    }),
  };
}

export async function handleDeleteWebhook(env: ControlEnv, auth: AuthContext, webhookId: string) {
  const result = await env.DB.prepare("DELETE FROM webhooks WHERE webhook_id = ? AND org_id = ?")
    .bind(webhookId, auth.orgId)
    .run();
  if (result.meta.changes === 0) throw notFound("Webhook", "webhook_not_found");
  await syncOrgWebhooksToKv(env, auth.orgId);
  return { deleted: true, webhook_id: webhookId };
}

export async function handleTestWebhook(env: ControlEnv, auth: AuthContext, webhookId: string) {
  const row = await env.DB.prepare("SELECT * FROM webhooks WHERE webhook_id = ? AND org_id = ?")
    .bind(webhookId, auth.orgId)
    .first<WebhookRow>();
  if (!row) throw notFound("Webhook", "webhook_not_found");

  assertSafeWebhookUrl(row.url, env.ENVIRONMENT === "development");
  const eventId = newId("evt");
  const now = Date.now();
  const payload = JSON.stringify({
    event_id: eventId,
    type: "webhook.test",
    org_id: auth.orgId,
    timestamp_ms: now,
    data: {
      webhook_id: row.webhook_id,
      message: "Test event from SpoolGrid. Verify the SpoolGrid-Signature header with your signing secret.",
    },
  });
  const signature = await signWebhookPayload(payload, row.secret, Math.floor(now / 1000));
  const started = Date.now();
  let status = 0;
  let ok = false;
  let error: string | undefined;

  try {
    const res = await fetch(row.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "SpoolGrid-Webhooks/1.0",
        "SpoolGrid-Signature": signature,
        "X-SpoolGrid-Event": "webhook.test",
        "X-SpoolGrid-Delivery": eventId,
      },
      body: payload,
      signal: AbortSignal.timeout(8_000),
    });
    status = res.status;
    ok = res.ok;
    if (!ok) error = `Endpoint returned HTTP ${res.status}.`;
  } catch (err) {
    error = err instanceof Error ? err.message : "Could not reach webhook endpoint.";
  }

  const latencyMs = Math.max(1, Date.now() - started);
  await env.DB.prepare(
    "UPDATE webhooks SET last_delivery_at_ms = ?, last_delivery_status = ? WHERE webhook_id = ? AND org_id = ?",
  )
    .bind(now, status, webhookId, auth.orgId)
    .run();

  return { ok, status, latency_ms: latencyMs, event_id: eventId, ...(error ? { error } : {}) };
}
