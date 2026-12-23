/**
 * Notion as a source of migrations: the zip of its "Markdown & CSV" export (or a database's CSV alone), or its API with
 * the token of a connection the databases are shared with. Each database (data source) is a project and each of its pages
 * a task: the status property gives the columns, the content of the page the description. Tasks are known by the id of
 * their page, the same in the export and the API.
 */
import { createHash } from "node:crypto";
import { HttpError } from "./errors.js";
import { tr, type Locale } from "./i18n.js";
import { markdownUrl } from "./jira-text.js";
import { answerFile, answerJson, eachOf, fileText, patiently, toolFetch, type Credentials, type Importer } from "./migrate-http.js";
import {
  MAX_MIGRATION_TASKS, guessStatus, inferType, priorityOf,
  type ProjectRef, type Source, type SourceAttachment, type SourceComment, type SourceField, type SourcePerson, type SourceProject, type SourceStatus,
  type SourceTask, type SourceValue,
} from "./migrate.js";
import { POINT_NAMES, PRIORITY_NAMES, START_NAMES, asNumber, csvDate, unique, usesMonthFirst } from "./migrate-values.js";
import { fileName, notionMarkdown } from "./notion-text.js";
import { csvRows, norm } from "./pipe-io.js";
import type { Status } from "./pipeTypes.js";
import { isZip, unzip } from "./unzip.js";

type Json = Record<string, any>;
type Kind = "status" | "select" | "multi" | "people" | "date" | "number" | "checkbox" | "relation" | "text" | "textarea" | "url" | "email" | "phone";

interface Prop {
  id: string;
  name: string;
  kind: Kind;
  options?: string[];
  /** Of a status property: its options, in order, with what they stand for. */
  statuses?: SourceStatus[];
}

interface Range {
  start: string;
  end: string | null;
}

type Value = string | number | boolean | string[] | Range;

interface Page {
  id: string;
  title: string;
  content: string;
  created: string | null;
  comments: SourceComment[];
  attachments: SourceAttachment[];
  /** By property id. People are their ids, relations the ids of the pages. */
  values: Record<string, Value>;
}

export interface Database {
  id: string;
  name: string;
  props: Prop[];
  pages: Page[];
}

const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
/** A page's id without its dashes, as in the exports. */
const bare = (id: string) => id.replace(/-/g, "").toLowerCase();
const taskId = (id: string) => `notion:${id}`;

// ---------------------------------------------------------------------------
// Tasks

const STATUS_NAMES = ["status", "statut", "etat", "state", "stage", "etape", "phase", "progress", "avancement", "estado", "etapa", "zustand", "stato", "fase"];
const DONE_NAMES = ["done", "complete", "completed", "fait", "termine", "fini", "hecho", "feito", "concluido", "erledigt", "fatto", "completato"];
const OWNER_NAMES = ["assignee", "assign", "assigned to", "owner", "responsable", "assigne a", "assigne", "personne assignee", "asignado a", "responsavel", "atribuido a", "zugewiesen an", "verantwortlich", "assegnatario", "responsabile", "person", "personne"];
const DUE_NAMES = ["due date", "due", "deadline", "date d'echeance", "echeance", "date limite", "fecha limite", "fecha de vencimiento", "prazo", "data de vencimento", "falligkeitsdatum", "fallig", "scadenza", "data di scadenza", "date", "dates", "timeline"];
const TAG_NAMES = ["tags", "tag", "labels", "label", "etiquettes", "etiquette", "etiquetas", "rotulos", "schlagworter", "etichette"];
const WAITS_NAMES = ["blocked by", "is blocked by", "depends on", "bloque par", "depend de", "bloqueado por", "blockiert von", "blockiert durch", "bloccato da"];
const BLOCKS_NAMES = ["blocking", "is blocking", "blocks", "bloque", "bloquea", "bloqueando", "blockiert", "blocca"];

const isRange = (v: Value | undefined): v is Range => typeof v === "object" && !Array.isArray(v);

