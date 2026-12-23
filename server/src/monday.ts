/**
 * monday.com as a source of migrations: a board exported to Excel, or its GraphQL API with a personal token. The
 * status column gives the columns; the groups, or another status column, may be chosen instead (migrate.ts,
 * columnsBy). The people, dates, priority and tags found by the type and name of their column go to those of the
 * task, the other columns become fields. Sub-items become sub-tasks of their item, which receives what they hold
 * besides a title. The account's limits (complexity per request and per minute) are followed: pages get smaller when
 * a request is too heavy, and a request refused waits as told.
 */
import { createHash } from "node:crypto";
import { HttpError } from "./errors.js";
import { htmlToMarkdown } from "./html-text.js";
import { tr, type Locale } from "./i18n.js";
import { answerFile, toolFetch, wait, type Credentials, type Importer } from "./migrate-http.js";
import {
  MAX_MIGRATION_TASKS, guessStatus, inferType, priorityOf,
  type Source, type SourceAttachment, type SourceComment, type SourceField, type SourcePerson, type SourceProject, type SourceStatus, type SourceTask,
  type SourceValue,
} from "./migrate.js";
import { POINT_NAMES, PRIORITY_NAMES, START_NAMES, asNumber, csvDate, partText, unique, usesMonthFirst } from "./migrate-values.js";
import { norm } from "./pipe-io.js";
import type { Status } from "./pipeTypes.js";
import { readXlsx } from "./xlsx.js";

const STATUS_NAMES = ["status", "statut", "etat", "estado", "situacao", "stato", "project status", "statut du projet"];
const PEOPLE_NAMES = ["owner", "person", "people", "assignee", "assigned to", "personne", "personnes", "responsable", "proprietaire", "persona", "personas", "pessoa", "pessoas", "responsavel", "person(en)", "personen", "verantwortlich", "persone", "responsabile"];
const DUE_NAMES = ["due date", "due", "deadline", "echeance", "date d'echeance", "date limite", "fecha de vencimiento", "fecha limite", "prazo", "data de vencimento", "falligkeitsdatum", "frist", "scadenza", "data di scadenza"];
const DATE_NAMES = ["date", "fecha", "data", "datum"];
const NOTE_NAMES = ["description", "notes", "note", "descripcion", "notas", "descricao", "beschreibung", "notizen", "descrizione"];
const TAG_NAMES = ["tags", "tag", "etiquettes", "etiquetas", "schlagworter", "etichette"];
const POINTS = ["points", "story points", "sp", ...POINT_NAMES];

const GROUP = "monday-group";
const CREATED = "monday-created";
const FAMILIES: Status[] = ["backlog", "ready", "started", "ongoing", "blocked", "done", "abandoned"];
const inOrder = (list: SourceStatus[]) => [...list].sort((a, b) => FAMILIES.indexOf(a.status ?? "backlog") - FAMILIES.indexOf(b.status ?? "backlog"));

/** What a task without a status, or without a group, is said to have. */
const noStatus = (lang: Locale) => tr(lang, "No status");

/** A list of values as a field: a choice when they fit one, else text. */
const listField = (id: string, name: string, options: string[], several = false): SourceField =>
  options.length && options.length <= 50 && options.every((o) => o.length <= 100)
    ? { id, name, type: several ? "multiselect" : "select", options }
    : { id, name, type: "text" };

/** A sub-item's line among the sub-tasks: its name, who had it and when it was due. */
const lineOf = (name: string, people: string, due: string | null) => {
  const more = [people, due].filter(Boolean).join(", ");
  return `${name.slice(0, 400)}${more ? ` (${more})` : ""}`.slice(0, 500);
};

/** A project once its tasks are made: only the fields in use, and what may give its columns. */
function finish(p: { id: string; name: string; description?: string; statuses: SourceStatus[]; statusName: string | null; fields: SourceField[]; tasks: SourceTask[] }, lang: Locale): SourceProject {
  const none = noStatus(lang);
  const statuses = [...p.statuses];
  if (p.statusName && p.tasks.some((t) => t.status === none)) statuses.unshift({ name: none, status: "backlog" });
  const fields = p.fields.filter((f) => p.tasks.some((t) => t.fields[f.id] !== undefined));
  const { statusName, ...rest } = p;
  return {
    ...rest, name: p.name.slice(0, 120), statuses, fields,
    ...(statusName ? { statusName, noStatus: none, columnsFrom: fields.filter((f) => f.type === "select").map((f) => f.id) } : {}),
  };
}

