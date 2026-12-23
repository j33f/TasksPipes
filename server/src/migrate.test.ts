import { describe, expect, it } from "vitest";
import { fieldValue, guessStatus, matchColumn, mirrorColumns, priorityOf, resolvePlan, type Source } from "./migrate.js";
import { headerRole, sheetProject, trelloSource } from "./migrate-sources.js";
import { toolFetch, migrationTransport } from "./migrate-http.js";
import { pipeTypeById } from "./pipeTypes.js";

describe("statuses of other tools", () => {
  it("are guessed from their names, in several languages", () => {
    expect(["To Do", "En cours", "In Review", "Bloqué", "Terminé", "Won't do", "Idées", "Erledigt", "Something"].map(guessStatus))
      .toEqual(["ready", "ongoing", "ongoing", "blocked", "done", "abandoned", "backlog", "done", "backlog"]);
  });

  it("become the columns of a copied model, a done column added when missing", () => {
    const { columns, of } = mirrorColumns([{ name: "Backlog" }, { name: "Doing" }, { name: "doing " }], "en");
    expect(columns.map((c) => [c.id, c.label, c.status])).toEqual([["c1", "Backlog", "backlog"], ["c2", "Doing", "ongoing"], ["c3", "Done", "done"]]);
    expect(of.get("doing")).toBe("c2");
    // More statuses than a model holds: the others join a column of the same status.
    const many = mirrorColumns(Array.from({ length: 20 }, (_, i) => ({ name: `Step ${i}`, status: i === 19 ? ("done" as const) : undefined })), "en");
    expect(many.columns).toHaveLength(15);
    expect(many.of.get("step 18")).toBe("c1");
  });

  it("go to the column of an existing type named the same, else of the same status", () => {
    const columns = pipeTypeById("general")!.columns;
    expect(matchColumn(columns, { name: "Bloqué" })).toBe("blocked");
    expect(matchColumn(columns, { name: "QA" })).toBe("ongoing");
    expect(matchColumn(columns, { name: "Weird", status: "done" })).toBe("done");
  });
});

describe("values of other tools", () => {
  it("priorities", () => {
    expect(["Highest", "High", "P3", "low", "2", "", "whatever"].map(priorityOf)).toEqual([1, 2, 3, 4, 2, null, null]);
  });

  it("fit the field they go to, or say they do not", () => {
    const select = { id: "s", label: "Size", type: "select" as const, options: ["Small", "Large"] };
    expect(fieldValue(select, "large", () => null)).toBe("Large");
    expect(fieldValue(select, "Huge", () => null)).toBeUndefined();
    expect(fieldValue({ id: "n", label: "N", type: "number" }, "1 200,5", () => null)).toBe(1200.5);
    expect(fieldValue({ id: "d", label: "D", type: "date" }, "31/01/2026", () => null)).toBe("2026-01-31");
    expect(fieldValue({ id: "c", label: "C", type: "checkbox" }, true, () => null)).toBe(true);
    expect(fieldValue({ id: "u", label: "U", type: "user" }, "Bob", (n) => (n === "Bob" ? "uuid-bob" : null))).toBe("uuid-bob");
  });
});

