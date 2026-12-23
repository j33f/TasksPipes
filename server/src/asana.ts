/**
 * Asana as a source of migrations: a project's CSV export, or its API with a personal access token. Sections become
 * columns; a completed task goes to the done one, wherever it was. Sub-tasks, nested ones too, become sub-tasks of the
 * task they are under, which receives what they hold besides a title. A field named priority, story points or
 * estimated time becomes that of the task. Tasks are known by their id, the same in the export and the API.
 */
import { HttpError } from "./errors.js";
import { tr, type Locale } from "./i18n.js";
import { adfToMarkdown, type AdfNode } from "./jira-text.js";
import { answerFile, answerJson, fileText, patiently, toolFetch, type Credentials, type Importer } from "./migrate-http.js";
import {
  MAX_MIGRATION_TASKS, guessStatus, inferType, priorityOf,
  type Source, type SourceAttachment, type SourceComment, type SourceField, type SourcePerson, type SourceProject, type SourceStatus, type SourceTask,
  type SourceValue,
} from "./migrate.js";
import { POINT_NAMES, csvDate, unique, usesMonthFirst } from "./migrate-values.js";
import { csvRows, norm } from "./pipe-io.js";

interface Item {
  id: string;
  name: string;
  description: string;
  section: string | null;
  completed: boolean;
  type: string | null;
  assignee: SourcePerson | null;
  dueDate: string | null;
  startDate: string | null;
  created: string | null;
  tags: string[];
  waitsFor: string[];
  blocks: string[];
  comments: SourceComment[];
  attachments: SourceAttachment[];
  fields: Record<string, SourceValue>;
  estimateMinutes: number | null;
  children: Item[];
}

interface Project {
  id: string;
  name: string;
  sections: string[];
  fields: SourceField[];
  items: Item[];
}

// ---------------------------------------------------------------------------
// Tasks

const taskId = (id: string) => `asana:${id}`;
/** Sub-tasks a task holds here; more become tasks related to it. */
const MAX_SUBTASKS = 200;
const PRIORITY_NAMES = ["priority", "priorite", "prioridad", "prioridade", "prioritat", "priorita", "task priority"];
const POINTS = ["points", "story points", ...POINT_NAMES];

/** The field with one of these names whose values all read as a number (through `read`), taken out of the fields. */
function takeField(p: Project, names: string[], read: (v: SourceValue) => number | null): Map<string, number> {
  const out = new Map<string, number>();
  const field = p.fields.find((f) => names.includes(norm(f.name)) && p.items.every((i) => i.fields[f.id] === undefined || read(i.fields[f.id]) !== null));
  if (!field) return out;
  for (const i of p.items) if (i.fields[field.id] !== undefined) out.set(i.id, read(i.fields[field.id])!);
  // Nothing found: the sub-tasks' values, if any, still show as a field.
  if (out.size) p.fields = p.fields.filter((f) => f !== field);
  return out;
}

