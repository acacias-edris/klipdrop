import { handleCorsPreflight, isOriginAllowed, withCors } from "./cors";
import { isValidPeerId, isValidRoomCode } from "./protocol";
import { consumeInvalidRoomLimit, consumeRoomProbeLimit, getClientIp } from "./rate-limit";
import { RoomBroker } from "./room-broker";
import { handleTurnCredentials } from "./turn";
import { TurnBudget } from "./turn-budget";
import type { Env } from "./types";

export { RoomBroker, TurnBudget };

function jsonError(error: string, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return handleCorsPreflight(request, env);
    }

    // Browser CORS policy enforcement when an Origin header is supplied
    const origin = request.headers.get("Origin");
    if (origin !== null && !isOriginAllowed(origin, env)) {
      return jsonError("Origin not allowed", 403);
    }

    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return withCors(
        new Response(JSON.stringify({ ok: true, service: "klipdrop-signaling" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
        request,
        env
      );
    }

    if (url.pathname === "/api/turn-credentials") {
      const res = await handleTurnCredentials(request, env);
      return withCors(res, request, env);
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return withCors(jsonError("Expected Upgrade: websocket", 426), request, env);
      }

      const clientIp = getClientIp(request);
      const room = url.searchParams.get("room");
      const peerId = url.searchParams.get("peerId");

      if (!isValidRoomCode(room)) {
        const invalidLimit = await consumeInvalidRoomLimit(env, clientIp);
        if (!invalidLimit.allowed) {
          return withCors(
            jsonError("Too many invalid room attempts", 429, {
              "Retry-After": String(invalidLimit.retryAfterSec),
            }),
            request,
            env
          );
        }
        return withCors(jsonError("Invalid 6-character room code", 400), request, env);
      }

      if (!isValidPeerId(peerId)) {
        return withCors(jsonError("Invalid peerId parameter", 400), request, env);
      }

      const probeLimit = await consumeRoomProbeLimit(env, clientIp, room);
      if (!probeLimit.allowed) {
        return withCors(
          jsonError("Too many room connection attempts", 429, {
            "Retry-After": String(probeLimit.retryAfterSec),
          }),
          request,
          env
        );
      }

      try {
        const id = env.ROOM_BROKER.idFromName(room);
        const stub = env.ROOM_BROKER.get(id);
        return await stub.fetch(request);
      } catch (err) {
        console.error("RoomBroker error:", err);
        return withCors(jsonError("Internal signaling error", 500), request, env);
      }
    }

    return withCors(jsonError("Not Found", 404), request, env);
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    const budget = env.TURN_BUDGET.get(env.TURN_BUDGET.idFromName("global"));
    ctx.waitUntil(budget.runAnalyticsCheck());
  },
} satisfies ExportedHandler<Env>;
