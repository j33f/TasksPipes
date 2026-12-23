/**
 * Jira as a source of migrations: its CSV export ("all fields"), Jira Cloud's API (REST v3, an account's e-mail and
 * API token) and Jira Data Center's (REST v2, a personal access token). Each is read into the same issues, then:
 * sub-tasks become their parent's sub-tasks (what they hold besides a title goes to the parent), epics stay tasks
 * their issues are related to, blocking links become dependencies, components join the labels, and custom fields
 * become fields. Issues are known by their key, so that a CSV export and the API find the same tasks.
 */
import { HttpError } from "./errors.js";
import { tr, type Locale } from "./i18n.js";
import { adfToMarkdown, wikiToMarkdown } from "./jira-text.js";
import { answerFile, answerJson, chosenFetch, fileText, toolFetch, type Credentials, type Importer } from "./migrate-http.js";
import {
  MAX_MIGRATION_TASKS, guessStatus, inferType, priorityOf,
  type Source, type SourceAttachment, type SourceComment, type SourceField, type SourcePerson, type SourceProject, type SourceSprint, type SourceTask,
  type SourceValue,
} from "./migrate.js";
import { csvRows, norm } from "./pipe-io.js";
import type { FieldType, Status } from "./pipeTypes.js";

/** Jira's three families of statuses. */
type Category = "new" | "indeterminate" | "done";

interface Issue {
  key: string;
  type: string;
  subtask: boolean;
  /** Key of its parent (a sub-task's), and of its epic. */
  parent: string | null;
  epic: string | null;
  epicName: string | null;
  summary: string;
  description: string;
  status: string;
  category: Category | null;
  assignee: SourcePerson | null;
  reporter: string | null;
  priority: number | null;
  points: number | null;
  estimateMinutes: number | null;
  dueDate: string | null;
  startDate: string | null;
  created: string | null;
  labels: string[];
  versions: string[];
  sprint: SourceSprint | null;
  comments: SourceComment[];
  attachments: SourceAttachment[];
  waitsFor: string[];
  blocks: string[];
  related: string[];
  fields: Record<string, SourceValue>;
}

interface Project {
  key: string;
  name: string;
  description: string;
  statuses: { name: string; category: Category | null }[];
  fields: SourceField[];
  issues: Issue[];
}

// ---------------------------------------------------------------------------
// Issues as tasks

const KEY = /^[A-Za-z][A-Za-z0-9_]{0,254}-\d{1,12}$/;
const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_]{0,254}$/;
const taskId = (key: string) => `jira:${key.toUpperCase()}`;
/** Sub-tasks a task holds here; more become tasks. */
const MAX_SUBTASKS = 200;

/** The generic status of a Jira status: its family, told apart by its name where the family says too little. */
export function jiraStatus(name: string, category: Category | null): Status {
  const guess = guessStatus(name);
  if (category === "done") return guess === "abandoned" ? "abandoned" : "done";
  if (category === "indeterminate") return guess === "blocked" ? "blocked" : "ongoing";
  if (category === "new") return guess === "backlog" || guess === "blocked" ? guess : "ready";
  return guess;
}

const PRIORITY_IDS: Record<string, number> = { "1": 1, "2": 2, "3": 3, "4": 4, "5": 4 };
/** A Jira priority: by its built-in id, else its name (in the language of the account). */
function jiraPriority(name: string, id?: string): number | null {
  if (id && PRIORITY_IDS[id]) return PRIORITY_IDS[id];
  const n = norm(name);
  if (["la plus haute", "la plus elevee", "tres haute", "mas alta", "la mas alta", "hochste", "mais alta", "piu alta", "massima"].includes(n)) return 1;
  return n === "major" || n === "majeure" ? 3 : priorityOf(name);
}

const CATEGORY_ORDER: Record<Category, number> = { new: 0, indeterminate: 1, done: 2 };

/** Sub-tasks go to their parent when it is there: each parent's, and the issue that now stands for each sub-task. */
function foldSubtasks(issues: Issue[]) {
  const byKey = new Map(issues.map((i) => [i.key, i]));
  const children = new Map<string, Issue[]>();
  const standsFor = new Map<string, string>();
  for (const i of issues) {
    const parent = i.subtask && i.parent ? byKey.get(i.parent) : undefined;
    if (!parent || parent.subtask) continue;
    const list = children.get(parent.key) ?? [];
    if (list.length >= MAX_SUBTASKS) continue;
    children.set(parent.key, [...list, i]);
    standsFor.set(i.key, parent.key);
  }
  return { byKey, children, standsFor };
}

/** The text of an issue: its description, then what its sub-tasks say. */
function descriptionOf(i: Issue, children: Issue[]): string {
  const parts = children.filter((c) => c.description).map((c) => `**${c.key} — ${c.summary}**\n\n${c.description}`);
  return [i.description, ...parts].filter(Boolean).join("\n\n");
}

const unique = (list: string[]) => [...new Set(list)];

