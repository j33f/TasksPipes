import { afterEach, describe, expect, it } from "vitest";
import { migrationTransport } from "./migrate-http.js";
import { columnsBy, resolvePlan, type SourcePerson } from "./migrate.js";
import { boardLines, monday, mondayExport, mondaySource, type MondayBoard } from "./monday.js";

const col = (id: string, title: string, type: string, settings: object = {}) => ({ id, title, type, archived: false, settings });
const STATUS = { labels: [{ label: "Done", index: 1, is_done: true }, { label: "Working on it", index: 0 }, { label: "", index: 5 }, { label: "Old", index: 6, is_deactivated: true }] };
const board = (over: Partial<MondayBoard> = {}): MondayBoard => ({
  id: "1", name: "Launch", description: "About", groups: [{ title: "Phase 1" }, { title: "Phase 2" }],
  columns: [
    col("name", "Name", "name"), col("subs", "Subitems", "subtasks"), col("st", "Status", "status", STATUS),
    col("pr", "Priority", "status", { labels: [{ label: "High", index: 0 }, { label: "Someday", index: 1 }] }),
    col("pp", "Owner", "people"), col("tl", "Timeline", "timeline"), col("n", "Budget", "numbers"), col("dd", "Teams", "dropdown", { labels: [{ label: "Red" }, { label: "Blue" }] }),
    col("tg", "Tags", "tags"), col("dep", "Dependent on", "dependency"), col("ck", "Approved", "checkbox"), col("f", "Files", "file"),
  ],
  items: [
    {
      id: "11", name: "Prepare", created_at: "2026-01-02T10:00:00Z", group: { title: "Phase 1" },
      column_values: [
        { id: "st", type: "status", label: "Working on it" }, { id: "pr", type: "status", label: "High" },
        { id: "pp", type: "people", text: "Bob, Ann", persons_and_teams: [{ id: "77", kind: "person" }, { id: "78", kind: "person" }] },
        { id: "tl", type: "timeline", from: "2026-02-01", to: "2026-02-10" }, { id: "n", type: "numbers", number: 12.5 },
        { id: "dd", type: "dropdown", values: [{ label: "Red" }, { label: "Blue" }] }, { id: "tg", type: "tags", tags: [{ name: "web" }] },
        { id: "ck", type: "checkbox", checked: true }, { id: "f", type: "file", files: [{ __typename: "FileLinkValue", name: "Doc", url: "https://docs.example.com/x" }] },
      ],
      assets: [{ id: "501", name: "a.png", url: "https://acme.monday.com/protected/a.png", file_size: 4 }],
      updates: [{
        id: "u1", body: "<p>Hello <strong>you</strong></p>", created_at: "2026-01-03T10:00:00Z", creator: { name: "Bob" }, assets: [{ id: "501", name: "a.png", url: "x" }],
        replies: [{ body: "Hi", created_at: "2026-01-04T10:00:00Z", creator: { name: "Ann" } }],
      }],
      subitems: [{
        id: "12", name: "Draft", assets: [], updates: [{ body: "<p>sub</p>", created_at: "2026-01-05T10:00:00Z", creator: { name: "Bob" } }],
        column_values: [{ id: "s", type: "status", label: "Done", is_done: true }, { id: "p", type: "people", persons_and_teams: [{ id: "77", kind: "person" }] }, { id: "d", type: "date", date: "2026-02-03" }],
      }],
    },
    {
      id: "13", name: "Ship", group: { title: "Phase 2" }, column_values: [
        { id: "st", type: "status", label: null }, { id: "pr", type: "status", label: "Someday" }, { id: "dep", type: "dependency", linked_item_ids: ["12"] },
      ],
    },
  ],
  ...over,
});
const users = new Map<string, SourcePerson>([["77", { id: "monday:77", name: "Bob", email: "bob@example.com" }], ["78", { id: "monday:78", name: "Ann", email: null }]]);