/** Databases read from Notion, by the API or a file, as a Source. */
export function notionSource(databases: Database[], people: Map<string, SourcePerson>, lang: Locale): Source {
  const used = new Map<string, SourcePerson>();
  const none = tr(lang, "No status");
  const doneName = tr(lang, "Done");
  const projects = databases.map((db): SourceProject => {
    const named = (names: string[], ...kinds: Kind[]) => names.map((n) => db.props.find((p) => kinds.includes(p.kind) && norm(p.name) === n)).find(Boolean);
    const role = {
      status: db.props.find((p) => p.kind === "status") ?? named(STATUS_NAMES, "select"),
      owner: named(OWNER_NAMES, "people") ?? db.props.find((p) => p.kind === "people"),
      start: named(START_NAMES, "date"),
      priority: named(PRIORITY_NAMES, "select", "status", "number", "text"),
      points: named(["points", ...POINT_NAMES], "number"),
      tags: named(TAG_NAMES, "multi"),
      waits: named(WAITS_NAMES, "relation"),
      blocks: named(BLOCKS_NAMES, "relation"),
    };
    const due = named(DUE_NAMES, "date") ?? db.props.find((p) => p.kind === "date" && p !== role.start);
    // Without a status, a box ticked when the task is over.
    const done = role.status ? undefined : named(DONE_NAMES, "checkbox");
    const gone = new Set([role.status, role.start, role.points, role.tags, due, done]);
    const rest = db.props.filter((p) => !gone.has(p) && p.kind !== "relation");
    const ranged = new Set(rest.filter((p) => p.kind === "date" && db.pages.some((x) => isRange(x.values[p.id]) && (x.values[p.id] as Range).end)));
    const nameOf = (id: string) => people.get(id)?.name ?? "?";

    const tasks = db.pages.map((page): SourceTask => {
      const of = (p: Prop | undefined) => (p ? page.values[p.id] : undefined);
      const str = (v: Value | undefined) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
      const several = (p: Prop | undefined): string[] => {
        const v = of(p);
        return Array.isArray(v) ? v : [];
      };
      const owners = several(role.owner);
      // A group owns nothing here: the first person does.
      const owner = owners.find((id) => people.has(id) && !id.startsWith("notion:group:"));
      if (owner) used.set(owner, people.get(owner)!);
      const priority = priorityOf(of(role.priority) ?? "");
      const fields: Record<string, SourceValue> = {};
      for (const p of rest) {
        const v = of(p);
        if (v === undefined || v === false || (p === role.priority && priority !== null) || (p === role.owner && owner && owners.length === 1)) continue;
        const value = isRange(v) ? (ranged.has(p) && v.end ? `${v.start} → ${v.end}` : v.start) : p.kind === "people" ? several(p).map(nameOf).join(", ") : v;
        if (Array.isArray(value) ? value.length : value !== "") fields[p.id] = value;
      }
      if (page.created) fields["notion-created"] = page.created;
      const when = of(due);
      const start = of(role.start);
      const links = (ids: string[]) => unique(ids).filter((id) => id !== page.id).map(taskId);
      const waits = several(role.waits);
      const blocks = several(role.blocks);
      const related = db.props.filter((p) => p.kind === "relation" && p !== role.waits && p !== role.blocks).flatMap(several);
      return {
        id: taskId(page.id),
        title: page.title,
        description: page.content,
        status: (role.status ? str(of(role.status)) : done && of(done) === true ? doneName : "") || none,
        assignee: owner ?? null,
        dueDate: isRange(when) ? when.end ?? when.start : null,
        startDate: isRange(start) ? start.start : isRange(when) && when.end ? when.start : null,
        priority,
        points: role.points && of(role.points) !== undefined ? asNumber(of(role.points) as number) : null,
        labels: unique(several(role.tags)),
        items: [],
        comments: page.comments,
        attachments: page.attachments,
        fields,
        waitsFor: links(waits),
        blocks: links(blocks),
        related: links(related),
      };
    });

    const statuses: SourceStatus[] = [...(role.status?.statuses ?? (role.status?.options ?? []).map((name) => ({ name, status: guessStatus(name) })))];
    for (const t of tasks) if (t.status !== none && !statuses.some((s) => norm(s.name) === norm(t.status))) statuses.push({ name: t.status, status: t.status === doneName ? "done" : guessStatus(t.status) });
    if (!statuses.length || tasks.some((t) => t.status === none)) statuses.unshift({ name: none, status: "backlog" });
    const types: Partial<Record<Kind, SourceField["type"]>> = { number: "number", checkbox: "checkbox", textarea: "textarea", url: "url", email: "email", phone: "phone" };
    const fields = [
      ...rest.map((p): SourceField => {
        const base = { id: p.id, name: p.name.slice(0, 80) || "?" };
        const options = p.options ?? [];
        if (["select", "status", "multi"].includes(p.kind) && options.length && options.length <= 50 && options.every((o) => o.length <= 100)) {
          return { ...base, type: p.kind === "multi" ? "multiselect" : "select", options };
        }
        return { ...base, type: p.kind === "date" ? (ranged.has(p) ? "text" : "date") : types[p.kind] ?? "text" };
      }),
      { id: "notion-created", name: tr(lang, "Created in Notion"), type: "date" as const },
    ].filter((f) => tasks.some((t) => t.fields[f.id] !== undefined));
    return { id: db.id, name: db.name, statuses, fields, tasks, ...(role.status ? { statusName: role.status.name } : {}), noStatus: none, columnsFrom: fields.filter((f) => f.type === "select").map((f) => f.id) };
  });
  return { people: [...used.values()], projects };
}

