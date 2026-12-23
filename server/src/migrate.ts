/**
 * Migration from other tools (Trello, Jira, Asana…): what every importer turns its tool's data into, and how that
 * data is placed in a space. An importer (migrate-sources.ts) reads a file or the tool's API into a Source: projects
 * (boards, lists…) with their statuses, custom fields and tasks, and the people named in them. The person migrating
 * then chooses, for each project, the pipe it goes to (a new one, by default of a model copying the tool's columns),
 * where each status and field goes, and who each person is here; resolvePlan fills in what they left out. The import
 * itself runs in the background (migrate-run.ts).
 */
import { LOCALES, localize, tr, type Locale } from "./i18n.js";
import { norm, parseDate, taskTypesOf } from "./pipe-io.js";
import type { Rule } from "./recurrence.js";
import { pipeTypeById, type Column, type Field, type FieldType, type Status, type TaskType } from "./pipeTypes.js";

// ---------------------------------------------------------------------------
// What importers produce

export interface SourcePerson {
  id: string;
  name: string;
  email: string | null;
}

export interface SourceComment {
  /** Name of its author in the tool. */
  author: string;
  /** When it was written (ISO), if known. */
  date: string | null;
  text: string;
}

export interface SourceAttachment {
  /** Its id in the tool, when its address alone does not lead to the file. */
  id?: string;
  name: string;
  url: string;
  size?: number | null;
  /** Whether the file is stored by the tool (and can be downloaded with the connection), not a mere link. */
  upload?: boolean;
}

export type SourceValue = string | number | boolean | string[];

/** Time tracked on a task; without a person or a day, only its total is noted. */
export interface SourceTime {
  /** Id of a SourcePerson. */
  person: string | null;
  date: string | null;
  minutes: number;
}

export interface SourceTask {
  /** Its id in the tool: importing it again in the same space does not duplicate it. */
  id: string;
  title: string;
  description: string;
  /** Name of its status (one of the project's statuses). */
  status: string;
  /** Id of a SourcePerson. */
  assignee: string | null;
  dueDate: string | null;
  startDate: string | null;
  /** 1 (urgent) to 4 (low). */
  priority: number | null;
  points: number | null;
  labels: string[];
  items: { text: string; done: boolean }[];
  comments: SourceComment[];
  attachments: SourceAttachment[];
  /** Values of the project's custom fields, by field id. */
  fields: Record<string, SourceValue>;
  /** Name of its type in the tool (bug, story…), when the tool has some. */
  type?: string;
  /** Id of a SourceSprint of the project. */
  sprint?: string | null;
  estimateMinutes?: number | null;
  /** How it repeats from its due date, each time once done; its words are noted when there is no rule for them. */
  repeats?: { rule: Rule | null; text: string };
  time?: SourceTime[];
  /** Ids (in the tool) of the tasks it waits for, holds up, or is related to: linked once all are imported. */
  waitsFor?: string[];
  blocks?: string[];
  related?: string[];
}

export interface SourceSprint {
  id: string;
  name: string;
  goal: string;
  /** Null for a sprint not dated yet. */
  startsOn: string | null;
  endsOn: string | null;
  status: "planned" | "active" | "closed";
}

export interface SourceField {
  id: string;
  name: string;
  type: FieldType;
  options?: string[];
}

export interface SourceStatus {
  name: string;
  /** The generic status it stands for, when the tool says so (else guessed from its name). */
  status?: Status;
}

export interface SourceProject {
  id: string;
  name: string;
  description?: string;
  statuses: SourceStatus[];
  fields: SourceField[];
  tasks: SourceTask[];
  sprints?: SourceSprint[];
  /** Lists among its fields that may give the columns instead of the statuses (monday.com's groups…). */
  columnsFrom?: string[];
  /** With columnsFrom: what the statuses are called there, and the status of a task without a value. */
  statusName?: string;
  noStatus?: string;
}

