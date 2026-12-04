import { describe, expect, it } from "vitest";
import { buildMyReport, myReportBody, myReportEmail, myReportOutline, myReportText, summaryHtml, type MyEvent, type PlaceInfo } from "./my-report.js";
import { mailStyle } from "./mail.js";

const ME = "u-me";
const period = { start: new Date("2026-12-02T18:00:00Z"), end: new Date("2026-12-03T18:00:00Z") };
const at = (h: number) => new Date(Date.UTC(2026, 11, 3, h));
const place: PlaceInfo = {
  spaces: new Map([
    ["s-me", { id: "s-me", name: "Alice", kind: "user", userId: ME }],
    ["s-team", { id: "s-team", name: "Ops", kind: "team", userId: null }],
  ]),
  pipes: new Map([
    ["p-run", { id: "p-run", name: "Runbook", kind: "dev", spaceId: "s-team" }],
    ["p-garde", { id: "p-garde", name: "Garde", kind: "garde_alternee", spaceId: "s-me" }],
  ]),
  tasks: new Map([
    ["t1", { id: "t1", number: 1, title: "Fix *the* [login]" }],
    ["t2", { id: "t2", number: 2, title: "Write <docs> & notes" }],
    ["t3", { id: "t3", number: 3, title: "Swap the weekend" }],
    ["t4", { id: "t4", number: 4, title: "Someone else's" }],
  ]),
};
const ev = (e: Partial<MyEvent> & Pick<MyEvent, "task_id" | "created_at">): MyEvent => ({
  actor_id: ME, type: "updated", from_status: null, to_status: "backlog", from_pipe_id: "p-run", to_pipe_id: "p-run",
  to_space_id: "s-team", to_stage: "backlog", via_kind: null, ...e,
});
const events: MyEvent[] = [
  ev({ task_id: "t1", type: "created", created_at: at(9), from_pipe_id: null }),
  ev({ task_id: "t1", created_at: at(10), from_status: "backlog", to_status: "done", to_stage: "termine" }),
  ev({ task_id: "t2", type: "created", created_at: at(11), from_pipe_id: null, via_kind: "agent" }),
  ev({ task_id: "t2", created_at: at(12), from_status: "backlog", to_status: "started", to_stage: "en_cours", via_kind: "agent" }),
  ev({ task_id: "t3", created_at: at(13), to_pipe_id: "p-garde", from_pipe_id: "p-garde", to_space_id: "s-me", from_status: "ready", to_status: "done" }),
  // By someone else: not the person's day.
  ev({ task_id: "t4", created_at: at(14), actor_id: "u-bob", type: "created" }),
];

