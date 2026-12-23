/**
 * Sign-in with Microsoft for the migration from Planner (planner.ts): authorization code flow with PKCE, in a window of
 * its own. The token is handed to the migration's page, in the same browser, as if it had been typed there: nothing is
 * stored here, and no refresh token is asked for.
 */
import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { startFlow, takeFlow } from "./auth.js";
import { config } from "./config.js";
import { localeOf, tr } from "./i18n.js";
import { toolFetch } from "./migrate-http.js";
import { LIMITS, rateLimited } from "./rate-limit.js";

const FLOW_COOKIE = "tp_microsoft";
const HOST = "login.microsoftonline.com";
/** Reading the plans, the names and addresses of the people in them, and the list of one's teams. */
const SCOPES = "https://graph.microsoft.com/Tasks.Read https://graph.microsoft.com/User.ReadBasic.All https://graph.microsoft.com/Team.ReadBasic.All";
const CHANNEL = /^[A-Za-z0-9-]{16,64}$/;

interface MicrosoftFlow {
  verifier: string;
  /** The page waiting for the token, and whose it is. */
  channel: string;
  userId: string;
}

const b64u = (b: Buffer) => b.toString("base64url");
const redirectUri = () => `${config.appUrl}/auth/microsoft/callback`;
const endpoint = (name: string) => `https://${HOST}/${encodeURIComponent(config.microsoft.tenantId)}/oauth2/v2.0/${name}`;

/** The window's last page: hands its outcome to the page waiting on `channel`, and closes. */
function lastPage(reply: FastifyReply, lang: string, message: string, channel?: string, outcome: { token?: string; error?: string } = {}) {
  const nonce = b64u(crypto.randomBytes(16));
  const inScript = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
  const escaped = message.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const script = channel ? `<script nonce="${nonce}">const c = new BroadcastChannel(${inScript(`microsoft-${channel}`)}); c.postMessage(${inScript(outcome)}); setTimeout(() => window.close(), 200);</script>` : "";
  return reply
    .header("content-type", "text/html; charset=utf-8")
    .header("cache-control", "no-store")
    .header("referrer-policy", "no-referrer")
    .header("content-security-policy", `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`)
    .send(`<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>TasksPipes</title><p>${escaped}</p>${script}</html>`);
}

type Req = FastifyRequest<{ Querystring: Record<string, string | undefined> }>;

export async function plannerConnectRoutes(app: FastifyInstance) {
  app.get("/auth/microsoft", rateLimited(LIMITS.microsoft), async function getAuthMicrosoft(req: Req, reply) {
    const lang = localeOf(req);
    const { channel } = req.query;
    if (!config.microsoft.enabled || !req.user || !channel || !CHANNEL.test(channel)) return lastPage(reply.code(400), lang, tr(lang, "Sign-in failed"));
    const flow: MicrosoftFlow = { verifier: b64u(crypto.randomBytes(32)), channel, userId: req.user.id };
    const state = startFlow(req, reply, FLOW_COOKIE, flow);
    const url = new URL(endpoint("authorize"));
    for (const [k, v] of Object.entries({
      response_type: "code", response_mode: "query", client_id: config.microsoft.clientId, redirect_uri: redirectUri(), scope: SCOPES, state, prompt: "select_account",
      code_challenge: b64u(crypto.createHash("sha256").update(flow.verifier).digest()), code_challenge_method: "S256",
    })) url.searchParams.set(k, v);
    return reply.redirect(url.toString());
  });

  app.get("/auth/microsoft/callback", rateLimited(LIMITS.microsoft), async function getAuthMicrosoftCallback(req: Req, reply) {
    const lang = localeOf(req);
    const flow = takeFlow<MicrosoftFlow>(req, reply, FLOW_COOKIE, req.query.state);
    if (!config.microsoft.enabled || !flow || flow.userId !== req.user?.id) return lastPage(reply.code(400), lang, tr(lang, "Sign-in expired or interrupted, please try again."));
    const fail = (cause: unknown, message: string) => {
      // Microsoft's error codes only: never the code nor a token.
      req.log.warn({ cause }, "Sign-in with Microsoft failed");
      return lastPage(reply, lang, message, flow.channel, { error: message });
    };
    const refused = tr(lang, "Microsoft did not allow the access: your organization may require an administrator's approval");
    if (req.query.error || !req.query.code) return fail(String(req.query.error ?? "no code").slice(0, 80), refused);
    try {
      const res = await toolFetch([HOST], endpoint("token"), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code", client_id: config.microsoft.clientId, client_secret: config.microsoft.clientSecret, code: req.query.code,
          redirect_uri: redirectUri(), code_verifier: flow.verifier, scope: SCOPES,
        }).toString(),
      });
      const answer = (await res.json().catch(() => null)) as { access_token?: unknown; error?: unknown } | null;
      if (!res.ok || typeof answer?.access_token !== "string") return fail(`${res.status} ${String(answer?.error ?? "").slice(0, 80)}`, tr(lang, "Sign-in failed"));
      return lastPage(reply, lang, tr(lang, "You are signed in: you can close this window."), flow.channel, { token: answer.access_token });
    } catch (err) {
      return fail((err as Error)?.name, tr(lang, "Sign-in failed"));
    }
  });
}
