# Zero-to-One Blueprint (v2 — Post-Review): Next-Generation Cloud Print Platform

> [!IMPORTANT]
> **Working Codename:** `SpoolGrid` (placeholder)
> **Locked Stack:** Cloudflare Workers + SQLite Durable Objects (WebSocket Hibernation) + R2 + Queues + Rust Local Agent (with embedded PDFium & USB HID Scale support)
> **Locked First Vertical:** **E-Commerce & 3PL Warehouse Fulfillment** (Shopify / ShipStation / Odoo / custom WMS & ERP integrators)
> **Positioning:** *"Unbreakable packing-station infrastructure — zero-drop cloud printing, live USB scales, automatic DPI/format transcoding, and Retail Compliance Label Studio for 3PLs and fulfillment SaaS."*

---

## 0. Key Changes from Independent Neon Extra High Review

An independent Principal Systems & Product review audited v1 and caught critical technical traps, product fallacies, and scope bloat. **Every major change below is baked into this finalized v2 blueprint:**

* **Fixed 5 Cloudflare DO & Distributed-Systems Traps:**
  * Shrunk `ws.serializeAttachment()` to `<256 bytes` (`{ agentId, stationId, protocolVersion }`) to stay safely under Cloudflare's **16 KiB hard limit**; printer inventory lives strictly in DO SQLite.
  * Added deterministic `{ locationHint }` on every DO `getByName()` call so EU/US-West callers don't accidentally pin a warehouse DO across the continent.
  * Killed 60s idle alarms (which broke hibernation economics via 43k wakeups/mo + SQLite write amplification); replaced with in-flight watchdogs + coarse business-hours sweeps.
  * Replaced direct `r2.cloudflarestorage.com` presigned URLs (blocked by corporate firewalls) with Worker-proxied blobs (`relay.spoolgrid.io/v1/blobs/:id`) and edge-cached API key auth (`<5ms`).
  * Added transactional outbox timers + monotonic `sequence_id`/`event_id` on Cloudflare Queues webhooks (since Queues are at-least-once and unordered).
* **Fixed Hardware & Warehouse Physics Traps:**
  * Added embedded **PDFium** (Apache-2.0) + Windows Service/User-Session helper architecture because Windows laser printers **cannot** raw-passthrough PDF bytes.
  * Cut direct `rusb` (which breaks Windows `usbprint.sys`) and dropped false ZPL/`~HS` claims for raster-only **Rollo/Dymo/Brother** printers — cleanly splitting job state into `device_verified` vs. `spooled_to_os`.
  * Changed default shipping-label failover from dangerous silent cross-bench rerouting (causes wrong-box mixups and duplicate tracking labels!) to **`hold_and_notify_operator`** with auto-resume and explicit 1-click reroute.
  * Upgraded code signing from legacy Windows EV certs (which lost instant SmartScreen bypass in 2024) to **Microsoft Azure Artifact Signing** (`\$9.99/mo`, cloud HSM) + strict **per-location maintenance windows** for auto-updates.
