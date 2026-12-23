/**
 * Wrike as a source of migrations: a folder, project or space exported to Excel, or its API with a permanent token. A
 * project here is a folder or project of Wrike with those inside it; sub-tasks fold into the task they are under
 * (migrate-tree.ts).
 */
import { createHash } from "node:crypto";
import { HttpError } from "./errors.js";
import { htmlToMarkdown } from "./html-text.js";
import { tr, type Locale } from "./i18n.js";
import { answerFile, answerJson, eachOf, patiently, toolFetch, wait, type Credentials, type Importer } from "./migrate-http.js";
import {
  MAX_MIGRATION_TASKS, guessStatus, inferType,
  type ProjectRef, type Source, type SourceAttachment, type SourceComment, type SourceField, type SourcePerson, type SourceStatus, type SourceValue,
} from "./migrate.js";
import { treeSource, type TreeItem, type TreeProject } from "./migrate-tree.js";
import { csvDate, unique, usesMonthFirst } from "./migrate-values.js";
import { norm } from "./pipe-io.js";
import type { FieldType, Status } from "./pipeTypes.js";
import { isDay } from "./time.js";
import { readXlsx, type Sheet } from "./xlsx.js";

type Json = Record<string, any>;

const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map(text).filter(Boolean) : []);
const day = (v: unknown) => (isDay(text(v).slice(0, 10)) ? text(v).slice(0, 10) : null);

export const wrikeSource = (projects: TreeProject[], lang: Locale): Source => treeSource(projects, { prefix: "wrike", created: tr(lang, "Created in Wrike") }, lang);

const FOLDER = "wrike-folder";

/** The generic status of one of Wrike's: its group, an active one being told by its name. */
export function statusFor(name: string, group: string): Status {
  if (/^completed$/i.test(group)) return "done";
  if (/^cancell?ed$/i.test(group)) return "abandoned";
  if (/^deferred$/i.test(group)) return "blocked";
  const guess = guessStatus(name);
  return /^active$/i.test(group) && (guess === "done" || guess === "abandoned" || norm(name) === "active") ? "ongoing" : guess;
}

/** "Normal", which every task has unless told otherwise, is no priority. */
const priorityFor = (importance: string) => ({ high: 2, low: 4 })[norm(importance)] ?? null;

/** The field for the folder a task is in, when the project holds several. */
function folderField(items: TreeItem[], lang: Locale): SourceField[] {
  const names = unique(items.map((i) => i.fields[FOLDER]).filter((v): v is string => typeof v === "string"));
  const field = { id: FOLDER, name: tr(lang, "Folder") };
  return !names.length ? [] : names.length <= 50 && names.every((n) => n.length <= 100) ? [{ ...field, type: "select", options: names }] : [{ ...field, type: "text" }];
}

// ---------------------------------------------------------------------------
// The API

/** An account is in one of Wrike's data centers, each with its own address. */
const HOSTS = ["www.wrike.com", "app-eu.wrike.com", "app-us2.wrike.com", "app-ap.wrike.com"] as const;
const ID = /^[A-Za-z0-9_-]{4,64}$/;
/** 400 requests per minute are allowed. */
const PACE_MS = 160;
const AT_ONCE = 4;

/** The address of each connection's account, found once per use of it. */
const hostOf = new WeakMap<Credentials, Promise<string>>();

const headersOf = (c: Credentials) => {
  const token = (c.token ?? "").trim();
  if (!/^[\x21-\x7e]+$/.test(token)) throw new HttpError(400, "{tool} refused the connection: check the token", { tool: "Wrike" });
  return { authorization: `Bearer ${token}` };
};

