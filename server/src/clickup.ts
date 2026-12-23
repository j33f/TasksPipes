/**
 * ClickUp as a source of migrations: the workspace's task export (CSV), or its API with a personal token. Each list is
 * a project and its statuses the columns. Sub-tasks, nested ones too, become sub-tasks of the task they are under,
 * after its checklists; the task receives what they hold besides a title, their estimates and their tracked time
 * included. Tasks are known by their id, the same in the export and the API.
 */
import { config } from "./config.js";
import { HttpError } from "./errors.js";
import { tr, type Locale } from "./i18n.js";
import { markdownUrl } from "./jira-text.js";
import { answerFile, answerJson, eachOf, fileText, patiently, toolFetch, type Credentials, type Importer } from "./migrate-http.js";
import {
  MAX_MIGRATION_TASKS, guessStatus, inferType, priorityOf,
  type ProjectRef, type Source, type SourceAttachment, type SourceComment, type SourceField, type SourcePerson, type SourceProject, type SourceStatus,
  type SourceTask, type SourceTime, type SourceValue,
} from "./migrate.js";
import { POINT_NAMES, asNumber, partText, unique } from "./migrate-values.js";
import { csvRows, norm } from "./pipe-io.js";
import type { Status } from "./pipeTypes.js";
import { localDay } from "./time.js";

type Json = Record<string, any>;

interface Item {
  id: string;
  parent: string | null;
  name: string;
  description: string;
  status: string;
  type: string | null;
  assignees: SourcePerson[];
  dueDate: string | null;
  startDate: string | null;
  priority: number | null;
  points: number | null;
  tags: string[];
  checklist: { text: string; done: boolean }[];
  waitsFor: string[];
  blocks: string[];
  related: string[];
  comments: SourceComment[];
  attachments: SourceAttachment[];
  fields: Record<string, SourceValue>;
  estimateMinutes: number | null;
  /** Tracked time; `key` tells an entry given twice. */
  time: (Omit<SourceTime, "person"> & { person: SourcePerson | null; key?: string })[];
}

interface Project {
  id: string;
  name: string;
  /** What tells it from another list of the same name. */
  within: string;
  statuses: SourceStatus[];
  fields: SourceField[];
  items: Item[];
}

const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
const http = (url: string) => /^https?:\/\//i.test(url);
/** The day of a date in milliseconds. A date without a time is at 4 a.m. where the person is. */
const day = (v: unknown): string | null => {
  const ms = Number(v);
  return text(v) && Number.isFinite(ms) && ms > 0 && ms < 4e12 ? localDay(new Date(ms), config.timezone) : null;
};
const minutes = (v: unknown): number | null => {
  const ms = Number(v);
  return text(v) && Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.round(ms / 60_000)) : null;
};

// ---------------------------------------------------------------------------
// Tasks

const taskId = (id: string) => `clickup:${id}`;
/** Lines a task holds here; the sub-tasks past them become tasks related to it. */
const MAX_LINES = 200;

/** The sub-tasks under a task, each with the names above it. */
function descendants(id: string, children: Map<string, Item[]>, above = "", seen = new Set([id])): { item: Item; path: string }[] {
  return (children.get(id) ?? []).flatMap((c) => {
    if (seen.has(c.id)) return [];
    seen.add(c.id);
    const path = above ? `${above} › ${c.name}` : c.name;
    return [{ item: c, path }, ...descendants(c.id, children, path, seen)];
  });
}

/** The top tasks of a list: those without a parent in it, and one of each ring of parents (a damaged file). */
function topItems(items: Item[]): Item[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  const reached = new Set<string>();
  const top: Item[] = [];
  const climb = (i: Item) => {
    const seen = new Set<string>();
    while (i.parent && byId.has(i.parent) && !seen.has(i.id) && !reached.has(i.id)) {
      seen.add(i.id);
      i = byId.get(i.parent)!;
    }
    for (const id of seen) reached.add(id);
    if (!reached.has(i.id) || seen.has(i.id)) {
      reached.add(i.id);
      return i;
    }
    return null;
  };
  for (const i of items) {
    const found = climb(i);
    if (found) top.push(found);
  }
  return top;
}

/** A sub-task's line: its name, who had it and when it was due. */
function subtaskText({ item, path }: { item: Item; path: string }): string {
  const more = [...item.assignees.map((a) => a.name), item.dueDate].filter(Boolean).join(", ");
  return `${path.slice(0, 400)}${more ? ` (${more.slice(0, 95)})` : ""}`;
}

