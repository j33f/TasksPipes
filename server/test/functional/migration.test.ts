import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { pool } from "../../src/db.js";
import { migrationTransport } from "../../src/migrate-http.js";
import { overrideSetting } from "../../src/settings-store.js";

let app: Awaited<ReturnType<typeof startApp>>;
let alice: Agent, bob: Agent, carol: Agent;
let team: string, bobId: string;

const realFetch = migrationTransport.fetch;

/** A Trello board as exported: three open lists, one closed, cards with what a migration keeps. */
const board = (id = "board00000001") => ({
  id,
  name: "Website",
  desc: "",
  lists: [
    { id: "l1", name: "To Do", pos: 1 },
    { id: "l2", name: "Doing", pos: 2 },
    { id: "l3", name: "Done", pos: 3 },
    { id: "l4", name: "Old", pos: 4, closed: true },
  ],
  members: [{ id: "m1", fullName: "Bob Durand" }, { id: "m2", fullName: "Zoe Unknown" }],
  labels: [{ id: "lb1", name: "Urgent", color: "red" }],
  customFields: [{ id: "cf1", name: "Size", type: "list", options: [{ id: "o1", value: { text: "S" } }, { id: "o2", value: { text: "L" } }] }],
  cards: [
    {
      id: "c1", name: "Write the home page", desc: "Hero and footer", idList: "l1", pos: 1, due: "2026-03-01T10:00:00.000Z",
      idMembers: ["m1"], idLabels: ["lb1"],
      customFieldItems: [{ idCustomField: "cf1", idValue: "o2" }],
      attachments: [{ id: "a0000001", name: "mockup.png", url: "https://trello.com/1/cards/card0000001/attachments/att000000001/download/mockup.png", bytes: 4, isUpload: true }],
    },
    { id: "c2", name: "Pick a font", idList: "l2", pos: 1, idMembers: ["m2"] },
    { id: "c3", name: "Buy the domain", idList: "l3", pos: 1 },
    { id: "c4", name: "Archived card", idList: "l1", pos: 2, closed: true },
    { id: "c5", name: "In a closed list", idList: "l4", pos: 1 },
  ],
  checklists: [{ id: "k1", idCard: "c1", checkItems: [{ name: "Draft", state: "complete", pos: 1 }, { name: "Review", state: "incomplete", pos: 2 }] }],
  actions: [{ id: "act000000001", type: "commentCard", date: "2026-01-15T09:00:00.000Z", data: { text: "Looks good", card: { id: "c1" } }, memberCreator: { fullName: "Bob Durand" } }],
});

const file = (name: string, content: string | Buffer) => ({ name, content: Buffer.from(content).toString("base64") });