describe("monday.com's API", () => {
  it("reads items by the type and name of their columns", () => {
    const { people, projects: [p] } = mondaySource([board()], users, "en");
    expect(people).toEqual([users.get("77")]);
    expect(p.statuses).toEqual([{ name: "No status", status: "backlog" }, { name: "Working on it", status: "ongoing" }, { name: "Done", status: "done" }]);
    const [prepare, ship] = p.tasks;
    expect(prepare).toMatchObject({
      id: "monday:11", status: "Working on it", assignee: "monday:77", startDate: "2026-02-01", dueDate: "2026-02-10", priority: 2, labels: ["web"],
      items: [{ text: "Draft (Bob, 2026-02-03)", done: true }],
      fields: { "monday-group": "Phase 1", pp: "Bob, Ann", n: 12.5, dd: ["Red", "Blue"], ck: true, "monday-created": "2026-01-02" },
    });
    expect(prepare.comments.map((c) => [c.author, c.text])).toEqual([["Bob", "Hello **you**"], ["Ann", "Hi"], ["Bob", "**Draft**\n\nsub"]]);
    expect(prepare.attachments.map((a) => [a.name, a.upload])).toEqual([["a.png", true], ["Doc", false]]);
    // A sub-item's links are its item's; a priority in one's own words stays a field.
    expect(ship).toMatchObject({ status: "No status", waitsFor: ["monday:11"], priority: null, fields: { pr: "Someday" } });
  });

  it("may take its columns from the groups instead", () => {
    const { projects: [p] } = mondaySource([board()], users, "en");
    expect(p.columnsFrom).toContain("monday-group");
    const by = columnsBy(p, "monday-group");
    expect(by.statuses.map((s) => s.name)).toEqual(["Phase 1", "Phase 2"]);
    expect(by.tasks.map((t) => [t.status, t.fields["columns-status"], t.fields["monday-group"]])).toEqual([["Phase 1", "Working on it", undefined], ["Phase 2", undefined, undefined]]);
    expect(columnsBy(p, "n")).toBe(p);

    const plan = resolvePlan({ people: [], projects: [p] }, { projects: [{ id: p.id, columnsFrom: "monday-group" }] }, { lang: "en", members: [], pipes: [], kinds: () => true, previous: new Map() });
    expect(plan.projects[0]).toMatchObject({ columnsFrom: "monday-group", columnsFromChoices: expect.arrayContaining([{ id: "", label: "Status" }, { id: "monday-group", label: "Group" }]) });
    expect(plan.projects[0].columns.map((c) => c.status)).toEqual(["Phase 1", "Phase 2"]);
    expect(plan.projects[0].fields.map((f) => f.name)).toContain("Status");
  });

  it("without a status column, takes the groups", () => {
    const b = board();
    const { projects: [p] } = mondaySource([{ ...b, columns: b.columns.filter((c) => c.type !== "status") }], users, "en");
    expect(p.tasks.map((t) => t.status)).toEqual(["Phase 1", "Phase 2"]);
    expect(p.columnsFrom).toBeUndefined();
  });
});

