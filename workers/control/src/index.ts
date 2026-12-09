import { SpoolGridErrorCode } from "@spoolgrid/protocol";
import { requireAuth, requireScope } from "./auth";
import {
  CheckoutSchema,
  handleCheckout,
  handleCheckoutPreview,
  handleStripeWebhook,
} from "./billing";
import {
  HttpError,
  errorResponse,
  json,
  logJson,
  readJson,
  readText,
  type ControlEnv,
} from "./http";
import {
  CreateApiKeySchema,
  handleCreateApiKey,
  handleListApiKeys,
  handleRevokeApiKey,
} from "./keys";
import {
  CreateLocationSchema,
  CreateSubOrgSchema,
  UpdateLocationSchema,
  handleCreateLocation,
  handleCreateSubOrg,
  handleDeleteLocation,
  handleGetOrg,
  handleListLocations,
  handleListSubOrgs,
  handleUpdateLocation,
} from "./orgs";
import {
  ClaimPairingCodeSchema,
  CreatePairingCodeSchema,
  handleClaimPairingCode,
  handleCreatePairingCode,
  handleGetPairingCode,
} from "./pairing";
import { StudioRequestSchema, handleStudioGenerate } from "./studio";
import {
  CreateTemplateSchema,
  UpdateTemplateSchema,
  handleCreateTemplate,
  handleDeleteTemplate,
  handleGetTemplate,
  handleListTemplates,
  handleUpdateTemplate,
} from "./templates";

import {
  ChangePasswordSchema,
  LoginSchema,
  SignupSchema,
  handleChangePassword,
  handleLogin,
  handleLogout,
  handleMe,
  handleSignup,
} from "./users";
import { SECURITY_HEADERS, clientIp, enforceRateLimit } from "./security";
import {
  CreateWebhookSchema,
  UpdateWebhookSchema,
  handleCreateWebhook,
  handleDeleteWebhook,
  handleListWebhooks,
  handleTestWebhook,
  handleUpdateWebhook,
} from "./webhooks";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Expose-Headers": "X-Request-Id",
  "Access-Control-Max-Age": "86400",
};

function withCors(response: Response, requestId: string): Response {
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(CORS_HEADERS)) out.headers.set(name, value);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) out.headers.set(name, value);
  out.headers.set("X-Request-Id", requestId);
  return out;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Malformed URL path.");
  }
}