async function findHost(c: Credentials): Promise<string> {
  const headers = headersOf(c);
  let answered = false;
  for (const host of HOSTS) {
    const res = await patiently(() => toolFetch(HOSTS, `https://${host}/api/v4/contacts?me=true`, { headers })).catch(() => null);
    const body = res?.ok ? ((await res.json().catch(() => null)) as Json | null) : null;
    if (list(body?.data).length) return host;
    // The other data centers refuse the token.
    answered ||= res !== null && [401, 403].includes(res.status);
  }
  if (!answered) throw new HttpError(502, "{tool} did not answer", { tool: "Wrike" });
  throw new HttpError(400, "{tool} refused the connection: check the token", { tool: "Wrike" });
}

function hostFor(c: Credentials): Promise<string> {
  let host = hostOf.get(c);
  if (!host) {
    host = findHost(c);
    hostOf.set(c, host);
    // A failure is not kept: the next request looks again.
    host.catch(() => hostOf.delete(c));
  }
  return host;
}

/** Reads the API, requests being spaced out to stay within what Wrike allows. */
function reader(c: Credentials) {
  let next = 0;
  const answer = async (path: string, params: Record<string, string> = {}): Promise<Json> => {
    const host = await hostFor(c);
    const query = new URLSearchParams(params).toString();
    return ((await answerJson("Wrike", () => patiently(async () => {
      const at = Math.max(Date.now(), next);
      next = at + PACE_MS;
      if (at > Date.now()) await wait(at - Date.now());
      return toolFetch(HOSTS, `https://${host}/api/v4${path}${query ? `?${query}` : ""}`, { headers: headersOf(c) });
    }))) ?? {}) as Json;
  };
  return {
    get: async (path: string, params?: Record<string, string>) => list((await answer(path, params)).data),
    /** Every page, up to more than `max` lines. */
    async all(path: string, params: Record<string, string>, max = Infinity) {
      const out: Json[] = [];
      let token = "";
      do {
        const page = await answer(path, { ...params, pageSize: "1000", ...(token ? { nextPageToken: token } : {}) });
        out.push(...list(page.data));
        token = text(page.nextPageToken);
      } while (token && out.length <= max);
      return out;
    },
  };
}
type Reader = ReturnType<typeof reader>;

/** The folders, projects and spaces of the account, with the path to each. */
interface Tree {
  byId: Map<string, Json>;
  parents: Map<string, string>;
}

async function readTree(api: Reader): Promise<Tree> {
  const byId = new Map((await api.get("/folders")).filter((f) => f.scope === "WsFolder" && ID.test(text(f.id))).map((f) => [text(f.id), f]));
  const parents = new Map<string, string>();
  for (const f of byId.values()) for (const child of ids(f.childIds)) if (byId.has(child) && !parents.has(child)) parents.set(child, text(f.id));
  return { byId, parents };
}

/** The names from the top (or from under `from`) to a folder. */
function pathOf(tree: Tree, id: string, from?: string): string {
  const names: string[] = [];
  const seen = new Set<string>();
  for (let at: string | undefined = id; at && at !== from && !seen.has(at); at = tree.parents.get(at)) {
    seen.add(at);
    names.unshift(text(tree.byId.get(at)?.title));
  }
  return names.join(" › ");
}

/** A folder and those inside it, but those of `others` (chosen too: their tasks go there). */
function inside(tree: Tree, id: string, others: Set<string>, seen = new Set<string>()): Set<string> {
  seen.add(id);
  for (const child of ids(tree.byId.get(id)?.childIds)) if (!seen.has(child) && !others.has(child)) inside(tree, child, others, seen);
  return seen;
}

const FIELD_TYPES: Record<string, FieldType> = {
  Numeric: "number", Currency: "number", Percentage: "number", CalculatedNumeric: "number", Date: "date", CalculatedDate: "date", Checkbox: "checkbox", DropDown: "select", Multiple: "multiselect",
};