const asNumber = (v: SourceValue) => {
  const n = typeof v === "number" ? v : Number(String(v).replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** The sub-tasks under a task, each with the names above it, but those that are tasks of the project themselves. */
function descendants(i: Item, own: Set<string>, above = "", seen = new Set<string>()): { item: Item; path: string }[] {
  return i.children.flatMap((c) => {
    if (own.has(c.id) || seen.has(c.id)) return [];
    seen.add(c.id);
    const path = above ? `${above} › ${c.name}` : c.name;
    return [{ item: c, path }, ...descendants(c, own, path, seen)];
  });
}

/** A sub-task's line: its name, who had it and when it was due. */
function subtaskText({ item, path }: { item: Item; path: string }): string {
  const more = [item.assignee?.name, item.dueDate].filter(Boolean).join(", ");
  return `${path.slice(0, 400)}${more ? ` (${more})` : ""}`.slice(0, 500);
}

/** Projects read from Asana, by the API or a file, as a Source. */
export function asanaSource(projects: Project[], lang: Locale): Source {
  const people = new Map<string, SourcePerson>();
  // The task that now stands for each sub-task, in any of the projects.
  const standsFor = new Map<string, string>();
  const folded = projects.map((p) => {
    const own = new Set(p.items.map((i) => i.id));
    return new Map(p.items.map((i) => {
      const all = descendants(i, own);
      const kept = all.slice(0, MAX_SUBTASKS);
      for (const c of kept) standsFor.set(c.item.id, i.id);
      return [i.id, { kept, rest: all.slice(MAX_SUBTASKS).map((c) => ({ ...c.item, name: c.path, section: i.section })), own: i.children.filter((c) => own.has(c.id)).map((c) => c.id) }];
    }));
  });

  const out = projects.map((p, n): SourceProject => {
    const priorities = takeField(p, PRIORITY_NAMES, priorityOf);
    const points = takeField(p, POINTS, asNumber);
    const statuses: SourceStatus[] = [];
    for (const name of [...p.sections, ...p.items.map((i) => i.section ?? "")]) {
      if (name && !statuses.some((s) => norm(s.name) === norm(name))) statuses.push({ name, status: guessStatus(name) });
    }
    // Completed tasks go to the project's own done section, else to one made for them.
    const over = (name: string | null) => name !== null && ["done", "abandoned"].includes(guessStatus(name));
    const done = statuses.find((s) => s.status === "done")?.name ?? tr(lang, "Done");
    const first = statuses.find((s) => !over(s.name))?.name ?? "Backlog";
    const typed = p.items.some((i) => i.type);
    let moved = false;
    const task = (i: Item, parent: string | null): SourceTask => {
      const { kept, own } = folded[n].get(i.id) ?? { kept: [], own: [] };
      const all = [i, ...kept.map((c) => c.item)];
      const links = (pick: (x: Item) => string[]) => unique(all.flatMap(pick).map((id) => standsFor.get(id) ?? id)).filter((id) => id !== i.id).map(taskId);
      const status = i.completed && !over(i.section) ? done : i.section ?? first;
      const fields: Record<string, SourceValue> = { ...i.fields };
      if (i.section && status !== i.section) {
        fields["asana-section"] = i.section;
        moved = true;
      }
      if (i.created) fields["asana-created"] = i.created;
      for (const x of all) if (x.assignee) people.set(x.assignee.id, x.assignee);
      const about = (path: string, text: string) => `**${path.replace(/[*\n]/g, " ")}**\n\n${text}`;
      return {
        id: taskId(i.id),
        title: i.name,
        description: [i.description, ...kept.filter((c) => c.item.description).map((c) => about(c.path, c.item.description))].filter(Boolean).join("\n\n"),
        status,
        assignee: i.assignee?.id ?? null,
        dueDate: i.dueDate,
        startDate: i.startDate,
        priority: priorities.get(i.id) ?? null,
        points: points.get(i.id) ?? null,
        labels: unique(i.tags),
        items: kept.map((c) => ({ text: subtaskText(c), done: c.item.completed })),
        comments: [...i.comments, ...kept.flatMap((c) => c.item.comments.map((x) => ({ ...x, text: about(c.path, x.text) })))]
          .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "")),
        attachments: all.flatMap((x) => x.attachments),
        fields,
        ...(typed ? { type: i.type ?? tr(lang, "Task") } : {}),
        estimateMinutes: i.estimateMinutes,
        waitsFor: links((x) => x.waitsFor),
        blocks: links((x) => x.blocks),
        related: [...own, ...(parent ? [parent] : [])].map(taskId),
      };
    };
    const tasks = p.items.flatMap((i) => [task(i, null), ...(folded[n].get(i.id)?.rest ?? []).map((c) => task(c, i.id))]);
    if (tasks.some((t) => t.status === done) && !statuses.some((s) => s.name === done)) statuses.push({ name: done, status: "done" });
    const sections = unique(tasks.map((t) => t.fields["asana-section"]).filter((s): s is string => typeof s === "string"));
    const fields: SourceField[] = [
      ...(moved ? [sections.length <= 50 && sections.every((s) => s.length <= 100)
        ? { id: "asana-section", name: "Section", type: "select" as const, options: sections }
        : { id: "asana-section", name: "Section", type: "text" as const }] : []),
      ...p.fields,
      { id: "asana-created", name: tr(lang, "Created in Asana"), type: "date" },
    ];
    return { id: p.id, name: p.name, statuses, fields: fields.filter((f) => tasks.some((t) => t.fields[f.id] !== undefined)), tasks };
  });
  return { people: [...people.values()], projects: out };
}

