/** Invitations by e-mail, and requests to connect with people already on the platform. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { one, pool, query, tx, type Row } from "./db.js";
import { bad, forbidden, notFound } from "./errors.js";
import { LANG_SQL, langOf, localeOf, tr, type Locale } from "./i18n.js";
import { INVITE_LINK_HOURS, createLoginLink, ensurePersonalSpace, reenableInvited, signsInWithEmail } from "./auth.js";
import { isEmail, sendLinkMail, sendOutlineInvite } from "./mail.js";
import { notifyUser } from "./realtime.js";
import { LIMITS, perPerson, rateLimited } from "./rate-limit.js";
import { emailDomainAllowed } from "./settings.js";
import { type Person } from "./pipe-io.js";
import { type Req, uuid, optUuid, text, status, addMember, requireTeamAdmin } from "./routes-shared.js";

/** A new account for an invited address (of the domains allowed: Administration › Settings), already connected. */
async function inviteNew(req: Req, uid: string, email: string, name: string, teamId: string | null): Promise<Row> {
  if (!emailDomainAllowed(email)) throw bad("Addresses of this domain cannot be invited here");
  return tx(async (client) => {
    const u = await one(
      `INSERT INTO users (id, name, email, auth_kind) VALUES (gen_uuidv7(), $1, $2, 'email') RETURNING id, name, email, locale`,
      [name, email],
      client
    );
    await ensurePersonalSpace(client, u!.id, localeOf(req));
    await client.query(`INSERT INTO invitations (inviter_id, invitee_id, status) VALUES ($1, $2, 'accepted')`, [uid, u!.id]);
    if (teamId) await addMember(client, teamId, u!.id, uid);
    return u!;
  });
}

/**
 * Inviting someone who has an account: already connected, connected now (they had asked first), or a request they
 * accept or refuse. A refused one stays refused, without telling the inviter.
 */
async function connectWith(req: Req, uid: string, existing: Row, teamId: string | null) {
  if ((await one(`SELECT user_visible($1, $2) AS ok`, [uid, existing.id]))!.ok) {
    if (teamId) await addMember(pool, teamId, existing.id, uid);
    return { created: false, connected: true, name: existing.name };
  }
  // They had asked me first: inviting them back accepts their request.
  const theirs = await one(
    `UPDATE invitations SET status = 'accepted', responded_at = now()
     WHERE inviter_id = $1 AND invitee_id = $2 AND status = 'pending' RETURNING team_id`,
    [existing.id, uid]
  );
  if (theirs) {
    if (theirs.team_id) await addMember(pool, theirs.team_id, uid, existing.id);
    if (teamId) await addMember(pool, teamId, existing.id, uid);
    notifyUser(existing.id, { type: "connection.accepted", by: req.user!.name });
    return { created: false, connected: true, name: existing.name };
  }
  const row = await one(
    `INSERT INTO invitations (inviter_id, invitee_id, status, team_id) VALUES ($1, $2, 'pending', $3)
     ON CONFLICT (inviter_id, invitee_id) DO UPDATE SET team_id = COALESCE(EXCLUDED.team_id, invitations.team_id)
       WHERE invitations.status = 'pending'
     RETURNING (xmax = 0) AS fresh`,
    [uid, existing.id, teamId]
  );
  if (row?.fresh) await askToConnect(req, existing);
  // Same answer as for a new address: whether someone has an account is not disclosed.
  return { created: false, sent: true };
}

/** Tells someone a new request to connect is waiting: on their open pages, and by e-mail. */
async function askToConnect(req: Req, existing: Row) {
  notifyUser(existing.id, { type: "connection.request", by: req.user!.name });
  const lang: Locale = existing.locale ?? localeOf(req);
  await sendLinkMail(lang, existing.email, tr(lang, "{name} wants to connect with you on TasksPipes", { name: req.user!.name }), [
    tr(lang, "Hello {name},", { name: existing.name }),
    tr(lang, "{name} wants to connect with you on TasksPipes, to share tasks. You can accept or refuse from your dashboard.", { name: req.user!.name }),
  ], { label: tr(lang, "Open TasksPipes"), url: config.appUrl }).catch((err) => req.log.error({ err }, "Connection e-mail failed"));
}

