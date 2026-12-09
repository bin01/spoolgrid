#!/usr/bin/env -S npx tsx
/**
 * SpoolGrid MCP server (stdio).
 *
 *   SPOOLGRID_API_KEY        org API key (required for fleet / print / job tools)
 *   SPOOLGRID_BASE_URL       relay origin (default https://relay.spoolgrid.io; local: http://127.0.0.1:8787)
 *   SPOOLGRID_LOCATION_ID    default warehouse, e.g. loc_nj_3pl_01
 *   SPOOLGRID_LOCATION_HINT  default DO region hint (default enam)
 *
 * Claude Code:  claude mcp add spoolgrid -e SPOOLGRID_API_KEY=sg_dev_local_key \
 *                 -e SPOOLGRID_BASE_URL=http://127.0.0.1:8787 -e SPOOLGRID_LOCATION_ID=loc_nj_3pl_01 \
 *                 -- pnpm --silent --filter @spoolgrid/mcp start
 *
 * This file is the executable entrypoint only; import `./server.ts` to embed or test the server.
 * stdout carries the MCP protocol, so all diagnostics go to stderr.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { LocationHintSchema } from "@spoolgrid/protocol";
import { SpoolGridApiError, SpoolGridClient } from "@spoolgrid/sdk";
import { MCP_SERVER_VERSION, createSpoolGridMcpServer, type SpoolGridMcpClient } from "./server.js";

/** Stand-in when no API key is configured: local tools still work, network tools explain how to fix it. */
function unconfiguredClient(): SpoolGridMcpClient {
  const reject = async (): Promise<never> => {
    throw new SpoolGridApiError({
      code: "CONFIGURATION_ERROR",
      status: 0,
      message: "SPOOLGRID_API_KEY is not set for the SpoolGrid MCP server.",
    });
  };
  return { getLocationStatus: reject, listJobs: reject, getJob: reject, printJob: reject, printBundle: reject };
}

function clientFromEnv(env: NodeJS.ProcessEnv = process.env): SpoolGridMcpClient {
  const apiKey = env.SPOOLGRID_API_KEY?.trim();
  if (!apiKey) return unconfiguredClient();
  const hint = LocationHintSchema.safeParse(env.SPOOLGRID_LOCATION_HINT ?? "enam");
  return new SpoolGridClient({
    apiKey,
    baseUrl: env.SPOOLGRID_BASE_URL || undefined,
    defaultLocationId: env.SPOOLGRID_LOCATION_ID || undefined,
    defaultLocationHint: hint.success ? hint.data : "enam",
  });
}

async function main(): Promise<void> {
  const server = createSpoolGridMcpServer({ client: clientFromEnv() });
  await server.connect(new StdioServerTransport());
  const configured = process.env.SPOOLGRID_API_KEY ? "" : " (no SPOOLGRID_API_KEY: only spoolgrid_validate_zpl will work)";
  process.stderr.write(`spoolgrid-mcp ${MCP_SERVER_VERSION} ready on stdio${configured}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`spoolgrid-mcp failed to start: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