// ---------------------------------------------------------------------------
// The API

type Json = Record<string, any>;

const HOST = ["api.monday.com"] as const;
/** The version of the API these queries are written for (monday.com keeps each at least nine months, then serves the oldest kept). */
const API_VERSION = "2026-10";
/** Where monday.com keeps the files (addresses signed for an hour, asking for no token). */
const FILE_HOST = /^(?:prod-[a-z0-9]{2,8}-)?files-monday-com\.s3(?:[.-][a-z0-9-]{2,20})?\.amazonaws\.com$/;
const ID = /^\d{1,20}$/;
const TRIES = 8;
/** Items read at once at first; halved each time a request is too heavy. */
const PAGE = 50;
/** Updates of an item read with it; those of an item with more are read apart. */
const UPDATES = 25;

const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

/** A request the account's complexity limit refuses whatever the wait. */
class TooHeavy extends Error {}

/** One request to the API: waits and asks again when told to slow down. */
async function ask(c: Credentials, query: string, variables: Json = {}): Promise<Json> {
  const token = (c.token ?? "").trim();
  const refused = () => new HttpError(400, "{tool} refused the connection: check the token", { tool: "monday.com" });
  if (!/^[\x21-\x7e]+$/.test(token)) throw refused();
  const init = { method: "POST", headers: { "authorization": token, "content-type": "application/json", "API-Version": API_VERSION }, body: JSON.stringify({ query, variables }) };
  for (let i = 1; ; i++) {
    let res: Response;
    let body: Json | null;
    try {
      res = await toolFetch(HOST, "https://api.monday.com/v2", init);
      body = (await res.json().catch(() => null)) as Json | null;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, "{tool} did not answer", { tool: "monday.com" });
    }
    const error = list(body?.errors)[0];
    const code = text(error?.extensions?.code);
    if (res.status === 401 || res.status === 403 || [401, 403].includes(error?.extensions?.status_code) && !body?.data) throw refused();
    if (code === "DAILY_LIMIT_EXCEEDED") throw new HttpError(429, "{tool}'s daily number of requests is used up: try again tomorrow", { tool: "monday.com" });
    if (/max_?complexity_?exceeded/i.test(code)) throw new TooHeavy();
    if (res.status === 429 || /exhausted|rate_?limit|concurrency/i.test(code)) {
      if (i >= TRIES) throw new HttpError(429, "{tool} asks to slow down: try again in a few minutes", { tool: "monday.com" });
      const told = [error?.extensions?.retry_in_seconds, res.headers.get("retry-after") ?? undefined].map(Number).find((n) => Number.isFinite(n) && n >= 0);
      await wait(Math.min(60, told ?? 2 ** i) * 1000);
      continue;
    }
    // An answer may come with errors about a part of it only: what was asked for tells.
    if (!res.ok || !body?.data || Object.values(body.data).every((v) => v === null)) {
      throw new HttpError(502, "{tool} answered with an error ({status})", { tool: "monday.com", status: code.slice(0, 60) || res.status });
    }
    return body.data;
  }
}

const VALUES = `fragment Values on ColumnValue {
  id type text
  ... on StatusValue { label is_done }
  ... on PeopleValue { persons_and_teams { id kind } }
  ... on DateValue { date }
  ... on TimelineValue { from to }
  ... on CheckboxValue { checked }
  ... on NumbersValue { number }
  ... on DropdownValue { values { label } }
  ... on TagsValue { tags { name } }
  ... on LinkValue { url url_text }
  ... on DependencyValue { display_value linked_item_ids }
  ... on BoardRelationValue { display_value linked_item_ids }
  ... on MirrorValue { display_value }
  ... on FormulaValue { display_value }
  ... on FileValue { files { __typename ... on FileLinkValue { name url } } }
}`;
const UPDATE = `fragment Post on Update {
  id body created_at creator { name } assets { id name url file_size }
  replies { body created_at creator { name } assets { id name url file_size } }
}`;
const ITEM = `fragment Row on Item {
  id name created_at
  column_values { ...Values }
  assets { id name url file_size }
  updates(limit: ${UPDATES}) { ...Post }
}`;
const ITEMS = `cursor items { ...Row group { title } subitems { ...Row } }`;

