import { afterEach, describe, expect, it } from "vitest";
import { toCsv } from "./csv.js";
import { migrationTransport } from "./migrate-http.js";
import { apiItem, todoist, todoistCsv } from "./todoist.js";
import { repetition, timeIn, writtenDate } from "./todoist-dates.js";

const realFetch = migrationTransport.fetch;
afterEach(() => {
  migrationTransport.fetch = realFetch;
});

const TODAY = "2026-01-07"; // A Wednesday.
const rule = (text: string, lang = "en", date: string | null = "2026-01-15") => repetition(text, lang, date, TODAY)?.rule ?? null;
const day = (n: number, interval = 1) => ({ freq: "monthly", interval, monthly: { kind: "day", day: n } });
const weekly = (weekdays: number[], interval = 1) => ({ freq: "weekly", interval, weekdays });

describe("Todoist's repetitions", () => {
  it("are understood in English", () => {
    expect(rule("every day at 9am")).toEqual({ freq: "daily", interval: 1 });
    expect(rule("daily")).toEqual({ freq: "daily", interval: 1 });
    expect(rule("every other day")).toEqual({ freq: "daily", interval: 2 });
    expect(rule("ev 3 days starting jan 3")).toEqual({ freq: "daily", interval: 3 });
    expect(rule("every monday, friday")).toEqual(weekly([1, 5]));
    expect(rule("every other tue")).toEqual(weekly([2], 2));
    expect(rule("every 2 weeks on mon")).toEqual(weekly([1], 2));
    expect(rule("every week")).toEqual(weekly([4]));
    expect(rule("every weekday")).toEqual(weekly([1, 2, 3, 4, 5]));
    expect(rule("every month")).toEqual(day(15));
    expect(rule("every 15th")).toEqual(day(15));
    expect(rule("every 3 months on the 2nd")).toEqual(day(2, 3));
    expect(rule("every 3rd friday")).toEqual({ freq: "monthly", interval: 1, monthly: { kind: "weekday", nth: 3, weekday: 5 } });
    expect(rule("every last day of the month")).toEqual(day(31));
    expect(rule("every last workday")).toEqual({ freq: "monthly", interval: 1, monthly: { kind: "lastBusinessDay" } });
    expect(rule("every jan 15")).toEqual({ freq: "yearly", interval: 1 });
    expect(rule("every! day")).toEqual({ freq: "daily", interval: 1 });
  });

  it("are understood in the other languages of the app", () => {
    expect(rule("tous les jours à 9h30", "fr")).toEqual({ freq: "daily", interval: 1 });
    expect(rule("tous les 15 du mois", "fr")).toEqual(day(15));
    expect(rule("toutes les 2 semaines", "fr")).toEqual(weekly([4], 2));
    expect(rule("chaque dernier vendredi du mois", "fr")).toEqual({ freq: "monthly", interval: 1, monthly: { kind: "weekday", nth: -1, weekday: 5 } });
    expect(rule("tous les lundis", "fr")).toEqual(weekly([1]));
    expect(rule("cada 2 días", "es")).toEqual({ freq: "daily", interval: 2 });
    expect(rule("toda segunda-feira às 9", "pt")).toEqual(weekly([1]));
    expect(rule("todo dia 10", "pt_BR")).toEqual(day(10));
    expect(rule("alle 2 Tage um 9 Uhr", "de")).toEqual({ freq: "daily", interval: 2 });
    expect(rule("jeden Montag", "de")).toEqual(weekly([1]));
    expect(rule("ogni giorno alle 9", "it")).toEqual({ freq: "daily", interval: 1 });
  });

  it("are left as they are when they cannot be the same here", () => {
    for (const s of ["every! 3 days", "every day until march 3", "every day for 3 weeks", "every full moon", "every 100 days", "every 2 mondays", "every jan 20", "every 12 hours", "every 15, 30", "every 40th", ""]) expect([s, rule(s)]).toEqual([s, null]);
    expect(rule("每天", "zh")).toBeNull();
  });

  it("start on the first date the words tell, without a date", () => {
    const first = (s: string) => repetition(s, "en", null, TODAY)?.date ?? null;
    expect([first("every day"), first("every monday"), first("every 5th"), first("every jan 31"), first("every jan 2")]).toEqual(["2026-01-07", "2026-01-12", "2026-02-05", "2026-01-31", "2027-01-02"]);
    expect([first("every month"), first("every 3 days"), first("every other monday")]).toEqual([null, null, null]);
  });
});

