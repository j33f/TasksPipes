/** What the API's routes share (routes.ts and routes-*.ts): checks of input, loading, presenting and recording tasks. */
import type { FastifyRequest } from "fastify";
import { config } from "./config.js";
import { afterCommit, one, query, tx, type Queryable, type Row } from "./db.js";
import { absoluteOutlineUrl, type OutlineDocument } from "./outline.js";
import { bad, forbidden, notFound } from "./errors.js";
import { DEFAULT_PIPE_TYPE, pipeTypeById, resolveStage, stageLabel, taskTypeById, usableBy, type TaskType } from "./pipeTypes.js";
import { localDay } from "./time.js";
import { cleanFields } from "./fields.js";
import { localize, type Locale } from "./i18n.js";
import { notifySpace } from "./realtime.js";
import { viaKind, viaToken } from "./via.js";
import { queueWebhooks } from "./webhooks.js";
import { mentionRecipients, mentionedIds } from "./mentions.js";
import { occurrencesBetween, type RecordCreated, type Rule } from "./recurrence.js";
import { queueNotifications } from "./notifications.js";
import { cleanLabelIds, cleanPriority, setTaskLabels } from "./labels.js";
import { cleanPoints } from "./points.js";
import { cleanSprintId, sprintChange, sprintSettings, worksInSprints } from "./sprints.js";
import { pokerEnabled } from "./poker.js";
import { cleanEstimate } from "./worklog.js";
import { isResolved, openBlockers, releaseWaiting } from "./dependencies.js";
import { SPACE_NAME, getTaskRow, memberRole, spaceVisible, taskPermissions, taskVisibleSql, teamOnlyKinds, type TaskPermissions } from "./access.js";

export const STATUSES = ["backlog", "ready", "started", "ongoing", "blocked", "abandoned", "done"] as const;
export type Status = (typeof STATUSES)[number];
export const MAX_FILE_SIZE = 50 * 1024 * 1024;
/** The calendar shows at most this many days, and tasks. */
export const CALENDAR_DAYS = 62;
export const CALENDAR_LIMIT = 1000;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Body = Record<string, any>;
export type Req = FastifyRequest<{ Params: Record<string, string>; Body: Body; Querystring: Record<string, string> }>;

// ---------------------------------------------------------------------------
// Input helpers

export function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw bad("{label} is invalid", { label });
  return value;
}
export const optUuid = (value: unknown, label: string) =>
  value === null || value === undefined || value === "" ? null : uuid(value, label);

export function text(value: unknown, label: string, { required = false, max = 100_000 } = {}): string {
  const v = typeof value === "string" ? value.trim() : "";
  if (required && !v) throw bad("{label} is required", { label });
  if (v.length > max) throw bad("{label} is too long", { label });
  return v;
}

export function dateOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw bad("Invalid due date");
  return value;
}

export function startDateOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw bad("Invalid start date");
  return value;
}

/** A start after the due date is refused (either may be missing). */
export function checkDates(start: string | null, due: string | null) {
  if (start && due && String(due).slice(0, 10) < start) throw bad("A task cannot be due before it starts");
}

export function status(value: unknown, fallback: Status = "backlog"): Status {
  if (value === undefined || value === null) return fallback;
  if (!STATUSES.includes(value as Status)) throw bad("Invalid status");
  return value as Status;
}

export interface DocRef {
  id: string;
  title: string;
  url: string | null;
}

export function docOrNull(doc: unknown): DocRef | null {
  if (!doc) return null;
  const d = doc as Partial<DocRef>;
  if (typeof d.id !== "string" || !d.id) throw bad("Invalid Outline document");
  return {
    id: d.id.slice(0, 200),
    title: String(d.title || "Untitled").slice(0, 500),
    url: absoluteOutlineUrl(String(d.url || "")),
  };
}

/**
 * A colour of a team or a pipe: #rgb or #rrggbb, or none. It ends up in a style attribute: anything else is refused
 * (a "colour" carrying CSS could restyle the page).
 */
export const color = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(v.trim())) return v.trim();
  throw bad("Invalid colour");
};
export function taskType(value: unknown) {
  const t = taskTypeById(value === undefined || value === null || value === "" ? "task" : value);
  if (!t) throw bad("Invalid task type");
  return t;
}

export const icon = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 32) : null);

/** A pipe type someone may choose (someone else's private type only if the pipe already has it). */
export function pipeKind(value: unknown, userId: string, current?: string): string {
  if (value === undefined || value === null || value === "") return DEFAULT_PIPE_TYPE;
  const t = pipeTypeById(value);
  if (!t || (value !== current && !usableBy(t, userId))) throw bad("Invalid pipe type");
  return t.id;
}

