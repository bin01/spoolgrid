import { useCallback, useEffect, useState } from "react";
import { Pause, Play, Send, Trash2 } from "lucide-react";
import type { ControlPlaneView } from "../hooks/useControlPlane";
import { useOptimisticCollection } from "../hooks/useOptimisticCollection";
import { explainError } from "../lib/api";
import { control, isControlOffline, type WebhookRecord } from "../lib/controlApi";
import { formatRelative } from "../lib/format";
import { isOptimisticId, newOptimisticId } from "../lib/optimistic";
import { SectionTitle } from "./TenantAdmin";
import { useToast } from "./Toaster";
import { Badge, Button, Card, Code, CodeBlock, CopyButton, Disclosure, Empty, IconButton, Label, ProgressHairline, Status, Tag, cx, inputClass } from "./ui";

const EVENT_PRESETS: Array<{ id: string; label: string }> = [
  { id: "*", label: "All events" },
  { id: "job.completed", label: "Print completed" },
  { id: "job.held_printer_fault", label: "Print paused (fault)" },
  { id: "job.failed", label: "Print failed" },
  { id: "printer.faulted", label: "Printer faulted" },
  { id: "printer.online", label: "Printer recovered" },
  { id: "scale.reading", label: "Scale weight" },
];

const EVENT_LABELS = new Map(EVENT_PRESETS.map((e) => [e.id, e.label]));
const whId = (w: WebhookRecord) => w.webhook_id;

const VERIFY_SNIPPET = `import { verifyWebhookSignature } from "@spoolgrid/sdk";

const valid = await verifyWebhookSignature(
  rawBody,
  request.headers.get("SpoolGrid-Signature"),
  process.env.SPOOLGRID_WEBHOOK_SECRET!,
);`;

