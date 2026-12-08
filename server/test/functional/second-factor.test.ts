/**
 * The second factor of accounts invited by e-mail: none set up, none asked; otherwise TOTP, passkeys, or both,
 * one of them at each sign-in.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { agent, signIn, signInWithLink, startApp, stopApp, type Agent } from "./helpers.js";
import { authenticator } from "./authenticator.js";
import { createLoginLink } from "../../src/auth.js";
import { codeAt } from "../../src/totp.js";

let app: FastifyInstance, bob: Agent;
const EXPIRED = "Verification expired or too many attempts: sign in again with a new link.";

const guest = async (email: string) => {
  const g = await signInWithLink((await bob.post("/api/invitations", { email, name: email.split("@")[0] })).body.link);
  return { g, id: (await g.get("/api/me")).body.user.id as string };
};

/** Signs in with a new e-mailed link, keeping the cookies a browser would keep. */
async function viaLink(userId: string) {
  const token = new URL(await createLoginLink(userId, 10)).searchParams.get("token");
  const jar: Record<string, string> = {};
  const call = async (method: "GET" | "POST", url: string, body?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "), ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { payload: JSON.stringify(body) } : {}),
    });
    for (const c of res.cookies) {
      if (c.value) jar[c.name] = c.value;
      else delete jar[c.name];
    }
    return { status: res.statusCode, body: res.json() };
  };
  const first = await call("POST", "/api/auth/magic", { token });
  return { first, jar, call, signedIn: () => Boolean(jar.tp_session), session: () => agent(`tp_session=${jar.tp_session}`) };
}

async function addPasskey(g: Agent, name: string, key = authenticator()) {
  const options = (await g.post("/api/me/passkeys/options")).body;
  const res = await g.post("/api/me/passkeys", { name, response: key.register(options) });
  return { key, res };
}

beforeAll(async () => {
  app = await startApp();
  bob = await signIn("bob-token");
});
afterAll(stopApp);