/** A custom field of Wrike, as a field here; lists of more than 50 choices are text. */
function customField(f: Json): SourceField {
  const options = unique([...list(f.settings?.options).map((o) => text(o.value)), ...ids(f.settings?.values)].filter(Boolean));
  const type = FIELD_TYPES[text(f.type)] ?? "text";
  const field = { id: `wrike-cf-${text(f.id)}`, name: text(f.title).slice(0, 80) || "?" };
  if (type !== "select" && type !== "multiselect") return { ...field, type };
  return options.length && options.length <= 50 && options.every((o) => o.length <= 100) ? { ...field, type, options } : { ...field, type: "text" };
}

/** The value of a custom field, always given as a text. */
export function customValue(value: string, type: string, field: SourceField, people: Map<string, SourcePerson>): SourceValue | null {
  const v = value.trim();
  if (!v) return null;
  if (type === "Checkbox") return /^true$/i.test(v);
  if (type === "Contacts") return unique(v.split(",").map((id) => people.get(id.trim())?.name ?? "").filter(Boolean)).join(", ") || null;
  if (type === "Multiple") {
    let several: string[];
    try {
      const parsed: unknown = JSON.parse(v);
      several = Array.isArray(parsed) ? ids(parsed) : [v];
    } catch {
      several = v.split(",").map((x) => x.trim()).filter(Boolean);
    }
    return !several.length ? null : field.type === "multiselect" ? several : several.join(", ");
  }
  if (field.type === "number") return Number.isFinite(Number(v)) ? Number(v) : null;
  if (field.type === "date") return day(v);
  return v;
}

interface Context {
  statuses: Map<string, { name: string; group: string }>;
  custom: Map<string, { field: SourceField; type: string }>;
  people: Map<string, SourcePerson>;
  lang: Locale;
}

/** A task as the API gives it; its comments, files, links and time come after. */
export function apiItem(raw: Json, { statuses, custom, people, lang }: Context): TreeItem {
  const fields: Record<string, SourceValue> = {};
  for (const f of list(raw.customFields)) {
    const def = custom.get(text(f.id));
    const v = def ? customValue(text(f.value), def.type, def.field, people) : null;
    if (def && v !== null) fields[def.field.id] = v;
  }
  if (day(raw.createdDate)) fields["wrike-created"] = day(raw.createdDate)!;
  const effort = Number(raw.effortAllocation?.totalEffort);
  return {
    id: text(raw.id), parent: null, name: text(raw.title), description: htmlToMarkdown(text(raw.description)).trim(),
    status: statuses.get(text(raw.customStatusId))?.name ?? (text(raw.status) || "?"), type: raw.dates?.type === "Milestone" ? tr(lang, "Milestone") : null,
    assignees: ids(raw.responsibleIds).map((id) => people.get(id)).filter((p): p is SourcePerson => Boolean(p)),
    dueDate: day(raw.dates?.due), startDate: day(raw.dates?.start), priority: priorityFor(text(raw.importance)), points: null, tags: [], checklist: [],
    waitsFor: [], blocks: [], related: [], comments: [], attachments: [], fields, estimateMinutes: effort > 0 ? effort : null, time: [],
  };
}

const TASK_FIELDS = JSON.stringify(["description", "responsibleIds", "superTaskIds", "customFields", "dependencyIds", "parentIds", "superParentIds", "effortAllocation", "hasAttachments"]);

/** The comments and files of the tasks, one request each. */
async function readParts(api: Reader, raws: Json[], items: Map<string, TreeItem>, people: Map<string, SourcePerson>) {
  await eachOf(raws, async (raw) => {
    const id = text(raw.id);
    const item = items.get(id)!;
    item.comments = (await api.get(`/tasks/${id}/comments`)).map((c): SourceComment => {
      const from = c.externalRequester;
      const outside = [text(from?.firstName), text(from?.lastName)].join(" ").trim() || text(from?.email);
      return { author: people.get(text(c.authorId))?.name ?? (outside || "?"), date: text(c.createdDate) || null, text: htmlToMarkdown(text(c.text)).trim() };
    }).filter((c) => c.text);
    if (raw.hasAttachments !== true) return;
    item.attachments = (await api.get(`/tasks/${id}/attachments`, { withUrls: "true" })).map((a): SourceAttachment => {
      const stored = text(a.type) === "Wrike" && ID.test(text(a.id));
      // The address of a stored file is only good for a day: the task's stands for it when it cannot be copied.
      return { ...(stored ? { id: text(a.id) } : {}), name: (text(a.name) || "file").slice(0, 255), url: stored ? text(raw.permalink) : text(a.url), size: Number(a.size) > 0 ? Number(a.size) : null, upload: stored };
    });
  }, AT_ONCE);
}