export async function invitationRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Invitations by e-mail ------------------------------------------------

  // My invitations both ways, with their state. Someone asked to connect is only named once they accept.
  app.get("/invitations", async function getInvitations(req) {
    const { rows } = await query(
      `SELECT u.id, u.name, u.email, u.avatar_url, u.last_login_at, u.disabled_reason, i.created_at, i.status, i.inviter_id = $1 AS mine
       FROM invitations i JOIN users u ON u.id = CASE WHEN i.inviter_id = $1 THEN i.invitee_id ELSE i.inviter_id END
       WHERE (i.inviter_id = $1 OR i.invitee_id = $1) AND NOT (i.invitee_id = $1 AND i.status = 'refused')
       ORDER BY i.status = 'pending' AND i.invitee_id = $1 DESC, i.created_at DESC`,
      [me(req)]
    );
    return rows.map((r) => {
      const hidden = r.mine && r.status !== "accepted";
      return {
        id: r.id,
        name: hidden ? r.email : r.name,
        email: r.mine ? r.email : null,
        avatarUrl: hidden ? null : r.avatar_url,
        active: Boolean(r.last_login_at),
        // Invited by me, never signed in, link expired: sending a new link turns the account back on.
        expired: r.mine && r.disabled_reason === "unused_invitation",
        invitedByMe: r.mine,
        status: r.status,
        createdAt: r.created_at,
      };
    });
  });

  /** E-mails an invitation (a sign-in link); without e-mail configured, returns the link to pass on by hand. */
  async function sendInvitation(req: Req, invitee: Row) {
    // A new link gives an account disabled for not using the previous one another chance.
    await reenableInvited(invitee.id);
    const link = await createLoginLink(invitee.id, INVITE_LINK_HOURS * 60);
    // In the invitee's language if known, else the inviter's.
    const lang: Locale = invitee.locale ?? localeOf(req);
    const sent = await sendLinkMail(lang, invitee.email, tr(lang, "{name} invites you to TasksPipes", { name: req.user!.name }), [
      tr(lang, "Hello {name},", { name: invitee.name }),
      tr(lang, "{name} invites you to share tasks with them on TasksPipes.", { name: req.user!.name }),
      tr(lang, "This link signs you in directly; it is valid for {hours} hours and works only once. Afterwards, ask for a new link from the sign-in page with your e-mail address.", { hours: INVITE_LINK_HOURS }),
    ], { label: tr(lang, "Join TasksPipes"), url: link });
    return sent ? { sent: true } : { sent: false, link };
  }

  // Invitations send e-mails: a few per person and hour.
  app.post("/invitations", rateLimited({ name: "invitations", max: 30, timeWindow: 3_600_000, keyGenerator: perPerson }), async function postInvitations(req: Req) {
    if (!config.allowEmailInvitations) throw forbidden("Invitations by e-mail are turned off on this instance");
    const uid = me(req);
    const email = text(req.body?.email, "E-mail", { required: true, max: 254 }).toLowerCase();
    if (!isEmail(email)) throw bad("Invalid e-mail address");
    if (email === req.user!.email?.toLowerCase()) throw bad("That is your own address");
    const name = text(req.body?.name, "Name", { max: 120 }) || email.split("@")[0];
    const teamId = optUuid(req.body?.teamId, "Team");
    if (teamId) await requireTeamAdmin(teamId, uid);

    // Someone already on the platform (an e-mail account first, else an Outline account of this server).
    // Only accounts whose address is trusted are matched: e-mail accounts (proven by their sign-in link),
    // company sign-in accounts with a verified e-mail, and Outline accounts of this instance's own server.
    // An Outline account from a server people choose themselves asserts its own e-mail, so it must not match
    // (otherwise claiming someone's address there would hijack invitations meant for them).
    const existing = await one(
      `SELECT id, name, $1::text AS email, locale, disabled_reason FROM users
       WHERE id <> $2
         AND (${signsInWithEmail("$1")}
              OR (lower(email) = $1 AND auth_kind = 'oidc' AND oidc_email_verified)
              OR (lower(email) = $1 AND auth_kind = 'outline' AND outline_url = $3))
       ORDER BY ${signsInWithEmail("$1")} DESC, outline_url = $3 DESC NULLS LAST LIMIT 1`,
      [email, uid, config.outlineUrl]
    );

    // An account disabled because its invitation was never used is invited again, like a new address.
    if (existing?.disabled_reason === "unused_invitation") {
      await tx(async (client) => {
        await reenableInvited(existing.id, client);
        await client.query(
          `INSERT INTO invitations (inviter_id, invitee_id, status) VALUES ($1, $2, 'accepted')
           ON CONFLICT (inviter_id, invitee_id) DO UPDATE SET status = 'accepted', responded_at = now()`,
          [uid, existing.id]
        );
        if (teamId) await addMember(client, teamId, existing.id, uid);
      });
      return { created: true, ...(await sendInvitation(req, existing)) };
    }
    if (!existing) return { created: true, ...(await sendInvitation(req, await inviteNew(req, uid, email, name, teamId))) };
    return connectWith(req, uid, existing, teamId);
  });

  /** Answers a request to connect (`id`: the person who asked). */
  async function answerRequest(req: Req, accept: boolean) {
    const uid = me(req);
    const row = await one(
      `UPDATE invitations SET status = $3, responded_at = now()
       WHERE inviter_id = $1 AND invitee_id = $2 AND status = 'pending' RETURNING inviter_id, team_id`,
      [uuid(req.params.id, "Person"), uid, accept ? "accepted" : "refused"]
    );
    if (!row) throw notFound("Invitation not found");
    if (accept) {
      if (row.team_id) await addMember(pool, row.team_id, uid, row.inviter_id);
      notifyUser(row.inviter_id, { type: "connection.accepted", by: req.user!.name });
    }
    return { ok: true };
  }

  app.post("/invitations/:id/accept", (req: Req) => answerRequest(req, true));
  app.post("/invitations/:id/refuse", (req: Req) => answerRequest(req, false));

  app.post("/invitations/:id/resend", rateLimited({ name: "invitation-links", max: 10, timeWindow: 3_600_000, keyGenerator: perPerson }), async function postInvitationsResend(req: Req) {
    const invitee = await one(
      `SELECT u.id, u.name, u.email, u.locale FROM invitations i JOIN users u ON u.id = i.invitee_id
       WHERE i.inviter_id = $1 AND i.invitee_id = $2 AND i.status = 'accepted' AND u.auth_kind = 'email'`,
      [me(req), uuid(req.params.id, "Person")]
    );
    if (!invitee) throw notFound("Invitation not found");
    return sendInvitation(req, invitee);
  });

  app.get("/users", async function getUsers(req) {
    const { rows } = await query(
      `SELECT u.id, u.name, u.avatar_url, u.last_login_at, u.auth_kind, s.id AS space_id
       FROM users u LEFT JOIN spaces s ON s.user_id = u.id
       WHERE user_visible($1, u.id) ORDER BY lower(u.name)`,
      [me(req)]
    );
    return rows.map((u) => ({
      id: u.id,
      name: u.name,
      avatarUrl: u.avatar_url,
      spaceId: u.space_id,
      active: Boolean(u.last_login_at),
      guest: u.auth_kind === "email",
    }));
  });

  // An Outline colleague who never signed in: an e-mail inviting them (or, without e-mail, the link to give them).
  app.post("/users/:id/invite", rateLimited(LIMITS.outlineInvite), async function postUsersInvite(req: Req) {
    const id = uuid(req.params.id, "Person");
    const u = await one(
      `SELECT name, email, ${LANG_SQL("users")} AS locale, outline_url, auth_kind, last_login_at FROM users WHERE id = $1 AND user_visible($2, id)`,
      [id, me(req)]
    );
    if (!u) throw bad("Unknown user");
    if (u.auth_kind !== "outline" || u.last_login_at) throw bad("{name} already uses TasksPipes.", { name: u.name });
    const sent = Boolean(u.email) && (await sendOutlineInvite(langOf(u.locale), u.email, req.user!.name, u.outline_url));
    req.log.info({ userId: id, sent }, "Outline colleague invited");
    return sent ? { sent: true } : { sent: false, link: config.appUrl };
  });
}