/** Every query sent, valid against the schema monday.com publishes for this version. */
export const QUERIES = {
  boards: `query ($page: Int!) { boards(limit: 100, page: $page, order_by: used_at) { id name type workspace { name } } }`,
  board: `query ($id: [ID!]) { boards(ids: $id) { id name description groups { title } columns { id title type archived settings } } }`,
  first: `query ($id: [ID!], $limit: Int!) { boards(ids: $id) { items_page(limit: $limit) { ${ITEMS} } } } ${ITEM} ${UPDATE} ${VALUES}`,
  next: `query ($cursor: String!, $limit: Int!) { next_items_page(cursor: $cursor, limit: $limit) { ${ITEMS} } } ${ITEM} ${UPDATE} ${VALUES}`,
  updates: `query ($id: [ID!], $page: Int!) { items(ids: $id) { updates(limit: 100, page: $page) { ...Post } } } ${UPDATE}`,
  users: `query ($ids: [ID!]) { users(ids: $ids, limit: 100) { id name email } }`,
  asset: `query ($id: [ID!]!) { assets(ids: $id) { public_url } }`,
};

export interface MondayBoard {
  id: string;
  name: string;
  description?: string | null;
  groups: Json[];
  columns: Json[];
  items: Json[];
}

/** The labels of a status column, from its settings. */
function labelsOf(column: Json): SourceStatus[] {
  let settings = column.settings;
  if (typeof settings === "string") {
    try {
      settings = JSON.parse(settings);
    } catch {
      settings = null;
    }
  }
  const labels = settings?.labels;
  const read: SourceStatus[] = Array.isArray(labels)
    ? list(labels).filter((l) => l.is_deactivated !== true).sort((a, b) => Number(a.index) - Number(b.index))
      .map((l) => ({ name: text(l.label).trim(), status: l.is_done === true ? "done" as const : guessStatus(text(l.label)) }))
    : Object.values(labels ?? {}).map((l) => ({ name: text(l).trim(), status: guessStatus(text(l)) }));
  return read.filter((s) => s.name);
}

const named = (columns: Json[], types: string[], names: string[]) => columns.find((c) => types.includes(c.type) && names.includes(norm(c.title)));

/** What each column of a board goes to, by its type then its name. */
function rolesOf(columns: Json[]) {
  const priority = named(columns, ["status", "dropdown"], PRIORITY_NAMES);
  const timeline = columns.find((c) => c.type === "timeline");
  const start = named(columns, ["date"], START_NAMES);
  const due = named(columns, ["date"], DUE_NAMES) ?? (timeline ? undefined : columns.find((c) => c.type === "date" && c !== start));
  return {
    priority, start, due,
    // The timeline is used up when it gives both dates; else it also stays a field.
    timeline,
    status: named(columns, ["status"], STATUS_NAMES) ?? columns.find((c) => c.type === "status" && c !== priority),
    people: named(columns, ["people", "person"], PEOPLE_NAMES) ?? columns.find((c) => ["people", "person"].includes(c.type)),
    points: named(columns, ["numbers"], POINTS),
    notes: named(columns, ["long_text", "text"], NOTE_NAMES),
    tags: columns.find((c) => c.type === "tags"),
  };
}

const peopleIn = (v: Json | undefined) => list(v?.persons_and_teams).filter((p) => p.kind === "person").map((p) => text(p.id));

/** Columns that are not data of the item: what monday.com fills by itself, or its other parts. */
const SKIPPED = ["name", "subtasks", "button", "item_id", "last_updated", "creation_log", "dependency", "file", "auto_number", "group", "integration", "direct_doc"];

/** A column's value as a field's. */
function fieldValueOf(v: Json): SourceValue | undefined {
  switch (v.type) {
    case "checkbox": return v.checked === true ? true : undefined;
    case "numbers": return typeof v.number === "number" ? v.number : undefined;
    case "date": return day(v.date) ?? undefined;
    case "status": return text(v.label).trim() || undefined;
    case "dropdown": {
      const labels = list(v.values).map((x) => text(x.label).trim()).filter(Boolean);
      return labels.length ? labels : undefined;
    }
    case "link": {
      const url = text(v.url);
      return !url ? undefined : text(v.url_text) && v.url_text !== url ? `${text(v.url_text)} ${url}` : url;
    }
    default: return (text(v.display_value) || text(v.text)).trim().slice(0, 20_000) || undefined;
  }
}

