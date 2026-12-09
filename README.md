# SpoolGrid

Zero-drop cloud printing, live USB shipping scales, automatic DPI/format transcoding, WebAssembly Flexbox Label DSL, Retail EDI/GS1-128 Compliance Studio, and Multi-Tenant Control Plane for e-commerce warehouses and 3PL fulfillment SaaS.

Built on **Cloudflare Workers + SQLite Durable Objects (WebSocket Hibernation) + D1 + KV + R2 + Queues** with a native **Rust** packing-station agent and `taffy` WASM compiler.

## Live Cloudflare Deployment

- **Web Console + Rust WASM Studio:** https://spoolgrid-web.snehal-kumar.workers.dev
- **Relay Data Plane (SQLite Durable Objects + WSS):** https://spoolgrid-relay.snehal-kumar.workers.dev
- **Control Plane (D1 Multi-Tenant + Pairing + Billing + Studio):** https://spoolgrid-control.snehal-kumar.workers.dev

## Monorepo Structure

- [`docs/BLUEPRINT.md`](./docs/BLUEPRINT.md) — Audited v2 0-to-1 product, architecture, pricing, and engineering roadmap.
- [`packages/protocol`](./packages/protocol) — Shared Zod schemas, WebSocket wire contracts, ZPL `~HS` telemetry parser, 203↔300 DPI scaler, doc-tab overlay, and GS1-128/ZPL validator.
- [`packages/sdk`](./packages/sdk) — Official TypeScript SDK (`SpoolGridClient` + `ControlPlaneClient`), idempotency-safe retries, HMAC webhook verification, Guided Diagnostics, and [OpenAPI 3.1 spec](./packages/sdk/openapi.json).
- [`packages/mcp`](./packages/mcp) — Official MCP stdio server (`@spoolgrid/mcp`) with 6 tools for AI coding agents.
- [`workers/relay`](./workers/relay) — Cloudflare hot data plane (`SiteRelayDO`, Edge API Worker, R2/KV HMAC blob proxy, auto-transcoding, Zebra Link-OS WebLink WSS, live scale streaming, webhook queue, PrintNode drop-in compat shim).
- [`workers/control`](./workers/control) — Cloudflare D1 multi-tenant Control Plane (B2B2B customer sub-orgs, instant KV API key mint/revoke, atomic 6-digit pairing codes, Stripe HMAC-SHA256 webhooks & station-metered plans, AI Retail Compliance Label Studio & template registry).
- [`agent`](./agent) — Native **Rust** workspace:
  - [`agent/crates/spoolgrid-agent`](./agent/crates/spoolgrid-agent) — Local packing-station daemon (`enroll --pair`, `discover`, `run`, `compile-label`; Raw TCP 9100 + pre/post `~HS` & `~JA` fault guard; macOS/Linux CUPS; Windows WinSpool stub; USB HID `0x8D` shipping scale decoder; SHA-256 blob verifier).
  - [`agent/crates/label-dsl`](./agent/crates/label-dsl) — Structured Flexbox Label DSL (`taffy`) compiling to native vector 203/300 DPI ZPL II + SVG preview + GS1-128 SSCC-18/GTIN-14 validation.
  - [`agent/crates/label-dsl-wasm`](./agent/crates/label-dsl-wasm) — `wasm-pack` WebAssembly binding bundled into `apps/web/public/wasm/`.
- [`apps/simulator`](./apps/simulator) — Mock warehouse agent simulating Zebra ZD421 (`~HS` fault injection), Rollo X1038 (raster-only), Brother Laser, and Dymo M25 USB HID scale over live WebSockets.
- [`apps/web`](./apps/web) — Stripe-style Live Job Inspector, Operator Hold/Reroute Banner, white-label `<PrinterSetup />` live 6-digit pairing modal, Guided Print Diagnostics, Retail Compliance Label Studio (with Rust WASM engine), ZPL/GS1 Validator, Multi-Tenant Admin & Billing, and API/PrintNode Playground.

## Quickstart (Local)

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build

# Rust agent, Label DSL, and WASM build
cd agent && cargo test --workspace && cargo clippy --workspace --all-targets -- -D warnings
cd crates/label-dsl-wasm && wasm-pack build --target web --out-dir pkg

# Run locally:
pnpm --filter @spoolgrid/control dev   # http://127.0.0.1:8788
pnpm dev:relay                         # http://127.0.0.1:8787
pnpm dev:sim                           # http://127.0.0.1:8789
pnpm dev:web                           # http://localhost:5173
```
