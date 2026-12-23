import { afterEach, describe, expect, it } from "vitest";
import { apiItem, clickup, clickupCsv, clickupSource, commentMarkdown, customValue, statusFor } from "./clickup.js";
import { parseCsv, toCsv } from "./csv.js";
import { migrationTransport } from "./migrate-http.js";

const realFetch = migrationTransport.fetch;
afterEach(() => {
  migrationTransport.fetch = realFetch;
});

const none = new Map<string, string>();
const raw = (id: string, over: object = {}) => ({ id, name: `Task ${id}`, status: { status: "to do", type: "open" }, ...over });
const project = (items: ReturnType<typeof apiItem>[], over: object = {}) => ({
  id: "clickup:1", name: "Sprint", within: "Product", statuses: [{ name: "to do", status: "ready" as const }, { name: "shipped", status: "done" as const }], fields: [], items, ...over,
});

describe("ClickUp's comments", () => {
  it("become Markdown", () => {
    expect(commentMarkdown({
      comment: [
        { text: "Hello " }, { text: "bold ", attributes: { bold: true } }, { type: "tag", text: "@Ann" }, { text: "\nsecond\n\nthird\nfirst item" },
        { text: "\n", attributes: { list: { list: "bullet" } } }, { text: "nested" }, { text: "\n", attributes: { list: { list: "checked" }, indent: 1 } },
        { text: "let a = 1;" }, { text: "\n", attributes: { "code-block": { "code-block": "plain" } } }, { text: "b();" }, { text: "\n", attributes: { "code-block": { "code-block": "plain" } } },
        { text: "docs", attributes: { link: "https://example.com/a_(b)" } }, { text: " no", attributes: { link: "javascript:alert(1)" } }, { text: "\n" },
      ],
    })).toBe("Hello **bold** @Ann  \nsecond\n\nthird\n\n- first item\n  - [x] nested\n\n```\nlet a = 1;\nb();\n```\n\n[docs](https://example.com/a_%28b%29) no");
    expect(commentMarkdown({ comment: [{ text: "a" }, { text: "\n", attributes: { list: { list: "ordered" } } }, { text: "b" }, { text: "\n", attributes: { list: { list: "ordered" } } }] })).toBe("1. a\n2. b");
    expect(commentMarkdown({ comment_text: "plain " })).toBe("plain");
  });
});