/** Lists read from ClickUp, by the API or a file, as a Source. */
export function clickupSource(projects: Project[], lang: Locale): Source {
  const people = new Map<string, SourcePerson>();
  // The task that now stands for each sub-task, in any of the lists.
  const standsFor = new Map<string, string>();
  const over = (p: Project, name: string) => {
    const s = p.statuses.find((x) => norm(x.name) === norm(name));
    return ["done", "abandoned"].includes(s?.status ?? guessStatus(name));
  };
  const folded = projects.map((p) => {
    const children = Map.groupBy(p.items.filter((i) => i.parent), (i) => i.parent!);
    return topItems(p.items).map((i) => {
      const all = descendants(i.id, children);
      const room = Math.max(0, MAX_LINES - i.checklist.length);
      const kept = all.slice(0, room);
      for (const c of kept) standsFor.set(c.item.id, i.id);
      return { item: i, kept, rest: all.slice(room) };
    });
  });

  const out = projects.map((p, n): SourceProject => {
    const typed = p.items.some((i) => i.type);
    // A number field named "Story points" gives the points, unless ClickUp's own are used.
    const pointField = p.items.some((i) => i.points !== null) ? undefined
      : p.fields.find((f) => ["points", ...POINT_NAMES].includes(norm(f.name)) && p.items.every((i) => i.fields[f.id] === undefined || asNumber(i.fields[f.id]) !== null));
    const task = (i: Item, name: string, kept: { item: Item; path: string }[], parent: string | null): SourceTask => {
      const all = [{ item: i, path: "" }, ...kept];
      const links = (pick: (x: Item) => string[]) => unique(all.flatMap((c) => pick(c.item)).map((id) => standsFor.get(id) ?? id)).filter((id) => id !== i.id).map(taskId);
      const lines = [
        ...i.checklist,
        ...kept.map((c) => ({ text: subtaskText(c), done: over(p, c.item.status) })),
        ...kept.flatMap((c) => c.item.checklist.map((l) => ({ text: `${c.path} › ${l.text}`, done: l.done }))),
      ].map((l) => ({ text: l.text.slice(0, 500), done: l.done }));
      const fields: Record<string, SourceValue> = { ...i.fields };
      if (pointField) delete fields[pointField.id];
      if (i.assignees.length > 1) fields["clickup-others"] = i.assignees.slice(1).map((a) => a.name).join(", ");
      const estimate = all.reduce((sum, c) => sum + (c.item.estimateMinutes ?? 0), 0);
      const time = new Map<string, SourceTime>();
      for (const [at, e] of all.flatMap((c) => c.item.time).entries()) {
        if (e.person) people.set(e.person.id, e.person);
        time.set(e.key ?? `n${at}`, { person: e.person?.id ?? null, date: e.date, minutes: e.minutes });
      }
      if (i.assignees[0]) people.set(i.assignees[0].id, i.assignees[0]);
      return {
        id: taskId(i.id),
        title: name,
        description: [
          i.description,
          ...kept.filter((c) => c.item.description).map((c) => partText(c.path, c.item.description)),
          lines.slice(MAX_LINES).map((l) => `- [${l.done ? "x" : " "}] ${l.text.replace(/\s+/g, " ")}`).join("\n"),
        ].filter(Boolean).join("\n\n"),
        status: i.status,
        assignee: i.assignees[0]?.id ?? null,
        dueDate: i.dueDate,
        startDate: i.startDate,
        priority: i.priority,
        points: pointField && i.fields[pointField.id] !== undefined ? asNumber(i.fields[pointField.id]) : i.points,
        labels: unique(i.tags),
        items: lines.slice(0, MAX_LINES),
        comments: all.flatMap((c) => c.item.comments.map((x) => (c.path ? { ...x, text: partText(c.path, x.text) } : x)))
          .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "")),
        attachments: all.flatMap((c) => c.item.attachments),
        fields,
        ...(typed ? { type: i.type ?? tr(lang, "Task") } : {}),
        estimateMinutes: estimate || null,
        time: [...time.values()],
        waitsFor: links((x) => x.waitsFor),
        blocks: links((x) => x.blocks),
        // A sub-task whose parent is in another list is a task related to it.
        related: unique([...links((x) => x.related), ...[parent, i.parent].filter((x): x is string => Boolean(x)).map((x) => taskId(standsFor.get(x) ?? x))]).filter((x) => x !== taskId(i.id)),
      };
    };
    const tasks = folded[n].flatMap(({ item, kept, rest }) => [task(item, item.name, kept, null), ...rest.map((c) => task(c.item, c.path, [], item.id))]);
    const statuses = [...p.statuses];
    for (const t of tasks) if (!statuses.some((s) => norm(s.name) === norm(t.status))) statuses.push({ name: t.status, status: guessStatus(t.status) });
    const fields: SourceField[] = [
      { id: "clickup-id", name: "ID", type: "text" },
      { id: "clickup-others", name: tr(lang, "Other assignees"), type: "text" },
      ...p.fields,
      { id: "clickup-created", name: tr(lang, "Created in ClickUp"), type: "date" },
    ];
    // ClickUp names a first list "List": such names, and those several lists have, say where the list is.
    const same = projects.filter((x) => norm(x.name) === norm(p.name)).length > 1 || norm(p.name) === "list";
    return { id: p.id, name: same && p.within ? `${p.within} › ${p.name}` : p.name, statuses, fields: fields.filter((f) => tasks.some((t) => t.fields[f.id] !== undefined)), tasks };
  });
  return { people: [...people.values()], projects: out };
}