/** Dependencies between tasks: only "finish to start" is one here, the others are links. */
async function readDependencies(api: Reader, raws: Json[], items: Map<string, TreeItem>) {
  const wanted = unique(raws.flatMap((r) => ids(r.dependencyIds))).filter((id) => ID.test(id));
  for (let i = 0; i < wanted.length; i += 100) {
    for (const d of await api.get(`/dependencies/${wanted.slice(i, i + 100).join(",")}`)) {
      const [before, after] = [text(d.predecessorId), text(d.successorId)];
      if (d.relationType === "FinishToStart") {
        if (items.has(after)) items.get(after)!.waitsFor.push(before);
        else items.get(before)?.blocks.push(after);
      } else (items.get(after) ?? items.get(before))?.related.push(items.has(after) ? before : after);
    }
  }
}

async function readStatuses(api: Reader, tree: Tree, chosen: string[], used: Set<string>): Promise<{ statuses: Context["statuses"]; ordered: { id: string; name: string; group: string; hidden: boolean; workflow: string }[] }> {
  const ordered: { id: string; name: string; group: string; hidden: boolean; workflow: string }[] = [];
  const add = (workflows: Json[]) => {
    for (const w of workflows) for (const s of list(w.customStatuses)) if (!ordered.some((o) => o.id === text(s.id))) ordered.push({ id: text(s.id), name: text(s.name), group: text(s.group), hidden: s.hidden === true, workflow: text(w.id) });
  };
  add(await api.get("/workflows"));
  // Spaces may have workflows of their own.
  if ([...used].some((id) => !ordered.some((o) => o.id === id))) {
    const spaces = unique(chosen.map((id) => {
      let at: string | undefined = id;
      const seen = new Set<string>();
      while (at && tree.byId.get(at)?.space !== true && !seen.has(at)) {
        seen.add(at);
        at = tree.parents.get(at);
      }
      return at && tree.byId.get(at)?.space === true ? at : "";
    }).filter(Boolean));
    for (const s of spaces) add(await api.get(`/spaces/${s}/workflows`));
  }
  return { statuses: new Map(ordered.map((s) => [s.id, s])), ordered };
}

