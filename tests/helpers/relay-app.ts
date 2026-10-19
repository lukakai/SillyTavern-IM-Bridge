import express from "express";
import request from "supertest";
import type { AppServices } from "../../src/plugin/build-services";
import { registerRoutes } from "../../src/plugin/routes";
import type { WebRelayService } from "../../src/core/services/web-relay-service";

/** The real plugin router (middleware, JSON parsing, error mapping) with a fake logged-in ST user. */
export function buildRelayApp(service: WebRelayService, handle = "alice") {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { user: unknown }).user = { profile: { handle, name: handle, admin: false } };
    next();
  });
  const router = express.Router();
  const services = {
    runtime: { rateLimitWindowMs: 1_000, rateLimitMaxRequests: 1_000 },
    repositories: {
      accountRepository: {
        ensureSTUserAccount: (input: { handle: string; displayName: string | null }) => ({
          accountId: `handle:${input.handle}`,
          displayName: input.displayName,
        }),
      },
    },
    webRelayService: service,
  } as unknown as AppServices;
  registerRoutes(router, services);
  app.use(router);
  return { app, accountId: `handle:${handle}` };
}

/** `fetch` for web-relay.js that goes through the real Express routes (no sockets, no network). */
export function createRelayFetch(app: express.Express, hooks: {
  blockHeartbeat?: () => boolean;
  onResponse?: (path: string, status: number, body: unknown) => void;
} = {}): typeof fetch {
  return (async (input: unknown, init: { method?: string; body?: string; signal?: AbortSignal } = {}) => {
    const url = new URL(String(input), "http://relay.test");
    if (init.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    if (url.pathname === "/csrf-token") {
      return new Response(JSON.stringify({ token: "csrf" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const route = url.pathname.replace("/api/plugins/st-im-bridge", "");
    if (route.endsWith("/heartbeat") && hooks.blockHeartbeat?.()) {
      return new Response(JSON.stringify({ error: { message: "simulated network failure" } }), { status: 503 });
    }
    const aborted = new Promise<never>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    });
    const response = await Promise.race([
      request(app).post(route).set("content-type", "application/json").send(init.body ?? "{}"),
      aborted,
    ]);
    hooks.onResponse?.(route, response.status, response.body);
    const text = response.status === 204 ? null : JSON.stringify(response.body);
    return new Response(text, { status: response.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}
