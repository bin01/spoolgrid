import { LocationHintSchema, type LocationHint } from "@spoolgrid/protocol";

/**
 * Durable Object name for a warehouse. Scoped by org so one tenant can never
 * address another tenant's SiteRelayDO by guessing a location_id.
 */
export function siteRelayName(orgId: string, locationId: string): string {
  return `${orgId}/${locationId}`;
}

/** Deterministic regional placement hint; falls back to the protocol default. */
export function resolveLocationHint(value: unknown): LocationHint {
  const parsed = LocationHintSchema.safeParse(value);
  return parsed.success ? parsed.data : "enam";
}

const encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return encoder.encode(value).byteLength;
}

export function logJson(
  level: "info" | "warn" | "error",
  message: string,
  fields: Record<string, unknown> = {},
): void {
  const line = JSON.stringify({ level, message, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