export interface Source {
  people: SourcePerson[];
  projects: SourceProject[];
}

/** A project offered by a tool's API, before it is read. */
export interface ProjectRef {
  id: string;
  name: string;
}

// ---------------------------------------------------------------------------
// Statuses

const WORDS: [Status, string[]][] = [
  ["abandoned", ["cancel", "annul", "abandon", "won't", "wont", "rejected", "rejete", "duplicate", "doublon", "obsolete", "descartad", "cancelad", "verworfen", "abgebrochen", "scartat"]],
  ["done", ["done", "termin", "fini", "fait", "complete", "closed", "ferme", "resolu", "resolved", "livre", "shipped", "released", "hecho", "concluid", "feito", "erledigt", "fertig", "abgeschlossen", "fatto", "chiuso"]],
  ["blocked", ["block", "bloqu", "waiting", "attente", "on hold", "pause", "stuck", "espera", "wartet", "attesa"]],
  ["ongoing", ["progress", "en cours", "doing", "wip", "review", "revue", "test", "qa", "working", "curso", "andamento", "arbeit", "corso", "verif", "valid"]],
  ["ready", ["ready", "pret", "to do", "todo", "a faire", "next", "selected", "planned", "planifie", "sprint", "por hacer", "a fazer", "zu erledigen", "da fare"]],
  ["backlog", ["backlog", "idea", "idee", "icebox", "inbox", "new", "nouveau", "open", "ouvert", "nuevo", "novo", "neu", "nuovo"]],
];

/** The generic status a tool's status name most likely stands for (backlog when nothing says). */
export function guessStatus(name: string): Status {
  const n = norm(name);
  for (const [status, words] of WORDS) if (words.some((w) => n.includes(w))) return status;
  return "backlog";
}

const statusOf = (s: SourceStatus) => s.status ?? guessStatus(s.name);

const STATUS_COLORS: Record<Status, string> = {
  backlog: "#66778F", ready: "#2BC2FF", started: "#7B61FF", ongoing: "#0366d6", blocked: "#ed2651", done: "#3ad984", abandoned: "#a2b2c3",
};

const MAX_COLUMNS = 15;
const MAX_FIELDS = 39;
/** Task types a copied model makes at most: the tasks of the others take the first one. */
const MAX_TYPES = 12;

/**
 * The columns of a model copying a project's statuses (ids c1, c2…), and where each status goes (by its name,
 * normalised). A tool may have more statuses than a model can hold: the extra ones go to the first column of the
 * same generic status. A "done" column is added when none is, and a second column when there is only one.
 */
export function mirrorColumns(statuses: SourceStatus[], lang: Locale): { columns: Column[]; of: Map<string, string> } {
  const columns: Column[] = [];
  const of = new Map<string, string>();
  for (const s of statuses) {
    const key = norm(s.name);
    if (!key || of.has(key)) continue;
    const status = statusOf(s);
    if (columns.length < MAX_COLUMNS - 1) {
      const c: Column = { id: `c${columns.length + 1}`, label: s.name.trim().slice(0, 40), status, color: STATUS_COLORS[status] };
      columns.push(c);
      of.set(key, c.id);
    } else {
      of.set(key, (columns.find((c) => c.status === status) ?? columns[0]).id);
    }
  }
  if (!columns.some((c) => c.status === "done") || columns.length < 2) {
    columns.push({ id: `c${columns.length + 1}`, label: tr(lang, "Done"), status: "done", color: STATUS_COLORS.done });
  }
  return { columns, of };
}

/** Where a status goes among existing columns: one named the same (in any language), else the first of its status. */
export function matchColumn(columns: Column[], status: SourceStatus): string {
  const n = norm(status.name);
  const named = columns.find((c) => [c.id, c.label, ...LOCALES.map((l) => localize(l, c.label))].some((x) => norm(x) === n));
  if (named) return named.id;
  const s = statusOf(status);
  return (columns.find((c) => c.status === s) ?? columns.find((c) => c.status === "backlog") ?? columns[0]).id;
}

