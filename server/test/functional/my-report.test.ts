/**
 * The personal daily report (my-report.ts): what one person did, themselves or through their AI agent over MCP,
 * grouped by space and pipe, read in the app, and sent by e-mail and/or to a URL of theirs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { overrideSetting } from "../../src/settings-store.js";
import { runMyReports } from "../../src/my-report.js";
import { signature } from "../../src/webhooks.js";
import { addDays, dailyPeriod, localDay } from "../../src/time.js";

let app: FastifyInstance, alice: Agent, bob: Agent, agentToken: string;
let team: string, pipe: string, secretPipe: string;
let server: http.Server, url: string;
const received: { headers: http.IncomingHttpHeaders; body: string; json: any }[] = [];

// The report day whose period holds "now" (tests use UTC and 18:00).
const now = new Date();
const today = localDay(now, "UTC");
const day = now >= dailyPeriod(today, 18, "UTC").end ? addDays(today, 1) : today;

/** Calls an MCP tool as Alice's AI agent and returns its parsed result. */
async function tool(name: string, args: object) {
  const res = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      authorization: `Bearer ${agentToken}`, "content-type": "application/json",
      accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18",
    },
    payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = String(res.headers["content-type"]).startsWith("text/event-stream")
    ? (res.body.split("\n").filter((l) => l.startsWith("data:")).at(-1) ?? "").slice(5)
    : res.body;
  return JSON.parse(JSON.parse(text).result.content[0].text);
}

