/**
 * Company sign-in with SAML 2.0 (Okta, Entra ID, Google Workspace, ADFS, Keycloak…), beside OpenID Connect (oidc.ts):
 * TasksPipes is the service provider, its metadata at /auth/saml/metadata. Only sign-ins started here are accepted
 * (SP-initiated, HTTP-Redirect then HTTP-POST): each answer must be signed by the provider's certificate (the
 * assertion at least), be for this service and this very request, within its validity, and is used once.
 *
 * The XML checks are @node-saml/node-saml's: XML signatures are easy to get wrong (signature wrapping), so none of it
 * is done by hand here. Request IDs and the IDs of assertions received live in the database (saml_cache), so that
 * several instances share them; the request ID also rides in a cookie of this browser, and an answer is accepted
 * only for the request this browser made (no one else's sign-in played in it).
 *
 * The account is a company account (oidc.ts, oidcAccount): issuer 'saml:<entity ID of the provider>', sub its NameID
 * (persistent or e-mail; a transient one, new at each sign-in, is refused). The provider is the company's: the
 * address it gives links an existing e-mail account (one provisioned over SCIM, for instance).
 */
import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SAML, ValidateInResponseTo, type CacheProvider, type Profile } from "@node-saml/node-saml";
import { config } from "./config.js";
import { one, query } from "./db.js";
import { loginError, signInAccount } from "./auth.js";
import { localeOf, tr } from "./i18n.js";
import { oidcAccount } from "./oidc.js";
import { LIMITS, rateLimited } from "./rate-limit.js";
import { setting } from "./settings-store.js";

const COOKIE = "tp_saml";
const REQUEST_TTL_MS = 10 * 60_000;
const TRANSIENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient";

export const samlUrls = () => ({
  entityId: `${config.appUrl}/auth/saml/metadata`,
  acs: `${config.appUrl}/auth/saml/acs`,
});

/** SAML sign-in is on: switched on, with the provider's sign-in URL and certificate. */
export const samlEnabled = () => Boolean(setting<boolean>("saml.enabled") && setting<string>("saml.entryPoint") && idpCerts().length);

/**
 * The provider's certificates, as PEM, from what was pasted: with or without the BEGIN/END lines, on one line or
 * several (an input field drops the line breaks); several separated by commas.
 */
export function idpCerts(raw = setting<string>("saml.idpCert")): string[] {
  return String(raw ?? "")
    .split(/,|(?=-----BEGIN CERTIFICATE-----)/)
    .map((c) => c.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, ""))
    .filter((c) => /^[A-Za-z0-9+/]+=*$/.test(c) && c.length > 100)
    .map((c) => `-----BEGIN CERTIFICATE-----\n${c.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----`);
}

/**
 * The cache of node-saml, in the database. `expected`: the request this browser made, the only one its answer may
 * consume.
 */
function dbCache(expected: string | null): CacheProvider {
  const live = `expires_at > now()`;
  return {
    async saveAsync(key, value) {
      const createdAt = Date.now();
      await query(`INSERT INTO saml_cache (key, value, expires_at) VALUES ($1, $2, now() + interval '10 minutes') ON CONFLICT (key) DO NOTHING`, [`req:${key}`, value]);
      return { value, createdAt };
    },
    async getAsync(key) {
      return (await one(`SELECT value FROM saml_cache WHERE key = $1 AND ${live}`, [`req:${key}`]))?.value ?? null;
    },
    async removeAsync(key) {
      // node-saml removes the request of an answer it refused: only this browser's may go (an answer played
      // elsewhere must not cancel someone's sign-in).
      if (!key || key !== expected) return null;
      return (await one(`DELETE FROM saml_cache WHERE key = $1 RETURNING value`, [`req:${key}`]))?.value ?? null;
    },
    async consumeAsync(key) {
      if (!expected || key !== expected) return null;
      return (await one(`DELETE FROM saml_cache WHERE key = $1 AND ${live} RETURNING value`, [`req:${key}`]))?.value ?? null;
    },
    async saveIfAbsentAsync(key, value, expiresAtMs) {
      const r = await query(
        `INSERT INTO saml_cache (key, value, expires_at) VALUES ($1, $2, to_timestamp($3 / 1000.0)) ON CONFLICT (key) DO NOTHING`,
        [`assertion:${key}`, value, expiresAtMs]
      );
      return (r.rowCount ?? 0) > 0;
    },
  };
}

/** Old entries go (called on each sign-in: there are few). */
const sweep = () => query(`DELETE FROM saml_cache WHERE expires_at < now()`).catch(() => undefined);

function samlFor(expected: string | null, id?: string) {
  const urls = samlUrls();
  return new SAML({
    entryPoint: setting<string>("saml.entryPoint"),
    idpCert: idpCerts(),
    idpIssuer: setting<string>("saml.idpIssuer") || undefined,
    issuer: urls.entityId,
    callbackUrl: urls.acs,
    audience: urls.entityId,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    validateInResponseTo: ValidateInResponseTo.always,
    rejectReplayedAssertions: true,
    requestIdExpirationPeriodMs: REQUEST_TTL_MS,
    acceptedClockSkewMs: 60_000,
    identifierFormat: null,
    disableRequestedAuthnContext: true,
    cacheProvider: dbCache(expected),
    ...(id ? { generateUniqueId: () => id } : {}),
  });
}