async function readAll(c: Credentials, chosen: string[], lang: Locale): Promise<Source> {
  const api = reader(c);
  const tree = await readTree(api);
  for (const id of chosen) if (!tree.byId.has(id)) throw new HttpError(400, "Unknown project: {id}", { id });
  const taken = new Set<string>();
  const found: { id: string; raws: Json[]; within: Set<string> }[] = [];
  for (const id of chosen) {
    const others = new Set(chosen.filter((o) => o !== id));
    const within = inside(tree, id, others);
    const elsewhere = new Set([...inside(tree, id, new Set())].filter((f) => !within.has(f)));
    const raws = (await api.all(`/folders/${id}/tasks`, { descendants: "true", subTasks: "true", fields: TASK_FIELDS }, MAX_MIGRATION_TASKS)).filter((t) => {
      const parents = [...ids(t.parentIds), ...ids(t.superParentIds)];
      return ID.test(text(t.id)) && !taken.has(text(t.id)) && (parents.some((p) => within.has(p)) || !parents.some((p) => elsewhere.has(p)));
    });
    for (const t of raws) taken.add(text(t.id));
    if (taken.size > MAX_MIGRATION_TASKS) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
    found.push({ id, raws, within });
  }
  const every = found.flatMap((f) => f.raws);
  const people = new Map((await api.get("/contacts")).map((p): [string, SourcePerson] => {
    const email = text(p.primaryEmail) || text(list(p.profiles).find((x) => text(x.email))?.email);
    return [text(p.id), { id: `wrike:${text(p.id)}`, name: [text(p.firstName), text(p.lastName)].join(" ").trim() || email || "?", email: email.toLowerCase() || null }];
  }));
  const custom = new Map((await api.get("/customfields")).map((f): [string, { field: SourceField; type: string }] => [text(f.id), { field: customField(f), type: text(f.type) }]));
  const { statuses, ordered } = await readStatuses(api, tree, chosen, new Set(every.map((r) => text(r.customStatusId)).filter(Boolean)));
  const items = new Map(every.map((r) => [text(r.id), apiItem(r, { statuses, custom, people, lang })]));
  for (const raw of every) items.get(text(raw.id))!.parent = ids(raw.superTaskIds).find((id) => items.has(id)) ?? null;
  await readParts(api, every, items, people);
  await readDependencies(api, every, items);
  for (const { id } of found) {
    for (const t of await api.all(`/folders/${id}/timelogs`, { descendants: "true" })) {
      const minutes = Math.round(Number(t.hours) * 60);
      if (minutes > 0) items.get(text(t.taskId))?.time.push({ key: text(t.id), person: people.get(text(t.userId)) ?? null, date: day(t.trackedDate), minutes });
    }
  }
  const projects = found.map(({ id, raws, within }): TreeProject => {
    const mine = raws.map((r) => items.get(text(r.id))!);
    raws.forEach((r, i) => {
      const folder = ids(r.parentIds).find((p) => within.has(p) && p !== id);
      if (folder) mine[i].fields[FOLDER] = pathOf(tree, folder, id);
    });
    const workflows = new Set(raws.map((r) => ordered.find((s) => s.id === text(r.customStatusId))?.workflow));
    const used = new Set(raws.map((r) => text(r.customStatusId)));
    const names = new Map(ordered.filter((s) => used.has(s.id) || (workflows.has(s.workflow) && !s.hidden)).map((s) => [norm(s.name), s]));
    // A task without a known status has the name of its group.
    const plain = unique(raws.filter((r) => !statuses.has(text(r.customStatusId))).map((r) => text(r.status) || "?")).filter((n) => !names.has(norm(n)));
    return {
      id: `wrike:${id}`, name: text(tree.byId.get(id)!.title) || "Wrike", within: pathOf(tree, tree.parents.get(id) ?? ""),
      statuses: [...[...names.values()].map((s): SourceStatus => ({ name: s.name, status: statusFor(s.name, s.group) })), ...plain.map((n) => ({ name: n, status: statusFor(n, n) }))],
      fields: [...folderField(mine, lang), ...[...custom.values()].map((f) => f.field)], items: mine,
    };
  });
  return wrikeSource(projects, lang);
}

// ---------------------------------------------------------------------------
// The Excel export

const COLUMNS = {
  key: ["key"], parent: ["parent task"], title: ["title"], group: ["status"], status: ["custom status"], priority: ["priority", "importance"], people: ["assigned to", "assignee", "assignees"],
  start: ["start date"], end: ["end date", "due date"], effort: ["effort"], spent: ["time spent (hours)", "time spent"], depends: ["depends on"], description: ["description"],
} as const;
/** Known columns without a place here. */
const LEFT = ["workflow", "workflow status", "default task workflow", "default project workflow", "duration", "duration (hours)", "start date constraint", "billing type", "budget"];