describe("the second factor", () => {
  it("is not asked of an account that set none up", async () => {
    const { g, id } = await guest("no-factor@example.com");
    expect((await g.get("/api/me")).body.user).toMatchObject({ totp: false, passkey: false });
    const s = await viaLink(id);
    expect(s.first).toEqual({ status: 200, body: { ok: true } });
    expect(s.signedIn()).toBe(true);
    expect(s.jar.tp_2fa).toBeUndefined();
    // No pending step to answer, whatever is tried.
    expect((await s.call("GET", "/api/auth/second-factor")).body.error).toBe(EXPIRED);
    expect((await s.call("POST", "/api/auth/passkey/options")).body.error).toBe(EXPIRED);
  });

  it("takes a passkey, added from one's account", async () => {
    const { g, id } = await guest("passkey@example.com");
    expect((await g.post("/api/me/passkeys", { name: "", response: {} })).body.error).toBe("Give the passkey a name");
    expect((await g.post("/api/me/passkeys", { name: "Laptop", response: {} })).body.error).toBe("Adding the passkey took too long: start again");

    const options = (await g.post("/api/me/passkeys/options")).body;
    expect(options.rp).toEqual({ name: "TasksPipes", id: "tasks.test" });
    const key = authenticator();
    const answer = key.register(options);
    const added = await g.post("/api/me/passkeys", { name: "Laptop", response: answer });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body).toMatchObject({ name: "Laptop", lastUsedAt: null });
    // Its challenge is used up; the same device is not added twice.
    expect((await g.post("/api/me/passkeys", { name: "Again", response: answer })).body.error).toBe("Adding the passkey took too long: start again");
    expect((await addPasskey(g, "Again", key)).res.body.error).toBe("This passkey is already added");
    // An answer to another challenge is refused.
    await g.post("/api/me/passkeys/options");
    expect((await g.post("/api/me/passkeys", { name: "Forged", response: authenticator().register({ challenge: "AAAA" }) })).body.error).toBe(
      "The passkey could not be added"
    );
    expect((await g.get("/api/me/passkeys")).body.map((p: any) => p.name)).toEqual(["Laptop"]);
    expect((await g.get("/api/me")).body.user.passkey).toBe(true);

    const s = await viaLink(id);
    expect(s.first.body).toEqual({ secondFactor: ["passkey"] });
    expect(s.signedIn()).toBe(false);
    expect((await s.call("GET", "/api/auth/second-factor")).body).toEqual({ methods: ["passkey"] });
    // Without TOTP, no code is right.
    expect((await s.call("POST", "/api/auth/totp", { code: "000000" })).body.error).toBe("Wrong code");
    // An answer before any challenge, or another device's, is not recognised.
    expect((await s.call("POST", "/api/auth/passkey", { response: key.sign({ challenge: "AAAA" }) })).body.error).toBe("This passkey was not recognised");
    const challenge = (await s.call("POST", "/api/auth/passkey/options")).body;
    expect(challenge.allowCredentials.map((c: any) => c.id)).toEqual([key.id]);
    expect((await s.call("POST", "/api/auth/passkey", { response: authenticator().sign(challenge) })).body.error).toBe(
      "This passkey was not recognised"
    );
    const signed = key.sign(challenge);
    expect((await s.call("POST", "/api/auth/passkey", { response: signed })).status).toBe(200);
    expect(s.signedIn()).toBe(true);
    expect((await s.session().get("/api/me")).body.user.id).toBe(id);
    // The step is over: the same answer signs in no one.
    expect((await s.call("POST", "/api/auth/passkey", { response: signed })).body.error).toBe(EXPIRED);
    expect((await g.get("/api/me/passkeys")).body[0].lastUsedAt).not.toBeNull();
  });

  it("refuses the passkey of another account", async () => {
    const a = await guest("first@example.com");
    const b = await guest("second@example.com");
    await addPasskey(a.g, "Mine");
    const { key: theirs } = await addPasskey(b.g, "Theirs");
    const s = await viaLink(a.id);
    const challenge = (await s.call("POST", "/api/auth/passkey/options")).body;
    expect((await s.call("POST", "/api/auth/passkey", { response: theirs.sign(challenge) })).body.error).toBe("This passkey was not recognised");
    expect(s.signedIn()).toBe(false);
  });

  it("lets one choose between a passkey and TOTP when both are on, and comes off with them", async () => {
    const { g, id } = await guest("both@example.com");
    const { key, res } = await addPasskey(g, "Phone");
    const { secret } = (await g.post("/api/me/totp/setup")).body;
    // Three codes in a row, each accepted once: the previous step's, the current one's, the next one's.
    const step = Math.floor(Date.now() / 30_000) - 1;
    expect((await g.post("/api/me/totp/enable", { code: codeAt(secret, step) })).status).toBe(200);

    let s = await viaLink(id);
    expect(s.first.body).toEqual({ secondFactor: ["passkey", "totp"] });
    expect((await s.call("POST", "/api/auth/totp", { code: codeAt(secret, step + 1) })).status).toBe(200);
    expect(s.signedIn()).toBe(true);

    s = await viaLink(id);
    const challenge = (await s.call("POST", "/api/auth/passkey/options")).body;
    expect((await s.call("POST", "/api/auth/passkey", { response: key.sign(challenge) })).status).toBe(200);
    expect(s.signedIn()).toBe(true);

    // Removed, the passkey is no longer offered; with TOTP off too, no second factor is asked.
    expect((await g.del(`/api/me/passkeys/${res.body.id}`)).status).toBe(200);
    expect((await g.del(`/api/me/passkeys/${res.body.id}`)).status).toBe(404);
    expect((await viaLink(id)).first.body).toEqual({ secondFactor: ["totp"] });
    expect((await g.post("/api/me/totp/disable", { code: codeAt(secret, step + 2) })).status).toBe(200);
    s = await viaLink(id);
    expect(s.first.body).toEqual({ ok: true });
    expect(s.signedIn()).toBe(true);
  });

  it("is not for Outline accounts, nor for someone else's passkeys", async () => {
    expect((await bob.get("/api/me/passkeys")).status).toBe(400);
    const a = await guest("owner@example.com");
    const b = await guest("other@example.com");
    const { res } = await addPasskey(a.g, "Mine");
    expect((await b.g.del(`/api/me/passkeys/${res.body.id}`)).status).toBe(404);
    expect((await a.g.get("/api/me/passkeys")).body).toHaveLength(1);
  });
});