// ---------------------------------------------------------------------------
// Comments: runs of text whose line breaks carry the kind of the line they end

interface Line {
  kind: "text" | "item" | "code" | "quote";
  text: string;
}

function inline(part: Json): string {
  const a: Json = part.attributes ?? {};
  const s = text(part.text);
  const url = text(a.link) || text(part.image?.url) || text(part.attachment?.url) || text(part.bookmark?.url);
  if (http(url)) return `[${(s.trim() || url).replace(/[[\]\n]/g, " ")}](${markdownUrl(url)})`;
  const core = s.trim();
  if (!core) return s;
  let marked = core;
  if (a.code) marked = `\`${core}\``;
  else {
    if (a.strike) marked = `~~${marked}~~`;
    if (a.italic) marked = `_${marked}_`;
    if (a.bold) marked = `**${marked}**`;
  }
  // The marks hold no space at their ends.
  return s.slice(0, s.indexOf(core)) + marked + s.slice(s.indexOf(core) + core.length);
}

/** A comment as the API gives it, as Markdown. */
export function commentMarkdown(comment: Json): string {
  const parts = list(comment.comment);
  if (!parts.length) return text(comment.comment_text).trim();
  const lines: Line[] = [];
  let current = "";
  let raw = "";
  let number = 0;
  const end = (a: Json) => {
    const kind = text(a.list?.list ?? a.list);
    const indent = "  ".repeat(Math.min(6, Math.max(0, Number(a.indent) || 0)));
    number = kind === "ordered" ? number + 1 : 0;
    if (a["code-block"]) lines.push({ kind: "code", text: raw });
    else if (kind === "ordered") lines.push({ kind: "item", text: `${indent}${number}. ${current}` });
    else if (kind === "checked" || kind === "unchecked") lines.push({ kind: "item", text: `${indent}- [${kind === "checked" ? "x" : " "}] ${current}` });
    else if (kind) lines.push({ kind: "item", text: `${indent}- ${current}` });
    else if (a.blockquote) lines.push({ kind: "quote", text: `> ${current}` });
    else lines.push({ kind: "text", text: current });
    current = raw = "";
  };
  for (const part of parts) {
    // Only a text holds line breaks; a mention, an emoji or a file is one piece.
    const pieces = part.type ? [text(part.text)] : text(part.text).split("\n");
    pieces.forEach((piece, i) => {
      if (i) end(part.attributes ?? {});
      if (piece || part.type) {
        current += inline({ ...part, text: piece });
        raw += piece;
      }
    });
  }
  if (current) end({});
  let out = "";
  lines.forEach((l, i) => {
    const before = lines[i - 1]?.kind;
    if (i) out += before !== l.kind ? "\n\n" : l.kind === "text" && l.text && lines[i - 1].text ? "  \n" : "\n";
    if (l.kind === "code" && before !== "code") out += "```\n";
    out += l.text;
    if (l.kind === "code" && lines[i + 1]?.kind !== "code") out += "\n```";
  });
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

// ---------------------------------------------------------------------------
// The API

const HOSTS = ["api.clickup.com"] as const;
/** Where ClickUp keeps the files; they are asked for without the token. */
const FILE_HOST = /^(?:[a-z0-9-]{1,63}\.){0,2}clickup-attachments\.com$|^attachments(?:-public)?\.clickup\.com$/;
const LIST_ID = /^\d{1,30}$/;
const TASK_ID = /^[A-Za-z0-9_-]{1,40}$/;
const PAGE = 100;
const COMMENTS = 25;

function connect(c: Credentials) {
  const token = (c.token ?? "").trim();
  if (!/^[\x21-\x7e]+$/.test(token)) throw new HttpError(400, "{tool} refused the connection: check the token", { tool: "ClickUp" });
  const headers = { authorization: token, accept: "application/json" };
  return async (path: string, params: Record<string, string> = {}): Promise<Json> => {
    const query = new URLSearchParams(params).toString();
    return ((await answerJson("ClickUp", () => patiently(() => toolFetch(HOSTS, `https://api.clickup.com/api/v2${path}${query ? `?${query}` : ""}`, { headers })))) ?? {}) as Json;
  };
}
type Get = ReturnType<typeof connect>;

/** What an answer the migration can do without gives instead: only being asked to slow down stops everything. */
const without = <T>(value: T) => (err: unknown): T => {
  if (err instanceof HttpError && err.statusCode !== 429) return value;
  throw err;
};

const person = (u: Json | undefined): SourcePerson | null =>
  text(u?.id) ? { id: `clickup:${text(u!.id)}`, name: text(u!.username) || text(u!.email) || "?", email: text(u!.email).toLowerCase() || null } : null;

const optionsOf = (f: Json) => list(f.type_config?.options).map((o) => ({ id: text(o.id), index: text(o.orderindex), name: (text(o.name) || text(o.label)).trim() }));

/** A custom field's value; undefined when it has none, or none that can be written. */
export function customValue(f: Json): SourceValue | undefined {
  const v = f.value;
  if (v === null || v === undefined || v === "") return undefined;
  const named = (x: unknown) => optionsOf(f).find((o) => o.id && o.id === text(x)) ?? optionsOf(f).find((o) => o.index && o.index === text(x));
  switch (text(f.type)) {
    case "drop_down": return named(v)?.name || undefined;
    case "labels": {
      const names = (Array.isArray(v) ? v : [v]).map((x) => named(x)?.name ?? "").filter(Boolean);
      return names.length ? names : undefined;
    }
    case "date": return day(v) ?? undefined;
    case "checkbox": return v === true || v === "true" ? true : undefined;
    case "number": case "currency": case "emoji": case "formula": {
      const n = typeof v === "object" ? NaN : Number(v);
      return Number.isFinite(n) ? n : text(v) || undefined;
    }
    case "automatic_progress": case "manual_progress": {
      const n = Number(v.percent_completed ?? v.percent_complete ?? v.current);
      return Number.isFinite(n) ? `${Math.round(n)} %` : undefined;
    }
    case "location": return text(v.formatted_address) || undefined;
    default: {
      // People, tasks and files are lists of objects; anything else without a text is left out.
      if (Array.isArray(v)) return list(v).map((x) => text(x.username) || text(x.name) || text(x.title) || text(x.email)).filter(Boolean).join(", ") || undefined;
      return text(v).slice(0, 20_000) || undefined;
    }
  }
}

function customField(f: Json): SourceField {
  const base = { id: text(f.id), name: text(f.name).slice(0, 80) || "?" };
  const kind = text(f.type);
  const options = unique(optionsOf(f).map((o) => o.name).filter(Boolean));
  if ((kind === "drop_down" || kind === "labels") && options.length && options.length <= 50 && options.every((o) => o.length <= 100)) {
    return { ...base, type: kind === "labels" ? "multiselect" : "select", options };
  }
  const types: Record<string, SourceField["type"]> = {
    number: "number", currency: "number", emoji: "number", formula: "number", date: "date", checkbox: "checkbox", url: "url", email: "email", phone: "phone",
  };
  return { ...base, type: kind === "text" ? "textarea" : types[kind] ?? "text" };
}

/** The lines of a task's checklists, under their list's name when it has several. */
function checklistLines(checklists: Json[]): Item["checklist"] {
  const lines = (items: unknown, above: string): Item["checklist"] => list(items).flatMap((i) => {
    const name = `${above}${text(i.name)}`;
    return [...(text(i.name).trim() ? [{ text: name, done: i.resolved === true }] : []), ...lines(i.children, `${name} › `)];
  });
  return checklists.flatMap((c) => lines(c.items, checklists.length > 1 && text(c.name) ? `${text(c.name)} › ` : ""));
}

/** A task as the API gives it. */
export function apiItem(raw: Json, types: Map<string, string>, defs?: Map<string, SourceField>): Item {
  const id = text(raw.id);
  const fields: Record<string, SourceValue> = {};
  if (text(raw.custom_id)) fields["clickup-id"] = text(raw.custom_id);
  for (const f of list(raw.custom_fields)) {
    const v = customValue(f);
    if (v === undefined || !text(f.id)) continue;
    fields[text(f.id)] = v;
    if (defs && !defs.has(text(f.id))) defs.set(text(f.id), customField(f));
  }
  const created = day(raw.date_created);
  if (created) fields["clickup-created"] = created;
  const links = list(raw.dependencies);
  const kind = text(raw.custom_item_id);
  return {
    id,
    parent: text(raw.parent) || null,
    name: text(raw.name),
    description: (text(raw.markdown_description) || text(raw.text_content) || text(raw.description)).trim(),
    status: text(raw.status?.status) || "?",
    type: kind && kind !== "0" ? types.get(kind) ?? null : null,
    assignees: [...list(raw.assignees).map(person), ...list(raw.group_assignees).map((g) => (text(g.id) ? { id: `clickup:group:${text(g.id)}`, name: text(g.name) || "?", email: null } : null))]
      .filter((p) => p !== null),
    dueDate: day(raw.due_date),
    startDate: day(raw.start_date),
    priority: priorityOf(text(raw.priority?.id) || text(raw.priority?.priority)),
    points: typeof raw.points === "number" ? raw.points : null,
    tags: list(raw.tags).map((t) => text(t.name)).filter(Boolean),
    checklist: checklistLines(list(raw.checklists)),
    waitsFor: links.filter((d) => text(d.task_id) === id).map((d) => text(d.depends_on)).filter(Boolean),
    blocks: links.filter((d) => text(d.depends_on) === id).map((d) => text(d.task_id)).filter(Boolean),
    related: list(raw.linked_tasks).flatMap((l) => [text(l.task_id), text(l.link_id)]).filter((x) => x && x !== id),
    comments: [],
    attachments: [],
    fields,
    estimateMinutes: minutes(raw.time_estimate),
    time: [],
  };
}

/** Every comment of a task, each followed by its replies. */
async function commentsOf(get: Get, id: string): Promise<SourceComment[]> {
  const out: SourceComment[] = [];
  const add = (c: Json) => {
    const markdown = commentMarkdown(c);
    const ms = Number(c.date);
    if (markdown) out.push({ author: text(c.user?.username) || text(c.user?.email) || "?", date: ms > 0 && ms < 4e12 ? new Date(ms).toISOString() : null, text: markdown });
  };
  const seen = new Set<string>();
  let params: Record<string, string> = {};
  for (;;) {
    const page = list((await get(`/task/${id}/comment`, params)).comments).filter((c) => !seen.has(text(c.id)));
    for (const c of page) {
      seen.add(text(c.id));
      add(c);
      if (Number(c.reply_count) > 0 && LIST_ID.test(text(c.id))) for (const r of list((await get(`/comment/${text(c.id)}/reply`)).comments)) add(r);
    }
    const last = page.at(-1);
    if (!last || page.length < COMMENTS - 1 || !text(last.date)) return out;
    params = { start: text(last.date), start_id: text(last.id) };
  }
}

/** The time tracked on a task, by person and day; its total alone when ClickUp does not detail it. */
async function timeOf(get: Get, raw: Json): Promise<Item["time"]> {
  const total = minutes(raw.time_spent);
  if (!total) return [];
  const entries = list((await get(`/task/${text(raw.id)}/time`).catch(without({} as Json))).data).flatMap((u) => list(u.intervals).flatMap((i) => {
    const spent = minutes(i.time);
    return spent ? [{ key: text(i.id) || undefined, person: person(u.user), date: day(i.start) ?? day(i.date_added), minutes: spent }] : [];
  }));
  return entries.length ? entries : [{ person: null, date: null, minutes: total }];
}

async function readList(get: Get, id: string, types: (team: string) => Promise<Map<string, string>>, count: { left: number }): Promise<Project> {
  if (!LIST_ID.test(id)) throw new HttpError(400, "Unknown project: {id}", { id });
  const about = await get(`/list/${id}`);
  const raws = new Map<string, Json>();
  for (let page = 0; ; page++) {
    const answer = await get(`/list/${id}/task`, { page: String(page), subtasks: "true", include_closed: "true", include_markdown_description: "true" });
    const tasks = list(answer.tasks);
    const known = raws.size;
    for (const t of tasks) if (TASK_ID.test(text(t.id))) raws.set(text(t.id), t);
    if (raws.size > count.left) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
    if (answer.last_page === true || raws.size === known || (answer.last_page === undefined && tasks.length < PAGE)) break;
  }
  count.left -= raws.size;
  const all = [...raws.values()];
  const names = all.some((r) => Number(r.custom_item_id) > 0) ? await types(text(all[0].team_id)) : new Map<string, string>();
  const defs = new Map<string, SourceField>();
  const read = all.map((raw) => ({ raw, item: apiItem(raw, names, defs) }));
  await eachOf(read, async ({ raw, item }) => {
    // The files of a task are only told by the task itself.
    const [detail, comments, time] = await Promise.all([get(`/task/${item.id}`), commentsOf(get, item.id), timeOf(get, raw)]);
    item.comments = comments;
    item.time = time;
    item.attachments = list(detail.attachments).filter((a) => a.deleted !== true && a.is_folder !== true && http(text(a.url))).map((a) => ({
      id: text(a.id), name: (text(a.title) || "file").slice(0, 255), url: text(a.url), size: typeof a.size === "number" ? a.size : null,
      upload: URL.canParse(text(a.url)) && FILE_HOST.test(new URL(text(a.url)).hostname),
    }));
  });
  const folder = about.folder?.hidden === true ? "" : text(about.folder?.name);
  return {
    id: `clickup:${id}`, name: text(about.name) || id, within: folder || text(about.space?.name), fields: [...defs.values()], items: read.map((r) => r.item),
    statuses: list(about.statuses).sort((a, b) => Number(a.orderindex) - Number(b.orderindex)).filter((s) => text(s.status))
      .map((s) => ({ name: text(s.status), status: statusFor(text(s.status), text(s.type)) })),
  };
}

/** The generic status of a ClickUp status: its group ("open", "custom" for active, "done", "closed"), then its name. */
export function statusFor(name: string, type: string): Status {
  const guess = guessStatus(name);
  if (type === "done" || type === "closed") return guess === "abandoned" ? guess : "done";
  if (type === "open" || type === "unstarted") return ["backlog", "ready", "blocked"].includes(guess) ? guess : "backlog";
  return type === "custom" && (guess === "backlog" || guess === "done") ? "ongoing" : guess;
}

/** The lists the token reads, each with where it is; those shared with a guest too. */
async function everyList(get: Get): Promise<ProjectRef[]> {
  const found = new Map<string, string>();
  const teams = list((await get("/team")).teams);
  const add = (lists: unknown, where: string[]) => {
    for (const l of list(lists)) {
      if (LIST_ID.test(text(l.id)) && l.archived !== true && !found.has(text(l.id))) found.set(text(l.id), `${text(l.name)}${where.length ? ` (${where.join(" › ")})` : ""}`);
    }
  };
  for (const team of teams) {
    const top = teams.length > 1 ? [text(team.name)] : [];
    const id = text(team.id);
    if (!LIST_ID.test(id)) continue;
    const spaces = list((await get(`/team/${id}/space`, { archived: "false" })).spaces).filter((s) => LIST_ID.test(text(s.id)));
    const read = new Map<Json, { folders: Json[]; lists: unknown }>();
    await eachOf(spaces, async (s) => {
      const [folders, lists] = await Promise.all([get(`/space/${text(s.id)}/folder`, { archived: "false" }), get(`/space/${text(s.id)}/list`, { archived: "false" })]);
      read.set(s, { folders: list(folders.folders), lists: lists.lists });
    });
    for (const s of spaces) {
      const { folders, lists } = read.get(s)!;
      add(lists, [...top, text(s.name)]);
      for (const f of folders) add(f.lists, [...top, text(s.name), text(f.name)]);
    }
    const shared = (await get(`/team/${id}/shared`).catch(without({} as Json))).shared;
    add(shared?.lists, top);
    for (const f of list(shared?.folders)) add(f.lists, [...top, text(f.name)]);
  }
  return [...found].map(([id, name]) => ({ id, name }));
}

// ---------------------------------------------------------------------------
// The CSV export

const COLUMNS = {
  id: ["task id"], name: ["task name"], customId: ["task custom id"], type: ["task type"], content: ["task content", "task description"], status: ["status"], created: ["date created"],
  due: ["due date"], start: ["start date"], parent: ["parent id"], attachments: ["attachments"], assignees: ["assignees", "assignee"], tags: ["tags"], priority: ["priority"],
  list: ["list name"], folder: ["folder name/path", "folder name", "folder path"], space: ["space name"], estimate: ["time estimated"], checklists: ["checklists"], comments: ["comments"], spent: ["time spent"],
} as const;
/** Told again by other columns, or nothing a task keeps. */
const LEFT_OUT = ["task link", "date created text", "due date text", "start date text", "subtask ids", "time estimated text", "assigned comments", "time spent text", "rolled up time", "rolled up time text"];

/** Several values in one cell: "[a,b]", or JSON. */
function several(s: string): string[] {
  const read = json(s);
  if (Array.isArray(read)) return read.map((x) => (typeof x === "object" ? text(x?.name ?? x?.username) : text(x)).trim()).filter(Boolean);
  return s.replace(/^\[|\]$/g, "").split(",").map((x) => x.trim()).filter(Boolean);
}

function json(s: string): unknown {
  if (!/^[[{]/.test(s)) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

const first = (o: Json, names: string[]) => names.map((n) => text(o[n])).find(Boolean) ?? "";

/** Checklists: { "its name": ["line"…] }, or lists of lines or of { name, items }. */
function csvChecklists(s: string): Item["checklist"] {
  const line = (x: unknown): Json | null => {
    if (typeof x === "string") return { name: x.replace(/^\s*\[[ xX]\]\s*/, ""), resolved: /^\s*\[[xX]\]/.test(x) };
    const o = x as Json | null;
    return o && typeof o === "object" ? { name: first(o, ["name", "text", "title"]), resolved: [o.resolved, o.checked, o.done, o.completed].some((d) => d === true || d === "true"), children: o.children } : null;
  };
  const lines = (v: unknown) => (Array.isArray(v) ? v.map(line).filter(Boolean) : []);
  const read = json(s);
  if (Array.isArray(read)) {
    const grouped = list(read).filter((c) => Array.isArray(c.items));
    return checklistLines(grouped.length ? grouped.map((c) => ({ name: text(c.name), items: lines(c.items) })) : [{ items: lines(read) }]);
  }
  if (read && typeof read === "object") return checklistLines(Object.entries(read).map(([name, items]) => ({ name, items: lines(items) })));
  return s && !/^[[{]\s*[\]}]$/.test(s) ? s.split("\n").map((x) => x.trim()).filter(Boolean).map((x) => line(x)!).map((x) => ({ text: x.name, done: x.resolved })) : [];
}

function csvComments(s: string): SourceComment[] {
  const read = json(s);
  if (read === undefined) return s && s !== "[]" ? [{ author: "?", date: null, text: s }] : [];
  return (Array.isArray(read) ? read : [read]).flatMap((c: unknown) => {
    if (typeof c === "string") return c.trim() ? [{ author: "?", date: null, text: c.trim() }] : [];
    if (!c || typeof c !== "object") return [];
    const o = c as Json;
    const written = first(o, ["text", "comment_text", "comment", "content"]).trim();
    const when = first(o, ["date", "date_created", "created"]);
    const ms = /^\d+$/.test(when) ? Number(when) : Date.parse(when);
    return written ? [{ author: first(o, ["by", "user", "author", "username"]) || text(o.user?.username) || "?", date: ms > 0 && ms < 4e12 ? new Date(ms).toISOString() : null, text: written }] : [];
  });
}

const STATUS_ORDER: Status[] = ["backlog", "ready", "started", "ongoing", "blocked", "done", "abandoned"];

/** The tasks of a workspace exported as CSV, one project per list; the columns that are not ClickUp's are custom fields. */
export function clickupCsv(rows: string[][], lang: Locale): Source {
  const [headers = [], ...lines] = rows;
  const names = headers.map((h) => norm(h).replace(/_/g, " "));
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([k, words]) => [k, names.findIndex((n) => (words as readonly string[]).includes(n))])) as Record<keyof typeof COLUMNS, number>;
  const cell = (l: string[], c: keyof typeof COLUMNS) => (at[c] < 0 ? "" : (l[at[c]] ?? "").trim());
  const data = at.id < 0 || at.name < 0 ? [] : lines.filter((l) => TASK_ID.test(cell(l, "id")));
  if (!data.length) throw new HttpError(400, "This is not a ClickUp workspace's tasks exported as CSV");
  const known = new Set(Object.values(at));
  // A custom field may be followed by its kind: "Budget (currency)".
  const custom = headers.map((h, i) => ({ i, name: h.trim().replace(/ \((?:short text|text|drop down|labels|number|currency|date|checkbox|url|email|phone|users|tasks|emoji|formula|location)\)$/i, "") }))
    .filter((c) => c.name && !known.has(c.i) && !LEFT_OUT.includes(names[c.i]));
  const where = (l: string[]) => [cell(l, "space"), cell(l, "folder"), cell(l, "list")];
  const lists = Map.groupBy(data, (l) => JSON.stringify(where(l)));
  const projects = [...lists].map(([, of]): Project => {
    const [space, folder, name] = where(of[0]);
    const items = new Map<string, Item>();
    for (const l of of) {
      const fields: Record<string, SourceValue> = {};
      if (cell(l, "customId")) fields["clickup-id"] = cell(l, "customId");
      for (const c of custom) if ((l[c.i] ?? "").trim()) fields[`csv${c.i}`] = l[c.i].trim();
      const created = day(cell(l, "created"));
      if (created) fields["clickup-created"] = created;
      const type = cell(l, "type");
      const spent = minutes(cell(l, "spent"));
      const files = json(cell(l, "attachments"));
      items.set(cell(l, "id"), {
        id: cell(l, "id"), parent: TASK_ID.test(cell(l, "parent")) && cell(l, "parent") !== "null" ? cell(l, "parent") : null, name: cell(l, "name"), description: cell(l, "content"), status: cell(l, "status") || "?",
        type: type && norm(type) !== "task" ? type : null,
        assignees: several(cell(l, "assignees")).map((n) => ({ id: `clickup:${norm(n)}`, name: n, email: /^\S+@\S+$/.test(n) ? n.toLowerCase() : null })),
        dueDate: day(cell(l, "due")), startDate: day(cell(l, "start")), priority: priorityOf(cell(l, "priority")), points: null, tags: several(cell(l, "tags")),
        checklist: csvChecklists(cell(l, "checklists")), waitsFor: [], blocks: [], related: [], comments: csvComments(cell(l, "comments")),
        attachments: list(files).filter((a) => http(text(a.url))).map((a) => ({ name: (text(a.title) || "file").slice(0, 255), url: text(a.url) })),
        fields, estimateMinutes: minutes(cell(l, "estimate")), time: spent ? [{ person: null, date: null, minutes: spent }] : [],
      });
    }
    // The export does not order the statuses: from what is to come to what is over.
    const statuses = unique([...items.values()].map((i) => i.status)).map((s) => ({ name: s, status: guessStatus(s) }))
      .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status));
    return {
      id: `clickup:name:${[space, folder, name].map(norm).join("/")}`.slice(0, 300), name: name || folder || space || "ClickUp", within: ["", "hidden"].includes(norm(folder)) ? space : folder, statuses, items: [...items.values()],
      fields: custom.map((c): SourceField => ({ id: `csv${c.i}`, name: c.name.slice(0, 80), ...inferType(of.map((l) => l[c.i] ?? "")) })),
    };
  });
  return clickupSource(projects, lang);
}