// ---------------------------------------------------------------------------
// Rich text: Asana's HTML, as the tree the Markdown writer takes

interface Tag {
  name: string;
  attrs: Record<string, string>;
  children: (Tag | string)[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) => s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (all, dec?: string, hex?: string, name?: string) => {
  if (name) return ENTITIES[name.toLowerCase()] ?? all;
  const code = dec ? Number(dec) : parseInt(hex!, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
});
const VOID = ["hr", "img", "br"];

/** The tags of a fragment; one never closed ends with its parent, one closing nothing is dropped. */
function parseHtml(html: string): Tag {
  const root: Tag = { name: "body", attrs: {}, children: [] };
  const open = [root];
  let at = 0;
  while (at < html.length) {
    const lt = html.indexOf("<", at);
    if (lt !== at) open.at(-1)!.children.push(decode(html.slice(at, lt < 0 ? undefined : lt)));
    if (lt < 0) break;
    // The end of the tag, outside quotes.
    let end = lt + 1;
    for (let quote = ""; end < html.length && (quote || html[end] !== ">"); end++) {
      if (quote) quote = html[end] === quote ? "" : quote;
      else if (html[end] === '"' || html[end] === "'") quote = html[end];
    }
    const inside = html.slice(lt + 1, end);
    at = end + 1;
    const name = inside.match(/^\/?([a-z][a-z0-9]*)/i)?.[1].toLowerCase();
    if (!name) continue;
    if (inside.startsWith("/")) {
      const i = open.findLastIndex((t) => t.name === name);
      if (i > 0) open.length = i;
      continue;
    }
    const attrs = Object.fromEntries([...inside.matchAll(/\s([a-z-]{1,40})="([^"]*)"/gi)].map((m) => [m[1].toLowerCase(), decode(m[2])]));
    const tag: Tag = { name, attrs, children: [] };
    open.at(-1)!.children.push(tag);
    if (!inside.endsWith("/") && !VOID.includes(name)) open.push(tag);
  }
  return root;
}

const MARKS: Record<string, string> = { strong: "strong", b: "strong", em: "em", i: "em", s: "strike", code: "code" };
const textIn = (t: Tag | string, depth = 0): string => (typeof t === "string" ? t : depth > 50 ? "" : t.children.map((c) => textIn(c, depth + 1)).join(""));
type Marks = NonNullable<AdfNode["marks"]>;

function inlineNodes(t: Tag | string, marks: Marks, depth: number): AdfNode[] {
  if (typeof t === "string") return t.split("\n").flatMap((line, i) => [...(i ? [{ type: "hardBreak" }] : []), ...(line ? [{ type: "text", text: line, marks }] : [])]);
  if (depth > 50) return [];
  if (t.name === "br") return [{ type: "hardBreak" }];
  const mark = MARKS[t.name] ? { type: MARKS[t.name] } : t.name === "a" && t.attrs.href ? { type: "link", attrs: { href: t.attrs.href } } : null;
  return t.children.flatMap((c) => inlineNodes(c, mark ? [...marks, mark] : marks, depth + 1));
}

/** The blocks of a tag: Asana separates paragraphs with line breaks only. */
function blockNodes(children: (Tag | string)[], depth: number): AdfNode[] {
  const out: AdfNode[] = [];
  let line: AdfNode[] = [];
  const flush = () => {
    while (line[0]?.type === "hardBreak") line.shift();
    while (line.at(-1)?.type === "hardBreak") line.pop();
    if (line.length) out.push({ type: "paragraph", content: line });
    line = [];
  };
  if (depth > 50) return out;
  for (const c of children) {
    const name = typeof c === "string" ? "" : c.name;
    const tag = c as Tag;
    const block = (node: AdfNode) => {
      flush();
      out.push(node);
    };
    if (/^h[1-6]$/.test(name)) block({ type: "heading", attrs: { level: Number(name[1]) }, content: inlineNodes(tag, [], depth) });
    else if (name === "ul" || name === "ol") {
      const items = tag.children.filter((x): x is Tag => typeof x !== "string").map((li) => ({ type: "listItem", content: blockNodes(li.name === "li" ? li.children : [li], depth + 1) }));
      block({ type: name === "ul" ? "bulletList" : "orderedList", content: items });
    } else if (name === "pre") block({ type: "codeBlock", attrs: { language: tag.attrs["data-language"] ?? "" }, content: [{ type: "text", text: textIn(tag) }] });
    else if (name === "blockquote") block({ type: "blockquote", content: blockNodes(tag.children, depth + 1) });
    else if (name === "hr") block({ type: "rule" });
    else if (name === "table") block({ type: "table", content: rowsOf(tag, depth + 1) });
    else if (["body", "div", "p", "object"].includes(name)) {
      flush();
      out.push(...blockNodes(tag.children, depth + 1));
    } else {
      for (const n of inlineNodes(c, [], depth)) {
        if (n.type === "hardBreak" && line.at(-1)?.type === "hardBreak") flush();
        else line.push(n);
      }
    }
  }
  flush();
  return out;
}

const rowsOf = (t: Tag, depth: number): AdfNode[] => (depth > 50 ? [] : t.children.flatMap((r): AdfNode[] => {
  if (typeof r === "string") return [];
  if (r.name !== "tr") return rowsOf(r, depth + 1);
  return [{ type: "tableRow", content: r.children.filter((c): c is Tag => typeof c !== "string").map((c) => ({ type: "tableCell", content: blockNodes(c.children, depth + 1) })) }];
}));

/** Asana's rich text as Markdown. */
export const asanaToMarkdown = (html: string) => adfToMarkdown({ type: "doc", content: blockNodes(parseHtml(html).children, 0) });

// ---------------------------------------------------------------------------
// The API

type Json = Record<string, any>;

const HOSTS = ["app.asana.com"] as const;
/** Where Asana keeps the files (download addresses, valid for two minutes, asking for no token). */
const FILE_HOST = /^(?:[a-z0-9-]{1,63}\.)?asanausercontent\.com$|^asana-user-private-[a-z0-9-]{1,40}\.s3(?:[.-][a-z0-9-]{1,30})?\.amazonaws\.com$/;
const GID = /^\d{1,30}$/;
/** Requests under way at once (Asana allows 50). */
const AT_ONCE = 8;

const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const gids = (v: unknown) => list(v).map((x) => text(x.gid)).filter(Boolean);

function connect(c: Credentials) {
  const token = (c.token ?? "").trim();
  if (!/^[\x21-\x7e]+$/.test(token)) throw new HttpError(400, "{tool} refused the connection: check the token", { tool: "Asana" });
  const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
  const get = async (path: string, params: Record<string, string> = {}) =>
    (await answerJson("Asana", () => patiently(() => toolFetch(HOSTS, `https://app.asana.com/api/1.0${path}?${new URLSearchParams(params)}`, { headers })))) as Json;
  return {
    one: async (path: string, fields: string): Promise<Json> => (await get(path, { opt_fields: fields })).data ?? {},
    /** Every page of a list, `max` items at most. */
    async all(path: string, params: Record<string, string>, max = MAX_MIGRATION_TASKS + 1): Promise<Json[]> {
      const out: Json[] = [];
      let offset = "";
      do {
        const page = await get(path, { limit: "100", ...params, ...(offset ? { offset } : {}) });
        out.push(...list(page.data));
        const next = text(page.next_page?.offset);
        offset = next === offset ? "" : next;
      } while (offset && out.length < max);
      return out;
    },
  };
}
type Client = ReturnType<typeof connect>;

/** Runs `work` on each item, a few at a time; the first failure stops the rest. */
async function eachOf<T>(items: T[], work: (item: T) => Promise<void>) {
  let next = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length && !failed) {
      await work(items[next++]).catch((err) => {
        failed = true;
        throw err;
      });
    }
  }));
}