* **Fixed 3 High-Impact Product & Pricing Blind Spots:**
  * **Pulled USB HID Shipping Scales (`hidapi`) into Phase 1** (and swapped the Epson receipt printer in the Phase 0 lab for a USB scale) — PrintNode already bundles scales, so without scales >50% of benches won't switch.
  * **Refocused AI Label Studio away from carrier labels** (UPS/FedEx forbid custom layouts and generate pre-certified ZPL/PDFs themselves!) onto **Retail EDI / GS1-128 Compliance Carton & Pallet Labels** (Walmart, Target, Amazon FBA, Home Depot) + internal SKU/FNSKU labels + **Carrier ZPL 4×8 Doc-Tab Overlay**.
  * **Added 3 killer missing features:** **Universal Format & DPI Auto-Transcoding** (203↔300 DPI ZPL scaling, 8.5×11→4×6 PDF crop, ZPL→thresholded raster for Rollo/Dymo), **Atomic Order Print Bundles** (label + packing slip together), and **Zebra Link-OS WebLink Direct WSS** (zero local PC for modern Ethernet/Wi-Fi Zebras!).
  * **Overhauled Pricing:** Replaced easily-abused flat `\$25/location` (which lost to PrintNode's `\$9/mo` tier, underpriced 250k-label 3PLs, and was 14× pricier than QZ Tray at 500 sites!) with **station/printer-metered tiers + volume-tiered integrator pricing**.
* **Ruthless Scope Cuts (De-Risking a 1–3 Engineer Team):**
  * **CUT:** Custom ZPL renderer from scratch in Phase 1, arbitrary HTML/CSS→ZPL compiler (replaced with Rust `taffy` Flexbox Label DSL), `rusb`, custom RPi `.img` OS builds, Natural-Language Routing Rules, autonomous `LocalSystem` `restart_spooler` AI execution (replaced with **Guided Telemetry Diagnostics + human-approved safe actions**), and the `\$79` physical hardware box.
  * **DEFERRED (Post-PMF):** Browser-to-LAN fallback (useless when cloud Shopify/UPS WAN is down + hits Safari/Firefox mixed-content & Chrome LNA/TLS cert hell) and Zero-Knowledge E2EE/HIPAA (conflicts with transcoding & templates; **Zero-Persistence mode** closes e-commerce/3PL deals cleanly).

---

## 1. Data-Oriented Vertical Wedge Analysis

| Dimension | **E-Commerce / 3PL Warehouses (SELECTED)** | **Restaurants & Retail POS** | **Healthcare / Clinics / Pharmacies** |
| :--- | :--- | :--- | :--- |
| **Market Structure & Budget** | **~72,937 US 3PL businesses** (\$72.7B US warehousing/fulfillment segment) + hundreds of thousands of self-fulfilling Shopify/WooCommerce/Odoo brands. Warehouses **already buy unbundled** middleware (PrintNode, QZ Tray, ShipStation, WMS). | Heavily captured by vertically bundled POS (Toast, Square, Clover) at \$100–\$350/mo bundling proprietary hardware & paperless KDS displays. | High WTP (\$100+/mo), **but** gated by HIPAA BAA, SOC 2 Type II, and 6–12 month EHR sales cycles. |
| **Volume & Pain** | Small brands: **500–3,000 labels/mo**; mid/3PLs: **10,000–500,000+ labels/mo**. Mixed packing-bench hardware (Zebra + Rollo + laser + USB scale) creates daily DPI, PDF-crop, and driver headaches. | Busy store: **9,000–15,000 tickets/mo** with extreme Friday/Saturday dinner bursts; standalone middleware caps at \$20–\$50/location. | Moderate steady volume (wristbands, Rx labels). |
| **On-Call Toxicity** | **Manageable:** Primarily M–F business hours around carrier cutoffs (e.g., 4 PM UPS). Operator-toast hold/reroute prevents work stoppages. | **Brutal:** 3 minutes of failure at 7 PM Friday = ruined food, walkouts, instant churn. | High clinical urgency + regulatory liability. |
| **AI & Software Feature Fit** | **10/10:** Retail EDI/GS1-128 compliance labels (Walmart/Target/Amazon FBA routing guides), automatic 203↔300 DPI / PDF-crop transcoding, atomic label+packing-slip bundles, live USB scales. | **4/10:** Plain-text 80mm kitchen chits rarely change; little visual design demand. | **6/10:** Strict Rx/wristband compliance makes AI layout edits legally sensitive. |
| **B2B2B Integrator Leverage** | **Massive:** Shopify fulfillment apps, 3PL WMS startups, Odoo/NetSuite agencies — **1 integrator brings 20–500 warehouses**. | Most POS vendors already own printing. | Long enterprise sales cycles. |

### Strategic Direction
1. **Launch exclusively for E-Commerce & 3PL Fulfillment packing stations** (thermal shipping/compliance labels + laser packing slips + USB shipping scales).
2. **How We Beat Incumbents:**
   * **Beat QZ Tray:** Zero Java/SSL cert expirations, works from handheld Zebra Android RF scanners/iPads/headless webhooks, centralized fleet monitoring, and native MSI/Intune deployment.
   * **Beat PrintNode:** Drop-in 5-minute migration API, automatic format/DPI/PDF-crop transcoding, live `<50ms` WebSocket USB scale streaming, atomic label+packing-slip bundles, true Zebra hardware telemetry, zero-PC Zebra WebLink support, and Stripe-grade observability.
   * **Beat LabelZoom/PrintBase:** Full packing-station parity (printers + scales + bundles + PrintNode drop-in shim + Retail GS1-128 Compliance Label Studio).

---

## 2. System Architecture (Cloudflare-Native)

> [!CAUTION]
> **Golden Architectural Rule:** Keep AI, billing, and the web dashboard **100% isolated from the live print data plane.** Live print dispatch must remain sub-300ms, deterministic, and unaffected by control-plane deployments or LLM latency.

```mermaid
flowchart LR
    subgraph Clients["Callers & Integrators"]
        WMS["WMS / Shopify App / Odoo / PrintNode-Shim"]
        Bench["Packing Station Browser / RF Scanner"]
        CodingAgent["Developer AI Agent (MCP)"]
    end

    subgraph CloudflareDataPlane["Cloudflare Hot Data Plane (Workers + SQLite DO + R2)"]
        Worker["Edge API Worker (Edge-Cached Auth, Transcode, Idempotency)"]
        DO["SiteRelayDO (1 SQLite DO per Location + locationHint)"]
        R2["Cloudflare R2 (Blobs >256KB served via relay.spoolgrid.io)"]
    end

    subgraph CloudflareAsync["Cloudflare Control & AI Plane (Queues + Workers + D1)"]
        Queue["Cloudflare Queues (Ordered Webhooks, Alerts, Async Jobs)"]
        ControlAPI["Control Plane + D1/Postgres (Sub-Orgs, Billing, Inspector)"]
        LabelDSL["Label DSL Compiler (Rust taffy WASM -> ZPL / TSPL / PDF)"]
        AIStudio["AI Compliance Studio (Retail Routing Guide -> DSL + zxing)"]
        Diag["Guided Print Diagnostics (Read-Only Telemetry + Safe Actions)"]
    end

    subgraph Warehouse["3PL / E-Commerce Packing Floor (Behind NAT)"]
        Agent["SpoolGrid Rust Agent (Win Service+Helper / Mac / Linux)"]
        Printers["Zebra TCP 9100 / WinSpool / CUPS (Zebra, Rollo, Brother)"]
        Scale["USB HID Shipping Scale (hidapi)"]
        WebLink["Modern Zebra Link-OS Printer (Direct WSS, Zero PC)"]
    end

    WMS -->|"POST /v1/jobs or /v1/bundles"| Worker
    Bench -->|"Live Scale WSS / Job API"| Worker
    CodingAgent -->|"MCP Tools"| LabelDSL
    Worker -->|"RPC + locationHint"| DO
    Worker -->|"Blob >256KB"| R2
    DO <-->|"Hibernating WSS (Port 443)"| Agent
    DO <-->|"Direct Zebra WebLink WSS"| WebLink
    Agent -.->|"Fetch Large Blob via Worker"| Worker
    DO -->|"Events (with sequence_id)"| Queue
    Queue --> ControlAPI
    Queue --> Diag
    Agent <-->|"TCP 9100 (~HS) / WinSpool+PDFium / CUPS"| Printers
    Agent <-->|"USB HID 0x8D (<50ms)"| Scale
```

### Cloudflare Durable Objects Engineering Rules (Audited & Hardened)

1. **Coordination Atom & Regional Pinning (`SiteRelayDO`):**
   * **One SQLite-backed Durable Object per physical warehouse (`new_sqlite_classes: ["SiteRelayDO"]`).**
   * Always instantiate/call with deterministic regional placement: `env.SITE_RELAY.get(env.SITE_RELAY.idFromName(locationId), { locationHint })` (e.g., `enam`, `wnam`, `weur`) derived from the warehouse region on creation so cross-region webhooks never misplace the DO.
   * Enable `observability.enabled = true` and `observability.traces.enabled = true` in `wrangler.jsonc`, keep compatibility date current, and run `wrangler types` after every binding change.
2. **WebSocket Hibernation & Attachment Discipline:**
   * Accept agent sockets via `this.ctx.acceptWebSocket(server)`.
   * **`ws.serializeAttachment()` stores ONLY `{ agentId, stationId, protocolVersion }` (<256 bytes — well below the 16 KiB hard limit).** Printer inventory, capabilities, and status live exclusively in DO SQLite.
   * Keepalives use `this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))` (`\$0` duration, never wakes DO).
   * **No 60s idle alarm polling:** Only arm short 5–15s watchdog timers when jobs are **in-flight**, plus optional coarse sweeps (e.g., every 10 min during configured warehouse operating hours) to keep SQLite write amplification near zero.
3. **Hot-Path Auth & Corporate-Firewall-Safe Blob Delivery:**
   * **Auth (`<5ms`):** Edge-cache hashed API key → `{ orgId, subOrgId, permissions, locationHints }` in Cloudflare KV + Worker Cache API (invalidated on key revoke). Never hit central Postgres on the print hot path.
   * **Blobs (`>256 KB`):** Multi-page PDF packing slips/invoices are stored ephemerally in R2 and fetched by the Rust agent via **`https://relay.spoolgrid.io/v1/blobs/:id`** (authenticated via short-lived HMAC token, streamed via native `env.R2.get()`). Warehouses only ever whitelist `*.spoolgrid.io:443` — never `r2.cloudflarestorage.com`.
4. **Transactional Outbox for Single-Alarm Multiplexing & Ordered Webhooks:**
   * `SiteRelayDO` stores scheduled work in SQLite `timers(id, due_at_ms, kind, ref_id)` and outbound events in `outbox(seq_id, event_id, payload, published)`.
   * On `alarm()`, state updates commit atomically in SQLite *before* publishing to Cloudflare Queues, and `setAlarm(MIN(due_at_ms))` always runs in a `finally` block so partial errors can never freeze timers.
   * Every webhook includes a monotonic per-location `sequence_id` and deterministic `event_id` so integrator WMS consumers handle Cloudflare Queues' at-least-once/unordered delivery cleanly.

### Local Rust Agent Architecture (Honest OS & Hardware Design)

* **Single Rust Core + Embedded PDFium (~25–30 MB installer, Apache-2.0 clean licensing):**
  * **Windows:** Windows Service (for unattended startup & TCP 9100 / local printers) + optional lightweight **User-Session Helper** (solves Windows Session 0 isolation for per-user mapped network printers & interactive `DEVMODE` settings). Rasterizes PDFs cleanly to Windows GDI (`HDC`) / XPS via PDFium so HP/Brother PCL/GDI laser printers and Rollo/Dymo thermal printers *never* print raw `%PDF` garbage.
  * **macOS / Linux:** `launchd` / `systemd` daemon + CUPS/IPP + Raw TCP 9100. *(No custom Raspberry Pi `.img` builds — ship a 1-line `.deb` install script for standard Raspberry Pi OS / Ubuntu.)*
  * **Transports:** **WinSpool + CUPS/IPP + Raw TCP 9100** (NO `rusb` printer driver hijacking!).
  * **USB HID Shipping Scales:** Cross-platform `hidapi` reading USB HID Usage Page `0x8D` (Dymo, Mettler-Toledo, Fairbanks, Brecknell), streaming live weight updates over the existing WSS tunnel (`<50ms`).
  * **Signing, Deployment & Safe Updates:** **Microsoft Azure Artifact Signing** (`\$9.99/mo`) + **Apple Developer Notarization** + unattended enterprise MSI installer (`msiexec /i spoolgrid.msi /qn ENROLL_TOKEN=... STATION_NAME=%COMPUTERNAME%`). Auto-updates **strictly obey per-location maintenance windows** (e.g., 2:00 AM local time, zero active jobs) via sidecar swap.

---

## 3. Core API Contract, Transcoding & Honest State Machine

### Atomic Order Print Bundles + Carrier Doc-Tab Overlay

Warehouses rarely print just a single isolated file — packing an order means **1× 4×6 shipping label + 1× 8.5×11 packing slip + optional customs invoice** at the same bench:

```json
POST /v1/bundles
Idempotency-Key: shopify_order_98234_v1
Authorization: Bearer sg_live_...

{
  "location_id": "loc_nj_3pl_01",
  "station_id": "bench_04",
  "documents": [
    {
      "role": "shipping_label_4x6",
      "source": { "type": "raw_zpl", "data": "^XA...^XZ", "source_dpi": 203 },
      "doc_tab_overlay": { "text": "SKU: WIDGET-XL x2 | BIN: A-14" },
      "auto_transcode": true
    },
    {
      "role": "packing_slip_letter",
      "source": { "type": "pdf_url", "url": "https://wms.example.com/slips/98234.pdf" }
    }
  ],
  "on_printer_fault": {
    "strategy": "hold_and_notify_operator",
    "notify_channel": "bench_toast_and_webhook"
  }
}
```

### Universal Format & DPI Auto-Transcoding (The Daily Pain Killer)

Because `SiteRelayDO` knows each printer's true protocol (`zpl`, `raster_thermal`, `pdf_laser`) and native DPI (`203` vs `300`), the pipeline automatically fixes the #1 warehouse print bugs:
* **203 ↔ 300 DPI ZPL Scaling:** Eliminates "postage-stamp" carrier labels on 300 DPI Zebra printers.
* **8.5×11 PDF → 4×6 Auto-Crop & Rotation:** Automatically trims whitespace margins and rotates marketplace PDFs (Amazon/Shopify/eBay) for 4×6 thermal rolls.
* **ZPL → Crisp Thresholded Raster (for Rollo/Dymo/Brother):** Converts carrier ZPL to clean 1-bit **nearest-neighbor thresholded** bitmaps (never error-diffusion dithering that degrades barcode edges!) so non-ZPL printers work seamlessly with ZPL-only ERPs.
* **PDF → Fast Native ZPL/GRF:** Converts 4×6 carrier PDFs into compact `^GFA` ZPL for sub-second Zebra printing.

### Honest Delivery Verification & Safe Failover

Never lie about physical print confirmation, and **never silently route a single shipping label to another packer's bench**:
* **Explicit Confirmation Tiers:**
  * `device_verified`: Supported on **Zebra TCP 9100 (`~HS`/`~HQES`)**, **Zebra Link-OS WebLink**, and **IPP `job-state: completed`** printers.
  * `spooled_to_os`: Honestly reported for one-way drivers (Windows WinSpool USB, Rollo, Dymo) so customers never mistake an OS queue handoff for physical paper exit.
* **Warehouse-Safe Failover Modes:**
  * `hold_and_notify_operator` *(Default for shipping labels)*: Holds the job cleanly when `cover_open` / `paper_out` / `offline`, auto-resumes when the packer fixes the printer, or offers a **1-click explicit reroute** to Bench 05 with a clear banner (zero accidental wrong-box mixups!).
  * `same_station_backup` / `pool_round_robin`: Automatic failover strictly for dedicated same-bench backup printers or shared bulk batch-print pools.

---

## 4. Phased Engineering Roadmap (Realistic for 1–3 Engineers)

```mermaid
flowchart LR
    P0["Phase 0: Discovery, Lab & Spikes (Wks 1-2)"] --> P1["Phase 1: Core Relay, Agent+Scales & Transcoding (Wks 3-9)"]
    P1 --> P2["Phase 2: PrintNode Shim, Multi-Tenancy & Label DSL (Wks 10-15)"]
    P2 --> P3["Phase 3: AI Retail Compliance Studio & Enterprise (Wks 16-22)"]
```

### Phase 0: Customer Discovery, Hardware Lab & 48-Hour Spikes *(Weeks 1–2)*
* **Discovery:** Interview 15–20 3PL ops leads and WMS/Odoo/Shopify app CTOs. Ask: *Which printers AND scales sit on each bench? What % is carrier ZPL vs. PDF? What breaks weekly on PrintNode/QZ Tray?* Lock in **3–5 design partners**.
* **\$600 Physical Hardware Lab (Revised):**
  1. **Zebra ZD421** (Ethernet + USB, Link-OS WebLink capable)
  2. **Rollo X1038** (USB raster-only thermal — tests non-ZPL transcoding!)
  3. **Brother/HP PCL/IPP Laser** (tests Windows GDI PDFium rendering!)
  4. **USB HID Shipping Scale** (Dymo M25 or Brecknell — replaces Epson receipt printer)
  5. **Raspberry Pi 4/5** + **smart Wi-Fi power plugs**
* **Mandatory 48-Hour Risk-Retirement Spikes (Before Writing Product Code):**
  1. **Windows Session-0 + PDFium Spike:** Prove Rust + embedded PDFium prints 4×6 and 8.5×11 PDFs silently via Windows GDI from a Windows Service (and User-Session helper) to both the Brother laser and Rollo X1038.
  2. **Zebra WebLink + TCP 9100 Spike:** Terminate a real Zebra ZD421 `v1.weblink.zebra.com` outbound WSS connection directly into a Cloudflare SQLite DO, and verify TCP 9100 `~HS`/`~HQES` behavior during lid-open and power loss.

### Phase 1: Unbreakable Core Relay, Agent v1 (Printers + Scales) & Auto-Transcoding *(Weeks 3–9)*
* **Goal:** 3–5 design partners running live daily packing benches (labels + packing slips + USB scales), replacing PrintNode cleanly.
* **Deliverables:**
  * Monorepo scaffold (`workers/relay`, `workers/api`, `agent/` in Rust, `web/` dashboard, `packages/types`).
  * `SiteRelayDO` (SQLite DO + deterministic `locationHint` + WS Hibernation `<256B` attachment + transactional multiplexed alarm outbox + `Idempotency-Key` dedupe).
  * Edge-cached API auth (`<5ms`), Worker-proxied R2 blobs (`relay.spoolgrid.io/v1/blobs/:id`), Cloudflare Queues webhooks with monotonic `sequence_id`.
  * `spoolgrid-agent` v1 (**Windows Service + Helper, macOS, Linux** — NO `rusb`, NO custom RPi `.img`): WinSpool + CUPS/IPP + Raw TCP 9100 + **embedded PDFium** + **USB HID Shipping Scales (`hidapi`)** streamed live over WSS.
  * **Format & DPI Auto-Transcoding v1:** 203↔300 DPI ZPL scaling, 8.5×11→4×6 PDF crop/rotate, ZPL→thresholded raster for Rollo/Dymo, PDF→fast ZPL/GRF.
  * **Honest Hardware Telemetry (`device_verified` vs. `spooled_to_os`)** + **Atomic Order Print Bundles** + **Safe Failover (`hold_and_notify_operator`)**.
  * **Zebra Link-OS WebLink Direct Adapter** *(if Phase 0 Spike #2 passes — zero local PC for modern Ethernet Zebras!)*.
  * **Stripe-Style Live Job Inspector** (hop-by-hop latency waterfall, telemetry snapshot, opt-in 24h encrypted preview, 1-click safe reprint).
  * **Azure Artifact Signing + Apple Notarization + Silent MSI/CLI Installer** + maintenance-window auto-updater.
* **Exit Gate:** 3 design partners printing >10,000 live orders/week, `0.00%` silent drops, `<300ms p99` API-to-Agent dispatch (inline ZPL), live scale parity, zero wrong-bench duplicates.

### Phase 2: PrintNode Migration Engine, B2B2B Multi-Tenancy & Label DSL *(Weeks 10–15)*
* **Goal:** Close first 20–40 paying warehouses + first 3–5 WMS/Shopify/Odoo SaaS integrators (`\$5k–\$10k MRR`).
* **Deliverables:**
  * **PrintNode Drop-In Compatibility Shim:** `POST /printjobs`, `GET /printers`, `GET /scales` with Basic Auth → existing PrintNode users migrate in **5 minutes by changing 1 base URL + API key**.
  * **Multi-Tenant Sub-Orgs + Embeddable `<PrinterSetup />` Modal** *(pulled forward from Phase 3!)*: SaaS integrators provision customer sites via API and embed a white-labeled 6-digit pairing & role-mapping modal (with silent MSI enrollment for IT-managed 3PLs).
  * **Structured Label DSL Compiler:** Rust `taffy` Flexbox engine compiled to **WASM** (runs identically in Worker + Browser in ~2ms) emitting true native vector **ZPL / TSPL / PDF** primitives + **Carrier ZPL 4×8 Doc-Tab Overlay API**. *(Standard HTML→PDF used strictly for 8.5×11 laser packing slips.)*
  * **Public SEO Dev Magnet:** Free **GS1-128 & ZPL Validator / 203↔300 DPI Converter / `zxing` Barcode Scannability Grader** (differentiated from Labelary) with 1-click live test print.
  * **Guided Print Diagnostics Dashboard:** Telemetry-backed plain-English fault diagnosis (model-specific steps + optional phone-photo blinking-LED/mangled-label vision triage) + **human-approved safe actions only** (`cancel_job`, `calibrate_zpl_media`, `resume_printer`) — zero autonomous `LocalSystem` spooler restarts.
  * **OpenAPI 3.1 Spec + TS/Python SDKs** + Shopify/Odoo starter connectors + thin **MCP Server** wrapper + **TUF Staged Agent Rollouts**.
  * **Stripe Billing** with station/printer-based tiers + integrator volume discounts.

### Phase 3: AI Retail Compliance Label Studio, Scanners & Enterprise *(Weeks 16–22)*
* **Goal:** Win mid-market 3PLs & larger WMS platforms (`\$15k–\$30k+ MRR`, `>115% NRR`).
* **Deliverables:**
  * **AI Retail Compliance Label Studio (High-WTP Add-On):** Upload a Walmart, Target, Amazon FBA, or Home Depot EDI-856 routing guide PDF or sample carton/pallet label → multimodal AI generates a parameterized **Structured Label DSL** template with automated **GS1-128 AI formatting, SSCC-18 check-digit verification, quiet-zone rules, and `zxing` CI/runtime scannability checks** (eliminating `\$25–\$500/carton` retail chargebacks).
  * **HID Barcode Scanner Hooks:** Scan-to-Print / Scan-to-Verify packing-station workflows over the same Rust agent.
  * **Nightly Physical HIL Chaos Suite:** Realistic assertions against the hardware bench — mid-batch power-cut recovery with explicit operator half-label confirmation, WAN-cut queue drain, lid-open hold/auto-resume, and `zxing` scannability regression tests on every PR.
  * **Enterprise & Adjacent Expansion (Only as Pulled by Revenue):** SOC 2 Type I, SSO/SAML, Zero-Persistence compliance pack; Star CloudPRNT Next / Epson Server Direct adapters (if pulling into retail/POS); and server-to-agent LAN bridge (only if demanded by on-prem ERPs — never fragile cross-host browser HTTPS hacks).

---

## 5. Revised Pricing, Unit Economics & Go-To-Market

### Pricing Model (Metered by Active Stations/Printers — Closes Loopholes & Matches Market Reality)

| Tier | Price | Target Buyer | Included |
| :--- | :--- | :--- | :--- |
| **Developer / Sandbox** | **\$0 / mo** | Devs & evaluators | Unlimited ZPL/GS1 Validator + 1 station (500 prints/mo) + MCP Server |
| **Starter** | **\$15 / mo** | Small self-fulfilling brands | Up to 2 printers + 1 USB scale, 15,000 prints/mo, auto-transcoding |
| **Warehouse Site** | **\$49 / mo** | Growing e-commerce & micro-3PLs | Up to 10 printers + 5 scales, 150,000 prints/mo, atomic bundles, Zebra telemetry, Guided Diagnostics |
| **High-Volume 3PL** | **\$149 / mo** | Multi-bench 3PL warehouses | Up to 40 printers + 20 scales, **unlimited prints**, Zebra WebLink direct, MSI/Intune, AI Compliance Studio |
| **SaaS Integrator** | **\$99 / mo base** *(incl. 10 sites, then volume-tiered: \$6 → \$4 → \$2.50/site)* | WMS, ERP, Shopify apps, Odoo agencies | White-label `<PrinterSetup />`, multi-tenant API, PrintNode drop-in shim, scales + bundles *(500-site WMS pays ~\$1,600/mo — competitive with QZ Tray & PrintNode!)* |

### Realistic Cloudflare Unit Economics
* **Busy Warehouse Site (50,000 prints/mo):** ~\$1.00–\$1.75/mo total Cloudflare COGS (accounting honestly for DO SQLite row writes across job state transitions + R2 Class A/B ops for large packing-slip PDFs + Queues + Workers, with idle WebSocket Hibernation keeping duration near \$0).
* **AI COGS:** Bounded strictly to Retail Compliance Studio template generation and rare Guided Diagnostic photo/telemetry queries (never per-print) → **<\$1.00/site/mo**.
* **Expected Gross Margin:** **85–90%**.
* **Profitability Milestone:** 10 SaaS integrators (avg \$450/mo) + 120 direct warehouses (avg \$65/mo) = **~\$12,300 MRR (\$148k ARR)** with tiny infra cost.

### Go-To-Market Playbook (First 100 Paying Customers)
1. **5-Minute PrintNode Switcher Wedge:** Launch with the PrintNode Drop-In Compatibility Shim + USB Scale parity + a dead-simple migration guide (*"Keep your existing code, swap 1 URL, get auto-transcoding + live telemetry + Stripe-like job inspector"*).
2. **Free High-Intent SEO Tools:** Public **GS1-128 & ZPL Validator + 203↔300 DPI Converter + `zxing` Scannability Grader** (directly solves daily 3PL pain and beats static Labelary previews).
3. **B2B2B Integrator Outbound:** Target 200 Shopify fulfillment apps, 3PL WMS startups, and Odoo/NetSuite agencies — pitch **Zebra WebLink (zero local PC)** + **white-label `<PrinterSetup />`** + **Guided Diagnostics** (killing their printer support tickets).
4. **Retail Compliance Add-On Wedge:** Market the Phase 3 **AI Retail EDI Label Studio** directly to 3PLs onboarding onto Walmart/Target/Amazon FBA wholesale programs.

---

## 6. North-Star Engineering & Business KPIs

| Category | Metric | Target |
| :--- | :--- | :--- |
| **Reliability** | Silent dropped jobs (unreported failures) | **0.00%** |
| **Safety** | Wrong-bench duplicate shipping labels caused by failover | **0.00%** |
| **Performance** | Edge API → Agent dispatch latency (p99, inline ZPL) | **< 300 ms** |
| **Scale Latency** | USB HID scale weight read → Browser/WMS update | **< 50 ms** |
| **Onboarding** | Signup to first virtual or physical print | **< 5 minutes** |
| **Growth** | Net Revenue Retention (NRR) via multi-site/bench expansion | **> 115%** |
