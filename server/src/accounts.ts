/**
 * Accounts that sign in more than one way:
 * - an administrator lets an Outline account sign in by e-mailed link too (a sign-in address): gone from Outline or
 *   suspended there, it keeps its access, without Outline's documents;
 * - a person merges two accounts of theirs: asked from one, confirmed by a link sent to the other's address.
 *   Everything of one moves to the other, which then signs in both ways.
 */
import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { one, query, tx, type Queryable, type Row } from "./db.js";
import { bad, notFound } from "./errors.js";
import { localeOf, tr, type Locale } from "./i18n.js";
import { isEmail, mailEnabled, sendLinkMail } from "./mail.js";
import { LIMITS, rateLimited } from "./rate-limit.js";
import { closeUserConnections } from "./realtime.js";
import { hash, signsInWithEmail } from "./auth.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MERGE_LINK_MINUTES = 30;

/** Swapped by the tests. */
export const mergeMail = { enabled: () => mailEnabled(), send: sendLinkMail };

/** The sign-in addresses of an account (besides an e-mail account's own address). */
export async function signInEmails(userId: string): Promise<string[]> {
  const { rows } = await query(`SELECT email FROM sign_in_emails WHERE user_id = $1 ORDER BY created_at`, [userId]);
  return rows.map((r) => r.email);
}

/** Why an address cannot become a sign-in address of `userId`, or null. */
async function addressTaken(email: string, userId: string): Promise<string | null> {
  const other = await one(`SELECT id, auth_kind FROM users WHERE id <> $2 AND ${signsInWithEmail("$1")}`, [email, userId]);
  if (!other) return null;
  return other.auth_kind === "email"
    ? "This address has an e-mail account of its own: merge the two accounts instead (Settings, from either account)."
    : "This address already signs in to another account";
}

// ---------------------------------------------------------------------------
// Administration: an Outline account signs in by e-mail too

/** Routes of the administrators (mounted in adminRoutes, which checks they are). */
export async function signInEmailAdminRoutes(app: FastifyInstance) {
  const outlineAccount = async (req: FastifyRequest<{ Params: { id: string } }>) => {
    if (!UUID.test(req.params.id)) throw notFound("User not found");
    const u = await one(`SELECT id, email FROM users WHERE id = $1 AND auth_kind = 'outline'`, [req.params.id]);
    if (!u) throw notFound("User not found");
    return u;
  };

  // The account's Outline address by default.
  app.post<{ Params: { id: string }; Body: { email?: unknown } }>("/admin/users/:id/sign-in-emails", async function postAdminUsersSignInEmails(req) {
    const u = await outlineAccount(req);
    const email = String(req.body?.email ?? u.email ?? "").trim().toLowerCase();
    if (!isEmail(email)) throw bad("Invalid e-mail address");
    const taken = await addressTaken(email, u.id);
    if (taken) throw bad(taken);
    await query(`INSERT INTO sign_in_emails (email, user_id, added_by) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING`, [email, u.id, req.user!.id]);
    // Disabled because gone from Outline: the e-mail sign-in brings it back.
    await query(`UPDATE users SET disabled_at = NULL, disabled_reason = NULL WHERE id = $1 AND disabled_reason = 'outline_suspended'`, [u.id]);
    req.log.info({ userId: u.id, by: req.user!.id }, "E-mail sign-in given to an Outline account");
    return { signInEmails: await signInEmails(u.id) };
  });

  app.delete<{ Params: { id: string; email: string } }>("/admin/users/:id/sign-in-emails/:email", async function deleteAdminUsersSignInEmails(req) {
    const u = await outlineAccount(req);
    const gone = await one(`DELETE FROM sign_in_emails WHERE user_id = $1 AND email = $2 RETURNING email`, [u.id, req.params.email.toLowerCase()]);
    if (!gone) throw notFound();
    req.log.info({ userId: u.id, by: req.user!.id }, "E-mail sign-in taken from an Outline account");
    return { signInEmails: await signInEmails(u.id) };
  });
}

// ---------------------------------------------------------------------------
// Merging two accounts

/** The account found with an address: one that signs in with it, else an account whose proven address it is. */
async function accountOfAddress(email: string) {
  return one(
    `SELECT id FROM users
     WHERE disabled_at IS NULL
       AND (${signsInWithEmail("$1")}
            OR (lower(email) = $1 AND auth_kind = 'oidc' AND oidc_email_verified)
            OR (lower(email) = $1 AND auth_kind = 'outline' AND outline_url = $2))
     ORDER BY ${signsInWithEmail("$1")} DESC LIMIT 1`,
    [email, config.outlineUrl]
  );
}

