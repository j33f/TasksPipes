import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { toCsv } from "./csv.js";
import { migrationTransport } from "./migrate-http.js";
import { csvDate } from "./migrate-values.js";
import { isStored, notion, notionExport, richMarkdown, statusesOf, valueOf } from "./notion.js";
import { notionMarkdown } from "./notion-text.js";

const realFetch = migrationTransport.fetch;
afterEach(() => {
  migrationTransport.fetch = realFetch;
});

/** A zip archive of these files. */
function zip(files: Record<string, string | Buffer>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const packed = deflateRawSync(data);
    const file = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(file.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(crc32(data), 16);
    head.writeUInt32LE(packed.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(file.length, 28);
    head.writeUInt32LE(offset, 42);
    parts.push(local, file, packed);
    central.push(head, file);
    offset += 30 + file.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const id = (n: number) => String(n).padStart(32, "a");
const uuid = (n: number) => id(n).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");

describe("Notion's Markdown", () => {
  it("becomes plain Markdown", () => {
    const files: string[] = [];
    const stored = "https://prod-files-secure.s3.us-west-2.amazonaws.com/a/b/brief%20v2.pdf?X-Amz-Signature=1";
    expect(notionMarkdown([
      '<callout icon="💡" color="yellow_bg">', "Mind **this**", "", "- one", "</callout>", "", '<h2 color="red">Plan</h2>', "",
      'Ask <mention url="user://u1" /> or <mention url="https://app.notion.com/p/x">Page</mention> <span color="red">before</span> <date start="2026-01-02" end="2026-01-05" />.\\', "Next<br />line", "",
      "<columns><column>", "Left", "</column><column>", "Right", "</column></columns>", "", '<todo checked="true">Told</todo>', "",
      "<ul><li>A</li><li>B</li></ul>", "", `<pdf source="${stored}">Brief</pdf>`, "", "![Cat](https://example.com/cat.png)", "",
      '<table header-row="true"><tr><td>a|b</td><td>c</td></tr><tr><td>1</td><td>2</td></tr></table>', "", "<table-of-contents />",
    ].join("\n"), { person: (u) => (u === "u1" ? "Ann" : undefined), stored: isStored, file: (url) => files.push(url) })).toBe([
      "> 💡 Mind **this**\n> \n> - one", "## Plan", "Ask @Ann or [Page](https://app.notion.com/p/x) before 2026-01-02 → 2026-01-05.  \nNext  \nline", "Left", "Right", "- [x] Told",
      "- A\n- B", "Brief (brief v2.pdf)", "[Cat](https://example.com/cat.png)", "| a\\|b | c |\n| --- | --- |\n| 1 | 2 |",
    ].join("\n\n"));
    expect(files).toEqual([stored]);
  });

  it("copies code, and takes what is badly closed", () => {
    const code = "````html\n<callout>\n```\n</callout>\n````";
    expect(notionMarkdown(code)).toBe(code);
    expect(notionMarkdown("a `<b>` \\<i> 1 < 2 </quote>")).toBe("a `<b>` \\<i> 1 < 2");
    expect(notionMarkdown("<quote>open <b>bold")).toBe("> open **bold**");
    expect(notionMarkdown("[x](javascript:alert(1)) [y](Page%20a.md)")).not.toContain("javascript");
    expect(notionMarkdown("<quote>".repeat(20_000) + "x")).toContain("x");
  });
});

describe("Notion's API", () => {
  it("reads property values", () => {
    const name = (u: { id?: string }) => (u.id === "u1" ? "Ann" : "");
    expect(valueOf({ type: "date", date: { start: "2026-09-15T23:00:00-07:00", end: "2026-09-18" } }, name)).toEqual({ start: "2026-09-15", end: "2026-09-18" });
    expect(valueOf({ type: "unique_id", unique_id: { prefix: "TASK", number: 42 } }, name)).toBe("TASK-42");
    expect(valueOf({ type: "formula", formula: { type: "boolean", boolean: true } }, name)).toBe("✓");
    expect(valueOf({ type: "formula", formula: { type: "unsupported", unsupported: {} } }, name)).toBeUndefined();
    expect(valueOf({ type: "rollup", rollup: { type: "array", array: [{ type: "number", number: 0 }, { type: "people", people: [{ id: "u1" }] }, { type: "title", title: [{ plain_text: "T" }] }] } }, name)).toBe("0, Ann, T");
    expect(valueOf({ type: "button", button: {} }, name)).toBeUndefined();
    expect(valueOf({ type: "select", select: null }, name)).toBeUndefined();
    expect(richMarkdown([{ plain_text: "Well " }, { plain_text: "done ", annotations: { bold: true } }, { plain_text: "here", href: "https://example.com/a" }])).toBe("Well **done** [here](https://example.com/a)");
  });

  it("orders statuses by group", () => {
    const options = [{ id: "3", name: "Shipped" }, { id: "1", name: "To do" }, { id: "2", name: "Checking" }, { id: "4", name: "Cancelled" }, { id: "5", name: "Lost" }];
    expect(statusesOf({ options, groups: [{ option_ids: ["1"] }, { option_ids: ["2"] }, { option_ids: ["3", "4"] }] })).toEqual([
      { name: "To do", status: "ready" }, { name: "Checking", status: "ongoing" }, { name: "Shipped", status: "done" }, { name: "Cancelled", status: "abandoned" }, { name: "Lost", status: "backlog" },
    ]);
  });

  it("goes past 10,000 results, reads long relations, and does without comments it may not read", async () => {
    const bodies: Record<string, any>[] = [];
    let commentCalls = 0;
    const row = (n: number, more: object = {}) => ({ id: uuid(n), created_time: `2026-01-0${n}T10:00:00.000Z`, properties: { Name: { id: "title", type: "title", title: [{ plain_text: `P${n}` }] }, ...more } });
    migrationTransport.fetch = async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname.replace("/v1", "");
      expect((init.headers as Record<string, string>)["notion-version"]).toBe("2026-03-11");
      if (path === "/users") return new Response("no", { status: 403 });
      if (path === `/data_sources/${uuid(9)}`) return Response.json({ title: [{ plain_text: "Base" }], properties: { Name: { id: "title", name: "Name", type: "title" }, Links: { id: "rel", name: "Links", type: "relation", relation: {} } } });
      if (path.endsWith("/query")) {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        if (bodies.length === 1) return new Response("busy", { status: 529, headers: { "retry-after": "0" } });
        if (!body.filter) return Response.json({ results: [row(1, { Links: { id: "rel", type: "relation", relation: [{ id: uuid(2) }], has_more: true } }), row(2)], has_more: false, request_status: { type: "incomplete" } });
        return Response.json({ results: [row(2), row(3), { ...row(4), in_trash: true }], has_more: false });
      }
      if (path.endsWith("/properties/rel")) return Response.json({ results: [{ relation: { id: uuid(2) } }, { relation: { id: uuid(3) } }], has_more: false });
      if (path === "/comments") {
        commentCalls++;
        return new Response("no", { status: 403 });
      }
      if (path.endsWith("/markdown")) return Response.json({ markdown: "Text", truncated: false, unknown_block_ids: [] });
      return new Response("?", { status: 404 });
    };
    const { projects: [p] } = await notion.api!.read({ token: "ntn_1" }, [uuid(9)], "en");
    expect(p.tasks.map((t) => [t.title, t.description, t.status])).toEqual([["P1", "Text", "No status"], ["P2", "Text", "No status"], ["P3", "Text", "No status"]]);
    expect(p.tasks[0].related).toEqual([`notion:${id(2)}`, `notion:${id(3)}`]);
    expect(bodies.at(-1)!.filter.created_time.on_or_after).toBe("2026-01-02T10:00:00.000Z");
    expect(commentCalls).toBeLessThanOrEqual(3);
  });

  it("says when a page cannot be read, instead of leaving it empty", async () => {
    migrationTransport.fetch = async (url: string) => {
      if (url.includes("/query")) return Response.json({ results: [{ id: uuid(1), created_time: "2026-01-01T10:00:00.000Z", properties: {} }], has_more: false });
      return url.includes("/markdown") ? new Response("no", { status: 500 }) : Response.json({ title: [], properties: {}, results: [] });
    };
    await expect(notion.api!.read({ token: "ntn_1" }, [uuid(9)], "en")).rejects.toThrow("answered with an error");
  });

  it("only takes files where Notion keeps them", () => {
    expect(isStored("https://s3.us-west-2.amazonaws.com/secure.notion-static.com/x/a.png?sig=1")).toBe(true);
    expect(isStored("https://s3.us-west-2.amazonaws.com/other-bucket/a.png")).toBe(false);
    expect(isStored("https://prod-files-secure.s3.us-west-2.amazonaws.com.example.org/a.png")).toBe(false);
    expect(isStored("http://file.notion.so/a.png")).toBe(false);
  });
});

describe("Notion's export", () => {
  const rows = [
    ["Name", "Status", "Assignee", "Due", "Tags", "Priority", "Blocked by", "Parent", "Billed", "Cost"],
    ["Write: draft", "In progress", "Ann Smith, bob@example.com", "January 5, 2026 → January 8, 2026", "web, big one", "High", "", "", "Yes", "12"],
    ["Same", "Done", "", "", "", "", `Write: draft (https://www.notion.so/Write-draft-${id(1)}?pvs=21)`, "", "No", "3"],
    ["Same", "", "", "February 2, 2026 3:00 PM", "", "", "", `Write: draft (Tasks/Write%20draft%20${id(1)}.md)`, "No", ""],
  ];
  const base = `Home ${id(7)}/Tasks ${id(8)}`;
  const files = {
    [`${base}.csv`]: `\uFEFF${toCsv(rows.slice(0, 2))}`,
    [`${base}_all.csv`]: `\uFEFF${toCsv(rows)}`,
    [`${base}/Write draft ${id(1)}.md`]: `# Write: draft\n\nStatus: In progress\nAssignee: Ann Smith, bob@example.com\nCost: 12\n\nNote: keep this\n\n<aside>\n💡 Mind\n</aside>\n\n![a.png](Write%20draft/a.png)\n\n[Other](Same%20${id(2)}.md)`,
    [`${base}/Same ${id(2)}.md`]: "# Same\n\nCost: \nStatus: \nDue: February 2, 2026 3:00 PM\n\nSecond",
    [`${base}/Same ${id(3)}.md`]: "# Same\n\nStatus: Done\nCost: 3\n\nFirst",
  };

  it("reads databases with their pages, in an archive inside the archive", () => {
    const { projects, people } = notionExport(zip({ "Export-1-Part-1.zip": zip(files), "__MACOSX/x.csv": "a,b" }), "Export.zip", "en");
    expect(projects).toHaveLength(1);
    const [p] = projects;
    expect(p.name).toBe("Tasks");
    expect(p.statuses).toEqual([{ name: "No status", status: "backlog" }, { name: "In progress", status: "ongoing" }, { name: "Done", status: "done" }]);
    expect(p.tasks.map((t) => t.id)).toEqual([`notion:${id(1)}`, `notion:${id(3)}`, `notion:${id(2)}`]);
    expect(p.tasks[0]).toMatchObject({
      title: "Write: draft", status: "In progress", startDate: "2026-01-05", dueDate: "2026-01-08", labels: ["web", "big one"], priority: 2, assignee: "notion:name:ann smith",
      description: "Note: keep this\n\n> 💡 Mind\n\na.png\n\nOther",
    });
    expect(Object.values(p.tasks[0].fields)).toEqual(expect.arrayContaining(["Ann Smith, bob@example.com", true, 12]));
    expect(p.tasks[1]).toMatchObject({ description: "First", waitsFor: [`notion:${id(1)}`] });
    expect(p.tasks[2]).toMatchObject({ description: "Second", dueDate: "2026-02-02", related: [`notion:${id(1)}`], status: "No status" });
    expect(people.map((x) => x.name)).toEqual(["Ann Smith"]);
  });

  it("reads a CSV alone, the same way each time, and refuses the rest", () => {
    const csv = Buffer.from(toCsv([["Task", "Done"], ["A", "Yes"], ["A", "No"]]));
    const read = () => notionExport(csv, `My list ${id(5)}.csv`, "en").projects[0];
    expect(read()).toMatchObject({ name: "My list", tasks: [{ status: "Done" }, { status: "No status" }] });
    expect(read().statuses.map((s) => s.status)).toEqual(["backlog", "done"]);
    expect(new Set(read().tasks.map((t) => t.id)).size).toBe(2);
    expect(read().tasks.map((t) => t.id)).toEqual(read().tasks.map((t) => t.id));
    expect(() => notionExport(zip({ "Page.md": "# Page" }), "x.zip", "en")).toThrow("no Notion database");
  });

  it("knows its dates", () => {
    expect(csvDate("January 5, 2026")).toBe("2026-01-05");
    expect(csvDate("September 30, 2026 3:00 PM (GMT+2)")).toBe("2026-09-30");
    expect(csvDate("2026/01/05")).toBe("2026-01-05");
    expect(csvDate("Version 5, 2026")).toBeNull();
  });
});
