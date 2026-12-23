import { describe, expect, it } from "vitest";
import { apiItem, asanaCsv, asanaSource } from "./asana.js";
import { htmlToMarkdown } from "./html-text.js";
import { parseCsv } from "./csv.js";

describe("Asana's rich text", () => {
  it("becomes Markdown", () => {
    expect(htmlToMarkdown(
      '<body><h1>Goal</h1>Make it <strong>fast</strong> &amp; <em>nice</em>\nsee <a href="https://example.com/a?b=1&amp;c=2">docs</a>\n\nThen:\n<ul><li>one<ol><li>nested</li></ol></li><li>two</li></ul>'
      + '<pre data-language="js">let a = 1 &lt; 2;\nlet b;</pre><blockquote>said</blockquote><hr/><table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table></body>',
    )).toBe([
      "# Goal", "Make it **fast** & _nice_  \nsee [docs](https://example.com/a?b=1&c=2)", "Then:", "- one\n  1. nested\n- two",
      "```js\nlet a = 1 < 2;\nlet b;\n```", "> said", "---", "| A | B |\n| --- | --- |\n| 1 | 2 |",
    ].join("\n\n"));
    expect(htmlToMarkdown("")).toBe("");
  });

  it("takes what is badly closed, and no script address", () => {
    expect(htmlToMarkdown('<body>a <strong>b</em> c</body> <a href="javascript:alert(1)">d</a>')).not.toContain("javascript");
    expect(htmlToMarkdown("<".repeat(1000))).toBe("");
    expect(htmlToMarkdown("<ul><li>".repeat(5000) + "x")).toBeTypeOf("string");
  });
});

const field = (gid: string, name: string, type: string, value: object) => ({ gid, name, type, representation_type: type, enabled: true, ...value });
const raw = (gid: string, over: object = {}) => ({
  gid, name: `Task ${gid}`, completed: false, memberships: [{ project: { gid: "9" }, section: { name: "To do" } }, { project: { gid: "8" }, section: { name: "Elsewhere" } }], ...over,
});

describe("Asana's API", () => {
  it("reads a task with its fields", () => {
    const defs = new Map();
    const item = apiItem(raw("1", {
      assignee: { gid: "77", name: "Bob" }, due_at: "2026-03-01T22:00:00.000Z", tags: [{ name: "web" }], resource_subtype: "milestone", dependencies: [{ gid: "2" }],
      custom_fields: [
        field("11", "Stage", "enum", { enum_options: [{ name: "A" }, { name: "B" }], enum_value: { name: "B" } }),
        field("12", "Teams", "multi_enum", { enum_options: [{ name: "X" }, { name: "Y" }], multi_enum_values: [{ name: "X" }, { name: "Y" }] }),
        field("13", "Budget", "number", { number_value: 12.5 }),
        field("14", "Launch", "date", { date_value: { date: "2026-04-02" } }),
        field("15", "Estimated time", "number", { number_value: 90, format: "duration" }),
        field("16", "Empty", "text", { text_value: null, display_value: null }),
      ],
    }), "9", "en", defs);
    expect(item).toMatchObject({
      section: "To do", type: "Milestone", dueDate: "2026-03-01", tags: ["web"], waitsFor: ["2"], estimateMinutes: 90,
      assignee: { id: "asana:77", name: "Bob" }, fields: { 11: "B", 12: ["X", "Y"], 13: 12.5, 14: "2026-04-02" },
    });
    expect([...defs.values()].map((f) => f.type)).toEqual(["select", "multiselect", "number", "date"]);
  });

  it("folds sub-tasks into their task, but those of the project", () => {
    const item = (gid: string, over: object = {}, extra: object = {}) => ({ ...apiItem(raw(gid, over), "9", "en"), ...extra });
    const deep = item("4", { completed: true, dependencies: [{ gid: "5" }] });
    const child = item("3", { html_notes: "<body>How</body>", assignee: { gid: "77", name: "Bob" }, due_on: "2026-01-05" }, { children: [deep] });
    const source = asanaSource([{
      id: "asana:9", name: "P", sections: ["To do", "Doing"], fields: [{ id: "f", name: "Priority", type: "select", options: ["High", "Low"] }],
      items: [
        item("1", {}, { children: [child, item("2")], fields: { f: "High" } }),
        item("2", { completed: true }),
        item("5", { dependencies: [{ gid: "3" }] }),
      ],
    }], "en");
    const [p] = source.projects;
    const [one, two, five] = p.tasks;
    expect(one.items).toEqual([{ text: "Task 3 (Bob, 2026-01-05)", done: false }, { text: "Task 3 › Task 4", done: true }]);
    expect(one.description).toContain("**Task 3**\n\nHow");
    expect(one.priority).not.toBeNull();
    expect(one.related).toEqual(["asana:2"]);
    expect(one.waitsFor).toEqual(["asana:5"]);
    expect(five.waitsFor).toEqual(["asana:1"]);
    // Completed outside a done section: a done column is made, and the section kept.
    expect(two).toMatchObject({ status: "Done", fields: { "asana-section": "To do" } });
    expect(p.statuses.map((s) => [s.name, s.status])).toContainEqual(["Done", "done"]);
    expect(p.fields.map((f) => f.name)).toEqual(["Section"]);
    expect(source.people).toEqual([expect.objectContaining({ id: "asana:77" })]);
  });
});

