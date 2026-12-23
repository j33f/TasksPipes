import { afterEach, describe, expect, it } from "vitest";
import { toCsv } from "./csv.js";
import { apiItem, linear, linearCsv, linearSource, statusFor } from "./linear.js";
import { migrationTransport } from "./migrate-http.js";

const realFetch = migrationTransport.fetch;
afterEach(() => {
  migrationTransport.fetch = realFetch;
});

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const token = { token: "lin_api_x" };
const of = (nodes: object[], next?: string) => ({ nodes, pageInfo: { hasNextPage: Boolean(next), endCursor: next ?? null } });
const team = { id: uuid(1), key: "ENG", timezone: "Europe/Paris", issueEstimationType: "fibonacci" };
const raw = (n: number, over: object = {}) => ({ identifier: `ENG-${n}`, title: `Issue ${n}`, state: { name: "Todo", type: "unstarted", position: 1 }, team, ...over });

/** Linear answering each query by what it asks for. */
function answers(reply: (query: string, variables: Record<string, any>) => object | Response) {
  const asked: string[] = [];
  migrationTransport.fetch = (async (_: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    const name = query.match(/^query (\w+)/)[1];
    asked.push(name);
    const out = reply(name, variables);
    return out instanceof Response ? out : Response.json({ data: out });
  }) as typeof realFetch;
  return asked;
}

describe("Linear's statuses", () => {
  it("follow the type of the state", () => {
    expect([["Triage", "triage"], ["Later", "backlog"], ["Todo", "unstarted"], ["In Review", "started"], ["Blocked", "started"], ["Shipped", "completed"], ["Won't do", "canceled"], ["Twin", "duplicate"]].map(([n, t]) => statusFor(n, t)))
      .toEqual(["backlog", "backlog", "ready", "ongoing", "blocked", "done", "abandoned", "abandoned"]);
  });
});

describe("an issue of Linear's API", () => {
  it("brings its links, files, comments and points", () => {
    const item = apiItem(raw(1, {
      description: "See ![shot.png](https://uploads.linear.app/a/b/c) and [site](https://example.com)", priority: 1, estimate: 5, dueDate: "2026-03-04", createdAt: "2026-01-02T10:00:00.000Z",
      assignee: { id: uuid(9), name: "Ann", email: "Ann@Example.com" }, parent: { identifier: "ENG-7" }, project: { name: "Site" }, projectMilestone: { name: "Beta" }, labels: of([{ name: "bug" }]),
      comments: of([{ body: "Yes", quotedText: "why\nnot", createdAt: "2026-01-03T10:00:00.000Z", externalUser: { name: "Zed" } }, { body: " " }]),
      attachments: of([{ title: "PR 12", url: "https://github.com/x/y/pull/12" }, { title: "again", url: "https://uploads.linear.app/a/b/c" }, { title: "bad", url: "javascript:alert(1)" }]),
      relations: of([{ type: "blocks", relatedIssue: { identifier: "ENG-2" } }, { type: "similar", relatedIssue: { identifier: "ENG-3" } }, { type: "duplicate", relatedIssue: { identifier: "ENG-4" } }]),
      inverseRelations: of([{ type: "blocks", issue: { identifier: "ENG-5" } }, { type: "related", issue: { identifier: "ENG-6" } }]),
    }));
    expect(item).toMatchObject({
      id: "ENG-1", parent: "ENG-7", description: "See shot.png and [site](https://example.com)", status: "Todo", dueDate: "2026-03-04", priority: 1, points: 5, tags: ["bug"],
      blocks: ["ENG-2"], waitsFor: ["ENG-5"], related: ["ENG-4", "ENG-6"], assignees: [{ name: "Ann", email: "ann@example.com" }],
      comments: [{ author: "Zed", text: "> why\n> not\n\nYes" }],
      fields: { "linear-id": "ENG-1", "linear-project": "Site", "linear-milestone": "Beta", "linear-created": "2026-01-02" },
    });
    expect(item.attachments).toEqual([
      { name: "shot.png", url: "https://uploads.linear.app/a/b/c", size: null, upload: true }, { name: "PR 12", url: "https://github.com/x/y/pull/12", size: null, upload: false },
    ]);
    expect(apiItem(raw(1, { estimate: 3, team: { ...team, issueEstimationType: "notUsed" } })).points).toBeNull();
  });
});