/** Someone else's private task type is usable only where a pipe type offers it, or on a task that already has it. */
export function assertTaskTypeUsable(type: TaskType, userId: string, pipeKindId: string | null, current?: string) {
  if (type.id === current || usableBy(type, userId) || pipeTypeById(pipeKindId)?.taskTypes.includes(type.id)) return;
  throw bad("Invalid task type");
}

/**
 * Task types of a task sent to a space's incoming: the plain task, and those of the space's pipes the sender sees
 * (all of them for a member, the open ones otherwise, so that no private pipe shows through), archived ones left out.
 */
export async function incomingTaskTypes(spaceId: string, userId: string): Promise<Set<string>> {
  const { rows } = await query(
    `SELECT DISTINCT p.kind FROM pipes p WHERE p.space_id = $1 AND p.archived_at IS NULL
       AND (p.visibility = 'open' OR EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = p.space_id AND m.user_id = $2))`,
    [spaceId, userId]
  );
  return new Set(["task", ...rows.flatMap((r) => pipeTypeById(r.kind)?.taskTypes ?? [])]);
}

/** A priority filter: 1 to 4, or 0 for tasks without one. */
export function searchPriority(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 4) throw bad("Invalid priority");
  return n;
}

// ---------------------------------------------------------------------------
// Data access helpers

export function getSpace(id: string, userId: string) {
  return one(
    `SELECT s.id, s.kind, s.user_id, ${SPACE_NAME} AS name, s.description, s.color, s.icon,
            su.avatar_url, s.created_at, m.role AS my_role
     FROM spaces s
     LEFT JOIN users su ON su.id = s.user_id
     LEFT JOIN space_members m ON m.space_id = s.id AND m.user_id = $2
     WHERE s.id = $1 AND space_visible($2, s.id)`,
    [id, userId]
  );
}

export const personalSpaceId = async (userId: string, db?: Queryable): Promise<string> =>
  (await one(`SELECT id FROM spaces WHERE user_id = $1`, [userId], db))?.id;

const presentPipeOf = (t: Row) => (t.pipe_id ? { id: t.pipe_id, name: t.pipe_name, visibility: t.pipe_visibility, kind: t.pipe_kind } : null);

/**
 * In a personal space the task belongs to that person; elsewhere to its (optional) assignee.
 * agent: handed to that person's AI agent ("Toto (MCP)").
 */
function presentAssignee(t: Row) {
  const agent = Boolean(t.assignee_agent);
  if (t.space_user_id) return { id: t.space_user_id, name: t.space_name, avatarUrl: t.space_user_avatar, agent };
  if (t.assignee_id) return { id: t.assignee_id, name: t.assignee_name, avatarUrl: t.assignee_avatar, agent };
  return null;
}

/** Progress and planning: links, checklist, blockers, priority, points, sprint, labels, time. */
function presentPlanning(t: Row) {
  return {
    // State of the latest pull/merge request naming the task.
    gitState: t.git_state ?? null,
    checklist: t.checklist ?? { total: 0, done: 0, next: null },
    // Tasks it waits for, still to finish.
    blockers: Number(t.open_blockers ?? 0),
    priority: t.priority ?? null,
    points: t.points ?? null,
    sprintId: t.sprint_id ?? null,
    labels: t.labels ?? [],
    estimateMinutes: t.estimate_minutes ?? null,
    loggedMinutes: Number(t.logged_minutes ?? 0),
  };
}

export function presentTask(t: Row) {
  return {
    id: t.id,
    number: t.number,
    title: t.title,
    description: t.description,
    status: t.status,
    stage: t.stage,
    taskType: t.task_type,
    fields: t.fields,
    position: t.position,
    dueDate: t.due_date,
    startDate: t.start_date ?? null,
    space: { id: t.space_id, name: t.space_name, kind: t.space_kind },
    pipe: presentPipeOf(t),
    inIncoming: !t.pipe_id,
    author: { id: t.author_id, name: t.author_name, avatarUrl: t.author_avatar },
    // Created through an access token or an AI agent (MCP): its name and kind.
    createdVia: t.created_via_token_id ? { name: t.created_via_name, kind: t.created_via_kind } : null,
    assignee: presentAssignee(t),
    sender: t.sender_id ? { id: t.sender_id, name: t.sender_name, avatarUrl: t.sender_avatar } : null,
    outlineDoc: t.outline_doc_id ? { id: t.outline_doc_id, title: t.outline_doc_title, url: t.outline_doc_url } : null,
    commentCount: t.comment_count,
    ...presentPlanning(t),
    createdAt: t.created_at,
    updatedAt: t.updated_at,
  };
}

/** How many projected recurrence occurrences the calendar shows at most. */
export const CALENDAR_OCCURRENCES = 500;

