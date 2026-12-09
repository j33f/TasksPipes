/**
 * Passkeys (WebAuthn) as a second factor, besides TOTP or instead of it: added from one's account, then offered
 * after the e-mailed link or the company's sign-in. Only their public key is kept; signing a challenge proves
 * the device is there.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { config } from "./config.js";
import { one, query, type Row } from "./db.js";
import { bad, notFound } from "./errors.js";
import { localeOf, tr } from "./i18n.js";
import { LIMITS, rateLimited } from "./rate-limit.js";
import { finishSecondFactor, pendingSecondFactor, setSecondFactorChallenge } from "./auth.js";

/** Passkeys one account may have. */
export const MAX_PASSKEYS = 20;
const CHALLENGE_MINUTES = 5;

// The relying party is the instance: its host name, and the page's origin.
const relyingParty = () => {
  const url = new URL(config.appUrl);
  return { rpID: url.hostname, origin: url.origin };
};

const transportsOf = (row: Row) => (row.transports ?? []) as AuthenticatorTransport[];

const requireAccount = (req: FastifyRequest) => {
  if (req.user!.kind === "outline" && !req.user!.emailSignIn) throw bad("Two-factor authentication is for accounts invited by e-mail; an Outline account sets it up in Outline.");
};

/** The passkeys of the signed-in person (mounted with the API, under /api). */
export async function passkeyRoutes(app: FastifyInstance) {
  app.get("/me/passkeys", async function getMePasskeys(req) {
    requireAccount(req);
    const { rows } = await query(`SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = $1 ORDER BY created_at`, [req.user!.id]);
    return rows.map((r: Row) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  });

  // Step 1: what the browser asks the device to make, with a challenge kept on the account for five minutes.
  app.post("/me/passkeys/options", rateLimited(LIMITS.totpSettings), async function postMePasskeysOptions(req) {
    requireAccount(req);
    const u = req.user!;
    const { rows: keys } = await query(`SELECT credential_id, transports FROM passkeys WHERE user_id = $1`, [u.id]);
    if (keys.length >= MAX_PASSKEYS) throw bad("At most {max} passkeys per account", { max: MAX_PASSKEYS });
    const options = await generateRegistrationOptions({
      rpName: "TasksPipes",
      rpID: relyingParty().rpID,
      userID: new TextEncoder().encode(u.id),
      userName: u.email ?? u.name,
      userDisplayName: u.name,
      attestationType: "none",
      // Not again on a device that already has one for this account.
      excludeCredentials: keys.map((k: Row) => ({ id: k.credential_id, transports: transportsOf(k) })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    });
    await query(`UPDATE users SET passkey_challenge = $2, passkey_challenge_expires = now() + make_interval(mins => $3) WHERE id = $1`, [
      u.id,
      options.challenge,
      CHALLENGE_MINUTES,
    ]);
    return options;
  });

  // Step 2: the device's answer, checked against the challenge (used once), and the passkey kept under a name.
  app.post<{ Body: { name?: unknown; response?: RegistrationResponseJSON } }>("/me/passkeys", rateLimited(LIMITS.totpSettings), async function postMePasskeys(req) {
    requireAccount(req);
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 80) : "";
    if (!name) throw bad("Give the passkey a name");
    const row = await one(
      `UPDATE users u SET passkey_challenge = NULL, passkey_challenge_expires = NULL
       FROM (SELECT passkey_challenge, passkey_challenge_expires FROM users WHERE id = $1 FOR UPDATE) old
       WHERE u.id = $1 RETURNING old.passkey_challenge AS challenge, old.passkey_challenge_expires > now() AS fresh`,
      [req.user!.id]
    );
    if (!row?.challenge || !row.fresh) throw bad("Adding the passkey took too long: start again");
    const { rpID, origin } = relyingParty();
    let info;
    try {
      const result = await verifyRegistrationResponse({
        response: req.body?.response as RegistrationResponseJSON,
        expectedChallenge: row.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: false,
      });
      info = result.verified ? result.registrationInfo : undefined;
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, "Passkey refused");
    }
    if (!info) throw bad("The passkey could not be added");
    const { credential } = info;
    const added = await one(
      `INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, name)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (credential_id) DO NOTHING
       RETURNING id, name, created_at, last_used_at`,
      [req.user!.id, credential.id, Buffer.from(credential.publicKey), credential.counter, credential.transports ?? [], name]
    );
    if (!added) throw bad("This passkey is already added");
    req.log.info({ userId: req.user!.id }, "Passkey added");
    return { id: added.id, name: added.name, createdAt: added.created_at, lastUsedAt: added.last_used_at };
  });

  app.delete<{ Params: { id: string } }>("/me/passkeys/:id", rateLimited(LIMITS.totpSettings), async function deleteMePasskeys(req) {
    requireAccount(req);
    const gone = await one(`DELETE FROM passkeys WHERE id::text = $1 AND user_id = $2 RETURNING id`, [req.params.id, req.user!.id]);
    if (!gone) throw notFound();
    req.log.info({ userId: req.user!.id }, "Passkey removed");
    return { ok: true };
  });
}