function issueTask(i: Issue, all: ReturnType<typeof foldSubtasks>): SourceTask {
  const children = all.children.get(i.key) ?? [];
  // A link with a sub-task is one with its parent.
  const links = (pick: (x: Issue) => string[]) =>
    unique([i, ...children].flatMap(pick).map((k) => all.standsFor.get(k) ?? k)).filter((k) => k !== i.key).map(taskId);
  const fields: Record<string, SourceValue> = { ...i.fields, "jira-key": i.key };
  if (i.epic) fields["jira-epic"] = all.byKey.get(i.epic)?.summary || i.epicName || i.epic;
  if (i.versions.length) fields["jira-versions"] = i.versions;
  if (i.reporter) fields["jira-reporter"] = i.reporter;
  if (i.created) fields["jira-created"] = i.created;
  return {
    id: taskId(i.key),
    title: i.summary || i.key,
    description: descriptionOf(i, children),
    status: i.status,
    assignee: i.assignee?.id ?? null,
    dueDate: i.dueDate,
    startDate: i.startDate,
    priority: i.priority,
    points: i.points,
    labels: unique(i.labels),
    items: children.map((c) => ({ text: `${c.key} ${c.summary}`.slice(0, 500), done: jiraStatus(c.status, c.category) === "done" })),
    comments: [
      ...i.comments,
      ...children.flatMap((c) => c.comments.map((x) => ({ ...x, text: `**${c.key} — ${c.summary}**\n\n${x.text}` }))),
    ].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "")),
    attachments: [i, ...children].flatMap((x) => x.attachments),
    fields,
    type: i.type,
    sprint: i.sprint?.id ?? null,
    estimateMinutes: i.estimateMinutes,
    waitsFor: links((x) => x.waitsFor),
    blocks: links((x) => x.blocks),
    related: unique([...links((x) => x.related), ...(i.epic ? [taskId(i.epic)] : [])]),
  };
}

/** Projects read from Jira, by the API or a file, as a Source. */
export function jiraSource(projects: Project[], lang: Locale): Source {
  const people = new Map<string, SourcePerson>();
  const out = projects.map((p): SourceProject => {
    const all = foldSubtasks(p.issues);
    const tasks = p.issues.filter((i) => !all.standsFor.has(i.key)).map((i) => issueTask(i, all));
    const statuses = new Map<string, { name: string; category: Category | null }>();
    for (const s of [...p.statuses, ...p.issues.map((i) => ({ name: i.status, category: i.category }))]) {
      if (s.name && !statuses.has(norm(s.name))) statuses.set(norm(s.name), s);
    }
    const order = (c: Category | null, name: string) => CATEGORY_ORDER[c ?? "new"] + (jiraStatus(name, c) === "abandoned" ? 1 : 0);
    const sprints = new Map<string, SourceSprint>();
    for (const i of p.issues) {
      if (i.assignee) people.set(i.assignee.id, i.assignee);
      if (i.sprint && !all.standsFor.has(i.key)) sprints.set(i.sprint.id, i.sprint);
    }
    const has = (id: string) => tasks.some((t) => t.fields[id] !== undefined);
    const versions = unique(p.issues.flatMap((i) => i.versions));
    const own: SourceField[] = [
      { id: "jira-key", name: tr(lang, "Jira key"), type: "text" },
      { id: "jira-epic", name: "Epic", type: "text" },
      versions.length <= 50
        ? { id: "jira-versions", name: tr(lang, "Fix versions"), type: "multiselect", options: versions }
        : { id: "jira-versions", name: tr(lang, "Fix versions"), type: "text" },
      { id: "jira-reporter", name: tr(lang, "Reporter"), type: "text" },
      { id: "jira-created", name: tr(lang, "Created in Jira"), type: "date" },
    ];
    return {
      id: `jira:${p.key.toUpperCase()}`,
      name: p.name || p.key,
      description: p.description,
      statuses: [...statuses.values()].sort((a, b) => order(a.category, a.name) - order(b.category, b.name))
        .map((s) => ({ name: s.name, status: jiraStatus(s.name, s.category) })),
      fields: [...own, ...p.fields].filter((f) => has(f.id)),
      tasks,
      sprints: [...sprints.values()],
    };
  });
  return { people: [...people.values()], projects: out };
}

// ---------------------------------------------------------------------------
// The API

type Json = Record<string, any>;

interface Client {
  cloud: boolean;
  get(path: string, params?: Record<string, string>): Promise<Json>;
  file(url: string, maxBytes: number): ReturnType<typeof answerFile>;
}

const CLOUD_HOST = /^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/;
const RETRIES = 5;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Asked to slow down, waits as told (a minute at most) and asks again. */
async function patiently(request: () => Promise<Response>): Promise<Response> {
  for (let i = 0; ; i++) {
    const res = await request();
    if (res.status !== 429 || i >= RETRIES) return res;
    const after = Number(res.headers.get("retry-after") ?? NaN);
    await wait(Math.min(60, Number.isFinite(after) && after >= 0 ? after : 2 ** i) * 1000);
  }
}