describe("buildMyReport", () => {
  const r = buildMyReport(ME, events, place, period);

  it("groups the person's work by space and pipe, own space first, telling the AI agent's", () => {
    expect(r.groups.map((g) => `${g.space.name} › ${g.pipe?.name}`)).toEqual(["Alice › Garde", "Ops › Runbook"]);
    const run = r.groups[1];
    expect(run.sections.created.map((t) => [t.number, t.viaAgent])).toEqual([[1, false], [2, true]]);
    expect(run.sections.done.map((t) => t.number)).toEqual([1]);
    expect(run.sections.started.map((t) => [t.number, t.viaAgent])).toEqual([[2, true]]);
    expect(run.sections.inProgress.map((t) => t.number)).toEqual([2]);
    expect(r.counts).toEqual({ self: 3, agent: 2 });
    expect(r.groups[0].confidential).toBe(true);
  });

  it("leaves out others' work and what happened before the day", () => {
    expect(JSON.stringify(r)).not.toContain("Someone else's");
    const before = buildMyReport(ME, [ev({ task_id: "t1", type: "created", created_at: new Date("2026-12-01T10:00:00Z") })], place, period);
    expect(before.groups).toEqual([]);
  });

  it("writes chat messages that escape titles and keep confidential pipes out", () => {
    const slack = myReportText("slack", r, "en", "2026-12-03");
    expect(slack).toContain("Write &lt;docs&gt; &amp; notes");
    expect(slack).toContain("_via AI_");
    expect(slack).not.toContain("Swap the weekend");
    expect(slack).toContain("And 1 tasks of confidential pipes");
    expect(myReportText("mattermost", r, "en", "2026-12-03")).toContain("Fix \\*the\\* \\[login\\]");
    const json = myReportBody("json", r, "en", "2026-12-03", { id: ME, name: "Alice" }) as { groups: unknown[]; confidentialTasks: number };
    expect(json.groups).toHaveLength(1);
    expect(json.confidentialTasks).toBe(1);
  });

  it("puts the AI's summary first, in each format, before the tasks", () => {
    const ai = "**Ops › Runbook**\n- Login fixed <for> everyone & docs drafted\n- Blocked: waiting for the keys";
    const mail = myReportEmail(r, "fr", "2026-12-03", null, ai).html;
    expect(mail).toContain("Résumé de la journée");
    expect(mail).toContain("<strong>Ops › Runbook</strong>");
    expect(mail).toContain("Login fixed &#60;for&#62; everyone &#38; docs drafted");
    expect(mail.indexOf("Login fixed")).toBeLessThan(mail.indexOf("Fix *the* [login]"));
    expect(myReportEmail(r, "en", "2026-12-03").html).not.toContain("Summary of the day");
    const slack = myReportText("slack", r, "en", "2026-12-03", ai);
    expect(slack).toContain("*Summary of the day*\n*Ops › Runbook*\n• Login fixed &lt;for&gt; everyone &amp; docs drafted");
    expect(slack.indexOf("Login fixed")).toBeLessThan(slack.indexOf("Write &lt;docs&gt;"));
    expect(myReportText("mattermost", r, "en", "2026-12-03", ai)).toContain("**Summary of the day**\n**Ops › Runbook**\n- Login fixed");
    expect((myReportBody("json", r, "en", "2026-12-03", { id: ME, name: "Alice" }, ai) as { summary: string }).summary).toBe(ai);
    expect((myReportBody("json", r, "en", "2026-12-03", { id: ME, name: "Alice" }) as { summary: unknown }).summary).toBeNull();
  });

  it("opens the Outline section with the summary, under the person's heading", () => {
    const ai = "**Ops › Runbook**\n- Login fixed";
    const doc = myReportOutline(r, "fr", "Alice", ai);
    expect(doc.startsWith("## Alice\n\n### Résumé de la journée\n\n**Ops › Runbook**\n- Login fixed\n\n### Ops › Runbook")).toBe(true);
    expect(myReportOutline(r, "fr", "Alice")).not.toContain("Résumé de la journée");
  });

  it("renders only bold lines and bullets of the summary in e-mails, everything else escaped", () => {
    const html = summaryHtml("**A**\n- one\n* two\n<script>x</script>\n[link](javascript:alert(1))", mailStyle());
    expect(html).toContain("<strong>A</strong>");
    expect(html.match(/<li/g)).toHaveLength(2);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<a ");
  });

  it("keeps Discord messages under its 2000 characters, without pings", () => {
    const many: MyEvent[] = [];
    const tasks = new Map(place.tasks);
    for (let i = 0; i < 80; i++) {
      tasks.set(`x${i}`, { id: `x${i}`, number: 100 + i, title: `A rather long task title number ${i}` });
      many.push(ev({ task_id: `x${i}`, type: "created", created_at: at(9), from_pipe_id: null }));
    }
    const big = buildMyReport(ME, many, { ...place, tasks }, period);
    const body = myReportBody("discord", big, "en", "2026-12-03", { id: ME, name: "Alice" }) as { content: string; allowed_mentions: object };
    expect(body.content.length).toBeLessThanOrEqual(2000);
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });
});

describe("Outline documents of the personal report", async () => {
  const { personDocTitle, quarterTitle, dayHeading } = await import("./my-report-outline.js");
  it("are named by day, quarter and person, in the language given", () => {
    expect(personDocTitle("2026-12-11", "Jeff Vial")).toBe("2026-12-11-jeff-vial");
    expect(personDocTitle("2026-12-11", "Élodie O'Brien-Ça")).toBe("2026-12-11-elodie-o-brien-ca");
    expect(personDocTitle("2026-12-11", "李")).toBe("2026-12-11");
    expect(quarterTitle("2026-12-11", "fr")).toBe("T4");
    expect(quarterTitle("2026-01-31", "en")).toBe("Q1");
    expect(dayHeading("2026-12-11", "fr")).toBe("Rapport d'activité du 11 décembre 2026");
  });
});
