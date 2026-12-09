import { useState } from "react";
import { ArrowUpRight, Play, Terminal } from "lucide-react";
import { RELAY_HTTP } from "../config";
import { describeError, extractJobs, rawRequest, type RawResponse } from "../lib/api";
import { ENDPOINTS, type Lang } from "../lib/snippets";
import type { RelayView } from "../hooks/useRelay";
import { Button, Chip, CopyButton, Empty, Label, Panel, Pill, cx } from "./ui";

function highlight(line: string, lang: Lang): string {
  if (lang === "ts" && line.startsWith("+ ")) return "text-ok bg-ok-soft";
  if (lang === "ts" && line.startsWith("- ")) return "text-bad bg-bad-soft";
  if (line.trimStart().startsWith("//") || line.trimStart().startsWith("#")) return "text-fg-faint";
  return "text-fg-muted";
}

export function ApiPlayground({ upsertJobs, relayAvailable }: { upsertJobs: RelayView["upsertJobs"]; relayAvailable: boolean }) {
  const [activeId, setActiveId] = useState(ENDPOINTS[0]!.id);
  const [lang, setLang] = useState<Lang>("curl");
  const [responses, setResponses] = useState<Record<string, { res?: RawResponse; error?: string; at: number }>>({});
  const endpoint = ENDPOINTS.find((e) => e.id === activeId) ?? ENDPOINTS[0]!;
  const snippet = endpoint.snippets[lang];
  const response = responses[endpoint.id];

  const run = async () => {
    const req = endpoint.build();
    try {
      const res = await rawRequest(req.url, { method: endpoint.method, headers: req.headers, body: req.body });
      setResponses((r) => ({ ...r, [endpoint.id]: { res, at: Date.now() } }));
      upsertJobs(extractJobs(res.body));
    } catch (err) {
      setResponses((r) => ({ ...r, [endpoint.id]: { error: describeError(err), at: Date.now() } }));
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-fg">API &amp; PrintNode Migration Playground</h1>
        <p className="mt-1 max-w-2xl text-[13px] text-fg-subtle">
          Copy-pasteable requests against your local relay at <code className="font-mono text-fg-muted">{RELAY_HTTP}</code>. Hit <span className="text-fg-muted">Run Request</span> and
          watch the job land in the Packing Floor inspector.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
        <nav className="space-y-2" aria-label="Endpoints">
          {ENDPOINTS.map((e) => (
            <button
              key={e.id}
              type="button"
              onClick={() => setActiveId(e.id)}
              className={cx(
                "w-full rounded-lg border px-3.5 py-3 text-left transition-colors",
                activeId === e.id ? "border-ink-500 bg-ink-850" : "border-ink-700 bg-ink-900 hover:border-ink-600",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-fg">{e.title}</span>
                {e.badge && <Pill tone={e.badge === "Native" ? "neutral" : "info"}>{e.badge}</Pill>}
              </div>
              <div className="mt-1.5 flex items-center gap-1.5 font-mono text-[11px]">
                <span className={e.method === "POST" ? "text-warn" : "text-info"}>{e.method}</span>
                <span className="truncate text-fg-muted">{e.path}</span>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-fg-subtle">{e.blurb}</p>
            </button>
          ))}
        </nav>

        <div className="min-w-0 space-y-4">
          <Panel className="overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-ink-700 px-3 py-2">
              <div className="flex items-center rounded-md bg-ink-850 p-0.5 ring-1 ring-inset ring-ink-700">
                {(["curl", "ts"] as const).map((l) => (
                  <button
                    key={l}
                    type="button"
                    onClick={() => setLang(l)}
                    className={cx("h-6 rounded-[5px] px-2.5 text-[11.5px]", lang === l ? "bg-ink-700 text-fg" : "text-fg-subtle hover:text-fg-muted")}
                  >
                    {l === "curl" ? "cURL" : "TypeScript"}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <CopyButton value={snippet} />
                <Button variant="primary" size="sm" icon={<Play className="size-3.5" />} disabled={!relayAvailable} title={relayAvailable ? undefined : "Relay offline"} onClick={run}>
                  Run Request
                </Button>
              </div>
            </div>
            <pre className="max-h-[440px] overflow-auto bg-ink-950 py-3 font-mono text-[12px] leading-[20px]">
              {snippet.split("\n").map((line, i) => (
                <div key={i} className={cx("px-4", highlight(line, lang))}>
                  {line || " "}
                </div>
              ))}
            </pre>
            <div className="border-t border-ink-700 px-4 py-2 text-[11px] text-fg-faint">Long base64 / ZPL payloads are truncated for display. Run Request sends the full body.</div>
          </Panel>

          <Panel className="overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-ink-700 px-4 py-2.5">
              <div className="flex items-center gap-2">
                <Terminal className="size-4 text-fg-subtle" />
                <span className="text-[13px] font-semibold text-fg">Response</span>
              </div>
              {response?.res && (
                <div className="flex items-center gap-2 font-mono text-[11px]">
                  <Pill tone={response.res.ok ? "ok" : "bad"}>{response.res.status}</Pill>
                  <span className="text-fg-subtle num">{response.res.ms} ms</span>
                  {response.res.headers["x-request-id"] && <Chip>req {response.res.headers["x-request-id"]}</Chip>}
                </div>
              )}
            </div>
            {!response ? (
              <Empty icon={<ArrowUpRight className="size-6" />} title="No request sent yet">
                Responses from the local relay show up here with status, latency and body.
              </Empty>
            ) : response.error ? (
              <div className="px-4 py-4">
                <Label>Network error</Label>
                <p className="mt-1 font-mono text-xs text-bad">{response.error}</p>
                <p className="mt-2 text-xs text-fg-subtle">
                  Is the relay running? <code className="font-mono text-fg-muted">pnpm dev:relay</code>
                </p>
              </div>
            ) : (
              <pre className="max-h-[360px] overflow-auto bg-ink-950 px-4 py-3 font-mono text-[11.5px] leading-[18px] text-fg-muted">
                {typeof response.res?.body === "string" ? response.res.body : JSON.stringify(response.res?.body, null, 2)}
              </pre>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
