# SpoolGrid

Zero-drop cloud printing, live USB shipping scales, automatic DPI/format transcoding, structured Flexbox Label DSL, and Guided Print Diagnostics for e-commerce warehouses and 3PL fulfillment SaaS.

Built on **Cloudflare Workers + SQLite Durable Objects (WebSocket Hibernation) + R2 + Queues** with a native **Rust** packing-station agent and `taffy`-powered ZPL/GS1-128 compiler.

## Monorepo Structure

- [`docs/BLUEPRINT.md`](./docs/BLUEPRINT.md) — Audited v2 0-to-1 product, architecture, pricing, and engineering roadmap.
- [`packages/protocol`](./packages/protocol) — Shared Zod schemas, WebSocket wire contracts, ZPL `~HS` telemetry parser, 203↔300 DPI scaler, doc-tab overlay, and GS1-128/ZPL validator.
- [`packages/sdk`](./packages/sdk) — Official zero-bloat TypeScript SDK (`SpoolGridClient`), idempotency-safe retries, HMAC webhook verification, shared Guided Diagnostics engine, and [OpenAPI 3.1 spec](./packages/sdk/openapi.json).
- [`packages/mcp`](./packages/mcp) — Official MCP stdio server (`@spoolgrid/mcp`) giving AI coding agents 6 tools (`spoolgrid_list_fleet`, `spoolgrid_validate_zpl`, `spoolgrid_print_label`, `spoolgrid_print_bundle`, `spoolgrid_inspect_jobs`, `spoolgrid_diagnose_printer`).
- [`workers/relay`](./workers/relay) — Cloudflare hot data plane (`SiteRelayDO`, Edge API Worker, R2 HMAC blob proxy, auto-transcoding, Zebra Link-OS WebLink WSS, live scale streaming, webhook queue, PrintNode drop-in compat shim).
- [`agent`](./agent) — Native **Rust** workspace:
  - [`agent/crates/spoolgrid-agent`](./agent/crates/spoolgrid-agent) — Local packing-station daemon (WSS with `"ping"`/`"pong"` keepalives, Raw TCP 9100 + pre/post `~HS` verification & `~JA` fault guard, macOS/Linux CUPS discovery & printing, Windows WinSpool stub, USB HID `0x8D` shipping scale decoder, R2 SHA-256 blob verifier, enrollment CLI).
  - [`agent/crates/label-dsl`](./agent/crates/label-dsl) — Structured Flexbox Label DSL (`taffy`) compiling to native vector 203/300 DPI ZPL II + SVG preview + GS1-128 SSCC-18/GTIN-14 check-digit validation.
- [`apps/simulator`](./apps/simulator) — Mock warehouse agent simulating Zebra ZD421 (`~HS` fault injection), Rollo X1038 (raster-only), Brother Laser, and Dymo M25 USB HID scale over live WebSockets.
- [`apps/web`](./apps/web) — Stripe-style Live Job Inspector, Operator Hold/Reroute Banner, white-label `<PrinterSetup />` 6-digit pairing modal, Guided Print Diagnostics modal, ZPL/GS1 Validator, and API/PrintNode Migration Playground.

## Quickstart

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build

# Rust agent & Label DSL
cd agent && cargo test --workspace && cargo build --workspace
./target/debug/spoolgrid-agent discover
./target/debug/spoolgrid-agent compile-label --preset retail-gs1 --dpi 300

# Run full stack locally in 3 terminals:
pnpm dev:relay   # Cloudflare Worker + SQLite SiteRelayDO on http://127.0.0.1:8787
pnpm dev:sim     # Simulated Zebra/Rollo/Brother/Dymo-scale bench on http://127.0.0.1:8789
pnpm dev:web     # Live Job Inspector & ZPL Validator UI on http://localhost:5173
```