const HEAD = "Task ID,Created At,Completed At,Last Modified,Name,Section/Column,Assignee,Assignee Email,Start Date,Due Date,Tags,Notes,Projects,Parent task,Blocked By (Dependencies),Blocking (Dependencies),Story Points,Team";
const csv = (...lines: string[]) => asanaCsv(parseCsv([HEAD, ...lines].join("\n")), "My_Project.csv", "en");

describe("Asana's CSV export", () => {
  it("reads sections, people, sub-tasks and dependencies", () => {
    const s = csv(
      "101,2026-01-02,,2026-01-03,\"Plan, then do\",To do,Bob,Bob@Example.com,2026-01-04,2026-01-09,\"web,urgent\",Notes,\"Launch,Other\",,,Ship,3,Red",
      "102,2026-01-02,2026-01-05,2026-01-05,Step,,,,,,,,,\"Plan, then do\",,,,",
      "103,2026-01-02,2026-01-06,2026-01-06,Ship,Done,,,,,,,Launch,,\"Plan, then do\",,5,Blue",
    );
    expect(s.people).toEqual([{ id: "asana:bob@example.com", name: "Bob", email: "bob@example.com" }]);
    const [p] = s.projects;
    expect(p.name).toBe("Launch");
    expect(p.statuses.map((x) => x.name)).toEqual(["To do", "Done"]);
    expect(p.tasks).toHaveLength(2);
    expect(p.tasks[0]).toMatchObject({
      id: "asana:101", status: "To do", startDate: "2026-01-04", dueDate: "2026-01-09", labels: ["web", "urgent"], points: 3, blocks: ["asana:103"], items: [{ text: "Step", done: true }],
    });
    expect(p.tasks[1]).toMatchObject({ status: "Done", waitsFor: ["asana:101"], points: 5 });
    expect(p.fields.map((f) => f.name)).toEqual(["Team", "Created in Asana"]);
  });

  it("takes the closest parent above when names repeat, and survives loops", () => {
    const s = csv("1,,,,A,S,,,,,,,,,,,,", "2,,,,x,,,,,,,,,A,,,,", "3,,,,A,S,,,,,,,,,,,,", "4,,,,y,,,,,,,,,A,,,,", "5,,,,L1,S,,,,,,,,L2,,,,", "6,,,,L2,S,,,,,,,,L1,,,,");
    expect(s.projects[0].name).toBe("My Project");
    expect(s.projects[0].tasks.map((t) => [t.title, t.items.map((i) => i.text)])).toEqual([["A", ["x"]], ["A", ["y"]], ["L1", []], ["L2", []]]);
  });

  it("refuses another file", () => {
    expect(() => asanaCsv(parseCsv("Title,Status\nA,B"), "x.csv", "en")).toThrow("not an Asana project");
  });
});
