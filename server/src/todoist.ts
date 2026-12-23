/**
 * Todoist as a source of migrations: a project exported as CSV, or its API with a personal token. Sections are columns,
 * sub-tasks fold into the task they are under (migrate-tree.ts), repetitions become those of TasksPipes when they are
 * understood (todoist-dates.ts). One request of the API gives everything that is active.
 */
import { createHash } from "node:crypto";
import { config } from "./config.js";
import { HttpError } from "./errors.js";
import { tr, type Locale } from "./i18n.js";
import { answerFile, answerJson, fileText, patiently, toolFetch, type Credentials, type Importer } from "./migrate-http.js";
import {
  MAX_MIGRATION_TASKS,
  type Source, type SourceAttachment, type SourceComment, type SourceField, type SourcePerson, type SourceValue,
} from "./migrate.js";
import { treeSource, type TreeItem, type TreeProject } from "./migrate-tree.js";
import { asNumber } from "./migrate-values.js";
import { csvRows, norm } from "./pipe-io.js";
import { addDays, isDay, localDay, zonedParts } from "./time.js";
import { repetition, timeIn, writtenDate } from "./todoist-dates.js";

type Json = Record<string, any>;

const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

export const todoistSource = (projects: TreeProject[], lang: Locale): Source => treeSource(projects, { prefix: "todoist", created: tr(lang, "Created in Todoist") }, lang);

const TIME = "todoist-time";
const DEADLINE = "todoist-deadline";
const fieldsOf = (lang: Locale): SourceField[] => [
  { id: TIME, name: tr(lang, "Time"), type: "text" },
  { id: DEADLINE, name: tr(lang, "Deadline"), type: "date" },
];

/** What is common to the tasks of the export and of the API. */
const task = (over: Pick<TreeItem, "id" | "parent" | "name" | "description" | "status"> & Partial<TreeItem>): TreeItem => ({
  type: null, assignees: [], dueDate: null, startDate: null, priority: null, points: null, tags: [], checklist: [], waitsFor: [], blocks: [], related: [],
  comments: [], attachments: [], fields: {}, estimateMinutes: null, time: [], ...over,
});

/**
 * Todoist's date is the day a task is planned for, its deadline the day it must be done by: with both, they are the
 * start and the due date here. A task that repeats is due on its date: its deadline is a field.
 */
function dates(date: string | null, deadline: string | null, repeats: TreeItem["repeats"], fields: Record<string, SourceValue>, days = 1): Pick<TreeItem, "startDate" | "dueDate"> {
  if (!deadline) return date && days > 1 && !repeats?.rule ? { startDate: date, dueDate: addDays(date, days - 1) } : { startDate: null, dueDate: date };
  if (!date) return { startDate: null, dueDate: deadline };
  if (repeats?.rule || date > deadline) {
    fields[DEADLINE] = deadline;
    return { startDate: null, dueDate: date };
  }
  return { startDate: date, dueDate: deadline };
}

// ---------------------------------------------------------------------------
// The API

const HOSTS = ["api.todoist.com"] as const;
const FILE_HOST = "files.todoist.com";
const isStored = (url: string) => URL.canParse(url) && new URL(url).protocol === "https:" && new URL(url).hostname === FILE_HOST;

/** Everything active of these kinds, in one request. */
async function sync(c: Credentials, types: string[]): Promise<Json> {
  const token = (c.token ?? "").trim();
  if (!/^[\x21-\x7e]+$/.test(token)) throw new HttpError(400, "{tool} refused the connection: check the token", { tool: "Todoist" });
  const init = {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ sync_token: "*", resource_types: JSON.stringify(types) }).toString(),
  };
  return ((await answerJson("Todoist", () => patiently(() => toolFetch(HOSTS, "https://api.todoist.com/api/v1/sync", init)))) ?? {}) as Json;
}

