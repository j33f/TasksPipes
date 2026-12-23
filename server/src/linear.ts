/**
 * Linear as a source of migrations: its CSV export (a workspace's or a view's), or its GraphQL API with a personal key.
 * A project here is a team of Linear or, by the API, one of its projects. Cycles are sprints, sub-issues sub-tasks of the
 * issue they are under (migrate-tree.ts). Issues are known by their identifier (ENG-123), the same in the export and
 * the API.
 */
import { config } from "./config.js";
import { HttpError } from "./errors.js";
import { tr, type Locale } from "./i18n.js";
import { answerFile, answerJson, fileText, patiently, toolFetch, type Credentials, type Importer } from "./migrate-http.js";
import {
  MAX_MIGRATION_TASKS, guessStatus, priorityOf,
  type ProjectRef, type Source, type SourceAttachment, type SourceComment, type SourceField, type SourcePerson, type SourceSprint, type SourceStatus,
  type SourceValue,
} from "./migrate.js";
import { treeSource, type TreeItem, type TreeProject } from "./migrate-tree.js";
import { asNumber, csvDate, unique, usesMonthFirst } from "./migrate-values.js";
import { csvRows, norm } from "./pipe-io.js";
import type { Status } from "./pipeTypes.js";
import { addDays, localDay } from "./time.js";

type Json = Record<string, any>;

const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
const nodes = (v: Json | null | undefined) => list(v?.nodes);
const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const IDENTIFIER = /^[A-Z0-9_]{1,20}-\d{1,9}$/i;

export const linearSource = (projects: TreeProject[], lang: Locale): Source => treeSource(projects, { prefix: "linear", created: tr(lang, "Created in Linear") }, lang);

const PROJECT = "linear-project";
const MILESTONE = "linear-milestone";
const CYCLE = "linear-cycle";

/** The fields an issue has here, its project as a list when they are few enough. */
function fieldsOf(items: TreeItem[], lang: Locale): SourceField[] {
  const projects = unique(items.map((i) => i.fields[PROJECT]).filter((v): v is string => typeof v === "string"));
  return [
    projects.length <= 50 && projects.every((p) => p.length <= 100)
      ? { id: PROJECT, name: tr(lang, "Project"), type: "select", options: projects } : { id: PROJECT, name: tr(lang, "Project"), type: "text" },
    { id: MILESTONE, name: tr(lang, "Milestone"), type: "text" },
    { id: CYCLE, name: "Cycle", type: "text" },
  ];
}

/** Cycles as sprints: one ends the day before the next one starts. */
function inTurn(sprints: SourceSprint[]): SourceSprint[] {
  const sorted = [...sprints].sort((a, b) => (a.startsOn ?? "9999").localeCompare(b.startsOn ?? "9999"));
  return sorted.map((s, i) => {
    const next = sorted[i + 1]?.startsOn;
    return next && s.startsOn && s.endsOn && s.endsOn >= next && next > s.startsOn ? { ...s, endsOn: addDays(next, -1) } : s;
  });
}

const cycleName = (name: string, number: string, lang: Locale) => name || tr(lang, "Cycle {n}", { n: number });

// ---------------------------------------------------------------------------
// Files: links of the texts to Linear's private storage

const FILE_HOST = "uploads.linear.app";
const isStored = (url: string) => URL.canParse(url) && new URL(url).protocol === "https:" && new URL(url).hostname === FILE_HOST;

/** A text without its links to files Linear stores, which become attachments: only their names stay. */
function withoutFiles(markdown: string, files: SourceAttachment[]): string {
  return markdown.replace(/!?\[([^[\]\n]{0,300})\]\((https:\/\/uploads\.linear\.app\/[^)\s]{1,1000})\)/g, (_, label: string, url: string) => {
    const name = label.trim() || "file";
    if (!files.some((f) => f.url === url)) files.push({ name: name.slice(0, 255), url, size: null, upload: true });
    return name;
  });
}

// ---------------------------------------------------------------------------
// The API

const HOSTS = ["api.linear.app"] as const;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Issues per request: with what each holds, about half of the 10,000 points a query may cost. */
const PAGE = 25;