const expired = (req: FastifyRequest, reply: FastifyReply) =>
  reply.code(400).send({ error: tr(localeOf(req), "Verification expired or too many attempts: sign in again with a new link.") });

/** The second factor step with a passkey (after the e-mailed link or the company's sign-in). */
export async function passkeySignInRoutes(app: FastifyInstance) {
  // What the browser asks the device to sign: a new challenge for the pending step, the account's passkeys only.
  app.post("/api/auth/passkey/options", rateLimited(LIMITS.totp), async function postApiAuthPasskeyOptions(req, reply) {
    const step = await pendingSecondFactor(req, reply, { attempt: false });
    if (!step) return expired(req, reply);
    const { rows: keys } = await query(`SELECT credential_id, transports FROM passkeys WHERE user_id = $1`, [step.userId]);
    if (!keys.length) return reply.code(400).send({ error: tr(localeOf(req), "This account has no passkey") });
    const options = await generateAuthenticationOptions({
      rpID: relyingParty().rpID,
      allowCredentials: keys.map((k: Row) => ({ id: k.credential_id, transports: transportsOf(k) })),
      userVerification: "preferred",
    });
    await setSecondFactorChallenge(req, options.challenge);
    return options;
  });

  app.post<{ Body: { response?: AuthenticationResponseJSON } }>("/api/auth/passkey", rateLimited(LIMITS.totp), async function postApiAuthPasskey(req, reply) {
    const step = await pendingSecondFactor(req, reply, { attempt: true });
    if (!step) return expired(req, reply);
    const response = req.body?.response;
    const key =
      step.challenge && typeof response?.id === "string"
        ? await one(
            `SELECT p.id, p.credential_id, p.public_key, p.counter, p.transports FROM passkeys p JOIN users u ON u.id = p.user_id
             WHERE p.credential_id = $1 AND p.user_id = $2 AND u.disabled_at IS NULL`,
            [response.id, step.userId]
          )
        : null;
    let newCounter: number | null = null;
    if (key) {
      const { rpID, origin } = relyingParty();
      try {
        const result = await verifyAuthenticationResponse({
          response: response!,
          expectedChallenge: step.challenge!,
          expectedOrigin: origin,
          expectedRPID: rpID,
          credential: { id: key.credential_id, publicKey: new Uint8Array(key.public_key), counter: Number(key.counter), transports: transportsOf(key) },
          requireUserVerification: false,
        });
        if (result.verified) newCounter = result.authenticationInfo.newCounter;
      } catch (err) {
        req.log.warn({ err: (err as Error).message, userId: step.userId }, "Passkey sign-in refused");
      }
    }
    if (newCounter === null) return reply.code(400).send({ error: tr(localeOf(req), "This passkey was not recognised") });
    // A challenge signs in once: a second answer to it finds none.
    await query(`UPDATE passkeys SET counter = $2, last_used_at = now() WHERE id = $1`, [key!.id, newCounter]);
    await finishSecondFactor(req, reply, step.userId);
    req.log.info({ userId: step.userId }, "User logged in with a second factor (passkey)");
    return { ok: true };
  });
}
