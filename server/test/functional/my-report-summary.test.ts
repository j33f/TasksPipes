/**
 * The instance's AI sums up one's daily report (POST /api/me/daily-report/summary), against a fake AI server: on
 * demand only, never with confidential pipes, and no call when there is nothing to tell; sent with the report, in the
 * person's language even without their browser.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agent, signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { loadSettings, pool } from "../../src/db.js";

let alice: Agent, pipe = "";
let server: http.Server, url = "";
const prompts: any[] = [];
const posted: any[] = [];
const summary = "You finished TP-1 and started the release notes.";
let answer = `  ${summary}\n`;
/** A whole body for the AI to answer instead, when set. */
let body: string | null = null;
/** Bodies for the next answers of the AI, one each. */
const bodies: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      // The person's URL for the report; anything else is the AI.
      if (req.url === "/report") return void (posted.push(JSON.parse(raw)), res.writeHead(200).end());
      prompts.push(JSON.parse(raw));
      res.setHeader("content-type", "application/json");
      res.end(bodies.shift() ?? body ?? JSON.stringify({ choices: [{ message: { content: answer } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  await startApp();
  alice = await signIn("alice-token");
  const me = (await alice.get("/api/me")).body;
  pipe = (await alice.post(`/api/spaces/${me.personalSpaceId}/pipes`, { name: "Summed up", kind: "dev" })).body.id;
  const secret = (await alice.post(`/api/spaces/${me.personalSpaceId}/pipes`, { name: "Garde (summary)", kind: "garde_alternee" })).body.id;
  const done = (await alice.post("/api/tasks", { title: "Write the release notes", pipeId: pipe, description: `Ship the fixes of the last bugs to production. ${"x".repeat(600)}TAIL` })).body.id;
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
    expect(system.content).toContain(`address the reader ("you")`);
    expect(system.content).toContain("Work done by the AI agent counts like the rest");
    expect(user.content).toContain("Write the release notes");
    // The start of each description, for the AI to tell what the work was about; no task ids.
    expect(user.content).toContain("Ship the fixes of the last bugs to production.");
    expect(user.content).not.toContain("TAIL");
    expect(user.content).not.toContain(`"id":`);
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

  it("heads the report sent to one's URL with the summary", async () => {
    await alice.put("/api/me/daily-report/settings", { url: url.replace(/\/v1$/, "/report"), format: "json" });
    expect((await alice.post("/api/me/daily-report/test")).body).toMatchObject({ status: 200, error: null });
    expect(posted.at(-1).summary).toBe(summary);
    expect(JSON.stringify(posted.at(-1).groups)).toContain("Write the release notes");
    // Sent without the browser at hand: in the language of the browser last seen, for someone who chose none.
    await alice.patch("/api/me", { locale: null });
    await agent(alice.cookie, "fr").get("/api/me");
    expect((await alice.post("/api/me/daily-report/test")).body).toMatchObject({ status: 200, error: null });
    expect(prompts.at(-1).messages[0].content).toContain("fr-FR");
    await alice.get("/api/me");
    // Without a word from the AI, the report goes all the same (another day's work: a summary is kept for the same one).
    await alice.post("/api/tasks", { title: "Plan the next sprint", pipeId: pipe });
    answer = "";
    expect((await alice.post("/api/me/daily-report/test")).body).toMatchObject({ status: 200, error: null });
    answer = `  ${summary}\n`;
    expect(posted.at(-1).summary).toBeNull();
    await alice.put("/api/me/daily-report/settings", { url: "" });
  });

  it("fails on an empty answer rather than saying there is nothing to tell, after asking once more", async () => {
    // A model that reasons first may spend all its tokens doing so, and answer nothing.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = prompts.length;
    answer = "\n  ";
    const res = await summarize();
    answer = `  ${summary}\n`;
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("AI answer refused"));
    warn.mockRestore();
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("The AI gave no answer: it may have run out of tokens");
    // Once more with room to reason, then no more; each answer in the log as it came.
    expect(prompts.slice(calls).map((p) => p.max_tokens)).toEqual([4000, 16000]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`max_tokens=16000 status=200 body={"choices":[{"message":{"content":"\\n "}}]}`);
  });

  it("asks a model that ran out of tokens once more, with room for its reasoning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = prompts.length;
    bodies.push(JSON.stringify({ choices: [{ message: { content: null, reasoning_content: "Let me think. ".repeat(50) }, finish_reason: "length" }] }));
    // Another day's facts, for the summary not to be the one kept.
    await alice.post("/api/tasks", { title: "Review the summary", pipeId: pipe });
    const res = await summarize();
    warn.mockRestore();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.summary).toBe(summary);
    expect(prompts.slice(calls).map((p) => p.max_tokens)).toEqual([4000, 16000]);
  });

  it("writes an answer it cannot read in the server's logs, without the key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    body = `{"choices":[{"delta":"<html>k</html>"}]}`;
    const res = await summarize();
    body = null;
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith("AI answer refused"));
    warn.mockRestore();
    expect(res.body.error).toBe("The AI's answer could not be read");
    expect(line).toContain("model=m max_tokens=4000 status=200");
    expect(line).toContain(`body={"choices":[{"delta":"<html>***</html>"}]}`);
  });
});