const ACCOUNT = `SELECT id, name, email, auth_kind, outline_url, outline_id, oidc_sub, disabled_at FROM users WHERE id = $1`;

/**
 * The two accounts of a merge: the one kept (the Outline account if one is, else the one that asked) and the one
 * merged into it. `problem`: why they cannot be merged.
 */
async function mergePlan(asking: string, other: string, db?: Queryable) {
  const a = await one(ACCOUNT, [asking], db);
  const b = await one(ACCOUNT, [other], db);
  const keep = b?.auth_kind === "outline" && a?.auth_kind !== "outline" ? b : a;
  const gone = keep === a ? b : a;
  return { keep, gone, problem: a && b ? mergeProblem(a, b) : "These accounts cannot be merged" };
}

/** Why two accounts cannot be merged, or null. */
function mergeProblem(a: Row, b: Row): string | null {
  const kinds = ["outline", "email", "oidc"];
  if (a.id === b.id || !kinds.includes(a.auth_kind) || !kinds.includes(b.auth_kind)) return "These accounts cannot be merged";
  if (a.disabled_at || b.disabled_at) return "A disabled account cannot be merged";
  if (a.outline_id && b.outline_id) return "Both accounts come from Outline: they cannot be merged.";
  if (a.oidc_sub && b.oidc_sub) return "Both accounts use the company sign-in: they cannot be merged.";
  return null;
}

const brief = (u: Row | null) => u && { name: u.name, email: u.email, kind: u.auth_kind };

/**
 * Merges `gone` into `keep`, in the transaction `db`: its personal space's pipes, tasks and labels go to the kept
 * one's; its places in teams (the higher role kept), tasks, comments, history, files, tokens, passkeys and every
 * other reference move to the kept account; its sign-in ways too (its address, its company sign-in, its TOTP when
 * the kept one has none). Then it is deleted.
 */