/** Where a value of the assertion's attributes may be, by the names providers give them. */
const pick = (p: Profile, names: string[]) => {
  for (const n of names) {
    const v = p[n];
    const s = Array.isArray(v) ? v[0] : v;
    if (typeof s === "string" && s.trim()) return s.trim();
  }
  return "";
};

/** Who the provider says signed in: NameID, address and name. */
export function samlPerson(p: Profile) {
  const email = (pick(p, ["email", "mail", "urn:oid:0.9.2342.19200300.100.1.3", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress", "emailAddress"])
    || (p.nameID?.includes("@") ? p.nameID : "")).toLowerCase();
  const given = pick(p, ["firstName", "givenName", "urn:oid:2.5.4.42", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname"]);
  const family = pick(p, ["lastName", "sn", "surname", "urn:oid:2.5.4.4", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname"]);
  const name = pick(p, ["displayName", "name", "urn:oid:2.16.840.1.113730.3.1.241", "http://schemas.microsoft.com/identity/claims/displayname"])
    || [given, family].filter(Boolean).join(" ");
  return { sub: p.nameID, email: email.includes("@") ? email : "", name };
}

const domainAllowed = (email: string) => {
  const domains = setting<string[]>("saml.allowedDomains");
  return !domains.length || Boolean(email && domains.includes(email.split("@")[1] ?? ""));
};

const cookieOptions = () => {
  // The provider POSTs the answer from its own site: only a SameSite=None cookie comes along (https only).
  const secure = config.appUrl.startsWith("https:");
  return { httpOnly: true, secure, sameSite: (secure ? "none" : "lax") as "none" | "lax", path: "/auth/saml", maxAge: REQUEST_TTL_MS / 1000 };
};

export async function samlRoutes(app: FastifyInstance) {
  // The provider's answer is a form (SAMLResponse, RelayState), large with its certificates.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 512 * 1024 }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });

  app.get("/auth/saml/metadata", async function getAuthSamlMetadata(_req, reply) {
    if (!setting<boolean>("saml.enabled")) return reply.code(404).send({ error: "Not found" });
    return reply.type("application/samlmetadata+xml").send(samlFor(null).generateServiceProviderMetadata(null));
  });

  app.get("/auth/saml", rateLimited(LIMITS.saml), async function getAuthSaml(req, reply) {
    if (!samlEnabled()) return loginError(reply, tr(localeOf(req), "Not found"));
    void sweep();
    const id = `_${crypto.randomBytes(20).toString("hex")}`;
    const url = await samlFor(id, id).getAuthorizeUrlAsync("", undefined, {});
    reply.setCookie(COOKIE, id, cookieOptions());
    return reply.redirect(url);
  });

  app.post("/auth/saml/acs", rateLimited(LIMITS.saml), async function postAuthSamlAcs(req: FastifyRequest, reply: FastifyReply) {
    const lang = localeOf(req);
    const fail = (msg: string) => loginError(reply, msg);
    if (!samlEnabled()) return fail(tr(lang, "Not found"));
    const expected = req.cookies[COOKIE] ?? null;
    reply.clearCookie(COOKIE, { path: "/auth/saml" });
    const body = (req.body ?? {}) as Record<string, string>;
    try {
      if (!expected) {
        if (req.user) return reply.redirect("/");
        return fail(tr(lang, "Sign-in expired or interrupted, please try again."));
      }
      if (typeof body.SAMLResponse !== "string") return fail(tr(lang, "Sign-in failed"));
      const { profile } = await samlFor(expected).validatePostResponseAsync({ SAMLResponse: body.SAMLResponse });
      if (!profile?.nameID || !profile.issuer) throw new Error("No subject in the assertion");
      if (profile.nameIDFormat === TRANSIENT) throw new Error("Transient NameID: ask the identity provider for a persistent or e-mail one");
      const person = samlPerson(profile);
      if (!domainAllowed(person.email)) return fail(tr(lang, "This account may not sign in here."));
      const account = await oidcAccount(
        { sub: person.sub, email: person.email || undefined, email_verified: Boolean(person.email), name: person.name },
        lang,
        `saml:${profile.issuer}`
      );
      if (account.disabled) return fail(tr(lang, "Sign-in failed"));
      const step = await signInAccount(reply, account.id);
      req.log.info({ userId: account.id }, "User logged in with SAML");
      return reply.redirect(step === "totp" ? "/login/magic?totp=1" : "/");
    } catch (err) {
      // The cause goes to the logs (never the assertion).
      req.log.error({ err: (err as Error).message }, "SAML sign-in failed");
      return fail(tr(lang, "Sign-in failed"));
    }
  });
}
