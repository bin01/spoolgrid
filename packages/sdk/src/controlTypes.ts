import type { LocationHint } from "@spoolgrid/protocol";

// Wire types for the SpoolGrid Control Plane (`workers/control`): orgs, B2B2B
// sub-orgs, scoped API keys, agent pairing codes, billing and the Retail
// Compliance Label Studio. Snake_case mirrors the JSON exactly.

export type PlanTier = "free" | "starter" | "warehouse" | "3pl" | "integrator";

export const PLAN_TIERS: readonly PlanTier[] = ["free", "starter", "warehouse", "3pl", "integrator"];

export type ComplianceStandard = "retail_gs1_sscc18" | "amazon_fba" | "shipping_4x6" | "internal_sku";

export const COMPLIANCE_STANDARDS: readonly ComplianceStandard[] = ["retail_gs1_sscc18", "amazon_fba", "shipping_4x6", "internal_sku"];

export type PairingStatus = "pending" | "claimed" | "expired";

export interface Org {
  org_id: string;
  /** Set for B2B2B customer sub-orgs; `null` for top-level orgs. */
  parent_org_id: string | null;
  name: string;
  plan_tier: PlanTier;
  printer_limit: number;
  scale_limit: number;
  /** `null` means unlimited. */
  monthly_print_limit: number | null;
  stripe_customer_id?: string | null;
  stripe_subscription_id?: string | null;
  created_at_ms: number;
}

export interface Location {
  location_id: string;
  org_id: string;
  name: string;
  location_hint: LocationHint;
  timezone: string;
  maintenance_start_hour?: number;
  maintenance_end_hour?: number;
  created_at_ms: number;
}

/** API key metadata. The plaintext secret is only ever returned once, by {@link CreateApiKeyResult}. */
export interface ApiKeyRecord {
  key_id: string;
  org_id: string;
  label: string;
  /** First characters of the key (e.g. `sg_live_3f7c`) for identification. */
  key_prefix: string;
  active: boolean;
  scopes?: string[];
  created_at_ms: number;
  revoked_at_ms?: number | null;
}

export interface PlanSummary {
  tier: PlanTier;
  name: string;
  /** Monthly base price in US dollars. */
  monthly_price_usd: number;
  printer_limit: number;
  scale_limit: number;
  /** `null` means unlimited. */
  monthly_print_limit: number | null;
  description?: string;
}

export interface OrgOverview {
  org: Org;
  sub_orgs: Org[];
  locations: Location[];
  api_keys: ApiKeyRecord[];
  plans: PlanSummary[];
}

export interface CreateSubOrgInput {
  name: string;
  plan_tier?: PlanTier;
  location_name?: string;
  location_hint?: LocationHint;
}

export interface CreateSubOrgResult {
  org: Org;
  location: Location | null;
}

export interface CreateApiKeyInput {
  label: string;
  /** Mint the key for one of the caller's sub-orgs instead of the caller's own org. */
  target_org_id?: string;
  scopes?: string[];
}

export interface CreateApiKeyResult {
  /** Plaintext secret (`sg_live_…`). Shown exactly once; store it now. */
  api_key: string;
  key: ApiKeyRecord;
}

export interface RevokeApiKeyResult {
  revoked: true;
  key_id: string;
}

export interface CreatePairingCodeInput {
  location_id: string;
  station_id: string;
  location_hint?: LocationHint;
}

export interface PairingCode {
  /** Short, single-use code such as `K7P-492`. */
  code: string;
  expires_at_ms: number;
  /** Ready-to-paste `spoolgrid-agent enroll --pair … --control …` command. */
  enroll_command: string;
}

export interface PairingCodeStatus {
  code: string;
  status: PairingStatus;
  location_id: string;
  station_id: string;
  expires_at_ms: number;
  claimed_at_ms?: number | null;
  claimed_agent_id?: string | null;
}

export interface ClaimPairingCodeInput {
  code: string;
  agent_id?: string;
  hostname?: string;
  os?: string;
}

export interface ClaimPairingCodeResult {
  agent_id: string;
  /** Scoped agent key. Shown exactly once. */
  api_key: string;
  relay_url: string;
  location_id: string;
  location_hint: LocationHint;
  station_id: string;
}

export interface BillingCheckoutInput {
  plan_tier: PlanTier;
  success_url?: string;
  cancel_url?: string;
}

export interface BillingCheckoutResult {
  /** `test_preview` when no Stripe secret is configured on the control plane. */
  mode: "stripe" | "test_preview";
  checkout_url: string;
  plan: PlanSummary;
}

// ---------------------------------------------------------------------------
// Label DSL (mirrors agent/crates/label-dsl/src/schema.rs)
// ---------------------------------------------------------------------------

export type LabelDpi = 203 | 300;

export interface LabelDocument {
  width_in?: number;
  height_in?: number;
  dpi?: LabelDpi;
  padding_in?: number;
  variables?: Record<string, string>;
  root: LabelNode;
}

export type LabelNode =
  | ({ type: "box" } & BoxNode)
  | ({ type: "text" } & TextNode)
  | ({ type: "barcode128" } & Barcode128Node)
  | ({ type: "qr_code" } & QrCodeNode)
  | ({ type: "divider" } & DividerNode);

export interface BoxNode {
  direction?: "row" | "column";
  gap_in?: number;
  padding_in?: number;
  border_pt?: number;
  justify?: "start" | "center" | "end" | "space_between" | "space_around" | "space_evenly";
  align?: "start" | "center" | "end" | "stretch";
  grow?: number;
  width_in?: number;
  height_in?: number;
  children?: LabelNode[];
}

export interface TextNode {
  content: string;
  font_pt?: number;
  bold?: boolean;
  align?: "left" | "center" | "right";
  max_lines?: number;
}

export interface Barcode128Node {
  data: string;
  height_in?: number;
  module_width_dots?: number;
  show_text?: boolean;
  gs1?: boolean;
}

export interface QrCodeNode {
  data: string;
  magnification?: number;
}

export interface DividerNode {
  thickness_pt?: number;
}

export interface GenerateComplianceLabelInput {
  prompt: string;
  standard?: ComplianceStandard;
  dpi?: LabelDpi;
  retailer?: string;
}

export interface GenerateComplianceLabelResult {
  document: LabelDocument;
  standard: ComplianceStandard;
  warnings: string[];
  /** `ai` when synthesized by the LLM, `deterministic` for the rule-based synthesizer. */
  source: "ai" | "deterministic";
}

export interface LabelTemplate {
  template_id: string;
  org_id: string;
  name: string;
  standard: ComplianceStandard;
  /** The template's `LabelDocument`, serialized as JSON. */
  dsl_json: string;
  version: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface SaveTemplateInput {
  name: string;
  standard: ComplianceStandard;
  /** A `LabelDocument` object or its JSON serialization. */
  dsl_json: string | LabelDocument;
}

export interface UpdateTemplateInput {
  name?: string;
  dsl_json: string | LabelDocument;
}

export interface ControlHealthResponse {
  ok: boolean;
  service: string;
  environment?: string;
  time_ms: number;
}