/** Asks Linear; an answer with errors, even partial, is a failure: nothing goes missing in silence. */
async function ask(c: Credentials, query: string, variables: Json = {}): Promise<Json> {
  const token = (c.token ?? "").trim();
  const refused = () => new HttpError(400, "{tool} refused the connection: check the token", { tool: "Linear" });
  if (!/^[\x21-\x7e]+$/.test(token)) throw refused();
  const init = { method: "POST", headers: { authorization: token, "content-type": "application/json" }, body: JSON.stringify({ query, variables }) };
  let code = "";
  const body = (await answerJson("Linear", () => patiently(async () => {
    const res = await toolFetch(HOSTS, "https://api.linear.app/graphql", init);
    if (res.status !== 400 && !res.ok) return res;
    const answer = (await res.json().catch(() => null)) as Json | null;
    const error = list(answer?.errors)[0];
    code = error ? text(error.extensions?.code) || "?" : "";
    // Errors come with any status: the ones that mean something get theirs.
    const status = /RATELIMITED/i.test(code) ? 429 : /AUTHENTICATION/i.test(code) ? 401 : answer?.data || error ? 200 : 502;
    return Response.json(answer, { status, headers: res.headers.get("retry-after") ? { "retry-after": res.headers.get("retry-after")! } : {} });
  }))) as Json | null;
  if (code || !body?.data) throw new HttpError(502, "{tool} answered with an error ({status})", { tool: "Linear", status: code.slice(0, 60) || "?" });
  return body.data;
}

const MORE = "pageInfo { hasNextPage endCursor }";
/** What an issue holds in number: the start is read with the issue, the rest apart. */
const PARTS = {
  labels: [20, "name"],
  comments: [20, "body createdAt quotedText user { name } externalUser { name } botActor { name }"],
  attachments: [10, "title url"],
  relations: [10, "type relatedIssue { identifier }"],
  inverseRelations: [10, "type issue { identifier }"],
} as const;

const ISSUE = `identifier title description priority estimate dueDate createdAt trashed
  state { name type position } assignee { id name email } parent { identifier } project { name } projectMilestone { name }
  team { id key timezone issueEstimationType } cycle { id number name description startsAt endsAt isActive isPast completedAt }
  ${Object.entries(PARTS).map(([part, [first, fields]]) => `${part}(first: ${first}) { nodes { ${fields} } ${MORE} }`).join("\n  ")}`;

export const QUERIES = {
  teams: `query Teams($after: String) { teams(first: 100, after: $after) { nodes { id name key } ${MORE} } }`,
  projects: `query Projects($after: String) { projects(first: 100, after: $after) { nodes { id name } ${MORE} } }`,
  team: `query Team($id: String!) { team(id: $id) { name states(first: 100) { nodes { name type position } } } }`,
  project: `query Project($id: String!) { project(id: $id) { name } }`,
  issues: `query Issues($filter: IssueFilter, $after: String) { issues(first: ${PAGE}, after: $after, filter: $filter) { nodes { ${ISSUE} } ${MORE} } }`,
  ...Object.fromEntries(Object.entries(PARTS).map(([part, [, fields]]) =>
    [part, `query More($id: String!, $after: String) { issue(id: $id) { ${part}(first: 100, after: $after) { nodes { ${fields} } ${MORE} } } }`])) as Record<keyof typeof PARTS, string>,
};

/** Every node of a connection, `first` being its start when it was read already. */
async function every(read: (after: string | null) => Promise<Json>, first?: Json, max = Infinity): Promise<Json[]> {
  let page = first ?? await read(null);
  const out = nodes(page);
  while (page?.pageInfo?.hasNextPage === true && text(page.pageInfo.endCursor) && out.length <= max) {
    page = await read(page.pageInfo.endCursor);
    out.push(...nodes(page));
  }
  return out;
}

const TYPES = ["triage", "backlog", "unstarted", "started", "completed", "canceled", "duplicate"];

/** The generic status of a state: its type, a started or waiting one being told blocked by its name. */
export function statusFor(name: string, type: string): Status {
  const blocked = guessStatus(name) === "blocked";
  switch (type) {
    case "triage": case "backlog": return "backlog";
    case "unstarted": return blocked ? "blocked" : "ready";
    case "started": return blocked ? "blocked" : "ongoing";
    case "completed": return "done";
    case "canceled": case "duplicate": return "abandoned";
    default: return guessStatus(name);
  }
}

/** States in the order of Linear: by type, then position. Teams of a same project may share names. */
function statusesOf(states: Json[]): SourceStatus[] {
  const sorted = [...states].sort((a, b) => TYPES.indexOf(text(a.type)) - TYPES.indexOf(text(b.type)) || Number(a.position) - Number(b.position));
  const names = new Map(sorted.map((s) => [norm(s.name), s]));
  return [...names.keys()].map((n) => sorted.find((s) => norm(s.name) === n)!).map((s) => ({ name: text(s.name), status: statusFor(text(s.name), text(s.type)) }));
}

