/**
 * The importers of the migration (migrate.ts): each reads its tool's export file, or its API with a token the person
 * gives for the time of the import (never stored, never logged), into a Source. Requests go only to the tool's own
 * hosts, over HTTPS; a redirect is followed only to another of them.
 */
import { createHash } from "node:crypto";
import { HttpError } from "./errors.js";
import { tr, type Locale } from "./i18n.js";
import { csvRows, norm, parseDate, parseItems } from "./pipe-io.js";
import { readXlsx } from "./xlsx.js";
import {
  guessStatus, priorityOf,
  type ProjectRef, type Source, type SourceAttachment, type SourceField, type SourcePerson, type SourceProject, type SourceTask, type SourceValue,
} from "./migrate.js";
import type { FieldType } from "./pipeTypes.js";

export type Credentials = Record<string, string>;

export interface Credential {
  id: string;
  /** Untranslated label (shown through the translations). */
  label: string;
  secret: boolean;
}

export interface Download {
  data: Buffer;
  mime: string;
}

export interface Importer {
  id: string;
  /** The tool's name (never translated). */
  name: string;
  file?: {
    /** Extensions accepted (with the dot). */
    extensions: string[];
    /** Untranslated: how to export from the tool. */
    help: string;
    read(buf: Buffer, name: string, lang: Locale): Source;
  };
  api?: {
    credentials: Credential[];
    /** Untranslated: where to get the token. */
    help: string;
    projects(c: Credentials): Promise<ProjectRef[]>;
    read(c: Credentials, ids: string[], lang: Locale): Promise<Source>;
    /** An attachment stored by the tool; null when it cannot be downloaded. */
    download?(c: Credentials, a: SourceAttachment, maxBytes: number): Promise<Download | null>;
  };
}

// ---------------------------------------------------------------------------
// Requests to the tools

/** The way out to the tools' APIs, replaced in the tests. */
export const migrationTransport = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
};

const TIMEOUT_MS = 30_000;

/**
 * A request to one of `hosts` (the URL is rebuilt on the allowed host, so nothing else is ever reached). Redirects
 * are followed, three at most, and only to another allowed host; headers (credentials) are kept only on the same
 * host.
 */
export async function toolFetch(hosts: readonly string[], url: string, init: RequestInit = {}, redirects = 3): Promise<Response> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new HttpError(400, "Invalid address");
  }
  const host = hosts.find((h) => h === u.hostname.toLowerCase());
  if (u.protocol !== "https:" || !host || u.port) throw new HttpError(400, "This address is not one of the tool's");
  const target = `https://${host}${u.pathname}${u.search}`;
  const res = await migrationTransport.fetch(target, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status >= 300 && res.status < 400 && res.headers.get("location") && redirects > 0) {
    const next = new URL(res.headers.get("location")!, target);
    const same = next.hostname.toLowerCase() === host;
    return toolFetch(hosts, next.toString(), same ? init : { method: init.method }, redirects - 1);
  }
  return res;
}

/** A JSON answer of a tool; its errors said without the address (which may hold the token). */
async function toolJson(tool: string, hosts: readonly string[], url: string, init: RequestInit = {}): Promise<unknown> {
  let res: Response;
  try {
    res = await toolFetch(hosts, url, init);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, "{tool} did not answer", { tool });
  }
  if (res.status === 401 || res.status === 403) throw new HttpError(400, "{tool} refused the connection: check the token", { tool });
  if (res.status === 429) throw new HttpError(429, "{tool} asks to slow down: try again in a few minutes", { tool });
  if (!res.ok) throw new HttpError(502, "{tool} answered with an error ({status})", { tool, status: res.status });
  try {
    return await res.json();
  } catch {
    throw new HttpError(502, "{tool} did not answer", { tool });
  }
}

