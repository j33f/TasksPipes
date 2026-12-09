/**
 * The personal daily report: what one person did during the day (from the day before at REPORT_HOUR), grouped by
 * space (team, personal space) then by pipe, telling what they did themselves from what their AI agent did for them
 * over MCP ("via AI": the history entry came through an agent token).
 *
 * Each person chooses where it goes: by e-mail, and/or POSTed to a URL of theirs (signed JSON, or a message for
 * Slack, Mattermost, Microsoft Teams or Discord), with the same protections as a pipe's webhook. Confidential and
 * team-only pipes stay in the app: a URL only gets how many of their tasks moved.
 */
import crypto from "node:crypto";
import { aiConfig, complete } from "./ai.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { one, query, type Queryable } from "./db.js";
import { decrypt, encrypt } from "./auth.js";
import { bad } from "./errors.js";
import { TASK_KEY_PREFIX } from "./git.js";
import { intlTag, LANG_SQL, langOf, localeOf, localize, tr, type Locale } from "./i18n.js";
import { escape, mailEnabled, mailLayout, mailStyle, sendHtmlMail, type MailTheme } from "./mail.js";
import { pipeTypeById, stageLabel, type Status } from "./pipeTypes.js";
import { LIMITS, rateLimited } from "./rate-limit.js";
import { md } from "./outline-reports.js";
import { claim, reportDay } from "./reports.js";
import { addDays, dailyPeriod, localDay, type Period } from "./time.js";
import { cleanFormat, cleanUrl, postSigned } from "./webhooks.js";
import type { Format } from "./chat.js";

const ACTIVE: Status[] = ["started", "ongoing"];

/** The sections of a group, in the order they are shown. */
export const SECTIONS = ["created", "started", "done", "blocked", "dropped", "inProgress", "stillBlocked"] as const;
export type Section = (typeof SECTIONS)[number];

const SECTION_TITLES: Record<Section, string> = {
  created: "Created or accepted",
  started: "Started",
  done: "Done",
  blocked: "Blocked",
  dropped: "Dropped",
  inProgress: "Still in progress",
  stillBlocked: "Still blocked",
};

export interface MyEvent {
  task_id: string;
  actor_id: string;
  type: string;
  created_at: Date;
  from_status: Status | null;
  to_status: Status | null;
  from_pipe_id: string | null;
  to_pipe_id: string | null;
  to_space_id: string | null;
  to_stage: string | null;
  /** "agent" when it came through an AI agent's token. */
  via_kind: string | null;
}

export interface MyTask {
  id: string;
  number: number;
  title: string;
  /** Column it was in at that moment. */
  stage: string | null;
  /** Done by the person's AI agent (MCP) rather than by themselves. */
  viaAgent: boolean;
}

export interface MyGroup {
  space: { id: string; name: string; kind: "user" | "team"; mine: boolean };
  /** null: the space's incoming bucket. */
  pipe: { id: string; name: string; kind: string } | null;
  /** Confidential or team-only pipe: kept out of what is sent to a URL. */
  confidential: boolean;
  sections: Record<Section, MyTask[]>;
}

export interface MyReport {
  period: { start: string; end: string };
  groups: MyGroup[];
  /** Changes made by the person themselves, and by their AI agent. */
  counts: { self: number; agent: number };
}

export interface PlaceInfo {
  pipes: Map<string, { id: string; name: string; kind: string; spaceId: string }>;
  spaces: Map<string, { id: string; name: string; kind: "user" | "team"; userId: string | null }>;
  tasks: Map<string, { id: string; number: number; title: string }>;
}

const emptySections = () => Object.fromEntries(SECTIONS.map((s) => [s, []])) as unknown as Record<Section, MyTask[]>;

/**
 * Builds the report from the history of the tasks the person changed: `events` holds every event of those tasks up
 * to the end of the period, in any order.
 */