async function route(request: Request, env: ControlEnv): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method;
  const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);
  const [s0, s1, s2] = segments;
  const is = (m: string, ...path: string[]) =>
    method === m && segments.length === path.length && path.every((p, i) => p === "*" || p === segments[i]);

  if (is("GET", "health") || (method === "GET" && segments.length === 0)) {
    return json({
      ok: true,
      service: "spoolgrid-control",
      environment: env.ENVIRONMENT,
      time_ms: Date.now(),
    });
  }
  if (s0 !== "v1") throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Route not found.", undefined, 404);

  // --- Public routes: user auth, pairing claim, Stripe webhook & checkout preview.
  if (is("POST", "v1", "auth", "signup")) {
    const body = await readJson(request, SignupSchema);
    await enforceRateLimit(env, "signup", clientIp(request), 10, 900);
    return json(await handleSignup(env, body), 201);
  }
  if (is("POST", "v1", "auth", "login")) {
    const body = await readJson(request, LoginSchema);
    await enforceRateLimit(env, "login", `${clientIp(request)}:${body.email.toLowerCase()}`, 12, 300);
    return json(await handleLogin(env, body));
  }
  if (is("POST", "v1", "pairing-codes", "claim")) {
    await enforceRateLimit(env, "pair_claim", clientIp(request), 20, 300);
    return json(await handleClaimPairingCode(env, await readJson(request, ClaimPairingCodeSchema)));
  }
  if (is("POST", "v1", "billing", "webhook")) {
    // The signature covers the exact bytes Stripe sent, so read the raw body.
    return json(await handleStripeWebhook(env, request, await readText(request, 1024 * 1024)));
  }
  if (is("GET", "v1", "billing", "checkout", "preview")) {
    return json(handleCheckoutPreview(url));
  }

  const auth = await requireAuth(request, env);

  // --- Authenticated user session routes
  if (is("GET", "v1", "auth", "me")) {
    requireScope(auth, "admin", "print", "read");
    return json(await handleMe(env, auth));
  }
  if (is("POST", "v1", "auth", "logout")) {
    return json(await handleLogout(env, auth));
  }
  if (is("POST", "v1", "auth", "password")) {
    return json(await handleChangePassword(env, auth, await readJson(request, ChangePasswordSchema)));
  }

  // --- Webhooks
  if (s1 === "webhooks") {
    requireScope(auth, "admin");
    if (is("GET", "v1", "webhooks")) return json(await handleListWebhooks(env, auth));
    if (is("POST", "v1", "webhooks")) {
      return json(await handleCreateWebhook(env, auth, await readJson(request, CreateWebhookSchema)), 201);
    }
    if (is("PATCH", "v1", "webhooks", "*")) {
      return json(await handleUpdateWebhook(env, auth, s2!, await readJson(request, UpdateWebhookSchema)));
    }
    if (is("DELETE", "v1", "webhooks", "*")) {
      return json(await handleDeleteWebhook(env, auth, s2!));
    }
    if (is("POST", "v1", "webhooks", "*", "test")) {
      return json(await handleTestWebhook(env, auth, s2!));
    }
  }

  // --- Locations (warehouses)
  if (s1 === "locations") {
    if (is("GET", "v1", "locations")) {
      requireScope(auth, "admin", "print", "read");
      return json(await handleListLocations(env, auth));
    }
    if (is("POST", "v1", "locations")) {
      requireScope(auth, "admin");
      return json(await handleCreateLocation(env, auth, await readJson(request, CreateLocationSchema)), 201);
    }
    if (is("PATCH", "v1", "locations", "*")) {
      requireScope(auth, "admin");
      return json(await handleUpdateLocation(env, auth, s2!, await readJson(request, UpdateLocationSchema)));
    }
    if (is("DELETE", "v1", "locations", "*")) {
      requireScope(auth, "admin");
      return json(await handleDeleteLocation(env, auth, s2!));
    }
  }

  // --- Org and sub-orgs
  if (is("GET", "v1", "org")) {
    requireScope(auth, "admin", "print", "read");
    return json(await handleGetOrg(env, auth));
  }
  if (is("GET", "v1", "orgs", "sub-orgs")) {
    requireScope(auth, "admin", "read");
    return json(await handleListSubOrgs(env, auth));
  }
  if (is("POST", "v1", "orgs", "sub-orgs")) {
    requireScope(auth, "admin");
    return json(await handleCreateSubOrg(env, auth, await readJson(request, CreateSubOrgSchema)), 201);
  }

  // --- API keys
  if (s1 === "api-keys") {
    requireScope(auth, "admin");
    if (is("GET", "v1", "api-keys")) {
      return json(await handleListApiKeys(env, auth, url.searchParams.get("org_id")));
    }
    if (is("POST", "v1", "api-keys")) {
      return json(await handleCreateApiKey(env, auth, await readJson(request, CreateApiKeySchema)), 201);
    }
    if (is("DELETE", "v1", "api-keys", "*") || is("POST", "v1", "api-keys", "*", "revoke")) {
      return json(await handleRevokeApiKey(env, auth, s2!));
    }
  }

  // --- Pairing codes
  if (s1 === "pairing-codes") {
    requireScope(auth, "admin");
    if (is("POST", "v1", "pairing-codes")) {
      const body = await readJson(request, CreatePairingCodeSchema);
      return json(await handleCreatePairingCode(env, auth, body, url.origin), 201);
    }
    if (is("GET", "v1", "pairing-codes", "*")) {
      return json(await handleGetPairingCode(env, auth, s2!));
    }
  }

  // --- Billing
  if (is("POST", "v1", "billing", "checkout")) {
    requireScope(auth, "admin");
    return json(await handleCheckout(env, auth, await readJson(request, CheckoutSchema), url.origin));
  }

  // --- Label studio and templates
  if (is("POST", "v1", "studio", "generate")) {
    requireScope(auth, "admin", "print");
    return json(await handleStudioGenerate(env, await readJson(request, StudioRequestSchema)));
  }
  if (s1 === "templates") {
    if (method === "GET") requireScope(auth, "admin", "print", "read");
    else requireScope(auth, "admin", "print");
    if (is("GET", "v1", "templates")) return json(await handleListTemplates(env, auth));
    if (is("POST", "v1", "templates")) {
      return json(await handleCreateTemplate(env, auth, await readJson(request, CreateTemplateSchema)), 201);
    }
    if (is("GET", "v1", "templates", "*")) return json(await handleGetTemplate(env, auth, s2!));
    if (is("PUT", "v1", "templates", "*")) {
      const body = await readJson(request, UpdateTemplateSchema);
      return json(await handleUpdateTemplate(env, auth, s2!, body));
    }
    if (is("DELETE", "v1", "templates", "*")) return json(await handleDeleteTemplate(env, auth, s2!));
  }

  throw new HttpError(SpoolGridErrorCode.INVALID_REQUEST, "Route not found.", undefined, 404);
}

export default {
  async fetch(request: Request, env: ControlEnv): Promise<Response> {
    const requestId = request.headers.get("cf-ray") ?? crypto.randomUUID();
    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), requestId);
    }
    try {
      return withCors(await route(request, env), requestId);
    } catch (error) {
      if (error instanceof HttpError) return withCors(errorResponse(error, requestId), requestId);
      logJson("error", "unhandled control-plane error", {
        request_id: requestId,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      });
      return withCors(
        errorResponse(
          new HttpError(SpoolGridErrorCode.INTERNAL_ERROR, "Internal error."),
          requestId,
        ),
        requestId,
      );
    }
  },
} satisfies ExportedHandler<ControlEnv>;