const sprintId = (team: string, number: string) => `linear:${team}:${number}`;

function sprintOf(cycle: Json, team: Json, lang: Locale): SourceSprint {
  const at = (v: unknown, before = 0) => {
    const ms = Date.parse(text(v));
    if (Number.isNaN(ms)) return null;
    try {
      return localDay(new Date(ms - before), text(team.timezone) || config.timezone);
    } catch {
      return localDay(new Date(ms - before), config.timezone);
    }
  };
  return {
    id: sprintId(text(team.key), text(cycle.number)), name: cycleName(text(cycle.name), text(cycle.number), lang), goal: text(cycle.description),
    // It ends when the next one starts, at midnight: the day before.
    startsOn: at(cycle.startsAt), endsOn: at(cycle.endsAt, 1),
    status: cycle.isPast === true || cycle.completedAt ? "closed" : cycle.isActive === true ? "active" : "planned",
  };
}

/** An issue as the API gives it, all its parts read. */
export function apiItem(raw: Json): TreeItem {
  const attachments: SourceAttachment[] = [];
  const description = withoutFiles(text(raw.description), attachments).trim();
  const comments = nodes(raw.comments).map((c): SourceComment => {
    const quoted = text(c.quotedText).trim();
    return {
      author: text(c.user?.name) || text(c.externalUser?.name) || text(c.botActor?.name) || "?", date: text(c.createdAt) || null,
      text: `${quoted ? `${quoted.replace(/^/gm, "> ")}\n\n` : ""}${withoutFiles(text(c.body), attachments).trim()}`,
    };
  }).filter((c) => c.text);
  for (const a of nodes(raw.attachments)) if (/^https?:\/\//i.test(text(a.url)) && !attachments.some((x) => x.url === a.url)) attachments.push({ name: (text(a.title) || "file").slice(0, 255), url: text(a.url), size: null, upload: isStored(text(a.url)) });
  const id = text(raw.identifier);
  const links = [
    ...nodes(raw.relations).map((r) => ({ type: text(r.type), to: text(r.relatedIssue?.identifier), out: true })),
    ...nodes(raw.inverseRelations).map((r) => ({ type: text(r.type), to: text(r.issue?.identifier), out: false })),
  ].filter((l) => l.to);
  const fields: Record<string, SourceValue> = { "linear-id": id };
  if (text(raw.project?.name)) fields[PROJECT] = text(raw.project.name);
  if (text(raw.projectMilestone?.name)) fields[MILESTONE] = text(raw.projectMilestone.name);
  if (day(raw.createdAt)) fields["linear-created"] = day(raw.createdAt)!;
  const who = raw.assignee;
  return {
    id, parent: text(raw.parent?.identifier) || null, name: text(raw.title), description, status: text(raw.state?.name) || "?", type: null,
    assignees: text(who?.id) ? [{ id: `linear:${text(who.id)}`, name: text(who.name) || text(who.email) || "?", email: text(who.email).toLowerCase() || null }] : [],
    dueDate: day(raw.dueDate), startDate: null, priority: priorityOf(raw.priority),
    points: typeof raw.estimate === "number" && raw.team?.issueEstimationType !== "notUsed" ? raw.estimate : null,
    tags: nodes(raw.labels).map((l) => text(l.name)).filter(Boolean), checklist: [],
    waitsFor: links.filter((l) => l.type === "blocks" && !l.out).map((l) => l.to),
    blocks: links.filter((l) => l.type === "blocks" && l.out).map((l) => l.to),
    // "similar" is a guess of Linear's, not a link someone made.
    related: links.filter((l) => l.type === "related" || l.type === "duplicate").map((l) => l.to),
    comments, attachments, fields, estimateMinutes: null, time: [],
  };
}

async function readProject(c: Credentials, ref: string, lang: Locale, count: { left: number }): Promise<TreeProject> {
  const [kind, id = ""] = ref.split(":");
  if ((kind !== "team" && kind !== "project") || !UUID.test(id)) throw new HttpError(400, "Unknown project: {id}", { id: ref });
  const about = kind === "team" ? (await ask(c, QUERIES.team, { id })).team : (await ask(c, QUERIES.project, { id })).project;
  const filter = { [kind]: { id: { eq: id } } };
  const raws = (await every(async (after) => (await ask(c, QUERIES.issues, { filter, after })).issues, undefined, count.left)).filter((i) => IDENTIFIER.test(text(i.identifier)) && i.trashed !== true);
  count.left -= raws.length;
  if (count.left < 0) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
  for (const raw of raws) {
    for (const part of Object.keys(PARTS) as (keyof typeof PARTS)[]) {
      if (raw[part]?.pageInfo?.hasNextPage === true) raw[part] = { nodes: await every(async (after) => (await ask(c, QUERIES[part], { id: raw.identifier, after })).issue?.[part], raw[part]) };
    }
  }
  const items = raws.map(apiItem);
  // The cycles of several teams overlap: they cannot be the sprints of one pipe.
  const teams = unique(raws.filter((r) => r.cycle).map((r) => text(r.team?.key)));
  const sprints = new Map<string, SourceSprint>();
  raws.forEach((r, i) => {
    if (!r.cycle) return;
    const s = sprintOf(r.cycle, r.team ?? {}, lang);
    if (teams.length === 1) {
      sprints.set(s.id, s);
      items[i].sprint = s.id;
    } else items[i].fields[CYCLE] = `${text(r.team?.key)} – ${s.name}`;
  });
  return {
    id: `linear:${kind}:${id}`, name: text(about?.name) || "Linear", within: "", statuses: statusesOf(kind === "team" ? nodes(about?.states) : raws.map((r) => r.state).filter(Boolean)),
    items, fields: fieldsOf(items, lang), ...(sprints.size ? { sprints: inTurn([...sprints.values()]) } : {}),
  };
}

// ---------------------------------------------------------------------------
// The CSV export

const COLUMNS = {
  id: "id", team: "team", title: "title", description: "description", status: "status", estimate: "estimate", priority: "priority", project: "project", assignee: "assignee", labels: "labels",
  cycle: "cycle number", cycleName: "cycle name", cycleStart: "cycle start", cycleEnd: "cycle end", created: "created", started: "started", completed: "completed", canceled: "canceled",
  archived: "archived", due: "due date", parent: "parent issue", milestone: "project milestone",
} as const;

/** The issues Linear exports as CSV, a project per team. */
export function linearCsv(rows: string[][], lang: Locale, today = localDay(new Date(), config.timezone)): Source {
  const [headers = [], ...lines] = rows;
  const names = headers.map((h) => norm(h));
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([k, name]) => [k, names.indexOf(name)])) as Record<keyof typeof COLUMNS, number>;
  const cell = (l: string[], c: keyof typeof COLUMNS) => (at[c] < 0 ? "" : (l[at[c]] ?? "").trim());
  const known = at.id < 0 || at.title < 0 || at.status < 0 ? [] : lines.filter((l) => IDENTIFIER.test(cell(l, "id")));
  if (!known.length) throw new HttpError(400, "These are not Linear issues exported as CSV");
  // Archived issues are left out, as by the API.
  const data = known.filter((l) => !cell(l, "archived"));
  if (!data.length) throw new HttpError(400, "All the issues of this file are archived");
  const monthFirst = usesMonthFirst(data.flatMap((l) => [cell(l, "created"), cell(l, "due")]));
  /** "2026-01-05…", or as JavaScript writes dates: "Mon Jan 05 2026 10:00:00 GMT+0000 (GMT)". */
  const date = (s: string) => {
    const written = s.match(/^[A-Z][a-z]{2} ([A-Z][a-z]{2} \d{2}) (\d{4})\b/);
    return csvDate(written ? `${written[1]}, ${written[2]}` : s, monthFirst);
  };
  const teamOf = (l: string[]) => cell(l, "team") || cell(l, "id").replace(/-\d+$/, "");
  const projects = [...Map.groupBy(data, teamOf)].map(([team, of]): TreeProject => {
    const sprints = new Map<string, SourceSprint>();
    const items = of.map((l): TreeItem => {
      const id = cell(l, "id").toUpperCase();
      const attachments: SourceAttachment[] = [];
      const fields: Record<string, SourceValue> = { "linear-id": id };
      if (cell(l, "project")) fields[PROJECT] = cell(l, "project");
      if (cell(l, "milestone")) fields[MILESTONE] = cell(l, "milestone");
      const created = date(cell(l, "created"));
      if (created) fields["linear-created"] = created;
      const who = cell(l, "assignee");
      const email = /^\S+@\S+$/.test(who) ? who.toLowerCase() : null;
      const number = cell(l, "cycle").replace(/\.0+$/, "");
      const startsOn = date(cell(l, "cycleStart"));
      const endsOn = date(cell(l, "cycleEnd"));
      const sprint = number ? sprintId(id.replace(/-\d+$/, ""), number) : null;
      if (sprint && !sprints.has(sprint)) {
        sprints.set(sprint, {
          id: sprint, name: cycleName(cell(l, "cycleName"), number, lang), goal: "", startsOn, endsOn,
          status: endsOn && endsOn < today ? "closed" : startsOn && startsOn <= today ? "active" : "planned",
        });
      }
      const parent = cell(l, "parent").match(/^[A-Z0-9_]{1,20}-\d{1,9}(?![\w-])/i)?.[0].toUpperCase() ?? null;
      const estimate = cell(l, "estimate");
      return {
        id, parent, name: cell(l, "title"), description: withoutFiles(cell(l, "description"), attachments), status: cell(l, "status") || "?", type: null,
        assignees: who ? [{ id: `linear:${norm(who)}`, name: who, email }] satisfies SourcePerson[] : [],
        dueDate: date(cell(l, "due")), startDate: null, priority: priorityOf(cell(l, "priority")), points: estimate ? asNumber(estimate) : null,
        tags: cell(l, "labels").split(",").map((t) => t.trim()).filter(Boolean), checklist: [], waitsFor: [], blocks: [], related: [], comments: [],
        // Without a connection they stay links.
        attachments, fields, estimateMinutes: null, sprint, time: [],
      };
    });
    // What a status stands for shows in the dates of its issues.
    const ORDER: Status[] = ["backlog", "ready", "ongoing", "blocked", "done", "abandoned"];
    const statuses = [...Map.groupBy(of, (l) => cell(l, "status") || "?")].map(([name, those]) => {
      const some = (c: "completed" | "canceled" | "started") => those.some((l) => cell(l, c));
      const guess = guessStatus(name);
      const status: Status = some("canceled") ? "abandoned" : some("completed") ? "done" : guess === "done" || guess === "abandoned" || guess === "blocked" ? guess : some("started") ? "ongoing" : guess;
      return { name, status };
    }).sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
    const dated = [...sprints.values()].every((s) => s.startsOn && s.endsOn);
    return { id: `linear:name:${norm(team)}`.slice(0, 300), name: team, within: "", statuses, items, fields: fieldsOf(items, lang), ...(sprints.size ? { sprints: dated ? inTurn([...sprints.values()]) : [...sprints.values()] } : {}) };
  });
  return linearSource(projects, lang);
}