function fieldOf(c: Json): SourceField {
  const base = { id: text(c.id), name: text(c.title).slice(0, 80) || "?" };
  switch (c.type) {
    case "checkbox": return { ...base, type: "checkbox" };
    case "numbers": return { ...base, type: "number" };
    case "date": return { ...base, type: "date" };
    case "long_text": return { ...base, type: "textarea" };
    case "status": case "dropdown": return listField(base.id, base.name, unique(labelsOf(c).map((l) => l.name)), c.type === "dropdown");
    default: return { ...base, type: "text" };
  }
}

const author = (x: Json) => text(x.creator?.name) || "?";
const comment = (x: Json): SourceComment => ({ author: author(x), date: text(x.created_at) || null, text: htmlToMarkdown(text(x.body).replace(/[\u200b\ufeff]/g, "")) });

function commentsOf(item: Json): SourceComment[] {
  return list(item.updates).flatMap((u) => [u, ...list(u.replies)]).map(comment).filter((c) => c.text)
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
}

/** The files of an item and of its updates, once each, and the links its file columns hold. */
function filesOf(item: Json): SourceAttachment[] {
  const files = new Map<string, SourceAttachment>();
  const updates = list(item.updates).flatMap((u) => [u, ...list(u.replies)]);
  for (const a of [...list(item.assets), ...updates.flatMap((u) => list(u.assets))]) {
    files.set(text(a.id), { id: text(a.id), name: (text(a.name) || "file").slice(0, 255), url: text(a.url), size: typeof a.file_size === "number" ? a.file_size : null, upload: true });
  }
  const links = list(item.column_values).flatMap((v) => list(v.files)).filter((f) => /^https?:/i.test(text(f.url)))
    .map((f): SourceAttachment => ({ name: (text(f.name) || "link").slice(0, 255), url: text(f.url), size: null, upload: false }));
  return [...files.values(), ...links];
}