const TASK_FIELDS = [
  "name", "html_notes", "completed", "assignee.name", "due_on", "due_at", "start_on", "created_at", "tags.name", "num_subtasks", "resource_subtype", "is_rendered_as_separator",
  "memberships.project", "memberships.section.name", "dependencies", "dependents", "custom_type.name",
  ...["name", "type", "representation_type", "format", "enabled", "enum_options.name", "enum_value.name", "multi_enum_values.name", "number_value", "text_value", "date_value", "people_value.name", "display_value"]
    .map((f) => `custom_fields.${f}`),
].join(",");

const ESTIMATE_NAMES = ["estimated time", "temps estime", "duree estimee", "tiempo estimado", "tempo estimado", "geschatzte zeit", "tempo stimato"];

/** A custom field's value; undefined when it has none. */
function customValue(f: Json): SourceValue | undefined {
  switch (text(f.representation_type) || text(f.type)) {
    case "enum": return text(f.enum_value?.name) || undefined;
    case "multi_enum": {
      const names = list(f.multi_enum_values).map((o) => text(o.name)).filter(Boolean);
      return names.length ? names : undefined;
    }
    case "number": return typeof f.number_value !== "number" ? undefined : f.format === "percentage" ? text(f.display_value) || f.number_value : f.number_value;
    case "date": return day(f.date_value?.date) ?? undefined;
    case "people": return list(f.people_value).map((p) => text(p.name)).filter(Boolean).join(", ") || undefined;
    default: return (text(f.display_value) || text(f.text_value)).slice(0, 20_000) || undefined;
  }
}

