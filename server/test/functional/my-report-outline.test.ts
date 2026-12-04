/**
 * The personal daily report published to Outline (my-report-outline.ts): with one's own Outline account, in a
 * collection or under a document, year › quarter › day, one document per person or one shared per day.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { config } from "../../src/config.js";
import { pool } from "../../src/db.js";
import { runMyOutlineReports } from "../../src/my-report-outline.js";
import { overrideSetting } from "../../src/settings-store.js";
import { addDays, dailyPeriod, localDay } from "../../src/time.js";

let app: FastifyInstance, alice: Agent, bob: Agent, carol: Agent;
// The report day whose period holds "now" (tests use UTC and 18:00).
const now = new Date();
const today = localDay(now, "UTC");
const day = now >= dailyPeriod(today, 18, "UTC").end ? addDays(today, 1) : today;
const after = new Date(dailyPeriod(day, 18, "UTC").end.getTime() + 60_000);
const quarter = `Q${Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1}`;

interface Doc { id: string; title: string; text: string; parentDocumentId: string | null; createdBy: string }

/** Calls the fake Outline. */
async function outline<T>(method: string, body: object): Promise<T> {
  const res = await fetch(`${config.outlineApiUrl}/api/${method}`, {
    method: "POST", headers: { Authorization: "Bearer alice-token", "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return ((await res.json()) as { data: T }).data;
}
const child = async (where: object, title: string) =>
  (await outline<Doc[]>("documents.list", { ...where, limit: 100 })).find((d) => d.title === title);
/** The document at the end of a path of titles, from a place. */
async function at(where: object, ...titles: string[]): Promise<Doc | undefined> {
  let doc: Doc | undefined;
  for (const title of titles) {
    doc = await child(doc ? { parentDocumentId: doc.id } : where, title);
    if (!doc) return undefined;
  }
  return doc && outline<Doc>("documents.info", { id: doc.id });
}
const root = { collectionId: "col-1", parentDocumentId: null };
const settings = "/api/me/daily-report/outline";

beforeAll(async () => {
  app = await startApp();
  alice = await signIn("alice-token");
  bob = await signIn("bob-token");
  carol = await signIn("carol-token");
  const me = (await alice.get("/api/me")).body;
  const bobId = (await bob.get("/api/me")).body.user.id;
  const team = (await alice.post("/api/spaces", { name: "Ops (Outline report)", members: [{ userId: bobId }] })).body.id;
  const pipe = (await alice.post(`/api/spaces/${team}/pipes`, { name: "Runbook (Outline)", kind: "dev" })).body.id;
  const secret = (await alice.post(`/api/spaces/${me.personalSpaceId}/pipes`, { name: "Garde (Outline report)", kind: "garde_alternee" })).body.id;
  const done = (await alice.post("/api/tasks", { title: "Rotate *the* keys", pipeId: pipe })).body.id;
  expect((await alice.patch(`/api/tasks/${done}`, { stage: "termine" })).status).toBe(200);
  await alice.post("/api/tasks", { title: "Swap the weekend", pipeId: secret, taskType: "echange_garde" });
  await bob.post("/api/tasks", { title: "Patch the proxy", pipeId: pipe });
  const carolSpace = (await carol.get("/api/me")).body.personalSpaceId;
  const moving = (await carol.post(`/api/spaces/${carolSpace}/pipes`, { name: "Moving", kind: "general" })).body.id;
  await carol.post("/api/tasks", { title: "Book the van", pipeId: moving });
});
afterAll(stopApp);

describe("The personal daily report in Outline", () => {
  it("is set up with one's own account and a place Outline knows", async () => {
    expect((await alice.get(settings)).body).toBeNull();
    expect((await alice.put(settings, { place: "col-1" })).body.error).toBe("An Outline API key is required");
    expect((await alice.put(settings, { apiKey: "alice-token" })).body.error).toBe("Give the address of an Outline collection or document");
    expect((await alice.put(settings, { apiKey: "alice-token", place: "x; drop" })).body.error).toBe("Give the address of an Outline collection or document");
    expect((await alice.put(settings, { apiKey: "wrong", place: "col-1" })).body.error).toMatch(/^Outline refused this key or this place/);
    expect((await alice.put(settings, { apiKey: "alice-token", place: "https://outline.test/doc/nope-404" })).body.error)
      .toMatch(/^Outline refused this key or this place/);
    expect((await alice.put(settings, { apiKey: "alice-token", place: "col-1", mode: "weekly" })).body.error)
      .toBe("Choose one document per person or one per day");
    const res = await alice.put(settings, { apiKey: "alice-token", place: "https://outline.test/collection/general-xyz789", mode: "day" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mode: "day", placeKind: "collection", placeTitle: "Général", outlineUser: "Alice Martin", connection: "key", lastError: null });
    // The key is never given back, and is stored encrypted.
    expect(JSON.stringify(res.body)).not.toContain("alice-token");
    // By id: the same person may exist twice, signed in from two Outline instances by other test files.
    const stored = await pool.query(`SELECT api_key FROM user_outline_reports WHERE user_id = $1`, [(await alice.get("/api/me")).body.user.id]);
    expect(stored.rows[0].api_key).not.toContain("alice-token");
    expect((await bob.put(settings, { apiKey: "bob-token", place: "col-1", mode: "day" })).body.placeKind).toBe("collection");
    // Under a document, one document per person (the default).
    expect((await carol.put(settings, { apiKey: "carol-token", place: "https://outline.test/doc/guide-onboarding-def456" })).body)
      .toMatchObject({ mode: "person", placeKind: "document", placeTitle: "Guide d'onboarding" });
  });

  it("writes the people of a shared place in one document of the day, by year and quarter", async () => {
    expect(await runMyOutlineReports(after)).toEqual({ published: 3, failed: [] });
    const doc = (await at(root, day.slice(0, 4), quarter, day))!;
    expect(doc.text.match(/^# Activity report of /gm)).toHaveLength(1);
    expect(doc.text).toContain("## Alice Martin");
    expect(doc.text).toContain("## Bob Durand");
    expect(doc.text).toContain("### Ops \\(Outline report\\) › Runbook \\(Outline\\)");
    expect(doc.text).toMatch(/- \[TP-\d+\]\(http.*\/\?task=[\w-]+\) Rotate \\\*the\\\* keys/);
    expect(doc.text).toContain("Patch the proxy");
    // Confidential pipes are not told, not even counted.
    expect(doc.text).not.toContain("Swap the weekend");
    expect(doc.text).not.toContain("Garde");
    expect(doc.text).not.toContain("of confidential pipes");
    expect((await alice.get(settings)).body.lastExportUrl).toMatch(/\/doc\/new-\d+$/);
  });

  it("gives each person their own document when asked, written as them", async () => {
    const doc = (await at({ parentDocumentId: "doc-2" }, day.slice(0, 4), quarter, `${day}-carol-petit`))!;
    expect(doc.createdBy).toBe("Carol Petit");
    expect(doc.text).toMatch(/^# Activity report of .*\n\n## Carol Petit\n/);
    expect(doc.text).toContain("Book the van");
  });

  it("goes out once a day", async () => {
    expect((await runMyOutlineReports(after)).published).toBe(0);
    const doc = (await at(root, day.slice(0, 4), quarter, day))!;
    expect(doc.text.match(/## Alice Martin/g)).toHaveLength(1);
  });

  it("stops when Outline refuses the account, until one is given again", async () => {
    expect((await carol.put(settings, { apiKey: "ivan-token" })).body.outlineUser).toBe("Ivan Blanc");
    await fetch(`${config.outlineApiUrl}/test/revoke`, { method: "POST", body: JSON.stringify({ token: "ivan-token" }) });
    // Carol does something the next day.
    const next = addDays(day, 1);
    const end = dailyPeriod(next, 18, "UTC").end;
    await pool.query(
      `UPDATE task_events SET created_at = $1 WHERE actor_id = $2`,
      [new Date(end.getTime() - 3600_000), (await carol.get("/api/me")).body.user.id]
    );
    const run = await runMyOutlineReports(new Date(end.getTime() + 60_000));
    expect(run.failed.map((f) => f.message)).toEqual([expect.stringMatching(/Authentication required/)]);
    expect((await carol.get(settings)).body).toMatchObject({ keyRefused: true, lastError: expect.any(String) });
    expect((await carol.put(settings, { apiKey: "carol-token" })).body).toMatchObject({ keyRefused: false, lastError: null, outlineUser: "Carol Petit" });
  });

  it("can use one's Outline account connected with OAuth", async () => {
    overrideSetting("outline.oauthClientId", "tasks-pipes");
    overrideSetting("outline.oauthClientSecret", "secret");
    try {
      const start = await app.inject({
        method: "POST", url: "/api/me/daily-report/outline/connect",
        headers: { cookie: carol.cookie, "content-type": "application/json" }, payload: JSON.stringify({ place: "col-1", mode: "day" }),
      });
      const state = new URL(start.json().url).searchParams.get("state");
      const flow = start.cookies.find((c) => c.name === "tp_oauth_state")!;
      // Outline sends the person back (the mock takes the connected person's token as code).
      const back = await app.inject({
        method: "GET", url: `/auth/outline/callback?code=gina-token&state=${state}`, headers: { cookie: `${carol.cookie}; tp_oauth_state=${flow.value}` },
      });
      expect(back.headers.location).toBe("/?settings=&my_report_outline=connected");
      expect((await carol.get(settings)).body).toMatchObject({ connection: "oauth", outlineUser: "Gina Roux", mode: "day", placeKind: "collection" });
    } finally {
      overrideSetting("outline.oauthClientId", undefined);
      overrideSetting("outline.oauthClientSecret", undefined);
    }
  });

  it("is stopped by the person", async () => {
    expect((await bob.del(settings)).status).toBe(200);
    expect((await bob.get(settings)).body).toBeNull();
  });
});