export function buildMyReport(userId: string, events: MyEvent[], place: PlaceInfo, period: Period): MyReport {
  const b: Builder = { userId, place, groups: new Map() };
  const counts = { self: 0, agent: 0 };
  for (const [id, list] of eventsByTask(events)) {
    const mine = list.filter((e) => e.actor_id === userId && e.created_at >= period.start && e.created_at < period.end);
    for (const e of mine) {
      const viaAgent = e.via_kind === "agent";
      counts[viaAgent ? "agent" : "self"]++;
      const g = groupOf(b, e.to_space_id, e.to_pipe_id);
      for (const section of sectionsEntered(e)) put(b, g, section, id, e.to_stage, viaAgent);
    }
    if (!mine.length) continue;
    // Where the tasks the person worked on stand at the end of the day (whoever moved them last).
    const end = [...list].reverse().find((e) => e.created_at < period.end);
    if (end?.to_pipe_id && end.to_status && (ACTIVE.includes(end.to_status) || end.to_status === "blocked")) {
      put(b, groupOf(b, end.to_space_id, end.to_pipe_id), end.to_status === "blocked" ? "stillBlocked" : "inProgress", id, end.to_stage, end.via_kind === "agent" && end.actor_id === userId);
    }
  }
  const sorted = [...b.groups.values()].filter((g) => SECTIONS.some((s) => g.sections[s].length)).sort(compareGroups);
  return { period: { start: period.start.toISOString(), end: period.end.toISOString() }, groups: sorted, counts };
}

/** The report being built: its groups by space and pipe. */
interface Builder {
  userId: string;
  place: PlaceInfo;
  groups: Map<string, MyGroup>;
}

/** Events by task, oldest first. */
function eventsByTask(events: MyEvent[]): Map<string, MyEvent[]> {
  const byTask = new Map<string, MyEvent[]>();
  for (const e of [...events].sort((a, b) => a.created_at.getTime() - b.created_at.getTime())) {
    if (!byTask.has(e.task_id)) byTask.set(e.task_id, []);
    byTask.get(e.task_id)!.push(e);
  }
  return byTask;
}

/** The group of a space and pipe, made on first use; null when the place is not known (not visible). */
function groupOf(b: Builder, spaceId: string | null, pipeId: string | null): MyGroup | null {
  const pipe = pipeId ? b.place.pipes.get(pipeId) : null;
  const space = b.place.spaces.get(pipe?.spaceId ?? spaceId ?? "");
  if (!space || (pipeId && !pipe)) return null;
  const key = `${space.id}|${pipe?.id ?? ""}`;
  if (!b.groups.has(key)) {
    const type = pipe ? pipeTypeById(pipe.kind) : null;
    b.groups.set(key, {
      space: { id: space.id, name: space.name, kind: space.kind, mine: space.userId === b.userId },
      pipe: pipe ? { id: pipe.id, name: pipe.name, kind: pipe.kind } : null,
      confidential: Boolean(type?.confidential || type?.teamOnly),
      sections: emptySections(),
    });
  }
  return b.groups.get(key)!;
}

/** Lists a task in a section of a group: once per section, its latest entry wins. */
function put(b: Builder, g: MyGroup | null, section: Section, taskId: string, stage: string | null, viaAgent: boolean) {
  const t = b.place.tasks.get(taskId);
  if (!g || !t) return;
  const list = g.sections[section];
  const at = list.findIndex((x) => x.id === taskId);
  if (at >= 0) list.splice(at, 1);
  list.push({ id: t.id, number: t.number, title: t.title, stage, viaAgent });
}

/** The sections an event puts its task in: created, or entering a group of states. */
function sectionsEntered(e: MyEvent): Section[] {
  const entered = (s: Status[]) => Boolean(e.to_status && s.includes(e.to_status) && !(e.from_status && s.includes(e.from_status)));
  const out: Section[] = [];
  if (e.type === "created" || e.type === "accepted") out.push("created");
  if (entered(ACTIVE)) out.push("started");
  if (entered(["done"])) out.push("done");
  if (entered(["blocked"])) out.push("blocked");
  if (entered(["abandoned"])) out.push("dropped");
  return out;
}

/** One's own spaces first, then by space name, the space's incoming first, then by pipe name. */
const compareGroups = (a: MyGroup, b: MyGroup) =>
  Number(b.space.mine) - Number(a.space.mine)
  || a.space.name.localeCompare(b.space.name)
  || Number(!a.pipe) - Number(!b.pipe)
  || (a.pipe?.name ?? "").localeCompare(b.pipe?.name ?? "");