/** Minutes written "1h 30m", "1.5h", "2d" (of 8 hours), or as a number of hours. */
export function minutesOf(s: string): number | null {
  const v = s.replace(",", ".").trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 60) || null;
  const parts = [...v.matchAll(/(\d+(?:\.\d+)?)\s*(d|h|m)/gi)];
  return Math.round(parts.reduce((sum, [, n, unit]) => sum + Number(n) * { d: 480, h: 60, m: 1 }[unit.toLowerCase() as "d" | "h" | "m"], 0)) || null;
}

/** A folder, project or space exported to Excel. The numbers of its "Key" column are only those of the file. */
export function wrikeSheets(sheets: Sheet[], fileName: string, lang: Locale): Source {
  const sheet = sheets.find((s) => ["title", "parent task", "key"].every((n) => s.rows[0]?.some((h) => norm(h) === n)));
  if (!sheet) throw new HttpError(400, "This is not a Wrike project exported to Excel");
  const headers = sheet.rows[0].map((h) => norm(h));
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([k, names]) => [k, headers.findIndex((h) => (names as readonly string[]).includes(h))])) as Record<keyof typeof COLUMNS, number>;
  const cell = (l: string[], c: keyof typeof COLUMNS) => (at[c] < 0 ? "" : (l[at[c]] ?? "").trim());
  const known = new Set<number>(Object.values(at));
  const custom = headers.map((h, i) => ({ h, i })).filter(({ h, i }) => h && !known.has(i) && !LEFT.includes(h) && headers.indexOf(h) === i).map(({ i }) => i);
  const lines = sheet.rows.slice(1).filter((l) => cell(l, "title"));
  const written = lines.flatMap((l) => [cell(l, "start"), cell(l, "end")]);
  // Wrike writes the month first, unless a date shows otherwise.
  const monthFirst = usesMonthFirst(written) || !written.some((d) => Number(d.match(/^(\d{1,2})[/.]\d{1,2}[/.]\d{4}/)?.[1]) > 12);

  const folders: string[][] = [];
  const items = new Map<string, TreeItem>();
  const byKey = new Map<string, TreeItem>();
  const byPath = new Map<string, TreeItem>();
  const placed = new Map<TreeItem, string[]>();
  const seen = new Map<string, number>();
  const depends: [TreeItem, string][] = [];
  const groups = new Map<string, string>();
  let folder: string[] = [];
  for (const l of lines) {
    const title = cell(l, "title");
    // "/Folder/Folder inside/": the tasks under this line are in it.
    if (title.startsWith("/")) {
      folder = title.split("/").map((s) => s.trim()).filter(Boolean);
      folders.push(folder);
      continue;
    }
    const key = cell(l, "key");
    // A task in several folders has a line in each.
    if (key && byKey.has(key)) continue;
    const above = cell(l, "parent");
    const parent = above ? byPath.get(norm(above)) ?? null : null;
    const place = JSON.stringify([folder, above, title]);
    seen.set(place, (seen.get(place) ?? 0) + 1);
    const status = cell(l, "status") || cell(l, "group") || "?";
    if (cell(l, "group") && !groups.has(norm(status))) groups.set(norm(status), cell(l, "group"));
    const fields: Record<string, SourceValue> = {};
    for (const i of custom) if ((l[i] ?? "").trim()) fields[`wrike-column-${i}`] = l[i].trim();
    const spent = minutesOf(cell(l, "spent"));
    const item: TreeItem = {
      id: `xlsx-${createHash("sha256").update(`${place} ${seen.get(place)}`).digest("hex").slice(0, 32)}`, parent: parent?.id ?? null, name: title,
      description: cell(l, "description"), status, type: null,
      assignees: unique(cell(l, "people").split(/[,;\n]/).map((s) => s.trim()).filter(Boolean)).map((name) => ({ id: `wrike:${norm(name)}`, name, email: /^\S+@\S+$/.test(name) ? name.toLowerCase() : null })),
      dueDate: csvDate(cell(l, "end"), monthFirst), startDate: csvDate(cell(l, "start"), monthFirst), priority: priorityFor(cell(l, "priority")), points: null, tags: [], checklist: [],
      waitsFor: [], blocks: [], related: [], comments: [], attachments: [], fields, estimateMinutes: minutesOf(cell(l, "effort")), time: spent ? [{ person: null, date: null, minutes: spent }] : [],
    };
    items.set(item.id, item);
    placed.set(item, folder);
    if (key) byKey.set(key, item);
    byPath.set(norm(above ? `${above} / ${title}` : title), item);
    if (cell(l, "depends")) depends.push([item, cell(l, "depends")]);
  }
  if (!items.size) throw new HttpError(400, "The file holds no task");
  for (const [item, on] of depends) {
    // "5FS, 22SS+3d": the key of a task, and how it holds this one.
    for (const m of on.matchAll(/(\d+)\s*(FS|SS|FF|SF)?/g)) {
      const other = /[+-]$/.test(on.slice(0, m.index).trim()) ? undefined : byKey.get(m[1]);
      if (other) ((m[2] ?? "FS") === "FS" ? item.waitsFor : item.related).push(other.id);
    }
  }
  // The folder exported names the project; those inside it are a field.
  const top = folders[0]?.[0];
  const single = top !== undefined && [...folders, ...placed.values()].every((f) => !f.length || f[0] === top);
  const name = single ? top : fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "") || "Wrike";
  for (const [item, f] of placed) {
    const under = (single ? f.slice(1) : f).join(" › ");
    if (under) item.fields[FOLDER] = under;
  }
  const all = [...items.values()];
  const ORDER: Status[] = ["backlog", "ready", "ongoing", "blocked", "done", "abandoned"];
  const statuses = [...new Map(all.map((i) => [norm(i.status), i.status])).values()].map((s) => ({ name: s, status: statusFor(s, groups.get(norm(s)) ?? "") }))
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  const columns = custom.map((i): SourceField => ({ id: `wrike-column-${i}`, name: sheet.rows[0][i].trim().slice(0, 80), ...inferType(all.map((x) => text(x.fields[`wrike-column-${i}`]))) }));
  return wrikeSource([{ id: `wrike:name:${norm(name)}`.slice(0, 300), name, within: "", statuses, fields: [...folderField(all, lang), ...columns], items: all }], lang);
}