/** Stripe-style Webhook subscriptions manager with copy-once signing secrets and live test delivery. */
export function WebhooksSection({ controlPlane, now }: { controlPlane: ControlPlaneView; now: number }) {
  const toast = useToast();
  const live = controlPlane.status === "online";
  const [serverList, setServerList] = useState<WebhookRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [selectedEvents, setSelectedEvents] = useState<string[]>(["*"]);
  const [createdSecret, setCreatedSecret] = useState<{ secret: string; url: string } | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const pending = useOptimisticCollection<WebhookRecord>(whId);

  const reload = useCallback(async () => {
    if (!live) {
      setLoading(false);
      return;
    }
    try {
      setServerList(await control.listWebhooks());
    } catch (err) {
      if (isControlOffline(err)) void controlPlane.recheck();
      else toast.error("Couldn't load webhooks", explainError(err));
    } finally {
      setLoading(false);
    }
  }, [live, controlPlane, toast]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const webhooks = pending.view(serverList);

  const toggleEvent = (id: string) => {
    setSelectedEvents((prev) => {
      if (id === "*") return ["*"];
      const withoutAll = prev.filter((e) => e !== "*");
      if (withoutAll.includes(id)) {
        const next = withoutAll.filter((e) => e !== id);
        return next.length === 0 ? ["*"] : next;
      }
      return [...withoutAll, id];
    });
  };

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetUrl = url.trim();
    if (!targetUrl) return;
    const desc = description.trim();
    const events = [...selectedEvents];
    const settle = pending.insert({
      webhook_id: newOptimisticId(),
      org_id: "",
      url: targetUrl,
      description: desc,
      secret_preview: "whsec_…",
      events,
      active: true,
      created_at_ms: Date.now(),
      last_delivery_at_ms: null,
      last_delivery_status: null,
    });
    setUrl("");
    setDescription("");
    try {
      const res = await control.createWebhook({ url: targetUrl, description: desc || undefined, events });
      setServerList((prev) => [res.webhook, ...prev.filter((w) => w.webhook_id !== res.webhook.webhook_id)]);
      settle();
      setCreatedSecret({ secret: res.secret, url: res.webhook.url });
    } catch (err) {
      settle();
      setUrl(targetUrl);
      setDescription(desc);
      toast.error("Couldn't add webhook", explainError(err));
    }
  };

  const toggleActive = async (wh: WebhookRecord) => {
    const next = !wh.active;
    const settle = pending.patch(wh.webhook_id, { active: next });
    try {
      const updated = await control.updateWebhook(wh.webhook_id, { active: next });
      setServerList((prev) => prev.map((w) => (w.webhook_id === wh.webhook_id ? updated : w)));
      settle();
      toast.success(next ? "Webhook resumed" : "Webhook paused", wh.url);
    } catch (err) {
      settle();
      toast.error("Couldn't update webhook", explainError(err));
    }
  };

  const remove = async (wh: WebhookRecord) => {
    const settle = pending.remove(wh.webhook_id);
    try {
      await control.deleteWebhook(wh.webhook_id);
      setServerList((prev) => prev.filter((w) => w.webhook_id !== wh.webhook_id));
      settle();
      toast.success("Webhook deleted", wh.url);
    } catch (err) {
      settle();
      toast.error("Couldn't delete webhook", explainError(err));
    }
  };

  const sendTest = async (wh: WebhookRecord) => {
    setTestingId(wh.webhook_id);
    try {
      const res = await control.testWebhook(wh.webhook_id);
      setServerList((prev) =>
        prev.map((w) =>
          w.webhook_id === wh.webhook_id ? { ...w, last_delivery_at_ms: Date.now(), last_delivery_status: res.status } : w,
        ),
      );
      if (res.ok) {
        toast.success(`Test event delivered (HTTP ${res.status})`, `Answered in ${res.latency_ms} ms.`);
      } else {
        toast.error(`Test delivery failed${res.status ? ` (HTTP ${res.status})` : ""}`, res.error ?? "Check that your endpoint accepts POST JSON.");
      }
    } catch (err) {
      toast.error("Couldn't send test event", explainError(err));
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="space-y-5">
      <SectionTitle title="Webhooks">
        Receive signed HTTPS callbacks the moment a label prints, pauses on a lid fault, or a scale locks a weight. Every delivery carries an HMAC-SHA256 <Code>SpoolGrid-Signature</Code> header and retries automatically on 5xx errors.
      </SectionTitle>

      <Card>
        <form className="space-y-3 p-4" onSubmit={(e) => void create(e)}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_auto] sm:items-end">
            <div>
              <Label htmlFor="wh-url">Endpoint URL</Label>
              <input
                id="wh-url"
                type="url"
                required
                placeholder="https://api.yourapp.com/webhooks/spoolgrid"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                disabled={!live}
                className={cx(inputClass, "mt-1")}
              />
            </div>
            <div>
              <Label htmlFor="wh-desc">Label (optional)</Label>
              <input
                id="wh-desc"
                placeholder="e.g. Shopify fulfillment listener"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                disabled={!live}
                className={cx(inputClass, "mt-1")}
              />
            </div>
            <Button type="submit" variant="primary" disabled={!live || !url.trim()}>
              Add endpoint
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="mr-1 text-xs font-medium text-muted">Events:</span>
            {EVENT_PRESETS.map((ev) => {
              const active = selectedEvents.includes(ev.id);
              return (
                <button
                  key={ev.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleEvent(ev.id)}
                  className={cx(
                    "inline-flex h-6 items-center rounded-full border px-2.5 text-2xs font-medium transition-colors",
                    active ? "border-brand bg-brand-soft text-brand" : "border-line bg-surface text-muted hover:border-line-strong hover:text-ink",
                  )}
                >
                  {ev.label}
                </button>
              );
            })}
          </div>
        </form>

        {createdSecret && (
          <div className="border-t border-line bg-ok-soft px-4 py-3" role="alert">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-ok-ink">Copy your signing secret now. You won't see it again.</span>
              <Button size="sm" variant="ghost" onClick={() => setCreatedSecret(null)}>
                I've stored it
              </Button>
            </div>
            <div className="mt-2 flex items-center gap-2 rounded-md border border-line bg-surface py-1 pl-3 pr-1">
              <code className="min-w-0 flex-1 break-all font-mono text-xs text-ink">{createdSecret.secret}</code>
              <CopyButton value={createdSecret.secret} label="Copy secret" />
            </div>
            <p className="mt-1.5 text-xs text-muted">Used to verify deliveries to {createdSecret.url}.</p>
          </div>
        )}
      </Card>

      <div>
        <h3 className="text-sm font-semibold text-ink">
          Endpoints <span className="num font-normal text-muted">· {webhooks.length}</span>
        </h3>
        <Card className="mt-3 overflow-hidden">
          {loading ? (
            <div className="px-6 py-12 text-center text-sm text-muted">Loading webhooks…</div>
          ) : webhooks.length === 0 ? (
            <Empty title="No webhook endpoints yet">Add an HTTPS URL above to receive signed print and printer health events in real time.</Empty>
          ) : (
            <ul className="divide-y divide-line">
              {webhooks.map((wh) => {
                const creating = isOptimisticId(wh.webhook_id);
                return (
                  <li key={wh.webhook_id} className="relative flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Status tone={wh.active ? "ok" : "neutral"} className="font-mono text-xs font-medium">
                          {wh.url}
                        </Status>
                        {!wh.active && <Badge>Paused</Badge>}
                        {wh.last_delivery_status !== null && (
                          <Badge tone={wh.last_delivery_status >= 200 && wh.last_delivery_status < 300 ? "ok" : "bad"}>
                            HTTP {wh.last_delivery_status || "ERR"}
                          </Badge>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">
                        {wh.description && <span>{wh.description} ·</span>}
                        <span className="font-mono">{wh.secret_preview}</span>
                        {wh.last_delivery_at_ms && <span className="num">· last sent {formatRelative(wh.last_delivery_at_ms, now)}</span>}
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {wh.events.map((ev) => (
                          <Tag key={ev}>{EVENT_LABELS.get(ev) ?? ev}</Tag>
                        ))}
                      </div>
                    </div>
                    {!creating && (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          size="sm"
                          icon={<Send className="size-3.5" aria-hidden />}
                          loading={testingId === wh.webhook_id}
                          disabled={!live}
                          onClick={() => void sendTest(wh)}
                        >
                          Send test
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={wh.active ? <Pause className="size-3.5" aria-hidden /> : <Play className="size-3.5" aria-hidden />}
                          disabled={!live}
                          onClick={() => void toggleActive(wh)}
                        >
                          {wh.active ? "Pause" : "Resume"}
                        </Button>
                        <IconButton aria-label={`Delete webhook ${wh.url}`} title="Delete endpoint" onClick={() => void remove(wh)}>
                          <Trash2 className="size-3.5" aria-hidden />
                        </IconButton>
                      </div>
                    )}
                    {creating && <ProgressHairline />}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      <Disclosure summary="How to verify SpoolGrid webhook signatures" meta="TypeScript SDK">
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs text-muted">Constant-time HMAC-SHA256 verification with 5-minute replay protection.</span>
            <CopyButton value={VERIFY_SNIPPET} />
          </div>
          <CodeBlock>{VERIFY_SNIPPET}</CodeBlock>
        </div>
      </Disclosure>
    </div>
  );
}