// ---------------------------------------------------------------------------

export const clickup: Importer = {
  id: "clickup",
  name: "ClickUp",
  file: {
    extensions: [".csv"],
    help: "In ClickUp, open Settings › Imports / Exports › Export items, and choose the lists. Files are only linked and dependencies are missing from it; the connection brings both.",
    read: (buf, _name, lang) => clickupCsv(csvRows(fileText(buf)), lang),
  },
  api: {
    credentials: [{ id: "token", label: "Token", secret: true }],
    help: "In ClickUp, open Settings › Apps and generate your personal API token (it starts with pk_). Reading takes time: ClickUp allows 100 requests per minute on most plans, and each task needs at least two.",
    projects: (c) => everyList(connect(c)),
    async read(c, ids, lang) {
      const get = connect(c);
      const teams = new Map<string, Promise<Map<string, string>>>();
      const types = (team: string) => {
        if (!teams.has(team)) {
          teams.set(team, (LIST_ID.test(team) ? get(`/team/${team}/custom_item`).catch(without({} as Json)) : Promise.resolve({} as Json))
            .then((r) => new Map([["1", tr(lang, "Milestone")], ...list(r.custom_items).map((t): [string, string] => [text(t.id), text(t.name)])].filter(([, name]) => name) as [string, string][])));
        }
        return teams.get(team)!;
      };
      const count = { left: MAX_MIGRATION_TASKS };
      const projects: Project[] = [];
      for (const id of ids) projects.push(await readList(get, id, types, count));
      return clickupSource(projects, lang);
    },
    async download(_c, a, maxBytes) {
      const host = URL.canParse(a.url) ? new URL(a.url).hostname : "";
      if (!a.upload || !FILE_HOST.test(host)) return null;
      const file = await answerFile(() => toolFetch([host], a.url), maxBytes);
      // A page instead of the file: ClickUp asks to sign in. The task keeps the link.
      return file?.mime === "text/html" && !/\.html?$/i.test(a.name) ? null : file;
    },
  },
};
