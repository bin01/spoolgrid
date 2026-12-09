import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentToRelayMessage,
  JobRecord,
  PrinterTelemetry,
  RelayToAgentMessage,
} from "@spoolgrid/protocol";
import { sha256Hex, signBlobToken } from "../src/auth";
import type { BundleRecord, SiteSnapshot } from "../src/site-relay-do";
import { siteRelayName } from "../src/util";

const BASE = "https://relay.test";
const DEV_KEY = "sg_dev_local_key";
const AUTH = { Authorization: `Bearer ${DEV_KEY}` };

const ZPL_203 =
  "^XA^PW812^LL1218^FO50,50^A0N,40,40^FDSHIP TO: ACME^FS^FO50,200^BY2^BCN,100,Y,N,N^FD>;123456789012^FS^XZ";

const HS_ONLINE =
  "\x02030,0,0,1245,000,0,0,0,000,0,0,0\x03\r\n\x02000,0,0,0,1,2,6,0,00000000,1,000\x03\r\n\x021234,0\x03\r\n";
const HS_PAPER_OUT =
  "\x02030,1,0,1245,000,0,0,0,000,0,0,0\x03\r\n\x02000,0,0,0,1,2,6,0,00000000,1,000\x03\r\n\x021234,0\x03\r\n";

type DispatchMessage = Extract<RelayToAgentMessage, { type: "job.dispatch" }>;

let locationCounter = 0;
function newLocation(label: string): string {
  locationCounter += 1;
  return `loc_${label}_${locationCounter}_${crypto.randomUUID().slice(0, 8)}`;
}

function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("Authorization")) headers.set("Authorization", AUTH.Authorization);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return exports.default.fetch(new Request(`${BASE}${path}`, { ...init, headers }));
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return api(path, { method: "POST", body: JSON.stringify(body), headers });
}

async function waitFor<T>(
  probe: () => Promise<T | undefined | null | false>,
  what: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const openSockets: TestSocket[] = [];

/** Collects every frame a socket receives so tests can await specific ones. */
class TestSocket {
  readonly received: string[] = [];
  private cursor = 0;

  constructor(private readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener("message", (event) => {
      this.received.push(typeof event.data === "string" ? event.data : "<binary>");
    });
    openSockets.push(this);
  }

  send(data: string): void {
    this.ws.send(data);
  }

  sendJson(message: AgentToRelayMessage): void {
    this.ws.send(JSON.stringify(message));
  }

  /** Next not-yet-consumed raw frame matching `predicate`. */
  nextRaw(predicate: (frame: string) => boolean, what: string): Promise<string> {
    return waitFor(async () => {
      for (let i = this.cursor; i < this.received.length; i++) {
        const frame = this.received[i]!;
        if (predicate(frame)) {
          this.cursor = i + 1;
          return frame;
        }
      }
      return undefined;
    }, what);
  }

  async nextOfType<T extends { type: string }>(type: T["type"]): Promise<T> {
    const frame = await this.nextRaw((raw) => {
      try {
        return (JSON.parse(raw) as { type?: string }).type === type;
      } catch {
        return false;
      }
    }, `"${type}" frame`);
    return JSON.parse(frame) as T;
  }

  framesOfType(type: string): unknown[] {
    return this.received.flatMap((raw) => {
      try {
        const parsed = JSON.parse(raw) as { type?: string };
        return parsed.type === type ? [parsed] : [];
      } catch {
        return [];
      }
    });
  }

  close(): void {
    try {
      this.ws.close(1000, "test done");
    } catch {
      // already closed
    }
  }
}

afterEach(() => {
  for (const socket of openSockets.splice(0)) socket.close();
});

async function connect(path: string, headers: Record<string, string> = AUTH): Promise<TestSocket> {
  const response = await exports.default.fetch(
    new Request(`${BASE}${path}`, { headers: { Upgrade: "websocket", ...headers } }),
  );
  expect(response.status).toBe(101);
  return new TestSocket(response.webSocket!);
}

function telemetry(status: PrinterTelemetry["status"] = "online"): PrinterTelemetry {
  return {
    status,
    paper_out: status === "paper_out",
    cover_open: status === "cover_open",
    ribbon_out: status === "ribbon_out",
    paused: false,
    head_overheat: false,
    updated_at_ms: Date.now(),
  };
}

type HelloPrinter = Extract<AgentToRelayMessage, { type: "agent.hello" }>["printers"][number];

function zebra(printerId: string, dpi: 203 | 300 = 300, status: PrinterTelemetry["status"] = "online"): HelloPrinter {
  return {
    printer_id: printerId,
    name: `Zebra ZD621 ${printerId}`,
    model: "ZD621",
    roles: ["shipping_label_4x6"],
    capabilities: {
      protocol: "zpl",
      transport: "tcp_9100",
      dpi,
      media_width_mm: 101.6,
      supports_device_verification: true,
    },
    telemetry: telemetry(status),
  };
}

function brotherLaser(printerId: string): HelloPrinter {
  return {
    printer_id: printerId,
    name: `Brother HL-L2350DW ${printerId}`,
    model: "HL-L2350DW",
    roles: ["packing_slip_letter"],
    capabilities: {
      protocol: "pdf_laser",
      transport: "cups_ipp",
      dpi: 600,
      media_width_mm: 215.9,
      supports_device_verification: true,
    },
    telemetry: telemetry("online"),
  };
}

async function connectAgent(
  locationId: string,
  agentId: string,
  stationId: string,
  printers: HelloPrinter[],
): Promise<TestSocket> {
  const agent = await connect(
    `/v1/ws/agent?location_id=${locationId}&agent_id=${agentId}&station_id=${stationId}&location_hint=enam`,
  );
  agent.sendJson({
    type: "agent.hello",
    agent_id: agentId,
    station_id: stationId,
    agent_version: "0.1.0-test",
    os: "linux",
    printers,
  });
  await agent.nextOfType("relay.welcome");
  return agent;
}

function relayStub(locationId: string) {
  return env.SITE_RELAY.get(
    env.SITE_RELAY.idFromName(siteRelayName("org_dev", locationId)),
    { locationHint: "enam" },
  );
}

function sqlRows<T>(locationId: string, query: string, ...bindings: (string | number)[]): Promise<T[]> {
  return runInDurableObject(relayStub(locationId), (_instance, state) =>
    state.storage.sql.exec(query, ...bindings).toArray() as T[],
  );
}

async function getSnapshot(locationId: string): Promise<SiteSnapshot> {
  const response = await api(`/v1/locations/${locationId}/status`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { snapshot: SiteSnapshot }).snapshot;
}

async function getJob(locationId: string, jobId: string): Promise<JobRecord> {
  const response = await api(`/v1/locations/${locationId}/jobs/${jobId}`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { job: JobRecord }).job;
}

function waitForJobStatus(locationId: string, jobId: string, status: JobRecord["status"]): Promise<JobRecord> {
  return waitFor(async () => {
    const job = await getJob(locationId, jobId);
    return job.status === status ? job : undefined;
  }, `job ${jobId} to become ${status}`);
}

function waitForPrinterStatus(locationId: string, printerId: string, status: string): Promise<SiteSnapshot> {
  return waitFor(async () => {
    const snapshot = await getSnapshot(locationId);
    const printer = snapshot.printers.find((p) => p.printer_id === printerId);
    return printer?.telemetry.status === status ? snapshot : undefined;
  }, `printer ${printerId} to become ${status}`);
}

function labelJob(locationId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    location_id: locationId,
    station_id: "bench_04",
    role: "shipping_label_4x6",
    source: { type: "raw_zpl", data: ZPL_203, source_dpi: 203 },
    ...overrides,
  };
}

