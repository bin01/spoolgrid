# SpoolGrid

Zero-drop cloud printing, live USB shipping scales, automatic DPI/format transcoding, and Retail Compliance Label Studio for e-commerce warehouses and 3PL fulfillment SaaS.

Built on **Cloudflare Workers + SQLite Durable Objects (WebSocket Hibernation) + R2 + Queues** with a **Rust** local packing-station agent.

## Monorepo Structure

- [`docs/BLUEPRINT.md`](./docs/BLUEPRINT.md) — Audited v2 0-to-1 product, architecture, pricing, and engineering roadmap.
- [`packages/protocol`](./packages/protocol) — Shared Zod schemas, WebSocket wire contracts, ZPL `~HS` telemetry parser, 203↔300 DPI scaler, doc-tab overlay, and GS1-128/ZPL validator.
- [`workers/relay`](./workers/relay) — Cloudflare hot data plane (`SiteRelayDO`, Edge API Worker, R2 blob proxy, auto-transcoding, Zebra WebLink WSS, live scale streaming, webhook queue).
- [`apps/simulator`](./apps/simulator) — Mock warehouse agent simulating Zebra ZD421 (`~HS` fault injection), Rollo X1038 (raster-only), Brother Laser, and USB HID Shipping Scale over live WebSockets.
- [`apps/web`](./apps/web) — Stripe-style Live Job Inspector, Packing Bench Simulator, Operator Hold/Reroute Toast UI, and ZPL/GS1 Validator.

## Quickstart

```bash
pnpm install
pnpm typecheck
pnpm test

# Run locally in 3 terminals:
pnpm dev:relay
pnpm dev:sim
pnpm dev:web
```