describe("ClickUp's API", () => {
  it("reads custom fields", () => {
    const options = [{ id: "a1", name: "Red", orderindex: 0 }, { id: "b2", name: "Blue", orderindex: 1 }];
    expect(customValue({ type: "drop_down", value: 0, type_config: { options } })).toBe("Red");
    expect(customValue({ type: "drop_down", value: "b2", type_config: { options } })).toBe("Blue");
    expect(customValue({ type: "labels", value: ["l2", "l1"], type_config: { options: [{ id: "l1", label: "X" }, { id: "l2", label: "Y" }] } })).toEqual(["Y", "X"]);
    expect(customValue({ type: "currency", value: "-12.5" })).toBe(-12.5);
    expect(customValue({ type: "users", value: [{ id: 1, username: "Ann" }, { id: 2, username: "Bob" }] })).toBe("Ann, Bob");
    expect(customValue({ type: "location", value: { location: {}, formatted_address: "Paris" } })).toBe("Paris");
    expect(customValue({ type: "manual_progress", value: { current: 5, percent_completed: 50 } })).toBe("50 %");
    expect(customValue({ type: "checkbox", value: "false" })).toBeUndefined();
    expect(customValue({ type: "votes", value: { x: 1 } })).toBeUndefined();
    expect(customValue({ type: "text" })).toBeUndefined();
  });

  it("knows statuses by their group, then their name", () => {
    expect(statusFor("Livraison", "done")).toBe("done");
    expect(statusFor("Cancelled", "closed")).toBe("abandoned");
    expect(statusFor("to do", "open")).toBe("ready");
    expect(statusFor("Kickoff", "custom")).toBe("ongoing");
    expect(statusFor("Blocked", "custom")).toBe("blocked");
  });

  it("reads a task", () => {
    const item = apiItem(raw("t1", {
      custom_id: "WEB-1", custom_item_id: 1300, markdown_description: "Say **why**", priority: { id: "2", priority: "high" }, points: 3, time_estimate: 5_400_000, due_date: "1777608000000",
      assignees: [{ id: 7, username: "Ann", email: "Ann@Example.com" }, { id: 8, username: "Bob" }], tags: [{ name: "web" }],
      checklists: [{ name: "Before", items: [{ name: "Ask", resolved: true, children: [{ name: "Twice", resolved: false }] }] }, { name: "After", items: [{ name: "Tell", resolved: false }] }],
      dependencies: [{ task_id: "t1", depends_on: "t2" }, { task_id: "t3", depends_on: "t1" }], linked_tasks: [{ task_id: "t1", link_id: "t4" }],
    }), new Map([["1300", "Bug"]]));
    expect(item).toMatchObject({
      description: "Say **why**", type: "Bug", priority: 2, points: 3, estimateMinutes: 90, dueDate: "2026-05-01", tags: ["web"], waitsFor: ["t2"], blocks: ["t3"], related: ["t4"],
      assignees: [{ id: "clickup:7", name: "Ann", email: "ann@example.com" }, { id: "clickup:8", name: "Bob", email: null }],
      checklist: [{ text: "Before › Ask", done: true }, { text: "Before › Ask › Twice", done: false }, { text: "After › Tell", done: false }],
      fields: { "clickup-id": "WEB-1" },
    });
  });

  it("folds sub-tasks into their task with their time, comments and links", () => {
    const item = (id: string, over: object = {}, extra: object = {}) => ({ ...apiItem(raw(id, over), none), ...extra });
    const ann = { id: "clickup:7", name: "Ann", email: null };
    const entry = { key: "e1", person: ann, date: "2026-02-01", minutes: 30 };
    const { projects: [p], people } = clickupSource([project([
      item("c", { parent: "b", status: { status: "shipped" }, time_estimate: 3_600_000 }, { comments: [{ author: "Ann", date: null, text: "Deep" }], time: [entry] }),
      item("b", { parent: "a", markdown_description: "How", due_date: "1777608000000", assignees: [{ id: 7, username: "Ann" }] }),
      item("a", { time_estimate: 3_600_000, checklists: [{ name: "Checklist", items: [{ name: "Ask", resolved: true }] }] }, { time: [entry, { person: null, date: null, minutes: 5 }] }),
      item("d", { dependencies: [{ task_id: "d", depends_on: "c" }] }),
      item("e", { parent: "elsewhere" }),
    ])], "en");
    expect(p.tasks.map((t) => t.id)).toEqual(["clickup:a", "clickup:d", "clickup:e"]);
    expect(p.tasks[0]).toMatchObject({
      description: "**Task b**\n\nHow", estimateMinutes: 120,
      items: [{ text: "Ask", done: true }, { text: "Task b (Ann, 2026-05-01)", done: false }, { text: "Task b › Task c", done: true }],
      comments: [{ text: "**Task b › Task c**\n\nDeep" }],
      time: [{ person: "clickup:7", date: "2026-02-01", minutes: 30 }, { person: null, date: null, minutes: 5 }],
    });
    expect(p.tasks[1].waitsFor).toEqual(["clickup:a"]);
    expect(p.tasks[2].related).toEqual(["clickup:elsewhere"]);
    expect(people.map((x) => x.id)).toEqual(["clickup:7"]);
  });

  it("keeps every task of a ring of parents, and what is past 200 lines", () => {
    const item = (id: string, parent?: string) => apiItem(raw(id, { parent }), none);
    const ring = clickupSource([project([item("z", "x"), item("x", "y"), item("y", "x")])], "en").projects[0].tasks;
    expect(ring).toHaveLength(1);
    expect(ring[0].items).toHaveLength(2);
    const many = clickupSource([project([item("a"), ...Array.from({ length: 203 }, (_, i) => item(`s${i}`, "a"))])], "en").projects[0].tasks;
    expect(many).toHaveLength(4);
    expect(many[0].items).toHaveLength(200);
    expect(many[1].related).toEqual(["clickup:a"]);
    const lines = Array.from({ length: 201 }, (_, i) => ({ name: `L${i}`, resolved: true }));
    const long = clickupSource([project([apiItem(raw("a", { checklists: [{ items: lines }] }), none)])], "en").projects[0].tasks[0];
    expect(long.items).toHaveLength(200);
    expect(long.description).toBe("- [x] L200");
  });

  it("reads every page of tasks and comments, and waits when told to", async () => {
    const calls: string[] = [];
    let slowed = false;
    const comment = (i: number) => ({ id: String(1000 - i), comment_text: `c${i}`, date: String(1_770_000_000_000 - i * 1000), user: { username: "Ann" }, reply_count: i ? 0 : "1" });
    migrationTransport.fetch = async (url: string) => {
      const u = new URL(url);
      calls.push(u.pathname.replace("/api/v2", "") + u.search);
      const path = u.pathname.replace("/api/v2", "");
      if (path === "/list/5") return Response.json({ id: "5", name: "List", folder: { name: "hidden", hidden: true }, space: { name: "Ops" }, statuses: [{ status: "end", type: "closed", orderindex: 1 }, { status: "go", type: "custom", orderindex: 0 }] });
      if (path === "/list/5/task") {
        if (!slowed) {
          slowed = true;
          return new Response("slow", { status: 429, headers: { "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) - 1) } });
        }
        return u.searchParams.get("page") === "0" ? Response.json({ tasks: [raw("a", { time_spent: 120_000 })], last_page: false }) : Response.json({ tasks: [raw("b")], last_page: true });
      }
      if (path === "/task/a/comment") {
        const from = u.searchParams.get("start_id") === "976" ? 25 : 0;
        return Response.json({ comments: Array.from({ length: from ? 2 : 25 }, (_, i) => comment(from + i)) });
      }
      if (path === "/comment/1000/reply") return Response.json({ comments: [{ id: "1", comment_text: "reply", date: "1770000000500", user: { username: "Bob" } }] });
      if (path === "/task/a/time") return new Response("off", { status: 403 });
      if (path === "/task/b/comment") return Response.json({ comments: [] });
      return Response.json({ attachments: [{ id: "f", title: "a.txt", url: "https://t1.p.clickup-attachments.com/t1/f/a.txt", size: 3 }, { id: "g", title: "b", url: "https://drive.google.com/x" }] });
    };
    const { projects: [p] } = await clickup.api!.read({ token: "pk_1" }, ["5"], "en");
    expect(p.name).toBe("Ops › List");
    expect(p.statuses).toEqual([{ name: "go", status: "ongoing" }, { name: "end", status: "done" }, { name: "to do", status: "ready" }]);
    expect(p.tasks).toHaveLength(2);
    expect(p.tasks[0].comments).toHaveLength(28);
    expect(p.tasks[0].comments.at(-1)).toMatchObject({ author: "Bob", text: "reply" });
    expect(p.tasks[0].time).toEqual([{ person: null, date: null, minutes: 2 }]);
    expect(p.tasks[0].attachments.map((a) => a.upload)).toEqual([true, false]);
    expect(calls.filter((c) => c.startsWith("/list/5/task")).every((c) => c.includes("subtasks=true") && c.includes("include_closed=true"))).toBe(true);
  });

  it("asks for files without the token, on ClickUp's hosts only, and takes no sign-in page", async () => {
    const asked: [string, unknown][] = [];
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      asked.push([url, init.headers]);
      return new Response("x", { headers: { "content-type": url.endsWith("login.pdf") ? "text/html; charset=utf-8" : "application/pdf" } });
    };
    const get = (url: string, name: string) => clickup.api!.download!({ token: "pk_1" }, { name, url, upload: true }, 100);
    expect((await get("https://t1.p.clickup-attachments.com/a.pdf", "a.pdf"))?.mime).toBe("application/pdf");
    expect(await get("https://t1.p.clickup-attachments.com/login.pdf", "login.pdf")).toBeNull();
    expect(await get("https://clickup-attachments.com.example.org/a.pdf", "a.pdf")).toBeNull();
    expect(asked).toHaveLength(2);
    expect(asked.every(([, headers]) => headers === undefined)).toBe(true);
  });
});

describe("ClickUp's CSV export", () => {
  const headers = ["Task Type", "Task ID", "Task Custom ID", "Task Name", "Task Content", "Status", "Date Created", "Date Created Text", "Due Date", "Due Date Text", "Parent ID", "Attachments", "Assignees", "Tags",
    "Priority", "List Name", "Folder Name/Path", "Space Name", "Time Estimated", "Time Estimated Text", "Checklists", "Comments", "Assigned Comments", "Time Spent", "Rolled Up Time", "Budget (currency)"];
  const line = (o: Record<string, string>) => headers.map((h) => o[h] ?? "");
  const read = (...lines: Record<string, string>[]) => clickupCsv(parseCsv(toCsv([headers, ...lines.map(line)])), "en");

  it("reads lists, sub-tasks, checklists, comments and custom fields", () => {
    const site = { "List Name": "Site", "Folder Name/Path": "Web", "Space Name": "Ops" };
    const source = read(
      { ...site, "Task ID": "a1", "Task Name": "Home", "Task Content": "Hero, footer", Status: "in progress", "Due Date": "1777608000000", "Due Date Text": "whatever", Assignees: "[Ann Smith,Bob]", Tags: "[web,big one]", Priority: "1",
        Attachments: '[{"title":"a.png","url":"https://t1.p.clickup-attachments.com/a.png"}]', "Time Estimated": "3600000", "Time Spent": "600000", Checklists: '{"QA":["one","two"]}',
        Comments: '[{"text":"Nice","by":"ann@example.com","date":"1770000000000"}]', "Assigned Comments": "3", "Budget (currency)": "12" },
      { ...site, "Task ID": "a2", "Task Name": "Draft", Status: "Closed", "Parent ID": "a1", "Time Spent": "60000" },
      { ...site, "Task ID": "a3", "Task Name": "Font", Status: "to do", "Task Type": "Bug", "Parent ID": "null", Checklists: "{}", Comments: "[]" },
      { "Task ID": "b1", "Task Name": "Other", Status: "Open", "List Name": "Ideas", "Folder Name/Path": "hidden", "Space Name": "Ops" },
    );
    expect(source.projects.map((p) => [p.name, p.tasks.length])).toEqual([["Site", 2], ["Ideas", 1]]);
    const [home, font] = source.projects[0].tasks;
    expect(source.projects[0].statuses.map((s) => s.name)).toEqual(["to do", "in progress", "Closed"]);
    expect(home).toMatchObject({
      id: "clickup:a1", description: "Hero, footer", dueDate: "2026-05-01", priority: 1, assignee: "clickup:ann smith", labels: ["web", "big one"], estimateMinutes: 60, type: "Task",
      items: [{ text: "one", done: false }, { text: "two", done: false }, { text: "Draft", done: true }],
      comments: [{ author: "ann@example.com", date: "2026-02-02T02:40:00.000Z", text: "Nice" }], attachments: [{ name: "a.png" }],
      time: [{ person: null, date: null, minutes: 10 }, { person: null, date: null, minutes: 1 }],
    });
    expect(font).toMatchObject({ type: "Bug", items: [], comments: [], related: [] });
    expect(source.projects[0].fields.map((f) => f.name)).toEqual(["Other assignees", "Budget"]);
    expect(Object.values(home.fields)).toEqual(expect.arrayContaining(["Bob", "12"]));
  });

  it("tells lists of the same name apart, and refuses another file", () => {
    const names = read({ "Task ID": "a", "Task Name": "A", "List Name": "Bugs", "Folder Name/Path": "Web" }, { "Task ID": "b", "Task Name": "B", "List Name": "Bugs", "Folder Name/Path": "App" }).projects.map((p) => p.name);
    expect(names).toEqual(["Web › Bugs", "App › Bugs"]);
    expect(() => clickupCsv([["Task Name", "Status"], ["A", "Open"]], "en")).toThrow("not a ClickUp");
    expect(() => clickupCsv([], "en")).toThrow("not a ClickUp");
  });
});