const active = (v: unknown) => list(v).filter((x) => x.is_deleted !== true && x.is_archived !== true);
/** In the order of the app: by key, else by number. */
const sorted = (v: Json[], order: string) => [...v].sort((a, b) =>
  text(a.order_key) && text(b.order_key) ? (a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : 0) : Number(a[order] ?? 0) - Number(b[order] ?? 0));

/** The day and the time of a due date: in its own time zone when it has one, else as they are written. */
function dueOf(due: Json | null | undefined): { day: string | null; time: string | null } {
  const at = text(due?.date);
  if (/Z$/.test(at) && !Number.isNaN(Date.parse(at))) {
    for (const tz of [text(due?.timezone), config.timezone].filter(Boolean)) {
      try {
        const p = zonedParts(new Date(at), tz);
        return { day: localDay(new Date(at), tz), time: `${String(p.h).padStart(2, "0")}:${String(p.min).padStart(2, "0")}` };
      } catch {
        // An unknown time zone: the instance's.
      }
    }
  }
  return { day: isDay(at.slice(0, 10)) ? at.slice(0, 10) : null, time: at.match(/T(\d{2}:\d{2})/)?.[1] ?? null };
}

const attached = (f: Json | null | undefined): SourceAttachment[] => {
  const url = text(f?.file_url);
  if (!/^https?:\/\//i.test(url)) return [];
  const size = Number(f!.file_size);
  return [{ name: (text(f!.file_name) || "file").slice(0, 255), url, size: size > 0 ? size : null, upload: isStored(url) }];
};

/** A task as the API gives it. */
export function apiItem(raw: Json, { status, people, notes, today }: { status: string; people: Map<string, SourcePerson>; notes: Json[]; today: string }): TreeItem {
  const { day, time } = dueOf(raw.due);
  const words = text(raw.due?.string);
  const repeats = raw.due?.is_recurring === true ? { rule: repetition(words, text(raw.due.lang) || "en", day, today)?.rule ?? null, text: words } : undefined;
  const fields: Record<string, SourceValue> = {};
  if (time) fields[TIME] = time;
  if (isDay(text(raw.added_at).slice(0, 10))) fields["todoist-created"] = text(raw.added_at).slice(0, 10);
  const deadline = text(raw.deadline?.date).slice(0, 10);
  const amount = Number(raw.duration?.amount);
  const who = people.get(text(raw.responsible_uid));
  return task({
    id: text(raw.id), parent: text(raw.parent_id) || null, name: text(raw.content), description: text(raw.description),
    // A sub-task done already, whose task is not.
    status: raw.checked === true ? "done" : status,
    assignees: who ? [who] : [], tags: Array.isArray(raw.labels) ? raw.labels.map(text).filter(Boolean) : [],
    // 4 is the most urgent in the API, 1 is none.
    priority: raw.priority >= 2 && raw.priority <= 4 ? 5 - raw.priority : null,
    ...dates(day, isDay(deadline) ? deadline : null, repeats, fields, raw.duration?.unit === "day" && amount <= 366 ? amount : 1),
    estimateMinutes: raw.duration?.unit === "minute" && amount > 0 ? amount : null,
    comments: notes.filter((n) => text(n.content).trim()).map((n): SourceComment => ({ author: people.get(text(n.posted_uid))?.name ?? "?", date: text(n.posted_at) || null, text: text(n.content) })),
    attachments: notes.flatMap((n) => attached(n.file_attachment)), fields, repeats,
  });
}

const projectName = (p: Json, all: Map<string, Json>, seen = new Set<string>()): string => {
  const parent = all.get(text(p.parent_id));
  seen.add(text(p.id));
  return parent && !seen.has(text(parent.id)) ? `${projectName(parent, all, seen)} › ${text(p.name)}` : text(p.name);
};
const byId = (v: Json[]) => new Map(v.map((x) => [text(x.id), x]));

// ---------------------------------------------------------------------------
// The CSV export

/** "Evan (14781400)" */
function person(s: string): SourcePerson[] {
  const m = s.match(/^(.*?)\s*\((\d+)\)$/);
  const name = (m?.[1] || s).trim();
  return name ? [{ id: `todoist:${m?.[2] ?? norm(name)}`, name, email: null }] : [];
}

/** A comment without the file Todoist writes in it: [[file {"file_name": …}]]. */
function noteOf(s: string): { text: string; files: SourceAttachment[] } {
  const files: SourceAttachment[] = [];
  const kept = s.replace(/\[\[file (\{[^\n]*?\})\s*\]\]/g, (whole, json: string) => {
    try {
      const found = attached(JSON.parse(json));
      files.push(...found);
      return found.length ? "" : whole;
    } catch {
      return whole;
    }
  });
  return { text: kept.trim(), files };
}

/** A project exported as CSV; its tasks have no id there: their names, where they are, stand for it. */
export function todoistCsv(rows: string[][], fileName: string, lang: Locale, today = localDay(new Date(), config.timezone)): Source {
  const [headers = [], ...lines] = rows;
  const names = headers.map((h) => norm(h));
  const cell = (l: string[], name: string) => (names.includes(name) ? (l[names.indexOf(name)] ?? "").trim() : "");
  if (!["type", "content", "indent"].every((n) => names.includes(n))) throw new HttpError(400, "This is not a Todoist project exported as CSV");
  const name = fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "").replace(/\s*\[\w+\]$/, "") || "Todoist";
  const outside = tr(lang, "(No section)");
  const sections = [outside];
  const items: TreeItem[] = [];
  const above: TreeItem[] = [];
  const seen = new Map<string, number>();
  let last: TreeItem | null = null;
  for (const l of lines) {
    const type = cell(l, "type").toLowerCase();
    const content = cell(l, "content");
    if (type === "section") {
      if (content && !sections.some((s) => norm(s) === norm(content))) sections.push(content);
      above.length = 0;
      last = null;
      if (content) above.push(task({ id: "", parent: null, name: "", description: "", status: content }));
    } else if (type === "note" && last) {
      const note = noteOf(content);
      if (note.text) last.comments.push({ author: person(cell(l, "author"))[0]?.name ?? "?", date: null, text: note.text });
      last.attachments.push(...note.files);
    } else if (type === "task" && content) {
      const section = above[0]?.status ?? outside;
      const indent = Math.min(Math.max(1, Math.round(Number(cell(l, "indent")) || 1)), Math.max(1, above.length));
      const parent = indent > 1 ? above[indent - 1] : null;
      if (!above.length) above.push(task({ id: "", parent: null, name: "", description: "", status: outside }));
      const tags = [...content.matchAll(/(?:^|\s)@([^\s@]+)/g)].map((m) => m[1]);
      const title = content.replace(/(^|\s)@[^\s@]+/g, "$1").replace(/\s+/g, " ").trim() || content;
      const key = JSON.stringify([norm(name), parent?.id ?? norm(section), title]);
      seen.set(key, (seen.get(key) ?? 0) + 1);
      const written = cell(l, "date");
      const language = cell(l, "date_lang") || "en";
      const fields: Record<string, SourceValue> = {};
      const day = written ? writtenDate(written, language, today) : null;
      const repeated = written && !day ? repetition(written, language, null, today) : null;
      const repeats = written && !day ? { rule: repeated?.rule ?? null, text: written } : undefined;
      const { time } = timeIn(written, language);
      if (time) fields[TIME] = time;
      const minutes = asNumber(cell(l, "duration") || "-");
      const priority = Number(cell(l, "priority"));
      last = task({
        id: `csv-${createHash("sha256").update(`${key} ${seen.get(key)}`).digest("hex").slice(0, 32)}`, parent: parent?.id ?? null,
        name: title, description: cell(l, "description"), status: section, assignees: person(cell(l, "responsible")), tags,
        // 1 is the most urgent in the export, 4 is none.
        priority: priority >= 1 && priority <= 3 ? priority : null,
        ...dates(day ?? repeated?.date ?? null, writtenDate(cell(l, "deadline"), cell(l, "deadline_lang") || language, today), repeats, fields),
        estimateMinutes: norm(cell(l, "duration_unit")) === "minute" ? minutes || null : null, fields, repeats,
      });
      items.push(last);
      above.length = indent;
      above.push(last);
    }
  }
  if (!items.length) throw new HttpError(400, "The file holds no task");
  const used = new Set(items.map((i) => i.status));
  return todoistSource([{
    id: `todoist:name:${norm(name)}`.slice(0, 300), name, within: "", statuses: sections.filter((s) => s !== outside || used.has(s)).map((s) => ({ name: s, ...(s === outside ? { status: "backlog" as const } : {}) })),
    fields: fieldsOf(lang), items,
  }], lang);
}