describe("Linear's API", () => {
  it("lists teams and projects", async () => {
    answers((q, v) => q === "Teams" ? { teams: v.after ? of([{ id: uuid(2), name: "Design", key: "DES" }]) : of([{ id: uuid(1), name: "Engineering", key: "ENG" }], "n") } : { projects: of([{ id: uuid(3), name: "Site" }]) });
    expect((await linear.api!.projects(token, "en")).map((p) => p.id)).toEqual([`team:${uuid(2)}`, `team:${uuid(1)}`, `project:${uuid(3)}`]);
  });

  it("reads a team: every page, what an issue has beyond the first ones, cycles and sub-issues", async () => {
    const cycle = (n: number, from: string, to: string, over: object = {}) => ({ id: uuid(50 + n), number: n, name: n === 1 ? "Kick-off" : null, startsAt: from, endsAt: to, isActive: false, isPast: false, ...over });
    const asked = answers((q, v) => {
      if (q === "Team") return { team: { name: "Engineering", states: { nodes: [{ name: "Done", type: "completed", position: 0 }, { name: "In Progress", type: "started", position: 2 }, { name: "Todo", type: "unstarted", position: 1 }] } } };
      if (q === "More") return { issue: { labels: of([{ name: "two" }]) } };
      expect(v.filter).toEqual({ team: { id: { eq: uuid(1) } } });
      return { issues: v.after
        ? of([raw(3, { parent: { identifier: "ENG-1" }, estimate: 2, cycle: cycle(2, "2026-01-18T23:00:00.000Z", "2026-02-01T23:00:00.000Z", { isActive: true }) }), raw(4, { trashed: true })])
        : of([raw(1, { labels: of([{ name: "one" }], "l2"), estimate: 1, cycle: cycle(1, "2026-01-04T23:00:00.000Z", "2026-01-18T23:00:00.000Z", { isPast: true }) }), raw(2)], "p2") };
    });
    const s = await linear.api!.read(token, [`team:${uuid(1)}`], "en");
    expect(asked).toEqual(["Team", "Issues", "Issues", "More"]);
    const [p] = s.projects;
    expect(p.name).toBe("Engineering");
    expect(p.statuses.map((x) => x.name)).toEqual(["Todo", "In Progress", "Done"]);
    expect(p.sprints).toEqual([{ id: "linear:ENG:1", name: "Kick-off", goal: "", startsOn: "2026-01-05", endsOn: "2026-01-18", status: "closed" }]);
    expect(p.tasks.map((t) => t.id)).toEqual(["linear:ENG-1", "linear:ENG-2"]);
    expect(p.tasks[0]).toMatchObject({ labels: ["one", "two"], points: 3, sprint: "linear:ENG:1", items: [{ text: "Issue 3", done: false }] });
  });

  it("does not make sprints of the cycles of several teams", async () => {
    const cycle = { id: uuid(51), number: 4, startsAt: "2026-01-05T00:00:00Z", endsAt: "2026-01-19T00:00:00Z" };
    answers((q) => q === "Project" ? { project: { name: "Site" } } : { issues: of([raw(1, { cycle }), raw(2, { identifier: "DES-2", team: { ...team, key: "DES" }, cycle })]) });
    const [p] = (await linear.api!.read(token, [`project:${uuid(3)}`], "en")).projects;
    expect(p.sprints).toBeUndefined();
    expect(p.tasks.map((t) => t.fields["linear-cycle"])).toEqual(["ENG – Cycle 4", "DES – Cycle 4"]);
  });

  it("refuses a wrong key, a partial answer and an unknown project", async () => {
    answers(() => Response.json({ errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }] }, { status: 400 }));
    await expect(linear.api!.projects(token, "en")).rejects.toMatchObject({ statusCode: 400 });
    answers(() => Response.json({ data: { teams: of([]) }, errors: [{ message: "x", extensions: { code: "INTERNAL_SERVER_ERROR" } }] }));
    await expect(linear.api!.projects(token, "en")).rejects.toMatchObject({ statusCode: 502 });
    await expect(linear.api!.projects({ token: "a\nb" }, "en")).rejects.toMatchObject({ statusCode: 400 });
    await expect(linear.api!.read(token, ["team:1"], "en")).rejects.toMatchObject({ statusCode: 400 });
  });

  it("waits when told to slow down", async () => {
    let n = 0;
    answers((q) => ++n === 1 ? Response.json({ errors: [{ extensions: { code: "RATELIMITED" } }] }, { status: 429, headers: { "retry-after": "0" } }) : q === "Teams" ? { teams: of([]) } : { projects: of([]) });
    expect(await linear.api!.projects(token, "en")).toEqual([]);
    expect(n).toBe(3);
  });

  it("sends the key to Linear's storage only", async () => {
    const calls: [string, unknown][] = [];
    migrationTransport.fetch = (async (url: string, init: RequestInit) => {
      calls.push([url, (init.headers as Record<string, string>).authorization]);
      return new Response("data");
    }) as typeof realFetch;
    const file = (url: string, upload = true) => linear.api!.download!(token, { name: "a", url, size: null, upload }, 100);
    expect((await file("https://uploads.linear.app/a"))?.data.toString()).toBe("data");
    expect(await file("https://uploads.linear.app.example.com/a")).toBeNull();
    expect(await file("https://github.com/x", false)).toBeNull();
    expect(calls).toEqual([["https://uploads.linear.app/a", "lin_api_x"]]);
  });
});