describe("Todoist's written dates", () => {
  it("are read with their time", () => {
    expect([writtenDate("2026-02-03", "en", TODAY), writtenDate("5 Jan", "en", TODAY), writtenDate("Mar 5 2027 at 3pm", "en", TODAY), writtenDate("5 févr.", "fr", TODAY), writtenDate("feb 31", "en", TODAY), writtenDate("someday", "en", TODAY)])
      .toEqual(["2026-02-03", "2026-01-05", "2027-03-05", "2026-02-05", null, null]);
    expect([timeIn("every day at 12am", "en").time, timeIn("3:05 pm", "en").time, timeIn("à 9h30", "fr").time, timeIn("every 9 days", "en").time]).toEqual(["00:00", "15:05", "09:30", null]);
  });
});

describe("Todoist's API", () => {
  const ctx = { status: "Doing", people: new Map([["7", { id: "todoist:7", name: "Ann", email: "ann@example.com" }]]), notes: [], today: TODAY };

  it("gives dates, priority, duration and time", () => {
    const item = (over: object) => apiItem({ id: "a", content: "A", priority: 4, ...over }, ctx);
    expect(item({ due: { date: "2026-01-15", string: "15 jan" }, deadline: { date: "2026-01-20" }, responsible_uid: "7", labels: ["x"], duration: { amount: 45, unit: "minute" } }))
      .toMatchObject({ startDate: "2026-01-15", dueDate: "2026-01-20", priority: 1, assignees: [{ name: "Ann" }], tags: ["x"], estimateMinutes: 45, status: "Doing" });
    expect(item({ priority: 1 }).priority).toBeNull();
    expect(item({ due: { date: "2026-01-15T23:30:00Z", timezone: "Europe/Paris" } })).toMatchObject({ dueDate: "2026-01-16", fields: { "todoist-time": "00:30" } });
    expect(item({ due: { date: "2026-01-15T09:00:00" } })).toMatchObject({ dueDate: "2026-01-15", fields: { "todoist-time": "09:00" } });
    expect(item({ due: { date: "2026-01-15" }, duration: { amount: 3, unit: "day" } })).toMatchObject({ startDate: "2026-01-15", dueDate: "2026-01-17", estimateMinutes: null });
    expect(item({ due: { date: "2026-01-15", string: "every day", lang: "en", is_recurring: true }, deadline: { date: "2026-02-01" } }))
      .toMatchObject({ dueDate: "2026-01-15", startDate: null, repeats: { rule: { freq: "daily" }, text: "every day" }, fields: { "todoist-deadline": "2026-02-01" } });
  });

  it("reads projects in one request", async () => {
    const calls: string[] = [];
    migrationTransport.fetch = (async (url: string, init: RequestInit) => {
      calls.push(`${url} ${new URLSearchParams(String(init.body)).get("resource_types")}`);
      return Response.json({
        projects: [{ id: "p2", name: "Work" }, { id: "p1", name: "Site", parent_id: "p2", description: "About" }, { id: "p3", name: "Inbox", inbox_project: true }, { id: "p4", name: "Gone", is_archived: true }],
        sections: [{ id: "s2", project_id: "p1", name: "Done", order_key: "b" }, { id: "s1", project_id: "p1", name: "Doing", order_key: "a" }],
        items: [
          { id: "t2", project_id: "p1", content: "Second", child_order: 2, section_id: "s2" }, { id: "t1", project_id: "p1", content: "First", child_order: 1 },
          { id: "t3", project_id: "p1", content: "Sub", parent_id: "t1", child_order: 1, due: { date: "2026-01-15", is_recurring: true, string: "every day" } },
          { id: "t4", project_id: "p1", content: "Sub done", parent_id: "t1", child_order: 2, checked: true }, { id: "t5", project_id: "p1", content: "Over", checked: true }, { id: "t6", project_id: "p2", content: "Else" },
        ],
        notes: [{ id: "n1", item_id: "t1", posted_uid: "7", content: "Hi", posted_at: "2026-01-02T10:00:00Z", file_attachment: { file_name: "a.pdf", file_url: "https://files.todoist.com/a.pdf", file_size: 3 } }],
        collaborators: [], user: { id: "7", full_name: "Ann", email: "ann@example.com" },
      });
    }) as typeof realFetch;
    expect(await todoist.api!.projects({ token: "t" }, "en")).toEqual([{ id: "p3", name: "Inbox" }, { id: "p2", name: "Work" }, { id: "p1", name: "Work › Site" }]);
    const [p] = (await todoist.api!.read({ token: "t" }, ["p1"], "en")).projects;
    expect(calls).toHaveLength(2);
    expect(p).toMatchObject({ name: "Site", description: "About", statuses: [{ name: "(No section)" }, { name: "Doing" }, { name: "Done" }] });
    expect(p.tasks.map((t) => [t.title, t.status])).toEqual([["First", "(No section)"], ["Second", "Done"]]);
    expect(p.tasks[0].items).toEqual([{ text: "Sub (2026-01-15, every day)", done: false }, { text: "Sub done", done: true }]);
    expect(p.tasks[0].comments).toEqual([{ author: "Ann", date: "2026-01-02T10:00:00Z", text: "Hi" }]);
    expect(p.tasks[0].attachments).toEqual([{ name: "a.pdf", url: "https://files.todoist.com/a.pdf", size: 3, upload: true }]);
    await expect(todoist.api!.read({ token: "t" }, ["p4"], "en")).rejects.toMatchObject({ statusCode: 400 });
  });

  it("sends the token to Todoist only", async () => {
    migrationTransport.fetch = (async () => new Response("x")) as typeof realFetch;
    const file = (url: string) => todoist.api!.download!({ token: "t" }, { name: "a", url, size: null, upload: true }, 100);
    expect((await file("https://files.todoist.com/a"))?.data.toString()).toBe("x");
    expect(await file("https://example.com/a")).toBeNull();
    await expect(todoist.api!.projects({ token: "a b" }, "en")).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("Todoist's CSV export", () => {
  const HEAD = ["TYPE", "CONTENT", "DESCRIPTION", "PRIORITY", "INDENT", "AUTHOR", "RESPONSIBLE", "DATE", "DATE_LANG", "TIMEZONE", "DURATION", "DURATION_UNIT", "DEADLINE", "DEADLINE_LANG"];
  const row = (o: Record<string, string>) => HEAD.map((h) => o[h] ?? "");
  const rows = [HEAD,
    row({ TYPE: "task", CONTENT: "Call @phone mail a@b.c", PRIORITY: "1", INDENT: "1", RESPONSIBLE: "Ann (7)", DATE: "every monday at 9am", DATE_LANG: "en", DURATION: "30", DURATION_UNIT: "minute" }),
    row({ TYPE: "note", CONTENT: "See [[file {\"file_name\":\"a.pdf\",\"file_url\":\"https://files.todoist.com/a.pdf\"}]]", AUTHOR: "Bob (8)" }),
    row({}),
    row({ TYPE: "section", CONTENT: "Later" }),
    row({ TYPE: "task", CONTENT: "Trip", PRIORITY: "4", INDENT: "1", DATE: "every full moon", DATE_LANG: "en", DEADLINE: "2026-03-01" }),
    row({ TYPE: "task", CONTENT: "Book", PRIORITY: "2", INDENT: "2" }),
    row({ TYPE: "task", CONTENT: "Hotel", INDENT: "3" }),
    row({ TYPE: "task", CONTENT: "Pack", INDENT: "9" }),
    row({ TYPE: "section", CONTENT: "Empty" })];

  it("gives sections, labels, sub-tasks, comments and repetitions", () => {
    const s = todoistCsv(rows, "Home [2203306141].csv", "en", TODAY);
    const [p] = s.projects;
    expect(p.name).toBe("Home");
    expect(p.statuses.map((x) => x.name)).toEqual(["(No section)", "Later", "Empty"]);
    expect(p.tasks).toHaveLength(2);
    expect(p.tasks[0]).toMatchObject({
      title: "Call mail a@b.c", labels: ["phone"], priority: 1, assignee: "todoist:7", dueDate: "2026-01-12", repeats: { rule: { freq: "weekly", weekdays: [1] } }, estimateMinutes: 30,
      comments: [{ author: "Bob", text: "See" }], attachments: [{ name: "a.pdf" }], fields: { "todoist-time": "09:00" },
    });
    expect(p.tasks[1]).toMatchObject({ priority: null, dueDate: "2026-03-01", repeats: { rule: null, text: "every full moon" }, items: [{ text: "Book" }, { text: "Book › Hotel" }, { text: "Book › Hotel › Pack" }] });
    // The same file gives the same ids: nothing is brought twice.
    expect(todoistCsv(rows, "Home.csv", "en", TODAY).projects[0].tasks.map((t) => t.id)).toEqual(p.tasks.map((t) => t.id));
  });

  it("refuses other files", () => {
    expect(() => todoist.file!.read(Buffer.from(toCsv([["Title"], ["A"]])), "a.csv", "en")).toThrow("not a Todoist project");
    expect(() => todoistCsv([HEAD], "a.csv", "en")).toThrow("holds no task");
  });
});