function customField(f: Json): SourceField {
  const base = { id: text(f.gid), name: text(f.name).slice(0, 80) || "?" };
  const options = unique(list(f.enum_options).map((o) => text(o.name).trim()).filter(Boolean));
  const type = text(f.representation_type) || text(f.type);
  if ((type === "enum" || type === "multi_enum") && options.length && options.length <= 50 && options.every((o) => o.length <= 100)) {
    return { ...base, type: type === "enum" ? "select" : "multiselect", options };
  }
  return { ...base, type: type === "number" && f.format !== "percentage" ? "number" : type === "date" ? "date" : "text" };
}

/** A task as the API gives it, in the project it is read from. */
export function apiItem(raw: Json, project: string, lang: Locale, defs?: Map<string, SourceField>): Item {
  const fields: Record<string, SourceValue> = {};
  let estimateMinutes: number | null = null;
  for (const f of list(raw.custom_fields)) {
    const v = f.enabled === false ? undefined : customValue(f);
    if (v === undefined || !GID.test(text(f.gid))) continue;
    if (typeof v === "number" && f.format === "duration" && ESTIMATE_NAMES.includes(norm(f.name))) estimateMinutes = v;
    else {
      fields[text(f.gid)] = v;
      if (defs && !defs.has(text(f.gid))) defs.set(text(f.gid), customField(f));
    }
  }
  const subtype = text(raw.resource_subtype);
  return {
    id: text(raw.gid),
    name: text(raw.name),
    description: asanaToMarkdown(text(raw.html_notes)),
    section: text(list(raw.memberships).find((m) => m.project?.gid === project)?.section?.name) || null,
    completed: raw.completed === true,
    type: text(raw.custom_type?.name) || (subtype === "milestone" ? tr(lang, "Milestone") : subtype === "approval" ? tr(lang, "Approval") : null),
    assignee: raw.assignee?.gid ? { id: `asana:${text(raw.assignee.gid)}`, name: text(raw.assignee.name) || "?", email: null } : null,
    dueDate: day(raw.due_on) ?? day(raw.due_at),
    startDate: day(raw.start_on),
    created: day(raw.created_at),
    tags: list(raw.tags).map((t) => text(t.name)).filter(Boolean),
    waitsFor: gids(raw.dependencies),
    blocks: gids(raw.dependents),
    comments: [],
    attachments: [],
    fields,
    estimateMinutes,
    children: [],
  };
}