export async function mergeAccounts(keep: string, gone: string, db: Queryable) {
  await db.query(`SELECT id FROM users WHERE id = ANY($1) ORDER BY id FOR UPDATE`, [[keep, gone]]);
  const g = (await db.query(`SELECT * FROM users WHERE id = $1`, [gone])).rows[0];

  // Personal spaces: the kept one receives the other's pipes (its default pipe stays the default), tasks, labels.
  const ks = (await db.query(`SELECT id FROM spaces WHERE user_id = $1`, [keep])).rows[0]?.id;
  const gs = (await db.query(`SELECT id FROM spaces WHERE user_id = $1`, [gone])).rows[0]?.id;
  if (gs && ks) {
    await db.query(`UPDATE pipes SET is_default = false WHERE space_id = $1`, [gs]);
    await db.query(`UPDATE pipes SET space_id = $2 WHERE space_id = $1`, [gs, ks]);
    await db.query(`UPDATE tasks SET space_id = $2 WHERE space_id = $1`, [gs, ks]);
    // A label of the same name: its tasks take the kept one.
    await db.query(
      `INSERT INTO task_labels (task_id, label_id)
       SELECT tl.task_id, kl.id FROM task_labels tl
       JOIN space_labels gl ON gl.id = tl.label_id AND gl.space_id = $1
       JOIN space_labels kl ON kl.space_id = $2 AND lower(kl.name) = lower(gl.name)
       ON CONFLICT DO NOTHING`,
      [gs, ks]
    );
    await db.query(
      `DELETE FROM space_labels gl USING space_labels kl WHERE gl.space_id = $1 AND kl.space_id = $2 AND lower(kl.name) = lower(gl.name)`,
      [gs, ks]
    );
    await db.query(`UPDATE space_labels SET space_id = $2 WHERE space_id = $1`, [gs, ks]);
    await db.query(`DELETE FROM spaces WHERE id = $1`, [gs]);
  }

  // Rows the kept account already has its own of: the merged account's go (its sessions too: it signs in anew).
  await db.query(
    `UPDATE space_members k SET role = 'admin' FROM space_members g
     WHERE k.user_id = $2 AND g.user_id = $1 AND g.space_id = k.space_id AND g.role = 'admin'`,
    [gone, keep]
  );
  for (const [table, other] of MERGE_DEDUP) {
    await db.query(`DELETE FROM ${table} g USING ${table} k WHERE g.user_id = $1 AND k.user_id = $2 AND ${other}`, [gone, keep]);
  }
  // Invitations between the two go; the other's invitations of the same people too.
  await db.query(`DELETE FROM invitations WHERE (inviter_id = $1 AND invitee_id = $2) OR (inviter_id = $2 AND invitee_id = $1)`, [gone, keep]);
  await db.query(`DELETE FROM invitations g USING invitations k WHERE g.inviter_id = $1 AND k.inviter_id = $2 AND g.invitee_id = k.invitee_id`, [gone, keep]);
  await db.query(`DELETE FROM invitations g USING invitations k WHERE g.invitee_id = $1 AND k.invitee_id = $2 AND g.inviter_id = k.inviter_id`, [gone, keep]);
  for (const table of ["user_avatars", "user_outline_reports"]) {
    await db.query(`DELETE FROM ${table} WHERE user_id = $1 AND EXISTS (SELECT 1 FROM ${table} WHERE user_id = $2)`, [gone, keep]);
  }
  for (const table of ["sessions", "login_tokens", "live_presence", "task_locks"]) {
    await db.query(`DELETE FROM ${table} WHERE user_id = $1`, [gone]);
  }
  await db.query(`DELETE FROM task_locks WHERE claim_user_id = $1`, [gone]);

  // Every other reference moves.
  const { rows: refs } = await db.query(
    `SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
     FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass AND cardinality(c.conkey) = 1`
  );
  for (const r of refs) {
    const { rows } = await db.query(`SELECT format('UPDATE %s SET %I = $2 WHERE %I = $1', $1::text, $2::text, $2::text) AS sql`, [r.tbl, r.col]);
    await db.query(rows[0].sql, [gone, keep]);
  }
  await db.query(`UPDATE task_events SET from_assignee_id = $2 WHERE from_assignee_id = $1`, [gone, keep]);
  await db.query(`UPDATE task_events SET to_assignee_id = $2 WHERE to_assignee_id = $1`, [gone, keep]);
  await db.query(`UPDATE tasks SET fields = replace(fields::text, $1, $2)::jsonb WHERE fields::text LIKE '%' || $1 || '%'`, [gone, keep]);
  await db.query(`UPDATE task_events SET details = replace(details::text, $1, $2)::jsonb WHERE details::text LIKE '%' || $1 || '%'`, [gone, keep]);

  // Its ways of signing in: its address (an e-mail account's), its company sign-in, its TOTP when the kept has none.
  if (g.auth_kind === "email" && g.email) {
    await db.query(`INSERT INTO sign_in_emails (email, user_id) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING`, [g.email.toLowerCase(), keep]);
  }
  await db.query(`UPDATE users SET oidc_issuer = NULL, oidc_sub = NULL, totp_secret = NULL WHERE id = $1`, [gone]);
  await db.query(
    `UPDATE users SET
       oidc_email_verified = CASE WHEN oidc_sub IS NULL THEN $4 ELSE oidc_email_verified END,
       oidc_issuer = COALESCE(oidc_issuer, $2), oidc_sub = COALESCE(oidc_sub, $3),
       totp_last_step = CASE WHEN totp_secret IS NULL THEN $6 ELSE totp_last_step END,
       totp_secret = COALESCE(totp_secret, $5),
       updated_at = now()
     WHERE id = $1`,
    [keep, g.oidc_issuer, g.oidc_sub, g.oidc_email_verified, g.totp_secret, g.totp_last_step]
  );
  await db.query(`DELETE FROM users WHERE id = $1`, [gone]);
}

/**
 * Tables where the merged account's rows would collide with the kept one's on a unique index: its rows go first,
 * matched by the other columns of the index (`g`: the merged account's row, `k`: the kept one's). A test checks every
 * unique index on a reference to users is handled here or above.
 */
export const MERGE_DEDUP: [string, string][] = [
  ["space_members", "g.space_id = k.space_id"],
  ["pipe_pins", "g.pipe_id = k.pipe_id"],
  ["inbox", "g.event_id = k.event_id"],
  ["poker_presence", "g.session_id = k.session_id"],
  ["poker_votes", "g.session_id = k.session_id AND g.task_id = k.task_id AND g.round = k.round"],
  ["notifications", "g.kind = 'overdue' AND k.kind = 'overdue' AND g.task_id = k.task_id AND g.due_date = k.due_date"],
];