/** Boards read from the API, with their people's names and e-mails, as a Source. */
export function mondaySource(boards: MondayBoard[], users: Map<string, SourcePerson>, lang: Locale): Source {
  const none = noStatus(lang);
  // The item that now stands for each sub-item, in any of the boards.
  const standsFor = new Map(boards.flatMap((b) => b.items.flatMap((i) => list(i.subitems).map((s) => [text(s.id), text(i.id)] as const))));
  const usedPeople = new Map<string, SourcePerson>();
  const person = (id: string) => users.get(id) ?? { id: `monday:${id}`, name: "?", email: null };

  const projects = boards.map((b): SourceProject => {
    const columns = b.columns.filter((c) => c.archived !== true);
    const role = rolesOf(columns);
    const labels = role.status ? labelsOf(role.status) : [];
    const groups = unique(b.groups.map((g) => text(g.title).trim()).filter(Boolean));
    const used = new Set([role.priority, role.start, role.due, role.status, role.points, role.notes, role.tags].filter(Boolean).map((c) => text(c!.id)));
    if (role.timeline && !role.due && !role.start) used.add(text(role.timeline.id));
    const rest = columns.filter((c) => !SKIPPED.includes(c.type) && !used.has(text(c.id)));

    const tasks = b.items.map((i): SourceTask => {
      const values = new Map(list(i.column_values).map((v) => [text(v.id), v]));
      const of = (c: Json | undefined) => (c ? values.get(text(c.id)) : undefined);
      const group = text(i.group?.title).trim();
      const fields: Record<string, SourceValue> = {};
      if (role.status && group) fields[GROUP] = group;
      const [owner, ...others] = peopleIn(of(role.people));
      for (const c of rest) {
        const v = of(c);
        // The column of the owner only says more when there are several, or a team.
        const value = !v || (c === role.people && !others.length && list(v.persons_and_teams).length <= 1 && owner) ? undefined : fieldValueOf(v);
        if (value !== undefined) fields[text(c.id)] = value;
      }
      const priority = text(of(role.priority)?.label) || text(of(role.priority)?.text);
      // A priority with words of one's own stays readable.
      if (priority && priorityOf(priority) === null) fields[text(role.priority!.id)] = priority;
      if (day(i.created_at)) fields[CREATED] = day(i.created_at)!;
      if (owner) usedPeople.set(owner, person(owner));
      const subitems = list(i.subitems);
      const all = [i, ...subitems];
      const linked = (type: string) => unique(all.flatMap((x) => list(x.column_values)).filter((v) => v.type === type)
        .flatMap((v) => (Array.isArray(v.linked_item_ids) ? v.linked_item_ids.map(text) : []))
        .map((id) => standsFor.get(id) ?? id)).filter((id) => id !== text(i.id)).map((id) => `monday:${id}`);
      const status = text(of(role.status)?.label).trim();
      return {
        id: `monday:${text(i.id)}`,
        title: text(i.name),
        description: text(of(role.notes)?.text).trim(),
        status: role.status ? labels.find((l) => norm(l.name) === norm(status))?.name ?? (status || none) : group || none,
        assignee: owner ? person(owner).id : null,
        dueDate: day(of(role.due)?.date) ?? day(of(role.timeline)?.to),
        startDate: day(of(role.start)?.date) ?? day(of(role.timeline)?.from),
        priority: priorityOf(priority),
        points: asNumber(of(role.points)?.number ?? ""),
        labels: list(of(role.tags)?.tags).map((t) => text(t.name)).filter(Boolean),
        items: subitems.map((s) => {
          const own = list(s.column_values);
          const who = unique(own.flatMap(peopleIn)).map((id) => person(id).name).filter((n) => n !== "?").join(", ");
          const due = own.map((v) => day(v.type === "timeline" ? v.to : v.type === "date" ? v.date : null)).find(Boolean) ?? null;
          return { text: lineOf(text(s.name), who, due), done: own.some((v) => v.type === "status" && (v.is_done === true || guessStatus(text(v.label)) === "done")) };
        }),
        comments: [...commentsOf(i), ...subitems.flatMap((s) => commentsOf(s).map((c) => ({ ...c, text: partText(text(s.name), c.text) })))]
          .sort((x, y) => (x.date ?? "").localeCompare(y.date ?? "")),
        attachments: all.flatMap(filesOf),
        fields,
        waitsFor: linked("dependency"),
        related: linked("board_relation"),
      };
    });
    return finish({
      id: `monday:${b.id}`, name: b.name, description: b.description ?? "",
      statusName: role.status ? text(role.status.title) : null,
      statuses: role.status ? inOrder(labels) : groups.map((name) => ({ name, status: guessStatus(name) })),
      fields: [
        listField(GROUP, tr(lang, "Group"), groups), ...rest.map(fieldOf), ...(role.priority ? [fieldOf(role.priority)] : []),
        { id: CREATED, name: tr(lang, "Created in monday.com"), type: "date" },
      ],
      tasks,
    }, lang);
  });
  return { people: [...usedPeople.values()], projects };
}

/** A board with all its items. */
async function readBoard(c: Credentials, id: string, count: { left: number }): Promise<MondayBoard> {
  if (!ID.test(id)) throw new HttpError(400, "Unknown project: {id}", { id });
  const board = list((await ask(c, QUERIES.board, { id: [id] })).boards)[0];
  if (!board) throw new HttpError(400, "Unknown project: {id}", { id });
  const items: Json[] = [];
  let limit = PAGE;
  let cursor: string | null = null;
  do {
    let page: Json | undefined;
    try {
      page = cursor === null ? list((await ask(c, QUERIES.first, { id: [id], limit })).boards)[0]?.items_page : (await ask(c, QUERIES.next, { cursor, limit })).next_items_page;
    } catch (err) {
      if (!(err instanceof TooHeavy)) throw err;
      if (limit === 1) throw new HttpError(502, "{tool} answered with an error ({status})", { tool: "monday.com", status: "complexity" });
      limit = Math.ceil(limit / 2);
      continue;
    }
    if (!page || !Array.isArray(page.items)) throw new HttpError(502, "{tool} answered with an error ({status})", { tool: "monday.com", status: "items" });
    items.push(...list(page.items).filter((i) => ID.test(text(i.id))));
    if (items.length > count.left) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
    cursor = text(page.cursor);
  } while (cursor !== "");
  count.left -= items.length;
  // Items with many updates only came with the latest.
  for (const i of items.flatMap((x) => [x, ...list(x.subitems)])) {
    if (list(i.updates).length < UPDATES) continue;
    const all: Json[] = [];
    for (let page = 1; page <= 100; page++) {
      const updates = list(list((await ask(c, QUERIES.updates, { id: [text(i.id)], page })).items)[0]?.updates);
      all.push(...updates);
      if (updates.length < 100) break;
    }
    i.updates = all;
  }
  return { id, name: text(board.name) || id, description: text(board.description), groups: list(board.groups), columns: list(board.columns), items };
}