/** What each task has apart: sub-tasks (read the same way), comments and files. */
async function readDetails(client: Client, tasks: { raw: Json; item: Item }[], project: string, lang: Locale, count: { left: number }) {
  let level = tasks;
  // Asana nests sub-tasks five levels deep at most.
  for (let depth = 0; level.length && depth < 10; depth++) {
    const next: typeof tasks = [];
    await eachOf(level, async ({ raw, item }) => {
      const [stories, files, children] = await Promise.all([
        client.all(`/tasks/${item.id}/stories`, { resource_subtype: "comment_added", opt_fields: "resource_subtype,created_at,created_by.name,html_text,text" }),
        client.all("/attachments", { parent: item.id, opt_fields: "name,host,size,permanent_url,view_url" }),
        Number(raw.num_subtasks) > 0 ? client.all(`/tasks/${item.id}/subtasks`, { opt_fields: TASK_FIELDS }) : [],
      ]);
      item.comments = stories.filter((s) => s.resource_subtype === "comment_added").map((s) => ({
        author: text(s.created_by?.name) || "?", date: text(s.created_at) || null, text: s.html_text ? asanaToMarkdown(text(s.html_text)) : text(s.text),
      })).filter((s) => s.text);
      item.attachments = files.map((a) => ({
        id: text(a.gid), name: (text(a.name) || "file").slice(0, 255), url: text(a.permanent_url) || text(a.view_url), size: typeof a.size === "number" ? a.size : null, upload: a.host === "asana",
      })).filter((a) => a.url || a.upload);
      count.left -= children.length;
      if (count.left < 0) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
      const read = children.filter((c) => GID.test(text(c.gid))).map((c) => ({ raw: c, item: apiItem(c, project, lang) }));
      item.children = read.map((c) => c.item);
      next.push(...read);
    });
    level = next;
  }
}

const everyItem = (items: Item[]): Item[] => items.flatMap((i) => [i, ...everyItem(i.children)]);

async function readProject(client: Client, gid: string, lang: Locale, count: { left: number }): Promise<Project> {
  if (!GID.test(gid)) throw new HttpError(400, "Unknown project: {id}", { id: gid });
  const about = await client.one(`/projects/${gid}`, "name");
  const sections = (await client.all(`/projects/${gid}/sections`, { opt_fields: "name" })).map((s) => text(s.name)).filter(Boolean);
  const raws = (await client.all(`/projects/${gid}/tasks`, { opt_fields: TASK_FIELDS }))
    .filter((r) => GID.test(text(r.gid)) && r.is_rendered_as_separator !== true);
  count.left -= raws.length;
  if (count.left < 0) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
  const defs = new Map<string, SourceField>();
  const tasks = raws.map((raw) => ({ raw, item: apiItem(raw, gid, lang, defs) }));
  await readDetails(client, tasks, gid, lang, count);
  // An empty section Asana makes by itself is not a column.
  const items = tasks.map((t) => t.item);
  const used = new Set(items.map((i) => i.section));
  return {
    id: `asana:${gid}`, name: text(about.name) || gid, fields: [...defs.values()], items,
    sections: sections.filter((s) => used.has(s) || !["untitled section", "(no section)"].includes(norm(s))),
  };
}