describe("monday.com's limits", () => {
  const real = migrationTransport.fetch;
  afterEach(() => {
    migrationTransport.fetch = real;
  });
  const failure = (code: string, more: object = {}, status = 200) => Response.json({ errors: [{ message: code, extensions: { code, ...more } }] }, { status });
  const item = (id: number) => ({ id: String(id), name: `Item ${id}`, group: { title: "Phase 1" }, column_values: [], assets: [], updates: [], subitems: [] });

  it("reads smaller pages when a request is too heavy, waits when told to, and reads every update", async () => {
    const limits: number[] = [];
    let waited = false;
    migrationTransport.fetch = async (_url, init) => {
      const { query, variables } = JSON.parse(String(init!.body));
      expect((init!.headers as Record<string, string>)["API-Version"]).toBe("2026-10");
      if (query.includes("columns {")) return Response.json({ data: { boards: [{ id: "1", name: "B", groups: [], columns: [] }] } });
      if (query.includes("updates(limit: 100")) {
        return Response.json({ data: { items: [{ updates: Array.from({ length: variables.page === 1 ? 100 : 3 }, (_, n) => ({ body: `u${n}`, creator: null })) }] } });
      }
      limits.push(variables.limit);
      if (variables.limit > 25) return failure("REQUEST_MAX_COMPLEXITY_EXCEEDED");
      if (!variables.cursor) return Response.json({ data: { boards: [{ items_page: { cursor: "next", items: [{ ...item(1), updates: Array.from({ length: 25 }, () => ({ body: "x" })) }] } }] } });
      if (!waited) {
        waited = true;
        return failure("COMPLEXITY_BUDGET_EXHAUSTED", { retry_in_seconds: 0 }, 429);
      }
      return Response.json({ data: { next_items_page: { cursor: null, items: [item(2)] } } });
    };
    const { projects: [p] } = await monday.api!.read({ token: "t" }, ["1"], "en");
    expect(limits).toEqual([50, 25, 25, 25]);
    expect(p.tasks.map((t) => t.comments.length)).toEqual([103, 0]);
  });

  it("says why it stops", async () => {
    migrationTransport.fetch = async () => failure("DAILY_LIMIT_EXCEEDED", {}, 429);
    await expect(monday.api!.projects({ token: "t" }, "en")).rejects.toThrow("daily number of requests");
    migrationTransport.fetch = async () => new Response("no", { status: 401 });
    await expect(monday.api!.projects({ token: "t" }, "en")).rejects.toThrow("refused the connection");
    migrationTransport.fetch = async () => Response.json({ data: { boards: [{ items_page: null }] }, errors: [{ message: "x", extensions: { code: "INTERNAL" } }] });
    await expect(monday.api!.read({ token: "t" }, ["1"], "en")).rejects.toThrow("answered with an error");
  });
});

const HEAD = ["Name", "Subitems", "Owner", "Status", "Timeline - Start", "Timeline - End", "Budget"];
const SHEET = [
  ["Launch"], [], ["Phase 1"], HEAD,
  ["Prepare", "Draft, Check", "Bob, Ann", "Working on it", "2026-02-01", "2026-02-10", "12"],
  ["Subitems", "Name", "Owner", "Status", "Date"],
  ["", "Draft", "Bob", "Done", "2026-02-03"],
  ["", "Check", "", "", ""],
  ["Only a name"],
  ["", "", "", "", "", "", "12"],
  [], ["Phase 2"], HEAD,
  ["Ship", "", "", "Done", "", "", "3"],
];

describe("monday.com's Excel export", () => {
  it("reads groups, items and their sub-items", () => {
    expect(boardLines(SHEET)!.lines.map((l) => [l.group, l.row[0], l.subs.length])).toEqual([["Phase 1", "Prepare", 2], ["Phase 1", "Only a name", 0], ["Phase 2", "Ship", 0]]);
    const updates = [["Item ID", "Item Name", "Content Type", "User", "Created At", "Update Content"], ["1", "Ship", "Update", "Bob", "05/Jan/2026 10:00:00 AM", "Shipped!"]];
    const { people, projects } = mondayExport([{ name: "launch", rows: SHEET }, { name: "updates", rows: updates }], "en");
    expect(people.map((x) => x.name)).toEqual(["Bob"]);
    expect(projects).toHaveLength(1);
    const [prepare, only, ship] = projects[0].tasks;
    expect(projects[0].name).toBe("Launch");
    expect(prepare).toMatchObject({
      status: "Working on it", assignee: "monday:bob", startDate: "2026-02-01", dueDate: "2026-02-10",
      items: [{ text: "Draft (Bob, 2026-02-03)", done: true }, { text: "Check", done: false }], fields: { "monday-group": "Phase 1", xlsx2: "Bob, Ann", xlsx6: "12" },
    });
    expect(only.status).toBe("No status");
    expect(ship).toMatchObject({ status: "Done", comments: [{ author: "Bob", date: "2026-01-05", text: "Shipped!" }] });
    expect(new Set(projects[0].tasks.map((t) => t.id)).size).toBe(3);
  });

  it("refuses another workbook", () => {
    expect(() => mondayExport([{ name: "x", rows: [["Title", "Status"], ["A", "B"]] }], "en")).toThrow("not a monday.com board");
    expect(() => mondayExport([], "en")).toThrow("not a monday.com board");
  });
});
