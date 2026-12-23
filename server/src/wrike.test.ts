import { afterEach, describe, expect, it } from "vitest";
import { migrationTransport } from "./migrate-http.js";
import type { SourceField } from "./migrate.js";
import { customValue, minutesOf, statusFor, wrike, wrikeSheets } from "./wrike.js";

const realFetch = migrationTransport.fetch;
afterEach(() => {
  migrationTransport.fetch = realFetch;
});

/** Wrike answering by path, on its first data center. */
function answers(routes: Record<string, object[] | ((q: URLSearchParams) => object)>) {
  const asked: string[] = [];
  migrationTransport.fetch = (async (url: string) => {
    const u = new URL(url);
    const path = u.pathname.replace("/api/v4", "");
    asked.push(path);
    const r = routes[path] ?? (path === "/contacts" ? [{ id: "KUANN", firstName: "Ann", lastName: "Lee", profiles: [{ email: "Ann@example.com" }] }] : []);
    return Response.json(typeof r === "function" ? r(u.searchParams) : { data: r });
  }) as typeof realFetch;
  return asked;
}
const folder = (id: string, title: string, childIds: string[] = [], over: object = {}) => ({ id, title, childIds, scope: "WsFolder", ...over });
const task = (id: string, over: object = {}) => ({ id, title: id, status: "Active", customStatusId: "STAT1", parentIds: ["AAAA"], dates: { type: "Backlog" }, ...over });
const token = { token: "t" };

describe("Wrike's values", () => {
  it("give a status by its group", () => {
    expect([["New", "Active"], ["In Progress", "Active"], ["Active", "Active"], ["On Hold", "Deferred"], ["Shipped", "Completed"], ["No", "Cancelled"], ["No", "Canceled"]].map(([n, g]) => statusFor(n, g)))
      .toEqual(["backlog", "ongoing", "ongoing", "blocked", "done", "abandoned", "abandoned"]);
  });

  it("of custom fields follow their type", () => {
    const people = new Map([["KU1", { id: "wrike:KU1", name: "Ann", email: null }]]);
    const value = (v: string, type: string, to: SourceField["type"]) => customValue(v, type, { id: "f", name: "F", type: to }, people);
    expect([value("12.5", "Currency", "number"), value("-3", "Numeric", "number"), value("true", "Checkbox", "checkbox"), value("KU1,KU9", "Contacts", "text"), value('["a","b"]', "Multiple", "multiselect"), value("a,b", "Multiple", "text"), value("2026-01-05", "Date", "date"), value(" ", "Text", "text")])
      .toEqual([12.5, -3, true, "Ann", ["a", "b"], "a, b", "2026-01-05", null]);
    expect([minutesOf("1h 30m"), minutesOf("1.5h"), minutesOf("2"), minutesOf("1d"), minutesOf("")]).toEqual([90, 90, 120, 480, null]);
  });
});

describe("Wrike's API", () => {
  it("brings a folder with those inside it, but the ones chosen too", async () => {
    answers({
      "/folders": [folder("AAAA", "Work", ["BBBB", "CCCC"], { space: true }), folder("BBBB", "Site"), folder("CCCC", "App")],
      "/workflows": [{ id: "W", customStatuses: [{ id: "STAT1", name: "New", group: "Active" }, { id: "STAT9", name: "Old", group: "Completed", hidden: true }] }],
      "/spaces/AAAA/workflows": [{ id: "W2", customStatuses: [{ id: "STAT2", name: "Review", group: "Active" }] }],
      "/folders/AAAA/tasks": (q) => (q.get("nextPageToken") ? { data: [task("TSK3", { parentIds: ["CCCC"], customStatusId: "STAT2" })] } : { data: [task("TSK1"), task("TSK2", { parentIds: ["BBBB"] })], nextPageToken: "n" }),
      "/folders/BBBB/tasks": [task("TSK2", { parentIds: ["BBBB"], dates: { type: "Milestone", due: "2026-02-03T17:00:00" } })],
    });
    const s = await wrike.api!.read(token, ["AAAA", "BBBB"], "en");
    expect(s.projects.map((p) => [p.name, p.tasks.map((t) => t.title)])).toEqual([["Work", ["TSK1", "TSK3"]], ["Site", ["TSK2"]]]);
    expect(s.projects[0].statuses).toEqual([{ name: "New", status: "backlog" }, { name: "Review", status: guess("Review") }]);
    expect(s.projects[0].tasks[1].fields["wrike-folder"]).toBe("App");
    expect(s.projects[1].tasks[0]).toMatchObject({ type: "Milestone", dueDate: "2026-02-03", startDate: null });
  });

  it("links tasks by their kind of dependency", async () => {
    answers({
      "/folders": [folder("AAAA", "Work")],
      "/folders/AAAA/tasks": [task("TSK1", { dependencyIds: ["DEP1", "DEP2"] }), task("TSK2", { dependencyIds: ["DEP1"] }), task("TSK3", { dependencyIds: ["DEP2"] })],
      "/dependencies/DEP1,DEP2": [{ predecessorId: "TSK1", successorId: "TSK2", relationType: "FinishToStart" }, { predecessorId: "TSK1", successorId: "TSK3", relationType: "StartToStart" }],
    });
    const [p] = (await wrike.api!.read(token, ["AAAA"], "en")).projects;
    expect(p.tasks.map((t) => [t.waitsFor, t.related])).toEqual([[[], []], [["wrike:TSK1"], []], [[], ["wrike:TSK1"]]]);
    expect(p.statuses).toEqual([{ name: "Active", status: "ongoing" }]);
  });

  it("tells a refused token from no answer, and refuses unknown folders", async () => {
    migrationTransport.fetch = (async () => Response.json({ error: "not_authorized" }, { status: 401 })) as typeof realFetch;
    await expect(wrike.api!.projects({ token: "t" }, "en")).rejects.toMatchObject({ statusCode: 400 });
    migrationTransport.fetch = (async () => { throw new Error("down"); }) as typeof realFetch;
    await expect(wrike.api!.projects({ token: "t" }, "en")).rejects.toMatchObject({ statusCode: 502 });
    answers({ "/folders": [folder("AAAA", "Work")] });
    await expect(wrike.api!.read({ token: "t" }, ["../x"], "en")).rejects.toThrow("Unknown project");
    expect(await wrike.api!.download!({ token: "t" }, { id: "../x", name: "a", url: "", size: null, upload: true }, 10)).toBeNull();
  });
});

