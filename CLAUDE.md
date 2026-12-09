# SpoolGrid Engineering Invariants

- **Data Plane Isolation**: `workers/relay` must remain sub-300ms, deterministic, and completely free of LLM calls.
- **Cloudflare Durable Objects**:
  - One SQLite-backed `SiteRelayDO` per physical warehouse (`location_id`).
  - Always pass `{ locationHint }` when obtaining a DO stub.
  - `ws.serializeAttachment()` MUST remain `<256 bytes` (`{ agentId, stationId, protocolVersion, kind }`). NEVER store printer lists or job data in WebSocket attachments (16 KiB hard limit).
  - Use `setWebSocketAutoResponse` for `"ping"` -> `"pong"`. NEVER schedule recurring 60s idle alarms.
  - Use a single SQLite `timers` table + transactional `outbox` table to multiplex Cloudflare's single DO alarm safely.
  - Run `wrangler types` after any `wrangler.jsonc` binding change. Never hand-write `Env`.
  - Keep `observability.enabled = true` and `observability.traces.enabled = true` in `wrangler.jsonc`.
- **Blob Delivery**: Serve R2 blobs through the relay Worker (`/v1/blobs/:id`) with HMAC-signed tokens — NEVER hand `r2.cloudflarestorage.com` URLs to warehouse agents.
- **Warehouse Safety**:
  - Default shipping-label failure mode is `hold_and_notify_operator` — NEVER silently reroute single-order shipping labels to another packer's bench.
  - Report hardware verification honestly: `device_verified` (Zebra TCP 9100 `~HS`, Zebra WebLink, IPP completed) vs. `spooled_to_os` (WinSpool / Rollo / Dymo).
- **Shared Contracts**: All wire schemas, ZPL helpers, and error codes live in `@spoolgrid/protocol`.
