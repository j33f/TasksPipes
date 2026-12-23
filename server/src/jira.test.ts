import { afterEach, describe, expect, it } from "vitest";
import { apiIssue, fieldRoles, jira, jiraCsv, jiraSource, jiraStatus, projectJql, sprintOf } from "./jira.js";
import { adfToMarkdown, wikiToMarkdown } from "./jira-text.js";
import { chosenFetch, migrationTransport } from "./migrate-http.js";
import { csvDate } from "./migrate-values.js";
import { parseCsv } from "./csv.js";

const text = (t: string, ...marks: object[]) => ({ type: "text", text: t, ...(marks.length ? { marks } : {}) });
const p = (...content: object[]) => ({ type: "paragraph", content });

describe("Jira texts", () => {
  it("turn Atlassian documents into Markdown", () => {
    const doc = {
      type: "doc", version: 1, content: [
        { type: "heading", attrs: { level: 2 }, content: [text("Goal")] },
        p(text("Make it "), text("fast ", { type: "strong" }), text("and "), text("a*b", { type: "code" }), text(" see "), text("docs", { type: "link", attrs: { href: "https://example.com/a(b)" } }), text(" 2 * 3")),
        { type: "bulletList", content: [
          { type: "listItem", content: [p(text("one")), { type: "orderedList", content: [{ type: "listItem", content: [p(text("nested"))] }] }] },
          { type: "listItem", content: [p({ type: "mention", attrs: { id: "x", text: "@Ana" } })] },
        ] },
        { type: "taskList", content: [{ type: "taskItem", attrs: { state: "DONE" }, content: [text("done")] }, { type: "taskItem", attrs: { state: "TODO" }, content: [text("todo")] }] },
        { type: "codeBlock", attrs: { language: "js" }, content: [text("let a = 1;\nlet b;")] },
        { type: "panel", content: [p(text("careful"))] },
        { type: "table", content: [
          { type: "tableRow", content: [{ type: "tableHeader", content: [p(text("A"))] }, { type: "tableHeader", content: [p(text("B"))] }] },
          { type: "tableRow", content: [{ type: "tableCell", content: [p(text("1|2 "), text("a\\|b", { type: "code" }))] }, { type: "tableCell", content: [p(text("x")), p(text("y"))] }] },
        ] },
      ],
    };
    expect(adfToMarkdown(doc)).toBe([
      "## Goal", "Make it **fast** and `a*b` see [docs](https://example.com/a%28b%29) 2 \\* 3",
      "- one\n  1. nested\n- @Ana", "- [x] done\n- [ ] todo", "```js\nlet a = 1;\nlet b;\n```", "> careful", "| A | B |\n| --- | --- |\n| 1\\|2 `a\\|b` | x y |",
    ].join("\n\n"));
    expect(adfToMarkdown(null)).toBe("");
    expect(adfToMarkdown({ type: "doc", content: [p(text("x", { type: "link", attrs: { href: "javascript:alert(1)" } }))] })).toBe("x");
  });

  it("survive a document nested without end", () => {
    let node: object = p(text("deep"));
    for (let i = 0; i < 5000; i++) node = { type: "blockquote", content: [node] };
    expect(adfToMarkdown({ type: "doc", content: [node] })).not.toContain("deep");
  });

  it("turn wiki markup into Markdown", () => {
    expect(wikiToMarkdown([
      "h2. Title", "Some *bold* and _em_, -gone-, {{code}} and [site|https://example.com/a_b] by [~ana].", "* one", "** two", "# first",
      "{code:java}", "int *a*;", "{code}", "||A||B||", "|1|[x|https://e.com]|", "{quote}", "said", "{quote}", "!shot.png|thumbnail!", "well-known 2*3*4",
    ].join("\r\n"))).toBe([
      "## Title", "Some **bold** and _em_, ~~gone~~, `code` and [site](https://example.com/a_b) by @ana.", "- one", "   - two", "1. first",
      "```java", "int *a*;", "```", "| A | B |", "| --- | --- |", "| 1 | [x](https://e.com) |", "> said", "_shot.png_", "well-known 2*3*4",
    ].join("\n"));
    expect(wikiToMarkdown("{code}\nnever closed")).toBe("```\nnever closed\n```");
  });
});