describe("spreadsheets", () => {
  it("recognise their columns in several languages", () => {
    expect(["Titre", "Statut", "Assigné à", "Échéance", "Priorité", "Story Points", "Étiquettes", "Clé", "Budget"].map(headerRole))
      .toEqual(["title", "status", "assignee", "dueDate", "priority", "points", "labels", "id", null]);
  });

  it("become a project: other columns as fields of the type their values suggest", () => {
    const people = new Map();
    const p = sheetProject("s", "Sheet", [
      ["Name", "State", "Owner", "Team", "Cost", "When"],
      ["A", "Todo", "ana@example.com", "Red", "10", "2026-01-02"],
      ["B", "Doing", "Ana", "Red", "12", ""],
      ["B", "Doing", "", "Blue", "", ""],
      ["C", "", "", "Blue", "", ""],
      ["", "ignored: no title", "", "", "", ""],
    ], people)!;
    expect(p.tasks.map((t) => [t.title, t.status])).toEqual([["A", "Todo"], ["B", "Doing"], ["B", "Doing"], ["C", "Todo"]]);
    expect(p.fields.map((f) => [f.name, f.type, f.options])).toEqual([["Team", "select", ["Red", "Blue"]], ["Cost", "number", undefined], ["When", "date", undefined]]);
    // Two identical lines stay two tasks, each with its own id.
    expect(new Set(p.tasks.map((t) => t.id)).size).toBe(4);
    expect([...people.values()]).toEqual([{ id: "person:ana@example.com", name: "ana", email: "ana@example.com" }, { id: "person:ana", name: "Ana", email: null }]);
    expect(sheetProject("s", "No title", [["Foo"], ["bar"]], new Map())).toBeNull();
  });
});

describe("Trello boards", () => {
  it("keep open cards of open lists, in order", () => {
    const s = trelloSource([{
      id: "b", name: "B",
      lists: [{ id: "l2", name: "Two", pos: 2 }, { id: "l1", name: "One", pos: 1 }, { id: "l3", name: "Gone", closed: true }],
      cards: [{ id: "c2", name: "Second", idList: "l2" }, { id: "c1", name: "First", idList: "l1", labels: [{ name: "", color: "green" }] }, { id: "c3", name: "X", idList: "l3" }],
    }], "en");
    expect(s.projects[0].statuses.map((x) => x.name)).toEqual(["One", "Two"]);
    expect(s.projects[0].tasks.map((t) => [t.id, t.title, t.labels])).toEqual([["trello:c1", "First", ["green"]], ["trello:c2", "Second", []]]);
  });
});

describe("plans", () => {
  const source: Source = {
    people: [{ id: "p1", name: "Bob Durand", email: "BOB@example.com" }, { id: "p2", name: "Nobody", email: null }],
    projects: [{ id: "x", name: "X", statuses: [{ name: "Doing" }], fields: [], tasks: [] }],
  };
  const ctx = { lang: "en", members: [{ id: "u-bob", name: "Robert", email: "bob@example.com" }], pipes: [], kinds: () => true, previous: new Map() };

  it("find people by e-mail first, and keep the choices made", () => {
    expect(resolvePlan(source, undefined, ctx).people.map((p) => p.match)).toEqual(["u-bob", "none"]);
    expect(resolvePlan(source, { people: { p1: "none" } }, ctx).people[0].match).toBe("none");
    // A choice naming someone who is not a member is not kept.
    expect(resolvePlan(source, { people: { p2: "u-stranger" } }, ctx).people[1].match).toBe("none");
  });

  it("refuse a pipe type the person may not use", () => {
    const plan = resolvePlan(source, { projects: [{ id: "x", kind: "general" }] }, { ...ctx, kinds: () => false });
    expect(plan.projects[0].kind).toBe("mirror");
  });
});

describe("requests to the tools", () => {
  it("only reach the tool's hosts, over HTTPS", async () => {
    const seen: string[] = [];
    const real = migrationTransport.fetch;
    migrationTransport.fetch = async (url) => {
      seen.push(url);
      if (url.endsWith("/start")) return new Response("", { status: 302, headers: { location: "https://evil.example/steal" } });
      return new Response("ok");
    };
    try {
      await expect(toolFetch(["api.example.com"], "https://evil.example/x")).rejects.toThrow("not one of the tool's");
      await expect(toolFetch(["api.example.com"], "http://api.example.com/x")).rejects.toThrow("not one of the tool's");
      await expect(toolFetch(["api.example.com"], "https://api.example.com:8443/x")).rejects.toThrow("not one of the tool's");
      await expect(toolFetch(["api.example.com"], "https://api.example.com/start")).rejects.toThrow("not one of the tool's");
      expect(seen).toEqual(["https://api.example.com/start"]);
    } finally {
      migrationTransport.fetch = real;
    }
  });
});