/** A file stored by a tool, at most `maxBytes` long; null when it cannot be had. */
async function toolFile(hosts: readonly string[], url: string, init: RequestInit, maxBytes: number): Promise<Download | null> {
  try {
    const res = await toolFetch(hosts, url, init);
    if (!res.ok || !res.body) return null;
    if (Number(res.headers.get("content-length") ?? 0) > maxBytes) return null;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxBytes) return null;
      chunks.push(Buffer.from(chunk));
    }
    return { data: Buffer.concat(chunks), mime: (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0].slice(0, 120) };
  } catch {
    return null;
  }
}

/** Text of a file: UTF-8 (its BOM dropped), else Latin-1 (old spreadsheets). */
export function fileText(buf: Buffer): string {
  const utf8 = buf.toString("utf8").replace(/^\uFEFF/, "");
  return utf8.includes("\uFFFD") ? buf.toString("latin1") : utf8;
}

const baseName = (name: string) => name.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "") || "Import";

// ---------------------------------------------------------------------------
// Trello

interface TrelloCard {
  id: string;
  name: string;
  desc?: string;
  idList: string;
  due?: string | null;
  start?: string | null;
  closed?: boolean;
  pos?: number;
  idMembers?: string[];
  idLabels?: string[];
  labels?: { id?: string; name?: string; color?: string | null }[];
  attachments?: { id: string; name?: string; url?: string; bytes?: number | null; isUpload?: boolean }[];
  customFieldItems?: { idCustomField: string; idValue?: string | null; value?: { text?: string; number?: string; date?: string; checked?: string } | null }[];
}

export interface TrelloBoard {
  id?: string;
  name?: string;
  desc?: string;
  lists?: { id: string; name: string; closed?: boolean; pos?: number }[];
  cards?: TrelloCard[];
  checklists?: { id: string; idCard: string; pos?: number; checkItems?: { name: string; state: string; pos?: number }[] }[];
  actions?: { id?: string; type: string; date: string; data?: { text?: string; card?: { id: string } }; memberCreator?: { fullName?: string } }[];
  members?: { id: string; fullName?: string; username?: string }[];
  labels?: { id: string; name?: string; color?: string | null }[];
  customFields?: { id: string; name: string; type: string; options?: { id: string; value?: { text?: string } }[] }[];
}

const TRELLO_HOSTS = ["api.trello.com", "trello.com", "trello-attachments.s3.amazonaws.com"] as const;
const TRELLO_ID = /^[A-Za-z0-9]{8,24}$/;

const isBoard = (b: unknown): b is TrelloBoard => Boolean(b) && Array.isArray((b as TrelloBoard).cards) && Array.isArray((b as TrelloBoard).lists);

const TRELLO_FIELD_TYPES: Record<string, FieldType> = { "text": "text", "number": "number", "date": "date", "checkbox": "checkbox", "list": "select" };

/** A board's custom fields, as fields (a list keeps its options). */
function trelloFields(b: TrelloBoard): SourceField[] {
  return (b.customFields ?? []).map((f) => ({
    id: f.id,
    name: f.name,
    type: TRELLO_FIELD_TYPES[f.type] ?? "text",
    ...(f.type === "list" ? { options: (f.options ?? []).map((o) => o.value?.text ?? "").filter(Boolean).slice(0, 50) } : {}),
  }));
}

/** A card's custom field values. */
function trelloValues(b: TrelloBoard, c: TrelloCard): Record<string, SourceValue> {
  const out: Record<string, SourceValue> = {};
  for (const item of c.customFieldItems ?? []) {
    const def = b.customFields?.find((f) => f.id === item.idCustomField);
    if (!def) continue;
    const v = item.value ?? {};
    if (def.type === "list") {
      const text = def.options?.find((o) => o.id === item.idValue)?.value?.text;
      if (text) out[def.id] = text;
    } else if (def.type === "checkbox") out[def.id] = v.checked === "true";
    else if (def.type === "number" && v.number !== undefined) out[def.id] = Number(v.number);
    else if (def.type === "date" && v.date) out[def.id] = v.date.slice(0, 10);
    else if (v.text) out[def.id] = v.text;
  }
  return out;
}