// ---------------------------------------------------------------------------

export const linear: Importer = {
  id: "linear",
  name: "Linear",
  file: {
    extensions: [".csv"],
    help: "In Linear, open Settings › Administration › Import / Export › Export data, or a view's menu › Export issues as CSV. Comments, relations and files are not in it; the connection brings them.",
    read: (buf, _name, lang) => linearCsv(csvRows(fileText(buf)), lang),
  },
  api: {
    credentials: [{ id: "token", label: "API key", secret: true }],
    help: "In Linear, open Settings › Security & access › Personal API keys and create a key that can read. You can then bring whole teams, or only some projects.",
    async projects(c, lang) {
      const teams = await every(async (after) => (await ask(c, QUERIES.teams, { after })).teams, undefined, 500);
      const projects = await every(async (after) => (await ask(c, QUERIES.projects, { after })).projects, undefined, 500);
      const byName = (a: ProjectRef, b: ProjectRef) => a.name.localeCompare(b.name);
      return [
        ...teams.map((t) => ({ id: `team:${text(t.id)}`, name: `${text(t.name)} (${text(t.key)})` })).sort(byName),
        ...projects.map((p) => ({ id: `project:${text(p.id)}`, name: tr(lang, "{name} (project)", { name: text(p.name) }) })).sort(byName),
      ];
    },
    async read(c, ids, lang) {
      const count = { left: MAX_MIGRATION_TASKS };
      const projects: TreeProject[] = [];
      for (const id of ids) projects.push(await readProject(c, id, lang, count));
      return linearSource(projects, lang);
    },
    async download(c, a, maxBytes) {
      return a.upload && isStored(a.url) ? answerFile(() => toolFetch([FILE_HOST], a.url, { headers: { authorization: (c.token ?? "").trim() } }), maxBytes) : null;
    },
  },
};