// ---------------------------------------------------------------------------

export const wrike: Importer = {
  id: "wrike",
  name: "Wrike",
  file: {
    extensions: [".xlsx", ".xls"],
    help: "In Wrike, open the folder, project or space, then ••• › Export project to Excel, with all tasks. Comments and files are not in it; the connection brings them.",
    read(buf, name, lang) {
      // Older workbooks are not zip archives.
      if (buf.subarray(0, 2).toString("latin1") !== "PK") throw new HttpError(400, "This workbook is in the old Excel format: save it as .xlsx, then try again");
      return wrikeSheets(readXlsx(buf), name, lang);
    },
  },
  api: {
    credentials: [{ id: "token", label: "Permanent access token", secret: true }],
    help: "In Wrike, open Apps & Integrations › API, create an app, and get a permanent access token from it. A folder or project comes with those inside it. Reading takes time: Wrike allows 400 requests per minute, and each task needs one or two.",
    async projects(c) {
      const tree = await readTree(reader(c));
      return [...tree.byId.keys()].map((id): ProjectRef => ({ id, name: pathOf(tree, id) })).filter((p) => p.name).sort((a, b) => a.name.localeCompare(b.name));
    },
    read: (c, chosen, lang) => readAll(c, chosen, lang),
    async download(c, a, maxBytes) {
      if (!a.id || !ID.test(a.id)) return null;
      const host = await hostFor(c);
      return answerFile(() => patiently(() => toolFetch(HOSTS, `https://${host}/api/v4/attachments/${a.id}/download`, { headers: headersOf(c) })), maxBytes);
    },
  },
};
