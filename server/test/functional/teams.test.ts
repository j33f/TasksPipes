/**
 * Microsoft Teams (teams.ts): what the Bot Framework sends is checked by its signed token; messages in a personal
 * chat run the chat commands and are answered through the Bot Connector; the message action and the link previews
 * are answered in the response. Microsoft is faked: its keys are made here, and what the bot sends is kept.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { overrideSetting } from "../../src/settings-store.js";
import { config } from "../../src/config.js";
import { resetTeamsCache, serviceOf, teamsManifest, teamsTransport } from "../../src/teams.js";

let app: FastifyInstance, alice: Agent;
const APP_ID = "bot-app-id";
const SERVICE = "https://smba.trafficmanager.net/teams/";
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const { privateKey: otherKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const realFetch = teamsTransport.fetch;
/** What the bot sent through the Bot Connector. */
const sent: { url: string; auth: string; body: any }[] = [];

beforeAll(async () => {
  app = await startApp();
  alice = await signIn("alice-token");
  overrideSetting("chat.teamsAppId", APP_ID);
  overrideSetting("chat.teamsAppPassword", "bot-secret");
  resetTeamsCache();
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", endorsements: ["msteams"] };
  teamsTransport.fetch = async (url: string, init?: RequestInit) => {
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (url === "https://login.botframework.com/v1/.well-known/openidconfiguration") return json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (url === "https://login.botframework.com/v1/.well-known/keys") return json({ keys: [jwk] });
    if (url.startsWith("https://login.microsoftonline.com/botframework.com/")) {
      expect(String(init?.body)).toContain("client_secret=bot-secret");
      return json({ access_token: "connector-token", expires_in: 3600 });
    }
    if (url.startsWith(SERVICE)) {
      sent.push({ url, auth: String((init?.headers as Record<string, string>).authorization), body: JSON.parse(String(init?.body)) });
      return json({ id: "reply" }, 201);
    }
    return json({}, 404);
  };
});
afterAll(async () => {
  teamsTransport.fetch = realFetch;
  overrideSetting("chat.teamsAppId", undefined);
  overrideSetting("chat.teamsAppPassword", undefined);
  resetTeamsCache();
  await stopApp();
});

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
/** A Bot Framework token: signed with its key, for this bot, valid for an hour. */
function token(claims: object = {}, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64({ iss: "https://api.botframework.com", aud: APP_ID, serviceUrl: SERVICE, nbf: now - 10, exp: now + 3600, ...claims })}`;
  return `${data}.${crypto.sign("sha256", Buffer.from(data), key).toString("base64url")}`;
}

let n = 0;
const activity = (more: object = {}, user = "aad-alice") => ({
  type: "message", id: `act-${++n}`, channelId: "msteams", serviceUrl: SERVICE,
  from: { id: `29:${user}`, aadObjectId: user, name: "Alice" }, recipient: { id: "28:bot", name: "TasksPipes" },
  conversation: { id: "a:personal-chat", conversationType: "personal", tenantId: "tenant-1" },
  ...more,
});
async function send(body: object, auth = `Bearer ${token()}`) {
  const res = await app.inject({ method: "POST", url: "/integrations/teams/messages", headers: { "content-type": "application/json", authorization: auth }, payload: JSON.stringify(body) });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}
/** A message to the bot, and the answer it sends back (after its response). */
async function say(text: string, more: object = {}) {
  const before = sent.length;
  expect((await send(activity({ text, ...more }))).status).toBe(200);
  await vi.waitFor(() => expect(sent.length).toBe(before + 1));
  return sent[before];
}
/** The elements of a card of a type (TextBlock texts, or Action.* actions). */
function find(card: unknown, match: (x: any) => boolean): any[] {
  const out: any[] = [];
  const walk = (x: any) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") {
      if (match(x)) out.push(x);
      Object.values(x).forEach(walk);
    }
  };
  walk(card);
  return out;
}
const texts = (card: unknown): string[] => find(card, (x) => x.type === "TextBlock").map((x) => x.text);
const actions = (card: unknown) => find(card, (x) => typeof x.type === "string" && x.type.startsWith("Action."));

describe("what Teams sends", () => {
  it("is refused without a valid Bot Framework token", async () => {
    const a = activity({ text: "mine" });
    expect((await send(a, "")).status).toBe(401);
    expect((await send(a, `Bearer ${token({}, otherKey)}`)).status).toBe(401);
    expect((await send(a, `Bearer ${token({ aud: "another-bot" })}`)).status).toBe(401);
    expect((await send(a, `Bearer ${token({ iss: "https://evil.example" })}`)).status).toBe(401);
    expect((await send(a, `Bearer ${token({ exp: Math.floor(Date.now() / 1000) - 3600 })}`)).status).toBe(401);
    // The token names the service the bot answers to: an activity cannot send the answer elsewhere.
    expect((await send({ ...a, serviceUrl: "https://evil.example/" })).status).toBe(401);
    // Signed, but for a service that is not Microsoft's: the bot would not answer there.
    expect((await send({ ...a, serviceUrl: "https://evil.example/" }, `Bearer ${token({ serviceUrl: "https://evil.example/" })}`)).status).toBe(200);
    // A key endorsed for other channels only.
    expect((await send({ ...a, channelId: "webchat" })).status).toBe(401);
    expect(sent).toEqual([]);
  });
});

describe("answers", () => {
  it("go only to Microsoft's Bot Connector services", () => {
    expect(serviceOf("https://smba.trafficmanager.net/emea/")).toEqual({ host: "smba.trafficmanager.net", path: "/emea/" });
    expect(serviceOf("https://smba.infra.gov.teams.microsoft.us")).toEqual({ host: "smba.infra.gov.teams.microsoft.us", path: "/" });
    for (const bad of ["http://smba.trafficmanager.net/", "https://smba.trafficmanager.net.evil.example/", "https://evil.example/", "https://smba.trafficmanager.net:8443/", "nope"]) {
      expect(serviceOf(bad)).toBeNull();
    }
  });
});

describe("the bot", () => {
  it("in a channel, only asks to write to it in a personal chat", async () => {
    const r = await say("<at>TasksPipes</at> mine", { conversation: { id: "19:channel", conversationType: "channel", tenantId: "tenant-1" } });
    expect(texts(r.body)).toEqual(["Write to me in a personal chat: your tasks, and the link to your account, stay between us."]);
    expect(actions(r.body)).toEqual([]);
  });

  it("links the account, then creates, shows and finishes tasks", async () => {
    const first = await say("mine");
    // The answer goes to the conversation, as a reply, with the bot's own token.
    expect(first.url).toBe(`${SERVICE}v3/conversations/a%3Apersonal-chat/activities/${first.body.replyToId}`);
    expect(first.auth).toBe("Bearer connector-token");
    const link = actions(first.body).find((x) => x.type === "Action.OpenUrl");
    expect(link.url).toMatch(/\/chat\/link\?t=/);
    expect((await alice.post("/api/chat-accounts", { token: new URL(link.url).searchParams.get("t") })).body).toMatchObject({ ok: true, provider: "teams" });

    const created = await say("<p>new Plan the <b>Teams</b> rollout</p>");
    expect(texts(created.body)[0]).toMatch(/^Task TP-\d+ created\.$/);
    expect(texts(created.body)[1]).toMatch(/^\*\*\[TP-\d+\]\(http.+\?task=[0-9a-f-]+\)\*\* Plan the Teams rollout$/);
    const done = actions(created.body).find((x) => x.type === "Action.Submit");
    expect(done.data).toMatchObject({ action: "done" });

    const key = texts(created.body)[0].split(" ")[1];
    expect(texts((await say(key)).body)[0]).toBe(key);
    expect(texts((await say("mine")).body)[0]).toBe("Your tasks to do, the most urgent first:");

    // The Done button: Teams sends its data as a message.
    const finished = await say("", { value: done.data });
    expect(texts(finished.body)[0]).toMatch(/^Task TP-\d+ is done\.$/);
    expect((await alice.get(`/api/tasks/${done.data.taskId}`)).body.status).toBe("done");

  });

  it("explains its commands without a slash", async () => {
    const help = texts((await say("help")).body);
    expect(help[0]).toBe("TasksPipes commands:");
    expect(help).toContain("• mine — your tasks to do");
    expect(help.join("\n")).not.toContain("/taskspipes");
  });

  it("greets whoever installs it in a personal chat", async () => {
    const before = sent.length;
    await send(activity({ type: "conversationUpdate", membersAdded: [{ id: "28:bot" }] }));
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    expect(texts(sent[before].body)[0]).toBe("TasksPipes commands:");
  });
});

describe("the message action and link previews", () => {
  it("makes a task of a message, with a form", async () => {
    const fetchTask = await send(activity({
      type: "invoke", name: "composeExtension/fetchTask",
      value: { commandId: "createTask", messagePayload: { body: { contentType: "html", content: "<p>Call the printer vendor</p><p>About the &quot;toner&quot;</p>" } } },
    }));
    const form = fetchTask.body.task.value.card.content;
    expect(form.body[0]).toMatchObject({ type: "Input.Text", id: "title", value: "Call the printer vendor" });
    expect(form.body[1]).toMatchObject({ id: "description", value: 'About the "toner"' });
    const pipe = form.body[2];
    expect(pipe.type).toBe("Input.ChoiceSet");

    const submit = await send(activity({
      type: "invoke", name: "composeExtension/submitAction",
      value: { commandId: "createTask", data: { title: "Call the printer vendor", description: "toner", pipe: pipe.value } },
    }));
    expect(submit.body.task.value).toMatch(/^Task TP-\d+ created\.$/);
  });

  it("asks a person not linked to link the account first", async () => {
    const r = await send(activity({ type: "invoke", name: "composeExtension/fetchTask", value: {} }, "aad-stranger"));
    expect(actions(r.body.task.value.card)[0].url).toMatch(/\/chat\/link\?t=/);
  });

  it("previews links to tasks the person may see", async () => {
    const me = (await alice.get("/api/me")).body;
    const pipe = (await alice.get(`/api/spaces/${me.personalSpaceId}`)).body.pipes[0].id;
    const task = (await alice.post("/api/tasks", { title: "Previewed task", pipeId: pipe })).body.id;
    const url = `${config.appUrl}/pipes/${pipe}?task=${task}`;
    const query = (user: string) => send(activity({ type: "invoke", name: "composeExtension/queryLink", value: { url } }, user));
    const shown = (await query("aad-alice")).body.composeExtension;
    expect(shown.attachments[0].preview.content.title).toMatch(/^TP-\d+ Previewed task$/);
    expect(actions(shown.attachments[0])).toEqual([]);
    expect((await query("aad-stranger")).body.composeExtension.attachments).toEqual([]);
  });
});

describe("unlinking", () => {
  it("leaves the chat account, which the bot then asks to link again", async () => {
    expect(texts((await say("unlink")).body)).toEqual(["This chat account is no longer linked to TasksPipes."]);
    expect((await alice.get("/api/chat-accounts")).body.filter((x: { provider: string }) => x.provider === "teams")).toEqual([]);
    expect(actions((await say("mine")).body)[0].type).toBe("Action.OpenUrl");
  });
});

describe("the Teams app", () => {
  it("is described for this instance, and downloaded by administrators", async () => {
    const m = teamsManifest();
    const host = new URL(config.appUrl).host;
    expect(m).toMatchObject({ id: APP_ID, validDomains: [host], bots: [{ botId: APP_ID }] });
    expect(m.composeExtensions[0].messageHandlers[0].value.domains).toEqual([host]);
    const res = await app.inject({ method: "GET", url: "/api/admin/settings/teams-app", headers: { cookie: alice.cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/zip");
    expect(res.rawPayload.subarray(0, 2).toString()).toBe("PK");
    expect((await alice.get("/api/admin/settings")).body.chatUrls.teamsMessages).toBe(`${config.appUrl}/integrations/teams/messages`);
  });
});
