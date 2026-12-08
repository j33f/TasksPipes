/**
 * Accounts that sign in more than one way (accounts.ts): an Outline account an administrator lets sign in by e-mail
 * too, and two accounts of one person merged into one.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { agent, signIn, signInWithLink, startApp, stopApp, type Agent } from "./helpers.js";
import { config } from "../../src/config.js";
import { one, pool } from "../../src/db.js";
import { createLoginLink, syncOutlineDirectories } from "../../src/auth.js";
import { MERGE_DEDUP, mergeMail } from "../../src/accounts.js";
import { codeAt } from "../../src/totp.js";

const JULES = "99999999-9999-4999-8999-999999999991";
const KAY = "99999999-9999-4999-8999-999999999992";
let app: FastifyInstance, alice: Agent, bob: Agent;
let mails: { to: string; url: string }[] = [];

const mock = (body: object) => fetch(`${config.outlineApiUrl}/test/user`, { method: "POST", body: JSON.stringify(body) });
const viaOutline = async (token: string) => {
  const a = agent();
  const res = await a.post("/api/auth/apikey", { token });
  return { a, res };
};
/** Signs in with a new e-mailed link to the account. */
const viaLink = (userId: string) => createLoginLink(userId, 10).then(signInWithLink);
const invited = async (email: string, name: string) => signInWithLink((await bob.post("/api/invitations", { email, name })).body.link);

beforeAll(async () => {
  app = await startApp();
  await mock({ token: "jules-token", set: { id: JULES, name: "Jules Faure", email: "jules@example.com", avatarUrl: null } });
  await mock({ token: "kay-token", set: { id: KAY, name: "Kay Lambert", email: "kay@example.com", avatarUrl: null } });
  alice = await signIn("alice-token");
  bob = await signIn("bob-token");
  mergeMail.enabled = () => true;
  mergeMail.send = async (_lang, to, _subject, _p, action) => (mails.push({ to, url: action.url }), true);
});
afterAll(async () => {
  for (const token of ["jules-token", "kay-token"]) await mock({ token, remove: true });
  await syncOutlineDirectories();
  await stopApp();
});