/** One Trello card, as a task. */
function trelloTask(b: TrelloBoard, c: TrelloCard, ctx: { lists: Map<string, string>; checklists: Map<string, { name: string; state: string; pos?: number }[]>; comments: Map<string, SourceTask["comments"]>; names: Map<string, string>; lang: Locale }): SourceTask {
  type Label = { name?: string; color?: string | null };
  const labelNames = (c.labels ?? (c.idLabels ?? []).map((id): Label => b.labels?.find((l) => l.id === id) ?? {}))
    .map((l) => (l.name?.trim() || l.color || "").slice(0, 60)).filter(Boolean);
  const [assignee, ...others] = c.idMembers ?? [];
  let description = c.desc ?? "";
  if (others.length) {
    description += `${description ? "\n\n" : ""}${tr(ctx.lang, "Also on this card in Trello: {names}", { names: others.map((id) => ctx.names.get(id) ?? "?").join(", ") })}`;
  }
  return {
    id: `trello:${c.id}`,
    title: c.name,
    description,
    status: ctx.lists.get(c.idList)!,
    assignee: assignee ? `trello:${assignee}` : null,
    dueDate: c.due ? c.due.slice(0, 10) : null,
    startDate: c.start ? c.start.slice(0, 10) : null,
    priority: null,
    points: null,
    labels: labelNames,
    items: (ctx.checklists.get(c.id) ?? []).sort((x, y) => (x.pos ?? 0) - (y.pos ?? 0)).map((i) => ({ text: i.name.slice(0, 500), done: i.state === "complete" })),
    comments: ctx.comments.get(c.id) ?? [],
    attachments: (c.attachments ?? []).filter((a) => a.url).map((a) => ({
      name: (a.name || a.url!.replace(/^.*\//, "")).slice(0, 255), url: a.url!, size: a.bytes ?? null, upload: Boolean(a.isUpload),
    })),
    fields: trelloValues(b, c),
  };
}

/** Trello boards (exported as JSON, or read through the API) as a Source: open cards of open lists. */
export function trelloSource(boards: TrelloBoard[], lang: Locale): Source {
  const people = new Map<string, SourcePerson>();
  const projects: SourceProject[] = boards.map((b, i) => {
    for (const m of b.members ?? []) people.set(m.id, { id: `trello:${m.id}`, name: m.fullName || m.username || "?", email: null });
    const names = new Map((b.members ?? []).map((m) => [m.id, m.fullName || m.username || "?"]));
    const openLists = (b.lists ?? []).filter((l) => !l.closed).sort((x, y) => (x.pos ?? 0) - (y.pos ?? 0));
    const lists = new Map(openLists.map((l) => [l.id, l.name]));
    const checklists = new Map<string, { name: string; state: string; pos?: number }[]>();
    for (const c of [...(b.checklists ?? [])].sort((x, y) => (x.pos ?? 0) - (y.pos ?? 0))) {
      checklists.set(c.idCard, [...(checklists.get(c.idCard) ?? []), ...(c.checkItems ?? [])]);
    }
    const comments = new Map<string, SourceTask["comments"]>();
    for (const a of [...(b.actions ?? [])].sort((x, y) => x.date.localeCompare(y.date))) {
      const card = a.data?.card?.id;
      if (a.type !== "commentCard" || !card || !a.data?.text) continue;
      comments.set(card, [...(comments.get(card) ?? []), { author: a.memberCreator?.fullName ?? "?", date: a.date, text: a.data.text }]);
    }
    const cards = (b.cards ?? []).filter((c) => !c.closed && lists.has(c.idList))
      .sort((x, y) => openLists.findIndex((l) => l.id === x.idList) - openLists.findIndex((l) => l.id === y.idList) || (x.pos ?? 0) - (y.pos ?? 0));
    return {
      id: `trello:${b.id ?? i}`,
      name: b.name || `Trello ${i + 1}`,
      description: b.desc ?? "",
      statuses: openLists.map((l) => ({ name: l.name })),
      fields: trelloFields(b),
      tasks: cards.map((c) => trelloTask(b, c, { lists, checklists, comments, names, lang })),
    };
  });
  return { people: [...people.values()], projects };
}

const trelloQuery = (c: Credentials, params: Record<string, string>) => {
  const key = (c.key ?? "").trim();
  const token = (c.token ?? "").trim();
  if (!/^[A-Za-z0-9]{16,64}$/.test(key) || !/^[A-Za-z0-9]{16,256}$/.test(token)) throw new HttpError(400, "Enter the API key and the token");
  return new URLSearchParams({ ...params, key, token }).toString();
};

const BOARD_PARAMS = {
  fields: "name,desc",
  lists: "all",
  list_fields: "name,closed,pos",
  cards: "open",
  card_fields: "name,desc,idList,due,start,closed,idMembers,idLabels,labels,pos",
  card_attachments: "true",
  card_attachment_fields: "name,url,bytes,isUpload",
  card_customFieldItems: "true",
  checklists: "all",
  labels: "all",
  members: "all",
  member_fields: "fullName,username",
  customFields: "true",
  actions: "commentCard",
  actions_limit: "1000",
  action_memberCreator_fields: "fullName",
};

/** A board through the API, every comment included (pages of 1,000). */
async function trelloBoard(c: Credentials, id: string): Promise<TrelloBoard> {
  if (!TRELLO_ID.test(id)) throw new HttpError(400, "Unknown project: {id}", { id });
  const board = (await toolJson("Trello", TRELLO_HOSTS, `https://api.trello.com/1/boards/${id}?${trelloQuery(c, BOARD_PARAMS)}`)) as TrelloBoard;
  let page = board.actions ?? [];
  for (let i = 0; page.length === 1000 && i < 50; i++) {
    const before = page[page.length - 1].id ?? "";
    if (!TRELLO_ID.test(before)) break;
    page = (await toolJson("Trello", TRELLO_HOSTS, `https://api.trello.com/1/boards/${id}/actions?${trelloQuery(c, {
      filter: "commentCard", limit: "1000", before, memberCreator_fields: "fullName",
    })}`)) as NonNullable<TrelloBoard["actions"]>;
    board.actions = [...(board.actions ?? []), ...page];
  }
  return board;
}

export const trello: Importer = {
  id: "trello",
  name: "Trello",
  file: {
    extensions: [".json"],
    help: "In Trello, open the board's menu, then Print, export and share › Export as JSON.",
    read(buf, _name, lang) {
      let json: unknown;
      try {
        json = JSON.parse(fileText(buf));
      } catch {
        throw new HttpError(400, "This is not a Trello board exported as JSON");
      }
      if (!isBoard(json)) throw new HttpError(400, "This is not a Trello board exported as JSON");
      return trelloSource([json], lang);
    },
  },
  api: {
    credentials: [{ id: "key", label: "API key", secret: false }, { id: "token", label: "Token", secret: true }],
    help: "Get an API key and a token from trello.com/power-ups/admin (a Power-Up of yours, then API key › Token).",
    async projects(c) {
      const boards = (await toolJson("Trello", TRELLO_HOSTS, `https://api.trello.com/1/members/me/boards?${trelloQuery(c, { filter: "open", fields: "name" })}`)) as { id: string; name: string }[];
      return (Array.isArray(boards) ? boards : []).map((b) => ({ id: String(b.id), name: String(b.name ?? b.id) }));
    },
    async read(c, ids, lang) {
      const boards: TrelloBoard[] = [];
      for (const id of ids) boards.push(await trelloBoard(c, id));
      return trelloSource(boards, lang);
    },
    async download(c, a, maxBytes) {
      // Files stored by Trello are downloaded from its API, signed with the key and the token.
      const m = a.url.match(/^https:\/\/(?:api\.)?trello\.com\/1\/cards\/([A-Za-z0-9]{8,24})\/attachments\/([A-Za-z0-9]{8,24})\/download\/([^/?#]+)$/);
      if (!a.upload || !m) return null;
      const key = (c.key ?? "").trim();
      const token = (c.token ?? "").trim();
      return toolFile(TRELLO_HOSTS, `https://api.trello.com/1/cards/${m[1]}/attachments/${m[2]}/download/${m[3]}`, {
        headers: { authorization: `OAuth oauth_consumer_key="${key}", oauth_token="${token}"` },
      }, maxBytes);
    },
  },
};

// ---------------------------------------------------------------------------
// Spreadsheets (CSV, Excel): a generic file, one project per sheet

type Role = "id" | "title" | "description" | "status" | "assignee" | "dueDate" | "startDate" | "priority" | "points" | "labels" | "items";

const ROLES: [Role, string[]][] = [
  ["id", ["id", "key", "cle", "issue key", "task id", "item id", "identifiant", "clave", "chave", "schlussel", "chiave"]],
  ["title", ["title", "titre", "name", "nom", "summary", "resume", "task", "tache", "task name", "item", "card name", "titulo", "nombre", "nome", "tarefa", "tarea", "titel", "aufgabe", "titolo", "attivita"]],
  ["description", ["description", "desc", "details", "notes", "descripcion", "descricao", "beschreibung", "descrizione"]],
  ["status", ["status", "statut", "state", "etat", "column", "colonne", "list", "liste", "stage", "etape", "bucket", "progress", "estado", "situacao", "spalte", "stato", "colonna"]],
  ["assignee", ["assignee", "assigned to", "assigne", "assigne a", "owner", "proprietaire", "responsable", "person", "people", "personne", "assignee email", "assigned", "asignado", "responsavel", "zugewiesen", "verantwortlich", "assegnatario", "responsabile"]],
  ["dueDate", ["due date", "due", "echeance", "date d'echeance", "deadline", "date limite", "end date", "date de fin", "fecha de vencimiento", "vencimento", "prazo", "falligkeitsdatum", "fallig", "scadenza"]],
  ["startDate", ["start date", "start", "debut", "date de debut", "fecha de inicio", "data de inicio", "startdatum", "data di inizio"]],
  ["priority", ["priority", "priorite", "prioridad", "prioridade", "prioritat", "priorita"]],
  ["points", ["points", "story points", "story point estimate", "estimate", "estimation", "complexite", "puntos", "pontos", "punkte", "punti"]],
  ["labels", ["labels", "label", "etiquettes", "etiquette", "tags", "tag", "etiquetas", "rotulos", "schlagworter", "etichette"]],
  ["items", ["sub-tasks", "subtasks", "sous-taches", "checklist", "checklists", "subtareas", "subtarefas", "unteraufgaben", "sottoattivita"]],
];

/** The role a header names, if any. */
export function headerRole(header: string): Role | null {
  const h = norm(header);
  for (const [role, words] of ROLES) if (words.includes(h)) return role;
  return null;
}

const DISTINCT_FOR_LIST = 12;

/** The field type a column's values suggest: numbers, dates, a short list of repeated values, else text. */
function inferType(values: string[]): { type: FieldType; options?: string[] } {
  const filled = values.map((v) => v.trim()).filter(Boolean);
  if (!filled.length) return { type: "text" };
  if (filled.every((v) => /^-?\d+(?:[.,]\d+)?$/.test(v.replace(/\s/g, "")))) return { type: "number" };
  if (filled.every((v) => parseDate(v))) return { type: "date" };
  const distinct = [...new Set(filled)];
  if (distinct.length <= DISTINCT_FOR_LIST && filled.length >= distinct.length * 2 && distinct.every((v) => v.length <= 100)) {
    return { type: "select", options: distinct };
  }
  return { type: filled.some((v) => v.length > 200 || v.includes("\n")) ? "textarea" : "text" };
}

/** One sheet (or CSV file) as a project: recognised columns as task properties, the others as custom fields. */
export function sheetProject(id: string, name: string, rows: string[][], people: Map<string, SourcePerson>): SourceProject | null {
  const [head = [], ...lines] = rows;
  const headers = head.map((h) => h.trim());
  const roles = new Map<Role, number>();
  const custom: number[] = [];
  headers.forEach((h, i) => {
    const r = h ? headerRole(h) : null;
    if (r && !roles.has(r)) roles.set(r, i);
    else if (h) custom.push(i);
  });
  if (!roles.has("title")) return null;
  const data = lines.filter((l) => l.some((c) => c.trim()) && (l[roles.get("title")!] ?? "").trim());
  const cell = (l: string[], r: Role) => (roles.has(r) ? (l[roles.get(r)!] ?? "").trim() : "");
  const fields: SourceField[] = custom.map((i) => ({ id: `col${i}`, name: headers[i].slice(0, 80), ...inferType(data.map((l) => l[i] ?? "")) }));
  const statuses: string[] = [];
  const seen = new Map<string, number>();
  const tasks = data.map((l) => {
    const status = cell(l, "status");
    if (status && !statuses.some((s) => norm(s) === norm(status))) statuses.push(status);
    const title = cell(l, "title");
    // Without an id column, a line is known by its content: the same file imported again adds nothing.
    let key = cell(l, "id") || createHash("sha256").update(`${title}\u0000${cell(l, "description")}`).digest("hex").slice(0, 24);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > 1) key = `${key}#${n}`;
    const who = cell(l, "assignee").split(/[,;]/)[0]?.trim() ?? "";
    let assignee: string | null = null;
    if (who) {
      const pid = `person:${norm(who)}`;
      if (!people.has(pid)) people.set(pid, { id: pid, name: who.includes("@") ? who.split("@")[0] : who, email: who.includes("@") ? who.toLowerCase() : null });
      assignee = pid;
    }
    const rawPoints = cell(l, "points").replace(",", ".");
    const values: Record<string, SourceValue> = {};
    for (const i of custom) if ((l[i] ?? "").trim()) values[`col${i}`] = l[i].trim();
    const task: SourceTask = {
      id: `${id}:${key}`,
      title,
      description: cell(l, "description"),
      status: status || "",
      assignee,
      dueDate: parseDate(cell(l, "dueDate")) ?? null,
      startDate: parseDate(cell(l, "startDate")) ?? null,
      priority: priorityOf(cell(l, "priority")),
      points: rawPoints && Number.isFinite(Number(rawPoints)) ? Number(rawPoints) : null,
      labels: cell(l, "labels").split(/[,;]/).map((x) => x.trim().slice(0, 60)).filter(Boolean),
      items: parseItems(cell(l, "items")),
      comments: [],
      attachments: [],
      fields: values,
    };
    return task;
  });
  // Lines without a status go to the first column.
  for (const t of tasks) if (!t.status) t.status = statuses[0] ?? "Backlog";
  if (!statuses.length) statuses.push("Backlog");
  return { id, name: name.slice(0, 120), statuses: statuses.map((s) => ({ name: s, status: guessStatus(s) })), fields, tasks };
}

export const spreadsheet: Importer = {
  id: "spreadsheet",
  name: "CSV / Excel",
  file: {
    extensions: [".csv", ".txt", ".xlsx"],
    help: "A CSV file or an Excel workbook whose first line names the columns (title, status, assignee, due date…). Each sheet becomes a pipe; other columns become fields.",
    read(buf, name) {
      const people = new Map<string, SourcePerson>();
      const base = baseName(name);
      const key = `sheet:${norm(base)}`;
      const projects = /\.xlsx$/i.test(name)
        ? readXlsx(buf).map((s, i, all) => sheetProject(`${key}:${norm(s.name)}`, all.length === 1 ? base : s.name, s.rows, people))
        : [sheetProject(key, base, csvRows(fileText(buf)), people)];
      const found = projects.filter((p): p is SourceProject => Boolean(p?.tasks.length));
      if (!found.length) throw new HttpError(400, "No column holds the title");
      return { people: [...people.values()], projects: found };
    },
  },
};

/** Every importer, by id; the tools' own (Jira, Asana…) join here. */
export const IMPORTERS: Importer[] = [trello, spreadsheet];
export const importerById = (id: unknown) => IMPORTERS.find((i) => i.id === id);