async function readUsers(c: Credentials, boards: MondayBoard[]): Promise<Map<string, SourcePerson>> {
  const ids = unique(boards.flatMap((b) => b.items).flatMap((i) => [i, ...list(i.subitems)]).flatMap((i) => list(i.column_values)).flatMap(peopleIn)).filter((id) => ID.test(id));
  const users = new Map<string, SourcePerson>();
  for (let n = 0; n < ids.length; n += 100) {
    for (const u of list((await ask(c, QUERIES.users, { ids: ids.slice(n, n + 100) })).users)) {
      users.set(text(u.id), { id: `monday:${text(u.id)}`, name: text(u.name) || "?", email: text(u.email).toLowerCase() || null });
    }
  }
  return users;
}

// ---------------------------------------------------------------------------
// The Excel export

/** The first cell of the headers of sub-items, in monday.com's languages we speak. */
const SUBITEMS = ["subitems", "sub-items", "sous-elements", "subelementos", "subitens", "unterelemente", "sottoelementi", "elementi secondari"];
const filled = (row: string[] | undefined) => (row ?? []).filter((c) => c.trim()).length;
const cellAt = (row: string[], i: number) => (i < 0 ? "" : (row[i] ?? "").trim());

interface Line { group: string; row: string[]; subs: { header: string[]; row: string[] }[] }

/**
 * The items of an exported board. The sheet has the board's name, then for each group its title alone on a line, the
 * header, and the items; the sub-items of an item follow it under a header of their own, their first cell empty.
 */
export function boardLines(rows: string[][]): { name: string; header: string[]; lines: Line[]; groups: string[] } | null {
  const isTitle = (r: string[] | undefined) => filled(r) === 1 && Boolean(r![0]?.trim());
  const at = rows.findIndex((r, i) => filled(r) >= 2 && Boolean(r[0]?.trim()) && isTitle(rows.slice(0, i).findLast((x) => filled(x))));
  if (at < 0) return null;
  const header = rows[at].map((c) => c.trim());
  const same = (r: string[]) => header.every((h, i) => h === (r[i] ?? "").trim()) && filled(r) === filled(header);
  const lines: Line[] = [];
  const groups: string[] = [];
  let title = "";
  let group = "";
  let sub: string[] | null = null;
  rows.forEach((r, i) => {
    if (!filled(r)) {
      sub = null;
      return;
    }
    if (i < at) {
      title = r[0].trim();
      return;
    }
    if (same(r)) {
      // The line above was the group's title, not an item with a name only.
      if (i > at && lines.length && filled(lines.at(-1)!.row) === 1 && isTitle(rows.slice(0, i).findLast((x) => filled(x)))) title = lines.pop()!.row[0].trim();
      group = title;
      if (!groups.includes(group)) groups.push(group);
      sub = null;
    } else if (r[0]?.trim() && SUBITEMS.includes(norm(r[0])) && filled(r) >= 2) sub = r.map((c) => c.trim());
    else if (r[0]?.trim()) {
      sub = null;
      lines.push({ group, row: r, subs: [] });
    } else if (sub && r[1]?.trim() && lines.length) lines.at(-1)!.subs.push({ header: sub, row: r });
    // Else the line of totals under a group.
  });
  return { name: rows.find((r) => filled(r))![0].trim(), header, lines, groups };
}

