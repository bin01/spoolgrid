import { z } from "zod";

/** Ordered from smallest to largest entitlement. */
export const PlanTierSchema = z.enum(["free", "starter", "warehouse", "3pl", "integrator"]);
export type PlanTier = z.infer<typeof PlanTierSchema>;

export interface Plan {
  tier: PlanTier;
  name: string;
  /** Monthly base price in US cents. */
  price_cents_monthly: number;
  printer_limit: number;
  scale_limit: number;
  /** `null` means unlimited. */
  monthly_print_limit: number | null;
  /** Sites included in the base price (integrator tier only). */
  included_sites?: number;
  description: string;
}

/** Revised v2 pricing. */
export const PLANS: Record<PlanTier, Plan> = {
  free: {
    tier: "free",
    name: "Free",
    price_cents_monthly: 0,
    printer_limit: 1,
    scale_limit: 1,
    monthly_print_limit: 500,
    description: "1 printer, 1 scale, 500 prints/mo",
  },
  starter: {
    tier: "starter",
    name: "Starter",
    price_cents_monthly: 1500,
    printer_limit: 2,
    scale_limit: 1,
    monthly_print_limit: 15_000,
    description: "2 printers, 1 scale, 15,000 prints/mo",
  },
  warehouse: {
    tier: "warehouse",
    name: "Warehouse",
    price_cents_monthly: 4900,
    printer_limit: 10,
    scale_limit: 5,
    monthly_print_limit: 150_000,
    description: "10 printers, 5 scales, 150,000 prints/mo",
  },
  "3pl": {
    tier: "3pl",
    name: "3PL",
    price_cents_monthly: 14_900,
    printer_limit: 40,
    scale_limit: 20,
    monthly_print_limit: null,
    description: "40 printers, 20 scales, unlimited prints",
  },
  integrator: {
    tier: "integrator",
    name: "Integrator",
    price_cents_monthly: 9900,
    printer_limit: 250,
    scale_limit: 100,
    monthly_print_limit: null,
    included_sites: 10,
    description: "Base price covers 10 sites (volume tiered beyond); 250 printers, 100 scales, unlimited prints",
  },
};

export function parsePlanTier(value: unknown): PlanTier | null {
  const parsed = PlanTierSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Position in the entitlement ordering; used to cap sub-org tiers. */
export function planRank(tier: PlanTier): number {
  return PlanTierSchema.options.indexOf(tier);
}

export function planSummary(tier: PlanTier) {
  const plan = PLANS[tier];
  return {
    ...plan,
    monthly_price_usd: plan.price_cents_monthly / 100,
  };
}

/** The whole catalog, smallest tier first. */
export function planCatalog() {
  return PlanTierSchema.options.map(planSummary);
}

export function planLimits(tier: PlanTier) {
  const plan = PLANS[tier];
  return {
    printer_limit: plan.printer_limit,
    scale_limit: plan.scale_limit,
    monthly_print_limit: plan.monthly_print_limit,
  };
}