// ---------------------------------------------------------------------------
// Choices of the person migrating

/** Where a custom field goes: a new field of the copied model, a field of the task type, labels, the description, nowhere. */
export type FieldTarget = "new" | "label" | "description" | "ignore" | `field:${string}`;

export interface ProjectChoice {
  id: string;
  include?: boolean;
  /** "new" or the id of a pipe of the space. */
  pipe?: string;
  name?: string;
  /** Pipe type of a new pipe: "mirror" copies the tool's columns in a new model. */
  kind?: string;
  /** The field whose values give the columns, instead of the statuses. */
  columnsFrom?: string;
  /** Status name → column id. */
  columns?: Record<string, string>;
  taskType?: string;
  /** Type name in the tool → task type id. */
  types?: Record<string, string>;
  fields?: Record<string, FieldTarget>;
}

export interface Choices {
  projects: ProjectChoice[];
  /** Person id in the tool → user id here, or "none". */
  people: Record<string, string>;
}

/** Someone of the space a person of the tool may be. */
export interface Member {
  id: string;
  name: string;
  email: string | null;
}

/** A pipe of the space a project may go to. */
export interface SpacePipe {
  id: string;
  name: string;
  kind: string;
}

export const MIRROR = "mirror";
/** Most tasks one migration imports. */
export const MAX_MIGRATION_TASKS = 50_000;
/** The files field the copied model gets when tasks have attachments. */
export const ATTACHMENTS_FIELD = "attachments";

export interface ResolvedField {
  id: string;
  name: string;
  type: FieldType;
  target: FieldTarget;
  /** Tasks with a value. */
  count: number;
}

export interface ResolvedProject {
  id: string;
  name: string;
  include: boolean;
  tasks: number;
  comments: number;
  attachments: number;
  pipe: string;
  pipeName: string;
  kind: string;
  /** The field the columns come from ("": the statuses), and those that may be chosen (none: no choice). */
  columnsFrom: string;
  columnsFromChoices: { id: string; label: string }[];
  /** Columns tasks can go to: the copied model's, or those of the chosen pipe type. */
  columnChoices: { id: string; label: string }[];
  columns: { status: string; column: string; count: number }[];
  taskType: string;
  taskTypes: { id: string; label: string }[];
  /** The task type each type of the tool becomes ("" in a copied model: one of its own). */
  types: { type: string; taskType: string; count: number }[];
  /** Sprints of the project, and whether the pipe it goes to works in sprints (else their name goes to the description). */
  sprints: number;
  inSprints: boolean;
  fieldChoices: { id: string; label: string; type: FieldType }[];
  fields: ResolvedField[];
  /** The files field attachments go to; null: they are listed as links in the description. */
  attachmentsField: string | null;
  /** The copied model, when one is made. */
  mirror: { columns: Column[]; fields: Field[]; types: string[] } | null;
}

export interface ResolvedPerson {
  id: string;
  name: string;
  email: string | null;
  tasks: number;
  /** A member's id, or "none". */
  match: string;
}

export interface Plan {
  projects: ResolvedProject[];
  people: ResolvedPerson[];
  /** Tasks of the included projects. */
  total: number;
}

/** Fields of a copied model: the custom fields that go to it, then one for attachments when any task has some. */
function mirrorFields(fields: ResolvedField[], source: SourceField[], withAttachments: boolean, lang: Locale): Field[] {
  const out: Field[] = fields.filter((f) => f.target === "new").map((f, i) => {
    const options = [...new Set((source.find((s) => s.id === f.id)?.options ?? []).map((o) => o.trim().slice(0, 100)).filter(Boolean))].slice(0, 50);
    const list = f.type === "select" || f.type === "multiselect";
    // A list without choices is kept as text; the designer's types hold no "files" or "docs" values from a tool.
    const type: FieldType = (list && !options.length) || f.type === "files" || f.type === "docs" ? "text" : f.type;
    return { id: `f${i + 1}`, label: f.name.slice(0, 80) || `Field ${i + 1}`, type, ...(list && options.length ? { options } : {}) };
  });
  if (withAttachments) out.push({ id: ATTACHMENTS_FIELD, label: tr(lang, "Attachments"), type: "files" });
  return out;
}