/** The updates of the export's other sheet, by the id and by the name of their item. */
function updatesOf(sheets: { rows: string[][] }[], monthFirst: boolean): Map<string, SourceComment[]> {
  const out = new Map<string, SourceComment[]>();
  for (const s of sheets) {
    const at = s.rows.findIndex((r) => r.some((c) => norm(c) === "update content"));
    if (at < 0) continue;
    const head = s.rows[at].map((c) => norm(c));
    const [id, name, user, date, body] = [["item id"], ["item name"], ["user", "author", "created by"], ["created at", "date"], ["update content"]].map((words) => head.findIndex((h) => words.includes(h)));
    for (const r of s.rows.slice(at + 1)) {
      const said = cellAt(r, body);
      if (!said) continue;
      const c: SourceComment = { author: cellAt(r, user) || "?", date: csvDate(cellAt(r, date), monthFirst), text: said };
      for (const key of [cellAt(r, id) && `id:${cellAt(r, id)}`, `name:${cellAt(r, name)}`]) if (key) out.set(key, [...(out.get(key) ?? []), c]);
    }
  }
  for (const list of out.values()) list.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
  return out;
}

/** An exported board (its sheets) as a Source. */
export function mondayExport(sheets: { name: string; rows: string[][] }[], lang: Locale): Source {
  const notOne = () => new HttpError(400, "This is not a monday.com board exported to Excel");
  const people = new Map<string, SourcePerson>();
  const isUpdates = (s: { rows: string[][] }) => s.rows.some((r) => r.some((c) => norm(c) === "update content"));
  const none = noStatus(lang);
  const projects = sheets.filter((s) => !isUpdates(s)).flatMap((s): SourceProject[] => {
    const board = boardLines(s.rows);
    if (!board?.lines.length) return [];
    const { header, lines } = board;
    const names = header.map((h) => norm(h));
    const find = (words: string[]) => names.findIndex((n, i) => i > 0 && words.includes(n));
    const ends = (words: string[]) => names.findIndex((n) => words.some((w) => n.endsWith(` - ${w}`)));
    const dueNamed = find(DUE_NAMES);
    const to = ends(["end", "fin", "fim", "ende", "fine"]);
    const from = ends(["start", "debut", "inicio", "beginn", "inizio"]);
    const at = {
      id: names.findIndex((n) => n.startsWith("item id")), status: find(STATUS_NAMES), people: find(PEOPLE_NAMES), priority: find(PRIORITY_NAMES), points: find(POINTS),
      due: dueNamed >= 0 ? dueNamed : to >= 0 ? to : find(DATE_NAMES), start: find(START_NAMES) >= 0 ? find(START_NAMES) : from, notes: find(NOTE_NAMES), tags: find(TAG_NAMES), subs: find(SUBITEMS),
    };
    const known = new Set(Object.values(at));
    const custom = header.map((h, i) => ({ i, name: h })).filter((c) => c.i > 0 && c.name && !known.has(c.i));
    const monthFirst = usesMonthFirst(lines.flatMap((l) => [cellAt(l.row, at.due), cellAt(l.row, at.start)]));
    const updates = updatesOf(sheets, monthFirst);
    const seen = new Map<string, number>();
    const statuses: SourceStatus[] = [];
    const key = norm(board.name);
    const tasks = lines.map((l): SourceTask => {
      const title = cellAt(l.row, 0);
      // Without its id, an item is known by its name in the board: the same file imported again adds nothing.
      let id = cellAt(l.row, at.id);
      const count = (seen.get(id || title) ?? 0) + 1;
      seen.set(id || title, count);
      if (!id) id = `${createHash("sha256").update(`${key}\u0000${title}`).digest("hex").slice(0, 24)}${count > 1 ? `#${count}` : ""}`;
      const status = cellAt(l.row, at.status);
      if (status && !statuses.some((x) => norm(x.name) === norm(status))) statuses.push({ name: status, status: guessStatus(status) });
      const everyone = cellAt(l.row, at.people).split(",").map((x) => x.trim()).filter(Boolean);
      const who = everyone[0] ? `monday:${norm(everyone[0])}` : null;
      if (who && !people.has(who)) people.set(who, { id: who, name: everyone[0], email: everyone[0].includes("@") ? everyone[0].toLowerCase() : null });
      const fields: Record<string, SourceValue> = {};
      if (at.status >= 0 && l.group) fields[GROUP] = l.group;
      for (const c of custom) if (cellAt(l.row, c.i)) fields[`xlsx${c.i}`] = cellAt(l.row, c.i);
      if (everyone.length > 1) fields[`xlsx${at.people}`] = everyone.join(", ");
      const priority = cellAt(l.row, at.priority);
      if (priority && priorityOf(priority) === null) fields[`xlsx${at.priority}`] = priority;
      return {
        id: `monday:${id}`,
        title,
        description: cellAt(l.row, at.notes),
        status: at.status >= 0 ? status || none : l.group || none,
        assignee: who,
        dueDate: csvDate(cellAt(l.row, at.due), monthFirst),
        startDate: csvDate(cellAt(l.row, at.start), monthFirst),
        priority: priorityOf(priority),
        points: cellAt(l.row, at.points) ? asNumber(cellAt(l.row, at.points)) : null,
        labels: cellAt(l.row, at.tags).split(",").map((t) => t.trim()).filter(Boolean),
        // Exported without their lines, sub-items are only named in a column.
        items: !l.subs.length ? cellAt(l.row, at.subs).split(", ").filter(Boolean).map((name) => ({ text: lineOf(name, "", null), done: false })) : l.subs.map((x) => {
          const h = x.header.map((c) => norm(c));
          const pick = (words: string[]) => cellAt(x.row, h.findIndex((n, i) => i > 1 && words.includes(n)));
          return {
            text: lineOf(cellAt(x.row, 1), pick(PEOPLE_NAMES), csvDate(pick(DUE_NAMES) || pick(DATE_NAMES), monthFirst)),
            done: guessStatus(pick(STATUS_NAMES)) === "done",
          };
        }),
        // By name only when the board does not give the items' ids.
        comments: (at.id >= 0 ? updates.get(`id:${id}`) : count === 1 ? updates.get(`name:${title}`) : undefined) ?? [],
        attachments: [],
        fields,
      };
    });
    const columnField = (i: number): SourceField => ({ id: `xlsx${i}`, name: header[i].slice(0, 80), ...inferType(lines.map((l) => cellAt(l.row, i))) });
    return [finish({
      id: `monday:name:${key}`, name: board.name,
      statusName: at.status >= 0 ? header[at.status] : null,
      statuses: at.status >= 0 ? inOrder(statuses) : board.groups.filter(Boolean).map((name) => ({ name, status: guessStatus(name) })),
      fields: [
        listField(GROUP, tr(lang, "Group"), board.groups.filter(Boolean)), ...custom.map((c) => columnField(c.i)),
        ...[at.people, at.priority].filter((i) => i >= 0).map((i): SourceField => ({ id: `xlsx${i}`, name: header[i].slice(0, 80), type: "text" })),
      ],
      tasks,
    }, lang)];
  });
  if (!projects.length) throw notOne();
  return { people: [...people.values()], projects };
}