describe("Jira values", () => {
  it("statuses keep their family", () => {
    expect(jiraStatus("Ready for QA", "indeterminate")).toBe("ongoing");
    expect(jiraStatus("Won't do", "done")).toBe("abandoned");
    expect(jiraStatus("Selected", "new")).toBe("ready");
    expect(jiraStatus("Backlog", "new")).toBe("backlog");
    expect(jiraStatus("En pause", "indeterminate")).toBe("blocked");
  });

  it("dates of the export, in several languages and orders", () => {
    expect(["12/Jan/26 3:45 PM", "02/févr./26 15:45", "2026-03-04 10:00", "31.12.2026", "3/Dez/26", "30/02/2026", "soon"].map((d) => csvDate(d)))
      .toEqual(["2026-01-12", "2026-02-02", "2026-03-04", "2026-12-31", "2026-12-03", null, null]);
    expect(csvDate("01/31/2026", true)).toBe("2026-01-31");
  });

  it("sprints: the active one first, else the last; also as older Data Centers write them", () => {
    const closed = { id: 1, name: "S1", state: "closed", startDate: "2026-01-05T09:00:00.000Z", endDate: "2026-01-16T09:00:00.000Z", completeDate: "2026-01-19T09:00:00.000Z" };
    expect(sprintOf([closed, { id: 2, name: "S2", state: "active", startDate: "2026-01-19T09:00:00.000Z", endDate: "2026-01-30T09:00:00.000Z" }])).toMatchObject({ id: "2", status: "active" });
    expect(sprintOf([closed])).toMatchObject({ id: "1", status: "closed", endsOn: "2026-01-19" });
    expect(sprintOf(["com.atlassian.greenhopper.service.sprint.Sprint@1f[id=7,rapidViewId=3,state=FUTURE,name=Next, big one,startDate=<null>,endDate=<null>,goal=<null>]"]))
      .toEqual({ id: "7", name: "Next, big one", goal: "", status: "planned", startsOn: null, endsOn: null });
    expect(sprintOf(null)).toBeNull();
  });

  it("the person's query narrows the project's", () => {
    expect(projectJql("AB", "status = Done OR assignee = me ORDER BY created DESC")).toBe('project = "AB" AND (status = Done OR assignee = me) ORDER BY key ASC');
    expect(projectJql("AB", "")).toBe('project = "AB" ORDER BY key ASC');
  });
});