/** The field id each custom field going to the copied model gets ("f1"…), by source field id. */
export function mirrorFieldIds(p: ResolvedProject): Map<string, string> {
  const ids = new Map<string, string>();
  p.fields.filter((f) => f.target === "new").forEach((f, i) => ids.set(f.id, `f${i + 1}`));
  return ids;
}

/** Who a person of the tool is here: chosen, else the member with their e-mail, else the one with their name. */
function matchPerson(p: SourcePerson, chosen: string | undefined, members: Member[]): string {
  if (chosen === "none" || (chosen && members.some((m) => m.id === chosen))) return chosen;
  const byEmail = p.email ? members.find((m) => m.email && norm(m.email) === norm(p.email)) : undefined;
  return (byEmail ?? members.find((m) => norm(m.name) === norm(p.name)))?.id ?? "none";
}

export interface PlanContext {
  lang: Locale;
  members: Member[];
  pipes: SpacePipe[];
  /** Whether the person may make a pipe of this type in this space. */
  kinds: (kind: string) => boolean;
  /** Pipe each project went to in an earlier migration, if it still exists, by project id. */
  previous: Map<string, string>;
}

const STATUS_FIELD = "columns-status";

/** A project whose columns come from one of its lists instead: its values become the statuses, the statuses a field. */
export function columnsBy(p: SourceProject, fieldId: string | undefined): SourceProject {
  const from = fieldId && p.columnsFrom?.includes(fieldId) ? p.fields.find((f) => f.id === fieldId) : undefined;
  if (!from) return p;
  const none = p.noStatus ?? "Backlog";
  const names = new Map<string, string>();
  const add = (name: string) => names.has(norm(name)) || names.set(norm(name), name);
  (from.options ?? []).forEach(add);
  const tasks = p.tasks.map((t) => {
    const { [from.id]: value, ...fields } = t.fields;
    const status = typeof value === "string" && norm(value) ? value : none;
    add(status);
    return { ...t, status, fields: t.status === none ? fields : { ...fields, [STATUS_FIELD]: t.status } };
  });
  const options = p.statuses.map((s) => s.name).filter((n) => n !== none);
  return {
    ...p,
    tasks,
    statuses: [...names.values()].map((name) => ({ name, status: guessStatus(name) })),
    fields: [{ id: STATUS_FIELD, name: p.statusName ?? "Status", ...(options.length <= 50 ? { type: "select" as const, options } : { type: "text" as const }) }, ...p.fields.filter((f) => f !== from)],
  };
}

/** What was read, its columns coming from where the person chose. */
export function arranged(source: Source, choices: Partial<Choices> | undefined): Source {
  const from = new Map((choices?.projects ?? []).map((c) => [c.id, c.columnsFrom]));
  return { ...source, projects: source.projects.map((p) => columnsBy(p, from.get(p.id))) };
}

/** The whole plan: every choice made, or filled in. */
export function resolvePlan(source: Source, choices: Partial<Choices> | undefined, ctx: PlanContext): Plan {
  const byProject = new Map((choices?.projects ?? []).map((c) => [c.id, c]));
  const projects = source.projects.map((p) => resolveProject(p, byProject.get(p.id) ?? { id: p.id }, ctx));
  const assigned = new Map<string, number>();
  source.projects.forEach((p, i) => {
    if (!projects[i].include) return;
    for (const t of p.tasks) if (t.assignee) assigned.set(t.assignee, (assigned.get(t.assignee) ?? 0) + 1);
  });
  const people = source.people.map((p) => ({
    id: p.id, name: p.name, email: p.email, tasks: assigned.get(p.id) ?? 0, match: matchPerson(p, choices?.people?.[p.id], ctx.members),
  }));
  return { projects, people, total: projects.filter((p) => p.include).reduce((n, p) => n + p.tasks, 0) };
}