export const isEmpty = (r: MyReport) => !r.groups.length;

// ---------------------------------------------------------------------------
// Loading from the database

/** The events of every task the person changed during the period, and the names of their places. */
async function loadMyHistory(userId: string, period: Period, db?: Queryable) {
  const events = (
    await query(
      `SELECT e.task_id, e.actor_id, e.type, e.created_at, e.from_status, e.to_status, e.from_pipe_id, e.to_pipe_id,
              e.to_space_id, e.to_stage, k.kind AS via_kind
       FROM task_events e LEFT JOIN api_tokens k ON k.id = e.via_token_id
       WHERE e.task_id IN (SELECT DISTINCT task_id FROM task_events WHERE actor_id = $1 AND created_at >= $2 AND created_at < $3)
         AND e.created_at < $3
       ORDER BY e.created_at, e.id`,
      [userId, period.start, period.end],
      db
    )
  ).rows as MyEvent[];
  const place: PlaceInfo = { pipes: new Map(), spaces: new Map(), tasks: new Map() };
  const taskIds = [...new Set(events.map((e) => e.task_id))];
  if (!taskIds.length) return { events, place };
  const pipeIds = [...new Set(events.map((e) => e.to_pipe_id).filter(Boolean))] as string[];
  const [tasks, pipes] = await Promise.all([
    query(`SELECT id, number, title FROM tasks WHERE id = ANY($1)`, [taskIds], db),
    query(`SELECT id, name, kind, space_id FROM pipes WHERE id = ANY($1)`, [pipeIds], db),
  ]);
  for (const t of tasks.rows) place.tasks.set(t.id, { id: t.id, number: t.number, title: t.title });
  for (const p of pipes.rows) place.pipes.set(p.id, { id: p.id, name: p.name, kind: p.kind, spaceId: p.space_id });
  const spaceIds = [...new Set([...events.map((e) => e.to_space_id), ...pipes.rows.map((p) => p.space_id)].filter(Boolean))] as string[];
  const spaces = await query(
    `SELECT s.id, s.kind, s.user_id, COALESCE(su.name, s.name) AS name FROM spaces s LEFT JOIN users su ON su.id = s.user_id WHERE s.id = ANY($1)`,
    [spaceIds],
    db
  );
  for (const s of spaces.rows) place.spaces.set(s.id, { id: s.id, name: s.name, kind: s.kind, userId: s.user_id });
  return { events, place };
}

/** The report day whose period holds `now`: today until the report hour, then tomorrow. */
export function currentReportDay(now = new Date()): string {
  const today = localDay(now, config.timezone);
  return now >= dailyPeriod(today, config.reportHour, config.timezone).end ? addDays(today, 1) : today;
}

/** The person's report for a local day (from the day before at REPORT_HOUR). */
export async function myDailyReport(userId: string, day: string): Promise<MyReport> {
  const period = dailyPeriod(day, config.reportHour, config.timezone);
  const { events, place } = await loadMyHistory(userId, period);
  return buildMyReport(userId, events, place, period);
}

// ---------------------------------------------------------------------------
// What is sent

const taskUrl = (id: string) => `${config.appUrl}/?task=${id}`;
const keyOf = (t: MyTask) => `${TASK_KEY_PREFIX}-${t.number}`;
const placeName = (lang: Locale, g: MyGroup) =>
  `${g.space.mine ? tr(lang, "My space") : g.space.name} › ${g.pipe ? g.pipe.name : tr(lang, "Incoming")}`;
