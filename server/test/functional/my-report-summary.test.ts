/**
 * The instance's AI sums up one's daily report (POST /api/me/daily-report/summary), against a fake AI server: on
 * demand only, never with confidential pipes, and no call when there is nothing to tell.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { loadSettings, pool } from "../../src/db.js";

let alice: Agent;
let server: http.Server, url = "";
const prompts: any[] = [];
const summary = "You finished TP-1 and started the release notes.";
let answer = `  ${summary}\n`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      prompts.push(JSON.parse(raw));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  await startApp();
  alice = await signIn("alice-token");
  const me = (await alice.get("/api/me")).body;
  const pipe = (await alice.post(`/api/spaces/${me.personalSpaceId}/pipes`, { name: "Summed up", kind: "dev" })).body.id;
  const secret = (await alice.post(`/api/spaces/${me.personalSpaceId}/pipes`, { name: "Garde (summary)", kind: "garde_alternee" })).body.id;
  const done = (await alice.post("/api/tasks", { title: "Write the release notes", pipeId: pipe })).body.id;
  await alice.patch(`/api/tasks/${done}`, { stage: "termine" });
  await alice.post("/api/tasks", { title: "Swap the holidays", pipeId: secret, taskType: "echange_garde" });
});
afterAll(async () => {
  await pool.query(`DELETE FROM instance_settings WHERE key LIKE 'ai.%'`);
  await loadSettings();
  await stopApp();
  server.close();
});

const summarize = (date?: string, who: Agent = alice) => who.post("/api/me/daily-report/summary", date ? { date } : {});

describe("the summary of one's daily report", () => {
  it("needs an AI set up on the instance", async () => {
    expect((await summarize()).body.error).toBe("No AI assistant is set up on this instance");
    const res = await alice.put("/api/admin/settings", {
      settings: { "ai.provider": "other", "ai.url": url, "ai.api": "openai", "ai.apiKey": "k", "ai.model": "m", "ai.allowPrivate": true },
    });
    expect(res.status).toBe(200);
  });

  it("asks the AI about the day, without the confidential pipes, in the person's language", async () => {
    const fr = await signIn("alice-token", "fr");
    const res = await summarize(undefined, fr);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), summary });
    const sent = prompts.at(-1);
    expect(sent.model).toBe("m");
    expect(sent.max_tokens).toBe(4000);
    const [system, user] = sent.messages;
    expect(system.content).toContain("fr-FR");
    expect(user.content).toContain("Write the release notes");
    expect(user.content).toContain(`"day":"${res.body.day}"`);
    expect(user.content).not.toContain("Swap the holidays");
    expect(user.content).not.toContain("Garde");
  });

  it("calls no AI for a day with nothing to tell, and takes the day in progress for a wrong day", async () => {
    const calls = prompts.length;
    expect((await summarize("2001-01-01")).body).toEqual({ day: "2001-01-01", summary: null });
    expect(prompts.length).toBe(calls);
    // A day that is not one: the day in progress, as for the report itself.
    expect((await summarize("someday")).body.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("fails on an empty answer rather than saying there is nothing to tell", async () => {
    // A model that reasons first may spend all its tokens doing so, and answer nothing.
    answer = "\n  ";
    const res = await summarize();
    answer = `  ${summary}\n`;
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("The AI gave no answer: it may have run out of tokens");
  });
});