/**
 * Future occurrences of scheduled recurring series, projected onto the calendar before the scheduler makes them.
 * Each ghost copies the series' latest task (title, pipe, owner, priority…) with the occurrence's date; a slot already
 * materialised (among `made`) or in the past is left out. Same visibility, scope, space and pipe filters as the tasks.
 * after_done series have no fixed future dates, so only scheduled ones are projected.
 */
export async function calendarOccurrences(
  uid: string, from: string, to: string, scopeAll: boolean, spaceId: string | null, pipeId: string | null, made: Row[]
) {
  const { rows } = await query(
    `SELECT r.id AS recurrence_id, r.rule, r.starts_on, r.next_on, r.ends_on, t.*,
            p.name AS pipe_name, p.visibility AS pipe_visibility, p.kind AS pipe_kind,
            ${SPACE_NAME} AS space_name, s.kind AS space_kind, s.user_id AS space_user_id, su.avatar_url AS space_user_avatar,
            au.name AS author_name, au.avatar_url AS author_avatar,
            asg.name AS assignee_name, asg.avatar_url AS assignee_avatar,
            se.name AS sender_name, se.avatar_url AS sender_avatar
     FROM task_recurrences r
     JOIN LATERAL (
       SELECT * FROM tasks tt WHERE tt.recurrence_id = r.id ORDER BY tt.occurrence_on DESC NULLS LAST, tt.created_at DESC LIMIT 1
     ) t ON true
     JOIN spaces s ON s.id = t.space_id
     LEFT JOIN users su ON su.id = s.user_id
     LEFT JOIN pipes p ON p.id = t.pipe_id
     JOIN users au ON au.id = t.author_id
     LEFT JOIN users asg ON asg.id = t.assignee_id
     LEFT JOIN users se ON se.id = t.sender_id
     WHERE r.active AND r.mode = 'schedule' AND r.next_on IS NOT NULL AND r.next_on <= $2
       AND t.pipe_id IS NOT NULL AND p.archived_at IS NULL
       AND ${taskVisibleSql("$1", "$3")}
       AND ($4 OR COALESCE(s.user_id, t.assignee_id) = $1)
       AND ($5::uuid IS NULL OR t.space_id = $5)
       AND ($6::uuid IS NULL OR t.pipe_id = $6)`,
    [uid, to, teamOnlyKinds(), scopeAll, spaceId, pipeId]
  );
  const today = localDay(new Date(), config.timezone);
  // Never project into the past: missed slots were either made or skipped by the scheduler.
  const start = from > today ? from : today;
  const seen = new Set(made.map((t) => `${t.recurrence_id}:${String(t.occurrence_on).slice(0, 10)}`));
  const out = [];
  for (const r of rows) {
    const base = presentTask(r);
    const days = occurrencesBetween(
      r.rule as Rule, String(r.starts_on).slice(0, 10), String(r.next_on).slice(0, 10), start, to,
      r.ends_on ? String(r.ends_on).slice(0, 10) : null
    );
    for (const day of days) {
      if (seen.has(`${r.recurrence_id}:${day}`)) continue;
      out.push({ ...base, id: `rec-${r.recurrence_id}-${day}`, dueDate: day, ghost: true, sourceId: base.id, recurrenceId: r.recurrence_id, canMove: false });
      if (out.length >= CALENDAR_OCCURRENCES) return out;
    }
  }
  return out;
}

export function presentPipe(p: Row) {
  return {
    id: p.id,
    spaceId: p.space_id,
    name: p.name,
    description: p.description,
    visibility: p.visibility,
    kind: p.kind,
    icon: p.icon,
    archived: Boolean(p.archived_at),
    isDefault: p.is_default,
    dailyReport: Boolean(p.daily_report),
    weeklyReport: Boolean(p.weekly_report),
    // Planning Poker as chosen for the pipe; null: as its type says (pokerEnabled).
    pokerChoice: p.poker ?? null,
    // How it works in sprints, for a pipe whose type does.
    sprintSettings: worksInSprints(p.kind) ? sprintSettings(p.sprint_settings) : null,
    color: p.color,
    position: p.position,
    createdBy: p.created_by ? { id: p.created_by, name: p.created_by_name } : null,
    counts: p.counts || {},
    createdAt: p.created_at,
  };
}

/** Number of tasks per status of the pipe aliased `p`. */
export const PIPE_COUNTS = `(SELECT json_object_agg(status, n) FROM
  (SELECT status, count(*) AS n FROM tasks t WHERE t.pipe_id = p.id GROUP BY status) c) AS counts`;