const stageName = (lang: Locale, g: MyGroup, t: MyTask) => (g.pipe && t.stage ? localize(lang, stageLabel(g.pipe.kind, t.stage) ?? t.stage) : null);
const when = (iso: string, lang: Locale) =>
  new Intl.DateTimeFormat(intlTag(lang), { timeZone: config.timezone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

/**
 * The report as facts for an AI (the instance's, or the person's agent over MCP): confidential pipes are left out
 * altogether, counts included, since they count them; column names in the person's language.
 */
export function myReportFacts(r: MyReport, lang: Locale, keep: (g: MyGroup) => boolean = () => true) {
  return {
    period: r.period,
    places: r.groups
      .filter((g) => !g.confidential && keep(g))
      .map((g) => ({
        place: placeName(lang, g),
        ...Object.fromEntries(
          SECTIONS.filter((s) => g.sections[s].length).map((s) => [
            s,
            g.sections[s].map((t) => ({ id: t.id, key: keyOf(t), title: t.title, stage: stageName(lang, g, t), viaAgent: t.viaAgent })),
          ])
        ),
      })),
  };
}

const SUMMARY_RULES = (tag: string) => `You write the summary of a work day in a task manager, for a status report a manager can read.
The day is given as JSON: by place ("Team › Pipe": a project, a client, an area of work), the tasks created or
accepted, started, finished (done), blocked or dropped during the period, and those still in progress or still blocked
at its end, each with its title and the start of its description; "viaAgent" marks work done by the person's AI agent.

Write Markdown only, in this form, one block per place that has something worth telling, the most significant first:

**<place, as given>**
- <one fact>
- <another fact>

Rules:
- Each bullet is one short, factual, impersonal statement of an outcome or a state, in the past tense or as a noun
  phrase: "Mise en production suite aux derniers correctifs", "Refonte du formulaire de contact en cours". Never
  address the reader ("you") nor name a person.
- Synthesize: group related tasks into one bullet and say what was achieved and why it matters, drawn from titles and
  descriptions. Never just list tasks, never "task X finished", no task keys or numbers.
- Work done by the AI agent counts like the rest: never leave a task out because "viaAgent" is true; summarize it
  the same way, without saying who did it.
- 1 to 4 bullets per place. Put what is blocked last, starting with "Blocked:" in the language of the summary,
  with the reason when the report gives it. Leave out minor housekeeping.
- Use only what the report says, invent nothing. No introduction, no conclusion, no other heading.
- Write in the language of the BCP 47 tag ${tag}.`;

/** Enough of each task's description for the AI to tell what the work was about. */
const DESCRIPTION_CHARS = 500;

/** The facts of a report, each task with the start of its description (none when empty). */
async function withDescriptions(facts: ReturnType<typeof myReportFacts>) {
  const tasks = facts.places.flatMap((p) => SECTIONS.flatMap((s) => ((p as Record<string, unknown>)[s] as { id: string }[] | undefined) ?? []));
  const { rows } = await query<{ id: string; description: string }>(
    `SELECT id, left(description, $2) AS description FROM tasks WHERE id = ANY($1) AND description <> ''`,
    [[...new Set(tasks.map((t) => t.id))], DESCRIPTION_CHARS]
  );
  const of = new Map(rows.map((r) => [r.id, r.description.trim()]));
  return {
    ...facts,
    places: facts.places.map((p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [
      k,
      Array.isArray(v) ? v.map(({ id, ...t }) => ({ ...t, ...(of.get(id) ? { description: of.get(id) } : {}) })) : v,
    ]))),
  };
}

/** The instance's AI summary of a report (never its confidential pipes): null when there is nothing to tell, outside them. */
async function summarize(r: MyReport, day: string, lang: Locale): Promise<string | null> {
  const cfg = aiConfig();
  if (!cfg?.model) throw bad("No AI assistant is set up on this instance");
  const facts = myReportFacts(r, lang);
  if (!facts.places.length) return null;
  const text = await complete(cfg, SUMMARY_RULES(intlTag(lang)), [{ role: "user", content: JSON.stringify({ day, ...(await withDescriptions(facts)) }) }], { maxTokens: 4000 });
  // An empty answer is a failure, not an empty day: a model that reasons first can spend all its tokens doing so.
  if (!text.trim()) throw bad("The AI gave no answer: it may have run out of tokens");
  return text.trim().slice(0, 4000);
}

/** The instance's AI summary of the person's report for a day, asked from the app. */
export async function summarizeMyReport(userId: string, day: string, lang: Locale): Promise<string | null> {
  return summarize(await myDailyReport(userId, day), day, lang);
}

/**
 * The summary that heads a report sent by e-mail or to a URL, when the instance has an AI: null without one, or when
 * it fails (the report goes out all the same, without it).
 */
export async function summaryToSend(r: MyReport, day: string, lang: Locale): Promise<string | null> {
  if (!aiConfig()?.model || !myReportFacts(r, lang).places.length) return null;
  // The same day, sent by e-mail or to a URL and published in Outline, costs one call to the AI.
  const key = crypto.createHash("sha256").update(JSON.stringify([day, lang, myReportFacts(r, lang)])).digest("hex");
  const now = Date.now();
  for (const [k, v] of sentSummaries) if (now - v.at > SUMMARY_KEPT_MS) sentSummaries.delete(k);
  const kept = sentSummaries.get(key);
  if (kept) return kept.text;
  try {
    const text = await summarize(r, day, lang);
    sentSummaries.set(key, { text, at: now });
    return text;
  } catch (err) {
    console.warn(`Daily report summary skipped: ${(err as Error).message}`);
    return null;
  }
}

/** Summaries made for sending, kept a while for the other ways the same report goes (e-mail, URL, Outline). */
const sentSummaries = new Map<string, { text: string | null; at: number }>();
const SUMMARY_KEPT_MS = 2 * 3600_000;

/** The AI's summary (bold place lines and "- " bullets) as e-mail HTML: everything escaped, only those two kept. */
export function summaryHtml(text: string, st: ReturnType<typeof mailStyle>): string {
  const inline = (s: string) => escape(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  const out: string[] = [];
  let items: string[] = [];
  const flush = () => { if (items.length) out.push(st.list(items)); items = []; };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const bullet = /^[-*•]\s+(.*)$/.exec(line);
    if (bullet) { items.push(inline(bullet[1])); continue; }
    flush();
    if (line) out.push(`<p style="margin:10px 0 2px">${inline(line)}</p>`);
  }
  flush();
  return out.join("");
}

const summary = (lang: Locale, r: MyReport) =>
  tr(lang, "From {start} to {end}: {self} changes by you, {agent} by your AI agent (MCP).", {
    start: when(r.period.start, lang), end: when(r.period.end, lang), self: r.counts.self, agent: r.counts.agent,
  });

export function myReportEmail(r: MyReport, lang: Locale, day: string, theme: MailTheme = null, aiSummary: string | null = null) {
  const st = mailStyle(theme);
  const head = aiSummary ? st.heading(tr(lang, "Summary of the day")) + st.box(summaryHtml(aiSummary, st)) : "";
  const viaAi = st.muted(` · ${escape(tr(lang, "via AI"))}`, "font-weight:600");
  const body = r.groups.map((g) => {
    const sections = SECTIONS.filter((s) => g.sections[s].length).map((s) => {
      const items = g.sections[s].map((t) => {
        const stage = stageName(lang, g, t);
        return `${st.link(taskUrl(t.id), keyOf(t), "font-weight:600")} ${escape(t.title)}${stage ? st.muted(` · ${escape(stage)}`) : ""}${t.viaAgent ? viaAi : ""}`;
      });
      return `<p style="margin:10px 0 2px">${st.muted(escape(`${tr(lang, SECTION_TITLES[s])} (${g.sections[s].length})`))}</p>${st.list(items)}`;
    }).join("");
    return st.heading(placeName(lang, g)) + sections;
  }).join("");
  const title = tr(lang, "Your day — {day}", { day });
  return {
    subject: title,
    html: mailLayout(lang, {
      title,
      intro: summary(lang, r),
      body: head + body,
      theme,
      action: { label: tr(lang, "Open TasksPipes"), url: `${config.appUrl}/` },
      footer: escape(tr(lang, "You receive this e-mail because you asked for your daily report (Settings › My daily report).")),
    }),
  };
}

/** The signed JSON body: the whole report, confidential pipes reduced to their counts. */
export function myReportJson(r: MyReport, day: string, user: { id: string; name: string }, aiSummary: string | null = null) {
  const open = r.groups.filter((g) => !g.confidential);
  return {
    event: "report.daily",
    day,
    period: r.period,
    user,
    counts: r.counts,
    // The instance's AI summary (Markdown), when it has an AI; never about confidential pipes.
    summary: aiSummary,
    groups: open.map((g) => ({
      space: { id: g.space.id, name: g.space.name, kind: g.space.kind, mine: g.space.mine },
      pipe: g.pipe ? { id: g.pipe.id, name: g.pipe.name, url: `${config.appUrl}/pipes/${g.pipe.id}` } : null,
      sections: Object.fromEntries(SECTIONS.filter((s) => g.sections[s].length).map((s) => [s, g.sections[s].map((t) => ({
        key: keyOf(t), title: t.title, url: taskUrl(t.id), stage: t.stage, viaAgent: t.viaAgent,
      }))])),
    })),
    confidentialTasks: confidentialCount(r),
  };
}

const confidentialCount = (r: MyReport) =>
  new Set(r.groups.filter((g) => g.confidential).flatMap((g) => SECTIONS.flatMap((s) => g.sections[s].map((t) => t.id)))).size;

// Slack's text escapes &, < and >; the others read Markdown (Discord also hides text between || as a spoiler).
const slackText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const markdownText = (s: string) => s.replace(/([\\[\]*_`~])/g, "\\$1");
const discordText = (s: string) => s.replace(/([\\[\]*_`~|])/g, "\\$1");

/**
 * The report as Outline Markdown, under a heading for the person: confidential pipes are left out altogether (the
 * document is read by others), so is the summary, which counts them. Empty when nothing else is left.
 */
export function myReportOutline(r: MyReport, lang: Locale, name: string, aiSummary: string | null = null): string {
  const open = r.groups.filter((g) => !g.confidential);
  if (!open.length) return "";
  const lines = [`## ${md(name)}`];
  // The instance's AI summary first (Markdown, never about confidential pipes), then the tasks.
  if (aiSummary) lines.push("", `### ${md(tr(lang, "Summary of the day"))}`, "", aiSummary);
  for (const g of open) {
    lines.push("", `### ${md(placeName(lang, g))}`);
    for (const s of SECTIONS.filter((x) => g.sections[x].length)) {
      lines.push("", `**${md(`${tr(lang, SECTION_TITLES[s])} (${g.sections[s].length})`)}**`, "");
      for (const t of g.sections[s]) {
        const stage = stageName(lang, g, t);
        lines.push(`- [${keyOf(t)}](${taskUrl(t.id)}) ${md(t.title)}${stage ? ` · ${md(stage)}` : ""}${t.viaAgent ? ` · _${md(tr(lang, "via AI"))}_` : ""}`);
      }
    }
  }
  return lines.join("\n");
}

/** The AI's Markdown summary in a channel's flavour: Slack's bold and bullets, its text escaped; the others read Markdown. */
const chatSummary = (format: Exclude<Format, "json">, text: string) =>
  format === "slack"
    ? slackText(text).replace(/\*\*(.+?)\*\*/g, "*$1*").replace(/^\s*[-*]\s+/gm, "• ")
    : text;

/** The report as a chat message, in the channel's flavour of Markdown. */
export function myReportText(format: Exclude<Format, "json">, r: MyReport, lang: Locale, day: string, aiSummary: string | null = null): string {
  const esc = format === "slack" ? slackText : format === "discord" ? discordText : markdownText;
  const link = (label: string, url: string) => (format === "slack" ? `<${url}|${esc(label)}>` : `[${esc(label)}](${url})`);
  const bold = (s: string) => (format === "slack" ? `*${s}*` : `**${s}**`);
  const italic = (s: string) => `_${s}_`;
  const lines = [bold(esc(tr(lang, "Your day — {day}", { day }))), esc(summary(lang, r))];
  if (aiSummary) lines.push("", bold(esc(tr(lang, "Summary of the day"))), chatSummary(format, aiSummary));
  for (const g of r.groups.filter((x) => !x.confidential)) {
    lines.push("", bold(esc(placeName(lang, g))));
    for (const s of SECTIONS.filter((x) => g.sections[x].length)) {
      lines.push(italic(esc(`${tr(lang, SECTION_TITLES[s])} (${g.sections[s].length})`)));
      for (const t of g.sections[s]) {
        lines.push(`• ${link(`${keyOf(t)} ${t.title}`, taskUrl(t.id))}${t.viaAgent ? ` · ${italic(esc(tr(lang, "via AI")))}` : ""}`);
      }
    }
  }
  const hidden = confidentialCount(r);
  if (hidden) lines.push("", italic(esc(tr(lang, "And {n} tasks of confidential pipes, shown in the app only.", { n: hidden }))));
  return lines.join("\n");
}

/** What is POSTed to the person's URL, in its format. */
export function myReportBody(format: Format, r: MyReport, lang: Locale, day: string, user: { id: string; name: string }, aiSummary: string | null = null): object {
  if (format === "json") return myReportJson(r, day, user, aiSummary);
  const text = myReportText(format, r, lang, day, aiSummary);
  if (format === "slack" || format === "mattermost") return { text };
  // Discord refuses messages over 2000 characters: the end is cut, the app has the rest.
  if (format === "discord") return { content: text.length > 1990 ? `${text.slice(0, 1980)}\n…` : text, allowed_mentions: { parse: [] } };
  return {
    type: "message",
    attachments: [{
      contentType: "application/vnd.microsoft.card.adaptive",
      content: {
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
        type: "AdaptiveCard",
        version: "1.4",
        body: text.split("\n\n").map((block) => ({ type: "TextBlock", text: block, wrap: true })),
        actions: [{ type: "Action.OpenUrl", title: tr(lang, "Open TasksPipes"), url: `${config.appUrl}/` }],
      },
    }],
  };
}

// ---------------------------------------------------------------------------
// Sending

interface Recipient {
  id: string;
  name: string;
  email: string | null;
  locale: Locale | null;
  theme: MailTheme;
  my_report_email: boolean;
  my_report_url: string | null;
  my_report_format: string;
  my_report_secret: string | null;
}

type MailSend = (lang: Locale, to: string, subject: string, html: string) => Promise<unknown>;

/** POSTs the report to the person's URL and records the outcome, shown in their settings. */
async function postReport(u: Recipient, r: MyReport, day: string, now = new Date(), aiSummary: string | null = null) {
  const lang = langOf(u.locale);
  const format = cleanFormat(u.my_report_format);
  const body = JSON.stringify(myReportBody(format, r, lang, day, { id: u.id, name: u.name }, aiSummary));
  const result = await postSigned(u.my_report_url!, decrypt(u.my_report_secret!)!, "report.daily", crypto.randomUUID(), body, now);
  await query(`UPDATE users SET my_report_last = $2 WHERE id = $1`, [u.id, JSON.stringify({ at: now.toISOString(), day, ...result })]);
  return result;
}

const RECIPIENT_COLUMNS = `id, name, email, ${LANG_SQL("users")} AS locale, theme, my_report_email, my_report_url, my_report_format, my_report_secret`;

/**
 * Sends the personal reports of the day once the report hour has passed (call it every minute): to each person who
 * asked for theirs and did something that day. Returns how many went out (e-mails and POSTs).
 */
export async function runMyReports(
  now = new Date(),
  send: MailSend = (l, to, s, h) => sendHtmlMail(l, to, s, h),
  canMail = mailEnabled()
): Promise<number> {
  const day = localDay(now, config.timezone);
  const end = dailyPeriod(day, config.reportHour, config.timezone).end;
  if (now < end || !(await claim("my-daily", end))) return 0;
  const { rows } = await query(
    `SELECT ${RECIPIENT_COLUMNS} FROM users
     WHERE (my_report_email OR my_report_url IS NOT NULL) AND disabled_at IS NULL AND deleted_at IS NULL AND auth_kind <> 'system'`
  );
  let sent = 0;
  for (const u of rows as Recipient[]) {
    const report = await myDailyReport(u.id, day);
    if (isEmpty(report)) continue;
    const lang = langOf(u.locale);
    const mailing = Boolean(u.my_report_email && u.email && canMail);
    const posting = Boolean(u.my_report_url && u.my_report_secret);
    if (!mailing && !posting) continue;
    // One summary for both, in the person's language (chosen, else their browser's, else the instance's), when there is an AI.
    const aiSummary = await summaryToSend(report, day, lang);
    if (mailing) {
      const mail = myReportEmail(report, lang, day, u.theme ?? null, aiSummary);
      await send(lang, u.email!, mail.subject, mail.html).then(() => sent++, () => {});
    }
    if (posting) {
      const { error } = await postReport(u, report, day, now, aiSummary);
      if (!error) sent++;
    }
  }
  return sent;
}

// ---------------------------------------------------------------------------
// The person's settings and report (in the app only: never through an access token)

async function settingsOf(userId: string) {
  const u = await one(`SELECT my_report_email, my_report_url, my_report_format, my_report_secret, my_report_last FROM users WHERE id = $1`, [userId]);
  return {
    email: Boolean(u?.my_report_email),
    // E-mail can be sent by this instance.
    mail: mailEnabled(),
    url: u?.my_report_url ?? null,
    format: u?.my_report_format ?? "json",
    // To check the signature of what is POSTed; the person's own.
    secret: u?.my_report_secret ? decrypt(u.my_report_secret) : null,
    last: u?.my_report_last ?? null,
  };
}

export async function myReportRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // The day in progress by default: what one just did shows at once.
  app.get<{ Querystring: { date?: string } }>("/me/daily-report", async function getMeDailyReport(req) {
    const day = reportDay(req.query.date, currentReportDay());
    const report = await myDailyReport(me(req), day);
    // Column names in the person's language, as the app shows them.
    const lang = localeOf(req);
    for (const g of report.groups) {
      for (const s of SECTIONS) for (const t of g.sections[s]) t.stage = g.pipe && t.stage ? localize(lang, stageLabel(g.pipe.kind, t.stage) ?? t.stage) : t.stage;
    }
    return { day, hour: config.reportHour, timezone: config.timezone, ...report };
  });

  // The instance's AI sums the day up (a paid call: on demand only, within the assistant's limits).
  app.post<{ Body: { date?: unknown } | undefined }>("/me/daily-report/summary", rateLimited(LIMITS.assistant), async function postMeDailyReportSummary(req) {
    const day = reportDay(typeof req.body?.date === "string" ? req.body.date : undefined, currentReportDay());
    return { day, summary: await summarizeMyReport(me(req), day, localeOf(req)) };
  });

  app.get("/me/daily-report/settings", async (req) => settingsOf(me(req)));

  app.put<{ Body: { email?: unknown; url?: unknown; format?: unknown; newSecret?: unknown } }>(
    "/me/daily-report/settings",
    rateLimited(LIMITS.webhooks),
    async function putMeDailyReportSettings(req) {
      const b = req.body || {};
      const u = await one(`SELECT my_report_email, my_report_url, my_report_format, my_report_secret FROM users WHERE id = $1`, [me(req)]);
      const email = "email" in b ? b.email === true : Boolean(u!.my_report_email);
      const url = "url" in b ? (b.url === null || b.url === "" ? null : await cleanUrl(b.url)) : u!.my_report_url;
      const format = "format" in b ? cleanFormat(b.format) : u!.my_report_format;
      // A secret comes with the first URL, and changes on demand; it goes with the URL.
      const secret = !url ? null : !u!.my_report_secret || b.newSecret === true ? encrypt(crypto.randomBytes(24).toString("hex")) : u!.my_report_secret;
      await query(
        `UPDATE users SET my_report_email = $2, my_report_url = $3, my_report_format = $4, my_report_secret = $5,
           my_report_last = CASE WHEN $6 THEN my_report_last END WHERE id = $1`,
        [me(req), email, url, format, secret, url === u!.my_report_url]
      );
      return settingsOf(me(req));
    }
  );

  // Sends the report of the day in progress to the URL now, as shown in the app, to try the receiver (even empty).
  app.post("/me/daily-report/test", rateLimited(LIMITS.webhooks), async function postMeDailyReportTest(req) {
    const u = await one(`SELECT ${RECIPIENT_COLUMNS} FROM users WHERE id = $1`, [me(req)]);
    if (!u?.my_report_url || !u.my_report_secret) throw bad("Give an address first");
    const day = currentReportDay();
    const report = await myDailyReport(u.id, day);
  const result = await postReport(u as Recipient, report, day, new Date(), await summaryToSend(report, day, langOf(u.locale)));
    return { ...result, day };
  });
}
