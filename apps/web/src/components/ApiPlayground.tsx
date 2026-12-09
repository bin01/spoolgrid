import { useMemo, useState } from "react";
import { Play, Terminal } from "lucide-react";
import { RELAY_HTTP, type ActiveLocation } from "../config";
import type { RelayView } from "../hooks/useRelay";
import { explainError, extractJobs, rawRequest, type RawResponse } from "../lib/api";
import { buildEndpoints, type Lang } from "../lib/snippets";
import { SectionTitle } from "./TenantAdmin";
import { useToast } from "./Toaster";
import { Badge, Button, Card, Code, CopyButton, Empty, Label, Segmented, cx } from "./ui";

function highlight(line: string, lang: Lang): string {
  if (lang === "ts" && line.startsWith("+ ")) return "bg-ok-soft text-ok-ink";
  if (lang === "ts" && line.startsWith("- ")) return "bg-bad-soft text-bad-ink";
  if (line.trimStart().startsWith("//") || line.trimStart().startsWith("#")) return "text-subtle";
  return "text-ink";
}

export function ApiPlayground({
  activeLocation,
  upsertJobs,
  relayAvailable,
  onInspectJob,
}: {
  activeLocation: ActiveLocation;
  upsertJobs: RelayView["upsertJobs"];
  relayAvailable: boolean;
  onInspectJob?: (jobId: string) => void;
}) {
  const toast = useToast();
  const endpoints = useMemo(() => buildEndpoints(activeLocation), [activeLocation]);
  const [activeId, setActiveId] = useState(endpoints[0]!.id);
  const [lang, setLang] = useState<Lang>("curl");
  const [responses, setResponses] = useState<Record<string, { res?: RawResponse; error?: string; at: number }>>({});
  const endpoint = endpoints.find((e) => e.id === activeId) ?? endpoints[0]!;
  const snippet = endpoint.snippets[lang];
  const response = responses[endpoint.id];

  const run = async () => {
    const req = endpoint.build();
    try {
      const res = await rawRequest(req.url, { method: endpoint.method, headers: req.headers, body: req.body });
      setResponses((r) => ({ ...r, [endpoint.id]: { res, at: Date.now() } }));
      const jobs = extractJobs(res.body);
      if (jobs.length > 0) {
        upsertJobs(jobs);
        toast.success(
          `${endpoint.title} responded (${res.status})`,
          `${jobs.length === 1 ? "1 print job" : `${jobs.length} print jobs`} dispatched in ${res.ms} ms.`,
          onInspectJob ? { label: "Inspect →", onClick: () => onInspectJob(jobs[0]!.job_id) } : undefined,
        );
      }
    } catch (err) {
      setResponses((r) => ({ ...r, [endpoint.id]: { error: explainError(err), at: Date.now() } }));
    }
  };

  return (
    <div className="space-y-5">
      <SectionTitle title="Quickstart & migration">
        Copy-pasteable requests against your relay at <Code>{RELAY_HTTP}</Code>. Run any request live and inspect the resulting print right away, or swap two lines in an existing PrintNode client.
      </SectionTitle>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        <nav className="space-y-2" aria-label="API endpoints">
          {endpoints.map((e) => {
            const active = activeId === e.id;
            return (
              <button
                key={e.id}
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => setActiveId(e.id)}
                className={cx(
                  "w-full rounded-lg border px-3.5 py-3 text-left transition-colors",
                  active ? "border-brand bg-brand-soft/60" : "border-line bg-surface hover:border-line-strong hover:bg-tint/60",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-ink">{e.title}</span>
                  {e.badge && <Badge tone={e.badge === "Native" ? "neutral" : "ok"}>{e.badge}</Badge>}
                </div>
                <div className="mt-1.5 flex items-center gap-1.5 font-mono text-2xs">
                  <span className={cx("font-semibold", e.method === "POST" ? "text-warn-ink" : "text-brand")}>{e.method}</span>
                  <span className="truncate text-muted">{e.path}</span>
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-muted">{e.blurb}</p>
              </button>
            );
          })}
        </nav>

        <div className="min-w-0 space-y-4">
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-3.5 py-2.5">
              <Segmented
                ariaLabel="Snippet language"
                size="sm"
                value={lang}
                onChange={setLang}
                options={[
                  { value: "curl", label: "cURL" },
                  { value: "ts", label: "TypeScript" },
                ]}
              />
              <div className="flex items-center gap-1.5">
                <CopyButton value={snippet} />
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Play className="size-3.5" aria-hidden />}
                  disabled={!relayAvailable}
                  title={relayAvailable ? `Send ${endpoint.method} ${endpoint.path}` : "The print service isn't reachable right now"}
                  onClick={run}
                >
                  Run request
                </Button>
              </div>
            </div>
            <pre className="max-h-[400px] overflow-auto bg-tint py-3 font-mono text-xs leading-5">
              {snippet.split("\n").map((line, i) => (
                <div key={i} className={cx("px-4", highlight(line, lang))}>
                  {line || " "}
                </div>
              ))}
            </pre>
            <div className="border-t border-line bg-surface px-4 py-2 text-2xs text-subtle">
              Long ZPL and base64 payloads are shortened above for readability. <span className="font-medium text-muted">Run request</span> always sends the full body.
            </div>
          </Card>

          <Card className="overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
              <div className="flex items-center gap-2">
                <Terminal className="size-4 text-subtle" aria-hidden />
                <span className="text-sm font-semibold text-ink">Response</span>
              </div>
              {response?.res && (
                <div className="flex items-center gap-2">
                  <Badge tone={response.res.ok ? "ok" : "bad"}>{response.res.status}</Badge>
                  <span className="num font-mono text-xs text-muted">{response.res.ms} ms</span>
                  {response.res.headers["x-request-id"] && <Code>req {response.res.headers["x-request-id"]}</Code>}
                </div>
              )}
            </div>
            {!response ? (
              <Empty title="No request sent yet">Run a request above to inspect the status code, latency, and JSON response from your relay.</Empty>
            ) : response.error ? (
              <div className="px-4 py-4">
                <Label>Request failed</Label>
                <p className="mt-1 font-mono text-xs text-bad-ink">{response.error}</p>
                <p className="mt-2 text-xs text-muted">
                  Running locally? Start the relay with <Code>pnpm dev:relay</Code>.
                </p>
              </div>
            ) : (
              <pre className="max-h-[340px] overflow-auto bg-tint px-4 py-3 font-mono text-xs leading-5 text-ink">
                {typeof response.res?.body === "string" ? response.res.body : JSON.stringify(response.res?.body, null, 2)}
              </pre>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