/** The pipe a project goes to: the one chosen, else (unless "new" is chosen) the one an earlier migration made. */
function targetPipe(p: SourceProject, c: ProjectChoice, ctx: PlanContext): SpacePipe | undefined {
  if (c.pipe === "new") return undefined;
  const id = c.pipe ?? ctx.previous.get(p.id);
  return ctx.pipes.find((x) => x.id === id);
}

function resolveProject(read: SourceProject, c: ProjectChoice, ctx: PlanContext): ResolvedProject {
  const p = columnsBy(read, c.columnsFrom);
  const existing = targetPipe(p, c, ctx);
  const kind = existing ? existing.kind : c.kind && c.kind !== MIRROR && ctx.kinds(c.kind) ? c.kind : MIRROR;
  const statusCount = new Map<string, number>();
  for (const t of p.tasks) statusCount.set(norm(t.status), (statusCount.get(norm(t.status)) ?? 0) + 1);
  // Statuses the tasks use that the project does not list come last.
  const statuses = [...p.statuses];
  for (const t of p.tasks) if (!statuses.some((s) => norm(s.name) === norm(t.status))) statuses.push({ name: t.status });
  const hasAttachments = p.tasks.some((t) => t.attachments.length);
  const fieldCount = (id: string) => p.tasks.filter((t) => t.fields[id] !== undefined && t.fields[id] !== "").length;
  const layout = kind === MIRROR
    ? mirrorLayout(p, c, statuses, statusCount, hasAttachments, fieldCount, ctx.lang)
    : typeLayout(p, c, kind, statuses, statusCount, hasAttachments, fieldCount, ctx.lang, existing?.id === ctx.previous.get(p.id));
  return {
    id: p.id,
    name: p.name,
    include: c.include !== false,
    tasks: p.tasks.length,
    comments: p.tasks.reduce((n, t) => n + t.comments.length, 0),
    attachments: p.tasks.reduce((n, t) => n + t.attachments.length, 0),
    pipe: existing?.id ?? "new",
    pipeName: existing?.name ?? (c.name?.trim() || p.name).slice(0, 120),
    kind,
    columnsFrom: p === read ? "" : c.columnsFrom!,
    columnsFromChoices: p.columnsFrom?.length ? [
      { id: "", label: p.statusName ?? "Status" },
      ...read.fields.filter((f) => p.columnsFrom!.includes(f.id)).map((f) => ({ id: f.id, label: f.name })),
    ] : [],
    sprints: p.sprints?.length ?? 0,
    ...layout,
  };
}

/** The types the project's tasks have in the tool, the most used first. */
function typesUsed(p: SourceProject): { type: string; count: number }[] {
  const used = new Map<string, { type: string; count: number }>();
  for (const t of p.tasks) {
    if (!t.type) continue;
    const u = used.get(norm(t.type));
    if (u) u.count++;
    else used.set(norm(t.type), { type: t.type, count: 1 });
  }
  return [...used.values()].sort((a, b) => b.count - a.count);
}

/** Label of the task type a copied model makes for a type of the tool. */
export const mirrorTypeLabel = (type: string, project: string) => `${type.slice(0, 30)} · ${project}`.slice(0, 60);

const TYPE_WORDS: [string, string[]][] = [
  ["bug", ["bug", "defect", "defaut", "anomalie", "incident", "error", "erreur", "fehler", "defecto", "defeito", "difetto"]],
  ["user_story", ["story", "recit", "feature", "historia", "storia", "fonctionnalite"]],
  ["tache_technique", ["task", "tache", "tarea", "tarefa", "aufgabe", "attivita", "technical", "chore"]],
];