/** The connection to a Jira site: Cloud (…atlassian.net, e-mail and API token) or Data Center (personal access token). */
function connect(c: Credentials): Client {
  let site: URL;
  try {
    site = new URL(/^https?:\/\//i.test(c.site ?? "") ? c.site : `https://${c.site}`);
  } catch {
    throw new HttpError(400, "Enter the address of your Jira site");
  }
  if (site.protocol !== "https:" || site.username || site.password) throw new HttpError(400, "Enter the address of your Jira site");
  const host = site.hostname.toLowerCase();
  const cloud = CLOUD_HOST.test(host);
  if (/[\r\n]/.test(c.token ?? "") || /[\r\n]/.test(c.email ?? "")) throw new HttpError(400, "{tool} refused the connection: check the token", { tool: "Jira" });
  if (cloud && !c.email) throw new HttpError(400, "Jira Cloud needs the e-mail of the account the token belongs to");
  const authorization = cloud ? `Basic ${Buffer.from(`${c.email}:${c.token}`).toString("base64")}` : `Bearer ${c.token}`;
  // Data Center may live under a path (https://example.com/jira): only the part before a page of Jira is kept.
  const base = cloud ? `https://${host}` : `${site.origin}${site.pathname.replace(/\/(?:browse|projects|secure|issues|login\.jsp).*$/, "").replace(/\/+$/, "")}`;
  const request = (path: string, headers: Record<string, string>, max?: number) =>
    cloud ? toolFetch([host], base + path, { headers }) : chosenFetch(base, path, headers, max);
  return {
    cloud,
    async get(path, params = {}) {
      const search = new URLSearchParams(params).toString();
      let refused = "";
      const json = await answerJson("Jira", async () => {
        const res = await patiently(() => request(`/rest/api/${cloud ? 3 : 2}${path}${search ? `?${search}` : ""}`, { authorization, accept: "application/json" }));
        // Jira says what is wrong with a query.
        if (res.status === 400 && c.jql && params.jql) refused = String(((await res.json().catch(() => ({}))) as Json).errorMessages?.[0] ?? "?").slice(0, 300);
        return res;
      }).catch((err) => {
        throw refused ? new HttpError(400, "Jira refused the JQL query: {reason}", { reason: refused }) : err;
      });
      return json as Json;
    },
    async file(url, maxBytes) {
      const id = url.match(/\/rest\/api\/\d\/attachment\/content\/(\d{1,20})(?:[?#]|$)/)?.[1];
      if (cloud) return id ? answerFile(() => patiently(() => request(`/rest/api/3/attachment/content/${id}?redirect=false`, { authorization })), maxBytes) : null;
      if (!url.startsWith(`${base}/`)) return null;
      return answerFile(() => patiently(() => request(url.slice(base.length), { authorization }, maxBytes)), maxBytes);
    },
  };
}

const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const categoryOf = (v: unknown): Category | null => (v === "new" || v === "indeterminate" || v === "done" ? v : v === "undefined" ? "new" : null);
const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** A text of the API: an Atlassian document (Cloud) or wiki markup (Data Center). */
const richText = (v: unknown) => (typeof v === "string" ? wikiToMarkdown(v) : adfToMarkdown(v));

const personOf = (u: Json | null | undefined): SourcePerson | null => {
  const id = text(u?.accountId) || text(u?.key) || text(u?.name);
  return id ? { id: `jira:${id}`, name: text(u!.displayName) || id, email: text(u!.emailAddress).toLowerCase() || null } : null;
};

/** What each of the site's fields is for. */
interface FieldRoles {
  sprint: string[];
  epic: string[];
  points: string[];
  start: string[];
  custom: { id: string; name: string; schema: Json }[];
}

const POINT_NAMES = ["story points", "story point estimate", "story point", "points de story", "points d'effort", "estimation des story points", "puntos de historia", "pontos de historia", "punti storia"];
const START_NAMES = ["start date", "date de debut", "fecha de inicio", "data de inicio", "startdatum", "data di inizio"];
/** Jira's own fields of no use here: rank, epic's colour and name, development summary… */
const USELESS = /:(?:gh-lexo-rank|gh-global-rank|gh-epic-(?:label|color|status)|devsummary\w*|vulnerabilitycf|jsw-issue-color|issuelastviewed|sd-\w+|vp-origin|jwm-\w+)$/;

export function fieldRoles(fields: Json[]): FieldRoles {
  const roles: FieldRoles = { sprint: [], epic: [], points: [], start: [], custom: [] };
  for (const f of fields) {
    const id = text(f.id);
    if (!/^customfield_\d+$/.test(id)) continue;
    const custom = text(f.schema?.custom);
    const name = norm(f.name);
    if (custom.endsWith(":gh-sprint")) roles.sprint.push(id);
    else if (custom.endsWith(":gh-epic-link")) roles.epic.push(id);
    else if (custom.endsWith(":jsw-story-points") || (f.schema?.type === "number" && POINT_NAMES.includes(name))) roles.points.push(id);
    else if (f.schema?.type === "date" && START_NAMES.includes(name)) roles.start.push(id);
    else if (!USELESS.test(custom)) roles.custom.push({ id, name: text(f.name) || id, schema: f.schema ?? {} });
  }
  return roles;
}

const SPRINT_STATES: Record<string, SourceSprint["status"]> = { closed: "closed", active: "active", future: "planned" };

/** An issue's sprint: the one it is in, else the last it was in. Older Data Centers write each as "…[id=1,state=CLOSED,…]". */
export function sprintOf(v: unknown): SourceSprint | null {
  const sprints = (Array.isArray(v) ? v : []).flatMap((s): SourceSprint[] => {
    const o: Json = typeof s === "string"
      ? Object.fromEntries(s.slice(s.indexOf("[") + 1).replace(/\]$/, "").split(/,(?=[a-zA-Z]+=)/).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]))
      : s ?? {};
    const status = SPRINT_STATES[text(o.state).toLowerCase()];
    if (!text(o.id) || !status) return [];
    return [{
      id: text(o.id), name: text(o.name) || `Sprint ${text(o.id)}`, goal: o.goal === "<null>" ? "" : text(o.goal), status,
      startsOn: day(o.startDate), endsOn: (status === "closed" ? day(o.completeDate) : null) ?? day(o.endDate),
    }];
  });
  return sprints.find((s) => s.status === "active") ?? sprints.find((s) => s.status === "planned") ?? sprints.at(-1) ?? null;
}

/** The value of a custom field, as far as it can be read. */
function customValue(v: unknown, schema: Json): SourceValue | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  if (typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return schema.type === "date" || schema.type === "datetime" ? day(v) ?? v : /:textarea$/.test(text(schema.custom)) ? wikiToMarkdown(v) : v.slice(0, 20_000);
  if (Array.isArray(v)) {
    const all = v.map((x) => customValue(x, {})).filter((x) => x !== undefined && x !== "").map(String);
    return all.length ? all : undefined;
  }
  const o = v as Json;
  if (o.type === "doc") return adfToMarkdown(o) || undefined;
  const label = text(o.displayName) || text(o.value) || text(o.name);
  const child = text(o.child?.value);
  return label ? (child ? `${label} › ${child}` : label) : undefined;
}

/** The custom fields the issues use, with the type their schema (and the values found, for lists) gives. */
function customFields(roles: FieldRoles, issues: Issue[]): SourceField[] {
  return roles.custom.flatMap(({ id, name, schema }): SourceField[] => {
    const values = issues.map((i) => i.fields[id]).filter((v) => v !== undefined);
    if (!values.length) return [];
    const base = { id, name: name.slice(0, 80) };
    const simple: Record<string, FieldType> = { number: "number", date: "date", datetime: "date", user: "user" };
    if (simple[text(schema.type)]) return [{ ...base, type: simple[text(schema.type)] }];
    const several = schema.type === "array";
    if (several || schema.type === "option") {
      const options = unique(values.flatMap((v) => (Array.isArray(v) ? v : [String(v)])));
      if (options.length <= 50 && options.every((o) => o.length <= 100)) return [{ ...base, type: several ? "multiselect" : "select", options }];
      return [{ ...base, type: "text" }];
    }
    return [{ ...base, type: /:textarea$/.test(text(schema.custom)) ? "textarea" : "text" }];
  });
}

const commentsOf = (v: unknown): SourceComment[] =>
  list(v).map((c) => ({ author: text(c.author?.displayName) || "?", date: text(c.created) || null, text: richText(c.body) })).filter((c) => c.text);

const BLOCKING = /block|bloqu|bloc|blockier/i;

/** The links of an issue, by kind. */
function linksOf(v: unknown): Pick<Issue, "waitsFor" | "blocks" | "related"> {
  const out = { waitsFor: [] as string[], blocks: [] as string[], related: [] as string[] };
  for (const l of list(v)) {
    const inward = text(l.inwardIssue?.key);
    const outward = text(l.outwardIssue?.key);
    const key = inward || outward;
    if (!KEY.test(key)) continue;
    // "Blocks": inward, this issue "is blocked by" the other; outward, it "blocks" it.
    if (BLOCKING.test(text(l.type?.name))) out[inward ? "waitsFor" : "blocks"].push(key);
    else out.related.push(key);
  }
  return out;
}

/** An issue as the API gives it. */
export function apiIssue(raw: Json, roles: FieldRoles): Issue {
  const f: Json = raw.fields ?? {};
  const first = <T>(ids: string[], read: (v: unknown) => T | null) => ids.map((id) => read(f[id])).find((v) => v !== null) ?? null;
  const subtask = f.issuetype?.subtask === true;
  const parent = KEY.test(text(f.parent?.key)) ? text(f.parent.key) : null;
  const epic = subtask ? null : parent ?? first(roles.epic, (v) => (KEY.test(text(v)) ? text(v) : null));
  const fields: Record<string, SourceValue> = {};
  for (const c of roles.custom) {
    const v = customValue(f[c.id], c.schema);
    if (v !== undefined) fields[c.id] = v;
  }
  return {
    key: text(raw.key),
    type: text(f.issuetype?.name),
    subtask,
    parent: subtask ? parent : null,
    epic,
    epicName: text(f.parent?.fields?.summary) || null,
    summary: text(f.summary),
    description: richText(f.description),
    status: text(f.status?.name) || "Backlog",
    category: categoryOf(f.status?.statusCategory?.key),
    assignee: personOf(f.assignee),
    reporter: personOf(f.reporter)?.name ?? null,
    priority: f.priority ? jiraPriority(text(f.priority.name), text(f.priority.id)) : null,
    points: first(roles.points, number),
    estimateMinutes: number(f.timeoriginalestimate) ? f.timeoriginalestimate / 60 : null,
    dueDate: day(f.duedate),
    startDate: first(roles.start, day),
    created: day(f.created),
    labels: [...(Array.isArray(f.labels) ? f.labels.map(text) : []), ...list(f.components).map((c) => text(c.name))].filter(Boolean),
    versions: list(f.fixVersions).map((v) => text(v.name).slice(0, 100)).filter(Boolean),
    sprint: first(roles.sprint, sprintOf),
    comments: commentsOf(f.comment?.comments),
    attachments: list(f.attachment).filter((a) => a.content).map((a) => ({
      name: (text(a.filename) || "file").slice(0, 255), url: text(a.content), size: number(a.size), upload: true,
    })),
    ...linksOf(f.issuelinks),
    fields,
  };
}

/** Every page of the issues a query finds. */
async function searchIssues(client: Client, jql: string, each: (issue: Json) => Promise<void>) {
  const params = { jql, fields: "*all", maxResults: "100" };
  if (client.cloud) {
    let token = "";
    do {
      const page = await client.get("/search/jql", token ? { ...params, nextPageToken: token } : params);
      for (const i of list(page.issues)) await each(i);
      const next = text(page.nextPageToken);
      token = next === token ? "" : next;
    } while (token);
    return;
  }
  for (let startAt = 0; ; ) {
    const page = await client.get("/search", { ...params, startAt: String(startAt) });
    const issues = list(page.issues);
    for (const i of issues) await each(i);
    startAt += issues.length;
    if (!issues.length || startAt >= Number(page.total ?? 0)) return;
  }
}

/** All the comments of an issue: a search gives only some of them when there are many. */
async function allComments(client: Client, raw: Json): Promise<SourceComment[]> {
  const all: Json[] = [];
  for (;;) {
    const page = await client.get(`/issue/${encodeURIComponent(text(raw.key))}/comment`, { startAt: String(all.length), maxResults: "100" });
    const comments = list(page.comments);
    all.push(...comments);
    if (!comments.length || all.length >= Number(page.total ?? 0) || all.length >= 5000) return commentsOf(all);
  }
}

/** The JQL of one project, narrowed by the person's own query (its order left out). */
export function projectJql(key: string, own: string | undefined): string {
  const filter = (own ?? "").replace(/\border\s+by\b[^"']*$/i, "").trim();
  return `project = "${key}"${filter ? ` AND (${filter})` : ""} ORDER BY key ASC`;
}

async function readProject(client: Client, key: string, jql: string | undefined, roles: FieldRoles, room: number): Promise<Project> {
  if (!PROJECT_KEY.test(key)) throw new HttpError(400, "Unknown project: {id}", { id: key });
  const about = await client.get(`/project/${key}`);
  const perType = (await client.get(`/project/${key}/statuses`)) as unknown;
  const statuses = list(perType).filter((t) => t.subtask !== true).flatMap((t) => list(t.statuses)).map((s) => ({ name: text(s.name), category: categoryOf(s.statusCategory?.key) }));
  const issues: Issue[] = [];
  await searchIssues(client, projectJql(key, jql), async (raw) => {
    const issue = apiIssue(raw, roles);
    // Whatever the query says, only this project's issues.
    if (!KEY.test(issue.key) || !issue.key.toUpperCase().startsWith(`${key.toUpperCase()}-`)) return;
    if (issues.length >= room) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
    const c = raw.fields?.comment;
    if (Number(c?.total ?? 0) > list(c?.comments).length) issue.comments = await allComments(client, raw);
    issues.push(issue);
  });
  const description = typeof about.description === "string" ? about.description : adfToMarkdown(about.description);
  return { key, name: text(about.name) || key, description, statuses, fields: customFields(roles, issues), issues };
}

// ---------------------------------------------------------------------------
// The CSV export

type Column =
  | "key" | "summary" | "type" | "status" | "category" | "projectKey" | "projectName" | "priority" | "assignee" | "assigneeId" | "reporter" | "reporterId" | "id"
  | "description" | "due" | "created" | "labels" | "components" | "versions" | "estimate" | "sprint" | "comment" | "attachment" | "parent" | "parentName"
  | "epicLink" | "points" | "start";

/** Header names, in the languages Jira exports them in (that of the account). */
const HEADERS: Record<Column, string[]> = {
  key: ["issue key", "work item key", "key", "cle de ticket", "cle du ticket", "cle", "clave de incidencia", "clave", "chave da item", "chave do item", "chave", "vorgangsschlussel", "schlussel", "chiave segnalazione", "chiave ticket", "chiave"],
  id: ["issue id", "work item id", "id de ticket", "id du ticket", "id de la incidencia", "id da item", "id do item", "vorgangs-id", "id segnalazione", "id ticket"],
  summary: ["summary", "resume", "resumen", "resumo", "zusammenfassung", "riepilogo"],
  type: ["issue type", "work type", "type de ticket", "type", "tipo de incidencia", "tipo de item", "vorgangstyp", "tipo segnalazione", "tipo di ticket"],
  status: ["status", "etat", "statut", "estado", "stato"],
  category: ["status category", "categorie d'etat", "categorie de statut", "categoria de estado", "categoria do status", "statuskategorie", "categoria di stato", "categoria stato"],
  projectKey: ["project key", "cle de projet", "cle du projet", "clave del proyecto", "clave de proyecto", "chave do projeto", "projektschlussel", "chiave progetto"],
  projectName: ["project name", "nom du projet", "nom de projet", "nombre del proyecto", "nome do projeto", "projektname", "nome progetto"],
  priority: ["priority", "priorite", "prioridad", "prioridade", "prioritat", "priorita"],
  assignee: ["assignee", "responsable", "personne assignee", "attribution", "persona asignada", "responsavel", "zugewiesene person", "bearbeiter", "assegnatario"],
  assigneeId: ["assignee id", "id de responsable", "id du responsable", "id de la personne assignee"],
  reporter: ["reporter", "rapporteur", "informador", "relator", "autor", "segnalante"],
  reporterId: ["reporter id", "id de rapporteur", "id du rapporteur"],
  description: ["description", "descripcion", "descricao", "beschreibung", "descrizione"],
  due: ["due date", "date d'echeance", "echeance", "fecha de vencimiento", "data limite", "falligkeitsdatum", "fallig", "data di scadenza", "scadenza"],
  created: ["created", "creation", "cree", "date de creation", "creada", "criado", "erstellt", "creato", "data creazione"],
  labels: ["labels", "etiquettes", "etiquetas", "categorias", "stichworter", "etichette"],
  components: ["components", "component/s", "composants", "componentes", "komponenten", "componenti"],
  versions: ["fix versions", "fix version/s", "versions corrigees", "version corrigee", "versiones corregidas", "corrigir versoes", "losungsversionen", "versioni di correzione"],
  estimate: ["original estimate", "estimation originale", "estimation initiale", "estimacion original", "estimativa original", "ursprungliche schatzung", "stima originale"],
  sprint: ["sprint"],
  comment: ["comment", "comments", "commentaire", "commentaires", "comentario", "kommentar", "commento"],
  attachment: ["attachment", "piece jointe", "pieces jointes", "adjunto", "archivo adjunto", "anexo", "anhang", "allegato"],
  parent: ["parent id", "parent key", "parent", "id du parent", "principal", "pai", "ubergeordnet", "ubergeordnetes element", "principale"],
  parentName: ["parent summary", "resume du parent"],
  epicLink: ["epic link", "lien d'epopee", "lien d'epic"],
  points: POINT_NAMES,
  start: START_NAMES,
};
const CUSTOM_HEADER = /^(?:custom field|champs? personnalises?|campo personalizado|campo personalizzato|benutzerdefinierte[sr]? feld(?:er)?) ?\(/;
const LINK_HEADER = /^(inward|outward)[^(]{0,40}\(([^)]{1,100})\)/;
const SUBTASK_TYPES = ["sub-task", "subtask", "sous-tache", "subtarea", "subtarefa", "unteraufgabe", "teilaufgabe", "sottotask", "sottoattivita"];
const MONTHS: string[][] = [
  ["jan", "janv", "ene", "gen"], ["feb", "fevr", "fev"], ["mar", "mars", "marz", "mrz"], ["apr", "avr", "abr"], ["may", "mai", "mag", "mayo", "maio"],
  ["jun", "juin", "giu", "juni"], ["jul", "juil", "lug", "juli"], ["aug", "aout", "ago"], ["sep", "sept", "set"], ["oct", "okt", "out", "ott"], ["nov"], ["dec", "dez", "dic"],
];

/** A date of the export ("12/Jan/26 3:45 PM", "2026-01-12 15:45", "12.01.2026"…), as YYYY-MM-DD; `monthFirst` for US numbers. */
export function csvDate(s: string, monthFirst = false): string | null {
  const v = norm(s);
  const iso = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  let parts: [number, number, number] | null = iso ? [Number(iso[1]), Number(iso[2]), Number(iso[3])] : null;
  const m = iso ? null : v.match(/^(\d{1,2})[/. -]([a-z]{3,5}|\d{1,2})[/. -]{1,2}(\d{4}|\d{2})(?!\d)/);
  if (m) {
    const named = MONTHS.findIndex((names) => names.includes(m[2])) + 1;
    const year = Number(m[3]) + (m[3].length === 2 ? 2000 : 0);
    if (named) parts = [year, named, Number(m[1])];
    else if (/^\d/.test(m[2])) parts = monthFirst ? [year, Number(m[1]), Number(m[2])] : [year, Number(m[2]), Number(m[1])];
  }
  if (!parts) return null;
  const date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return date.getUTCMonth() === parts[1] - 1 && date.getUTCDate() === parts[2] ? date.toISOString().slice(0, 10) : null;
}

/** Whether the numeric dates of the export put the month first: some day could not be a month. */
const usesMonthFirst = (dates: string[]) => dates.some((d) => {
  const m = d.match(/^\d{1,2}\/(\d{1,2})\/\d{2,4}/);
  return Boolean(m && Number(m[1]) > 12);
});

/** Where each column of the file is: the known ones (several times for some), links, and custom fields. */
function csvLayout(headers: string[]) {
  const at = new Map<Column, number[]>();
  const links: { index: number; kind: "waitsFor" | "blocks" | "related" }[] = [];
  const custom: { indexes: number[]; name: string }[] = [];
  headers.forEach((header, index) => {
    const isCustom = CUSTOM_HEADER.test(norm(header));
    const name = isCustom ? header.slice(header.indexOf("(") + 1).replace(/\)\s*$/, "").trim() : header.trim();
    const link = norm(header).match(LINK_HEADER);
    if (link) return void links.push({ index, kind: !BLOCKING.test(link[2]) ? "related" : link[1] === "inward" ? "waitsFor" : "blocks" });
    const known = (Object.keys(HEADERS) as Column[]).find((c) => HEADERS[c].includes(norm(name)) && (!isCustom || ["points", "start", "epicLink", "sprint"].includes(c)));
    if (known) at.set(known, [...(at.get(known) ?? []), index]);
    else if (isCustom && name && !/^(?:rank|rang|epic (?:name|colou?r|status)|development|\[chart\].*)$/i.test(name)) {
      const same = custom.find((c) => c.name === name);
      if (same) same.indexes.push(index);
      else custom.push({ indexes: [index], name });
    }
  });
  return { at, links, custom };
}

/** Jira's CSV export of issues (all fields), one project per project key. */
export function jiraCsv(rows: string[][], lang: Locale): Source {
  const [headers = [], ...lines] = rows;
  const { at, links, custom } = csvLayout(headers);
  if (!at.has("key") || !at.has("summary") || !at.has("status")) throw new HttpError(400, "This is not a CSV export of Jira issues");
  const cells = (l: string[], c: Column) => (at.get(c) ?? []).map((i) => (l[i] ?? "").trim()).filter(Boolean);
  const cell = (l: string[], c: Column) => cells(l, c)[0] ?? "";
  const data = lines.filter((l) => KEY.test(cell(l, "key")));
  if (!data.length) throw new HttpError(400, "This is not a CSV export of Jira issues");
  const monthFirst = usesMonthFirst(data.flatMap((l) => [cell(l, "created"), cell(l, "due"), cell(l, "start")]));
  const date = (s: string) => csvDate(s, monthFirst);
  const keyOfId = new Map(data.map((l) => [cell(l, "id"), cell(l, "key")]));
  // Comments name their author by account id: the people of the file are known by name.
  const names = new Map(data.flatMap((l) => [[cell(l, "assigneeId"), cell(l, "assignee")], [cell(l, "reporterId"), cell(l, "reporter")]] as [string, string][]).filter(([id, n]) => id && n));
  const author = (id: string) => names.get(id) ?? (/^[0-9a-f]{24}$|:|^$/.test(id) ? "?" : id);
  const projects = new Map<string, Project>();
  for (const l of data) {
    const key = cell(l, "key").toUpperCase();
    const projectKey = key.slice(0, key.lastIndexOf("-"));
    let p = projects.get(projectKey);
    if (!p) projects.set(projectKey, (p = { key: projectKey, name: cell(l, "projectName") || projectKey, description: "", statuses: [], fields: [], issues: [] }));
    const subtask = SUBTASK_TYPES.includes(norm(cell(l, "type")));
    const parents = cells(l, "parent").map((x) => (KEY.test(x) ? x.toUpperCase() : keyOfId.get(x))).filter((x): x is string => Boolean(x));
    const epicLink = cell(l, "epicLink");
    const family = cell(l, "category") ? guessStatus(cell(l, "category")) : null;
    const assignee = cell(l, "assignee");
    const linked = (kind: string) => links.filter((x) => x.kind === kind).map((x) => (l[x.index] ?? "").trim().toUpperCase()).filter((k) => KEY.test(k));
    const points = Number(cell(l, "points").replace(",", "."));
    const seconds = Number(cell(l, "estimate"));
    const fields: Record<string, SourceValue> = {};
    custom.forEach((c, i) => {
      const values = unique(c.indexes.map((x) => (l[x] ?? "").trim()).filter(Boolean));
      if (values.length) fields[`csv${i}`] = values.join(", ");
    });
    // The export names sprints but does not date them: a field, not real sprints.
    const sprint = cells(l, "sprint").at(-1);
    if (sprint) fields["jira-sprint"] = sprint;
    p.issues.push({
      key, type: cell(l, "type"), subtask, parent: subtask ? parents[0] ?? null : null,
      epic: subtask ? null : parents[0] ?? (KEY.test(epicLink) ? epicLink.toUpperCase() : null), epicName: cell(l, "parentName") || null,
      summary: cell(l, "summary"), description: wikiToMarkdown(cell(l, "description")), status: cell(l, "status") || "Backlog",
      category: family === null ? null : family === "done" ? "done" : family === "ongoing" ? "indeterminate" : "new",
      assignee: assignee ? { id: `jira:${cell(l, "assigneeId") || norm(assignee)}`, name: assignee, email: assignee.includes("@") ? assignee.toLowerCase() : null } : null,
      reporter: cell(l, "reporter") || null, priority: jiraPriority(cell(l, "priority")),
      points: cell(l, "points") && Number.isFinite(points) ? points : null, estimateMinutes: seconds > 0 ? seconds / 60 : null,
      dueDate: date(cell(l, "due")), startDate: date(cell(l, "start")), created: date(cell(l, "created")),
      labels: [...cells(l, "labels").flatMap((x) => x.split(/\s+/)), ...cells(l, "components")], versions: cells(l, "versions").map((v) => v.slice(0, 100)),
      sprint: null,
      comments: cells(l, "comment").map((c) => {
        const m = c.match(/^([^;\n]{1,60});([^;\n]{0,200});([\s\S]*)$/);
        return m && date(m[1]) ? { author: author(m[2]), date: date(m[1]), text: wikiToMarkdown(m[3]) } : { author: "?", date: null, text: wikiToMarkdown(c) };
      }).filter((c) => c.text),
      attachments: cells(l, "attachment").flatMap((a) => {
        const m = a.match(/^[^;\n]{0,60};[^;\n]{0,200};(.*);(https:\/\/[^;\s]+)$/);
        return m ? [{ name: m[1].slice(0, 255) || "file", url: m[2], upload: true }] : [];
      }),
      waitsFor: linked("waitsFor"), blocks: linked("blocks"), related: linked("related"), fields,
    });
  }
  for (const p of projects.values()) {
    const values = (id: string) => p.issues.map((i) => String(i.fields[id] ?? ""));
    const sprints = unique(values("jira-sprint").filter(Boolean));
    p.fields = [
      sprints.length <= 50 && sprints.length ? { id: "jira-sprint", name: "Sprint", type: "select", options: sprints } : { id: "jira-sprint", name: "Sprint", type: "text" },
      ...custom.map((c, i): SourceField => ({ id: `csv${i}`, name: c.name.slice(0, 80), ...inferType(values(`csv${i}`)) })),
    ];
  }
  return jiraSource([...projects.values()], lang);
}

// ---------------------------------------------------------------------------

export const jira: Importer = {
  id: "jira",
  name: "Jira",
  file: {
    extensions: [".csv"],
    help: "In Jira, open the search of issues, then Export › CSV (all fields). Jira exports 1,000 issues at a time: import the files one after the other. Sprints' dates are not in the file; the connection brings them.",
    read: (buf, _name, lang) => jiraCsv(csvRows(fileText(buf)), lang),
  },
  api: {
    credentials: [
      { id: "site", label: "Address of the Jira site", secret: false },
      { id: "email", label: "E-mail of the account (Jira Cloud only)", secret: false, optional: true },
      { id: "token", label: "Token", secret: true },
      { id: "jql", label: "Only the issues of this JQL query", secret: false, optional: true },
    ],
    help: "Jira Cloud: the address (example.atlassian.net), your e-mail and an API token without scopes from id.atlassian.com › Security › API tokens. Jira Data Center: the address and a personal access token from your profile.",
    async projects(c) {
      const client = connect(c);
      // Jira Cloud shows public projects to a wrong token: who one is says whether it is right.
      await client.get("/myself");
      if (!client.cloud) return list(await client.get("/project")).map((p) => ({ id: text(p.key), name: `${text(p.name)} (${text(p.key)})` }));
      const all: Json[] = [];
      for (;;) {
        const page = await client.get("/project/search", { startAt: String(all.length), maxResults: "100", orderBy: "name" });
        const values = list(page.values);
        all.push(...values);
        if (!values.length || page.isLast !== false || all.length >= 500) break;
      }
      return all.map((p) => ({ id: text(p.key), name: `${text(p.name)} (${text(p.key)})` }));
    },
    async read(c, ids, lang) {
      const client = connect(c);
      const roles = fieldRoles(list(await client.get("/field")));
      const projects: Project[] = [];
      let room = MAX_MIGRATION_TASKS;
      for (const id of ids) {
        const p = await readProject(client, id, c.jql, roles, room);
        room -= p.issues.length;
        projects.push(p);
      }
      return jiraSource(projects, lang);
    },
    download: async (c, a, maxBytes) => (a.upload ? connect(c).file(a.url, maxBytes) : null),
  },
};
