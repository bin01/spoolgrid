import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { SIM_FAULTS, isSimFault } from "./fleet.js";
import { c, log } from "./log.js";
import type { WarehouseSimulator } from "./simulator.js";

const MAX_BODY_BYTES = 64 * 1024;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "600",
} as const;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
  });
  res.end(json);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 64 KiB");
    chunks.push(buf);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "INVALID_REQUEST", "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function optionalNumber(body: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new HttpError(400, "INVALID_REQUEST", `${key} must be a number between ${min} and ${max}`);
  }
  return value;
}

export interface ControlServerOptions {
  host: string;
  port: number;
}

/**
 * Local chaos-control HTTP API (CORS `*`) so the web dashboard can trigger
 * faults, parcels and disconnects with one click.
 */
export function startControlServer(sim: WarehouseSimulator, options: ControlServerOptions): Promise<Server> {
  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    try {
      if (method === "GET" && (path === "/sim/status" || path === "/health")) {
        sendJson(res, 200, sim.getStatus());
        return;
      }

      if (method === "POST" && path === "/sim/fault") {
        const body = await readJson(req);
        const printerId = body.printer_id;
        const fault = body.fault;
        if (typeof printerId !== "string" || printerId.length === 0) {
          throw new HttpError(400, "INVALID_REQUEST", "printer_id is required");
        }
        if (!isSimFault(fault)) {
          throw new HttpError(400, "INVALID_REQUEST", `fault must be one of: ${SIM_FAULTS.join(", ")}`);
        }
        const printer = sim.setFault(printerId, fault);
        if (!printer) throw new HttpError(404, "PRINTER_NOT_FOUND", `Unknown printer ${printerId}`);
        sendJson(res, 200, { ok: true, relay_connected: sim.isConnected, printer });
        return;
      }

      if (method === "POST" && path === "/sim/scale/parcel") {
        const body = await readJson(req);
        const weight = optionalNumber(body, "weight_grams", 1, 11_339.8);
        const result = sim.placeParcel(weight);
        sendJson(res, 200, { ok: true, relay_connected: sim.isConnected, settle_ms: 250, target_grams: result.target_grams });
        return;
      }

      if (method === "POST" && path === "/sim/disconnect") {
        const body = await readJson(req);
        const duration = optionalNumber(body, "duration_ms", 0, 120_000) ?? 5_000;
        const result = sim.simulateDisconnect(duration);
        sendJson(res, 200, { ok: true, duration_ms: duration, ...result });
        return;
      }

      throw new HttpError(404, "NOT_FOUND", `No route for ${method} ${path}`);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: { code: err.code, message: err.message } });
      } else {
        log("error", `Control server error: ${(err as Error).message}`);
        sendJson(res, 500, { error: { code: "INTERNAL_ERROR", message: "Simulator control server error" } });
      }
    } finally {
      if (path !== "/sim/status" && path !== "/health") {
        log("http", `${c.bold(method)} ${path} ${c.gray(`→ ${res.statusCode}`)}`);
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
