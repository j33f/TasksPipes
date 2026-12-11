/**
 * Chat commands (chat-commands.ts, routes-chat.ts): Slack and Mattermost call /integrations/…, checked by their signing
 * secret or token; a chat account is linked to a person once, then acts as that person, through the app's routes.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { overrideSetting } from "../../src/settings-store.js";
import { INTERNAL_USER_HEADER } from "../../src/api.js";
import { actionSignature } from "../../src/chat-commands.js";

let app: FastifyInstance, alice: Agent, bob: Agent;
let aliceId: string;
const SECRET = "slack-signing-secret-for-tests";
const MM_TOKEN = "mm-command-token";

beforeAll(async () => {
  app = await startApp();
  alice = await signIn("alice-token");
  bob = await signIn("bob-token");
  aliceId = (await alice.get("/api/me")).body.user.id;
  overrideSetting("chat.slackSigningSecret", SECRET);
  overrideSetting("chat.mattermostTokens", `other, ${MM_TOKEN}`);
});
afterAll(async () => {
  overrideSetting("chat.slackSigningSecret", undefined);
  overrideSetting("chat.mattermostTokens", undefined);
  await stopApp();
});

const mattermost = async (text: string, user = "mm-alice", token = MM_TOKEN) => {
  const res = await app.inject({
    method: "POST",
    url: "/integrations/mattermost/commands",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ token, team_id: "team-1", user_id: user, user_name: "alice", command: "/taskspipes", text }).toString(),
  });
  return { status: res.statusCode, body: JSON.parse(res.body) };
};

const slack = async (path: string, body: string, contentType = "application/x-www-form-urlencoded", secret = SECRET) => {
  const ts = Math.floor(Date.now() / 1000);
  const sig = `v0=${crypto.createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
  const res = await app.inject({
    method: "POST", url: path, payload: body,
    headers: { "content-type": contentType, "x-slack-request-timestamp": String(ts), "x-slack-signature": sig },
  });
  let parsed: any = res.body;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    /* not JSON */
  }
  return { status: res.statusCode, body: parsed };
};
const slackCommand = (text: string, user = "U-ALICE") =>
  slack("/integrations/slack/commands", new URLSearchParams({ team_id: "T1", user_id: user, user_name: "alice", command: "/taskspipes", text }).toString());

/** The link a reply gives to link the chat account, as its token. */
const linkToken = (text: string) => new URL(text.match(/https?:\/\/\S+\/chat\/link\?t=[\w.-]+/)![0]).searchParams.get("t");

describe("Mattermost commands", () => {
  it("refuses a wrong token", async () => {
    expect((await mattermost("help", "mm-alice", "nope")).status).toBe(401);
  });

  it("asks to link the account first, then acts as the person", async () => {
    const first = await mattermost("mine");
    expect(first.body.response_type).toBe("ephemeral");
    const token = linkToken(first.body.text);
    // A forged link is refused; the real one links the account to whoever is signed in.
    expect((await alice.post("/api/chat-accounts", { token: `${token}x` })).status).toBe(400);
    expect((await alice.post("/api/chat-accounts", { token })).body).toMatchObject({ ok: true, provider: "mattermost" });
    expect((await alice.get("/api/chat-accounts")).body).toEqual([expect.objectContaining({ provider: "mattermost", name: "alice" })]);

    const created = await mattermost("new Buy chalk for room 3");
    expect(created.body.text).toMatch(/^Task TP-\d+ created\.$/);
    const key = created.body.attachments[0].title.split(" ")[0];
    expect(created.body.attachments[0].title).toBe(`${key} Buy chalk for room 3`);

    const shown = await mattermost(key);
    expect(shown.body.attachments[0].actions[0].integration.context).toMatchObject({ action: "done" });
    // Ten at most (the shared test database holds others of Alice's).
    const mine = (await mattermost("mine")).body;
    expect(mine.text).toBe("Your tasks to do, the most urgent first:");
    expect(mine.attachments.length).toBeGreaterThan(0);
    expect(mine.attachments.length).toBeLessThanOrEqual(10);

    // The Done button: its context is signed for the person it was shown to.
    const taskId = shown.body.attachments[0].actions[0].integration.context.taskId;
    const press = (user: string, sig: string) => app.inject({
      method: "POST", url: "/integrations/mattermost/actions", headers: { "content-type": "application/json" },
      payload: JSON.stringify({ user_id: user, team_id: "team-1", context: { action: "done", taskId, sig } }),
    });
    expect((await press("mm-bob", actionSignature(taskId, "mm-alice"))).statusCode).toBe(401);
    const done = await press("mm-alice", actionSignature(taskId, "mm-alice"));
    expect(JSON.parse(done.body).ephemeral_text).toBe(`Task ${key} is done.`);
    expect((await alice.get(`/api/tasks/${taskId}`)).body.status).toBe("done");
  });

  it("does not show a task the person cannot see", async () => {
    const me = (await bob.get("/api/me")).body;
    const pipe = (await bob.get(`/api/spaces/${me.personalSpaceId}`)).body.pipes[0].id;
    const task = (await bob.post("/api/tasks", { title: "Bob's own", pipeId: pipe })).body.id;
    const n = (await bob.get(`/api/tasks/${task}`)).body.number;
    expect((await mattermost(`TP-${n}`)).body.text).toBe(`No task TP-${n} that you can see.`);
    expect((await mattermost(`done TP-${n}`)).body.text).toBe(`No task TP-${n} that you can see.`);
  });

  it("explains itself, and unlinks", async () => {
    expect((await mattermost("")).body.text).toContain("/taskspipes new");
    expect((await mattermost("unlink")).body.text).toBe("This chat account is no longer linked to TasksPipes.");
    expect((await mattermost("mine")).body.text).toMatch(/^Link your chat account/);
  });
});

