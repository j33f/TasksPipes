/**
 * Microsoft Planner as a source of migrations: a plan exported to Excel, or Microsoft Graph with an access token, got
 * by signing in with Microsoft (planner-connect.ts) when the instance has an application registered, else pasted. The
 * columns are the buckets, or the progress when the person prefers. Premium plans are not in Graph.
 */
import { config } from "./config.js";
import { HttpError } from "./errors.js";
import { tr, type Locale } from "./i18n.js";
import { answerJson, eachOf, patiently, toolFetch, type Credentials, type Importer } from "./migrate-http.js";
import { MAX_MIGRATION_TASKS, guessStatus, priorityOf, type ProjectRef, type Source, type SourcePerson, type SourceStatus } from "./migrate.js";
import { treeSource, type TreeItem, type TreeProject } from "./migrate-tree.js";
import { csvDate, unique, usesMonthFirst } from "./migrate-values.js";
import { norm } from "./pipe-io.js";
import { isDay } from "./time.js";
import { readXlsx, type Sheet } from "./xlsx.js";

type Json = Record<string, any>;

const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
const entries = (v: unknown): [string, Json][] => Object.entries((v && typeof v === "object" ? v : {}) as Json).filter(([, x]) => x);
const day = (v: unknown) => (isDay(text(v).slice(0, 10)) ? text(v).slice(0, 10) : null);

const PROGRESS = "planner-progress";
const BUCKET = "planner-bucket";

/** A task as Planner has it, before its bucket and progress become a status. */
interface PlannerTask extends Omit<TreeItem, "status" | "parent" | "type"> {
  bucket: string;
  progress: "none" | "some" | "all";
}

/** A plan with its buckets as columns; a finished task leaves its bucket for a column of finished ones. */
function planProject(id: string, name: string, buckets: string[], tasks: PlannerTask[], lang: Locale): TreeProject {
  const completed = tr(lang, "Completed");
  const progress = { none: tr(lang, "Not started"), some: tr(lang, "In progress"), all: completed };
  const names = [...new Map([...buckets, ...tasks.map((t) => t.bucket)].filter(Boolean).map((b) => [norm(b), b])).values()];
  const outside = tr(lang, "(No bucket)");
  const items = tasks.map(({ bucket, progress: done, ...t }): TreeItem => {
    const moved = done === "all" && guessStatus(bucket) !== "done";
    return {
      ...t, parent: null, type: null, status: moved ? completed : bucket || outside,
      fields: { ...t.fields, [PROGRESS]: progress[done], ...(moved && bucket ? { [BUCKET]: bucket } : {}) },
    };
  });
  const used = new Set(items.map((i) => i.status));
  const statuses: SourceStatus[] = [
    ...(used.has(outside) ? [{ name: outside, status: "backlog" as const }] : []),
    ...names.map((n) => ({ name: n, status: guessStatus(n) })),
    ...(used.has(completed) && !names.some((n) => norm(n) === norm(completed)) ? [{ name: completed, status: "done" as const }] : []),
  ];
  const short = names.length <= 50 && names.every((n) => n.length <= 100);
  return {
    id, name, within: "", statuses, items,
    fields: [
      { id: PROGRESS, name: tr(lang, "Progress"), type: "select", options: Object.values(progress) },
      { id: BUCKET, name: tr(lang, "Original bucket"), ...(short ? { type: "select", options: names } : { type: "text" }) },
    ],
  };
}

/** Plans as a Source, whose columns may come from the progress instead of the buckets. */
function plannerSource(projects: TreeProject[], lang: Locale): Source {
  const source = treeSource(projects, { prefix: "planner", created: tr(lang, "Created in Planner") }, lang);
  return { ...source, projects: source.projects.map((p) => ({ ...p, statusName: tr(lang, "Bucket"), columnsFrom: [PROGRESS] })) };
}

// ---------------------------------------------------------------------------
// Microsoft Graph

const HOSTS = ["graph.microsoft.com"] as const;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

function reader(c: Credentials) {
  const token = (c.token ?? "").trim().replace(/^Bearer\s+/i, "");
  if (!/^[\x21-\x7e]+$/.test(token)) throw new HttpError(400, "{tool} refused the connection: check the token", { tool: "Planner" });
  const get = async (url: string) =>
    ((await answerJson("Planner", () => patiently(() => toolFetch(HOSTS, url.startsWith("https:") ? url : `https://graph.microsoft.com/v1.0${url}`, { headers: { authorization: `Bearer ${token}` } })))) ?? {}) as Json;
  return {
    get,
    /** Every page, up to more than `max` lines. */
    async all(path: string, max = 10_000) {
      const out: Json[] = [];
      for (let next = path; next && out.length <= max;) {
        const page = await get(next);
        out.push(...list(page.value));
        next = text(page["@odata.nextLink"]);
      }
      return out;
    },
  };
}
type Reader = ReturnType<typeof reader>;