export async function loadTaskFor(id: string, userId: string, need?: keyof TaskPermissions) {
  const t = await getTaskRow(uuid(id, "Task"));
  if (!t) throw notFound("Task not found");
  const perms = await taskPermissions(t, userId);
  if (!perms.view) throw notFound("Task not found");
  if (need && !perms[need]) throw forbidden();
  return { t, perms };
}

export async function loadPipeFor(id: unknown, userId: string) {
  const p = await one(
    `SELECT p.*, u.name AS created_by_name FROM pipes p LEFT JOIN users u ON u.id = p.created_by WHERE p.id = $1`,
    [uuid(id, "Pipe")]
  );
  if (!p) throw notFound("Pipe not found");
  const role = await memberRole(p.space_id, userId);
  if (!role && (p.visibility !== "open" || !(await spaceVisible(p.space_id, userId)))) throw notFound("Pipe not found");
  return { p, role };
}

export interface Snapshot {
  space_id: string;
  pipe_id: string | null;
  status: Status;
  /** Label of the board column, as shown at the time. */
  stage: string | null;
  assignee_id: string | null;
  /** Handed to its owner's AI agent ("Toto (MCP)"). */
  assignee_agent: boolean;
  due_date: string | null;
  doc: DocRef | null;
}

export const snapshot = (t: Row): Snapshot => ({
  space_id: t.space_id,
  pipe_id: t.pipe_id,
  status: t.status,
  stage: stageLabel(t.pipe_kind, t.stage),
  assignee_id: t.space_user_id ?? t.assignee_id,
  assignee_agent: Boolean(t.assignee_agent),
  due_date: t.due_date,
  doc: t.outline_doc_id ? { id: t.outline_doc_id, title: t.outline_doc_title, url: t.outline_doc_url } : null,
});

/** The history entry of a task made by a recurring series (recurrence.ts), as any creation. */
export const recordOccurrence: RecordCreated = async (db, taskId, actorId, recurrenceId) => {
  const row = await getTaskRow(taskId, db);
  await recordEvent(db, taskId, actorId, "created", null, snapshot(row!), null, { recurrence: recurrenceId });
};

/** Writes one entry of a task's history, with the state before and after the change, and queues its notifications. */
export async function recordEvent(
  db: Queryable,
  taskId: string,
  actorId: string,
  type: string,
  before: Snapshot | null,
  after: Snapshot,
  comment: string | null = null,
  details: object | null = null,
  /** Off for imports: a whole file of tasks would otherwise e-mail everyone named in it. */
  notify = true
) {
  const { rows } = await db.query(
    `INSERT INTO task_events (task_id, actor_id, type, comment,
       from_space_id, to_space_id, from_pipe_id, to_pipe_id, from_status, to_status,
       from_assignee_id, to_assignee_id, from_due_date, to_due_date, from_doc, to_doc,
       from_stage, to_stage, details, via_token_id, from_assignee_agent, to_assignee_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id`,
    [taskId, actorId, type, comment || null, ...eventSides(before, after), details ? JSON.stringify(details) : null, viaToken(), before ? Boolean(before.assignee_agent) : null, Boolean(after.assignee_agent)]
  );
  const id = Number(rows[0].id);
  // Outgoing webhooks of the pipes concerned (imports too: integrations want every task).
  if (!notify) {
    await queueWebhooks(db, id);
    return;
  }
  // E-mail notifications it causes, in the same transaction.
  await queueNotifications(db, id, await mentionRecipients(db, id));
  // Finished: the tasks that waited only for it are released.
  if (before && !isResolved(before.status) && isResolved(after.status)) await releaseWaiting(db, id);
  await queueWebhooks(db, id);
  // The other members' open pages reload, once it is committed (imports tell them once, at the end).
  const via = viaKind() ?? undefined;
  afterCommit(db, () => {
    const event = { type: "task.updated" as const, taskId, actorId, via };
    notifySpace(after.space_id, event, skipActor(actorId, via));
    if (before && before.space_id !== after.space_id) notifySpace(before.space_id, event, skipActor(actorId, via));
  });
}

/** $5 to $18 of an event: space, pipe, status, assignee, due date, document and column, before and after. */
function eventSides(before: Snapshot | null, after: Snapshot) {
  const doc = (s: Snapshot | null) => (s?.doc ? JSON.stringify(s.doc) : null);
  return [
    before?.space_id ?? null, after.space_id,
    before?.pipe_id ?? null, after.pipe_id,
    before?.status ?? null, after.status,
    before?.assignee_id ?? null, after.assignee_id,
    before?.due_date ?? null, after.due_date,
    doc(before), doc(after),
    before?.stage ?? null, after.stage,
  ];
}

/**
 * Whose pages need not be told of a change: the one who made it from a page (it reloads by itself), but not someone
 * whose agent or access token made it: their open pages must show it.
 */
