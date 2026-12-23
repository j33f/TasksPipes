import { afterEach, describe, expect, it } from "vitest";
import { migrationTransport } from "./migrate-http.js";
import { columnsBy } from "./migrate.js";
import { planner, plannerSheets } from "./planner.js";

const realFetch = migrationTransport.fetch;
afterEach(() => {
  migrationTransport.fetch = realFetch;
});

/** Microsoft Graph answering by path; anything else is forbidden. */
function graph(routes: Record<string, object>) {
  migrationTransport.fetch = (async (url: string) => {
    const u = new URL(url);
    const r = routes[u.pathname.replace("/v1.0", "") + (u.searchParams.has("$skiptoken") ? "+" : "")];
    return r ? Response.json(Array.isArray(r) ? { value: r } : r) : Response.json({}, { status: 403 });
  }) as typeof realFetch;
}
const token = { token: "t" };

describe("Planner through Microsoft Graph", () => {
  it("offers the plans of one's teams, those shared and those of one's tasks, once each", async () => {
    graph({
      "/me/joinedTeams": [{ id: "G1", displayName: "Sales" }, { id: "G2", displayName: "Closed" }],
      "/groups/G1/planner/plans": [{ id: "P1", title: "Fair" }],
      "/me/planner/plans": [{ id: "P1", title: "Fair" }, { id: "P2", title: "Own" }],
      "/me/planner/tasks": [{ planId: "P2" }, { planId: "P3" }, { planId: "P4" }],
      "/planner/plans/P3": { id: "P3", title: "Elsewhere" },
    });
    expect(await planner.api!.projects(token, "en")).toEqual([{ id: "P3", name: "Elsewhere" }, { id: "P2", name: "Own" }, { id: "P1", name: "Sales › Fair" }]);
  });

  it("reads every page, in Planner's order, with links, labels and people", async () => {
    graph({
      "/planner/plans/P1": { id: "P1", title: "Fair" },
      "/planner/plans/P1/details": { categoryDescriptions: { category1: "Print", category2: null } },
      "/planner/plans/P1/buckets": [{ id: "B2", name: "Doing", orderHint: "a" }, { id: "B1", name: "Ideas", orderHint: "Z" }],
      "/planner/plans/P1/tasks": { value: [{ id: "T2", title: "Two", bucketId: "B2", percentComplete: 100, priority: 5, orderHint: "b", assignments: { left: {} } }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/planner/plans/P1/tasks?$skiptoken=2" },
      "/planner/plans/P1/tasks+": [{ id: "T1", title: "One", bucketId: "B1", percentComplete: 0, priority: 3, orderHint: "a", startDateTime: "2026-03-01T08:00:00Z", assignments: { ann: {}, bob: {} }, appliedCategories: { category1: true, category2: true }, referenceCount: 1 }],
      "/planner/tasks/T1/details": { checklist: { a: { title: "last", orderHint: "b" }, b: { title: "first", isChecked: true, orderHint: "B" } }, references: { "https%3A//contoso%2Esharepoint%2Ecom/a%2520b%2Epptx": { alias: "Slides" } } },
      "/users/ann": { displayName: "Ann", mail: null, userPrincipalName: "Ann@example.com" },
      "/users/bob": { displayName: "Bob", mail: "bob@example.com" },
    });
    const s = await planner.api!.read(token, ["P1"], "en");
    const [p] = s.projects;
    expect(p.statuses).toEqual([{ name: "Ideas", status: "backlog" }, { name: "Doing", status: "ongoing" }, { name: "Completed", status: "done" }]);
    const [one, two] = p.tasks;
    expect(one).toMatchObject({ id: "planner:T1", status: "Ideas", priority: 2, startDate: "2026-03-01", labels: ["Print", "Label 2"], items: [{ text: "first", done: true }, { text: "last", done: false }], attachments: [{ name: "Slides", url: "https://contoso.sharepoint.com/a%20b.pptx", upload: false }], fields: { "planner-others": "Bob" } });
    expect(two).toMatchObject({ status: "Completed", priority: 3, fields: { "planner-bucket": "Doing" } });
    expect(s.people).toEqual([{ id: "planner:ann", name: "Ann", email: "ann@example.com" }, { id: "planner:left", name: "? (left)", email: null }]);
    // The columns may come from the progress.
    const by = columnsBy(p, "planner-progress");
    expect(by.statuses).toEqual([{ name: "Not started", status: "backlog" }, { name: "In progress", status: "ongoing" }, { name: "Completed", status: "done" }]);
    expect(by.fields[0].name).toBe("Bucket");
    for (const lang of ["fr", "es", "pt", "pt-BR", "de", "it"] as const) {
      expect(columnsBy((await planner.api!.read(token, ["P1"], lang)).projects[0], "planner-progress").statuses.map((x) => x.status)).toEqual(["backlog", "ongoing", "done"]);
    }
  });

  it("refuses a bad token and ids that are not plans", async () => {
    graph({});
    await expect(planner.api!.projects(token, "en")).rejects.toMatchObject({ statusCode: 400 });
    await expect(planner.api!.read(token, ["../me"], "en")).rejects.toThrow("Unknown project");
  });
});

describe("Planner's Excel export", () => {
  const id = (n: number) => `abcdefghijklmnopqrstuvwxyz0${n}`;
  const EN = ["Task ID", "Task Name", "Bucket Name", "Progress", "Priority", "Assigned To", "Created By", "Created Date", "Start Date", "Due Date", "Late", "Completed Date", "Completed By", "Description", "Completed Checklist Items", "Checklist Items", "Labels"];
  const one = [id(1), "Plan", "To do", "In progress", "Urgent", "Ann Lee;Bob", "Ann Lee", "02/01/2026", "", "05/08/2026", "false", "", "", "Why", "1/2", "a;b", "Print;Web"];
  const two = [id(2), "Ship", "To do", "Completed", "Low", "", "Ann Lee", "02/03/2026", "", "", "false", "02/04/2026", "Bob", "", "2/2", "c;d", ""];

  it("gives buckets, labels, checklists and the plan's id", () => {
    const [p] = plannerSheets([{ name: "Plan name", rows: [["Plan name", "Fair"], ["Plan ID", id(9)], ["Date of export", "05/01/2026"]] }, { name: "Tasks", rows: [EN, one, two] }], "x.xlsx", "en").projects;
    expect([p.id, p.name, p.statuses.map((s) => s.name)]).toEqual([`planner:${id(9)}`, "Fair", ["To do", "Completed"]]);
    expect(p.tasks[0]).toMatchObject({ id: `planner:${id(1)}`, status: "To do", priority: 1, dueDate: "2026-05-08", labels: ["Print", "Web"], items: [{ text: "a", done: false }, { text: "b", done: false }], description: "Why\n\nChecklist items done in Planner: 1 of 2", fields: { "planner-created": "2026-02-01", "planner-others": "Bob" } });
    expect(p.tasks[1]).toMatchObject({ status: "Completed", priority: 4, items: [{ text: "c", done: true }, { text: "d", done: true }] });
  });

  it("is read in another language, by the place of its columns", () => {
    const fr = ["ID", "Nom", "Compartiment", "Avancement", "Priorité", "Attribué à", "Créé par", "Créé le", "Début", "Échéance", "Récurrente", "En retard", "Fin", "Terminé par", "Éléments terminés", "Éléments", "Étiquettes", "Description"];
    const row = [id(1), "Plan", "À faire", "En cours", "Urgent", "Ann", "Ann", "13/02/2026", "", "08/05/2026", "false", "false", "", "", "1/2", "a;b", "Web", "Pourquoi"];
    const [p] = plannerSheets([{ name: "Tâches", rows: [["Nom du plan", "Salon"], ["ID du plan", id(9)], [], fr, row] }], "x.xlsx", "fr").projects;
    expect([p.id, p.name]).toEqual([`planner:${id(9)}`, "Salon"]);
    expect(p.tasks[0]).toMatchObject({ status: "À faire", dueDate: "2026-05-08", labels: ["Web"], items: [{ text: "a", done: false }, { text: "b", done: false }] });
    expect(p.tasks[0].description).toMatch(/^Pourquoi/);
  });

  it("refuses other files", () => {
    expect(() => plannerSheets([{ name: "a", rows: [["Title"], ["A"]] }], "a.xlsx", "en")).toThrow("not a Planner plan");
    expect(() => plannerSheets([{ name: "a", rows: [EN] }], "a.xlsx", "en")).toThrow("holds no task");
  });
});