beforeAll(async () => {
  app = await startApp();
  overrideSetting("mcp.enabled", true);
  alice = await signIn("alice-token");
  bob = await signIn("bob-token");
  const me = (await alice.get("/api/me")).body;
  const bobId = (await bob.get("/api/me")).body.user.id;
  team = (await alice.post("/api/spaces", { name: "Ops (my report)", members: [{ userId: bobId }] })).body.id;
  pipe = (await alice.post(`/api/spaces/${team}/pipes`, { name: "Runbook", kind: "dev" })).body.id;
  secretPipe = (await alice.post(`/api/spaces/${me.personalSpaceId}/pipes`, { name: "Garde (my report)", kind: "garde_alternee" })).body.id;
  agentToken = (await alice.post("/api/me/tokens", { name: "Claude", kind: "agent", scopes: ["tasks:write"], days: 30 })).body.token;

  // By hand: a task made and finished; through the agent: a task made and started.
  const byHand = (await alice.post("/api/tasks", { title: "Rotate the keys", pipeId: pipe })).body.id;
  expect((await alice.patch(`/api/tasks/${byHand}`, { stage: "termine" })).status).toBe(200);
  const byAgent = (await tool("create_task", { pipeId: pipe, title: "Draft the postmortem" })).id;
  await tool("update_task", { taskId: byAgent, stage: "en_cours" });
  await alice.post("/api/tasks", { title: "Swap the weekend", pipeId: secretPipe, taskType: "echange_garde" });

  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ headers: req.headers, body, json: JSON.parse(body) });
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/report`;
});

afterAll(async () => {
  overrideSetting("mcp.enabled", undefined);
  server.close();
  await stopApp();
});

const groupOf = (r: any, pipeName: string) => r.groups.find((g: any) => g.pipe?.name === pipeName);
const titles = (list: { title: string; viaAgent: boolean }[]) => list.map((t) => `${t.title}${t.viaAgent ? " (AI)" : ""}`);

describe("the personal daily report", () => {
  it("groups what one did by space and pipe, and tells what the AI agent did", async () => {
    const r = (await alice.get(`/api/me/daily-report?date=${day}`)).body;
    expect(r).toMatchObject({ day, hour: 18, timezone: "UTC" });
    const g = groupOf(r, "Runbook");
    expect(g.space).toMatchObject({ id: team, name: "Ops (my report)", kind: "team", mine: false });
    expect(titles(g.sections.created)).toEqual(expect.arrayContaining(["Rotate the keys", "Draft the postmortem (AI)"]));
    expect(titles(g.sections.done)).toContain("Rotate the keys");
    // Column names in the person's language, not their ids.
    expect(g.sections.done.find((t: { title: string }) => t.title === "Rotate the keys").stage).not.toBe("termine");
    expect(titles(g.sections.started)).toContain("Draft the postmortem (AI)");
    expect(titles(g.sections.inProgress)).toContain("Draft the postmortem (AI)");
    expect(r.counts.agent).toBeGreaterThanOrEqual(2);
    expect(r.counts.self).toBeGreaterThanOrEqual(2);
    // Their own space comes first; a confidential pipe is marked.
    expect(r.groups[0].space.mine).toBe(true);
    expect(groupOf(r, "Garde (my report)")).toMatchObject({ confidential: true });
  });

  it("shows the day in progress by default", async () => {
    const r = (await alice.get("/api/me/daily-report")).body;
    expect(r.day).toBe(day);
    expect(groupOf(r, "Runbook")).toBeTruthy();
  });

  it("holds only what the person did", async () => {
    const r = (await bob.get(`/api/me/daily-report?date=${day}`)).body;
    expect(groupOf(r, "Runbook")).toBeUndefined();
  });

  it("takes a URL of one's own, with its secret, and refuses unsafe ones", async () => {
    expect((await alice.put("/api/me/daily-report/settings", { url: "ftp://example.com/x" })).status).toBe(400);
    expect((await alice.post("/api/me/daily-report/test")).status).toBe(400);
    const s = (await alice.put("/api/me/daily-report/settings", { url, format: "json", email: true })).body;
    expect(s).toMatchObject({ url, format: "json", email: true });
    expect(s.secret).toMatch(/^[0-9a-f]{48}$/);
    // The secret stays while the URL does, and changes on demand.
    expect((await alice.put("/api/me/daily-report/settings", { format: "json" })).body.secret).toBe(s.secret);
    expect((await alice.put("/api/me/daily-report/settings", { newSecret: true })).body.secret).not.toBe(s.secret);
    expect((await alice.put("/api/me/daily-report/settings", { format: "smoke" })).status).toBe(400);
  });

  it("is POSTed signed to the URL, confidential pipes reduced to a count", async () => {
    received.length = 0;
    const { secret: key } = (await alice.get("/api/me/daily-report/settings")).body;
    expect((await alice.post("/api/me/daily-report/test")).body).toMatchObject({ status: 200, error: null, day });
    expect(received).toHaveLength(1);
    const [got] = received;
    expect(got.headers["x-taskspipes-event"]).toBe("report.daily");
    const ts = Number(got.headers["x-taskspipes-timestamp"]);
    expect(got.headers["x-taskspipes-signature"]).toBe(signature(key, ts, got.body));
    expect(got.json.event).toBe("report.daily");
    expect(got.body).toContain("Draft the postmortem");
    expect(got.body).not.toContain("Swap the weekend");
    expect(got.json.confidentialTasks).toBeGreaterThanOrEqual(1);
    // The outcome shows in the settings.
    expect((await alice.get("/api/me/daily-report/settings")).body.last).toMatchObject({ status: 200, error: null });
  });

  it("speaks the chat's language when the URL is a channel", async () => {
    received.length = 0;
    await alice.put("/api/me/daily-report/settings", { format: "slack" });
    await alice.post("/api/me/daily-report/test");
    expect(received[0].json.text).toMatch(/^\*Your day — /);
  });

  it("goes out once a day, by e-mail and to the URL, to those who did something", async () => {
    received.length = 0;
    await alice.put("/api/me/daily-report/settings", { format: "json" });
    const mails: { to: string; subject: string; html: string }[] = [];
    const send = async (_l: string, to: string, subject: string, html: string) => void mails.push({ to, subject, html });
    const after = new Date(dailyPeriod(day, 18, "UTC").end.getTime() + 60_000);
    expect(await runMyReports(after, send, true)).toBeGreaterThanOrEqual(2);
    const mine = mails.find((m) => m.subject === `Your day — ${day}`)!;
    expect(mine.html).toContain("Draft the postmortem");
    expect(mine.html).toContain("via AI");
    expect(mine.html).toContain("Ops (my report) › Runbook");
    // Sent to the URL too: the confidential pipe's task is only counted.
    const posted = received.find((r) => r.json.day === day)!;
    expect(posted.body).toContain("Draft the postmortem");
    expect(posted.body).not.toContain("Swap the weekend");
    expect(posted.json.confidentialTasks).toBeGreaterThanOrEqual(1);
    // Once only.
    expect(await runMyReports(after, send, true)).toBe(0);
  });

  it("stops going to the URL once it is cleared", async () => {
    const s = (await alice.put("/api/me/daily-report/settings", { url: "", email: false })).body;
    expect(s).toMatchObject({ url: null, secret: null, email: false, last: null });
  });
});