/** Waits for a migration to leave its running (or loading) state. */
async function settled(a: Agent, id: string) {
  for (let i = 0; i < 200; i++) {
    const m = (await a.get(`/api/migrations/${id}`)).body;
    if (!["running", "loading"].includes(m.status)) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("migration still running");
}

const tasksOf = async (pipe: string) => (await pool.query(`SELECT * FROM tasks WHERE pipe_id = $1 ORDER BY created_at`, [pipe])).rows;

beforeAll(async () => {
  app = await startApp();
  alice = await signIn("alice-token");
  bob = await signIn("bob-token");
  carol = await signIn("carol-token");
  bobId = (await bob.get("/api/me")).body.user.id;
  team = (await alice.post("/api/spaces", { name: "Migrated team", members: [{ userId: bobId }] })).body.id;
});
afterAll(async () => {
  migrationTransport.fetch = realFetch;
  await stopApp();
});

describe("migration from other tools", () => {
  it("offers the tools, with what each needs", async () => {
    const tools = (await alice.get("/api/migrations/tools")).body;
    const trello = tools.find((t: { id: string }) => t.id === "trello");
    expect(trello.file.extensions).toEqual([".json"]);
    expect(trello.api.credentials.map((c: { id: string; secret: boolean }) => [c.id, c.secret])).toEqual([["key", false], ["token", true]]);
    expect(tools.find((t: { id: string }) => t.id === "spreadsheet").file.extensions).toContain(".xlsx");
  });

  let trelloPipe: string;

  it("migrates a Trello export into a new pipe copying its lists", async () => {
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "trello", file: file("board.json", JSON.stringify(board())) })).body;
    expect(m.status).toBe("ready");
    const p = m.plan.projects[0];
    expect(p).toMatchObject({ name: "Website", tasks: 3, comments: 1, attachments: 1, pipe: "new", kind: "mirror", mirror: true });
    expect(p.columns.map((c: { status: string }) => c.status)).toEqual(["To Do", "Doing", "Done"]);
    expect(p.fields).toEqual([expect.objectContaining({ name: "Size", type: "select", target: "new", count: 1 })]);
    // Bob is found by his name; Zoe is no one here.
    expect(m.plan.people.find((x: { name: string }) => x.name === "Bob Durand").match).toBe(bobId);
    expect(m.plan.people.find((x: { name: string }) => x.name === "Zoe Unknown").match).toBe("none");

    expect((await alice.post(`/api/migrations/${m.id}/start`, {})).status).toBe(200);
    const finished = await settled(alice, m.id);
    expect(finished.error ?? finished.report).toEqual([]);
    expect(finished).toMatchObject({ status: "done", total: 3, created: 3, skipped: 0, failed: 0 });

    trelloPipe = (await pool.query(`SELECT target_id FROM migration_ids WHERE space_id = $1 AND kind = 'project'`, [team])).rows[0].target_id;
    const pipe = (await alice.get(`/api/pipes/${trelloPipe}`)).body;
    expect(pipe.name).toBe("Website");
    const type = (await alice.get("/api/catalog")).body.pipeTypes.find((t: { id: string }) => t.id === pipe.kind);
    expect(type.columns.map((c: { label: string; status: string }) => [c.label, c.status])).toEqual([["To Do", "ready"], ["Doing", "ongoing"], ["Done", "done"]]);

    const tasks = await tasksOf(trelloPipe);
    expect(tasks.map((t) => t.title)).toEqual(["Write the home page", "Pick a font", "Buy the domain"]);
    const home = tasks[0];
    expect(home.due_date).toBe("2026-03-01");
    expect(home.assignee_id).toBe(bobId);
    expect(Object.values(home.fields)).toEqual(["L"]);
    // Without the API, a file Trello stores is linked.
    expect(home.description).toContain("[mockup.png](https://trello.com/1/cards/card0000001/attachments/att000000001/download/mockup.png)");
    const items = (await pool.query(`SELECT text, done FROM task_items WHERE task_id = $1 ORDER BY position`, [home.id])).rows;
    expect(items).toEqual([{ text: "Draft", done: true }, { text: "Review", done: false }]);
    const labels = (await pool.query(`SELECT l.name FROM task_labels tl JOIN space_labels l ON l.id = tl.label_id WHERE tl.task_id = $1`, [home.id])).rows;
    expect(labels).toEqual([{ name: "Urgent" }]);
    const comments = (await pool.query(`SELECT comment FROM task_events WHERE task_id = $1 AND type = 'comment'`, [home.id])).rows;
    expect(comments).toEqual([{ comment: "Bob Durand on Trello, 2026-01-15:\n\nLooks good" }]);
    // Zoe's card stays unassigned, saying who had it.
    expect(tasks[1].assignee_id).toBeNull();
    expect(tasks[1].description).toContain("Assigned to Zoe Unknown in Trello");
    expect(tasks[2].status).toBe("done");
  });

  it("adds nothing when the same board is migrated again", async () => {
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "trello", file: file("board.json", JSON.stringify(board())) })).body;
    // The pipe made the first time is proposed.
    expect(m.plan.projects[0].pipe).toBe(trelloPipe);
    await alice.post(`/api/migrations/${m.id}/start`, {});
    expect(await settled(alice, m.id)).toMatchObject({ status: "done", created: 0, skipped: 3 });
    expect(await tasksOf(trelloPipe)).toHaveLength(3);
  });

  it("maps a spreadsheet to an existing pipe type, its statuses to columns", async () => {
    const csv = [
      "Title,Status,Assignee,Due date,Priority,Story points,Labels,Budget",
      "Plan the launch,In progress,bob@example.com,15/04/2026,High,5,Marketing; Q2,1200",
      "Write the press release,Waiting,carol@example.com,,Low,,,",
      "Ship it,Done,,,,,,",
    ].join("\n");
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "spreadsheet", file: file("launch.csv", csv) })).body;
    const p = m.plan.projects[0];
    expect(p.name).toBe("launch");
    expect(p.fields).toEqual([expect.objectContaining({ name: "Budget", type: "number" })]);
    const planned = (await alice.post(`/api/migrations/${m.id}/plan`, { choices: { projects: [{ id: p.id, kind: "general", name: "Launch" }], people: {} } })).body;
    const q = planned.plan.projects[0];
    expect(q).toMatchObject({ kind: "general", mirror: false, pipeName: "Launch" });
    expect(q.columns.map((c: { status: string; column: string }) => [c.status, c.column])).toEqual([["In progress", "ongoing"], ["Waiting", "blocked"], ["Done", "done"]]);
    expect(q.fields[0].target).toBe("description");

    await alice.post(`/api/migrations/${m.id}/start`, {});
    expect(await settled(alice, m.id)).toMatchObject({ status: "done", created: 3 });
    const pipe = (await pool.query(`SELECT id, kind FROM pipes WHERE space_id = $1 AND name = 'Launch'`, [team])).rows[0];
    expect(pipe.kind).toBe("general");
    const [plan, release] = await tasksOf(pipe.id);
    expect(plan).toMatchObject({ stage: "ongoing", status: "ongoing", priority: 2, points: 5, assignee_id: bobId });
    expect(plan.due_date).toBe("2026-04-15");
    expect(plan.description).toContain("**Budget:** 1200");
    // Carol is not in the team: her task waits unassigned.
    expect(release).toMatchObject({ stage: "blocked", assignee_id: null, priority: 4 });
    expect(release.description).toContain("Assigned to carol in CSV / Excel");
  });

  it("reads a Trello account through its API, without keeping the token", async () => {
    const calls: string[] = [];
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      calls.push(url);
      const u = new URL(url);
      if (u.pathname === "/1/members/me/boards") {
        if (u.searchParams.get("token") !== "tok3nSecretValue1234") return new Response("no", { status: 401 });
        return Response.json([{ id: "apiboard0001", name: "Roadmap" }]);
      }
      // Its own cards (the file's are in the team already).
      if (u.pathname === "/1/boards/apiboard0001") return Response.json({ ...JSON.parse(JSON.stringify(board("apiboard0001")).replace(/"c(\d)"/g, '"x$1"')), name: "Roadmap" });
      if (u.pathname.startsWith("/1/cards/card0000001/attachments/att000000001/download/")) {
        if (!String((init.headers as Record<string, string>).authorization).includes('oauth_token="tok3nSecretValue1234"')) return new Response("no", { status: 401 });
        return new Response(Buffer.from("PNG!"), { headers: { "content-type": "image/png" } });
      }
      return new Response("not found", { status: 404 });
    };
    const wrong = await alice.post(`/api/spaces/${team}/migrations`, { tool: "trello", credentials: { key: "k3yValue12345678", token: "wrongTokenValue12345" } });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toContain("refused the connection");

    const credentials = { key: "k3yValue12345678", token: "tok3nSecretValue1234" };
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "trello", credentials })).body;
    expect(m).toMatchObject({ status: "choosing", via: "api", projects: [{ id: "apiboard0001", name: "Roadmap" }], plan: null });
    expect((await alice.post(`/api/migrations/${m.id}/load`, { projects: ["apiboard0001"], credentials })).status).toBe(200);
    const read = await settled(alice, m.id);
    expect(read.status).toBe("ready");
    expect(read.plan.projects[0]).toMatchObject({ name: "Roadmap", tasks: 3, pipe: "new" });

    await alice.post(`/api/migrations/${m.id}/start`, { credentials });
    expect(await settled(alice, m.id)).toMatchObject({ status: "done", created: 3 });
    const pipe = (await pool.query(`SELECT id FROM pipes WHERE space_id = $1 AND name = 'Roadmap'`, [team])).rows[0].id;
    const home = (await tasksOf(pipe))[0];
    const files = (await pool.query(`SELECT name, mime, field, convert_from(content, 'UTF8') AS text FROM task_files WHERE task_id = $1`, [home.id])).rows;
    expect(files).toEqual([{ name: "mockup.png", mime: "image/png", field: "attachments", text: "PNG!" }]);
    expect(home.description).not.toContain("mockup.png");
    // Only Trello's API was called, and the token is nowhere in the database.
    expect(calls.every((c) => c.startsWith("https://api.trello.com/"))).toBe(true);
    const stored = await pool.query(`SELECT count(*)::int AS n FROM migrations WHERE row_to_json(migrations)::text LIKE '%tok3nSecretValue1234%'`);
    expect(stored.rows[0].n).toBe(0);
    migrationTransport.fetch = realFetch;
  });

  const credentials = { site: "acme.atlassian.net", email: "alice@example.com", token: "jiraSecretToken99", jql: "" };
  const doc = (t: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
  const sprint = (id: number, state: string, start: string, end: string) => ({ id, name: `Sprint ${id}`, state, startDate: `${start}T08:00:00.000Z`, endDate: `${end}T08:00:00.000Z` });
  const S1 = sprint(1, "closed", "2026-01-05", "2026-01-16");
  const S2 = sprint(2, "active", "2026-01-19", "2026-01-30");
  const issue = (n: number, type: string, status: [string, string], fields: object = {}) => ({
    key: `ACME-${n}`, fields: { summary: `Issue ${n}`, issuetype: { name: type }, status: { name: status[0], statusCategory: { key: status[1] } }, ...fields },
  });
  const TODO: [string, string] = ["To Do", "new"];
  const DONE: [string, string] = ["Done", "done"];

  /** A Jira Cloud site: two pages of issues, comments and a file apart. */
  function jiraSite(calls: string[]) {
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      calls.push(url);
      const u = new URL(url);
      const expected = `Basic ${Buffer.from(`${credentials.email}:${credentials.token}`).toString("base64")}`;
      if ((init.headers as Record<string, string>).authorization !== expected) return new Response("", { status: 401 });
      const path = u.pathname.replace("/rest/api/3", "");
      if (path === "/myself") return Response.json({ accountId: "x" });
      if (path === "/project/search") return Response.json({ isLast: true, values: [{ key: "ACME", name: "Acme" }] });
      if (path === "/project/ACME") return Response.json({ key: "ACME", name: "Acme" });
      if (path === "/project/ACME/statuses") return Response.json([{ name: "Story", statuses: [["Done", "done"], ["To Do", "new"], ["In QA", "indeterminate"]].map(([name, key]) => ({ name, statusCategory: { key } })) }]);
      if (path === "/field") return Response.json([
        { id: "customfield_10020", name: "Sprint", schema: { type: "array", custom: "com.pyxis.greenhopper.jira:gh-sprint" } },
        { id: "customfield_10016", name: "Story point estimate", schema: { type: "number", custom: "com.pyxis.greenhopper.jira:jsw-story-points" } },
      ]);
      if (path === "/search/jql" && !u.searchParams.get("nextPageToken")) return Response.json({
        nextPageToken: "p2",
        issues: [
          issue(1, "Epic", TODO),
          issue(2, "Story", DONE, { parent: { key: "ACME-1", fields: { summary: "Issue 1" } }, customfield_10020: [S1], customfield_10016: 5, assignee: { accountId: "b", displayName: "Bob Durand" } }),
          issue(3, "Bug", ["In QA", "indeterminate"], {
            customfield_10020: [S1, S2], customfield_10016: 3, timeoriginalestimate: 7200, description: doc("It breaks"),
            issuelinks: [{ type: { name: "Blocks" }, inwardIssue: { key: "ACME-5" } }],
            comment: { total: 2, comments: [] },
            attachment: [{ filename: "log.txt", size: 3, content: "https://acme.atlassian.net/rest/api/3/attachment/content/77" }],
          }),
        ],
      });
      if (path === "/search/jql") return Response.json({ issues: [issue(4, "Sub-task", DONE, { issuetype: { name: "Sub-task", subtask: true }, parent: { key: "ACME-3" } }), issue(5, "Story", TODO)] });
      if (path === "/issue/ACME-3/comment") return Response.json({ total: 2, comments: ["One", "Two"].map((t) => ({ author: { displayName: "Ana" }, created: "2026-01-20T10:00:00.000+0000", body: doc(t) })) });
      if (path === "/attachment/content/77") return new Response("log", { headers: { "content-type": "text/plain" } });
      return new Response("", { status: 404 });
    };
  }

  async function migrateJira(choices?: object) {
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "jira", credentials })).body;
    expect(m.projects).toEqual([{ id: "ACME", name: "Acme (ACME)" }]);
    await alice.post(`/api/migrations/${m.id}/load`, { projects: ["ACME"], credentials });
    const read = await settled(alice, m.id);
    expect(read.error).toBeNull();
    await alice.post(`/api/migrations/${m.id}/start`, { credentials, ...(choices ? { choices } : {}) });
    const finished = await settled(alice, m.id);
    expect(finished.error ?? finished.report).toEqual([]);
    return { read, finished };
  }

  it("migrates a Jira project: types, sprints, estimates, sub-tasks and links", async () => {
    const calls: string[] = [];
    jiraSite(calls);
    const { read, finished } = await migrateJira();
    expect(read.plan.projects[0]).toMatchObject({ name: "Acme", tasks: 4, comments: 2, attachments: 1, sprints: 2, inSprints: true, mirror: true });
    expect(read.plan.projects[0].columns.map((c: { status: string }) => c.status)).toEqual(["To Do", "In QA", "Done"]);
    expect(finished).toMatchObject({ status: "done", created: 4 });

    const pipe = (await pool.query(`SELECT id, kind FROM pipes WHERE space_id = $1 AND name = 'Acme'`, [team])).rows[0];
    const catalog = (await alice.get("/api/catalog")).body;
    const type = catalog.pipeTypes.find((t: { id: string }) => t.id === pipe.kind);
    expect(type.sprints).toBe(true);
    const labels = new Map(catalog.taskTypes.map((t: { id: string; label: string }) => [t.id, t.label]));
    const tasks = await tasksOf(pipe.id);
    expect(tasks.map((t) => [t.title, labels.get(t.task_type)])).toEqual([["Issue 1", "Epic · Acme"], ["Issue 2", "Story · Acme"], ["Issue 3", "Bug · Acme"], ["Issue 5", "Story · Acme"]]);
    const [epic, story, bug, other] = tasks;
    expect(bug).toMatchObject({ points: 3, estimate_minutes: 120, status: "ongoing", description: "It breaks" });
    expect(story.assignee_id).toBe(bobId);

    const sprints = (await alice.get(`/api/pipes/${pipe.id}/sprints`)).body;
    expect(sprints.map((s: Record<string, unknown>) => [s.name, s.status, s.startsOn, s.endsOn, s.completedPoints]))
      .toEqual([["Sprint 2", "active", "2026-01-19", "2026-01-30", null], ["Sprint 1", "closed", "2026-01-05", "2026-01-16", 5]]);
    expect(sprints.find((s: { id: string }) => s.id === bug.sprint_id).name).toBe("Sprint 2");
    expect((await alice.get(`/api/sprints/${sprints[1].id}/burndown`)).body).toEqual([]);
    expect((await alice.get(`/api/pipes/${pipe.id}/sprint-progress`)).status).toBe(200);

    expect((await pool.query(`SELECT task_id, blocker_id FROM task_dependencies WHERE task_id = $1`, [bug.id])).rows).toEqual([{ task_id: bug.id, blocker_id: other.id }]);
    expect((await pool.query(`SELECT 1 FROM task_relations WHERE $1 IN (a_id, b_id) AND $2 IN (a_id, b_id)`, [epic.id, story.id])).rows).toHaveLength(1);
    expect((await pool.query(`SELECT text, done FROM task_items WHERE task_id = $1`, [bug.id])).rows).toEqual([{ text: "ACME-4 Issue 4", done: true }]);
    expect((await pool.query(`SELECT name, convert_from(content, 'UTF8') AS text FROM task_files WHERE task_id = $1`, [bug.id])).rows).toEqual([{ name: "log.txt", text: "log" }]);
    expect((await pool.query(`SELECT 1 FROM task_events WHERE task_id = $1 AND type = 'comment'`, [bug.id])).rows).toHaveLength(2);
    expect(calls.every((c) => c.startsWith("https://acme.atlassian.net/"))).toBe(true);
    expect((await pool.query(`SELECT count(*)::int AS n FROM migrations WHERE row_to_json(migrations)::text LIKE '%jiraSecretToken99%'`)).rows[0].n).toBe(0);
  });

  it("adds no task, sprint nor link again, and keeps one removed here removed", async () => {
    jiraSite([]);
    const pipe = (await pool.query(`SELECT id FROM pipes WHERE space_id = $1 AND name = 'Acme'`, [team])).rows[0].id;
    await pool.query(`DELETE FROM task_dependencies WHERE task_id IN (SELECT id FROM tasks WHERE pipe_id = $1)`, [pipe]);
    // One task deleted here comes back, in the model made the first time.
    await pool.query(`DELETE FROM tasks WHERE pipe_id = $1 AND title = 'Issue 1'`, [pipe]);
    const { read, finished } = await migrateJira();
    expect(read.plan.projects[0]).toMatchObject({ pipe, mirror: false, inSprints: true });
    expect(finished).toMatchObject({ created: 1, skipped: 3 });
    const tasks = await tasksOf(pipe);
    expect(tasks).toHaveLength(4);
    const epic = tasks.find((t) => t.title === "Issue 1");
    const label = (await alice.get("/api/catalog")).body.taskTypes.find((t: { id: string }) => t.id === epic.task_type).label;
    expect(label).toBe("Epic · Acme");
    expect(Object.values(epic.fields)).toEqual(["ACME-1"]);
    expect((await pool.query(`SELECT 1 FROM sprints WHERE pipe_id = $1`, [pipe])).rows).toHaveLength(2);
    expect((await pool.query(`SELECT 1 FROM task_dependencies WHERE task_id = ANY($1::uuid[])`, [tasks.map((t) => t.id)])).rows).toHaveLength(0);
    expect((await pool.query(`SELECT 1 FROM task_relations WHERE $1 IN (a_id, b_id)`, [epic.id])).rows).toHaveLength(1);
    migrationTransport.fetch = realFetch;
  });

  it("maps Jira's types to an existing model's, and goes on in the same pipe when resumed", async () => {
    const csv = "Summary,Issue key,Issue Type,Status,Sprint\nCrash,MAP-1,Bug,To Do,S1\nWish,MAP-2,Story,Done,S1\n";
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "jira", file: file("jira.csv", csv) })).body;
    const planned = (await alice.post(`/api/migrations/${m.id}/plan`, { choices: { projects: [{ id: "jira:MAP", pipe: "new", kind: "sprint" }], people: {} } })).body.plan.projects[0];
    expect(planned.types).toEqual([{ type: "Bug", count: 1, taskType: "bug" }, { type: "Story", count: 1, taskType: "user_story" }]);
    await alice.post(`/api/migrations/${m.id}/start`, {});
    expect(await settled(alice, m.id)).toMatchObject({ status: "done", created: 2 });
    // As if the run had stopped before its last task.
    await pool.query(`DELETE FROM tasks WHERE title = 'Wish' AND space_id = $1`, [team]);
    await alice.post(`/api/migrations/${m.id}/start`, {});
    expect(await settled(alice, m.id)).toMatchObject({ created: 1, skipped: 1 });
    const pipes = (await pool.query(`SELECT id FROM pipes WHERE space_id = $1 AND name = 'MAP'`, [team])).rows;
    expect(pipes).toHaveLength(1);
    expect((await tasksOf(pipes[0].id)).map((t) => [t.title, t.task_type])).toEqual([["Crash", "bug"], ["Wish", "user_story"]]);
  });

  /** An Asana workspace with one project: a task with a sub-task, a completed one, a comment and a file. */
  function asanaSite(calls: string[]) {
    const member = [{ project: { gid: "900" }, section: { gid: "1", name: "To do" } }];
    const tasks = [
      { gid: "1001", name: "Prepare", html_notes: "<body>Say <strong>why</strong></body>", completed: false, assignee: { gid: "77", name: "Robert" }, due_on: "2026-05-01", num_subtasks: 1, memberships: member, tags: [{ name: "web" }],
        custom_fields: [{ gid: "11", name: "Team", type: "enum", representation_type: "enum", enabled: true, enum_options: [{ name: "Red" }, { name: "Blue" }], enum_value: { name: "Red" } }] },
      { gid: "1002", name: "Launch", completed: true, num_subtasks: 0, memberships: member, dependencies: [{ gid: "1001" }] },
    ];
    let slowed = false;
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      calls.push(url);
      const u = new URL(url);
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if (u.hostname === "asanausercontent.com") return auth ? new Response("no", { status: 400 }) : new Response(Buffer.from("PDF!"), { headers: { "content-type": "application/pdf" } });
      if (auth !== "Bearer asanaSecretToken99") return new Response("no", { status: 401 });
      const path = u.pathname.replace("/api/1.0", "");
      if (path === "/workspaces") return Response.json({ data: [{ gid: "5", name: "Acme" }], next_page: null });
      if (path === "/projects") return Response.json({ data: [{ gid: "900", name: "Launch plan" }], next_page: null });
      if (path === "/projects/900") return Response.json({ data: { gid: "900", name: "Launch plan" } });
      if (path === "/projects/900/sections") return Response.json({ data: [{ gid: "1", name: "To do" }, { gid: "2", name: "Doing" }] });
      if (path === "/projects/900/tasks") {
        if (!slowed) {
          slowed = true;
          return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
        }
        return u.searchParams.get("offset") ? Response.json({ data: [tasks[1]], next_page: null }) : Response.json({ data: [tasks[0]], next_page: { offset: "p2" } });
      }
      if (path === "/tasks/1001/subtasks") return Response.json({ data: [{ gid: "1003", name: "Draft", completed: true, num_subtasks: 0 }] });
      if (path === "/tasks/1001/stories") return Response.json({ data: [{ resource_subtype: "comment_added", created_at: "2026-02-01T09:00:00.000Z", created_by: { name: "Robert" }, html_text: "<body>Well <em>done</em></body>" }] });
      if (path.endsWith("/stories")) return Response.json({ data: [] });
      if (path === "/attachments") {
        return Response.json({ data: u.searchParams.get("parent") === "1001" ? [
          { gid: "501", name: "brief.pdf", host: "asana", permanent_url: "https://app.asana.com/app/asana/-/get_asset?asset_id=501" },
          { gid: "502", name: "Board", host: "gdrive", view_url: "https://drive.google.com/x" },
        ] : [] });
      }
      if (path === "/attachments/501") return Response.json({ data: { gid: "501", download_url: "https://asanausercontent.com/us1/assets/501/brief.pdf?sig=1" } });
      if (path === "/users/77") return Response.json({ data: { gid: "77", name: "Robert", email: "bob@example.com" } });
      return new Response("not found", { status: 404 });
    };
  }

  it("migrates an Asana project: sections, sub-tasks, comments, files and dependencies", async () => {
    const calls: string[] = [];
    asanaSite(calls);
    const token = { token: "asanaSecretToken99" };
    expect((await alice.post(`/api/spaces/${team}/migrations`, { tool: "asana", credentials: { token: "wrong" } })).status).toBe(400);
    const bring = async () => {
      const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "asana", credentials: token })).body;
      expect(m.projects).toEqual([{ id: "900", name: "Launch plan" }]);
      await alice.post(`/api/migrations/${m.id}/load`, { projects: ["900"], credentials: token });
      const read = await settled(alice, m.id);
      expect(read.error ?? read.status).toBe("ready");
      await alice.post(`/api/migrations/${m.id}/start`, { credentials: token });
      return { read, end: await settled(alice, m.id) };
    };
    const { read, end } = await bring();
    expect(read.plan.projects[0]).toMatchObject({ name: "Launch plan", tasks: 2, comments: 1, attachments: 2 });
    expect(end.error ?? end.report).toEqual([]);
    expect(end).toMatchObject({ status: "done", created: 2 });

    const pipe = (await pool.query(`SELECT id FROM pipes WHERE space_id = $1 AND name = 'Launch plan'`, [team])).rows[0].id;
    const tasks = await tasksOf(pipe);
    const prepare = tasks.find((t) => t.title === "Prepare");
    const launch = tasks.find((t) => t.title === "Launch");
    expect(prepare.due_date).toBe("2026-05-01");
    expect(prepare.description).toContain("Say **why**");
    expect(prepare.description).toContain("[Board](https://drive.google.com/x)");
    expect(prepare.description).not.toContain("brief.pdf");
    expect(Object.values(prepare.fields)).toContain("Red");
    expect((await pool.query(`SELECT text, done FROM task_items WHERE task_id = $1`, [prepare.id])).rows).toEqual([{ text: "Draft", done: true }]);
    expect((await pool.query(`SELECT name, convert_from(content, 'UTF8') AS text FROM task_files WHERE task_id = $1`, [prepare.id])).rows).toEqual([{ name: "brief.pdf", text: "PDF!" }]);
    const shown = (await alice.get(`/api/tasks/${launch.id}`)).body;
    expect(JSON.stringify(shown)).toContain(prepare.id);
    const type = (await alice.get("/api/catalog")).body.pipeTypes.find((t: { id: string }) => t.id === read.plan.projects[0].kind || t.label === "Launch plan");
    if (type) expect(type.columns.map((c: { label: string }) => c.label)).toEqual(expect.arrayContaining(["To do", "Doing", "Done"]));

    expect((await bring()).end).toMatchObject({ created: 0, skipped: 2 });
    expect(calls.every((c) => /^https:\/\/(app\.asana\.com|asanausercontent\.com)\//.test(c))).toBe(true);
    expect((await pool.query(`SELECT count(*)::int AS n FROM migrations WHERE row_to_json(migrations)::text LIKE '%asanaSecretToken99%'`)).rows[0].n).toBe(0);
    migrationTransport.fetch = realFetch;
  });

  it("migrates a monday.com board, its columns coming from the groups when chosen", async () => {
    const calls: string[] = [];
    const token = { token: "mondaySecretToken99" };
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      calls.push(url);
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if (url.startsWith("https://files-monday-com.s3.amazonaws.com/")) return auth ? new Response("no", { status: 400 }) : new Response(Buffer.from("PNG!"), { headers: { "content-type": "image/png" } });
      if (auth !== token.token) return new Response("no", { status: 401 });
      const { query, variables } = JSON.parse(String(init.body));
      const data = (d: object) => Response.json({ data: d });
      if (query.includes("workspace {")) return data({ boards: [{ id: "700", name: "Campaign", type: "board", workspace: { name: "Main" } }, { id: "701", name: "Subitems of Campaign", type: "sub_items_board" }] });
      if (query.includes("columns {")) {
        return data({ boards: [{ id: "700", name: "Campaign", groups: [{ title: "This week" }, { title: "Later" }], columns: [
          { id: "st", title: "Status", type: "status", settings: { labels: [{ label: "Working on it", index: 0 }, { label: "Done", index: 1, is_done: true }] } }, { id: "pp", title: "Owner", type: "people" },
        ] }] });
      }
      const item = (id: string, name: string, group: string, label: string, more: object = {}) => ({ id, name, group: { title: group }, column_values: [{ id: "st", type: "status", label }], assets: [], updates: [], subitems: [], ...more });
      if (query.includes("next_items_page")) {
        expect(variables.cursor).toBe("c2");
        return data({ next_items_page: { cursor: null, items: [item("7002", "Report", "Later", "Done")] } });
      }
      if (query.includes("items_page")) {
        return data({ boards: [{ items_page: { cursor: "c2", items: [item("7001", "Poster", "This week", "Working on it", {
          column_values: [{ id: "st", type: "status", label: "Working on it" }, { id: "pp", type: "people", persons_and_teams: [{ id: "77", kind: "person" }] }],
          assets: [{ id: "9001", name: "poster.png", url: "https://acme.monday.com/x", file_size: 4 }],
          updates: [{ id: "1", body: "<p>Nice</p>", created_at: "2026-02-01T09:00:00Z", creator: { name: "Robert" }, replies: [], assets: [] }],
          subitems: [{ id: "7003", name: "Sketch", column_values: [{ id: "s", type: "status", label: "Done", is_done: true }] }],
        })] } }] });
      }
      if (query.includes("users(")) return data({ users: [{ id: "77", name: "Robert", email: "bob@example.com" }] });
      if (query.includes("assets(ids")) return data({ assets: [{ public_url: "https://files-monday-com.s3.amazonaws.com/1/poster.png?X-Amz-Signature=1" }] });
      return new Response("not found", { status: 404 });
    };
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "monday", credentials: token })).body;
    expect(m.projects).toEqual([{ id: "700", name: "Campaign (Main)" }]);
    await alice.post(`/api/migrations/${m.id}/load`, { projects: ["700"], credentials: token });
    const read = await settled(alice, m.id);
    expect(read.error ?? read.status).toBe("ready");
    expect(read.plan.projects[0].columns.map((c: { status: string }) => c.status)).toEqual(["Working on it", "Done"]);
    const planned = (await alice.post(`/api/migrations/${m.id}/plan`, { choices: { projects: [{ id: "monday:700", pipe: "new", kind: "mirror", columnsFrom: "monday-group" }], people: {} } })).body;
    expect(planned.plan.projects[0]).toMatchObject({ columnsFrom: "monday-group", columnsFromChoices: [{ id: "", label: "Status" }, { id: "monday-group", label: "Group" }] });
    await alice.post(`/api/migrations/${m.id}/start`, { credentials: token });
    const end = await settled(alice, m.id);
    expect(end.error ?? end.report).toEqual([]);
    expect(end).toMatchObject({ status: "done", created: 2 });

    const pipe = (await pool.query(`SELECT id, kind FROM pipes WHERE space_id = $1 AND name = 'Campaign'`, [team])).rows[0];
    const type = (await alice.get("/api/catalog")).body.pipeTypes.find((t: { id: string }) => t.id === pipe.kind);
    expect(type.columns.map((c: { label: string }) => c.label).slice(0, 2)).toEqual(["This week", "Later"]);
    const poster = (await tasksOf(pipe.id)).find((t) => t.title === "Poster");
    expect(Object.values(poster.fields)).toContain("Working on it");
    expect((await pool.query(`SELECT text, done FROM task_items WHERE task_id = $1`, [poster.id])).rows).toEqual([{ text: "Sketch", done: true }]);
    expect((await pool.query(`SELECT name, convert_from(content, 'UTF8') AS text FROM task_files WHERE task_id = $1`, [poster.id])).rows).toEqual([{ name: "poster.png", text: "PNG!" }]);
    expect(calls.every((c) => c === "https://api.monday.com/v2" || c.startsWith("https://files-monday-com.s3.amazonaws.com/"))).toBe(true);
    expect((await pool.query(`SELECT count(*)::int AS n FROM migrations WHERE row_to_json(migrations)::text LIKE '%mondaySecretToken99%'`)).rows[0].n).toBe(0);
    migrationTransport.fetch = realFetch;
  });

  it("migrates a ClickUp list: statuses, checklists, sub-tasks, tracked time and files", async () => {
    const calls: string[] = [];
    const token = { token: "pk_clickupSecretToken99" };
    const bobUser = { id: 77, username: "Robert", email: "bob@example.com" };
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      calls.push(url);
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if (url.startsWith("https://t1.p.clickup-attachments.com/")) return auth ? new Response("no", { status: 400 }) : new Response(Buffer.from("PDF!"), { headers: { "content-type": "application/pdf" } });
      if (auth !== token.token) return new Response("no", { status: 401 });
      const path = new URL(url).pathname.replace("/api/v2", "");
      const answers: Record<string, object> = {
        "/team": { teams: [{ id: "1", name: "Acme" }] },
        "/team/1/space": { spaces: [{ id: "10", name: "Product" }] },
        "/space/10/folder": { folders: [{ id: "20", name: "Web", lists: [{ id: "800", name: "Rollout" }] }] },
        "/space/10/list": { lists: [{ id: "801", name: "Ideas" }] },
        "/team/1/shared": { shared: { tasks: [], lists: [], folders: [] } },
        "/list/800": { id: "800", name: "Rollout", folder: { name: "Web", hidden: false }, space: { name: "Product" }, statuses: [{ status: "to do", type: "open", orderindex: 0 }, { status: "polishing", type: "custom", orderindex: 1 }, { status: "live", type: "closed", orderindex: 2 }] },
        "/list/800/task": { last_page: true, tasks: [
          { id: "k1", name: "Page", status: { status: "polishing", type: "custom" }, markdown_description: "Say **why**", assignees: [bobUser], priority: { id: "2" }, time_estimate: 7_200_000, time_spent: 5_400_000, tags: [{ name: "web" }],
            checklists: [{ name: "Checklist", items: [{ name: "Ask", resolved: true }] }] },
          { id: "k2", name: "Text", parent: "k1", status: { status: "live", type: "closed" } },
          { id: "k3", name: "Open", status: { status: "live", type: "closed" }, dependencies: [{ task_id: "k3", depends_on: "k1" }] },
        ] },
        "/task/k1": { id: "k1", attachments: [{ id: "f1", title: "brief.pdf", url: "https://t1.p.clickup-attachments.com/t1/f1/brief.pdf", size: 4 }] },
        "/task/k1/comment": { comments: [{ id: "5", comment: [{ text: "Well " }, { text: "done", attributes: { bold: true } }], user: bobUser, date: "1770000000000", reply_count: "0" }] },
        "/task/k1/time": { data: [
          { user: bobUser, intervals: [{ id: "1", start: "1770000000000", time: "1800000" }, { id: "2", start: "1770003600000", time: "1800000" }] },
          { user: { id: 78, username: "Zed" }, intervals: [{ id: "3", start: "1770000000000", time: "1800000" }] },
        ] },
      };
      return Response.json(answers[path] ?? {});
    };
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "clickup", credentials: token })).body;
    expect(m.projects).toEqual([{ id: "801", name: "Ideas (Product)" }, { id: "800", name: "Rollout (Product › Web)" }]);
    await alice.post(`/api/migrations/${m.id}/load`, { projects: ["800"], credentials: token });
    const read = await settled(alice, m.id);
    expect(read.error ?? read.status).toBe("ready");
    await alice.post(`/api/migrations/${m.id}/start`, { credentials: token });
    const end = await settled(alice, m.id);
    expect(end.error ?? end.report).toEqual([]);
    expect(end).toMatchObject({ status: "done", created: 2 });

    const pipe = (await pool.query(`SELECT id, kind FROM pipes WHERE space_id = $1 AND name = 'Rollout'`, [team])).rows[0];
    const type = (await alice.get("/api/catalog")).body.pipeTypes.find((t: { id: string }) => t.id === pipe.kind);
    expect(type.columns.map((c: { label: string; status: string }) => [c.label, c.status])).toEqual([["to do", "ready"], ["polishing", "ongoing"], ["live", "done"]]);
    const tasks = await tasksOf(pipe.id);
    const page = tasks.find((t) => t.title === "Page");
    expect(page).toMatchObject({ assignee_id: bobId, priority: 2, estimate_minutes: 120 });
    expect(page.description).toContain("Time spent in ClickUp: 30 min");
    expect((await pool.query(`SELECT user_id, minutes, note FROM task_time_entries WHERE task_id = $1`, [page.id])).rows).toEqual([{ user_id: bobId, minutes: 60, note: "ClickUp" }]);
    expect((await pool.query(`SELECT text, done FROM task_items WHERE task_id = $1 ORDER BY position`, [page.id])).rows).toEqual([{ text: "Ask", done: true }, { text: "Text", done: true }]);
    expect((await pool.query(`SELECT name, convert_from(content, 'UTF8') AS text FROM task_files WHERE task_id = $1`, [page.id])).rows).toEqual([{ name: "brief.pdf", text: "PDF!" }]);
    expect(JSON.stringify((await alice.get(`/api/tasks/${tasks.find((t) => t.title === "Open").id}`)).body)).toContain(page.id);
    expect(calls.every((c) => /^https:\/\/(api\.clickup\.com\/api\/v2|t1\.p\.clickup-attachments\.com)\//.test(c))).toBe(true);
    expect((await pool.query(`SELECT count(*)::int AS n FROM migrations WHERE row_to_json(migrations)::text LIKE '%clickupSecretToken99%'`)).rows[0].n).toBe(0);
    migrationTransport.fetch = realFetch;
  });

  it("migrates a Notion database: statuses, content, comments and files asked for again", async () => {
    const calls: string[] = [];
    const token = { token: "ntn_notionSecretToken99" };
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    let served = 0;
    const file = (name: string) => `https://prod-files-secure.s3.us-west-2.amazonaws.com/w/${name}?X-Amz-Signature=${++served}`;
    const prop = (id: string, type: string, value: unknown) => ({ id, type, [type]: value });
    const pages = [
      { id: uuid(1), created_time: "2026-01-01T10:00:00.000Z", properties: {
        Name: prop("title", "title", [{ plain_text: "Study" }]), Status: prop("s", "status", { name: "Checking" }), Who: prop("w", "people", [{ object: "user", id: uuid(77) }]),
        When: prop("d", "date", { start: "2026-05-01", end: "2026-05-04" }), Area: prop("a", "select", { name: "Lab" }), Docs: prop("f", "files", [{ name: "plan.pdf", type: "file", file: { url: file("old.pdf") } }]),
      } },
      { id: uuid(2), created_time: "2026-01-02T10:00:00.000Z", properties: { Name: prop("title", "title", [{ plain_text: "Publish" }]), Status: prop("s", "status", { name: "Out" }), "Blocked by": prop("b", "relation", [{ id: uuid(1) }]) } },
    ];
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      calls.push(url);
      const u = new URL(url);
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if (u.hostname === "prod-files-secure.s3.us-west-2.amazonaws.com") return auth ? new Response("no", { status: 400 }) : new Response(Buffer.from(u.pathname.split("/").pop()!), { headers: { "content-type": "application/pdf" } });
      if (auth !== `Bearer ${token.token}`) return new Response("no", { status: 401 });
      const path = u.pathname.replace("/v1", "");
      if (path === "/search") return Response.json({ results: [{ object: "data_source", id: uuid(900), title: [{ plain_text: "Research" }] }], has_more: false });
      if (path === "/users") return Response.json({ results: [{ object: "user", id: uuid(77), type: "person", name: "Robert", person: { email: "bob@example.com" } }], has_more: false });
      if (path === `/data_sources/${uuid(900)}`) {
        return Response.json({ title: [{ plain_text: "Research" }], properties: {
          Name: { id: "title", name: "Name", type: "title" }, Who: { id: "w", name: "Who", type: "people" }, When: { id: "d", name: "When", type: "date" }, Docs: { id: "f", name: "Docs", type: "files" },
          Area: { id: "a", name: "Area", type: "select", select: { options: [{ name: "Lab" }, { name: "Field" }] } }, "Blocked by": { id: "b", name: "Blocked by", type: "relation", relation: {} },
          Status: { id: "s", name: "Status", type: "status", status: { options: [{ id: "1", name: "Idea" }, { id: "2", name: "Checking" }, { id: "3", name: "Out" }], groups: [{ option_ids: ["1"] }, { option_ids: ["2"] }, { option_ids: ["3"] }] } },
        } });
      }
      if (path === `/data_sources/${uuid(900)}/query`) return JSON.parse(String(init.body)).start_cursor ? Response.json({ results: [pages[1]], has_more: false }) : Response.json({ results: [pages[0]], has_more: true, next_cursor: "c2" });
      if (path === `/pages/${uuid(1)}`) return Response.json({ ...pages[0], properties: { ...pages[0].properties, Docs: prop("f", "files", [{ name: "plan.pdf", type: "file", file: { url: file("plan.pdf") } }]) } });
      if (path === `/pages/${uuid(1)}/markdown`) return Response.json({ markdown: `Say **why**\n\n![](${file("photo.png")})`, truncated: false, unknown_block_ids: [] });
      if (path.endsWith("/markdown")) return Response.json({ markdown: "", truncated: false, unknown_block_ids: [] });
      if (path === "/comments") {
        return Response.json({ results: u.searchParams.get("block_id") === uuid(1) ? [{ id: uuid(5), created_time: "2026-02-01T09:00:00.000Z", created_by: { id: uuid(77) }, rich_text: [{ plain_text: "Nice" }] }] : [], has_more: false });
      }
      return new Response("not found", { status: 404 });
    };
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "notion", credentials: token })).body;
    expect(m.projects).toEqual([{ id: uuid(900), name: "Research" }]);
    await alice.post(`/api/migrations/${m.id}/load`, { projects: [uuid(900)], credentials: token });
    const read = await settled(alice, m.id);
    expect(read.error ?? read.status).toBe("ready");
    expect(read.plan.projects[0].columnsFromChoices).toEqual([{ id: "", label: "Status" }, { id: "a", label: "Area" }]);
    await alice.post(`/api/migrations/${m.id}/start`, { credentials: token });
    const end = await settled(alice, m.id);
    expect(end.error ?? end.report).toEqual([]);
    expect(end).toMatchObject({ status: "done", created: 2 });

    const pipe = (await pool.query(`SELECT id, kind FROM pipes WHERE space_id = $1 AND name = 'Research'`, [team])).rows[0];
    const type = (await alice.get("/api/catalog")).body.pipeTypes.find((t: { id: string }) => t.id === pipe.kind);
    expect(type.columns.map((c: { label: string; status: string }) => [c.label, c.status])).toEqual([["Idea", "backlog"], ["Checking", "ongoing"], ["Out", "done"]]);
    const tasks = await tasksOf(pipe.id);
    const study = tasks.find((t) => t.title === "Study");
    expect(study).toMatchObject({ assignee_id: bobId, start_date: "2026-05-01", due_date: "2026-05-04" });
    expect(study.description).toContain("Say **why**");
    expect(study.description).not.toContain("amazonaws");
    expect(Object.values(study.fields)).toContain("Lab");
    expect((await pool.query(`SELECT name, convert_from(content, 'UTF8') AS text FROM task_files WHERE task_id = $1 ORDER BY name`, [study.id])).rows)
      .toEqual([{ name: "photo.png", text: "photo.png" }, { name: "plan.pdf", text: "plan.pdf" }]);
    expect(JSON.stringify((await alice.get(`/api/tasks/${tasks.find((t) => t.title === "Publish").id}`)).body)).toContain(study.id);
    expect(calls.every((c) => /^https:\/\/(api\.notion\.com\/v1|prod-files-secure\.s3\.us-west-2\.amazonaws\.com)\//.test(c))).toBe(true);
    expect((await pool.query(`SELECT count(*)::int AS n FROM migrations WHERE row_to_json(migrations)::text LIKE '%notionSecretToken99%'`)).rows[0].n).toBe(0);
    migrationTransport.fetch = realFetch;
  });

  it("migrates a Linear team: cycles as sprints, sub-issues, a field as labels, files with the key", async () => {
    const token = { token: "lin_api_linearSecret99" };
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const nodes = (...list: object[]) => ({ nodes: list, pageInfo: { hasNextPage: false, endCursor: null } });
    const of = { id: uuid(1), key: "LIN", timezone: "UTC", issueEstimationType: "fibonacci" };
    const states = [{ name: "Todo", type: "unstarted", position: 0 }, { name: "Doing", type: "started", position: 0 }, { name: "Shipped", type: "completed", position: 0 }];
    const cycle = { id: uuid(5), number: 7, name: null, description: "Go", startsAt: "2026-05-04T00:00:00.000Z", endsAt: "2026-05-18T00:00:00.000Z", isPast: true, isActive: false };
    const issues = [
      { identifier: "LIN-1", title: "Parent", state: states[1], team: of, cycle, estimate: 3, priority: 2, project: { name: "Website" }, assignee: { id: uuid(77), name: "Robert", email: "bob@example.com" },
        description: "Look: ![shot.png](https://uploads.linear.app/w/shot)", comments: nodes({ body: "Nice", createdAt: "2026-02-01T09:00:00.000Z", user: { name: "Robert" } }), labels: nodes({ name: "bug" }) },
      { identifier: "LIN-2", title: "Child", state: states[2], team: of, parent: { identifier: "LIN-1" } },
      { identifier: "LIN-3", title: "Waiting", state: states[0], team: of, inverseRelations: nodes({ type: "blocks", issue: { identifier: "LIN-1" } }) },
    ];
    const calls: string[] = [];
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      calls.push(new URL(url).hostname);
      if ((init.headers as Record<string, string>).authorization !== token.token) return new Response("no", { status: 401 });
      if (url === "https://uploads.linear.app/w/shot") return new Response("image", { headers: { "content-type": "image/png" } });
      const { query } = JSON.parse(String(init.body));
      if (query.startsWith("query Teams")) return Response.json({ data: { teams: nodes({ id: uuid(1), name: "Linear team", key: "LIN" }) } });
      if (query.startsWith("query Projects")) return Response.json({ data: { projects: nodes() } });
      if (query.startsWith("query Team(")) return Response.json({ data: { team: { name: "Linear team", states: { nodes: states } } } });
      return Response.json({ data: { issues: nodes(...issues) } });
    };
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "linear", credentials: token })).body;
    expect(m.projects).toEqual([{ id: `team:${uuid(1)}`, name: "Linear team (LIN)" }]);
    await alice.post(`/api/migrations/${m.id}/load`, { projects: [`team:${uuid(1)}`], credentials: token });
    const read = await settled(alice, m.id);
    expect(read.error ?? read.status).toBe("ready");
    const project = read.plan.projects[0].id;
    await alice.post(`/api/migrations/${m.id}/start`, { credentials: token, choices: { projects: [{ id: project, fields: { "linear-project": "label" } }], people: {} } });
    const end = await settled(alice, m.id);
    expect(end.error ?? end.report).toEqual([]);
    expect(end).toMatchObject({ status: "done", created: 2 });

    const pipe = (await pool.query(`SELECT id FROM pipes WHERE space_id = $1 AND name = 'Linear team'`, [team])).rows[0];
    expect((await pool.query(`SELECT name, goal, starts_on::text, ends_on::text, status FROM sprints WHERE pipe_id = $1`, [pipe.id])).rows)
      .toEqual([{ name: "Cycle 7", goal: "Go", starts_on: "2026-05-04", ends_on: "2026-05-17", status: "closed" }]);
    const parent = (await tasksOf(pipe.id)).find((t) => t.title === "Parent");
    expect(parent).toMatchObject({ assignee_id: bobId, points: 3, priority: 2 });
    expect(parent.sprint_id).toBeTruthy();
    expect(Object.values(parent.fields)).not.toContain("Website");
    const shown = JSON.stringify((await alice.get(`/api/tasks/${parent.id}`)).body);
    for (const x of ["Website", "bug", "Child", "Nice", "shot.png"]) expect(shown).toContain(x);
    expect((await pool.query(`SELECT name, convert_from(content, 'UTF8') AS text FROM task_files WHERE task_id = $1`, [parent.id])).rows).toEqual([{ name: "shot.png", text: "image" }]);
    expect(new Set(calls)).toEqual(new Set(["api.linear.app", "uploads.linear.app"]));
    expect((await pool.query(`SELECT count(*)::int AS n FROM migrations WHERE row_to_json(migrations)::text LIKE '%linearSecret99%'`)).rows[0].n).toBe(0);
    migrationTransport.fetch = realFetch;
  });

  it("migrates a Todoist project: sections, repeating tasks and files", async () => {
    const token = { token: "todoistSecret99" };
    const hosts = new Set<string>();
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      hosts.add(new URL(url).hostname);
      if ((init.headers as Record<string, string>).authorization !== `Bearer ${token.token}`) return new Response("no", { status: 401 });
      if (url === "https://files.todoist.com/w/plan.pdf") return new Response("plan", { headers: { "content-type": "application/pdf" } });
      return Response.json({
        projects: [{ id: "tdp1", name: "Todoist home" }], sections: [{ id: "s1", project_id: "tdp1", name: "Doing", section_order: 1 }], collaborators: [{ id: "8", full_name: "Robert", email: "bob@example.com" }],
        user: { id: "7", full_name: "Ann", email: "ann@example.com", token: "todoistSecret99" },
        items: [
          { id: "t1", project_id: "tdp1", section_id: "s1", content: "Water plants", priority: 4, labels: ["home"], responsible_uid: "8", due: { date: "2030-01-07", string: "every other monday", lang: "en", is_recurring: true } },
          { id: "t2", project_id: "tdp1", content: "Look up", priority: 1, due: { date: "2030-01-19", string: "every full moon", lang: "en", is_recurring: true } },
          { id: "t3", project_id: "tdp1", parent_id: "t1", content: "Fill the can" },
        ],
        notes: [{ id: "n1", item_id: "t1", posted_uid: "7", content: "Slowly", posted_at: "2026-01-02T10:00:00Z", file_attachment: { file_name: "plan.pdf", file_url: "https://files.todoist.com/w/plan.pdf", file_size: 4 } }],
      });
    };
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "todoist", credentials: token })).body;
    expect(m.projects).toEqual([{ id: "tdp1", name: "Todoist home" }]);
    await alice.post(`/api/migrations/${m.id}/load`, { projects: ["tdp1"], credentials: token });
    const read = await settled(alice, m.id);
    expect(read.error ?? read.status).toBe("ready");
    await alice.post(`/api/migrations/${m.id}/start`, { credentials: token });
    const end = await settled(alice, m.id);
    expect(end.error ?? end.report).toEqual([]);
    expect(end).toMatchObject({ status: "done", created: 2 });

    const pipe = (await pool.query(`SELECT id FROM pipes WHERE space_id = $1 AND name = 'Todoist home'`, [team])).rows[0];
    const tasks = await tasksOf(pipe.id);
    const water = tasks.find((t) => t.title === "Water plants");
    const moon = tasks.find((t) => t.title === "Look up");
    expect(water).toMatchObject({ due_date: "2030-01-07", priority: 1, assignee_id: bobId });
    expect((await alice.get(`/api/tasks/${water.id}`)).body.recurrence).toMatchObject({ rule: { freq: "weekly", interval: 2, weekdays: [1] }, mode: "after_done", startsOn: "2030-01-07", nextOn: "2030-01-21", active: true });
    expect((await pool.query(`SELECT name, convert_from(content, 'UTF8') AS text FROM task_files WHERE task_id = $1`, [water.id])).rows).toEqual([{ name: "plan.pdf", text: "plan" }]);
    expect(moon).toMatchObject({ due_date: "2030-01-19", recurrence_id: null });
    expect(moon.description).toContain("every full moon");
    expect(hosts).toEqual(new Set(["api.todoist.com", "files.todoist.com"]));
    expect((await pool.query(`SELECT count(*)::int AS n FROM migrations WHERE row_to_json(migrations)::text LIKE '%todoistSecret99%'`)).rows[0].n).toBe(0);
    migrationTransport.fetch = realFetch;
  });

  it("migrates a Wrike project of a European account: folders inside, time, files", async () => {
    const token = { token: "wrikeSecret99" };
    const calls: string[] = [];
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      const u = new URL(url);
      calls.push(`${u.hostname}${u.pathname.replace("/api/v4", "")}`);
      if (u.hostname !== "app-eu.wrike.com" || (init.headers as Record<string, string>).authorization !== `Bearer ${token.token}`) return Response.json({ error: "not_authorized" }, { status: 401 });
      const data = (...d: object[]) => Response.json({ kind: "x", data: d });
      switch (u.pathname.replace("/api/v4", "")) {
        case "/contacts": return data({ id: "KUBOB", firstName: "Robert", lastName: "B", primaryEmail: "bob@example.com" });
        case "/folders": return data({ id: "ROOT", title: "Root", scope: "WsRoot", childIds: ["PROJ"] }, { id: "PROJ", title: "Wrike launch", scope: "WsFolder", childIds: ["FOLD"], project: {} }, { id: "FOLD", title: "Phase 1", scope: "WsFolder", childIds: [] });
        case "/folders/PROJ/tasks": return data(
          { id: "TASK1", title: "Plan", customStatusId: "S1", status: "Active", importance: "High", dates: { type: "Planned", start: "2026-05-04T09:00:00", due: "2026-05-08T17:00:00" }, parentIds: ["FOLD"], responsibleIds: ["KUBOB"], description: "<b>Why</b>", hasAttachments: true, permalink: "https://www.wrike.com/open.htm?id=1", dependencyIds: ["DEP1"] },
          { id: "TASK2", title: "Ship", customStatusId: "S2", status: "Completed", importance: "Normal", dates: { type: "Backlog" }, parentIds: ["PROJ"], responsibleIds: [], dependencyIds: ["DEP1"] },
          { id: "TASK3", title: "Draft", customStatusId: "S2", status: "Completed", superTaskIds: ["TASK1"], superParentIds: ["FOLD"] });
        case "/customfields": return data();
        case "/workflows": return data({ id: "W", customStatuses: [{ id: "S1", name: "In Progress", group: "Active" }, { id: "S2", name: "Live", group: "Completed" }] });
        case "/tasks/TASK1/comments": return data({ id: "C1", authorId: "KUBOB", text: "Good <i>idea</i>", createdDate: "2026-02-01T09:00:00Z" });
        case "/tasks/TASK1/attachments": return data({ id: "ATT1", name: "plan.pdf", type: "Wrike", size: 4, url: "https://storage.example.com/x" });
        case "/attachments/ATT1/download": return new Response("plan", { headers: { "content-type": "application/pdf" } });
        case "/dependencies/DEP1": return data({ id: "DEP1", predecessorId: "TASK1", successorId: "TASK2", relationType: "FinishToStart" });
        case "/folders/PROJ/timelogs": return data({ id: "T1", taskId: "TASK1", userId: "KUBOB", hours: 1.5, trackedDate: "2026-05-05" });
        default: return data();
      }
    };
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "wrike", credentials: token })).body;
    expect(m.projects).toEqual([{ id: "PROJ", name: "Wrike launch" }, { id: "FOLD", name: "Wrike launch › Phase 1" }]);
    await alice.post(`/api/migrations/${m.id}/load`, { projects: ["PROJ"], credentials: token });
    const read = await settled(alice, m.id);
    expect(read.error ?? read.status).toBe("ready");
    await alice.post(`/api/migrations/${m.id}/start`, { credentials: token });
    const end = await settled(alice, m.id);
    expect(end.error ?? end.report).toEqual([]);
    expect(end).toMatchObject({ status: "done", created: 2 });

    const pipe = (await pool.query(`SELECT id FROM pipes WHERE space_id = $1 AND name = 'Wrike launch'`, [team])).rows[0];
    const tasks = await tasksOf(pipe.id);
    const plan = tasks.find((t) => t.title === "Plan");
    const ship = tasks.find((t) => t.title === "Ship");
    expect(plan).toMatchObject({ assignee_id: bobId, priority: 2, start_date: "2026-05-04", due_date: "2026-05-08", status: "ongoing" });
    expect(plan.description).toContain("**Why**");
    expect(Object.values(plan.fields)).toContain("Phase 1");
    expect(ship).toMatchObject({ priority: null, status: "done" });
    expect((await pool.query(`SELECT text, done FROM task_items WHERE task_id = $1`, [plan.id])).rows).toEqual([{ text: "Draft", done: true }]);
    expect((await pool.query(`SELECT user_id, minutes FROM task_time_entries WHERE task_id = $1`, [plan.id])).rows).toEqual([{ user_id: bobId, minutes: 90 }]);
    expect((await pool.query(`SELECT name, convert_from(content, 'UTF8') AS text FROM task_files WHERE task_id = $1`, [plan.id])).rows).toEqual([{ name: "plan.pdf", text: "plan" }]);
    expect(JSON.stringify((await alice.get(`/api/tasks/${ship.id}`)).body)).toContain(plan.id);
    expect(calls.filter((c) => !c.startsWith("app-eu")).every((c) => c === "www.wrike.com/contacts")).toBe(true);
    expect((await pool.query(`SELECT count(*)::int AS n FROM migrations WHERE row_to_json(migrations)::text LIKE '%wrikeSecret99%'`)).rows[0].n).toBe(0);
    migrationTransport.fetch = realFetch;
  });

  it("migrates a Planner plan after a sign-in with Microsoft, whose token only the page gets", async () => {
    overrideSetting("microsoft.clientId", "app-id");
    overrideSetting("microsoft.clientSecret", "app-secret");
    const token = `eyJ${"x".repeat(3000)}plannerSecret99`;
    let exchanged = new URLSearchParams();
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      const u = new URL(url);
      if (u.hostname === "login.microsoftonline.com") {
        exchanged = new URLSearchParams(String(init.body));
        return exchanged.get("code") === "good" ? Response.json({ access_token: token }) : Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if ((init.headers as Record<string, string>).authorization !== `Bearer ${token}`) return Response.json({}, { status: 401 });
      const value = (...v: object[]) => Response.json({ value: v });
      switch (u.pathname.replace("/v1.0", "")) {
        case "/me/planner/plans": return value({ id: "PLAN1", title: "Office move" });
        case "/planner/plans/PLAN1": return Response.json({ id: "PLAN1", title: "Office move" });
        case "/planner/plans/PLAN1/details": return Response.json({ categoryDescriptions: { category1: "Legal" } });
        case "/planner/plans/PLAN1/buckets": return value({ id: "B1", name: "To do", orderHint: "a" });
        case "/planner/plans/PLAN1/tasks": return value(
          { id: "T1", title: "Sign the lease", bucketId: "B1", percentComplete: 50, priority: 1, dueDateTime: "2026-05-08T10:00:00Z", assignments: { "u-1": {} }, appliedCategories: { category1: true }, checklistItemCount: 1, orderHint: "a" },
          { id: "T2", title: "Visit", bucketId: "B1", percentComplete: 100, priority: 9, assignments: {}, orderHint: "b" });
        case "/planner/tasks/T1/details": return Response.json({ description: "Before June", checklist: { x: { title: "Read it", isChecked: true, orderHint: "a" } }, references: {} });
        case "/users/u-1": return Response.json({ displayName: "Robert", mail: "bob@example.com" });
        default: return Response.json({ error: {} }, { status: 403 });
      }
    };
    const tool = (await bob.get("/api/migrations/tools")).body.find((t: { id: string }) => t.id === "planner");
    expect(tool.api.signIn).toEqual({ path: "/auth/microsoft", label: "Sign in with Microsoft" });

    // The sign-in: only for someone signed in here, and back in the same browser.
    const channel = "0123456789abcdef0123456789abcdef";
    const start = (cookie: string) => app.inject({ method: "GET", url: `/auth/microsoft?channel=${channel}`, headers: { cookie } });
    expect((await start("")).statusCode).toBe(400);
    const back = async (code: string, who = bob) => {
      const out = await start(bob.cookie);
      const to = new URL(out.headers.location as string);
      expect(to.origin + to.pathname).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize");
      const flow = out.cookies.find((c) => c.name === "tp_microsoft")!;
      return { to, page: await app.inject({ method: "GET", url: `/auth/microsoft/callback?state=${to.searchParams.get("state")}&code=${code}`, headers: { cookie: `${who.cookie}; tp_microsoft=${flow.value}` } }) };
    };
    const { to, page } = await back("good");
    expect(crypto.createHash("sha256").update(exchanged.get("code_verifier")!).digest("base64url")).toBe(to.searchParams.get("code_challenge"));
    expect(page.body).toContain(token);
    expect(page.body).toContain(`microsoft-${channel}`);
    expect(page.headers["cache-control"]).toBe("no-store");
    expect((await back("bad")).page.body).toContain('{"error":"Sign-in failed"}');
    const other = (await back("good", alice)).page;
    expect([other.statusCode, other.body.includes(token)]).toEqual([400, false]);

    const credentials = { token };
    const m = (await bob.post(`/api/spaces/${team}/migrations`, { tool: "planner", credentials })).body;
    expect(m.projects).toEqual([{ id: "PLAN1", name: "Office move" }]);
    await bob.post(`/api/migrations/${m.id}/load`, { projects: ["PLAN1"], credentials });
    const read = await settled(bob, m.id);
    expect(read.error ?? read.status).toBe("ready");
    await bob.post(`/api/migrations/${m.id}/start`, { credentials });
    const end = await settled(bob, m.id);
    expect(end.error ?? end.report).toEqual([]);
    const pipe = (await pool.query(`SELECT id FROM pipes WHERE space_id = $1 AND name = 'Office move'`, [team])).rows[0];
    const tasks = await tasksOf(pipe.id);
    const lease = tasks.find((t) => t.title === "Sign the lease");
    expect(lease).toMatchObject({ assignee_id: bobId, priority: 1, due_date: "2026-05-08", status: "ready", description: "Before June" });
    expect((await pool.query(`SELECT text, done FROM task_items WHERE task_id = $1`, [lease.id])).rows).toEqual([{ text: "Read it", done: true }]);
    expect(tasks.find((t) => t.title === "Visit")).toMatchObject({ status: "done", priority: 4 });
    expect((await pool.query(`SELECT count(*)::int AS n FROM migrations WHERE row_to_json(migrations)::text LIKE '%plannerSecret99%'`)).rows[0].n).toBe(0);
    migrationTransport.fetch = realFetch;
    overrideSetting("microsoft.clientId", "");
  });

  it("can be resumed when its run was interrupted", async () => {
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "spreadsheet", file: file("resume.csv", "Title,Status\nOne,Todo\nTwo,Todo\n") })).body;
    // As if the instance running it went down.
    await pool.query(`UPDATE migrations SET status = 'running', heartbeat_at = now() - interval '10 minutes' WHERE id = $1`, [m.id]);
    expect((await alice.get(`/api/migrations/${m.id}`)).body.status).toBe("interrupted");
    expect((await alice.post(`/api/migrations/${m.id}/start`, {})).status).toBe(200);
    expect(await settled(alice, m.id)).toMatchObject({ status: "done", created: 2 });
    // A run under way cannot be started twice.
    await pool.query(`UPDATE migrations SET status = 'running', heartbeat_at = now() WHERE id = $1`, [m.id]);
    expect((await alice.post(`/api/migrations/${m.id}/start`, {})).status).toBe(409);
    await alice.post(`/api/migrations/${m.id}/cancel`);
    expect((await alice.get(`/api/migrations/${m.id}`)).body.status).toBe("cancelled");
    expect((await alice.get(`/api/spaces/${team}/migrations`)).body.map((x: { id: string }) => x.id)).toContain(m.id);
  });

  it("is for the space's members, each migration its author's", async () => {
    expect((await carol.post(`/api/spaces/${team}/migrations`, { tool: "spreadsheet", file: file("x.csv", "Title\nA\n") })).status).toBe(403);
    const m = (await alice.post(`/api/spaces/${team}/migrations`, { tool: "spreadsheet", file: file("x.csv", "Title\nA\n") })).body;
    expect((await bob.get(`/api/migrations/${m.id}`)).status).toBe(404);
    expect((await alice.post(`/api/spaces/${team}/migrations`, { tool: "spreadsheet", file: file("x.json", "{}") })).status).toBe(400);
    expect((await alice.post(`/api/spaces/${team}/migrations`, { tool: "trello", file: file("b.json", "[1,2]") })).body.error).toBe("This is not a Trello board exported as JSON");
    expect((await alice.del(`/api/migrations/${m.id}`)).status).toBe(200);
    expect((await alice.get(`/api/migrations/${m.id}`)).status).toBe(404);
  });
});