/** The task type a type of the tool becomes among those offered: named the same, made by an earlier migration, or alike. */
function matchType(offered: TaskType[], type: string, project: string): string | undefined {
  const n = norm(type);
  const named = offered.find((t) => [t.id, t.label, ...LOCALES.map((l) => localize(l, t.label))].some((x) => norm(x) === n))
    ?? offered.find((t) => t.label === mirrorTypeLabel(type, project));
  if (named) return named.id;
  const like = TYPE_WORDS.find(([, words]) => words.some((w) => n.includes(w)))?.[0];
  return offered.find((t) => t.id === like)?.id;
}

type Layout = Pick<ResolvedProject, "columnChoices" | "columns" | "taskType" | "taskTypes" | "types" | "inSprints" | "fieldChoices" | "fields" | "attachmentsField" | "mirror">;

/** A new model copying the project: one column per status, one field per custom field (as many as fit). */
function mirrorLayout(
  p: SourceProject, c: ProjectChoice, statuses: SourceStatus[], statusCount: Map<string, number>, hasAttachments: boolean,
  fieldCount: (id: string) => number, lang: Locale
): Layout {
  const m = mirrorColumns(statuses, lang);
  const types = typesUsed(p);
  let room = MAX_FIELDS;
  const fields: ResolvedField[] = p.fields.map((f) => {
    const chosen = c.fields?.[f.id];
    const target: FieldTarget = chosen === "label" || chosen === "description" || chosen === "ignore" ? chosen : room > 0 ? "new" : "description";
    if (target === "new") room--;
    return { id: f.id, name: f.name, type: f.type, target, count: fieldCount(f.id) };
  });
  return {
    columnChoices: m.columns.map((col) => ({ id: col.id, label: col.label })),
    columns: statuses.map((s) => ({ status: s.name, column: m.of.get(norm(s.name)) ?? m.columns[0].id, count: statusCount.get(norm(s.name)) ?? 0 })),
    taskType: "task",
    taskTypes: [],
    types: types.map((t) => ({ ...t, taskType: "" })),
    inSprints: Boolean(p.sprints?.length),
    fieldChoices: [],
    fields,
    attachmentsField: hasAttachments ? ATTACHMENTS_FIELD : null,
    mirror: { columns: m.columns, fields: mirrorFields(fields, p.fields, hasAttachments, lang), types: types.slice(0, MAX_TYPES).map((t) => t.type) },
  };
}

/** An existing pipe type: statuses to its columns, custom fields to the chosen task type's fields of the same name. */
function typeLayout(
  p: SourceProject, c: ProjectChoice, kind: string, statuses: SourceStatus[], statusCount: Map<string, number>, hasAttachments: boolean,
  fieldCount: (id: string) => number, lang: Locale, again: boolean
): Layout {
  const type = pipeTypeById(kind)!;
  const offered = taskTypesOf(kind);
  // The first type offered is the plain task; a pipe made by an earlier migration has its own, with the tool's fields.
  const tt = offered.find((t) => t.id === c.taskType) ?? (again ? offered[1] : undefined) ?? offered[0];
  const usable = tt.fields.filter((f) => f.type !== "files" && f.type !== "docs");
  const named = (name: string) => usable.find((x) => [x.id, x.label, ...LOCALES.map((l) => localize(l, x.label))].some((n) => norm(n) === norm(name)));
  return {
    columnChoices: type.columns.map((col) => ({ id: col.id, label: localize(lang, col.label) })),
    columns: statuses.map((s) => {
      const chosen = c.columns?.[s.name];
      return { status: s.name, column: chosen && type.columns.some((x) => x.id === chosen) ? chosen : matchColumn(type.columns, s), count: statusCount.get(norm(s.name)) ?? 0 };
    }),
    taskType: tt.id,
    taskTypes: offered.map((t) => ({ id: t.id, label: localize(lang, t.label) })),
    types: typesUsed(p).map((u) => {
      const chosen = c.types?.[u.type];
      return { ...u, taskType: offered.find((t) => t.id === chosen)?.id ?? matchType(offered, u.type, p.name) ?? tt.id };
    }),
    inSprints: Boolean(type.sprints),
    fieldChoices: usable.map((f) => ({ id: f.id, label: localize(lang, f.label), type: f.type })),
    fields: p.fields.map((f) => {
      const chosen = c.fields?.[f.id];
      let target: FieldTarget;
      if (chosen === "label" || chosen === "description" || chosen === "ignore") target = chosen;
      else if (chosen?.startsWith("field:") && usable.some((x) => `field:${x.id}` === chosen)) target = chosen;
      else target = named(f.name) ? `field:${named(f.name)!.id}` : "description";
      return { id: f.id, name: f.name, type: f.type, target, count: fieldCount(f.id) };
    }),
    attachmentsField: hasAttachments ? tt.fields.find((f) => f.type === "files")?.id ?? null : null,
    mirror: null,
  };
}

