import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { pool } from "../../src/db.js";
import { migrationTransport } from "../../src/migrate-sources.js";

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
  await startApp();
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