export const skipActor = (actorId: string, via: unknown = viaKind()) => (via ? undefined : actorId);

/** Tells the space's pages that a task changed, for changes that leave nothing in its history (sub-task edits...). */
export function taskTouched(t: Row, actorId: string) {
  const via = viaKind() ?? undefined;
  notifySpace(t.space_id, { type: "task.updated", taskId: t.id, actorId, via }, skipActor(actorId, via));
}

/** A task that left its pipe left its sprint too (tasks_sprint_on_move): noted in its history, for the burndown. */
export async function leftSprint(db: Queryable, before: Row, after: Row) {
  if (!before.sprint_id || after.sprint_id) return null;
  return sprintChange(await one(`SELECT id, name FROM sprints WHERE id = $1`, [before.sprint_id], db), null);
}

/** Statuses of work under way or finished: reaching one while blocked is allowed, and noted in the history. */
export const FORWARD: Status[] = ["started", "ongoing", "done"];
export const movedWhileBlocked = async (db: Queryable, t: Row, to: Status) =>
  to !== t.status && FORWARD.includes(to) && (await openBlockers(db, t.id)) > 0;

export async function nextPosition(db: Queryable, spaceId: string, pipeId: string | null, stage: string | null): Promise<number> {
  const r = pipeId
    ? await one(`SELECT COALESCE(max(position), 0) + 1 AS p FROM tasks WHERE pipe_id = $1 AND stage = $2`, [pipeId, stage], db)
    : await one(`SELECT COALESCE(max(position), 0) + 1 AS p FROM tasks WHERE space_id = $1 AND pipe_id IS NULL`, [spaceId], db);
  return r!.p;
}

/** Catalog names recorded in an event's details (type, fields), shown in `lang`. */
export function localizeDetails(lang: Locale, d: Row): Row {
  const l = (v: unknown) => (typeof v === "string" ? localize(lang, v) : v);
  return {
    ...d,
    ...(d.taskType ? { taskType: { from: l(d.taskType.from), to: l(d.taskType.to) } } : {}),
    ...(Array.isArray(d.fields) ? { fields: d.fields.map(l) } : {}),
    ...(d.field ? { field: l(d.field) } : {}),
  };
}

/** History of a task; column, type and field names recorded with it are shown in `lang`. */
export async function getEvents(taskId: string, lang: Locale) {
  const { rows } = await query(
    `SELECT e.*, a.name AS actor_name, a.avatar_url AS actor_avatar,
            COALESCE(fsu.name, fs.name) AS from_space_name, COALESCE(tsu.name, ts.name) AS to_space_name,
            fp.name AS from_pipe_name, tp.name AS to_pipe_name,
            fa.name AS from_assignee_name, ta.name AS to_assignee_name,
            vt.name AS via_name, vt.kind AS via_kind
     FROM task_events e
     LEFT JOIN api_tokens vt ON vt.id = e.via_token_id
     JOIN users a ON a.id = e.actor_id
     LEFT JOIN spaces fs ON fs.id = e.from_space_id LEFT JOIN users fsu ON fsu.id = fs.user_id
     LEFT JOIN spaces ts ON ts.id = e.to_space_id LEFT JOIN users tsu ON tsu.id = ts.user_id
     LEFT JOIN pipes fp ON fp.id = e.from_pipe_id
     LEFT JOIN pipes tp ON tp.id = e.to_pipe_id
     LEFT JOIN users fa ON fa.id = e.from_assignee_id
     LEFT JOIN users ta ON ta.id = e.to_assignee_id
     WHERE e.task_id = $1 ORDER BY e.created_at, e.id`,
    [taskId]
  );
  const side = (e: Row, p: "from" | "to") => ({
    location: e[`${p}_space_id`]
      ? {
          spaceId: e[`${p}_space_id`],
          spaceName: e[`${p}_space_name`],
          pipeId: e[`${p}_pipe_id`],
          pipeName: e[`${p}_pipe_name`],
          incoming: !e[`${p}_pipe_id`],
        }
      : null,
    status: e[`${p}_status`],
    stage: e[`${p}_stage`] && localize(lang, e[`${p}_stage`]),
    assignee: e[`${p}_assignee_id`]
      ? { id: e[`${p}_assignee_id`], name: e[`${p}_assignee_name`], ...(e[`${p}_assignee_agent`] ? { agent: true } : {}) }
      : null,
    dueDate: e[`${p}_due_date`],
    doc: e[`${p}_doc`],
  });
  return rows.map((e) => ({
    id: e.id,
    type: e.type,
    comment: e.comment,
    details: e.details && localizeDetails(lang, e.details),
    createdAt: e.created_at,
    actor: { id: e.actor_id, name: e.actor_name, avatarUrl: e.actor_avatar },
    // Done through an access token or an AI agent (MCP): its name, as its owner gave it.
    via: e.via_token_id ? { name: e.via_name, kind: e.via_kind } : null,
    from: side(e, "from"),
    to: side(e, "to"),
  }));
}

