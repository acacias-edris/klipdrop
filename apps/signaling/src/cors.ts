import type { Env } from "./types";

const STATIC_ALLOWED_ORIGINS = [
  "tauri://localhost",
  "http://tauri.localhost",
] as const;

/**
 * Normalizes a configured app URL to its origin string (e.g. "https://klipdrop.app").
 * Handles custom schemes and strips trailing slashes/paths safely.
 */
function normalizeOrigin(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin && parsed.origin !== "null") {
      return parsed.origin;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function buildAllowedOrigins(env: Env): Set<string> {
  const allowed = new Set<string>(STATIC_ALLOWED_ORIGINS);
  if (env.ALLOW_DEV_ORIGINS === "true") {
    allowed.add("http://localhost:5173");
  }
  const appOrigin = normalizeOrigin(env.VITE_APP_URL);
  if (appOrigin) {
    allowed.add(appOrigin);
  }
  return allowed;
}

export function isOriginAllowed(origin: string | null, env: Env): boolean {
  if (!origin) {
    return false;
  }
  return buildAllowedOrigins(env).has(origin);
}

export function buildCorsHeaders(origin: string): Headers {
  const headers = new Headers();
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Max-Age", "86400");
  headers.set("Vary", "Origin");
  return headers;
}

export function handleCorsPreflight(request: Request, env: Env): Response {
  const origin = request.headers.get("Origin");
  if (!isOriginAllowed(origin, env) || !origin) {
    return new Response(JSON.stringify({ error: "Origin not allowed" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(null, {
    status: 204,
    headers: buildCorsHeaders(origin),
  });
}

export function withCors(response: Response, request: Request, env: Env): Response {
  const origin = request.headers.get("Origin");
  if (!origin || !isOriginAllowed(origin, env)) {
    return response;
  }
  const headers = new Headers(response.headers);
  const cors = buildCorsHeaders(origin);
  cors.forEach((value, key) => headers.set(key, value));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