describe("Jira issues", () => {
  const roles = fieldRoles([
    { id: "summary", name: "Summary" },
    { id: "customfield_1", name: "Sprint", schema: { type: "array", custom: "com.pyxis.greenhopper.jira:gh-sprint" } },
    { id: "customfield_2", name: "Story point estimate", schema: { type: "number", custom: "com.pyxis.greenhopper.jira:jsw-story-points" } },
    { id: "customfield_3", name: "Team size", schema: { type: "option", custom: "x:select" } },
    { id: "customfield_4", name: "Rank", schema: { type: "any", custom: "com.pyxis.greenhopper.jira:gh-lexo-rank" } },
    { id: "customfield_5", name: "Start date", schema: { type: "date", custom: "x:datepicker" } },
  ]);
  const raw = (key: string, fields: object) => ({ key, fields: { summary: key, status: { name: "To Do", statusCategory: { key: "new" } }, issuetype: { name: "Story" }, ...fields } });

  it("fold sub-tasks into their parent, with their texts, files and links", () => {
    const issues = [
      raw("AB-1", { issuetype: { name: "Epic" }, summary: "Big" }),
      raw("AB-2", {
        summary: "Parent", parent: { key: "AB-1", fields: { summary: "Big" } }, customfield_2: 3, customfield_3: { value: "L" }, customfield_4: "0|x", customfield_5: "2026-02-01",
        timeoriginalestimate: 5400, components: [{ name: "API" }], labels: ["fast"], priority: { id: "1", name: "Muy alta" },
        issuelinks: [{ type: { name: "Blocks" }, inwardIssue: { key: "AB-4" } }, { type: { name: "Relates" }, outwardIssue: { key: "CD-9" } }],
      }),
      raw("AB-3", {
        summary: "Part", issuetype: { name: "Sub-task", subtask: true }, parent: { key: "AB-2" }, description: { type: "doc", content: [p(text("How"))] }, status: { name: "Done", statusCategory: { key: "done" } },
        comment: { comments: [{ author: { displayName: "Ana" }, created: "2026-01-02T00:00:00.000+0000", body: { type: "doc", content: [p(text("ok"))] } }] },
        attachment: [{ filename: "a.png", content: "https://x.atlassian.net/rest/api/3/attachment/content/5", size: 3 }],
        issuelinks: [{ type: { name: "Blocks" }, outwardIssue: { key: "AB-4" } }],
      }),
      raw("AB-4", { summary: "Other" }),
    ].map((r) => apiIssue(r, roles));
    const s = jiraSource([{ key: "AB", name: "Alpha", description: "", statuses: [], fields: [], issues }], "en");
    const tasks = s.projects[0].tasks;
    expect(tasks.map((t) => t.id)).toEqual(["jira:AB-1", "jira:AB-2", "jira:AB-4"]);
    expect(tasks[1]).toMatchObject({
      type: "Story", points: 3, priority: 1, estimateMinutes: 90, startDate: "2026-02-01", labels: ["fast", "API"],
      items: [{ text: "AB-3 Part", done: true }], description: "**AB-3 — Part**\n\nHow",
      waitsFor: ["jira:AB-4"], blocks: ["jira:AB-4"], related: ["jira:CD-9", "jira:AB-1"],
      fields: { "jira-key": "AB-2", "jira-epic": "Big", customfield_3: "L" },
    });
    expect(tasks[1].comments[0]).toMatchObject({ author: "Ana", text: "**AB-3 — Part**\n\nok" });
    expect(tasks[1].attachments).toHaveLength(1);
    expect(tasks[1].fields.customfield_4).toBeUndefined();
  });
});

describe("Jira's CSV export", () => {
  it("reads repeated columns, comments, links, custom fields and sub-tasks", () => {
    const s = jiraCsv(parseCsv([
      "Summary,Issue key,Issue id,Issue Type,Status,Status Category,Project key,Project name,Priority,Assignee,Assignee Id,Due date,Labels,Labels,Components,Description,Original estimate,Attachment,Custom field (Story Points),Custom field (Size),Custom field (Rank),Sprint,Sprint,Comment,Comment,Parent,Inward issue link (Blocks),Outward issue link (Relates),Created",
      'Login,AB-1,100,Story,In Review,In Progress,AB,Alpha,High,Bob Durand,5f0000000000000000000001,31/Mar/26 12:00 AM,web,auth,API,h1. Hi,3600,"01/Jan/26 9:00 AM;5f0000000000000000000001;a;b.png;https://x.atlassian.net/a/b.png",5.0,Big,0|x,S1,S2,"02/Jan/26 9:00 AM;5f0000000000000000000001;Looks; good",,,AB-3,CD-1,01/Jan/26 8:00 AM',
      "Part,AB-2,101,Sub-task,Done,Done,AB,Alpha,,,,,,,,,,,,,,,,,,100,,,",
      "Store,AB-3,102,Bug,To Do,To Do,AB,Alpha,Lowest,,,,,,,,,,,,,,,,,,,,",
      "Other,CD-1,200,Task,Done,Done,CD,Gamma,,,,,,,,,,,,,,,,,,,,,",
    ].join("\n")), "en");
    expect(s.projects.map((x) => [x.id, x.name, x.tasks.length])).toEqual([["jira:AB", "Alpha", 2], ["jira:CD", "Gamma", 1]]);
    expect(s.projects[0].statuses).toEqual([{ name: "To Do", status: "ready" }, { name: "In Review", status: "ongoing" }, { name: "Done", status: "done" }]);
    const login = s.projects[0].tasks[0];
    expect(login).toMatchObject({
      dueDate: "2026-03-31", points: 5, estimateMinutes: 60, labels: ["web", "auth", "API"], description: "# Hi", priority: 2, type: "Story",
      items: [{ text: "AB-2 Part", done: true }], waitsFor: ["jira:AB-3"], related: ["jira:CD-1"],
      comments: [{ author: "Bob Durand", date: "2026-01-02", text: "Looks; good" }], attachments: [{ name: "a;b.png", url: "https://x.atlassian.net/a/b.png" }],
    });
    expect(login.fields).toMatchObject({ "jira-sprint": "S2", "jira-created": "2026-01-01" });
    expect(s.projects[0].fields.map((f) => f.name)).toEqual(["Jira key", "Created in Jira", "Sprint", "Size"]);
    expect(() => jiraCsv([["Title"], ["x"]], "en")).toThrow("not a CSV export of Jira");
  });

  it("reads French headers", () => {
    const s = jiraCsv(parseCsv("Résumé;Clé de ticket;Type de ticket;État;Date d'échéance;Champs personnalisés (Story Points)\nA;AB-1;Récit;En cours;12/déc./26;3"), "fr");
    expect(s.projects[0].tasks[0]).toMatchObject({ title: "A", status: "En cours", dueDate: "2026-12-12", points: 3 });
  });
});