export const MAX_ITEMS = 200;

export async function getItems(taskId: string) {
  const { rows } = await query(
    `SELECT i.id, i.text, i.done, i.position, i.done_at, u.name AS done_by_name
     FROM task_items i LEFT JOIN users u ON u.id = i.done_by WHERE i.task_id = $1 ORDER BY i.position, i.created_at`,
    [taskId]
  );
  return rows.map((i) => ({ id: i.id, text: i.text, done: i.done, position: i.position, doneAt: i.done_at, doneBy: i.done_by_name }));
}

export async function ensureUser(id: string | null, db?: Queryable): Promise<string | null> {
  if (!id) return null;
  if (!(await one(`SELECT id FROM users WHERE id = $1`, [uuid(id, "User")], db))) throw bad("Unknown user");
  return id;
}

/** Keeps an explicit assignee only where it makes sense: a member of a team space (none in a personal space). */
export async function keptAssignee(spaceId: string, assigneeId: string | null, db?: Queryable): Promise<string | null> {
  if (!assigneeId) return null;
  const s = await one(`SELECT kind FROM spaces WHERE id = $1`, [spaceId], db);
  return s?.kind === "team" && (await memberRole(spaceId, assigneeId, db)) ? assigneeId : null;
}

/**
 * Like keptAssignee, but rejects an assignee that was explicitly asked for and cannot be kept. In a personal space, its
 * holder is the owner already: naming them is naming no one (the web's owner choice sends them, with or without their
 * AI agent).
 */
export async function checkAssignee(spaceId: string, assigneeId: string | null, db?: Queryable): Promise<string | null> {
  if (assigneeId && (await one(`SELECT 1 FROM spaces WHERE id = $1 AND kind = 'user' AND user_id = $2`, [spaceId, assigneeId], db))) {
    return null;
  }
  const disabled = assigneeId && (await one(`SELECT 1 FROM users WHERE id = $1 AND disabled_at IS NOT NULL`, [assigneeId], db));
  if (assigneeId) await assertSignedInOnce(assigneeId, db);
  if (!assigneeId || (!disabled && (await keptAssignee(spaceId, assigneeId, db)))) return assigneeId;
  const s = await one(`SELECT kind FROM spaces WHERE id = $1`, [spaceId], db);
  throw bad(
    s?.kind === "team"
      ? "The owner must be a member of the team"
      : "A task in a personal space belongs to its holder: send it to someone instead."
  );
}

/** Adds a comment to a task's history, as `actorId` (and "via" the token of the request, or of runVia). */
export async function commentTask(t: Row, actorId: string, body: string, details: object | null = null) {
  await tx(async (client) => {
    const s = snapshot(t);
    await recordEvent(client, t.id, actorId, "comment", s, s, body, details);
    await client.query(`UPDATE tasks SET updated_at = now() WHERE id = $1`, [t.id]);
  });
}

/** Whether someone has an AI agent (MCP) that works: a token or OAuth grant neither revoked nor expired. */
export async function hasAgent(userId: string, db?: Queryable): Promise<boolean> {
  if (!config.mcpEnabled) return false;
  return Boolean(await one(
    `SELECT 1 FROM api_tokens WHERE user_id = $1 AND kind = 'agent' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) LIMIT 1`,
    [userId], db
  ));
}

/**
 * Whether a task goes to its owner's AI agent ("Toto (MCP)"): only that person hands a task to their own agent
 * (`owner`: who the task will belong to), and only with an agent that works.
 */
export async function cleanAssigneeAgent(v: unknown, owner: string | null, uid: string): Promise<boolean> {
  if (v === undefined || v === null || v === false) return false;
  if (v !== true) throw bad("Invalid owner");
  if (owner !== uid) throw bad("Only its owner can hand a task to their AI agent");
  if (!(await hasAgent(uid))) throw bad("Make an AI agent first (Settings › AI agents)");
  return true;
}

/**
 * Outline accounts imported from the workspace take part once they have signed in: until then they get no task and
 * join no team, and are invited instead (POST /users/:id/invite).
 */
export async function assertSignedInOnce(userId: string, db?: Queryable) {
  const u = await one(`SELECT name FROM users WHERE id = $1 AND auth_kind = 'outline' AND last_login_at IS NULL`, [userId], db);
  if (u) throw bad("{name} has not signed in to TasksPipes yet: invite them first.", { name: u.name });
}

