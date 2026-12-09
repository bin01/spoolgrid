# Label studio fixtures

`LabelDocument` JSON produced by the control plane's deterministic label studio
(`synthesizeDeterministic` in `workers/control/src/studio.ts`), one per
standard and DPI. `tests/studio_fixtures.rs` compiles each one, so a change to
the Rust schema that the TypeScript mirror (`workers/control/src/label-schema.ts`)
does not follow fails here.

Regenerate them after changing a studio layout by calling
`synthesizeDeterministic` for the prompts below and writing `result.document`
as pretty JSON:

| File | Request |
|------|---------|
| `walmart_gs1_203` | Walmart carton label with PO, dept, DC, store, SKU, carton 3 of 12, company prefix 0614141 serial 42 (`retail_gs1_sscc18`) |
| `target_gs1_300` | Target GS1-128 compliance label with an explicit SSCC, 300 dpi |
| `kroger_gs1_4x8_203` | Kroger GS1 carton label, 4 x 8 in |
| `amazon_fba_sscc_203` | Amazon FBA box label with shipment id, FNSKU, SKU and an SSCC |
| `amazon_fba_300` | Amazon FBA box label, 300 dpi |
| `shipping_4x6_203` / `_300` | Generic carrier shipping label |
| `internal_sku_203` | Internal SKU label, default 2.25 x 1.25 in |
| `internal_sku_50x25mm_300` | 50 x 25 mm bin label, 300 dpi |