async function submitJob(body: unknown, headers: Record<string, string> = {}): Promise<JobRecord> {
  const response = await post("/v1/jobs", body, headers);
  expect(response.status).toBe(202);
  return ((await response.json()) as { job: JobRecord }).job;
}

describe("SiteRelayDO", () => {
  it("1. registers an agent over WebSocket with a <256B attachment and persists the snapshot", async () => {
    const loc = newLocation("register");
    const agent = await connectAgent(loc, "agent_bench_04", "bench_04", [
      zebra("zebra_04"),
      brotherLaser("brother_04"),
    ]);

    const attachments = await runInDurableObject(relayStub(loc), (_instance, state) =>
      state.getWebSockets("agent:agent_bench_04").map((ws) => ws.deserializeAttachment() as unknown),
    );
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toEqual({
      kind: "agent",
      agent_id: "agent_bench_04",
      station_id: "bench_04",
      protocol_version: 1,
    });
    expect(new TextEncoder().encode(JSON.stringify(attachments[0])).byteLength).toBeLessThan(256);

    const snapshot = await getSnapshot(loc);
    expect(snapshot.location_id).toBe(loc);
    expect(snapshot.printers.map((p) => p.printer_id).sort()).toEqual(["brother_04", "zebra_04"]);
    const zebraRecord = snapshot.printers.find((p) => p.printer_id === "zebra_04")!;
    expect(zebraRecord).toMatchObject({
      agent_id: "agent_bench_04",
      station_id: "bench_04",
      location_id: loc,
      telemetry: { status: "online" },
      capabilities: { dpi: 300, protocol: "zpl" },
    });

    // Inventory lives in SQLite, so it survives the DO being evicted from memory,
    // and the hibernated socket still receives dispatches afterwards.
    await evictDurableObject(relayStub(loc));
    const afterEviction = await getSnapshot(loc);
    expect(afterEviction.printers).toHaveLength(2);
    const job = await submitJob(labelJob(loc));
    expect(job.status).toBe("dispatched_to_agent");
    const dispatch = await agent.nextOfType<DispatchMessage>("job.dispatch");
    expect(dispatch.job_id).toBe(job.job_id);

    // Oversized identities are rejected before a socket is ever accepted.
    const rejected = await exports.default.fetch(
      new Request(`${BASE}/v1/ws/agent?location_id=${loc}&agent_id=${"a".repeat(80)}`, {
        headers: { Upgrade: "websocket", ...AUTH },
      }),
    );
    expect(rejected.status).toBe(400);
  });

  it("2. dispatches with 203→300 DPI transcoding + doc-tab overlay, then purges the payload on device-verified ACK", async () => {
    const loc = newLocation("dispatch");
    const agent = await connectAgent(loc, "agent_bench_04", "bench_04", [zebra("zebra_04", 300)]);

    const job = await submitJob(
      labelJob(loc, { doc_tab_overlay: { lines: ["SKU: WIDGET-XL x2", "BIN: A-14"] } }),
    );
    expect(job.status).toBe("dispatched_to_agent");
    expect(job.printer_id).toBe("zebra_04");
    expect(job.transcode).toMatchObject({
      applied: true,
      operations: ["scale_203_to_300_dpi", "append_doc_tab_overlay"],
      output_format: "zpl",
      source_dpi: 203,
      target_dpi: 300,
    });

    const dispatch = await agent.nextOfType<DispatchMessage>("job.dispatch");
    expect(dispatch).toMatchObject({ job_id: job.job_id, printer_id: "zebra_04", format: "zpl", copies: 1 });
    expect(dispatch.payload_inline).toContain("^FO74,74"); // 50 dots @203 → 74 dots @300
    expect(dispatch.payload_inline).toContain("^PW1200");
    expect(dispatch.payload_inline).not.toContain("^FO50,50");
    expect(dispatch.payload_inline).toContain("^FDSKU: WIDGET-XL x2^FS");
    expect(dispatch.payload_inline).toContain("^FDBIN: A-14^FS");
    expect(dispatch.payload_inline!.trimEnd().endsWith("^XZ")).toBe(true);

    const before = await sqlRows<{ payload_inline: string | null }>(
      loc,
      "SELECT payload_inline FROM jobs WHERE job_id = ?",
      job.job_id,
    );
    expect(before[0]!.payload_inline).toContain("^XA");
    const armed = await sqlRows(loc, "SELECT id FROM timers WHERE kind = 'job_dispatch_timeout'");
    expect(armed).toHaveLength(1);

    agent.sendJson({
      type: "job.ack",
      job_id: job.job_id,
      status: "device_verified_printed",
      confirmation_tier: "device_verified",
      agent_ms: 41,
      hardware_ms: 620,
    });
    const printed = await waitForJobStatus(loc, job.job_id, "device_verified_printed");
    expect(printed.confirmation_tier).toBe("device_verified");
    expect(printed.latency).toMatchObject({ agent_ms: 41, hardware_ms: 620 });
    expect(printed.latency.completed_at_ms).toBeGreaterThanOrEqual(printed.latency.created_at_ms);
    expect(printed.latency.cloud_ms).toBeGreaterThanOrEqual(0);

    // Zero-persistence: no label content and no watchdog remain.
    const after = await sqlRows<{ payload_inline: string | null; doc_tab_json: string | null }>(
      loc,
      "SELECT payload_inline, doc_tab_json FROM jobs WHERE job_id = ?",
      job.job_id,
    );
    expect(after[0]).toEqual({ payload_inline: null, doc_tab_json: null });
    expect(await sqlRows(loc, "SELECT id FROM timers WHERE kind = 'job_dispatch_timeout'")).toHaveLength(0);
    const events = await sqlRows<{ type: string }>(loc, "SELECT type FROM outbox ORDER BY seq_id");
    expect(events.map((e) => e.type)).toEqual(["agent.connected", "job.dispatched", "job.printed"]);
  });

  it("3. deduplicates strictly on Idempotency-Key", async () => {
    const loc = newLocation("idem");
    const agent = await connectAgent(loc, "agent_bench_04", "bench_04", [zebra("zebra_04")]);
    const headers = { "Idempotency-Key": "shopify_order_98234_v1" };

    const first = await post("/v1/jobs", labelJob(loc), headers);
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { job: JobRecord; deduplicated: boolean };
    expect(firstBody.deduplicated).toBe(false);
    await agent.nextOfType<DispatchMessage>("job.dispatch");

    const replays = await Promise.all([
      post("/v1/jobs", labelJob(loc), headers),
      post("/v1/jobs", labelJob(loc), headers),
    ]);
    for (const replay of replays) {
      expect(replay.status).toBe(200);
      expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
      const body = (await replay.json()) as { job: JobRecord; deduplicated: boolean };
      expect(body.deduplicated).toBe(true);
      expect(body.job.job_id).toBe(firstBody.job.job_id);
    }

    // Same key, different request: refused rather than silently replayed.
    const conflict = await post("/v1/jobs", labelJob(loc, { role: "packing_slip_letter" }), headers);
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_CONFLICT");

    // A different key is a different job.
    const other = await submitJob(labelJob(loc), { "Idempotency-Key": "shopify_order_98235_v1" });
    expect(other.job_id).not.toBe(firstBody.job.job_id);
    await agent.nextOfType<DispatchMessage>("job.dispatch");

    expect(agent.framesOfType("job.dispatch")).toHaveLength(2);
    expect(await sqlRows(loc, "SELECT job_id FROM jobs")).toHaveLength(2);
    const listed = await api(`/v1/locations/${loc}/jobs?limit=10`);
    expect(((await listed.json()) as { jobs: JobRecord[] }).jobs).toHaveLength(2);
  });

  it("4. holds on cover_open instead of printing at Bench 05, then auto-resumes when the Zebra is back online", async () => {
    const loc = newLocation("hold");
    const bench04 = await connectAgent(loc, "agent_bench_04", "bench_04", [zebra("zebra_04")]);
    const bench05 = await connectAgent(loc, "agent_bench_05", "bench_05", [zebra("zebra_05")]);
    const inspector = await connect(`/v1/ws/inspector?location_id=${loc}&api_key=${DEV_KEY}`, {});
    const initial = await inspector.nextOfType<{ type: "snapshot"; printers: unknown[] }>("snapshot");
    expect(initial.printers).toHaveLength(2);

    bench04.sendJson({ type: "printer.telemetry", printer_id: "zebra_04", telemetry: telemetry("cover_open") });
    await waitForPrinterStatus(loc, "zebra_04", "cover_open");

    const job = await submitJob(labelJob(loc));
    expect(job.status).toBe("held_printer_fault");
    expect(job.fault_reason).toBe("cover_open");
    expect(job.printer_id).toBe("zebra_04");
    expect(job.failover_strategy).toBe("hold_and_notify_operator");

    const alert = await inspector.nextOfType<{
      type: "operator.alert";
      job_id: string;
      printer_id: string;
      fault_reason: string;
      candidate_printers: Array<{ printer_id: string; station_id: string }>;
    }>("operator.alert");
    expect(alert).toMatchObject({ job_id: job.job_id, printer_id: "zebra_04", fault_reason: "cover_open" });
    expect(alert.candidate_printers).toEqual([
      { printer_id: "zebra_05", station_id: "bench_05", name: "Zebra ZD621 zebra_05" },
    ]);

    // The packer closes the cover: the job resumes on its own bench.
    bench04.sendJson({ type: "printer.telemetry", printer_id: "zebra_04", telemetry: telemetry("online") });
    const dispatch = await bench04.nextOfType<DispatchMessage>("job.dispatch");
    expect(dispatch).toMatchObject({ job_id: job.job_id, printer_id: "zebra_04" });
    const resumed = await getJob(loc, job.job_id);
    expect(resumed.status).toBe("dispatched_to_agent");
    expect(resumed.fault_reason).toBeUndefined();

    // Bench 05 was a candidate the whole time and never received the label.
    expect(bench05.framesOfType("job.dispatch")).toHaveLength(0);
    expect(bench04.framesOfType("job.dispatch")).toHaveLength(1);
    const events = await sqlRows<{ type: string }>(loc, "SELECT type FROM outbox ORDER BY seq_id");
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(["printer.alert", "job.held_fault", "job.dispatched"]),
    );
    expect(events.map((e) => e.type)).not.toContain("job.rerouted");
  });

  it("5. reroutes Bench 04 (paper_out) → Bench 05 only on explicit operator approval", async () => {
    const loc = newLocation("reroute");
    const bench04 = await connectAgent(loc, "agent_bench_04", "bench_04", [zebra("zebra_04", 300, "paper_out")]);
    const bench05 = await connectAgent(loc, "agent_bench_05", "bench_05", [zebra("zebra_05", 203)]);

    const job = await submitJob(labelJob(loc));
    expect(job).toMatchObject({ status: "held_printer_fault", fault_reason: "paper_out", printer_id: "zebra_04" });
    expect(bench05.framesOfType("job.dispatch")).toHaveLength(0);

    const missing = await post(`/v1/locations/${loc}/jobs/${job.job_id}/reroute`, { target_printer_id: "nope" });
    expect(missing.status).toBe(404);

    const response = await post(`/v1/locations/${loc}/jobs/${job.job_id}/reroute`, {
      target_printer_id: "zebra_05",
    });
    expect(response.status).toBe(200);
    const rerouted = ((await response.json()) as { job: JobRecord }).job;
    expect(rerouted).toMatchObject({
      status: "dispatched_to_agent",
      printer_id: "zebra_05",
      agent_id: "agent_bench_05",
    });
    // Re-transcoded for the new printer: Bench 05 is 203 DPI, so no scaling.
    expect(rerouted.transcode.operations).toEqual([]);

    const dispatch = await bench05.nextOfType<DispatchMessage>("job.dispatch");
    expect(dispatch).toMatchObject({ job_id: job.job_id, printer_id: "zebra_05" });
    expect(dispatch.payload_inline).toBe(ZPL_203);
    expect(bench04.framesOfType("job.dispatch")).toHaveLength(0);

    const events = await sqlRows<{ type: string; data_json: string }>(
      loc,
      "SELECT type, data_json FROM outbox WHERE type = 'job.rerouted'",
    );
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.data_json)).toMatchObject({
      job_id: job.job_id,
      from_printer_id: "zebra_04",
      to_printer_id: "zebra_05",
      operator_approved: true,
    });

    // A dispatched job is no longer reroutable or cancellable.
    const again = await post(`/v1/locations/${loc}/jobs/${job.job_id}/reroute`, { target_printer_id: "zebra_05" });
    expect(again.status).toBe(409);
    const cancel = await post(`/v1/locations/${loc}/jobs/${job.job_id}/cancel`, {});
    expect(cancel.status).toBe(409);

    bench05.sendJson({ type: "job.ack", job_id: job.job_id, status: "device_verified_printed" });
    await waitForJobStatus(loc, job.job_id, "device_verified_printed");

    // Held jobs can be cancelled.
    const second = await submitJob(labelJob(loc));
    expect(second.status).toBe("held_printer_fault");
    const cancelled = await post(`/v1/locations/${loc}/jobs/${second.job_id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as { job: JobRecord }).job.status).toBe("cancelled");
  });

  it("6. dispatches an atomic bundle (ZPL → Zebra, PDF → Brother) and emits bundle.completed with monotonic sequence_id", async () => {
    const loc = newLocation("bundle");
    const agent = await connectAgent(loc, "agent_bench_04", "bench_04", [
      zebra("zebra_04"),
      brotherLaser("brother_04"),
    ]);
    const pdfBase64 = btoa("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF");
    const bundleBody = {
      location_id: loc,
      station_id: "bench_04",
      documents: [
        { role: "shipping_label_4x6", source: { type: "raw_zpl", data: ZPL_203, source_dpi: 203 } },
        { role: "packing_slip_letter", source: { type: "pdf_base64", data: pdfBase64, page_size: "letter" } },
      ],
    };

    // All-or-nothing: an unresolvable document creates no bundle and no jobs.
    const invalid = await post("/v1/bundles", {
      ...bundleBody,
      documents: [...bundleBody.documents, { role: "customs_invoice", source: bundleBody.documents[1]!.source }],
    });
    expect(invalid.status).toBe(409);
    expect(await sqlRows(loc, "SELECT job_id FROM jobs")).toHaveLength(0);
    expect(await sqlRows(loc, "SELECT bundle_id FROM bundles")).toHaveLength(0);

    const headers = { "Idempotency-Key": "order_98234_bundle" };
    const response = await post("/v1/bundles", bundleBody, headers);
    expect(response.status).toBe(202);
    const created = (await response.json()) as { bundle: BundleRecord; jobs: JobRecord[] };
    expect(created.bundle.status).toBe("open");
    expect(created.jobs).toHaveLength(2);
    expect(created.bundle.job_ids).toEqual(created.jobs.map((j) => j.job_id));
    const [labelJobRecord, slipJobRecord] = created.jobs as [JobRecord, JobRecord];
    expect(labelJobRecord).toMatchObject({
      bundle_id: created.bundle.bundle_id,
      printer_id: "zebra_04",
      status: "dispatched_to_agent",
    });
    expect(slipJobRecord).toMatchObject({
      bundle_id: created.bundle.bundle_id,
      printer_id: "brother_04",
      status: "dispatched_to_agent",
      transcode: { output_format: "pdf", applied: false },
    });

    const first = await agent.nextOfType<DispatchMessage>("job.dispatch");
    const second = await agent.nextOfType<DispatchMessage>("job.dispatch");
    expect(first).toMatchObject({
      job_id: labelJobRecord.job_id,
      bundle_id: created.bundle.bundle_id,
      printer_id: "zebra_04",
      format: "zpl",
    });
    expect(second).toMatchObject({
      job_id: slipJobRecord.job_id,
      bundle_id: created.bundle.bundle_id,
      printer_id: "brother_04",
      format: "pdf",
      payload_inline: pdfBase64,
    });

    // Replaying the bundle creates nothing new.
    const replay = await post("/v1/bundles", bundleBody, headers);
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { bundle: BundleRecord }).bundle.bundle_id).toBe(created.bundle.bundle_id);
    expect(agent.framesOfType("job.dispatch")).toHaveLength(2);

    agent.sendJson({ type: "job.ack", job_id: labelJobRecord.job_id, status: "device_verified_printed" });
    await waitForJobStatus(loc, labelJobRecord.job_id, "device_verified_printed");
    const midway = await sqlRows<{ status: string }>(loc, "SELECT status FROM bundles");
    expect(midway[0]!.status).toBe("open");

    agent.sendJson({ type: "job.ack", job_id: slipJobRecord.job_id, status: "device_verified_printed" });
    await waitForJobStatus(loc, slipJobRecord.job_id, "device_verified_printed");

    const outbox = await sqlRows<{ seq_id: number; type: string; data_json: string }>(
      loc,
      "SELECT seq_id, type, data_json FROM outbox ORDER BY rowid",
    );
    const sequence = outbox.map((e) => e.seq_id);
    expect(sequence).toEqual([...sequence].sort((a, b) => a - b));
    expect(new Set(sequence).size).toBe(sequence.length);
    expect(sequence[0]).toBeGreaterThan(0);

    const completed = outbox.filter((e) => e.type === "bundle.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]!.seq_id).toBe(Math.max(...sequence));
    expect(JSON.parse(completed[0]!.data_json)).toMatchObject({
      bundle_id: created.bundle.bundle_id,
      status: "completed",
      jobs: [
        { job_id: labelJobRecord.job_id, status: "device_verified_printed" },
        { job_id: slipJobRecord.job_id, status: "device_verified_printed" },
      ],
    });
    expect(outbox.filter((e) => e.type === "job.printed")).toHaveLength(2);

    // The alarm multiplexer drains the outbox to the webhook queue.
    await waitFor(async () => {
      const pending = await sqlRows(loc, "SELECT seq_id FROM outbox WHERE published = 0");
      return pending.length === 0;
    }, "outbox to be published");
  });

  it("7. routes >256 KiB payloads through R2 and the HMAC-verified /v1/blobs proxy", async () => {
    const loc = newLocation("blob");
    const agent = await connectAgent(loc, "agent_bench_04", "bench_04", [brotherLaser("brother_04")]);

    const bytes = new Uint8Array(300 * 1024);
    for (let offset = 0; offset < bytes.length; offset += 65536) {
      crypto.getRandomValues(bytes.subarray(offset, offset + 65536));
    }
    bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    const expectedSha = await sha256Hex(bytes);

    const job = await submitJob({
      location_id: loc,
      station_id: "bench_04",
      role: "packing_slip_letter",
      source: { type: "pdf_base64", data: btoa(binary), page_size: "letter" },
    });
    expect(job.status).toBe("dispatched_to_agent");
    expect(job.payload_bytes).toBe(bytes.length);
    expect(job.blob_key).toMatch(/^blob_[0-9a-f]{32}$/);

    const dispatch = await agent.nextOfType<DispatchMessage>("job.dispatch");
    expect(dispatch.format).toBe("pdf");
    expect(dispatch.payload_inline).toBeUndefined();
    expect(dispatch.blob_sha256).toBe(expectedSha);
    expect(dispatch.blob_path).toMatch(new RegExp(`^/v1/blobs/${job.blob_key}\\?token=\\d+\\.[0-9a-f]{64}$`));
    expect(dispatch.blob_path).not.toContain("r2.cloudflarestorage.com");

    // Nothing large is ever written to the DO's SQLite.
    const stored = await sqlRows<{ payload_inline: string | null }>(
      loc,
      "SELECT payload_inline FROM jobs WHERE job_id = ?",
      job.job_id,
    );
    expect(stored[0]!.payload_inline).toBeNull();
    expect(await env.BLOBS.head(job.blob_key!)).not.toBeNull();

    // The agent fetches with the signed path alone (no API key).
    const fetched = await exports.default.fetch(new Request(`${BASE}${dispatch.blob_path}`));
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("Content-Type")).toBe("application/pdf");
    expect(fetched.headers.get("X-Content-SHA256")).toBe(expectedSha);
    const body = new Uint8Array(await fetched.arrayBuffer());
    expect(body.byteLength).toBe(bytes.length);
    expect(await sha256Hex(body)).toBe(expectedSha);

    const token = new URL(`${BASE}${dispatch.blob_path}`).searchParams.get("token")!;
    const blobUrl = `${BASE}/v1/blobs/${job.blob_key}`;
    const expectRejected = async (url: string): Promise<void> => {
      const response = await exports.default.fetch(new Request(url));
      expect(response.status).toBe(403);
      const error = (await response.json()) as { error: { code: string } };
      expect(error.error.code).toBe("BLOB_TOKEN_INVALID");
    };

    // Missing token.
    await expectRejected(blobUrl);
    // Tampered signature.
    const flipped = token.slice(0, -1) + (token.endsWith("0") ? "1" : "0");
    await expectRejected(`${blobUrl}?token=${flipped}`);
    // Tampered expiry (signature no longer matches).
    const [exp, signature] = token.split(".") as [string, string];
    await expectRejected(`${blobUrl}?token=${Number(exp) + 60_000}.${signature}`);
    // Correctly signed but expired.
    const expired = await signBlobToken(job.blob_key!, Date.now() - 1000, env.BLOB_SIGNING_SECRET);
    await expectRejected(`${blobUrl}?token=${expired}`);
    // Valid token replayed against a different blob.
    await expectRejected(`${BASE}/v1/blobs/blob_${"0".repeat(32)}?token=${token}`);
    // Signed with the wrong secret.
    const forged = await signBlobToken(job.blob_key!, Date.now() + 60_000, "not-the-secret");
    await expectRejected(`${blobUrl}?token=${forged}`);
  });

  it("8. streams USB HID scale readings into the snapshot without touching the outbox", async () => {
    const loc = newLocation("scale");
    const agent = await connectAgent(loc, "agent_bench_04", "bench_04", [zebra("zebra_04")]);
    const inspector = await connect(`/v1/ws/inspector?location_id=${loc}`);
    await inspector.nextOfType("snapshot");

    const reading = (grams: number, stable: boolean) => ({
      scale_id: "dymo_m25_bench_04",
      agent_id: "agent_bench_04",
      location_id: loc,
      station_id: "bench_04",
      model: "Dymo M25",
      weight_grams: grams,
      weight_oz: Number((grams / 28.349523125).toFixed(3)),
      weight_lb: Number((grams / 453.59237).toFixed(4)),
      stable,
      unit_native: "g" as const,
      timestamp_ms: Date.now(),
    });

    for (const [grams, stable] of [[120, false], [843, false], [907.2, true]] as const) {
      agent.sendJson({ type: "scale.reading", reading: reading(grams, stable) });
    }
    const snapshot = await waitFor(async () => {
      const current = await getSnapshot(loc);
      return current.scales[0]?.weight_grams === 907.2 ? current : undefined;
    }, "latest scale reading in snapshot");
    expect(snapshot.scales).toHaveLength(1);
    expect(snapshot.scales[0]).toMatchObject({
      scale_id: "dymo_m25_bench_04",
      station_id: "bench_04",
      weight_grams: 907.2,
      stable: true,
    });

    const live = await inspector.nextOfType<{ type: "scale.updated"; reading: { weight_grams: number } }>(
      "scale.updated",
    );
    expect(live.reading.weight_grams).toBe(120);
    await waitFor(async () => inspector.framesOfType("scale.updated").length === 3, "three live scale updates");

    // Only the latest reading is kept, and scale ticks never become webhooks.
    expect(await sqlRows(loc, "SELECT scale_id FROM scales")).toHaveLength(1);
    const events = await sqlRows<{ type: string }>(loc, "SELECT type FROM outbox");
    expect(events.map((e) => e.type)).toEqual(["agent.connected"]);

    const compat = await api(`/compat/printnode/scales?location_id=${loc}`);
    expect(compat.status).toBe(200);
    const scales = (await compat.json()) as Array<{ deviceName: string; mass: [number, null] }>;
    expect(scales[0]).toMatchObject({ deviceName: "dymo_m25_bench_04", mass: [907_200_000, null] });
  });

  it("9. drives a direct Zebra Link-OS WebLink printer: ~HS telemetry parsing and raw ZPL dispatch", async () => {
    const loc = newLocation("weblink");
    const printer = await connect(
      `/v1/ws/weblink?location_id=${loc}&printer_id=zd621_dock_01&station_id=dock_01&dpi=300&name=Dock%20Zebra&api_key=${DEV_KEY}`,
      {},
    );

    // The relay interrogates the printer before trusting it.
    expect(await printer.nextRaw((frame) => frame === "~HS", "initial ~HS query")).toBe("~HS");
    const registered = await getSnapshot(loc);
    expect(registered.printers[0]).toMatchObject({
      printer_id: "zd621_dock_01",
      name: "Dock Zebra",
      station_id: "dock_01",
      telemetry: { status: "offline" },
      capabilities: {
        transport: "zebra_weblink",
        protocol: "zpl",
        dpi: 300,
        supports_device_verification: true,
      },
    });

    printer.send(HS_ONLINE);
    await waitForPrinterStatus(loc, "zd621_dock_01", "online");

    const job = await submitJob(labelJob(loc, { station_id: "dock_01", copies: 2 }));
    expect(job).toMatchObject({ status: "dispatched_to_agent", printer_id: "zd621_dock_01" });

    // Raw ZPL (already scaled to 300 DPI) goes straight down the socket, once per copy.
    const zpl = await printer.nextRaw((frame) => frame.startsWith("^XA"), "raw ZPL frame");
    expect(zpl).toContain("^FO74,74");
    expect(zpl.endsWith("^XZ")).toBe(true);
    await printer.nextRaw((frame) => frame.startsWith("^XA"), "second copy");
    expect(await printer.nextRaw((frame) => frame === "~HS", "verification ~HS query")).toBe("~HS");
    expect((await getJob(loc, job.job_id)).status).toBe("dispatched_to_agent");

    // Empty buffer + healthy status after the ZPL = device-verified print.
    printer.send(HS_ONLINE);
    const printed = await waitForJobStatus(loc, job.job_id, "device_verified_printed");
    expect(printed.confirmation_tier).toBe("device_verified");
    expect(printed.latency.hardware_ms).toBeGreaterThanOrEqual(0);

    // ~HS fault bits become telemetry, and new jobs hold instead of dispatching.
    printer.send(HS_PAPER_OUT);
    const faulted = await waitForPrinterStatus(loc, "zd621_dock_01", "paper_out");
    const record = faulted.printers[0]!;
    expect(record.telemetry).toMatchObject({ paper_out: true, cover_open: false, labels_remaining: 0 });
    expect(record.telemetry.raw_hs).toContain("030,1,0,1245");

    const held = await submitJob(labelJob(loc, { station_id: "dock_01" }));
    expect(held).toMatchObject({ status: "held_printer_fault", fault_reason: "paper_out" });

    // Media reloaded: the held job is sent and then verified by the next ~HS.
    printer.send(HS_ONLINE);
    await printer.nextRaw((frame) => frame.startsWith("^XA"), "resumed ZPL frame");
    await printer.nextRaw((frame) => frame === "~HS", "~HS after resume");
    expect((await getJob(loc, held.job_id)).status).toBe("dispatched_to_agent");
    printer.send(HS_ONLINE);
    await waitForJobStatus(loc, held.job_id, "device_verified_printed");
  });

  it("10. accepts PrintNode-style print jobs through the compat shim", async () => {
    const loc = newLocation("printnode");
    const agent = await connectAgent(loc, "agent_bench_04", "bench_04", [zebra("zebra_04", 203)]);
    const basic = { Authorization: `Basic ${btoa(`${DEV_KEY}:`)}` };

    const printers = await api(`/compat/printnode/printers?location_id=${loc}`, { headers: basic });
    expect(printers.status).toBe(200);
    const listed = (await printers.json()) as Array<{ id: string; name: string; state: string; computer: { id: string } }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: "zebra_04",
      name: "Zebra ZD621 zebra_04",
      state: "online",
      computer: { id: "agent_bench_04" },
    });

    const response = await post(
      `/compat/printnode/printjobs?location_id=${loc}`,
      {
        printerId: "zebra_04",
        title: "Order 98234 label",
        contentType: "raw_base64",
        content: btoa(ZPL_203),
        qty: 2,
        source: "Legacy WMS",
      },
      { ...basic, "X-Idempotency-Key": "pn-98234" },
    );
    expect(response.status).toBe(201);
    const jobId = (await response.json()) as string;
    expect(jobId).toMatch(/^job_/);
    expect(response.headers.get("X-SpoolGrid-Job-Status")).toBe("dispatched_to_agent");

    const dispatch = await agent.nextOfType<DispatchMessage>("job.dispatch");
    expect(dispatch).toMatchObject({
      job_id: jobId,
      printer_id: "zebra_04",
      format: "zpl",
      copies: 2,
      payload_inline: ZPL_203,
    });
    const job = await getJob(loc, jobId);
    expect(job.metadata).toEqual({ compat: "printnode", title: "Order 98234 label", source: "Legacy WMS" });

    const pdf = await post(
      `/compat/printnode/printjobs?location_id=${loc}`,
      { printerId: "zebra_04", contentType: "pdf_uri", content: "https://wms.example.com/labels/98234.pdf" },
      basic,
    );
    expect(pdf.status).toBe(201);
    const pdfDispatch = await agent.nextOfType<DispatchMessage>("job.dispatch");
    expect(pdfDispatch).toMatchObject({
      format: "pdf",
      blob_path: "https://wms.example.com/labels/98234.pdf",
      transcode_instructions: { crop_to_4x6: true, target_dpi: 203 },
    });
    expect(pdfDispatch.payload_inline).toBeUndefined();

    const unknownPrinter = await post(
      `/compat/printnode/printjobs?location_id=${loc}`,
      { printerId: 4242, contentType: "raw_base64", content: btoa(ZPL_203) },
      basic,
    );
    expect(unknownPrinter.status).toBe(404);
    const noAuth = await exports.default.fetch(
      new Request(`${BASE}/compat/printnode/printers?location_id=${loc}`),
    );
    expect(noAuth.status).toBe(401);
  });

  it("11. holds a job whose ACK never arrives (watchdog alarm) and does not auto-resume it", async () => {
    const loc = newLocation("watchdog");
    const agent = await connectAgent(loc, "agent_bench_04", "bench_04", [zebra("zebra_04")]);
    const inspector = await connect(`/v1/ws/inspector?location_id=${loc}`);

    const job = await submitJob(labelJob(loc, { on_printer_fault: { max_wait_ms: 1000 } }));
    expect(job.status).toBe("dispatched_to_agent");
    await agent.nextOfType<DispatchMessage>("job.dispatch");

    const held = await waitForJobStatus(loc, job.job_id, "held_printer_fault");
    expect(held.fault_reason).toBe("dispatch_ack_timeout");
    const alert = await inspector.nextOfType<{ type: "operator.alert"; job_id: string }>("operator.alert");
    expect(alert.job_id).toBe(job.job_id);
    const cancelRpc = await agent.nextOfType<Extract<RelayToAgentMessage, { type: "rpc.invoke" }>>("rpc.invoke");
    expect(cancelRpc).toMatchObject({ printer_id: "zebra_04", action: "cancel_job" });

    // The physical outcome is unknown, so a healthy heartbeat must not reprint it.
    agent.sendJson({ type: "printer.telemetry", printer_id: "zebra_04", telemetry: telemetry("cover_open") });
    await waitForPrinterStatus(loc, "zebra_04", "cover_open");
    agent.sendJson({ type: "printer.telemetry", printer_id: "zebra_04", telemetry: telemetry("online") });
    await waitForPrinterStatus(loc, "zebra_04", "online");
    expect(agent.framesOfType("job.dispatch")).toHaveLength(1);
    expect((await getJob(loc, job.job_id)).status).toBe("held_printer_fault");

    // A late ACK is still the truth.
    agent.sendJson({ type: "job.ack", job_id: job.job_id, status: "device_verified_printed" });
    await waitForJobStatus(loc, job.job_id, "device_verified_printed");

    // No timers left behind: the alarm multiplexer is idle again.
    await waitFor(async () => {
      const timers = await sqlRows(loc, "SELECT id FROM timers");
      return timers.length === 0;
    }, "timers to drain");
  });

  it("12. marks printers offline on agent disconnect, holds new jobs, and resumes them on reconnect", async () => {
    const loc = newLocation("offline");
    const agent = await connectAgent(loc, "agent_bench_04", "bench_04", [zebra("zebra_04")]);
    agent.close();
    await waitForPrinterStatus(loc, "zebra_04", "offline");

    const job = await submitJob(labelJob(loc));
    expect(job).toMatchObject({ status: "held_agent_offline", fault_reason: "agent_offline", printer_id: "zebra_04" });

    const failFast = await submitJob(labelJob(loc, { on_printer_fault: { strategy: "fail_fast" } }));
    expect(failFast.status).toBe("failed");

    const rpcOffline = await post(`/v1/locations/${loc}/printers/zebra_04/rpc`, { action: "refresh_telemetry" });
    expect(rpcOffline.status).toBe(409);

    const reconnected = await connectAgent(loc, "agent_bench_04", "bench_04", [zebra("zebra_04")]);
    const dispatch = await reconnected.nextOfType<DispatchMessage>("job.dispatch");
    expect(dispatch.job_id).toBe(job.job_id);
    expect(reconnected.framesOfType("job.dispatch")).toHaveLength(1);

    const rpc = await post(`/v1/locations/${loc}/printers/zebra_04/rpc`, { action: "calibrate_zpl_media" });
    expect(rpc.status).toBe(202);
    const invoke = await reconnected.nextOfType<Extract<RelayToAgentMessage, { type: "rpc.invoke" }>>("rpc.invoke");
    expect(invoke).toMatchObject({ printer_id: "zebra_04", action: "calibrate_zpl_media" });

    const events = await sqlRows<{ type: string }>(loc, "SELECT type FROM outbox ORDER BY seq_id");
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["agent.offline", "job.held_fault", "job.failed"]));
  });

  it("13. uses same_station_backup only within the station", async () => {
    const loc = newLocation("backup");
    const bench04 = await connectAgent(loc, "agent_bench_04", "bench_04", [
      zebra("zebra_04a", 300, "ribbon_out"),
      zebra("zebra_04b", 203),
    ]);
    const bench05 = await connectAgent(loc, "agent_bench_05", "bench_05", [zebra("zebra_05")]);

    const job = await submitJob(
      labelJob(loc, { printer_id: "zebra_04a", on_printer_fault: { strategy: "same_station_backup" } }),
    );
    expect(job).toMatchObject({ status: "dispatched_to_agent", printer_id: "zebra_04b" });
    const dispatch = await bench04.nextOfType<DispatchMessage>("job.dispatch");
    expect(dispatch.printer_id).toBe("zebra_04b");
    expect(bench05.framesOfType("job.dispatch")).toHaveLength(0);

    // With the backup also down, the job holds rather than leaving the bench.
    bench04.sendJson({ type: "printer.telemetry", printer_id: "zebra_04b", telemetry: telemetry("paper_out") });
    await waitForPrinterStatus(loc, "zebra_04b", "paper_out");
    const held = await submitJob(
      labelJob(loc, { printer_id: "zebra_04a", on_printer_fault: { strategy: "same_station_backup" } }),
    );
    expect(held).toMatchObject({ status: "held_printer_fault", printer_id: "zebra_04a", fault_reason: "ribbon_out" });
    expect(bench05.framesOfType("job.dispatch")).toHaveLength(0);
  });
});

describe("edge API", () => {
  it("serves health, CORS preflight, and rejects unauthenticated calls", async () => {
    const health = await exports.default.fetch(new Request(`${BASE}/health`));
    expect(health.status).toBe(200);
    expect(health.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await health.json()).toMatchObject({ ok: true, service: "spoolgrid-relay" });

    const preflight = await exports.default.fetch(
      new Request(`${BASE}/v1/jobs`, {
        method: "OPTIONS",
        headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST" },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const allowed = preflight.headers.get("Access-Control-Allow-Headers")!;
    for (const header of ["Authorization", "Idempotency-Key", "Content-Type"]) {
      expect(allowed).toContain(header);
    }

    const badCredentials: Record<string, string>[] = [
      {},
      { Authorization: "Bearer sg_wrong_key" },
      { Authorization: "Basic !!!" },
    ];
    for (const headers of badCredentials) {
      const response = await exports.default.fetch(
        new Request(`${BASE}/v1/locations/loc_x/status`, { headers }),
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("UNAUTHORIZED");
    }

    const invalid = await post("/v1/jobs", { location_id: "loc_x" });
    expect(invalid.status).toBe(400);
    const unknownRole = await post("/v1/jobs", labelJob(newLocation("empty")));
    expect(unknownRole.status).toBe(409);
    expect(((await unknownRole.json()) as { error: { code: string } }).error.code).toBe(
      "NO_ONLINE_PRINTER_FOR_ROLE",
    );
    expect((await api("/v1/nope")).status).toBe(404);
  });

  it("authenticates KV-backed API keys by SHA-256 digest and isolates orgs", async () => {
    const liveKey = "sg_live_test_key_1";
    const revokedKey = "sg_live_test_key_revoked";
    await env.API_KEYS.put(
      `key:${await sha256Hex(liveKey)}`,
      JSON.stringify({ orgId: "org_acme", keyId: "key_1", active: true }),
    );
    await env.API_KEYS.put(
      `key:${await sha256Hex(revokedKey)}`,
      JSON.stringify({ orgId: "org_acme", keyId: "key_2", active: false }),
    );

    const loc = newLocation("tenant");
    await connectAgent(loc, "agent_bench_04", "bench_04", [zebra("zebra_04")]);

    const live = await api(`/v1/locations/${loc}/status`, { headers: { Authorization: `Bearer ${liveKey}` } });
    expect(live.status).toBe(200);
    // Same location_id, different org: a different (empty) Durable Object.
    expect(((await live.json()) as { snapshot: SiteSnapshot }).snapshot.printers).toHaveLength(0);
    expect((await getSnapshot(loc)).printers).toHaveLength(1);

    const revoked = await api(`/v1/locations/${loc}/status`, { headers: { Authorization: `Bearer ${revokedKey}` } });
    expect(revoked.status).toBe(401);
  });

  it("validates ZPL + GS1-128 and previews 203↔300 DPI conversion", async () => {
    const response = await exports.default.fetch(
      new Request(`${BASE}/v1/validate/zpl`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ zpl: ZPL_203, target_dpi: 300 }),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      validation: { valid: boolean; detected_dpi_hint?: number; barcode_count: number };
      conversion: { source_dpi: number; target_dpi: number; converted: boolean; zpl: string };
    };
    expect(body.validation).toMatchObject({ valid: true, detected_dpi_hint: 203 });
    expect(body.validation.barcode_count).toBeGreaterThan(0);
    expect(body.conversion).toMatchObject({ source_dpi: 203, target_dpi: 300, converted: true });
    expect(body.conversion.zpl).toContain("^PW1200");

    const bad = await post("/v1/validate/zpl", { zpl: "^XA^FO10,10^BCN,100^FD>;00123456789012345678^FS" });
    const badBody = (await bad.json()) as { validation: { valid: boolean; issues: Array<{ code: string }> } };
    expect(badBody.validation.valid).toBe(false);
    expect(badBody.validation.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(["MISSING_XZ", "INVALID_SSCC18_CHECK_DIGIT"]),
    );
  });
});