// ---------------------------------------------------------------------------
// Values

const PRIORITY_WORDS: [number, string[]][] = [
  [1, ["urgent", "highest", "critical", "critique", "blocker", "bloquant", "p0", "p1", "urgente", "dringend", "kritisch"]],
  [2, ["high", "haute", "elevee", "important", "alta", "hoch", "p2"]],
  [3, ["medium", "normal", "moyenne", "media", "mittel", "p3"]],
  [4, ["low", "lowest", "basse", "faible", "minor", "mineur", "trivial", "baja", "baixa", "niedrig", "bassa", "p4", "p5"]],
];

/** A priority as written in a tool ("High", "P2", "2"…) as 1 (urgent) to 4 (low); null when it says none. */
export function priorityOf(v: unknown): number | null {
  if (typeof v === "number") return v >= 1 && v <= 4 ? Math.round(v) : null;
  const n = norm(v);
  if (!n) return null;
  if (/^[1-4]$/.test(n)) return Number(n);
  const words = n.split(/\s+/);
  for (const [p, list] of PRIORITY_WORDS) if (list.includes(n) || list.some((w) => words.includes(w))) return p;
  return null;
}

const DISTINCT_FOR_LIST = 12;

/** The field type a column's values suggest: numbers, dates, a short list of repeated values, else text. */
export function inferType(values: string[]): { type: FieldType; options?: string[] } {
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

const TRUE = ["x", "yes", "oui", "true", "vrai", "1", "si", "sim", "ja", "checked", "done"];

/**
 * A custom field's value as a field of a task type takes it (see fields.ts), or undefined when it does not fit
 * (it then goes to the description). People are given as user ids through `person`.
 */
export function fieldValue(field: Field, v: SourceValue, person: (name: string) => string | null): unknown {
  const text = Array.isArray(v) ? v.join("; ") : String(v).trim();
  if (!text) return null;
  const option = (s: string) => field.options?.find((o) => norm(o) === norm(s));
  switch (field.type) {
    case "select":
      return option(text);
    case "multiselect": {
      const picked = (Array.isArray(v) ? v : text.split(/[;,]/)).map((x) => String(x).trim()).filter(Boolean).map(option);
      return picked.every(Boolean) ? picked : undefined;
    }
    case "checkbox":
      return typeof v === "boolean" ? v || null : TRUE.includes(norm(text)) ? true : null;
    case "number":
    case "money": {
      const n = typeof v === "number" ? v : Number(text.replace(/\s/g, "").replace(",", "."));
      return Number.isFinite(n) ? n : undefined;
    }
    case "date":
      return parseDate(text) ?? undefined;
    case "user":
      return person(text) ?? undefined;
    case "rncp":
    case "docs":
    case "files":
      return undefined;
    default:
      return text;
  }
}

/** A value as text, for the description. */
export const valueText = (v: SourceValue) => (Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "✓" : "✗") : String(v));