/** Routes of the signed-in person (mounted with the API, under /api). */
export async function mergeRoutes(app: FastifyInstance) {
  // A link to the other account's address confirms; the answer is the same whether an account has it or not.
  app.post<{ Body: { email?: unknown } }>("/me/merge", rateLimited(LIMITS.accountDeletion), async function postMeMerge(req) {
    if (!mergeMail.enabled()) throw bad("Merging accounts needs e-mail sending on this instance");
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    if (!isEmail(email)) throw bad("Invalid e-mail address");
    const other = await accountOfAddress(email);
    if (!other || other.id === req.user!.id) return { ok: true };
    const token = crypto.randomBytes(32).toString("base64url");
    await query(`DELETE FROM login_tokens WHERE user_id = $1 AND purpose = 'merge' AND used_at IS NULL`, [other.id]);
    await query(
      `INSERT INTO login_tokens (id, user_id, purpose, expires_at, merge_with) VALUES ($1, $2, 'merge', now() + make_interval(mins => $3), $4)`,
      [hash(token), other.id, MERGE_LINK_MINUTES, req.user!.id]
    );
    const o = await one(`SELECT name, locale FROM users WHERE id = $1`, [other.id]);
    const lang: Locale = (o!.locale as Locale) ?? localeOf(req);
    const asking = req.user!.email ? `${req.user!.name} (${req.user!.email})` : req.user!.name;
    await mergeMail
      .send(lang, email, tr(lang, "Merge two TasksPipes accounts"), [
        tr(lang, "Hello {name},", { name: o!.name }),
        tr(lang, "The account {asking} asks to be merged with yours. Everything of one account then moves to the other, which you sign in to both ways.", { asking }),
        tr(lang, "Do it only if both accounts are yours. If you did not ask for it, ignore this e-mail. The link is valid for {minutes} minutes.", { minutes: MERGE_LINK_MINUTES }),
      ], { label: tr(lang, "Review the merge"), url: `${config.appUrl}/account/merge?token=${token}` })
      .catch((err) => req.log.error({ err }, "Merge e-mail failed"));
    req.log.info({ userId: req.user!.id, other: other.id }, "Account merge asked");
    return { ok: true };
  });
}

/** The page of the link (no session needed: the link proves the other address). */
export async function mergeLinkRoutes(app: FastifyInstance) {
  const expired = (req: FastifyRequest) => tr(localeOf(req), "This link is no longer valid (already used or expired). Ask for a new one.");

  app.post<{ Body: { token?: string } }>("/api/auth/merge/preview", rateLimited(LIMITS.magic), async function postApiAuthMergePreview(req, reply) {
    const row = await one(
      `SELECT user_id, merge_with FROM login_tokens WHERE id = $1 AND purpose = 'merge' AND used_at IS NULL AND expires_at > now()`,
      [hash(String(req.body?.token || ""))]
    );
    if (!row) return reply.code(400).send({ error: expired(req) });
    const { keep, gone, problem } = await mergePlan(row.merge_with, row.user_id);
    return { keep: brief(keep), gone: brief(gone), problem: problem && tr(localeOf(req), problem) };
  });

  app.post<{ Body: { token?: string } }>("/api/auth/merge", rateLimited(LIMITS.magic), async function postApiAuthMerge(req, reply) {
    const token = String(req.body?.token || "");
    const result = await tx(async (db) => {
      const row = await one(
        `UPDATE login_tokens SET used_at = now() WHERE id = $1 AND purpose = 'merge' AND used_at IS NULL AND expires_at > now()
         RETURNING user_id, merge_with`,
        [hash(token)],
        db
      );
      if (!row) return { error: expired(req) };
      const { keep, gone, problem } = await mergePlan(row.merge_with, row.user_id, db);
      if (problem) return { error: tr(localeOf(req), problem) };
      await mergeAccounts(keep!.id, gone!.id, db);
      return { keep: keep!.id as string, gone: gone!.id as string };
    });
    if ("error" in result) return reply.code(400).send({ error: result.error });
    closeUserConnections(result.gone);
    req.log.info({ userId: result.keep, merged: result.gone }, "Accounts merged");
    return { ok: true };
  });
}
