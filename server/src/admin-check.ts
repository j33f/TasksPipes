/**
 * Who administers the instance (ADMIN_EMAILS). Kept apart from admin.ts, its routes, so that what only needs the check
 * (updates.ts, routes.ts) does not load the administration with it.
 */
import type { FastifyRequest } from "fastify";
import { config } from "./config.js";
import { one, type Row } from "./db.js";

/**
 * Whether an account is an administrator: its address is in ADMIN_EMAILS, and proven — an e-mail account (signed in
 * by a link sent to it) or an Outline account of the configured server. Another Outline server may claim any address.
 */
export function isInstanceAdmin(u: Row | null | undefined): boolean {
  if (!u?.email || !config.adminEmails.includes(String(u.email).toLowerCase())) return false;
  if (u.auth_kind === "email") return true;
  // Vouched for by the configured OpenID Connect provider.
  if (u.auth_kind === "oidc") return Boolean(u.oidc_email_verified) && u.oidc_issuer === config.oidc.issuer;
  return u.auth_kind === "outline" && Boolean(config.outlineUrl) && (u.outline_url ?? config.outlineUrl) === config.outlineUrl;
}

/** Whether the person signed in is an administrator (read again from the database, not from the session). */
export async function requestIsAdmin(req: FastifyRequest) {
  if (!req.user) return false;
  return isInstanceAdmin(await one(`SELECT email, auth_kind, outline_url, oidc_issuer, oidc_email_verified FROM users WHERE id = $1`, [req.user.id]));
}