/** The same for a recipient space: the person of a personal space must have signed in once. */
export async function assertReachable(spaceId: string) {
  const s = await one(`SELECT user_id FROM spaces WHERE id = $1`, [spaceId]);
  if (s?.user_id) await assertSignedInOnce(s.user_id);
}

export async function assertKindAllowed(kind: string, spaceId: string) {
  if (!pipeTypeById(kind)?.teamOnly) return;
  const s = await one(`SELECT kind FROM spaces WHERE id = $1`, [spaceId]);
  if (s?.kind !== "team") {
    throw bad("A “{type}” pipe is created in a team space (the PSH team for instance), not in a personal space.", { type: pipeTypeById(kind)!.label });
  }
}

/** Tasks of a pipe reserved to a team never leave its space (no sending, no move to another space). */
export function assertStaysInSpace(t: Row, targetSpaceId: string) {
  if (pipeTypeById(t.pipe_kind)?.teamOnly && targetSpaceId !== t.space_id) {
    throw bad("This task holds confidential data: it cannot leave its space.");
  }
}

/** Adds someone to a team (as a member), if not in it yet. */
export async function addMember(db: Queryable, teamId: string, userId: string, addedBy: string) {
  await db.query(
    `INSERT INTO space_members (space_id, user_id, role, added_by)
     SELECT $1, $2, 'member', $3 FROM spaces WHERE id = $1 AND kind = 'team' ON CONFLICT DO NOTHING`,
    [teamId, userId, addedBy]
  );
}

export async function requireTeamAdmin(spaceId: string, userId: string) {
  const s = await getSpace(uuid(spaceId, "Space"), userId);
  if (!s) throw notFound("Space not found");
  if (s.kind !== "team") throw bad("Personal spaces cannot be changed");
  if (s.my_role !== "admin") throw forbidden("Only the team's admins can do this");
  return s;
}

export async function assertAdminRemains(db: Queryable, spaceId: string) {
  const r = await one(`SELECT count(*) AS n FROM space_members WHERE space_id = $1 AND role = 'admin'`, [spaceId], db);
  if (r!.n < 1) throw bad("The team must keep at least one admin");
}

/** Most documents linked to one pipe. */
export const MAX_PIPE_LINKS = 50;

export const presentLink = (l: Row) => ({ id: l.id, source: l.source, url: l.url, title: l.title, outlineDocId: l.outline_doc_id });

export const presentDoc = (d: OutlineDocument, instance: string) => ({
  id: d.id,
  title: d.title || "Sans titre",
  url: absoluteOutlineUrl(d.url, instance),
  updatedAt: d.updatedAt,
  collectionId: d.collectionId,
});

// ---------------------------------------------------------------------------
// Creating a task (POST /tasks, incoming webhooks)

/** The sub-tasks a new task is created with: text or { text, done }, empty ones dropped. */
function cleanItems(v: unknown) {
  if (v !== undefined && !Array.isArray(v)) throw bad("Invalid sub-tasks");
  return ((v ?? []) as unknown[])
    .map((x) => (typeof x === "object" && x ? x : { text: x }) as { text?: unknown; done?: unknown })
    .map((x) => ({ text: text(x.text, "Sub-task", { max: 500 }), done: x.done === true }))
    .filter((x) => x.text)
    .slice(0, MAX_ITEMS);
}

/** Where a new task goes: straight into a pipe (its column), or sent to a space's incoming bucket. */
async function createTarget(uid: string, b: Record<string, any>, type: ReturnType<typeof taskType>) {
  const st = status(b.status);
  if (b.pipeId) {
    // Creating straight into a pipe: own pipe, or someone else's open pipe.
    const { p } = await loadPipeFor(b.pipeId, uid);
    if (p.archived_at) throw bad("This pipe is archived");
    const c = resolveStage(p.kind, b.stage, b.status === undefined ? null : st);
    assertTaskTypeUsable(type, uid, p.kind);
    return { spaceId: p.space_id as string, pipeId: p.id as string | null, senderId: null as string | null, status: c.status, stage: c.id as string | null };
  }
  assertTaskTypeUsable(type, uid, null);
  // Otherwise the task is sent to a space's incoming bucket.
  const spaceId = uuid(b.spaceId, "Space");
  if (!(await spaceVisible(spaceId, uid))) throw notFound("Space not found");
  await assertReachable(spaceId);
  if (!(await incomingTaskTypes(spaceId, uid)).has(type.id)) throw bad("This task type fits none of the recipient's pipes");
  return { spaceId, pipeId: null, senderId: uid, status: st, stage: null };
}