describe("Linear's CSV export", () => {
  const HEAD = ["ID", "Team", "Title", "Description", "Status", "Estimate", "Priority", "Project ID", "Project", "Creator", "Assignee", "Labels", "Cycle Number", "Cycle Name", "Cycle Start", "Cycle End", "Created", "Updated", "Started", "Triaged", "Completed", "Canceled", "Archived", "Due Date", "Parent issue", "Initiatives", "Project Milestone ID", "Project Milestone", "SLA Status"];
  const row = (o: Record<string, string>) => HEAD.map((h) => o[h] ?? "");
  const rows = [HEAD,
    row({ ID: "ENG-1", Team: "Engineering", Title: "Login", Status: "QA", Estimate: "3", Priority: "Urgent", Project: "Site", Assignee: "ann@example.com", Labels: "bug, front", "Cycle Number": "1", "Cycle Start": "2026-01-05T00:00:00.000Z", "Cycle End": "2026-01-19T00:00:00.000Z", Created: "Mon Jan 05 2026 10:00:00 GMT+0000 (GMT)", Started: "2026-01-06", "Due Date": "2026-01-20" }),
    row({ ID: "ENG-2", Team: "Engineering", Title: "Form", Status: "Live", Completed: "2026-01-07", "Parent issue": "ENG-1", "Cycle Number": "2", "Cycle Name": "Two", "Cycle Start": "2026-01-19", "Cycle End": "2026-02-02" }),
    row({ ID: "ENG-3", Team: "Engineering", Title: "Next", Status: "Todo", "Cycle Number": "2", "Cycle Name": "Two", "Cycle Start": "2026-01-19", "Cycle End": "2026-02-02", Priority: "No priority" }),
    row({ ID: "ENG-9", Team: "Engineering", Title: "Old", Status: "Todo", Archived: "2025-01-01" }),
    row({ ID: "DES-1", Team: "Design", Title: "Logo", Status: "Todo" })];

  it("gives a project per team, with cycles as sprints", () => {
    const s = linearCsv(rows, "en", "2026-01-21");
    expect(s.projects.map((p) => [p.name, p.tasks.length])).toEqual([["Engineering", 2], ["Design", 1]]);
    const [p] = s.projects;
    expect(p.statuses).toEqual([{ name: "Todo", status: "ready" }, { name: "QA", status: "ongoing" }, { name: "Live", status: "done" }]);
    expect(p.sprints).toEqual([
      { id: "linear:ENG:1", name: "Cycle 1", goal: "", startsOn: "2026-01-05", endsOn: "2026-01-18", status: "closed" },
      { id: "linear:ENG:2", name: "Two", goal: "", startsOn: "2026-01-19", endsOn: "2026-02-02", status: "active" },
    ]);
    expect(p.tasks[0]).toMatchObject({ title: "Login", priority: 1, points: 3, labels: ["bug", "front"], dueDate: "2026-01-20", sprint: "linear:ENG:1", items: [{ text: "Form", done: true }], fields: { "linear-project": "Site", "linear-created": "2026-01-05" } });
    expect(p.tasks[1].priority).toBeNull();
    expect(s.people).toEqual([{ id: "linear:ann@example.com", name: "ann@example.com", email: "ann@example.com" }]);
  });

  it("refuses other files, and one of archived issues only", async () => {
    await expect(async () => linear.file!.read(Buffer.from(toCsv([["Title"], ["A"]])), "a.csv", "en")).rejects.toThrow("not Linear issues");
    expect(() => linearCsv([rows[0], rows[4]], "en")).toThrow("archived");
  });

  it("keeps an issue once when parents turn in a ring", () => {
    const items = [apiItem(raw(1, { parent: { identifier: "ENG-2" } })), apiItem(raw(2, { parent: { identifier: "ENG-1" } }))];
    const [p] = linearSource([{ id: "x", name: "X", within: "", statuses: [], fields: [], items }], "en").projects;
    expect(p.tasks).toHaveLength(1);
  });
});