describe("an Outline account that signs in by e-mail too", () => {
  it("is set by an administrator only, and keeps its access when gone from Outline", async () => {
    const { a: jules } = await viaOutline("jules-token");
    expect((await jules.get("/api/me")).body.user).toMatchObject({ kind: "outline", emailSignIn: false });
    expect((await jules.post("/api/me/passkeys/options")).status).toBe(400);
    expect((await bob.post(`/api/admin/users/${JULES}/sign-in-emails`)).status).toBe(404);
    // Not an Outline account, or an address that has its own account: refused.
    const home = await invited("jules.home@example.com", "Jules");
    const homeId = (await home.get("/api/me")).body.user.id;
    expect((await alice.post(`/api/admin/users/${homeId}/sign-in-emails`)).status).toBe(404);
    expect((await alice.post(`/api/admin/users/${JULES}/sign-in-emails`, { email: "jules.home@example.com" })).body.error).toBe(
      "This address has an e-mail account of its own: merge the two accounts instead (Settings, from either account)."
    );

    expect((await alice.post(`/api/admin/users/${JULES}/sign-in-emails`)).body).toEqual({ signInEmails: ["jules@example.com"] });
    expect((await alice.get("/api/admin/users")).body.find((u: any) => u.id === JULES).signInEmails).toEqual(["jules@example.com"]);
    expect((await jules.get("/api/me")).body).toMatchObject({ user: { emailSignIn: true }, signInEmails: ["jules@example.com"] });

    expect((await (await viaLink(JULES)).get("/api/me")).body.user).toMatchObject({ id: JULES, kind: "outline" });
    // Invited by its address, it is found rather than made again.
    await bob.post("/api/invitations", { email: "jules@example.com", name: "Jules again" });
    expect((await one(`SELECT count(*)::int AS n FROM users WHERE lower(email) = 'jules@example.com'`))!.n).toBe(1);

    // Suspended in Outline: no longer by Outline, still by e-mail.
    await mock({ token: "jules-token", suspended: true });
    await syncOutlineDirectories();
    expect((await one(`SELECT disabled_at FROM users WHERE id = $1`, [JULES]))!.disabled_at).toBeNull();
    expect((await (await viaLink(JULES)).get("/api/me")).status).toBe(200);
    await mock({ token: "jules-token", suspended: false });
  });

  it("gives its second factor after Outline too, then opens the Outline session", async () => {
    const { a: jules } = await viaOutline("jules-token");
    const { secret } = (await jules.post("/api/me/totp/setup")).body;
    const step = Math.floor(Date.now() / 30_000) - 1;
    expect((await jules.post("/api/me/totp/enable", { code: codeAt(secret, step) })).status).toBe(200);

    const start = await app.inject({ method: "POST", url: "/api/auth/apikey", payload: { token: "jules-token" } });
    expect(start.json()).toEqual({ secondFactor: ["totp"] });
    expect(start.cookies.find((c) => c.name === "tp_session")).toBeUndefined();
    const pending = start.cookies.find((c) => c.name === "tp_2fa")!.value;
    const done = await app.inject({ method: "POST", url: "/api/auth/totp", payload: { code: codeAt(secret, step + 1) }, cookies: { tp_2fa: pending } });
    expect(done.statusCode).toBe(200);
    const session = done.cookies.find((c) => c.name === "tp_session")!.value;
    expect((await agent(`tp_session=${session}`).get("/api/me")).body.user.id).toBe(JULES);
    const row = await one(`SELECT access_token FROM sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [JULES]);
    expect(row!.access_token).not.toBeNull();

    // Taken back by the administrator: e-mail sign-in ends.
    expect((await alice.del(`/api/admin/users/${JULES}/sign-in-emails/jules@example.com`)).body).toEqual({ signInEmails: [] });
    await expect(viaLink(JULES)).rejects.toThrow();
    await pool.query(`UPDATE users SET totp_secret = NULL WHERE id = $1`, [JULES]);
  });
});

describe("merging two accounts", () => {
  it("moves everything of an e-mail account into the Outline account, which then signs in both ways", async () => {
    const { a: kay } = await viaOutline("kay-token");
    const home = await invited("kay.home@example.com", "Kay at home");
    const homeMe = (await home.get("/api/me")).body;
    // A task with a label in the personal space, and a team.
    const pipe = (await home.get("/api/sidebar")).body.mine[0].id;
    const label = (await home.post(`/api/spaces/${homeMe.personalSpaceId}/labels`, { name: "Home", color: "#2bc2ff" })).body.id;
    const task = (await home.post("/api/tasks", { title: "Water the plants", pipeId: pipe, labelIds: [label] })).body.id;
    const team = (await home.post("/api/spaces", { name: "Garden club", members: [{ userId: (await bob.get("/api/me")).body.user.id }] })).body.id;

    // An address nobody has, or one's own: nothing is sent.
    mails = [];
    expect((await home.post("/api/me/merge", { email: "nobody@example.com" })).body).toEqual({ ok: true });
    expect((await home.post("/api/me/merge", { email: "kay.home@example.com" })).body).toEqual({ ok: true });
    expect(mails).toHaveLength(0);
    expect((await home.post("/api/me/merge", { email: "KAY@example.com" })).body).toEqual({ ok: true });
    expect(mails.map((m) => m.to)).toEqual(["kay@example.com"]);
    const token = new URL(mails[0].url).searchParams.get("token");

    const preview = await agent().post("/api/auth/merge/preview", { token });
    expect(preview.body).toMatchObject({ keep: { name: "Kay Lambert", kind: "outline" }, gone: { name: "Kay at home", kind: "email" }, problem: null });
    const merged = await agent().post("/api/auth/merge", { token });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect((await agent().post("/api/auth/merge", { token })).status).toBe(400);

    // The e-mail account is gone, its sessions with it; what it had is the Outline account's.
    expect((await home.get("/api/me")).status).toBe(401);
    expect(await one(`SELECT id FROM users WHERE id = $1`, [homeMe.user.id])).toBeNull();
    const kayMe = (await kay.get("/api/me")).body;
    expect(kayMe.signInEmails).toEqual(["kay.home@example.com"]);
    expect((await kay.get(`/api/tasks/${task}`)).body).toMatchObject({ title: "Water the plants" });
    expect(await one(`SELECT space_id, author_id FROM tasks WHERE id = $1`, [task])).toEqual({ space_id: kayMe.personalSpaceId, author_id: KAY });
    expect((await one(`SELECT space_id FROM space_labels WHERE id = $1`, [label]))!.space_id).toBe(kayMe.personalSpaceId);
    expect((await one(`SELECT role FROM space_members WHERE space_id = $1 AND user_id = $2`, [team, KAY]))!.role).toBe("admin");
    // Signing in with the merged account's address opens the kept account.
    expect((await one(`SELECT user_id FROM sign_in_emails WHERE email = 'kay.home@example.com'`))!.user_id).toBe(KAY);
    expect((await (await viaLink(KAY)).get("/api/me")).body.user.id).toBe(KAY);
  });

  it("refuses two Outline accounts", async () => {
    mails = [];
    expect((await bob.post("/api/me/merge", { email: "alice@example.com" })).body).toEqual({ ok: true });
    const token = new URL(mails[0].url).searchParams.get("token");
    expect((await agent().post("/api/auth/merge/preview", { token })).body.problem).toBe("Both accounts come from Outline: they cannot be merged.");
    expect((await agent().post("/api/auth/merge", { token })).body.error).toBe("Both accounts come from Outline: they cannot be merged.");
    expect((await alice.get("/api/me")).status).toBe(200);
  });

  it("handles every unique index on a reference to an account", async () => {
    const { rows } = await pool.query(
      `SELECT DISTINCT c.conrelid::regclass::text AS tbl FROM pg_constraint c
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
       JOIN pg_index i ON i.indrelid = c.conrelid AND i.indisunique AND a.attnum = ANY(i.indkey)
       WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass`
    );
    const handled = new Set([
      ...MERGE_DEDUP.map(([t]) => t),
      // Handled one by one in mergeAccounts.
      "spaces", "invitations", "user_avatars", "user_outline_reports", "live_presence",
    ]);
    expect(rows.map((r) => r.tbl).filter((t) => !handled.has(t))).toEqual([]);
  });
});