describe("Slack commands", () => {
  it("refuses a request that Slack did not sign", async () => {
    const body = new URLSearchParams({ team_id: "T1", user_id: "U-ALICE", text: "help" }).toString();
    expect((await slack("/integrations/slack/commands", body, undefined, "wrong")).status).toBe(401);
  });

  it("links the account, then creates and finishes tasks", async () => {
    const first = await slackCommand("new From Slack");
    const button = first.body.blocks.find((b: { type: string }) => b.type === "actions").elements[0];
    expect((await alice.post("/api/chat-accounts", { token: new URL(button.url).searchParams.get("t") })).status).toBe(200);
    const created = await slackCommand("new From Slack");
    expect(created.body.text).toMatch(/^Task TP-\d+ created\.$/);
    const done = created.body.blocks.find((b: { type: string }) => b.type === "actions").elements[0];
    expect(done).toMatchObject({ action_id: "done" });

    // The button: Slack sends it to the interactions, and the answer replaces the message.
    const posted: { url: string; body: any }[] = [];
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      posted.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response("ok");
    }));
    try {
      const payload = { type: "block_actions", team: { id: "T1" }, user: { id: "U-ALICE" }, response_url: "https://hooks.slack.com/actions/x", actions: [{ action_id: "done", value: done.value }] };
      expect((await slack("/integrations/slack/interactions", new URLSearchParams({ payload: JSON.stringify(payload) }).toString())).status).toBe(200);
    } finally {
      vi.stubGlobal("fetch", real);
    }
    expect(posted[0].url).toBe("https://hooks.slack.com/actions/x");
    expect(posted[0].body).toMatchObject({ replace_original: true, text: expect.stringMatching(/^Task TP-\d+ is done\.$/) });
    expect((await alice.get(`/api/tasks/${done.value}`)).body.status).toBe("done");
  });

  it("answers Slack's URL check", async () => {
    const r = await slack("/integrations/slack/events", JSON.stringify({ type: "url_verification", challenge: "abc" }), "application/json");
    expect(r.body).toEqual({ challenge: "abc" });
  });
});

describe("acting as a person from inside", () => {
  it("is never possible from outside the server", async () => {
    const res = await app.inject({ method: "GET", url: "/api/me", headers: { [INTERNAL_USER_HEADER]: aliceId, "x-taskspipes-internal": "guess" } });
    expect(res.statusCode).toBe(401);
  });

  it("lets people unlink their chat accounts in the app", async () => {
    const list = (await alice.get("/api/chat-accounts")).body;
    expect(list.length).toBeGreaterThan(0);
    expect((await bob.del(`/api/chat-accounts/${list[0].id}`)).status).toBe(404);
    expect((await alice.del(`/api/chat-accounts/${list[0].id}`)).status).toBe(200);
  });
});
