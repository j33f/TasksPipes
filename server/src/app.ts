/** The Fastify application, without starting it (index.ts starts it; tests drive it directly). */
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import Fastify, { type FastifyError, type FastifyHttpOptions, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import { config } from "./config.js";
import { pool } from "./db.js";
import { authPlugin, loginError } from "./auth.js";
import { passkeySignInRoutes } from "./passkeys.js";
import { oidcRoutes } from "./oidc.js";
import { plannerConnectRoutes } from "./planner-connect.js";
import { samlRoutes } from "./saml.js";
import { scimRoutes } from "./scim.js";
import { apiRoutes, gitWebhooks } from "./routes.js";
import { chatIntegrationRoutes, teamsRoutes } from "./routes-chat.js";
import { publicApi } from "./api.js";
import { mcpRoutes } from "./mcp.js";
import { oauthRoutes } from "./oauth.js";
import { trackVia } from "./via.js";
import { realtime } from "./realtime.js";
import { calendarRoutes } from "./calendar.js";
import { deletionLinkRoutes } from "./account.js";
import { mergeLinkRoutes } from "./accounts.js";
import { notificationRoutes } from "./notifications.js";
import { rateLimited, rateLimits } from "./rate-limit.js";
import { HttpError } from "./errors.js";
import { OutlineError } from "./outline.js";
import { localeOf, tr, type Locale } from "./i18n.js";

export interface AppOptions {
  /** Request logging (off in tests). */
  logger?: boolean;
  /** Serve the built web app and its fallback (off in tests: the API is enough). */
  web?: boolean;
}

export async function buildApp({ logger = true, web = true }: AppOptions = {}) {
  const app = Fastify(appOptions(logger));

  app.setErrorHandler(handleError);

  // Every API answer carries the server's version: an open page built for another version reloads itself.
  app.addHook("onSend", async (req, reply) => {
    if (req.url.startsWith("/api/")) reply.header("X-App-Version", config.version);
    // The OAuth consent page is never shown in another site's frame (clickjacking the Allow button).
    if (req.url.startsWith("/oauth/consent")) {
      reply.header("X-Frame-Options", "DENY").header("Content-Security-Policy", "frame-ancestors 'none'").header("Referrer-Policy", "no-referrer");
    }
  });

  // Before the routes: it limits those that ask for it.
  await rateLimits(app);
  // Before the routes: what is done through an access token is recorded as done via it.
  trackVia(app);
  await app.register(cookie);
  await app.register(authPlugin);
  // The passkey step of sign-in (passkeys.ts), mounted here rather than by auth.ts: passkeys.ts relies on auth.ts.
  await passkeySignInRoutes(app);
  await app.register(oidcRoutes);
  await app.register(samlRoutes);
  await app.register(plannerConnectRoutes);
  // Provisioning by the company's identity provider (SCIM 2.0), with its own token.
  await app.register(scimRoutes, { prefix: "/scim/v2" });
  await app.register(realtime);
  await app.register(calendarRoutes);
  await app.register(notificationRoutes);
  await app.register(deletionLinkRoutes);
  await app.register(mergeLinkRoutes);
  // The public API (/api/v1, documented, with access tokens) is made of the same routes as the app.
  await publicApi(app, apiRoutes);
  // AI agents acting for people (off unless enabled): their tools go through /api/v1.
  await mcpRoutes(app);
  // OAuth for remote MCP clients (connectors): discovery, registration, consent, tokens.
  await oauthRoutes(app);
  await app.register(apiRoutes, { prefix: "/api" });
  await app.register(gitWebhooks);
  // Slack, Mattermost and Microsoft Teams calling the chat commands.
  await app.register(chatIntegrationRoutes);
  await app.register(teamsRoutes);

  // Liveness: the process answers. Reaches nothing else, so that a database outage does not get every instance
  // restarted (Kubernetes liveness probes); readiness is /health. /livez and /healthz, their names until 0.47.2,
  // still answer for the probes and monitors set up then.
  const live = async () => ({ ok: true });
  app.get("/live", live);
  app.get("/livez", live);

  // Container health checks call it every 30 s; it reaches the database, so it is limited too.
  const healthLimit = rateLimited({ name: "health", max: 120, timeWindow: 60_000 });
  const health = async () => {
    await pool.query("SELECT 1");
    return { ok: true };
  };
  app.get("/health", healthLimit, health);
  app.get("/healthz", healthLimit, health);

  if (web) await serveWeb(app);

  return app;
}

/** Fastify's options: behind a proxy, 1 MB bodies, logs without secrets (cookies, tokens, calendar feed addresses). */
function appOptions(logger: boolean): FastifyHttpOptions<Server> {
  return {
    trustProxy: true,
    bodyLimit: 1024 * 1024,
    logger: logger && {
      level: config.logLevel,
      redact: ["req.headers.cookie", "req.headers.authorization", "res.headers['set-cookie']"],
      serializers: {
        // Calendar feed URLs carry their secret token: keep it out of the logs.
        req: (req) => ({
          method: req.method,
          url: req.url.replace(/^\/cal\/[^/?]+/, "/cal/***"),
          remoteAddress: req.ip,
        }),
      },
      ...(config.prettyLogs ? { transport: { target: "pino-pretty", options: { translateTime: "SYS:HH:MM:ss" } } } : {}),
    },
  };
}

/** Errors as the API answers them: translated messages, sign-in pages back on the sign-in page, details logged. */
function handleError(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  // Messages are English source text, translated into the language of the page.
  const lang = localeOf(req);
  // Sign-in pages the browser was sent to (a provider, its return): back on the sign-in page, never a raw error.
  if (req.method === "GET" && req.url.startsWith("/auth/")) {
    if (!(err instanceof HttpError)) req.log.error({ err }, "Sign-in error");
    return loginError(reply, err instanceof HttpError ? tr(lang, err.message, err.params) : tr(lang, "Sign-in failed"));
  }
  const known = knownError(err, req, lang);
  if (known) return reply.code(known[0]).send({ error: known[1] });
  req.log.error({ err }, "Unhandled error");
  return reply.code(500).send({ error: tr(lang, "Internal error") });
}

/** The status and message of an error the API expects (refused requests, Outline's answers…); null for a fault here. */
function knownError(err: FastifyError, req: FastifyRequest, lang: Locale): [number, string] | null {
  if (err instanceof HttpError) return [err.statusCode, tr(lang, err.message, err.params)];
  if (err instanceof OutlineError) {
    req.log.warn({ err }, "Outline API error");
    return [err.status === 401 || err.status === 403 ? err.status : 502, tr(lang, "Outline: {message}", { message: tr(lang, err.message, err.params) })];
  }
  if ((err as { code?: string }).code === "22P02") return [400, tr(lang, "Invalid parameter")];
  if (err.statusCode === 413) return [413, tr(lang, "File too large")];
  if (err.validation || (err.statusCode && err.statusCode < 500)) return [err.statusCode || 400, err.message];
  return null;
}

/** The web app's files; the root and every unknown GET outside /api serve the front-end (single-page app). */
async function serveWeb(app: FastifyInstance) {
  const webDir = config.webDir || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  await app.register(fastifyStatic, { root: webDir, index: false });
  app.get("/", (_req, reply) => reply.header("Cache-Control", "no-cache").sendFile("index.html"));
  app.setNotFoundHandler((req, reply) => {
    if (req.method === "GET" && !req.url.startsWith("/api/")) {
      return reply.header("Cache-Control", "no-cache").sendFile("index.html");
    }
    return reply.code(404).send({ error: "Not found" });
  });
}