/** The e-mails of the people named, asked one by one (a guest may not see them). */
async function addEmails(client: Client, projects: Project[]) {
  const people = everyItem(projects.flatMap((p) => p.items)).flatMap((i) => (i.assignee ? [i.assignee] : []));
  await eachOf(unique(people.map((p) => p.id)), async (id) => {
    const user = await client.one(`/users/${id.slice("asana:".length)}`, "name,email").catch((err) => {
      if (err instanceof HttpError && err.statusCode === 429) throw err;
      return {} as Json;
    });
    for (const p of people) if (p.id === id) p.email = text(user.email).toLowerCase() || null;
  });
}

// ---------------------------------------------------------------------------
// The CSV export

const COLUMNS = {
  id: ["task id"], name: ["name", "task name"], created: ["created at", "creation date"], completed: ["completed at", "completion date"], modified: ["last modified", "last modified date"],
  section: ["section/column", "section", "column"], assignee: ["assignee"], email: ["assignee email"], start: ["start date"], due: ["due date"], tags: ["tags"],
  notes: ["notes", "description"], projects: ["projects", "project"], parent: ["parent task"], waitsFor: ["blocked by (dependencies)", "blocked by"], blocks: ["blocking (dependencies)", "blocking"],
} as const;

/** An Asana project exported as CSV; other columns are its custom fields. */
export function asanaCsv(rows: string[][], fileName: string, lang: Locale): Source {
  const [headers = [], ...lines] = rows;
  const names = headers.map((h) => norm(h));
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([k, words]) => [k, names.findIndex((n) => (words as readonly string[]).includes(n))])) as Record<keyof typeof COLUMNS, number>;
  if (at.id < 0 || at.name < 0) throw new HttpError(400, "This is not an Asana project exported as CSV");
  const cell = (l: string[], c: keyof typeof COLUMNS) => (at[c] < 0 ? "" : (l[at[c]] ?? "").trim());
  const data = lines.filter((l) => GID.test(cell(l, "id")));
  if (!data.length) throw new HttpError(400, "This is not an Asana project exported as CSV");
  const known = new Set(Object.values(at));
  const custom = headers.map((h, i) => ({ i, name: h.trim() })).filter((c) => c.name && !known.has(c.i));
  const monthFirst = usesMonthFirst(data.flatMap((l) => [cell(l, "created"), cell(l, "due"), cell(l, "start")]));
  const date = (s: string) => csvDate(s, monthFirst);

  // Parents and dependencies are written by name (several separated by commas), sometimes by id.
  const byName = new Map<string, number[]>();
  data.forEach((l, i) => byName.set(cell(l, "name"), [...(byName.get(cell(l, "name")) ?? []), i]));
  const ids = new Set(data.map((l) => cell(l, "id")));
  /** The task of this name: the closest above when several have it (a sub-task follows its parent). */
  const named = (name: string, line: number): string | null => {
    if (ids.has(name)) return name;
    const found = byName.get(name)?.filter((i) => i !== line) ?? [];
    const i = found.findLast((x) => x < line) ?? found[0];
    return i === undefined ? null : cell(data[i], "id");
  };
  const severalNamed = (s: string, line: number): string[] => {
    if (!s) return [];
    const whole = named(s, line);
    return whole ? [whole] : s.split(/[,\n]/).map((x) => named(x.trim(), line)).filter((x): x is string => Boolean(x));
  };

  const items = new Map<string, Item>();
  const parents = new Map<string, string>();
  data.forEach((l, line) => {
    const email = cell(l, "email").toLowerCase();
    const who = cell(l, "assignee") || email;
    const id = cell(l, "id");
    const fields: Record<string, SourceValue> = {};
    for (const c of custom) if ((l[c.i] ?? "").trim()) fields[`csv${c.i}`] = l[c.i].trim();
    const parent = cell(l, "parent") ? named(cell(l, "parent"), line) : null;
    if (parent) parents.set(id, parent);
    items.set(id, {
      id, name: cell(l, "name"), description: cell(l, "notes"), section: cell(l, "section") || null, completed: Boolean(cell(l, "completed")), type: null,
      assignee: who ? { id: `asana:${email || norm(who)}`, name: who, email: email || null } : null,
      dueDate: date(cell(l, "due")), startDate: date(cell(l, "start")), created: date(cell(l, "created")),
      tags: cell(l, "tags").split(",").map((t) => t.trim()).filter(Boolean), waitsFor: severalNamed(cell(l, "waitsFor"), line), blocks: severalNamed(cell(l, "blocks"), line),
      comments: [], attachments: [], fields, estimateMinutes: null, children: [],
    });
  });
  // A sub-task with a section is a task of the project too; one whose parents lead back to itself stays a task.
  const rooted = (id: string) => {
    const seen = new Set<string>();
    for (let p: string | undefined = id; p; p = parents.get(p)) {
      if (seen.has(p)) return false;
      seen.add(p);
    }
    return true;
  };
  const top: Item[] = [];
  for (const i of items.values()) {
    const parent = rooted(i.id) ? parents.get(i.id) : undefined;
    if (parent) items.get(parent)!.children.push(i);
    if (!parent || i.section) top.push(i);
  }
  // The project's name: the one most tasks are in (a task may be in several), else the file's.
  const count = new Map<string, number>();
  for (const l of data) for (const p of unique(cell(l, "projects").split(",").map((x) => x.trim()).filter(Boolean))) count.set(p, (count.get(p) ?? 0) + 1);
  const file = fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "").replace(/_/g, " ").trim();
  const name = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? (file || "Asana");
  const fields = custom.map((c): SourceField => ({ id: `csv${c.i}`, name: c.name.slice(0, 80), ...inferType(data.map((l) => l[c.i] ?? "")) }));
  return asanaSource([{ id: `asana:name:${norm(name)}`, name, sections: [], fields, items: top }], lang);
}

