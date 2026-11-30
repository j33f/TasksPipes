/**
 * The accounts of the Outline workspace kept up to date (syncWorkspaceUsers / syncOutlineDirectories, auth.ts): a
 * change made in Outline shows here; an account suspended there is disabled and seen by nobody, and comes back when
 * active again; an account disabled by an administrator of TasksPipes stays disabled.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agent, signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { config } from "../../src/config.js";
import { one, query } from "../../src/db.js";
import { syncOutlineDirectories } from "../../src/auth.js";

const HUGO = "88888888-8888-4888-8888-888888888888";
let alice: Agent;

const mock = (body: object) => fetch(`${config.outlineApiUrl}/test/user`, { method: "POST", body: JSON.stringify(body) });
const visible = async () => ((await alice.get("/api/users")).body as { id: string; name: string }[]).find((u) => u.id === HUGO);
/** One pass; what it did on the configured server (other files of the run may leave sessions on other servers). */
const sync = async () => (await syncOutlineDirectories()).find((d) => d.instance === config.outlineUrl)!;
const state = async () => one(`SELECT name, email, disabled_reason FROM users WHERE id = $1`, [HUGO]);

beforeAll(async () => {
  await startApp();
  await mock({ token: "hugo-token", set: { id: HUGO, name: "Hugo Blanc", email: "hugo@example.com", avatarUrl: null } });
  alice = await signIn("alice-token");
  await syncOutlineDirectories();
});

afterAll(async () => {
  // Out of the workspace for the files that follow: the next listing leaves him disabled.
  await mock({ token: "alice-token", set: { admin: false } });
  await mock({ token: "hugo-token", remove: true });
  await syncOutlineDirectories();
  await stopApp();
});

describe("Outline accounts kept up to date", () => {
  it("imports the workspace's accounts and takes up their changes", async () => {
    expect((await visible())?.name).toBe("Hugo Blanc");
    await mock({ token: "hugo-token", set: { name: "Hugo Blanc-Martin", email: "hugo.bm@example.com" } });
    const done = await sync();
    expect(done).toMatchObject({ instance: config.outlineUrl, suspended: 0, restored: 0 });
    expect((await visible())?.name).toBe("Hugo Blanc-Martin");
    expect(await state()).toMatchObject({ email: "hugo.bm@example.com", disabled_reason: null });
  });

  it("disables an account suspended in Outline: missing from the listing, it is shown to nobody and signed out", async () => {
    const hugo = agent();
    expect((await hugo.post("/api/auth/apikey", { token: "hugo-token" })).status).toBe(200);
    expect((await hugo.get("/api/me")).status).toBe(200);

    await mock({ token: "hugo-token", suspended: true });
    const done = await sync();
    expect(done.suspended).toBe(1);
    expect((await state())?.disabled_reason).toBe("outline_suspended");
    expect(await visible()).toBeUndefined();
    expect((await hugo.get("/api/me")).status).toBe(401);
    const admin = (await alice.get("/api/admin/users")).body.find((u: { id: string }) => u.id === HUGO);
    expect(admin.disabled.reason).toBe("outline_suspended");
  });

  it("enables it again once active in Outline", async () => {
    await mock({ token: "hugo-token", suspended: false });
    const done = await sync();
    expect(done.restored).toBe(1);
    expect((await state())?.disabled_reason).toBeNull();
    expect(await visible()).toBeDefined();
  });

  it("disables an account listed as suspended to an Outline administrator", async () => {
    await mock({ token: "alice-token", set: { admin: true } });
    await mock({ token: "hugo-token", suspended: true });
    const done = await sync();
    expect(done.suspended).toBe(1);
    expect((await state())?.disabled_reason).toBe("outline_suspended");
    await mock({ token: "hugo-token", suspended: false });
    await syncOutlineDirectories();
    expect((await state())?.disabled_reason).toBeNull();
  });

  it("never enables an account an administrator of TasksPipes disabled", async () => {
    expect((await alice.post(`/api/admin/users/${HUGO}/disable`)).status).toBe(200);
    await syncOutlineDirectories();
    expect(await state()).toMatchObject({ disabled_reason: "admin" });
    expect((await alice.post(`/api/admin/users/${HUGO}/enable`)).status).toBe(200);
  });

  it("leaves alone the accounts of another Outline workspace", async () => {
    const other = await one(
      `INSERT INTO users (id, name, auth_kind, outline_url, outline_id, outline_team_id)
       VALUES (gen_uuidv7(), 'Elsewhere', 'outline', $1, 'other-team-user', 'team-2') RETURNING id`,
      [config.outlineUrl]
    );
    await syncOutlineDirectories();
    expect((await one(`SELECT disabled_at FROM users WHERE id = $1`, [other!.id]))?.disabled_at).toBeNull();
    await query(`UPDATE users SET disabled_at = now(), disabled_reason = 'admin' WHERE id = $1`, [other!.id]);
  });
});