// ---------------------------------------------------------------------------

export const monday: Importer = {
  id: "monday",
  name: "monday.com",
  file: {
    extensions: [".xlsx"],
    help: "In monday.com, open the board's menu, then More actions › Export board to Excel, with its updates or its subitems. Files are not in the export; the connection brings them.",
    read: (buf, _name, lang) => mondayExport(readXlsx(buf), lang),
  },
  api: {
    credentials: [{ id: "token", label: "Token", secret: true }],
    help: "In monday.com, click your picture › Developers › API token › Show, and copy your personal token. monday.com limits the requests per day (200 on its free plan): each file copied takes one.",
    async projects(c) {
      const out: { id: string; name: string }[] = [];
      for (let page = 1; out.length < 500 && page <= 50; page++) {
        const boards = list((await ask(c, QUERIES.boards, { page })).boards);
        // Documents and the boards holding sub-items are listed too.
        out.push(...boards.filter((b) => b.type === "board").map((b) => ({ id: text(b.id), name: b.workspace?.name ? `${text(b.name)} (${text(b.workspace.name)})` : text(b.name) })));
        if (boards.length < 100) break;
      }
      return out;
    },
    async read(c, ids, lang) {
      const count = { left: MAX_MIGRATION_TASKS };
      const boards: MondayBoard[] = [];
      for (const id of ids) boards.push(await readBoard(c, id, count));
      return mondaySource(boards, await readUsers(c, boards), lang);
    },
    async download(c, a, maxBytes) {
      if (!a.upload || !ID.test(a.id ?? "")) return null;
      const url = text(list((await ask(c, QUERIES.asset, { id: [a.id] })).assets)[0]?.public_url);
      const host = URL.canParse(url) ? new URL(url).hostname : "";
      return FILE_HOST.test(host) ? answerFile(() => toolFetch([host], url), maxBytes) : null;
    },
  },
};