// ---------------------------------------------------------------------------

export const asana: Importer = {
  id: "asana",
  name: "Asana",
  file: {
    extensions: [".csv"],
    help: "In Asana, open the project's menu, then Export › CSV. Comments and attachments are not in the file; the connection brings them.",
    read: (buf, name, lang) => asanaCsv(csvRows(fileText(buf)), name, lang),
  },
  api: {
    credentials: [{ id: "token", label: "Token", secret: true }],
    help: "Create a personal access token in Asana's developer console (app.asana.com/0/my-apps). Reading takes time: Asana limits the number of requests per minute.",
    async projects(c) {
      const client = connect(c);
      const workspaces = await client.all("/workspaces", { opt_fields: "name" }, 100);
      const out: { id: string; name: string }[] = [];
      for (const w of workspaces) {
        const projects = await client.all("/projects", { workspace: text(w.gid), archived: "false", opt_fields: "name" }, 500);
        out.push(...projects.map((p) => ({ id: text(p.gid), name: workspaces.length > 1 ? `${text(p.name)} (${text(w.name)})` : text(p.name) })));
        if (out.length >= 500) break;
      }
      return out;
    },
    async read(c, ids, lang) {
      const client = connect(c);
      const count = { left: MAX_MIGRATION_TASKS };
      const projects: Project[] = [];
      for (const id of ids) projects.push(await readProject(client, id, lang, count));
      await addEmails(client, projects);
      return asanaSource(projects, lang);
    },
    async download(c, a, maxBytes) {
      if (!a.upload || !GID.test(a.id ?? "")) return null;
      // The address of the file is only valid for two minutes: asked for now.
      const url = text((await connect(c).one(`/attachments/${a.id}`, "download_url")).download_url);
      const host = URL.canParse(url) ? new URL(url).hostname : "";
      return FILE_HOST.test(host) ? answerFile(() => toolFetch([host], url), maxBytes) : null;
    },
  },
};