describe("Jira's connection", () => {
  const real = { ...migrationTransport };
  afterEach(() => void Object.assign(migrationTransport, real));

  it("waits when asked to slow down, and refuses bad addresses", async () => {
    let n = 0;
    const seen: [string, string][] = [];
    migrationTransport.fetch = async (url, init) => {
      seen.push([url, (init.headers as Record<string, string>).authorization]);
      if (n++ === 0) return new Response("", { status: 429, headers: { "retry-after": "0" } });
      return Response.json(url.includes("/myself") ? {} : { values: [{ key: "AB", name: "Alpha" }], isLast: true });
    };
    expect(await jira.api!.projects({ site: "acme.atlassian.net", email: "a@b.c", token: "t", jql: "" }, "en")).toEqual([{ id: "AB", name: "Alpha (AB)" }]);
    expect(seen).toHaveLength(3);
    expect(seen[0]).toEqual(["https://acme.atlassian.net/rest/api/3/myself", `Basic ${Buffer.from("a@b.c:t").toString("base64")}`]);
    await expect(jira.api!.projects({ site: "acme.atlassian.net", email: "", token: "t" }, "en")).rejects.toThrow("needs the e-mail");
    await expect(jira.api!.projects({ site: "http://jira.example.com", token: "t" }, "en")).rejects.toThrow("Enter the address");
  });

  it("never reaches an internal address, nor leaves the site given", async () => {
    await expect(jira.api!.projects({ site: "https://127.0.0.1", token: "t" }, "en")).rejects.toThrow("internal address");
    await expect(jira.api!.projects({ site: "https://[::1]:8443/jira", token: "t" }, "en")).rejects.toThrow("internal address");
    await expect(chosenFetch("https://localhost", "/x", {})).rejects.toThrow("internal address");
    const seen: string[] = [];
    migrationTransport.fetchChosen = async (url) => {
      seen.push(url);
      return Response.json([]);
    };
    await jira.api!.projects({ site: "https://jira.example.com:8443/jira/browse/AB-1", token: "t" }, "en");
    expect(seen).toEqual(["https://jira.example.com:8443/jira/rest/api/2/myself", "https://jira.example.com:8443/jira/rest/api/2/project"]);
    const file = (url: string) => jira.api!.download!({ site: "https://jira.example.com", token: "t" }, { name: "a", url, upload: true }, 10);
    expect(await file("https://evil.example/secure/attachment/1/a")).toBeNull();
    expect(await file("https://jira.example.com.evil.example/a")).toBeNull();
    expect(seen).toHaveLength(2);
  });
});