const guess = (name: string) => statusFor(name, "Active");

describe("Wrike's Excel export", () => {
  const HEAD = ["Key", "Parent task", "Title", "Workflow", "Status", "Custom status", "Priority", "Assigned To", "Start Date", "Duration", "Duration (Hours)", "Effort", "Time Spent (Hours)", "End Date", "Depends On", "Start Date Constraint", "Description", "Budget code"];
  const row = (o: Record<string, string>) => HEAD.map((h) => o[h] ?? "");
  const rows = [HEAD,
    row({ Key: "1", Title: "/Launch/", Status: "Green" }),
    row({ Key: "2", Title: "Plan", Status: "Active", "Custom status": "In Progress", Priority: "High", "Assigned To": "Ann Lee, bob@example.com", "Start Date": "2026-05-04", "End Date": "05/08/2026", Effort: "1h 30m", "Time Spent (Hours)": "2.5", Description: "Why", "Budget code": "12" }),
    row({ Key: "3", "Parent task": "Plan", Title: "Draft", Status: "Completed", "Custom status": "Live" }),
    row({ Key: "4", "Parent task": "Plan / Draft", Title: "Read", Status: "Active", "Custom status": "In Progress" }),
    row({ Key: "5", Title: "/Launch/Phase 2/" }),
    row({ Key: "6", Title: "Ship", Status: "Deferred", "Custom status": "On Hold", Priority: "Normal", "Depends On": "2FS+3d, 7SS" }),
    row({ Key: "7", Title: "Party", Status: "Active", "Custom status": "In Progress" }),
    row({ Key: "2", Title: "Plan", Status: "Active", "Custom status": "In Progress" })];

  it("gives folders, sub-tasks, dependencies and time", () => {
    const s = wrikeSheets([{ name: "Info", rows: [["x"]] }, { name: "Tasks", rows }], "export.xlsx", "en");
    const [p] = s.projects;
    expect(p.name).toBe("Launch");
    expect(p.tasks.map((t) => t.title)).toEqual(["Plan", "Ship", "Party"]);
    const [plan, ship, party] = p.tasks;
    expect(plan).toMatchObject({ priority: 2, startDate: "2026-05-04", dueDate: "2026-05-08", estimateMinutes: 90, description: "Why", items: [{ text: "Draft", done: true }, { text: "Draft › Read", done: false }], time: [{ person: null, minutes: 150 }] });
    expect(plan.fields).toMatchObject({ "wrike-others": "bob@example.com" });
    expect(ship).toMatchObject({ priority: null, waitsFor: [plan.id], related: [party.id], fields: { "wrike-folder": "Phase 2" } });
    expect(p.statuses).toEqual([{ name: "In Progress", status: "ongoing" }, { name: "On Hold", status: "blocked" }, { name: "Live", status: "done" }]);
    expect(p.fields.find((f) => f.name === "Budget code")).toMatchObject({ type: "number" });
    expect(wrikeSheets([{ name: "Tasks", rows }], "other.xlsx", "en").projects[0].tasks.map((t) => t.id)).toEqual(p.tasks.map((t) => t.id));
  });

  it("refuses other files", () => {
    expect(() => wrikeSheets([{ name: "a", rows: [["Title"], ["A"]] }], "a.xlsx", "en")).toThrow("not a Wrike project");
    expect(() => wrikeSheets([{ name: "a", rows: rows.slice(0, 2) }], "a.xlsx", "en")).toThrow("holds no task");
    expect(() => wrike.file!.read(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), "a.xls", "en")).toThrow("old Excel format");
  });
});