/** The plans shared with the person, those of their teams, and those they have tasks in: Graph has no single list. */
async function plansOf(api: Reader): Promise<ProjectRef[]> {
  const found = new Map<string, ProjectRef>();
  const add = (plans: Json[], within = "") => {
    for (const p of plans) if (ID.test(text(p.id)) && !found.has(text(p.id))) found.set(text(p.id), { id: text(p.id), name: `${within ? `${within} › ` : ""}${text(p.title) || "?"}` });
  };
  // The teams first, for their names; a token may lack this permission.
  const teams = (await api.all("/me/joinedTeams").catch(() => [])).filter((t) => ID.test(text(t.id)));
  await eachOf(teams, async (t) => add(await api.all(`/groups/${text(t.id)}/planner/plans`).catch(() => []), text(t.displayName)), 4);
  add(await api.all("/me/planner/plans"));
  const others = unique((await api.all("/me/planner/tasks").catch(() => [])).map((t) => text(t.planId))).filter((id) => ID.test(id) && !found.has(id));
  await eachOf(others, async (id) => add([await api.get(`/planner/plans/${id}`).catch(() => ({}))]), 4);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Planner sorts by the characters' codes, not as people do. */
const inOrder = <T>(items: T[], hint: (x: T) => string) => [...items].sort((a, b) => (hint(a) < hint(b) ? -1 : hint(a) > hint(b) ? 1 : 0));

/** The address a reference stands for: its key, some characters of which are encoded. */
function referenceUrl(key: string): string {
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

/** 0 and 1 are urgent, 2 to 4 important, 5 to 7 medium, 8 to 10 low. */
const apiPriority = (n: unknown) => (typeof n !== "number" ? null : n <= 1 ? 1 : n <= 4 ? 2 : n <= 7 ? 3 : 4);

export function apiTask(raw: Json, details: Json, bucket: string, people: Map<string, SourcePerson>, labels: (category: string) => string): PlannerTask {
  const percent = Number(raw.percentComplete);
  return {
    id: text(raw.id), name: text(raw.title) || "?", description: text(details.description).replace(/\r\n?/g, "\n").trim(), bucket, progress: percent >= 100 ? "all" : percent > 0 ? "some" : "none",
    assignees: entries(raw.assignments).map(([id]) => people.get(id)).filter((p): p is SourcePerson => Boolean(p)),
    dueDate: day(raw.dueDateTime), startDate: day(raw.startDateTime), priority: apiPriority(raw.priority), points: null,
    tags: entries(raw.appliedCategories).map(([c]) => labels(c)),
    checklist: inOrder(entries(details.checklist), ([, i]) => text(i.orderHint)).map(([, i]) => ({ text: text(i.title), done: i.isChecked === true })).filter((i) => i.text),
    waitsFor: [], blocks: [], related: [], comments: [],
    attachments: entries(details.references).map(([key, r]) => ({ name: (text(r.alias) || referenceUrl(key)).slice(0, 255), url: referenceUrl(key), size: null, upload: false })),
    fields: day(raw.createdDateTime) ? { "planner-created": day(raw.createdDateTime)! } : {}, estimateMinutes: null, time: [],
  };
}

async function readAll(c: Credentials, ids: string[], lang: Locale): Promise<Source> {
  const api = reader(c);
  for (const id of ids) if (!ID.test(id)) throw new HttpError(400, "Unknown project: {id}", { id });
  const plans: { id: string; name: string; buckets: Json[]; tasks: Json[]; categories: Json }[] = [];
  let total = 0;
  for (const id of ids) {
    const [plan, details, buckets, tasks] = await Promise.all([
      api.get(`/planner/plans/${id}`), api.get(`/planner/plans/${id}/details`), api.all(`/planner/plans/${id}/buckets`), api.all(`/planner/plans/${id}/tasks`, MAX_MIGRATION_TASKS),
    ]);
    const known = tasks.filter((t) => ID.test(text(t.id)));
    total += known.length;
    if (total > MAX_MIGRATION_TASKS) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
    plans.push({ id, name: text(plan.title) || "Planner", buckets: inOrder(buckets, (b) => text(b.orderHint)), tasks: inOrder(known, (t) => text(t.orderHint)), categories: details.categoryDescriptions ?? {} });
  }
  const every = plans.flatMap((p) => p.tasks);
  const people = new Map<string, SourcePerson>();
  await eachOf(unique(every.flatMap((t) => entries(t.assignments).map(([id]) => id))).filter((id) => ID.test(id)), async (id) => {
    // Someone who left, or a token without this permission: their id tells them apart.
    const u: Json = await api.get(`/users/${id}?$select=id,displayName,mail,userPrincipalName`).catch(() => ({}));
    const email = [text(u.mail), text(u.userPrincipalName)].find((e) => /^[^\s@#]+@[^\s@]+$/.test(e));
    people.set(id, { id: `planner:${id}`, name: text(u.displayName) || email || `? (${id.slice(0, 8)})`, email: email?.toLowerCase() ?? null });
  });
  const details = new Map<string, Json>();
  await eachOf(every.filter((t) => t.hasDescription || t.checklistItemCount > 0 || t.referenceCount > 0), async (t) => {
    details.set(text(t.id), await api.get(`/planner/tasks/${text(t.id)}/details`));
  });
  return plannerSource(plans.map((p) => {
    const names = new Map(p.buckets.map((b) => [text(b.id), text(b.name) || "?"]));
    const label = (category: string) => text(p.categories[category]).trim() || tr(lang, "Label {n}", { n: category.replace(/\D/g, "") });
    return planProject(`planner:${p.id}`, p.name, [...names.values()], p.tasks.map((t) => apiTask(t, details.get(text(t.id)) ?? {}, names.get(text(t.bucketId)) ?? "", people, label)), lang);
  }), lang);
}

// ---------------------------------------------------------------------------
// The Excel export

const COLUMNS = {
  id: "task id", name: "task name", bucket: "bucket name", progress: "progress", priority: "priority", people: "assigned to", created: "created date", start: "start date", due: "due date",
  completed: "completed date", count: "completed checklist items", checklist: "checklist items", labels: "labels", description: "description",
} as const;
type Column = keyof typeof COLUMNS;

/** Ids of plans and tasks, by which an export in another language than English is known. */
const PLANNER_ID = /^[A-Za-z0-9_-]{28}$/;

/**
 * Where the export's columns are. Their names follow the language of the person's account: those not in English are
 * told by their place, which only varies past the dates ("Is Recurring" was added, the description moved to the end).
 */
function findColumns(sheets: Sheet[]): { sheet: Sheet; top: number; at: Record<Column, number>; english: boolean } | null {
  for (const sheet of sheets) {
    const top = sheet.rows.findIndex((r) => r.some((c) => norm(c) === "task id") && r.some((c) => norm(c) === "task name"));
    if (top < 0) continue;
    const headers = sheet.rows[top].map((h) => norm(h));
    return { sheet, top, at: Object.fromEntries(Object.entries(COLUMNS).map(([k, n]) => [k, headers.indexOf(n)])) as Record<Column, number>, english: true };
  }
  for (const sheet of sheets) {
    const first = sheet.rows.findIndex((r) => PLANNER_ID.test((r[0] ?? "").trim()) && r.length > 9);
    const width = sheet.rows[first - 1]?.filter((h) => h.trim()).length ?? 0;
    if (first < 1 || width < 17) continue;
    const rows = sheet.rows.slice(first);
    const counts = sheet.rows[first - 1].findIndex((_, i) => i > 9 && rows.some((r) => r[i]?.trim()) && rows.every((r) => !r[i]?.trim() || /^\d+\/\d+$/.test(r[i].trim())));
    const count = counts < 0 ? 14 : counts;
    const at = { id: 0, name: 1, bucket: 2, progress: 3, priority: 4, people: 5, created: 7, start: 8, due: 9, completed: -1, count, checklist: count + 1, labels: count + 2, description: width > count + 3 ? count + 3 : count - 1 };
    return { sheet, top: first - 1, at, english: false };
  }
  return null;
}

/** The name and id of the plan, written above the tasks or in a sheet of their own ("Plan name", then its value). */
function planOf(sheets: Sheet[], tasks: Sheet, top: number): { name: string; id: string } {
  const rows = [...tasks.rows.slice(0, top), ...sheets.filter((s) => s !== tasks).flatMap((s) => s.rows.slice(0, 20))];
  const id = rows.findIndex((r) => PLANNER_ID.test((r[1] ?? "").trim()));
  const named = rows.find((r) => norm(r[0] ?? "") === "plan name") ?? (id > 0 ? rows[id - 1] : undefined);
  return { name: (named?.[1] ?? "").trim(), id: id >= 0 ? rows[id][1].trim() : "" };
}

const parts = (s: string) => s.split(";").map((x) => x.trim()).filter(Boolean);

/** A plan exported to Excel. */
export function plannerSheets(sheets: Sheet[], fileName: string, lang: Locale): Source {
  const found = findColumns(sheets);
  if (!found) throw new HttpError(400, "This is not a Planner plan exported to Excel");
  const { sheet, top, at, english } = found;
  const cell = (l: string[], c: Column) => (at[c] < 0 ? "" : (l[at[c]] ?? "").trim());
  const seen = new Set<string>();
  const lines = sheet.rows.slice(top + 1).filter((l) => cell(l, "id") && cell(l, "name") && !seen.has(cell(l, "id")) && seen.add(cell(l, "id")));
  if (!lines.length) throw new HttpError(400, "The file holds no task");
  const written = lines.flatMap((l) => (["created", "start", "due", "completed"] as const).map((c) => cell(l, c)));
  // In English the month comes first, unless a date shows otherwise.
  const monthFirst = usesMonthFirst(written) || (english && !written.some((d) => Number(d.match(/^(\d{1,2})[/.]\d{1,2}[/.]\d{4}/)?.[1]) > 12));
  const tasks = lines.map((l): PlannerTask => {
    const said = guessStatus(cell(l, "progress"));
    const [done, of] = (cell(l, "count").match(/^(\d+)\/(\d+)$/) ?? []).slice(1).map(Number);
    const all = of > 0 && done === of;
    const created = csvDate(cell(l, "created"), monthFirst);
    return {
      id: cell(l, "id"), name: cell(l, "name"), bucket: cell(l, "bucket"), progress: said === "done" || cell(l, "completed") ? "all" : said === "ongoing" ? "some" : "none",
      // The export only counts the items done, without telling which.
      description: [cell(l, "description").replace(/\r\n?/g, "\n"), done > 0 && !all ? tr(lang, "Checklist items done in Planner: {done} of {total}", { done, total: of }) : ""].filter(Boolean).join("\n\n"),
      assignees: unique(parts(cell(l, "people"))).map((name) => ({ id: `planner:${norm(name)}`, name, email: /^\S+@\S+$/.test(name) ? name.toLowerCase() : null })),
      dueDate: csvDate(cell(l, "due"), monthFirst), startDate: csvDate(cell(l, "start"), monthFirst), priority: priorityOf(cell(l, "priority")), points: null,
      tags: unique(parts(cell(l, "labels"))), checklist: parts(cell(l, "checklist")).map((t) => ({ text: t, done: all })),
      waitsFor: [], blocks: [], related: [], comments: [], attachments: [], fields: created ? { "planner-created": created } : {}, estimateMinutes: null, time: [],
    };
  });
  const plan = planOf(sheets, sheet, top);
  const name = plan.name || fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "") || "Planner";
  return plannerSource([planProject(plan.id ? `planner:${plan.id}` : `planner:name:${norm(name)}`.slice(0, 300), name, [], tasks, lang)], lang);
}

// ---------------------------------------------------------------------------

export const planner: Importer = {
  id: "planner",
  name: "Microsoft Planner",
  file: {
    extensions: [".xlsx"],
    help: "In Planner on the web, open the plan, then ••• › Export plan to Excel. Links to files and which checklist items are done are not in it; the connection brings them.",
    read: (buf, name, lang) => plannerSheets(readXlsx(buf), name, lang),
  },
  api: {
    credentials: [{ id: "token", label: "Access token", secret: true }],
    help: "On developer.microsoft.com/graph/graph-explorer, sign in with your work account, allow Tasks.Read, User.ReadBasic.All and Team.ReadBasic.All (Modify permissions), then copy the token of the Access token tab. It is valid for about an hour. The administrator of this instance can set up a sign-in with Microsoft instead.",
    signIn: {
      path: "/auth/microsoft",
      label: "Sign in with Microsoft",
      help: "Sign in with your work or school account, then choose the plans. Your organization may ask an administrator to approve the access, which is only for reading.",
      ready: () => config.microsoft.enabled,
    },
    projects: (c) => plansOf(reader(c)),
    read: readAll,
  },
};