// ---------------------------------------------------------------------------
// The API

const HOSTS = ["api.notion.com"] as const;
/** The last version whose lists hold every property; what it lacks of the next is asked for (markdown_version). */
const VERSION = "2026-03-11";
/** Notion allows 3 requests per second on most plans, and always for the queries. */
const AT_ONCE = 3;
const UUID = /^[0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12}$/i;
/** Most parts of a very long page read apart. */
const MAX_PARTS = 20;

/** Whether Notion stores the file at this address: a link valid for an hour, asking for no token. */
export function isStored(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const u = new URL(url);
  return u.protocol === "https:" && (/^prod-files-secure\.s3\.[a-z0-9-]{1,30}\.amazonaws\.com$/.test(u.hostname) || /^files?\.notion\.(?:so|com)$/.test(u.hostname)
    || (/^s3[.-][a-z0-9-]{1,30}\.amazonaws\.com$/.test(u.hostname) && /^\/(?:secure\.notion-static\.com|prod-files-secure)\//.test(u.pathname)));
}

function connect(c: Credentials) {
  const token = (c.token ?? "").trim();
  if (!/^[\x21-\x7e]+$/.test(token)) throw new HttpError(400, "{tool} refused the connection: check the token", { tool: "Notion" });
  const headers = { authorization: `Bearer ${token}`, "notion-version": VERSION, accept: "application/json", "content-type": "application/json" };
  const send = async (path: string, init: RequestInit) =>
    ((await answerJson("Notion", () => patiently(() => toolFetch(HOSTS, `https://api.notion.com/v1${path}`, { ...init, headers })))) ?? {}) as Json;
  const get = (path: string, params: Record<string, string> = {}) => {
    const query = new URLSearchParams(params).toString();
    return send(`${path}${query ? `?${query}` : ""}`, {});
  };
  return {
    get,
    post: (path: string, body: Json) => send(path, { method: "POST", body: JSON.stringify(body) }),
    /** Every page of a list read by GET. */
    async all(path: string, params: Record<string, string> = {}): Promise<Json[]> {
      const out: Json[] = [];
      let cursor = "";
      do {
        const page = await get(path, { page_size: "100", ...params, ...(cursor ? { start_cursor: cursor } : {}) });
        out.push(...list(page.results));
        const next = page.has_more === true ? text(page.next_cursor) : "";
        cursor = next === cursor ? "" : next;
      } while (cursor && out.length < MAX_MIGRATION_TASKS);
      return out;
    },
  };
}
type Client = ReturnType<typeof connect>;

/** What the connection may not read, or no longer finds, gives this instead; being asked to slow down stops everything. */
const without = <T>(value: T) => (err: unknown): T => {
  if (err instanceof HttpError && err.statusCode !== 429) return value;
  throw err;
};

const plain = (rich: unknown) => list(rich).map((r) => text(r.plain_text)).join("");

/** Rich text as Markdown. */
export function richMarkdown(rich: unknown): string {
  return list(rich).map((r) => {
    const s = text(r.plain_text);
    const core = s.trim();
    if (!core) return s;
    const a: Json = r.annotations ?? {};
    let out = core;
    if (a.code) out = `\`${out}\``;
    else {
      if (a.strikethrough) out = `~~${out}~~`;
      if (a.italic) out = `_${out}_`;
      if (a.bold) out = `**${out}**`;
    }
    if (/^https?:\/\//i.test(text(r.href))) out = `[${out.replace(/[[\]\n]/g, " ")}](${markdownUrl(text(r.href))})`;
    return s.replace(core, () => out);
  }).join("").trim();
}

const GROUPS: Status[] = ["backlog", "ongoing", "done"];

/** The options of a status property, by group (to do, in progress, complete), as columns. */
export function statusesOf(status: Json): SourceStatus[] {
  const options = list(status.options);
  const groups = list(status.groups);
  const found = groups.flatMap((g, i) => (Array.isArray(g.option_ids) ? g.option_ids : []).flatMap((id: unknown) => {
    const name = text(options.find((o) => o.id === id)?.name);
    if (!name) return [];
    const guess = guessStatus(name);
    const group = GROUPS[Math.min(i, 2)];
    const kept: Status[] = group === "done" ? ["abandoned"] : group === "ongoing" ? ["blocked"] : ["ready", "blocked"];
    return [{ name, status: kept.includes(guess) ? guess : group }];
  }));
  return [...found, ...options.map((o) => text(o.name)).filter((n) => n && !found.some((f) => f.name === n)).map((name) => ({ name, status: guessStatus(name) }))];
}

const KINDS: Record<string, Kind> = {
  status: "status", select: "select", multi_select: "multi", people: "people", date: "date", number: "number", checkbox: "checkbox", relation: "relation",
  rich_text: "textarea", url: "url", email: "email", phone_number: "phone", unique_id: "text", formula: "text", rollup: "text", place: "text",
};

function propOf(p: Json): Prop | null {
  const type = text(p.type);
  const kind = type === "number" && p.number?.format === "percent" ? "text" : KINDS[type];
  if (!kind || !text(p.id)) return null;
  const options = list(p[type]?.options).map((o) => text(o.name)).filter(Boolean);
  return { id: text(p.id), name: text(p.name), kind, ...(options.length ? { options } : {}), ...(type === "status" ? { statuses: statusesOf(p.status ?? {}) } : {}) };
}

const range = (d: Json | null | undefined): Range | undefined => (day(d?.start) ? { start: day(d!.start)!, end: day(d!.end) } : undefined);

/** A property's value on a page; undefined when it has none. */
export function valueOf(p: Json, name: (user: Json) => string): Value | undefined {
  const type = text(p.type);
  const v = p[type];
  if (v === null || v === undefined) return undefined;
  switch (type) {
    case "status": case "select": return text(v.name) || undefined;
    case "multi_select": return list(v).map((o) => text(o.name)).filter(Boolean);
    case "people": return list(v).filter((u) => text(u.id)).map((u) => (u.object === "group" ? `notion:group:${text(u.id)}` : `notion:${text(u.id)}`));
    case "relation": return list(v).map((r) => bare(text(r.id))).filter(Boolean);
    case "date": return range(v);
    case "number": return typeof v === "number" ? v : undefined;
    case "checkbox": return v === true;
    case "rich_text": case "title": return plain(v).trim().slice(0, 20_000) || undefined;
    case "unique_id": return typeof v.number === "number" ? [text(v.prefix), String(v.number)].filter(Boolean).join("-") : undefined;
    case "place": return [text(v.name), text(v.address)].filter(Boolean).join(", ") || undefined;
    case "formula": case "rollup": {
      if (v.type === "array") return list(v.array).map((x) => shown(valueOf(x, name), x, name)).filter(Boolean).join(", ") || undefined;
      const inner = v[text(v.type)];
      return typeof inner === "number" ? String(inner) : typeof inner === "boolean" ? (inner ? "✓" : "✗") : typeof inner === "string" ? inner.trim() || undefined : shown(range(inner), {}, name) || undefined;
    }
    default: return text(v).trim() || undefined;
  }
}

/** A value inside a rollup, as text. */
function shown(v: Value | undefined, p: Json, name: (user: Json) => string): string {
  if (p.type === "people") return list(p.people).map(name).filter(Boolean).join(", ");
  if (v === undefined || p.type === "relation") return "";
  return isRange(v) ? [v.start, v.end].filter(Boolean).join(" → ") : Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "✓" : "✗") : String(v);
}

/** Every page of a database. A query stops at 10,000 results: the next starts from the last creation date read. */
async function rowsOf(client: Client, id: string, left: number): Promise<Json[]> {
  const rows = new Map<string, Json>();
  let since = "";
  for (;;) {
    let cursor = "";
    let cut = false;
    let last = since;
    do {
      const page = await client.post(`/data_sources/${id}/query`, {
        page_size: 100, result_type: "page", sorts: [{ timestamp: "created_time", direction: "ascending" }],
        ...(since ? { filter: { timestamp: "created_time", created_time: { on_or_after: since } } } : {}), ...(cursor ? { start_cursor: cursor } : {}),
      });
      for (const r of list(page.results)) {
        if (UUID.test(text(r.id)) && r.in_trash !== true && r.is_archived !== true) rows.set(text(r.id), r);
        last = text(r.created_time) || last;
      }
      if (rows.size > left) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
      cut ||= page.request_status?.type === "incomplete";
      const next = page.has_more === true ? text(page.next_cursor) : "";
      cursor = next === cursor ? "" : next;
    } while (cursor);
    if (!cut) return [...rows.values()];
    // More pages made in the same minute than a query gives: none can be left out silently.
    if (last === since) throw new HttpError(400, "Notion does not give all the pages of this database: split it and try again");
    since = last;
  }
}

/** The content of a page in Notion's Markdown, the parts of a very long one after it. */
async function contentOf(client: Client, id: string): Promise<string> {
  const read = (part: string) => client.get(`/pages/${part}/markdown`, { markdown_version: "v2" });
  const page = await read(id);
  const parts = [text(page.markdown)];
  const missing: unknown[] = page.truncated === true && Array.isArray(page.unknown_block_ids) ? page.unknown_block_ids : [];
  for (const part of missing.map(text).filter((x) => UUID.test(x)).slice(0, MAX_PARTS)) parts.push(text((await read(part).catch(without({} as Json))).markdown));
  return parts.filter(Boolean).join("\n\n");
}

/** Files are asked for again when they are copied, by where they are: their addresses are only valid for an hour. */
const contentFiles = (markdown: string, person?: (id: string) => string | undefined) => {
  const files: { url: string; name: string }[] = [];
  const content = notionMarkdown(markdown, { person, stored: isStored, file: (url, name) => files.push({ url, name }) });
  return { content, files };
};

async function readDatabase(client: Client, id: string, users: Map<string, SourcePerson>, count: { left: number }, comments: { allowed: boolean }): Promise<Database> {
  if (!UUID.test(id)) throw new HttpError(400, "Unknown project: {id}", { id });
  const about = await client.get(`/data_sources/${id}`);
  const props = Object.values(about.properties ?? {}).map((p) => propOf(p as Json)).filter((p) => p !== null);
  const rows = await rowsOf(client, id, count.left);
  count.left -= rows.length;
  const nameOf = (u: Json) => users.get(`notion:${text(u.id)}`)?.name ?? text(u.name);
  const pages: Page[] = rows.map((r) => ({ id: bare(text(r.id)), title: "", content: "", created: day(r.created_time), comments: [], attachments: [], values: {} }));
  await eachOf(rows.map((raw, i) => ({ raw, page: pages[i] })), async ({ raw, page }) => {
    const key = text(raw.id);
    const url = text(raw.url) || `https://www.notion.so/${page.id}`;
    for (const p of Object.values(raw.properties ?? {}) as Json[]) {
      const prop = text(p.id);
      if (p.type === "title") page.title = plain(p.title).trim();
      else if (p.type === "files") {
        list(p.files).forEach((f, n) => {
          const outside = text(f.external?.url);
          page.attachments.push({ name: (text(f.name) || fileName(outside) || "file").slice(0, 255), size: null, ...(outside ? { url: outside } : { id: `prop/${key}/${prop}/${n}`, url, upload: true }) });
        });
      } else {
        for (const u of p.type === "people" ? list(p.people) : []) {
          const who = u.object === "group" ? `notion:group:${text(u.id)}` : `notion:${text(u.id)}`;
          if (!users.has(who)) users.set(who, { id: who, name: text(u.name) || text(u.person?.email) || "?", email: text(u.person?.email).toLowerCase() || null });
        }
        const v = valueOf(p, nameOf);
        if (v !== undefined) page.values[prop] = p.type === "number" && typeof v === "number" && props.find((x) => x.id === prop)?.kind === "text" ? `${Math.round(v * 10_000) / 100} %` : v;
        // The page only gives the first 25 links.
        if (p.type === "relation" && p.has_more === true) {
          const items = await client.all(`/pages/${key}/properties/${prop}`).catch(without([] as Json[]));
          if (items.length) page.values[prop] = items.map((x) => bare(text(x.relation?.id))).filter(Boolean);
        }
      }
    }
    const { content, files } = contentFiles(await contentOf(client, key), (who) => users.get(`notion:${who}`)?.name);
    page.content = content;
    page.attachments.push(...files.map((f, n) => ({ id: `text/${key}/${n}`, name: f.name.slice(0, 255), url, size: null, upload: true })));
    if (!comments.allowed) return;
    // Reading the comments is a right the connection may lack.
    const written = await client.all("/comments", { block_id: key }).catch((err) => {
      if (err instanceof HttpError && err.statusCode === 400) comments.allowed = false;
      return without([] as Json[])(err);
    });
    for (const c of written) {
      const said = richMarkdown(c.rich_text);
      const attached = list(c.attachments);
      if (said) page.comments.push({ author: text(c.display_name?.resolved_name) || nameOf(c.created_by ?? {}) || "?", date: text(c.created_time) || null, text: said });
      attached.forEach((a, n) => {
        if (text(a.file?.url) && UUID.test(text(c.id))) page.attachments.push({ id: `comment/${text(c.id)}/${n}`, name: (fileName(text(a.file.url)) || "file").slice(0, 255), url, size: null, upload: true });
      });
    }
  }, AT_ONCE);
  return { id: `notion:${bare(id)}`, name: plain(about.title).trim() || "Notion", props, pages };
}

/** The address of a file now, from where it is. */
async function addressOf(client: Client, where: string): Promise<string> {
  const [kind, id, ...rest] = where.split("/");
  if (!UUID.test(id ?? "")) return "";
  const at = Number(rest.at(-1));
  if (kind === "text") return contentFiles(await contentOf(client, id)).files[at]?.url ?? "";
  if (kind === "comment") return text(list((await client.get(`/comments/${id}`)).attachments)[at]?.file?.url);
  if (kind !== "prop") return "";
  const props = Object.values((await client.get(`/pages/${id}`)).properties ?? {}) as Json[];
  return text(list(props.find((p) => p.id === rest[0])?.files)[at]?.file?.url);
}

// ---------------------------------------------------------------------------
// The export: a CSV per database, a Markdown file per page

const HEX = /([0-9a-f]{32})(?![0-9a-f])/gi;
/** A name of the export without the id at its end. */
const named = (name: string) => name.replace(/[ -][0-9a-f]{32}$/i, "").trim();

/** The files of the export; a large one comes as archives inside the archive. */
function exported(buf: Buffer): Map<string, Buffer> {
  const wanted = (name: string) => /\.(?:csv|md|zip)$/i.test(name) && !/(?:^|\/)(?:__MACOSX\/|\.)/.test(name);
  const out = new Map<string, Buffer>();
  let left = 200 * 1024 * 1024;
  const open = (archive: Buffer, depth: number) => {
    for (const [name, data] of unzip(archive, wanted, { maxEntries: 60_000, maxTotal: left })) {
      left -= data.length;
      if (!/\.zip$/i.test(name)) out.set(name, data);
      else if (depth < 2 && isZip(data)) open(data, depth + 1);
    }
  };
  open(buf, 0);
  return out;
}

interface Note {
  id: string | null;
  title: string;
  /** The lines of its properties, by name. */
  props: Map<string, string>;
  lines: string[];
  taken: boolean;
}

/** A page of the export: its title, its properties one per line, then its content. */
function noteOf(name: string, content: string): Note {
  const file = name.replace(/^.*\//, "").replace(/\.md$/i, "");
  const lines = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const heading = lines[0]?.match(/^# (.*)$/)?.[1];
  if (heading !== undefined) lines.shift();
  while (lines.length && !lines[0].trim()) lines.shift();
  const props = new Map<string, string>();
  for (const l of lines) {
    const m = l.match(/^([^:\n]{1,100}): (.*)$/);
    if (!m) break;
    props.set(norm(m[1]), m[2].trim());
  }
  return { id: file.match(/([0-9a-f]{32})$/i)?.[1].toLowerCase() ?? null, title: (heading ?? named(file)).trim(), props, lines, taken: false };
}

/** What the page holds under the properties, which are those of the database. */
function noteContent(note: Note, columns: Set<string>): string {
  let from = 0;
  while (from < note.lines.length) {
    const m = note.lines[from].match(/^([^:\n]{1,100}):(?: |$)/);
    if (!m || !columns.has(norm(m[1]))) break;
    from++;
  }
  return notionMarkdown(note.lines.slice(from).join("\n"));
}

/** The pages a cell links to: "Title (https://www.notion.so/…id)" or "Title (Folder/Title id.md)". */
const linkedIds = (s: string) => [...s.replace(/%20/g, " ").matchAll(HEX)].map((m) => m[1].toLowerCase());
const isLinks = (s: string) => /\((?:https:\/\/(?:www\.|app\.)?notion\.(?:so|com)\/|[^()]*\.md)/i.test(s) && linkedIds(s).length > 0;
const cellList = (s: string) => unique(s.split(",").map((x) => x.trim()).filter(Boolean));

/** A database of the export. Its CSV does not give the types of the properties: their names and values do. */
function csvDatabase(key: string, name: string, rows: string[][], notes: Note[], people: Map<string, SourcePerson>): Database | null {
  const [headers = [], ...lines] = rows;
  const data = lines.filter((l) => l.some((c) => c.trim()));
  if (!headers.length || !data.length) return null;
  const columns = new Set(headers.map((h) => norm(h)));
  const cells = (c: number) => data.map((l) => (l[c] ?? "").trim());
  const monthFirst = usesMonthFirst(headers.flatMap((_, c) => cells(c)));
  const dates = (s: string): Range | null => {
    const [from, to] = s.split("→").map((x) => csvDate(x.trim(), monthFirst));
    return from ? { start: from, end: to ?? null } : null;
  };
  // The first column is the title.
  const props = headers.map((h, c): Prop & { c: number } => {
    const filled = cells(c).filter(Boolean);
    const known = (names: string[]) => names.includes(norm(h));
    const base = { id: `csv${c}`, name: h.trim(), c };
    const every = (test: (s: string) => unknown) => filled.length > 0 && filled.every(test);
    if (every(isLinks)) return { ...base, kind: "relation" };
    if (every((s) => s === "Yes" || s === "No")) return { ...base, kind: "checkbox" };
    if (every(dates)) return { ...base, kind: "date" };
    if (known(OWNER_NAMES)) return { ...base, kind: "people" };
    if (known(TAG_NAMES)) return { ...base, kind: "multi", options: unique(filled.flatMap(cellList)) };
    if (known(STATUS_NAMES) || known(PRIORITY_NAMES)) return { ...base, kind: "select", options: unique(filled) };
    const guess = inferType(filled);
    return { ...base, kind: guess.type === "number" || guess.type === "select" || guess.type === "textarea" ? guess.type : "text", ...(guess.options ? { options: guess.options } : {}) };
  }).filter((p) => p.c > 0 && p.name);

  const byTitle = Map.groupBy(notes, (n) => norm(n.title));
  const seen = new Map<string, number>();
  const pages = data.map((l): Page => {
    const title = (l[0] ?? "").trim();
    // Several pages may have the same title: the one with the most properties alike.
    const alike = (n: Note) => props.filter((p) => n.props.get(norm(p.name)) === (l[p.c] ?? "").trim()).length;
    const note = (byTitle.get(norm(title)) ?? []).filter((n) => !n.taken).map((n) => ({ n, score: alike(n) })).sort((a, b) => b.score - a.score)[0]?.n;
    if (note) note.taken = true;
    const nth = (seen.get(title) ?? 0) + 1;
    seen.set(title, nth);
    const values: Record<string, Value> = {};
    for (const p of props) {
      const s = (l[p.c] ?? "").trim();
      if (!s) continue;
      if (p.kind === "people") {
        values[p.id] = cellList(s).map((n) => {
          const id = `notion:name:${norm(n)}`;
          people.set(id, { id, name: n, email: /^\S+@\S+$/.test(n) ? n.toLowerCase() : null });
          return id;
        });
      } else if (p.kind === "relation") values[p.id] = linkedIds(s);
      else if (p.kind === "multi") values[p.id] = cellList(s);
      else if (p.kind === "date") values[p.id] = dates(s)!;
      else if (p.kind === "checkbox") values[p.id] = s === "Yes";
      else if (p.kind === "number") values[p.id] = Number(s.replace(/\s/g, "").replace(",", "."));
      else values[p.id] = s;
    }
    return {
      id: note?.id ?? `csv:${createHash("sha256").update(JSON.stringify([key, title, nth])).digest("hex").slice(0, 32)}`,
      title, content: note ? noteContent(note, columns) : "", created: null, comments: [], attachments: [], values,
    };
  });
  return { id: `notion:file:${key}`.slice(0, 300), name, props, pages };
}

/** Notion's "Markdown & CSV" export, or the CSV of one database. */
export function notionExport(buf: Buffer, name: string, lang: Locale): Source {
  const files = isZip(buf) ? exported(buf) : new Map([[name, buf]]);
  const people = new Map<string, SourcePerson>();
  const folder = (path: string) => path.replace(/[^/]*$/, "");
  const notes = Map.groupBy([...files].filter(([n]) => /\.md$/i.test(n)).map(([n, data]) => ({ at: folder(n), note: noteOf(n, fileText(data)) })), (x) => x.at);
  const databases: Database[] = [];
  for (const [path, data] of files) {
    // "_all" holds every page; the other one only those of the first view.
    if (!/\.csv$/i.test(path) || files.has(path.replace(/\.csv$/i, "_all.csv"))) continue;
    const base = path.replace(/(?:_all)?\.csv$/i, "");
    const own = [`${base}/`, `${folder(base)}${named(base.slice(folder(base).length))}/`].map((d) => notes.get(d)).find(Boolean) ?? [...notes.values()].flat();
    const file = base.slice(folder(base).length);
    const db = csvDatabase(file.match(/[0-9a-f]{32}$/i)?.[0].toLowerCase() ?? norm(file), named(file) || "Notion", csvRows(fileText(data)), own.map((x) => x.note), people);
    if (db) databases.push(db);
  }
  if (!databases.length) throw new HttpError(400, "This file holds no Notion database: export the page of the database, as Markdown & CSV");
  return notionSource(databases, people, lang);
}

// ---------------------------------------------------------------------------

export const notion: Importer = {
  id: "notion",
  name: "Notion",
  file: {
    extensions: [".zip", ".csv"],
    help: "In Notion, open the database as a full page, then ••• › Export › Markdown & CSV, with its subpages. Files and comments are not brought from the export; the connection brings them.",
    read: notionExport,
  },
  api: {
    credentials: [{ id: "token", label: "Token", secret: true }],
    help: "In Notion's developer portal (notion.so/my-integrations), create an internal connection that reads content, comments and users with their e-mails, and copy its token. Then share each database with it: ••• › Connections.",
    async projects(c) {
      const client = connect(c);
      const found = new Map<string, ProjectRef>();
      let cursor = "";
      do {
        const page = await client.post("/search", { filter: { property: "object", value: "data_source" }, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
        for (const d of list(page.results)) if (UUID.test(text(d.id)) && d.in_trash !== true) found.set(text(d.id), { id: text(d.id), name: plain(d.title).trim() || "?" });
        const next = page.has_more === true ? text(page.next_cursor) : "";
        cursor = next === cursor ? "" : next;
      } while (cursor && found.size < 500);
      return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
    async read(c, ids, lang) {
      const client = connect(c);
      const users = new Map<string, SourcePerson>();
      for (const u of await client.all("/users").catch(without([] as Json[]))) {
        const email = text(u.person?.email).toLowerCase() || null;
        if (u.type !== "bot" && text(u.id)) users.set(`notion:${text(u.id)}`, { id: `notion:${text(u.id)}`, name: text(u.name) || email || "?", email });
      }
      const count = { left: MAX_MIGRATION_TASKS };
      const comments = { allowed: true };
      const databases: Database[] = [];
      for (const id of ids) databases.push(await readDatabase(client, id, users, count, comments));
      return notionSource(databases, users, lang);
    },
    async download(c, a, maxBytes) {
      if (!a.upload || !a.id) return null;
      const url = await addressOf(connect(c), a.id);
      return isStored(url) ? answerFile(() => toolFetch([new URL(url).hostname], url), maxBytes) : null;
    },
  },
};