/** Owner (or the owner's AI agent), sprint and labels of a new task, checked against where it goes. */
async function createOwnerAndPlanning(uid: string, b: Record<string, any>, spaceId: string, pipeId: string | null) {
  const assigneeId = await checkAssignee(spaceId, await ensureUser(optUuid(b.assigneeId, "Owner")));
  // Handed at once to its owner's AI agent: the person of a personal space, or the chosen owner of a team's task.
  const assigneeAgent = b.assigneeAgent === undefined ? false
    : await cleanAssigneeAgent(b.assigneeAgent, (await one(`SELECT user_id FROM spaces WHERE id = $1`, [spaceId]))?.user_id ?? assigneeId, uid);
  // Straight into a sprint of the pipe (the board shows one).
  const sprint = b.sprintId ? await cleanSprintId(b.sprintId, pipeId, pipeId ? (await one(`SELECT kind FROM pipes WHERE id = $1`, [pipeId]))!.kind : null) : null;
  // Labels of the space, put by those who edit its tasks: in a pipe one adds to, or in an incoming of one's own.
  const labelIds = b.labelIds === undefined ? [] : await cleanLabelIds(b.labelIds, spaceId);
  if (labelIds.length && !pipeId && !(await memberRole(spaceId, uid))) throw forbidden();
  return { assigneeId, assigneeAgent, sprint, labelIds };
}

const docColumns = (doc: DocRef | null) => [doc?.id ?? null, doc?.title ?? null, doc?.url ?? null];

/** What the creation event tells beyond the task: who its description mentions, the sprint it starts in. */
function creationDetails(description: string, sprint: Parameters<typeof sprintChange>[1] | null) {
  const mentioned = mentionedIds(description);
  const created = { ...(mentioned.length ? { mentioned } : {}), ...(sprint ? sprintChange(null, sprint) : {}) };
  return Object.keys(created).length ? created : null;
}

/**
 * Creates a task, as `uid`, from what POST /tasks takes (also used by incoming webhooks: routes.ts gitWebhooks):
 * straight into a pipe (pipeId), or sent to a space's incoming (spaceId). Every check of the API applies. Its id.
 */
export async function createTask(uid: string, byName: string, b: Record<string, any>): Promise<string> {
  const title = text(b.title, "Title", { required: true, max: 300 });
  const description = text(b.description, "Description");
  const dueDate = dateOrNull(b.dueDate);
  const startDate = startDateOrNull(b.startDate);
  checkDates(startDate, dueDate);
  const doc = docOrNull(b.outlineDoc);
  const comment = text(b.comment, "Comment") || null;
  const type = taskType(b.taskType);
  const { values } = cleanFields(type, b.fields ?? {});
  const priority = cleanPriority(b.priority);
  const points = cleanPoints(b.points);
  const estimate = cleanEstimate(b.estimateMinutes);
  const items = cleanItems(b.items);
  const { spaceId, pipeId, senderId, status: st, stage } = await createTarget(uid, b, type);
  const { assigneeId, assigneeAgent, sprint, labelIds } = await createOwnerAndPlanning(uid, b, spaceId, pipeId);

  const id = await tx(async (client) => {
    const position = await nextPosition(client, spaceId, pipeId, stage);
    const row = await one(
      `INSERT INTO tasks (title, description, space_id, pipe_id, status, stage, position, assignee_id, due_date,
                          outline_doc_id, outline_doc_title, outline_doc_url, author_id, sender_id, task_type, fields, priority,
                          estimate_minutes, points, sprint_id, start_date, assignee_agent, created_via_token_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,jsonb_strip_nulls($16::jsonb),$17,$18,$19,$20,$21,$22,$23) RETURNING id`,
      [title, description, spaceId, pipeId, st, stage, position, assigneeId, dueDate,
       ...docColumns(doc), uid, senderId, type.id, JSON.stringify(values), priority, estimate, points,
       sprint?.id ?? null, startDate, assigneeAgent, viaToken()],
      client
    ).then((r) => getTaskRow(r!.id, client));
    if (labelIds.length) await setTaskLabels(client, row!.id, labelIds);
    for (const [i, item] of items.entries()) {
      await client.query(
        `INSERT INTO task_items (task_id, text, done, position, done_by, done_at)
         VALUES ($1, $2, $3, $4, CASE WHEN $3 THEN $5::uuid END, CASE WHEN $3 THEN now() END)`,
        [row!.id, item.text, item.done, i + 1, uid]
      );
    }
    await recordEvent(client, row!.id, uid, pipeId ? "created" : "sent", null, snapshot(row!), comment, creationDetails(description, sprint));
    return row!.id as string;
  });
  if (!pipeId) {
    const row = await getTaskRow(id);
    notifySpace(spaceId, { type: "task.sent", task: { id, number: row!.number, title }, by: byName }, uid);
  }
  return id;
}