// ---------------------------------------------------------------------------

export const todoist: Importer = {
  id: "todoist",
  name: "Todoist",
  file: {
    extensions: [".csv"],
    help: "In Todoist, open the project, then ••• › Import / Export › Export as CSV. The first date of repeating tasks is not in it; the connection brings it.",
    read: (buf, name, lang) => todoistCsv(csvRows(fileText(buf)), name, lang),
  },
  api: {
    credentials: [{ id: "token", label: "API token", secret: true }],
    help: "In Todoist, open Settings › Integrations › Developer and copy your API token.",
    async projects(c) {
      const projects = active((await sync(c, ["projects"])).projects);
      const all = byId(projects);
      return projects.map((p) => ({ id: text(p.id), name: projectName(p, all) })).filter((p) => p.id && p.name)
        .sort((a, b) => Number(all.get(b.id)!.inbox_project === true) - Number(all.get(a.id)!.inbox_project === true) || a.name.localeCompare(b.name));
    },
    async read(c, ids, lang) {
      const got = await sync(c, ["projects", "sections", "items", "notes", "collaborators", "user"]);
      const today = localDay(new Date(), config.timezone);
      const projects = byId(active(got.projects));
      const people = new Map([...list(got.collaborators), ...list([got.user])].filter((u) => text(u.id)).map((u): [string, SourcePerson] =>
        [text(u.id), { id: `todoist:${text(u.id)}`, name: text(u.full_name) || text(u.name) || text(u.email) || "?", email: text(u.email).toLowerCase() || null }]));
      const notes = Map.groupBy(active(got.notes), (n) => text(n.item_id));
      const raws = active(got.items);
      const tasks = byId(raws);
      const out = ids.map((id): TreeProject => {
        const p = projects.get(id);
        if (!p) throw new HttpError(400, "Unknown project: {id}", { id });
        const sections = sorted(active(got.sections).filter((s) => text(s.project_id) === id), "section_order");
        const outside = tr(lang, "(No section)");
        const names = new Map(sections.map((s) => [text(s.id), text(s.name) || "?"]));
        const items = sorted(raws.filter((i) => text(i.project_id) === id && (i.checked !== true || tasks.has(text(i.parent_id)))), "child_order")
          .map((i) => apiItem(i, { status: names.get(text(i.section_id)) ?? outside, people, notes: notes.get(text(i.id)) ?? [], today }));
        const loose = items.some((i) => i.status === outside);
        return {
          id: `todoist:${id}`, name: text(p.name) || "Todoist", within: text(projects.get(text(p.parent_id))?.name), description: text(p.description),
          statuses: [...(loose ? [{ name: outside, status: "backlog" as const }] : []), ...[...new Set(names.values())].map((name) => ({ name }))], fields: fieldsOf(lang), items,
        };
      });
      if (out.reduce((n, p) => n + p.items.length, 0) > MAX_MIGRATION_TASKS) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
      return todoistSource(out, lang);
    },
    async download(c, a, maxBytes) {
      return a.upload && isStored(a.url) ? answerFile(() => toolFetch([FILE_HOST], a.url, { headers: { authorization: `Bearer ${(c.token ?? "").trim()}` } }), maxBytes) : null;
    },
  },
};
