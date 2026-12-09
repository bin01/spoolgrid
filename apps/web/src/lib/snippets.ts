import { RELAY_HTTP, STATION_ID, getActiveLocation, getAuthToken, type ActiveLocation } from "../config";
import { CARRIER_LABEL_203, demoBundleRequest } from "./samples";

export type Lang = "curl" | "ts";

export interface PlaygroundEndpoint {
  id: string;
  title: string;
  method: "GET" | "POST";
  path: string;
  blurb: string;
  badge?: string;
  /** Builds the live request (full payload). */
  build: () => { url: string; headers: Record<string, string>; body?: unknown };
  snippets: Record<Lang, string>;
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Shortens long payload strings for display only — Run Request always sends the full body. */
function displayJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v: unknown) => (typeof v === "string" && v.length > 64 ? `${v.slice(0, 40)}…(${v.length} chars)` : v),
    2,
  );
}

const indent = (text: string, spaces: number) =>
  text
    .split("\n")
    .map((line, i) => (i === 0 ? line : " ".repeat(spaces) + line))
    .join("\n");

export function buildEndpoints(loc: ActiveLocation = getActiveLocation(), stationId = STATION_ID): PlaygroundEndpoint[] {
  const displayKey = getAuthToken()?.startsWith("sg_live_") ? getAuthToken()! : "sg_live_your_api_key";
  const liveToken = () => getAuthToken() ?? displayKey;
  const basicAuth = () => `Basic ${btoa(`${liveToken()}:`)}`;
  const bundleBody = () => demoBundleRequest("-API", stationId);
  const printNodeBody = () => ({
    printerId: "prn_zebra_bench04",
    title: "Order SG-10482 shipping label",
    contentType: "raw_base64",
    content: utf8ToBase64(CARRIER_LABEL_203),
    qty: 1,
    source: "acme-wms/2.14",
  });

  return [
    {
      id: "bundles",
      title: "Atomic Bundle",
      method: "POST",
      path: "/v1/bundles",
      blurb: "Label + packing slip for one order in a single idempotent call. Routed by bench + role, auto-transcoded per printer.",
      badge: "Native",
      build: () => ({
        url: `${RELAY_HTTP}/v1/bundles`,
        headers: { Authorization: `Bearer ${liveToken()}`, "Idempotency-Key": `order-SG-10482-${Date.now().toString(36)}` },
        body: bundleBody(),
      }),
      snippets: {
        curl: `curl -X POST ${RELAY_HTTP}/v1/bundles \\
  -H "Authorization: Bearer ${displayKey}" \\
  -H "Idempotency-Key: order-SG-10482" \\
  -H "Content-Type: application/json" \\
  -d '${displayJson(bundleBody())}'`,
        ts: `import type { PrintBundleRequest } from "@spoolgrid/protocol";

const bundle = ${indent(displayJson(bundleBody()), 0)} satisfies Partial<PrintBundleRequest>;

const res = await fetch("${RELAY_HTTP}/v1/bundles", {
  method: "POST",
  headers: {
    Authorization: \`Bearer \${process.env.SPOOLGRID_KEY}\`,
    "Idempotency-Key": \`order-\${order.id}\`, // retries never double-print
    "Content-Type": "application/json",
  },
  body: JSON.stringify(bundle),
});

const result = await res.json();
// → both documents dispatched atomically; held (never silently rerouted) on fault`,
      },
    },
    {
      id: "printnode",
      title: "PrintNode Drop-In Shim",
      method: "POST",
      path: "/compat/printnode/printjobs",
      blurb: "Keep your existing PrintNode integration. Swap the base URL and API key — get transcoding, telemetry and honest tiers for free.",
      badge: "5-min migration",
      build: () => ({
        url: `${RELAY_HTTP}/compat/printnode/printjobs?location_id=${encodeURIComponent(loc.location_id)}&location_hint=${loc.location_hint}`,
        headers: { Authorization: basicAuth() },
        body: printNodeBody(),
      }),
      snippets: {
        curl: `# Before: https://api.printnode.com/printjobs
curl -X POST "${RELAY_HTTP}/compat/printnode/printjobs?location_id=${loc.location_id}" \\
  -u "${displayKey}:" \\
  -H "Content-Type: application/json" \\
  -d '${displayJson(printNodeBody())}'`,
        ts: `// Your existing PrintNode client — only two lines change.
- const BASE_URL = "https://api.printnode.com";
- const API_KEY  = process.env.PRINTNODE_API_KEY;
+ const BASE_URL = "${RELAY_HTTP}/compat/printnode";
+ const API_KEY  = process.env.SPOOLGRID_KEY;

const auth = "Basic " + btoa(\`\${API_KEY}:\`);

await fetch(\`\${BASE_URL}/printjobs?location_id=${loc.location_id}\`, {
  method: "POST",
  headers: { Authorization: auth, "Content-Type": "application/json" },
  body: JSON.stringify({
    printerId: "prn_zebra_bench04",
    title: "Order SG-10482 shipping label",
    contentType: "raw_base64",           // or "pdf_base64" | "pdf_uri"
    content: btoa(zpl203),               // 203 DPI ZPL → auto-scaled to 300 DPI
    qty: 1,
    source: "acme-wms/2.14",
  }),
});`,
      },
    },
    {
      id: "status",
      title: "Location Status",
      method: "GET",
      path: `/v1/locations/${loc.location_id}/status`,
      blurb: "Printers with live ~HS telemetry, the latest USB scale reading and recent jobs for one warehouse.",
      build: () => ({
        url: `${RELAY_HTTP}/v1/locations/${encodeURIComponent(loc.location_id)}/status?location_hint=${loc.location_hint}`,
        headers: { Authorization: `Bearer ${liveToken()}` },
      }),
      snippets: {
        curl: `curl "${RELAY_HTTP}/v1/locations/${loc.location_id}/status?location_hint=${loc.location_hint}" \\
  -H "Authorization: Bearer ${displayKey}"`,
        ts: `const res = await fetch(
  "${RELAY_HTTP}/v1/locations/${loc.location_id}/status?location_hint=${loc.location_hint}",
  { headers: { Authorization: \`Bearer \${process.env.SPOOLGRID_KEY}\` } },
);
const { printers, scales, recent_jobs } = await res.json();

const bench = printers.filter((p) => p.station_id === "${stationId}");
console.table(bench.map((p) => [p.name, p.telemetry.status, p.capabilities.dpi]));`,
      },
    },
  ];
}

export const ENDPOINTS = buildEndpoints();
