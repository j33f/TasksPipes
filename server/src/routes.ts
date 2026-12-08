import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { afterCommit, loadCustomTypes, one, pool, query, syncStages, tx, type Queryable, type Row } from "./db.js";
import { absoluteOutlineUrl, type OutlineDocument } from "./outline.js";
import { linkSource } from "./links.js";
import { HttpError, bad, forbidden, notFound } from "./errors.js";
import {
  DEFAULT_PIPE_TYPE, allPipeTypes, allTaskTypes, pipeTypeById, resolveStage, stageLabel, taskTypeById, usableBy, type TaskType,
} from "./pipeTypes.js";
import { validatePipeType, validateTaskType } from "./designer.js";
import { exportModels, importModels } from "./models-io.js";
import { latestReportDay, latestReportWeek, pipeDailyReport, pipeWeeklyReport, reportDay, stepTimes } from "./reports.js";
import { lastWeekday, localDay } from "./time.js";
import { PROVIDERS, TASK_KEY_PREFIX, gitItems, verifyGithub, verifyGitlab, type GitItem, type Provider } from "./git.js";
import crypto from "node:crypto";
import { cleanFields } from "./fields.js";
import { csvSeparator, isLocale, LANG_SQL, langOf, localeOf, localize, localizePipeType, localizeTaskType, tr, type Locale } from "./i18n.js";
import QRCode from "qrcode";
import { INVITE_LINK_HOURS, createLoginLink, decrypt, encrypt, ensurePersonalSpace, reenableInvited, signsInWithEmail } from "./auth.js";
import { newSecret, otpauthUrl, verifyTotp } from "./totp.js";
import { isEmail, sendLinkMail, sendOutlineInvite } from "./mail.js";
import { notifySpace, notifyUser } from "./realtime.js";
import { assertEditable, lockRoutes } from "./locks.js";
import { inboxRoutes } from "./inbox.js";
import { viaKind, viaToken } from "./via.js";
import { cleanTemplates, receive } from "./incoming.js";
import { calendarUrl } from "./calendar.js";
import { adminRoutes } from "./admin.js";
import { requestIsAdmin } from "./admin-check.js";
import { accountRoutes } from "./account.js";
import { passkeyRoutes } from "./passkeys.js";
import { mergeRoutes, signInEmails } from "./accounts.js";
import { tokenRoutes } from "./api.js";
import { queueWebhooks, webhookRoutes } from "./webhooks.js";
import { myReportRoutes } from "./my-report.js";
import { myReportOutlineRoutes } from "./my-report-outline.js";
import { mentionRecipients, mentionable, mentionableNew, mentionedIds, newMentions } from "./mentions.js";
import { occurrencesBetween, presentRecurrence, recurrenceRoutes, type RecordCreated, type Rule } from "./recurrence.js";
import { LIMITS, perPerson, rateLimited } from "./rate-limit.js";
import { cleanPrefs, notificationState, prefsOf, queueNotifications, savePrefs } from "./notifications.js";
import { searchTasks } from "./search.js";
import { hasDevices, pushRoutes } from "./push.js";
import { updateRoutes } from "./updates.js";
import { emailDomainAllowed } from "./settings.js";
import { aiReady } from "./ai.js";
import { assistDiscussion, assistQuestions, assistSearch, assistTask, cleanExchange, rephrase } from "./assistant.js";
import { cleanLabelIds, cleanPriority, keepSpaceLabels, labelRoutes, setTaskLabels } from "./labels.js";
import { cleanPoints } from "./points.js";
import { cleanSprintId, cleanSprintSettings, pipeSprints, pipeVelocity, sprintChange, sprintRoutes, sprintSettings, worksInSprints } from "./sprints.js";
import { sendSprintReport } from "./sprint-report.js";
import { exportSprintToOutline, outlineReportRoutes } from "./outline-reports.js";
import { pokerEnabled, pokerRoutes } from "./poker.js";
import { cleanDay, cleanEstimate, cleanMinutes, cleanNote, getEntry, presentEntry, timeEntries } from "./worklog.js";
import { addDependency, addRelation, dependenciesOf, isResolved, openBlockers, releaseWaiting, removeRelation } from "./dependencies.js";
import { columnsFor, csvRows, exportCsv, exportJson, planImport, targetsFor, taskTypesOf, trelloRows, TRELLO_MAPPING, type ExportedTask, type Person, type Target } from "./pipe-io.js";
import {
  SPACE_NAME, TASK_SELECT, getTaskRow, isConfidential, memberRole, spaceVisible, taskPermissions, taskVisibleSql, teamOnlyKinds, type TaskPermissions,
} from "./access.js";

export const STATUSES = ["backlog", "ready", "started", "ongoing", "blocked", "abandoned", "done"] as const;
type Status = (typeof STATUSES)[number];
const MAX_FILE_SIZE = 50 * 1024 * 1024;
/** The calendar shows at most this many days, and tasks. */
const CALENDAR_DAYS = 62;
const CALENDAR_LIMIT = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = Record<string, any>;
type Req = FastifyRequest<{ Params: Record<string, string>; Body: Body; Querystring: Record<string, string> }>;

// ---------------------------------------------------------------------------
// Input helpers

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw bad("{label} is invalid", { label });
  return value;
}
const optUuid = (value: unknown, label: string) =>
  value === null || value === undefined || value === "" ? null : uuid(value, label);

function text(value: unknown, label: string, { required = false, max = 100_000 } = {}): string {
  const v = typeof value === "string" ? value.trim() : "";
  if (required && !v) throw bad("{label} is required", { label });
  if (v.length > max) throw bad("{label} is too long", { label });
  return v;
}

function dateOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw bad("Invalid due date");
  return value;
}

function startDateOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw bad("Invalid start date");
  return value;
}

/** A start after the due date is refused (either may be missing). */
function checkDates(start: string | null, due: string | null) {
  if (start && due && String(due).slice(0, 10) < start) throw bad("A task cannot be due before it starts");
}

function status(value: unknown, fallback: Status = "backlog"): Status {
  if (value === undefined || value === null) return fallback;
  if (!STATUSES.includes(value as Status)) throw bad("Invalid status");
  return value as Status;
}

interface DocRef {
  id: string;
  title: string;
  url: string | null;
}

function docOrNull(doc: unknown): DocRef | null {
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
const color = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(v.trim())) return v.trim();
  throw bad("Invalid colour");
};
function taskType(value: unknown) {
  const t = taskTypeById(value === undefined || value === null || value === "" ? "task" : value);
  if (!t) throw bad("Invalid task type");
  return t;
}

const icon = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 32) : null);

/** A pipe type someone may choose (someone else's private type only if the pipe already has it). */
function pipeKind(value: unknown, userId: string, current?: string): string {
  if (value === undefined || value === null || value === "") return DEFAULT_PIPE_TYPE;
  const t = pipeTypeById(value);
  if (!t || (value !== current && !usableBy(t, userId))) throw bad("Invalid pipe type");
  return t.id;
}

/** Someone else's private task type is usable only where a pipe type offers it, or on a task that already has it. */
function assertTaskTypeUsable(type: TaskType, userId: string, pipeKindId: string | null, current?: string) {
  if (type.id === current || usableBy(type, userId) || pipeTypeById(pipeKindId)?.taskTypes.includes(type.id)) return;
  throw bad("Invalid task type");
}

/**
 * Task types of a task sent to a space's incoming: the plain task, and those of the space's pipes the sender sees
 * (all of them for a member, the open ones otherwise, so that no private pipe shows through), archived ones left out.
 */
async function incomingTaskTypes(spaceId: string, userId: string): Promise<Set<string>> {
  const { rows } = await query(
    `SELECT DISTINCT p.kind FROM pipes p WHERE p.space_id = $1 AND p.archived_at IS NULL
       AND (p.visibility = 'open' OR EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = p.space_id AND m.user_id = $2))`,
    [spaceId, userId]
  );
  return new Set(["task", ...rows.flatMap((r) => pipeTypeById(r.kind)?.taskTypes ?? [])]);
}

/** A priority filter: 1 to 4, or 0 for tasks without one. */
function searchPriority(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 4) throw bad("Invalid priority");
  return n;
}

// ---------------------------------------------------------------------------
// Data access helpers

function getSpace(id: string, userId: string) {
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

const personalSpaceId = async (userId: string, db?: Queryable): Promise<string> =>
  (await one(`SELECT id FROM spaces WHERE user_id = $1`, [userId], db))?.id;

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
    pipe: t.pipe_id ? { id: t.pipe_id, name: t.pipe_name, visibility: t.pipe_visibility, kind: t.pipe_kind } : null,
    inIncoming: !t.pipe_id,
    author: { id: t.author_id, name: t.author_name, avatarUrl: t.author_avatar },
    // Created through an access token or an AI agent (MCP): its name and kind.
    createdVia: t.created_via_token_id ? { name: t.created_via_name, kind: t.created_via_kind } : null,
    // In a personal space the task belongs to that person; elsewhere to its (optional) assignee.
    // agent: handed to that person's AI agent ("Toto (MCP)").
    assignee: t.space_user_id
      ? { id: t.space_user_id, name: t.space_name, avatarUrl: t.space_user_avatar, agent: Boolean(t.assignee_agent) }
      : t.assignee_id
        ? { id: t.assignee_id, name: t.assignee_name, avatarUrl: t.assignee_avatar, agent: Boolean(t.assignee_agent) }
        : null,
    sender: t.sender_id ? { id: t.sender_id, name: t.sender_name, avatarUrl: t.sender_avatar } : null,
    outlineDoc: t.outline_doc_id ? { id: t.outline_doc_id, title: t.outline_doc_title, url: t.outline_doc_url } : null,
    commentCount: t.comment_count,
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
    createdAt: t.created_at,
    updatedAt: t.updated_at,
  };
}

/** How many projected recurrence occurrences the calendar shows at most. */
const CALENDAR_OCCURRENCES = 500;

/**
 * Future occurrences of scheduled recurring series, projected onto the calendar before the scheduler makes them.
 * Each ghost copies the series' latest task (title, pipe, owner, priority…) with the occurrence's date; a slot already
 * materialised (among `made`) or in the past is left out. Same visibility, scope, space and pipe filters as the tasks.
 * after_done series have no fixed future dates, so only scheduled ones are projected.
 */
async function calendarOccurrences(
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

function presentPipe(p: Row) {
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
const PIPE_COUNTS = `(SELECT json_object_agg(status, n) FROM
  (SELECT status, count(*) AS n FROM tasks t WHERE t.pipe_id = p.id GROUP BY status) c) AS counts`;

async function loadTaskFor(id: string, userId: string, need?: keyof TaskPermissions) {
  const t = await getTaskRow(uuid(id, "Task"));
  if (!t) throw notFound("Task not found");
  const perms = await taskPermissions(t, userId);
  if (!perms.view) throw notFound("Task not found");
  if (need && !perms[need]) throw forbidden();
  return { t, perms };
}

async function loadPipeFor(id: unknown, userId: string) {
  const p = await one(
    `SELECT p.*, u.name AS created_by_name FROM pipes p LEFT JOIN users u ON u.id = p.created_by WHERE p.id = $1`,
    [uuid(id, "Pipe")]
  );
  if (!p) throw notFound("Pipe not found");
  const role = await memberRole(p.space_id, userId);
  if (!role && (p.visibility !== "open" || !(await spaceVisible(p.space_id, userId)))) throw notFound("Pipe not found");
  return { p, role };
}

interface Snapshot {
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

const snapshot = (t: Row): Snapshot => ({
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
async function recordEvent(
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
    [
      taskId, actorId, type, comment || null,
      before?.space_id ?? null, after.space_id,
      before?.pipe_id ?? null, after.pipe_id,
      before?.status ?? null, after.status,
      before?.assignee_id ?? null, after.assignee_id,
      before?.due_date ?? null, after.due_date,
      before?.doc ? JSON.stringify(before.doc) : null,
      after.doc ? JSON.stringify(after.doc) : null,
      before?.stage ?? null, after.stage,
      details ? JSON.stringify(details) : null,
      viaToken(),
      before ? Boolean(before.assignee_agent) : null, Boolean(after.assignee_agent),
    ]
  );
  // E-mail notifications it causes, in the same transaction.
  if (notify) await queueNotifications(db, Number(rows[0].id), await mentionRecipients(db, Number(rows[0].id)));
  // Finished: the tasks that waited only for it are released.
  if (notify && before && !isResolved(before.status) && isResolved(after.status)) await releaseWaiting(db, Number(rows[0].id));
  // Outgoing webhooks of the pipes concerned (imports too: integrations want every task).
  await queueWebhooks(db, Number(rows[0].id));
  // The other members' open pages reload, once it is committed (imports tell them once, at the end).
  if (notify) {
    const via = viaKind() ?? undefined;
    afterCommit(db, () => {
      const event = { type: "task.updated" as const, taskId, actorId, via };
      notifySpace(after.space_id, event, skipActor(actorId, via));
      if (before && before.space_id !== after.space_id) notifySpace(before.space_id, event, skipActor(actorId, via));
    });
  }
}

/**
 * Whose pages need not be told of a change: the one who made it from a page (it reloads by itself), but not someone
 * whose agent or access token made it: their open pages must show it.
 */
const skipActor = (actorId: string, via: unknown = viaKind()) => (via ? undefined : actorId);

/** Tells the space's pages that a task changed, for changes that leave nothing in its history (sub-task edits...). */
function taskTouched(t: Row, actorId: string) {
  const via = viaKind() ?? undefined;
  notifySpace(t.space_id, { type: "task.updated", taskId: t.id, actorId, via }, skipActor(actorId, via));
}

/** A task that left its pipe left its sprint too (tasks_sprint_on_move): noted in its history, for the burndown. */
async function leftSprint(db: Queryable, before: Row, after: Row) {
  if (!before.sprint_id || after.sprint_id) return null;
  return sprintChange(await one(`SELECT id, name FROM sprints WHERE id = $1`, [before.sprint_id], db), null);
}

/** Statuses of work under way or finished: reaching one while blocked is allowed, and noted in the history. */
const FORWARD: Status[] = ["started", "ongoing", "done"];
const movedWhileBlocked = async (db: Queryable, t: Row, to: Status) =>
  to !== t.status && FORWARD.includes(to) && (await openBlockers(db, t.id)) > 0;

async function nextPosition(db: Queryable, spaceId: string, pipeId: string | null, stage: string | null): Promise<number> {
  const r = pipeId
    ? await one(`SELECT COALESCE(max(position), 0) + 1 AS p FROM tasks WHERE pipe_id = $1 AND stage = $2`, [pipeId, stage], db)
    : await one(`SELECT COALESCE(max(position), 0) + 1 AS p FROM tasks WHERE space_id = $1 AND pipe_id IS NULL`, [spaceId], db);
  return r!.p;
}

/** Catalog names recorded in an event's details (type, fields), shown in `lang`. */
function localizeDetails(lang: Locale, d: Row): Row {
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

const MAX_ITEMS = 200;

async function getItems(taskId: string) {
  const { rows } = await query(
    `SELECT i.id, i.text, i.done, i.position, i.done_at, u.name AS done_by_name
     FROM task_items i LEFT JOIN users u ON u.id = i.done_by WHERE i.task_id = $1 ORDER BY i.position, i.created_at`,
    [taskId]
  );
  return rows.map((i) => ({ id: i.id, text: i.text, done: i.done, position: i.position, doneAt: i.done_at, doneBy: i.done_by_name }));
}

async function ensureUser(id: string | null, db?: Queryable): Promise<string | null> {
  if (!id) return null;
  if (!(await one(`SELECT id FROM users WHERE id = $1`, [uuid(id, "User")], db))) throw bad("Unknown user");
  return id;
}

/** Keeps an explicit assignee only where it makes sense: a member of a team space (none in a personal space). */
async function keptAssignee(spaceId: string, assigneeId: string | null, db?: Queryable): Promise<string | null> {
  if (!assigneeId) return null;
  const s = await one(`SELECT kind FROM spaces WHERE id = $1`, [spaceId], db);
  return s?.kind === "team" && (await memberRole(spaceId, assigneeId, db)) ? assigneeId : null;
}

/**
 * Like keptAssignee, but rejects an assignee that was explicitly asked for and cannot be kept. In a personal space, its
 * holder is the owner already: naming them is naming no one (the web's owner choice sends them, with or without their
 * AI agent).
 */
async function checkAssignee(spaceId: string, assigneeId: string | null, db?: Queryable): Promise<string | null> {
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
async function cleanAssigneeAgent(v: unknown, owner: string | null, uid: string): Promise<boolean> {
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
async function assertSignedInOnce(userId: string, db?: Queryable) {
  const u = await one(`SELECT name FROM users WHERE id = $1 AND auth_kind = 'outline' AND last_login_at IS NULL`, [userId], db);
  if (u) throw bad("{name} has not signed in to TasksPipes yet: invite them first.", { name: u.name });
}

/** The same for a recipient space: the person of a personal space must have signed in once. */
async function assertReachable(spaceId: string) {
  const s = await one(`SELECT user_id FROM spaces WHERE id = $1`, [spaceId]);
  if (s?.user_id) await assertSignedInOnce(s.user_id);
}

async function assertKindAllowed(kind: string, spaceId: string) {
  if (!pipeTypeById(kind)?.teamOnly) return;
  const s = await one(`SELECT kind FROM spaces WHERE id = $1`, [spaceId]);
  if (s?.kind !== "team") {
    throw bad("A “{type}” pipe is created in a team space (the PSH team for instance), not in a personal space.", { type: pipeTypeById(kind)!.label });
  }
}

/** Tasks of a pipe reserved to a team never leave its space (no sending, no move to another space). */
function assertStaysInSpace(t: Row, targetSpaceId: string) {
  if (pipeTypeById(t.pipe_kind)?.teamOnly && targetSpaceId !== t.space_id) {
    throw bad("This task holds confidential data: it cannot leave its space.");
  }
}

/** Adds someone to a team (as a member), if not in it yet. */
async function addMember(db: Queryable, teamId: string, userId: string, addedBy: string) {
  await db.query(
    `INSERT INTO space_members (space_id, user_id, role, added_by)
     SELECT $1, $2, 'member', $3 FROM spaces WHERE id = $1 AND kind = 'team' ON CONFLICT DO NOTHING`,
    [teamId, userId, addedBy]
  );
}

async function requireTeamAdmin(spaceId: string, userId: string) {
  const s = await getSpace(uuid(spaceId, "Space"), userId);
  if (!s) throw notFound("Space not found");
  if (s.kind !== "team") throw bad("Personal spaces cannot be changed");
  if (s.my_role !== "admin") throw forbidden("Only the team's admins can do this");
  return s;
}

async function assertAdminRemains(db: Queryable, spaceId: string) {
  const r = await one(`SELECT count(*) AS n FROM space_members WHERE space_id = $1 AND role = 'admin'`, [spaceId], db);
  if (r!.n < 1) throw bad("The team must keep at least one admin");
}

/** Most documents linked to one pipe. */
const MAX_PIPE_LINKS = 50;

const presentLink = (l: Row) => ({ id: l.id, source: l.source, url: l.url, title: l.title, outlineDocId: l.outline_doc_id });

const presentDoc = (d: OutlineDocument, instance: string) => ({
  id: d.id,
  title: d.title || "Sans titre",
  url: absoluteOutlineUrl(d.url, instance),
  updatedAt: d.updatedAt,
  collectionId: d.collectionId,
});

// ---------------------------------------------------------------------------
// Routes (mounted under /api, all require a session)

/**
 * Creates a task, as `uid`, from what POST /tasks takes (also used by incoming webhooks, routes.ts gitWebhooks):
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
  if (b.items !== undefined && !Array.isArray(b.items)) throw bad("Invalid sub-tasks");
  const items = ((b.items ?? []) as unknown[])
    .map((x) => (typeof x === "object" && x ? x : { text: x }) as { text?: unknown; done?: unknown })
    .map((x) => ({ text: text(x.text, "Sub-task", { max: 500 }), done: x.done === true }))
    .filter((x) => x.text)
    .slice(0, MAX_ITEMS);
  let st = status(b.status);
  let stage: string | null = null;

  let spaceId: string;
  let pipeId: string | null = null;
  let senderId: string | null = null;
  if (b.pipeId) {
    // Creating straight into a pipe: own pipe, or someone else's open pipe.
    const { p } = await loadPipeFor(b.pipeId, uid);
    if (p.archived_at) throw bad("This pipe is archived");
    spaceId = p.space_id;
    pipeId = p.id;
    const c = resolveStage(p.kind, b.stage, b.status === undefined ? null : st);
    st = c.status;
    stage = c.id;
    assertTaskTypeUsable(type, uid, p.kind);
  } else {
    assertTaskTypeUsable(type, uid, null);
    // Otherwise the task is sent to a space's incoming bucket.
    spaceId = uuid(b.spaceId, "Space");
    if (!(await spaceVisible(spaceId, uid))) throw notFound("Space not found");
    await assertReachable(spaceId);
    if (!(await incomingTaskTypes(spaceId, uid)).has(type.id)) throw bad("This task type fits none of the recipient's pipes");
    senderId = uid;
  }
  const assigneeId = await checkAssignee(spaceId, await ensureUser(optUuid(b.assigneeId, "Owner")));
  // Handed at once to its owner's AI agent: the person of a personal space, or the chosen owner of a team's task.
  const assigneeAgent = b.assigneeAgent === undefined ? false
    : await cleanAssigneeAgent(b.assigneeAgent, (await one(`SELECT user_id FROM spaces WHERE id = $1`, [spaceId]))?.user_id ?? assigneeId, uid);
  // Straight into a sprint of the pipe (the board shows one).
  const sprint = b.sprintId ? await cleanSprintId(b.sprintId, pipeId, pipeId ? (await one(`SELECT kind FROM pipes WHERE id = $1`, [pipeId]))!.kind : null) : null;
  // Labels of the space, put by those who edit its tasks: in a pipe one adds to, or in an incoming of one's own.
  const labelIds = b.labelIds === undefined ? [] : await cleanLabelIds(b.labelIds, spaceId);
  if (labelIds.length && !pipeId && !(await memberRole(spaceId, uid))) throw forbidden();

  const id = await tx(async (client) => {
    const position = await nextPosition(client, spaceId, pipeId, stage);
    const row = await one(
      `INSERT INTO tasks (title, description, space_id, pipe_id, status, stage, position, assignee_id, due_date,
                          outline_doc_id, outline_doc_title, outline_doc_url, author_id, sender_id, task_type, fields, priority,
                          estimate_minutes, points, sprint_id, start_date, assignee_agent, created_via_token_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,jsonb_strip_nulls($16::jsonb),$17,$18,$19,$20,$21,$22,$23) RETURNING id`,
      [title, description, spaceId, pipeId, st, stage, position, assigneeId, dueDate,
       doc?.id ?? null, doc?.title ?? null, doc?.url ?? null, uid, senderId, type.id, JSON.stringify(values), priority, estimate, points,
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
    const mentioned = mentionedIds(description);
    const created = { ...(mentioned.length ? { mentioned } : {}), ...(sprint ? sprintChange(null, sprint) : {}) };
    await recordEvent(client, row!.id, uid, pipeId ? "created" : "sent", null, snapshot(row!), comment, Object.keys(created).length ? created : null);
    return row!.id as string;
  });
  if (!pipeId) {
    const row = await getTaskRow(id);
    notifySpace(spaceId, { type: "task.sent", task: { id, number: row!.number, title }, by: byName }, uid);
  }
  return id;
}

export async function apiRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (req) => {
    if (!req.user) throw new HttpError(401, "Not signed in");
  });
  const me = (req: FastifyRequest) => req.user!.id;
  await app.register(adminRoutes);
  await app.register(tokenRoutes);
  await app.register(webhookRoutes);
  await app.register(myReportRoutes);
  await app.register(myReportOutlineRoutes);
  await app.register(recurrenceRoutes);
  await app.register(labelRoutes);
  await app.register(pushRoutes);
  await app.register(inboxRoutes);
  await app.register(updateRoutes);
  await app.register(accountRoutes, { present: presentTask, events: getEvents });
  await app.register(passkeyRoutes);
  await app.register(mergeRoutes);
  await app.register(sprintRoutes, {
    loadPipeFor,
    recordSprintChange: async (db, taskId, actorId, details) => {
      const s = snapshot((await getTaskRow(taskId, db))!);
      await recordEvent(db, taskId, actorId, "fields", s, s, null, details, false);
    },
    today: () => localDay(new Date(), config.timezone),
    sendReport: (p, sprint) => sendSprintReport(p, sprint),
    exportReport: (p, sprint) => exportSprintToOutline(p, sprint),
  });
  await app.register(outlineReportRoutes, { loadPipeFor, latestReportDay, reportDay });
  await app.register(lockRoutes, { loadTaskFor });
  await app.register(pokerRoutes, {
    loadPipeFor,
    setPoints: async (db, taskId, actorId, points) => {
      const before = (await getTaskRow(taskId, db))!;
      if ((before.points ?? null) === points) return;
      await db.query(`UPDATE tasks SET points = $2, updated_at = now() WHERE id = $1`, [taskId, points]);
      const s = snapshot(before);
      await recordEvent(db, taskId, actorId, "fields", s, s, null, { points: { from: before.points ?? null, to: points }, poker: true });
    },
  });

  app.get("/me", async (req) => {
    // An account that follows its browser's language: keep it, so that e-mails and reports come in it too.
    const seen = req.headers["x-locale"];
    if (!req.user!.locale && typeof seen === "string" && isLocale(seen)) {
      await query(`UPDATE users SET browser_locale = $2 WHERE id = $1 AND browser_locale IS DISTINCT FROM $2`, [me(req), seen]);
    }
    return {
      user: req.user,
      personalSpaceId: await personalSpaceId(me(req)),
      outlineUrl: req.outlineUrl,
      // Administrator of the instance (ADMIN_EMAILS): the administration page is offered.
      admin: await requestIsAdmin(req),
      features: {
        invitations: config.allowEmailInvitations, notifications: notificationState.enabled, outline: config.outlineEnabled,
        // A pipe's publishing to Outline can connect an Outline account with OAuth (the configured server only).
        outlineConnect: config.outlineEnabled && config.oauthEnabled && req.outlineUrl === config.outlineUrl,
        // AI agents over MCP (mcp.ts): agent tokens can be made.
        mcp: config.mcpEnabled,
        // The AI assistant (ai.ts): an AI is connected with a model chosen.
        ai: aiReady(),
      },
      // An AI agent that works: tasks can be handed to it ("me (MCP)").
      hasAgent: await hasAgent(me(req)),
      // Addresses one also signs in with by e-mailed link (given by an administrator, or of a merged account).
      signInEmails: await signInEmails(me(req)),
      // The instance's AI answers comments on the tasks handed to the agent (ai-replies.ts).
      aiReplies: Boolean((await one(`SELECT ai_replies FROM users WHERE id = $1`, [me(req)]))?.ai_replies),
      // Choices of notifications: by e-mail when it is set up, and for push notifications.
      notificationPrefs: prefsOf((await one(`SELECT notification_prefs FROM users WHERE id = $1`, [me(req)]))?.notification_prefs),
    };
  });

  app.put("/me/notifications", async (req: Req) => {
    // Without e-mail, the choices still apply to push notifications, for those who turned them on.
    if (!notificationState.enabled && !(await hasDevices(me(req)))) throw notFound("Not found");
    return { notificationPrefs: await savePrefs(me(req), cleanPrefs(req.body)) };
  });

  // ----- Avatar of e-mail accounts (Outline accounts use their Outline picture) ----

  // A fixed list of checks, not a lookup: a declared type such as "constructor" matches nothing.
  const isAvatarImage = (mime: string, b: Buffer) => {
    switch (mime) {
      case "image/png": return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      case "image/jpeg": return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
      case "image/webp": return b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP";
      case "image/gif": return b.subarray(0, 4).toString() === "GIF8";
      default: return false;
    }
  };

  app.post("/me/avatar", { bodyLimit: 2 * 1024 * 1024 }, async (req: Req) => {
    if (req.user!.kind === "outline") throw bad("The picture of an Outline account is changed in Outline");
    const content = req.body as unknown as Buffer;
    const mime = String(req.headers["x-file-type"] || "");
    // Checked against the file's first bytes, not only its declared type.
    if (!Buffer.isBuffer(content) || !isAvatarImage(mime, content)) throw bad("The picture must be a PNG, JPEG, WebP or GIF image");
    await query(
      `INSERT INTO user_avatars (user_id, mime, content) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET mime = EXCLUDED.mime, content = EXCLUDED.content, updated_at = now()`,
      [me(req), mime, content]
    );
    // The URL changes with each picture, so that it can be cached for long.
    await query(`UPDATE users SET avatar_url = $2, updated_at = now() WHERE id = $1`, [me(req), `/api/avatars/${me(req)}?v=${Date.now()}`]);
    return { ok: true };
  });

  app.delete("/me/avatar", async (req: Req) => {
    if (req.user!.kind === "outline") throw bad("The picture of an Outline account is changed in Outline");
    await query(`DELETE FROM user_avatars WHERE user_id = $1`, [me(req)]);
    await query(`UPDATE users SET avatar_url = NULL, updated_at = now() WHERE id = $1`, [me(req)]);
    return { ok: true };
  });

  app.get("/avatars/:id", async (req: Req, reply) => {
    const a = await one(`SELECT mime, content FROM user_avatars WHERE user_id = $1`, [uuid(req.params.id, "User")]);
    if (!a) throw notFound();
    return reply
      .header("Content-Type", a.mime)
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "sandbox")
      .header("Cache-Control", "private, max-age=31536000, immutable")
      .send(a.content);
  });

  // ----- My account (e-mail accounts: name and TOTP; passkeys in passkeys.ts) -

  // Display preferences (language, theme: null follows the browser), and the name of e-mail accounts.
  app.patch("/me", async (req: Req) => {
    const b = req.body || {};
    const u = req.user!;
    let name = u.name;
    if ("name" in b) {
      if (u.kind === "outline") throw bad("The name of an Outline account is changed in Outline");
      name = text(b.name, "Name", { required: true, max: 120 });
    }
    const locale = "locale" in b ? (b.locale === null ? null : isLocale(b.locale) ? b.locale : bad("Invalid language")) : u.locale;
    const theme = "theme" in b ? (b.theme === null ? null : ["light", "dark"].includes(b.theme) ? b.theme : bad("Invalid theme")) : u.theme;
    if (locale instanceof HttpError) throw locale;
    if (theme instanceof HttpError) throw theme;
    // The instance's AI answers comments on the tasks handed to one's agent (ai-replies.ts).
    const aiReplies = "aiReplies" in b ? b.aiReplies === true : undefined;
    await query(
      `UPDATE users SET name = $2, locale = $3, theme = $4, ai_replies = COALESCE($5, ai_replies), updated_at = now() WHERE id = $1`,
      [me(req), name, locale, theme, aiReplies ?? null]
    );
    return { ok: true };
  });

  const requireEmailAccount = (req: Req) => {
    if (req.user!.kind === "outline" && !req.user!.emailSignIn) throw bad("Two-factor authentication is for accounts invited by e-mail; an Outline account sets it up in Outline.");
  };

  // Step 1: a new secret, kept aside until a first code confirms the app is set up.
  app.post("/me/totp/setup", rateLimited(LIMITS.totpSettings), async (req: Req) => {
    requireEmailAccount(req);
    if (req.user!.totp) throw bad("Two-factor authentication is already on");
    const secret = newSecret();
    await query(`UPDATE users SET totp_pending = $2 WHERE id = $1`, [me(req), encrypt(secret)]);
    const url = otpauthUrl(secret, req.user!.email ?? req.user!.name);
    return { secret, url, qr: await QRCode.toDataURL(url, { margin: 1, width: 220 }) };
  });

  app.post("/me/totp/enable", rateLimited(LIMITS.totpSettings), async (req: Req) => {
    requireEmailAccount(req);
    const u = await one(`SELECT totp_pending FROM users WHERE id = $1`, [me(req)]);
    const secret = decrypt(u?.totp_pending);
    if (!secret) throw bad("Start the setup again");
    const step = verifyTotp(secret, String(req.body?.code || ""));
    if (step === null) throw bad("Wrong code: check your phone's clock and try again.");
    await query(`UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_last_step = $2 WHERE id = $1`, [me(req), step]);
    return { ok: true };
  });

  app.post("/me/totp/disable", rateLimited(LIMITS.totpSettings), async (req: Req) => {
    requireEmailAccount(req);
    const u = await one(`SELECT totp_secret, totp_last_step FROM users WHERE id = $1`, [me(req)]);
    const secret = decrypt(u?.totp_secret);
    if (!secret) return { ok: true };
    if (verifyTotp(secret, String(req.body?.code || ""), u!.totp_last_step === null ? null : Number(u!.totp_last_step)) === null) {
      throw bad("Wrong code");
    }
    await query(`UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_last_step = NULL WHERE id = $1`, [me(req)]);
    return { ok: true };
  });

  // ----- Calendar subscription (tasks with a due date) ------------------------

  app.get("/me/calendar", async (req) => ({ url: await calendarUrl(me(req)) }));

  // A new link: calendars subscribed with the old one stop receiving tasks.
  app.post("/me/calendar/reset", async (req) => ({ url: await calendarUrl(me(req), { reset: true }) }));

  // ----- Invitations by e-mail ------------------------------------------------

  // My invitations both ways, with their state. Someone asked to connect is only named once they accept.
  app.get("/invitations", async (req) => {
    const { rows } = await query(
      `SELECT u.id, u.name, u.email, u.avatar_url, u.last_login_at, u.disabled_reason, i.created_at, i.status, i.inviter_id = $1 AS mine
       FROM invitations i JOIN users u ON u.id = CASE WHEN i.inviter_id = $1 THEN i.invitee_id ELSE i.inviter_id END
       WHERE (i.inviter_id = $1 OR i.invitee_id = $1) AND NOT (i.invitee_id = $1 AND i.status = 'refused')
       ORDER BY i.status = 'pending' AND i.invitee_id = $1 DESC, i.created_at DESC`,
      [me(req)]
    );
    return rows.map((r) => {
      const hidden = r.mine && r.status !== "accepted";
      return {
        id: r.id,
        name: hidden ? r.email : r.name,
        email: r.mine ? r.email : null,
        avatarUrl: hidden ? null : r.avatar_url,
        active: Boolean(r.last_login_at),
        // Invited by me, never signed in, link expired: sending a new link turns the account back on.
        expired: r.mine && r.disabled_reason === "unused_invitation",
        invitedByMe: r.mine,
        status: r.status,
        createdAt: r.created_at,
      };
    });
  });

  /** E-mails an invitation (a sign-in link); without e-mail configured, returns the link to pass on by hand. */
  async function sendInvitation(req: Req, invitee: Row) {
    // A new link gives an account disabled for not using the previous one another chance.
    await reenableInvited(invitee.id);
    const link = await createLoginLink(invitee.id, INVITE_LINK_HOURS * 60);
    // In the invitee's language if known, else the inviter's.
    const lang: Locale = invitee.locale ?? localeOf(req);
    const sent = await sendLinkMail(lang, invitee.email, tr(lang, "{name} invites you to TasksPipes", { name: req.user!.name }), [
      tr(lang, "Hello {name},", { name: invitee.name }),
      tr(lang, "{name} invites you to share tasks with them on TasksPipes.", { name: req.user!.name }),
      tr(lang, "This link signs you in directly; it is valid for {hours} hours and works only once. Afterwards, ask for a new link from the sign-in page with your e-mail address.", { hours: INVITE_LINK_HOURS }),
    ], { label: tr(lang, "Join TasksPipes"), url: link });
    return sent ? { sent: true } : { sent: false, link };
  }

  // Invitations send e-mails: a few per person and hour.
  app.post("/invitations", rateLimited({ name: "invitations", max: 30, timeWindow: 3_600_000, keyGenerator: perPerson }), async (req: Req) => {
    if (!config.allowEmailInvitations) throw forbidden("Invitations by e-mail are turned off on this instance");
    const uid = me(req);
    const email = text(req.body?.email, "E-mail", { required: true, max: 254 }).toLowerCase();
    if (!isEmail(email)) throw bad("Invalid e-mail address");
    if (email === req.user!.email?.toLowerCase()) throw bad("That is your own address");
    const name = text(req.body?.name, "Name", { max: 120 }) || email.split("@")[0];
    const teamId = optUuid(req.body?.teamId, "Team");
    if (teamId) await requireTeamAdmin(teamId, uid);

    // Someone already on the platform (an e-mail account first, else an Outline account of this server).
    // Only accounts whose address is trusted are matched: e-mail accounts (proven by their sign-in link),
    // company sign-in accounts with a verified e-mail, and Outline accounts of this instance's own server.
    // An Outline account from a server people choose themselves asserts its own e-mail, so it must not match
    // (otherwise claiming someone's address there would hijack invitations meant for them).
    const existing = await one(
      `SELECT id, name, $1::text AS email, locale, disabled_reason FROM users
       WHERE id <> $2
         AND (${signsInWithEmail("$1")}
              OR (lower(email) = $1 AND auth_kind = 'oidc' AND oidc_email_verified)
              OR (lower(email) = $1 AND auth_kind = 'outline' AND outline_url = $3))
       ORDER BY ${signsInWithEmail("$1")} DESC, outline_url = $3 DESC NULLS LAST LIMIT 1`,
      [email, uid, config.outlineUrl]
    );

    // An account disabled because its invitation was never used is invited again, like a new address.
    if (existing?.disabled_reason === "unused_invitation") {
      await tx(async (client) => {
        await reenableInvited(existing.id, client);
        await client.query(
          `INSERT INTO invitations (inviter_id, invitee_id, status) VALUES ($1, $2, 'accepted')
           ON CONFLICT (inviter_id, invitee_id) DO UPDATE SET status = 'accepted', responded_at = now()`,
          [uid, existing.id]
        );
        if (teamId) await addMember(client, teamId, existing.id, uid);
      });
      return { created: true, ...(await sendInvitation(req, existing)) };
    }

    if (!existing) {
      // A new account only for an address of the domains allowed (Administration › Settings).
      if (!emailDomainAllowed(email)) throw bad("Addresses of this domain cannot be invited here");
      const invitee = await tx(async (client) => {
        const u = await one(
          `INSERT INTO users (id, name, email, auth_kind) VALUES (gen_uuidv7(), $1, $2, 'email') RETURNING id, name, email, locale`,
          [name, email],
          client
        );
        await ensurePersonalSpace(client, u!.id, localeOf(req));
        await client.query(`INSERT INTO invitations (inviter_id, invitee_id, status) VALUES ($1, $2, 'accepted')`, [uid, u!.id]);
        if (teamId) await addMember(client, teamId, u!.id, uid);
        return u!;
      });
      return { created: true, ...(await sendInvitation(req, invitee)) };
    }

    if ((await one(`SELECT user_visible($1, $2) AS ok`, [uid, existing.id]))!.ok) {
      if (teamId) await addMember(pool, teamId, existing.id, uid);
      return { created: false, connected: true, name: existing.name };
    }
    // They had asked me first: inviting them back accepts their request.
    const theirs = await one(
      `UPDATE invitations SET status = 'accepted', responded_at = now()
       WHERE inviter_id = $1 AND invitee_id = $2 AND status = 'pending' RETURNING team_id`,
      [existing.id, uid]
    );
    if (theirs) {
      if (theirs.team_id) await addMember(pool, theirs.team_id, uid, existing.id);
      if (teamId) await addMember(pool, teamId, existing.id, uid);
      notifyUser(existing.id, { type: "connection.accepted", by: req.user!.name });
      return { created: false, connected: true, name: existing.name };
    }
    // Otherwise a request they accept or refuse. A refused one stays refused, without telling the inviter.
    const row = await one(
      `INSERT INTO invitations (inviter_id, invitee_id, status, team_id) VALUES ($1, $2, 'pending', $3)
       ON CONFLICT (inviter_id, invitee_id) DO UPDATE SET team_id = COALESCE(EXCLUDED.team_id, invitations.team_id)
         WHERE invitations.status = 'pending'
       RETURNING (xmax = 0) AS fresh`,
      [uid, existing.id, teamId]
    );
    if (row?.fresh) {
      notifyUser(existing.id, { type: "connection.request", by: req.user!.name });
      const lang: Locale = existing.locale ?? localeOf(req);
      await sendLinkMail(lang, existing.email, tr(lang, "{name} wants to connect with you on TasksPipes", { name: req.user!.name }), [
        tr(lang, "Hello {name},", { name: existing.name }),
        tr(lang, "{name} wants to connect with you on TasksPipes, to share tasks. You can accept or refuse from your dashboard.", { name: req.user!.name }),
      ], { label: tr(lang, "Open TasksPipes"), url: config.appUrl }).catch((err) => req.log.error({ err }, "Connection e-mail failed"));
    }
    // Same answer as for a new address: whether someone has an account is not disclosed.
    return { created: false, sent: true };
  });

  /** Answers a request to connect (`id`: the person who asked). */
  async function answerRequest(req: Req, accept: boolean) {
    const uid = me(req);
    const row = await one(
      `UPDATE invitations SET status = $3, responded_at = now()
       WHERE inviter_id = $1 AND invitee_id = $2 AND status = 'pending' RETURNING inviter_id, team_id`,
      [uuid(req.params.id, "Person"), uid, accept ? "accepted" : "refused"]
    );
    if (!row) throw notFound("Invitation not found");
    if (accept) {
      if (row.team_id) await addMember(pool, row.team_id, uid, row.inviter_id);
      notifyUser(row.inviter_id, { type: "connection.accepted", by: req.user!.name });
    }
    return { ok: true };
  }

  app.post("/invitations/:id/accept", (req: Req) => answerRequest(req, true));
  app.post("/invitations/:id/refuse", (req: Req) => answerRequest(req, false));

  app.post("/invitations/:id/resend", rateLimited({ name: "invitation-links", max: 10, timeWindow: 3_600_000, keyGenerator: perPerson }), async (req: Req) => {
    const invitee = await one(
      `SELECT u.id, u.name, u.email, u.locale FROM invitations i JOIN users u ON u.id = i.invitee_id
       WHERE i.inviter_id = $1 AND i.invitee_id = $2 AND i.status = 'accepted' AND u.auth_kind = 'email'`,
      [me(req), uuid(req.params.id, "Person")]
    );
    if (!invitee) throw notFound("Invitation not found");
    return sendInvitation(req, invitee);
  });

  app.get("/users", async (req) => {
    const { rows } = await query(
      `SELECT u.id, u.name, u.avatar_url, u.last_login_at, u.auth_kind, s.id AS space_id
       FROM users u LEFT JOIN spaces s ON s.user_id = u.id
       WHERE user_visible($1, u.id) ORDER BY lower(u.name)`,
      [me(req)]
    );
    return rows.map((u) => ({
      id: u.id,
      name: u.name,
      avatarUrl: u.avatar_url,
      spaceId: u.space_id,
      active: Boolean(u.last_login_at),
      guest: u.auth_kind === "email",
    }));
  });

  // An Outline colleague who never signed in: an e-mail inviting them (or, without e-mail, the link to give them).
  app.post("/users/:id/invite", rateLimited(LIMITS.outlineInvite), async (req: Req) => {
    const id = uuid(req.params.id, "Person");
    const u = await one(
      `SELECT name, email, ${LANG_SQL("users")} AS locale, outline_url, auth_kind, last_login_at FROM users WHERE id = $1 AND user_visible($2, id)`,
      [id, me(req)]
    );
    if (!u) throw bad("Unknown user");
    if (u.auth_kind !== "outline" || u.last_login_at) throw bad("{name} already uses TasksPipes.", { name: u.name });
    const sent = Boolean(u.email) && (await sendOutlineInvite(langOf(u.locale), u.email, req.user!.name, u.outline_url));
    req.log.info({ userId: id, sent }, "Outline colleague invited");
    return sent ? { sent: true } : { sent: false, link: config.appUrl };
  });

  // ----- Home ---------------------------------------------------------------

  app.get("/home", async (req) => {
    const uid = me(req);
    const [assigned, sent, due] = await Promise.all([
      query(
        `${TASK_SELECT} WHERE COALESCE(t.assignee_id, s.user_id) = $1 AND t.status NOT IN ('done','abandoned') AND p.archived_at IS NULL
         AND (EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = t.space_id AND m.user_id = $1) OR p.visibility = 'open')
         ORDER BY t.due_date NULLS LAST, t.updated_at DESC LIMIT 100`,
        [uid]
      ),
      query(
        `${TASK_SELECT} WHERE t.sender_id = $1 AND t.pipe_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = t.space_id AND m.user_id = $1)
         ORDER BY t.updated_at DESC LIMIT 50`,
        [uid]
      ),
      query(
        `${TASK_SELECT} WHERE t.due_date IS NOT NULL AND t.due_date <= current_date + 7
         AND t.status NOT IN ('done','abandoned') AND p.archived_at IS NULL
         AND EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = t.space_id AND m.user_id = $1)
         ORDER BY t.due_date LIMIT 50`,
        [uid]
      ),
    ]);
    return { assigned: assigned.rows.map(presentTask), sent: sent.rows.map(presentTask), due: due.rows.map(presentTask) };
  });

  // Tasks assigned to me, all pipes together, still to be done (incoming buckets excluded).
  app.get("/me/tasks", async (req) => {
    const uid = me(req);
    const { rows } = await query(
      `${TASK_SELECT} WHERE COALESCE(t.assignee_id, s.user_id) = $1 AND t.status NOT IN ('done','abandoned')
       AND t.pipe_id IS NOT NULL AND p.archived_at IS NULL
       AND (EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = t.space_id AND m.user_id = $1) OR p.visibility = 'open')
       ORDER BY t.due_date NULLS LAST, t.position, t.created_at LIMIT 500`,
      [uid]
    );
    return rows.map(presentTask);
  });

  // Someone else's "My tasks": what they own (assigned to them, or unassigned in their personal space) and still have
  // to do, among the tasks one may see oneself; nobody one does not know (connected, or in a team with them).
  app.get("/users/:id/tasks", async (req: Req) => {
    const uid = me(req);
    const id = uuid(req.params.id, "Person");
    const known = await one(
      `SELECT 1 FROM users u WHERE u.id = $1 AND (user_visible($2, u.id) OR (u.disabled_at IS NULL AND EXISTS (
         SELECT 1 FROM space_members a JOIN space_members b ON b.space_id = a.space_id WHERE a.user_id = $2 AND b.user_id = u.id)))`,
      [id, uid]
    );
    if (!known) throw notFound("Person not found");
    const { rows } = await query(
      `${TASK_SELECT} WHERE COALESCE(t.assignee_id, s.user_id) = $1 AND t.status NOT IN ('done','abandoned')
       AND t.pipe_id IS NOT NULL AND p.archived_at IS NULL
       AND ${taskVisibleSql("$2", "$3")}
       ORDER BY t.due_date NULLS LAST, t.position, t.created_at LIMIT 500`,
      [id, uid, teamOnlyKinds()]
    );
    return rows.map(presentTask);
  });

  // Calendar: tasks due in a period (at most CALENDAR_DAYS), in the pipes one sees, archived ones left out; one's
  // own (scope=mine, the default) or all those one sees. canMove: one may change the due date (a member).
  app.get("/calendar", rateLimited(LIMITS.search), async (req: Req) => {
    const uid = me(req);
    const q = req.query;
    const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
    const from = day(q.from);
    const to = day(q.to);
    if (!from || !to || to < from || (Date.parse(to) - Date.parse(from)) / 86_400_000 > CALENDAR_DAYS) throw bad("Invalid period");
    const spaceId = optUuid(q.space, "Space");
    const pipeId = optUuid(q.pipe, "Pipe");
    const scopeAll = q.scope === "all";
    const { rows } = await query(
      `${TASK_SELECT.replace("SELECT t.*,", `SELECT t.*, EXISTS (SELECT 1 FROM space_members cm WHERE cm.space_id = t.space_id AND cm.user_id = $1) AS can_move,`)}
       WHERE t.due_date BETWEEN $2 AND $3 AND t.pipe_id IS NOT NULL AND p.archived_at IS NULL
         AND ${taskVisibleSql("$1", "$4")}
         AND ($5 OR COALESCE(s.user_id, t.assignee_id) = $1)
         AND ($6::uuid IS NULL OR t.space_id = $6)
         AND ($7 OR t.status NOT IN ('done', 'abandoned'))
         AND ($8::uuid IS NULL OR t.pipe_id = $8)
       ORDER BY t.due_date, t.priority NULLS LAST, t.position, t.created_at LIMIT ${CALENDAR_LIMIT + 1}`,
      [uid, from, to, teamOnlyKinds(), scopeAll, spaceId, q.done === "1", pipeId]
    );
    return {
      tasks: rows.slice(0, CALENDAR_LIMIT).map((t) => ({ ...presentTask(t), canMove: t.can_move })),
      truncated: rows.length > CALENDAR_LIMIT,
      occurrences: await calendarOccurrences(uid, from, to, scopeAll, spaceId, pipeId, rows),
    };
  });

  // People one may @mention on a task (who can open it, among those one sees).
  app.get("/tasks/:id/mentionable", async (req: Req) => {
    const { t } = await loadTaskFor(req.params.id, me(req));
    return mentionable(t.id, me(req), String(req.query.q ?? ""));
  });

  // Whom one may mention in a task being written, in that space (and pipe, or its incoming bucket): those who will
  // open it. Only where one can write it: a pipe of a space one belongs to, or the incoming bucket of a space one reaches.
  app.get<{ Params: { id: string }; Querystring: { pipeId?: string; q?: string } }>("/spaces/:id/mentionable", async (req) => {
    const spaceId = req.params.id;
    if (!UUID.test(spaceId) || !(await spaceVisible(spaceId, me(req)))) throw new HttpError(404, "Not found");
    const pipeId = req.query.pipeId || null;
    if (pipeId && (!UUID.test(pipeId) || !(await memberRole(spaceId, me(req))) || !(await one(`SELECT 1 FROM pipes WHERE id = $1 AND space_id = $2`, [pipeId, spaceId])))) {
      throw new HttpError(404, "Not found");
    }
    return mentionableNew(spaceId, pipeId, me(req), String(req.query.q ?? ""));
  });

  // ----- Search -------------------------------------------------------------

  // Tasks one can see anywhere, by text or number; filters by status ("open" too), owner, task type, label and priority.
  // The AI assistant answers a question about one's tasks, from those the search finds (never confidential ones).
  app.post("/search/assistant", rateLimited(LIMITS.assistant), async (req: Req) =>
    assistSearch(me(req), localeOf(req), typeof req.body?.question === "string" ? req.body.question : ""));

  app.get("/search", rateLimited(LIMITS.search), async (req: Req) => {
    const q = req.query;
    return searchTasks(me(req), localeOf(req), String(q.q ?? "").slice(0, 200), {
      status: q.status === "open" ? "open" : q.status ? status(q.status) : null,
      owner: optUuid(q.owner, "Owner"),
      type: q.type ? String(q.type).slice(0, 100) : null,
      label: q.label ? String(q.label).slice(0, 40) : null,
      priority: q.priority === undefined || q.priority === "" ? null : searchPriority(q.priority),
    });
  });

  // ----- Spaces -------------------------------------------------------------

  app.get("/spaces", async (req) => {
    const { rows } = await query(
      `SELECT s.id, s.kind, s.user_id, ${SPACE_NAME} AS name, s.description, s.color, s.icon, su.avatar_url,
              su.last_login_at, su.auth_kind = 'email' AS guest, m.role AS my_role,
              (SELECT count(*) FROM space_members sm JOIN users mu ON mu.id = sm.user_id
                 WHERE sm.space_id = s.id AND mu.disabled_at IS NULL) AS member_count,
              CASE WHEN m.role IS NOT NULL THEN
                (SELECT count(*) FROM tasks t WHERE t.space_id = s.id AND t.pipe_id IS NULL) END AS incoming_count,
              (SELECT count(*) FROM pipes p WHERE p.space_id = s.id AND p.archived_at IS NULL
                 AND (p.visibility = 'open' OR m.role IS NOT NULL)) AS pipe_count
       FROM spaces s
       LEFT JOIN users su ON su.id = s.user_id
       LEFT JOIN space_members m ON m.space_id = s.id AND m.user_id = $1
       WHERE space_visible($1, s.id)
       ORDER BY lower(${SPACE_NAME})`,
      [me(req)]
    );
    return rows.map((s) => ({
      id: s.id,
      kind: s.kind,
      userId: s.user_id,
      name: s.name,
      description: s.description,
      color: s.color,
      icon: s.kind === "team" ? s.icon : null,
      avatarUrl: s.avatar_url,
      active: s.kind === "team" || Boolean(s.last_login_at),
      guest: Boolean(s.guest),
      myRole: s.my_role,
      memberCount: s.member_count,
      incomingCount: s.incoming_count,
      pipeCount: s.pipe_count,
    }));
  });

  app.post("/spaces", async (req: Req) => {
    const uid = me(req);
    const name = text(req.body?.name, "Name", { required: true, max: 120 });
    const description = text(req.body?.description, "Description");
    const members: { userId: string; role?: string }[] = Array.isArray(req.body?.members) ? req.body.members : [];
    const id = await tx(async (client) => {
      const space = await one(
        `INSERT INTO spaces (kind, name, description, color, icon, created_by) VALUES ('team', $1, $2, $3, $4, $5) RETURNING id`,
        [name, description, color(req.body?.color), icon(req.body?.icon), uid],
        client
      );
      await client.query(`INSERT INTO space_members (space_id, user_id, role, added_by) VALUES ($1, $2, 'admin', $2)`, [space!.id, uid]);
      for (const m of members) {
        if (m.userId === uid) continue;
        await ensureUser(m.userId, client);
        // Only people one can see, as when adding a member to an existing team.
        if (!(await one(`SELECT user_visible($1, $2) AS ok`, [uid, m.userId], client))?.ok) throw bad("Unknown user");
        await assertSignedInOnce(m.userId, client);
        await client.query(
          `INSERT INTO space_members (space_id, user_id, role, added_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
          [space!.id, m.userId, m.role === "admin" ? "admin" : "member", uid]
        );
      }
      return space!.id as string;
    });
    req.log.info({ spaceId: id }, "Team space created");
    return { id };
  });

  app.get("/spaces/:id", async (req: Req) => {
    const s = await getSpace(uuid(req.params.id, "Space"), me(req));
    if (!s) throw notFound("Space not found");
    const isMember = Boolean(s.my_role);
    const [members, pipes, incoming] = await Promise.all([
      query(
        // Accounts disabled by an administrator stay listed, marked; unused invitations do not.
        `SELECT u.id, u.name, u.avatar_url, m.role, u.disabled_at IS NOT NULL AS disabled FROM space_members m JOIN users u ON u.id = m.user_id
         WHERE m.space_id = $1 AND (u.disabled_at IS NULL OR u.disabled_reason = 'admin') ORDER BY m.role, lower(u.name)`,
        [s.id]
      ),
      query(
        `SELECT p.*, u.name AS created_by_name, ${PIPE_COUNTS}
         FROM pipes p LEFT JOIN users u ON u.id = p.created_by
         WHERE p.space_id = $1 AND (p.visibility = 'open' OR $2)
         ORDER BY p.archived_at NULLS FIRST, p.position, p.created_at`,
        [s.id, isMember]
      ),
      isMember
        ? query(`${TASK_SELECT} WHERE t.space_id = $1 AND t.pipe_id IS NULL ORDER BY t.position, t.created_at`, [s.id])
        : null,
    ]);
    return {
      id: s.id,
      kind: s.kind,
      userId: s.user_id,
      name: s.name,
      description: s.description,
      color: s.color,
      icon: s.kind === "team" ? s.icon : null,
      avatarUrl: s.avatar_url,
      myRole: s.my_role,
      members: members.rows.map((m) => ({ id: m.id, name: m.name, avatarUrl: m.avatar_url, role: m.role, disabled: m.disabled })),
      pipes: pipes.rows.map(presentPipe),
      incoming: incoming ? incoming.rows.map(presentTask) : null,
    };
  });

  app.patch("/spaces/:id", async (req: Req) => {
    const s = await requireTeamAdmin(req.params.id, me(req));
    const b = req.body || {};
    await query(`UPDATE spaces SET name = $2, description = $3, color = $4, icon = $5 WHERE id = $1`, [
      s.id,
      "name" in b ? text(b.name, "Name", { required: true, max: 120 }) : s.name,
      "description" in b ? text(b.description, "Description") : s.description,
      "color" in b ? color(b.color) : s.color,
      "icon" in b ? icon(b.icon) : s.icon,
    ]);
    return { ok: true };
  });

  app.delete("/spaces/:id", async (req: Req) => {
    const s = await requireTeamAdmin(req.params.id, me(req));
    const n = await one(`SELECT count(*) AS n FROM tasks WHERE space_id = $1`, [s.id]);
    if (n!.n > 0) throw bad("The team still holds tasks: move or send them before deleting it.");
    await query(`DELETE FROM spaces WHERE id = $1`, [s.id]);
    return { ok: true };
  });

  app.post("/spaces/:id/members", async (req: Req) => {
    const s = await requireTeamAdmin(req.params.id, me(req));
    const userId = await ensureUser(optUuid(req.body?.userId, "User"));
    if (!userId) throw bad("A user is required");
    // Only people one can see: someone invited by e-mail joins a team through whoever invited them.
    if (!(await one(`SELECT user_visible($1, $2) AS ok`, [me(req), userId]))?.ok) throw bad("Unknown user");
    await assertSignedInOnce(userId);
    await query(
      `INSERT INTO space_members (space_id, user_id, role, added_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (space_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [s.id, userId, req.body?.role === "admin" ? "admin" : "member", me(req)]
    );
    return { ok: true };
  });

  app.patch("/spaces/:id/members/:userId", async (req: Req) => {
    const s = await requireTeamAdmin(req.params.id, me(req));
    const role = req.body?.role === "admin" ? "admin" : "member";
    await tx(async (client) => {
      await client.query(`UPDATE space_members SET role = $3 WHERE space_id = $1 AND user_id = $2`, [
        s.id,
        uuid(req.params.userId, "User"),
        role,
      ]);
      await assertAdminRemains(client, s.id);
    });
    return { ok: true };
  });

  app.delete("/spaces/:id/members/:userId", async (req: Req) => {
    const spaceId = uuid(req.params.id, "Space");
    const userId = uuid(req.params.userId, "User");
    if (userId !== me(req)) await requireTeamAdmin(spaceId, me(req));
    else {
      const s = await getSpace(spaceId, me(req));
      if (!s || s.kind !== "team") throw bad("This space cannot be left");
    }
    await tx(async (client) => {
      await client.query(`DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, [spaceId, userId]);
      await assertAdminRemains(client, spaceId);
    });
    return { ok: true };
  });

  // ----- Pipes --------------------------------------------------------------

  // In the language of the page; select options keep their stored values (see localizeTaskType).
  // Types I turned off are flagged `disabled`; so is a task type offered only by pipe types I turned off.
  app.get("/catalog", async (req) => {
    const lang = localeOf(req);
    const off = new Set<string>((await one(`SELECT disabled_pipe_types FROM users WHERE id = $1`, [me(req)]))?.disabled_pipe_types ?? []);
    const pipeTypes = allPipeTypes();
    const offeredBy = (id: string) => pipeTypes.filter((p) => p.taskTypes.includes(id));
    return {
      pipeTypes: pipeTypes.map((p) => ({ ...localizePipeType(lang, p), disabled: off.has(p.id) })),
      taskTypes: allTaskTypes().map((t) => {
        const by = offeredBy(t.id);
        return { ...localizeTaskType(lang, t), disabled: by.length > 0 && by.every((p) => off.has(p.id)) };
      }),
    };
  });

  // Turns pipe types off or on for me (the general type, behind personal pipes, always stays on).
  app.put("/me/disabled-pipe-types", async (req: Req) => {
    const ids = req.body?.pipeTypes;
    if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) throw bad("Invalid pipe type");
    const known = new Set(allPipeTypes().map((p) => p.id));
    const list = [...new Set(ids as string[])].filter((id) => known.has(id) && id !== DEFAULT_PIPE_TYPE);
    await query(`UPDATE users SET disabled_pipe_types = $2 WHERE id = $1`, [me(req), list]);
    return { pipeTypes: list };
  });

  // ----- Designer: pipe and task types made by users -----------------------

  app.get("/catalog/usage", rateLimited(LIMITS.catalogUsage), async () => {
    const [pipes, tasks] = await Promise.all([
      query(`SELECT kind, count(*)::int AS n FROM pipes GROUP BY kind`),
      query(`SELECT task_type, count(*)::int AS n FROM tasks GROUP BY task_type`),
    ]);
    return {
      pipeTypes: Object.fromEntries(pipes.rows.map((r) => [r.kind, r.n])),
      taskTypes: Object.fromEntries(tasks.rows.map((r) => [r.task_type, r.n])),
    };
  });

  const CATALOG_KINDS = { "pipe-types": "pipe", "task-types": "task" } as const;
  const catalogKind = (v: string) => {
    const k = CATALOG_KINDS[v as keyof typeof CATALOG_KINDS];
    if (!k) throw notFound("Not found");
    return k;
  };

  /** A type made with the designer, which only its author may change. */
  async function loadCustomType(kind: "pipe" | "task", id: string, userId: string) {
    const row = await one(`SELECT * FROM custom_types WHERE id = $1 AND kind = $2`, [id, kind]);
    if (!row) throw notFound(kind === "pipe" ? "Pipe type not found (built-in types can be duplicated)" : "Task type not found (built-in types can be duplicated)");
    if (row.created_by !== userId) throw forbidden("Only the author of this model can change it: duplicate it to make your own version.");
    return row;
  }

  // Models as YAML files: export the given types (and the custom task types their pipe types offer)…
  app.get("/catalog/export", async (req: Req, reply) => {
    const ids = (v: unknown) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);
    const yaml = exportModels(ids(req.query.pipeTypes), ids(req.query.taskTypes), me(req), localeOf(req));
    return reply
      .type("application/yaml; charset=utf-8")
      .header("Content-Disposition", 'attachment; filename="taskspipes-models.yml"')
      .send(yaml);
  });

  // …and import a file as new private models, all or nothing.
  app.post("/catalog/import", async (req: Req) => {
    const text = typeof req.body?.yaml === "string" ? req.body.yaml : "";
    if (!text.trim()) throw bad("Choose a model file");
    if (text.length > 512 * 1024) throw bad("This file is too large for a model file");
    const created = await tx((client) => importModels(client, text, me(req)));
    await loadCustomTypes();
    return { created };
  });

  app.post("/catalog/:kind", async (req: Req) => {
    const kind = catalogKind(req.params.kind);
    const definition = kind === "pipe" ? validatePipeType(req.body, me(req)) : validateTaskType(req.body);
    const row = await one(
      `INSERT INTO custom_types (id, kind, definition, created_by) VALUES (gen_uuidv7()::text, $1, $2, $3) RETURNING id`,
      [kind, JSON.stringify(definition), me(req)]
    );
    await loadCustomTypes();
    return { id: row!.id };
  });

  app.put("/catalog/:kind/:id", async (req: Req) => {
    const kind = catalogKind(req.params.kind);
    const row = await loadCustomType(kind, String(req.params.id), me(req));
    if (kind === "pipe") {
      const definition = validatePipeType(req.body, me(req), pipeTypeById(row.id));
      if (definition.teamOnly) {
        const personal = await one(
          `SELECT count(*)::int AS n FROM pipes p JOIN spaces s ON s.id = p.space_id WHERE p.kind = $1 AND s.kind = 'user'`,
          [row.id]
        );
        if (personal!.n) throw bad("{n} pipe(s) of this type are in personal spaces: it cannot be reserved to a team.", { n: personal!.n });
      }
      await tx(async (client) => {
        await client.query(`UPDATE custom_types SET definition = $2, updated_at = now() WHERE id = $1`, [row.id, JSON.stringify(definition)]);
        if (definition.confidential) await client.query(`UPDATE pipes SET visibility = 'private' WHERE kind = $1`, [row.id]);
      });
      await loadCustomTypes();
      // Tasks of a removed column go to the nearest one; a column's new state applies to its tasks.
      await syncStages(row.id);
    } else {
      const definition = validateTaskType(req.body, taskTypeById(row.id));
      await query(`UPDATE custom_types SET definition = $2, updated_at = now() WHERE id = $1`, [row.id, JSON.stringify(definition)]);
      await loadCustomTypes();
    }
    return { ok: true };
  });

  app.delete("/catalog/:kind/:id", async (req: Req) => {
    const kind = catalogKind(req.params.kind);
    const row = await loadCustomType(kind, String(req.params.id), me(req));
    if (kind === "pipe") {
      const used = await one(`SELECT count(*)::int AS n FROM pipes WHERE kind = $1`, [row.id]);
      if (used!.n) throw bad("{n} pipe(s) use this type (archived ones included): it cannot be deleted.", { n: used!.n });
    } else {
      const used = await one(`SELECT count(*)::int AS n FROM tasks WHERE task_type = $1`, [row.id]);
      if (used!.n) throw bad("{n} task(s) use this type: it cannot be deleted.", { n: used!.n });
      const inPipes = allPipeTypes().filter((p) => p.taskTypes.includes(row.id));
      if (inPipes.length) throw bad("This type is offered in: {types}. Remove it from these pipe types first.", { types: inPipes.map((p) => `“${p.label}”`).join(", ") });
    }
    await query(`DELETE FROM custom_types WHERE id = $1`, [row.id]);
    await loadCustomTypes();
    return { ok: true };
  });

  // Sidebar: my personal pipes, and the pipes I pinned that I can still see.
  app.get("/sidebar", async (req) => {
    const uid = me(req);
    const [mine, pinned, teams] = await Promise.all([
      query(
        `SELECT p.*, ${PIPE_COUNTS} FROM pipes p JOIN spaces s ON s.id = p.space_id
         WHERE s.user_id = $1 AND p.archived_at IS NULL ORDER BY p.position, p.created_at`,
        [uid]
      ),
      query(
        `SELECT p.*, ${SPACE_NAME} AS space_name, ${PIPE_COUNTS},
                EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = p.space_id AND m.user_id = $1) AS can_manage
         FROM pipe_pins pp
         JOIN pipes p ON p.id = pp.pipe_id
         JOIN spaces s ON s.id = p.space_id LEFT JOIN users su ON su.id = s.user_id
         WHERE pp.user_id = $1 AND p.archived_at IS NULL AND space_visible($1, p.space_id)
           AND (p.visibility = 'open' OR EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = p.space_id AND m.user_id = $1))
         ORDER BY pp.created_at`,
        [uid]
      ),
      // Pipes of the teams I belong to.
      query(
        `SELECT p.*, ${PIPE_COUNTS} FROM pipes p
         JOIN space_members m ON m.space_id = p.space_id AND m.user_id = $1
         JOIN spaces s ON s.id = p.space_id AND s.kind = 'team'
         WHERE p.archived_at IS NULL ORDER BY p.position, p.created_at`,
        [uid]
      ),
    ]);
    return {
      mine: mine.rows.map((p) => ({ ...presentPipe(p), canManage: true })),
      teams: teams.rows.map((p) => ({ ...presentPipe(p), canManage: true })),
      pinned: pinned.rows.map((p) => ({ ...presentPipe(p), spaceName: p.space_name, canManage: p.can_manage })),
    };
  });

  app.put("/pipes/:id/pin", async (req: Req) => {
    const { p } = await loadPipeFor(req.params.id, me(req));
    await query(`INSERT INTO pipe_pins (user_id, pipe_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [me(req), p.id]);
    return { ok: true };
  });

  app.delete("/pipes/:id/pin", async (req: Req) => {
    await query(`DELETE FROM pipe_pins WHERE user_id = $1 AND pipe_id = $2`, [me(req), uuid(req.params.id, "Pipe")]);
    return { ok: true };
  });

  app.post("/spaces/:id/pipes", async (req: Req) => {
    const uid = me(req);
    const spaceId = uuid(req.params.id, "Space");
    if (!(await memberRole(spaceId, uid))) throw forbidden();
    const kind = pipeKind(req.body?.kind, me(req));
    await assertKindAllowed(kind, spaceId);
    const id = await tx(async (client) => {
      const row = await one(
        `INSERT INTO pipes (space_id, name, description, visibility, kind, color, icon, created_by, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, (SELECT COALESCE(max(position), 0) + 1 FROM pipes WHERE space_id = $1))
         RETURNING id`,
        [
          spaceId,
          text(req.body?.name, "Name", { required: true, max: 120 }),
          text(req.body?.description, "Description"),
          req.body?.visibility === "open" && !pipeTypeById(kind)!.confidential ? "open" : "private",
          kind,
          color(req.body?.color),
          icon(req.body?.icon),
          uid,
        ],
        client
      );
      // Starter tasks of a process type, in its first column.
      if (req.body?.withTemplates) {
        const first = pipeTypeById(kind)!.columns[0];
        for (const [i, title] of pipeTypeById(kind)!.templates.entries()) {
          const { rows } = await client.query(
            `INSERT INTO tasks (title, space_id, pipe_id, status, stage, position, author_id, created_via_token_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
            [localize(localeOf(req), title), spaceId, row!.id, first.status, first.id, i + 1, uid, viaToken()]
          );
          const t = await getTaskRow(rows[0].id, client);
          await recordEvent(client, t!.id, uid, "created", null, snapshot(t!));
        }
      }
      return row!.id as string;
    });
    return { id };
  });

  app.get("/pipes/:id", async (req: Req) => {
    const { p, role } = await loadPipeFor(req.params.id, me(req));
    const [space, tasks, links] = await Promise.all([
      getSpace(p.space_id, me(req)),
      query(`${TASK_SELECT} WHERE t.pipe_id = $1 ORDER BY t.position, t.created_at`, [p.id]),
      query(`SELECT * FROM pipe_links WHERE pipe_id = $1 ORDER BY created_at`, [p.id]),
    ]);
    const inSprints = worksInSprints(p.kind);
    const [sprints, velocity] = inSprints ? await Promise.all([pipeSprints(p.id), pipeVelocity(p)]) : [null, null];
    // Planning Poker: on in this pipe (its team's members only), and whether a session is open.
    const poker = role && pokerEnabled(p, space!.kind)
      ? { enabled: true, open: Boolean(await one(`SELECT 1 FROM poker_sessions WHERE pipe_id = $1 AND status = 'open'`, [p.id])) }
      : { enabled: false, open: false };
    const counts: Record<string, number> = {};
    for (const t of tasks.rows) counts[t.status] = (counts[t.status] ?? 0) + 1;
    return {
      ...presentPipe({ ...p, counts }),
      space: { id: space!.id, name: space!.name, kind: space!.kind, userId: space!.user_id, avatarUrl: space!.avatar_url, color: space!.color, icon: space!.kind === "team" ? space!.icon : null },
      myRole: role,
      canManage: Boolean(role),
      canAddTasks: !p.archived_at && (Boolean(role) || p.visibility === "open"),
      links: links.rows.map(presentLink),
      tasks: tasks.rows.map(presentTask),
      sprints,
      // The points a sprint can take (velocity.ts), with how it was found.
      velocity,
      poker,
    };
  });

  // Which tasks of the pipe wait for which (the timeline draws them); both ends in the pipe.
  app.get("/pipes/:id/dependencies", async (req: Req) => {
    const { p } = await loadPipeFor(req.params.id, me(req));
    const { rows } = await query(
      `SELECT d.task_id, d.blocker_id FROM task_dependencies d
       JOIN tasks a ON a.id = d.task_id JOIN tasks b ON b.id = d.blocker_id WHERE a.pipe_id = $1 AND b.pipe_id = $1`,
      [p.id]
    );
    return rows.map((r) => ({ taskId: r.task_id, waitsFor: r.blocker_id }));
  });

  // ----- Export and import of a pipe's tasks --------------------------------

  // Anyone who sees the pipe may export it, as CSV (one column per field) or JSON.
  app.get("/pipes/:id/export", rateLimited(LIMITS.pipeExport), async (req: Req, reply) => {
    const uid = me(req);
    const lang = localeOf(req);
    const { p } = await loadPipeFor(req.params.id, uid);
    const { rows } = await query(
      `SELECT t.number, t.title, t.description, t.status, t.stage, t.task_type, t.fields, t.due_date, t.start_date, t.created_at, t.updated_at,
              au.name AS author_name, ow.name AS owner_name, t.priority, t.points, t.estimate_minutes,
              (SELECT COALESCE(sum(te.minutes), 0) FROM task_time_entries te WHERE te.task_id = t.id) AS logged_minutes,
              COALESCE((SELECT json_agg(l.name ORDER BY l.position, lower(l.name)) FROM task_labels tl
                        JOIN space_labels l ON l.id = tl.label_id WHERE tl.task_id = t.id), '[]') AS labels,
              COALESCE((SELECT json_agg(json_build_object('text', i.text, 'done', i.done) ORDER BY i.position, i.created_at)
                        FROM task_items i WHERE i.task_id = t.id), '[]') AS items
       FROM tasks t JOIN spaces s ON s.id = t.space_id JOIN users au ON au.id = t.author_id
       LEFT JOIN users ow ON ow.id = COALESCE(s.user_id, t.assignee_id)
       WHERE t.pipe_id = $1 ORDER BY t.position, t.created_at`,
      [p.id]
    );
    // People named in fields, by name — only those one may see, as in the app.
    const ids = [...new Set(rows.flatMap((t) => Object.values(t.fields as Row).filter((v): v is string => typeof v === "string" && UUID.test(v))))];
    const named = ids.length ? await query(`SELECT id, name FROM users WHERE id = ANY($1) AND user_visible($2, id)`, [ids, uid]) : { rows: [] };
    const names = new Map(named.rows.map((u) => [u.id as string, u.name as string]));
    const key = (n: number) => `${TASK_KEY_PREFIX}-${n}`;
    const file = (p.name.normalize("NFD").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "") || "pipe").slice(0, 60);
    const json = req.query.format === "json";
    reply.header("content-disposition", `attachment; filename="${file}.${json ? "json" : "csv"}"`);
    reply.header("cache-control", "no-store");
    if (json) return reply.type("application/json; charset=utf-8").send(JSON.stringify(exportJson({ name: p.name, kind: p.kind }, rows as ExportedTask[], lang, names, key), null, 2));
    // Spreadsheets in French expect semicolons.
    const sep = req.query.sep === ";" || (req.query.sep === undefined && csvSeparator(lang) === ";") ? ";" : ",";
    return reply.type("text/csv; charset=utf-8").send(exportCsv(p.kind, rows as ExportedTask[], lang, names, key, sep));
  });

  /** An import checked against the pipe, for its members: a CSV file and how its columns map, or a Trello board. */
  async function importPlan(req: Req) {
    const uid = me(req);
    const lang = localeOf(req);
    const { p, role } = await loadPipeFor(req.params.id, uid);
    if (!role) throw forbidden("Only the space's members can import tasks");
    if (p.archived_at) throw bad("This pipe is archived");
    const b = req.body || {};
    const content = typeof b.content === "string" ? b.content : "";
    if (!content.trim()) throw bad("Choose a file");
    const trello = b.source === "trello";
    let rows: string[][];
    if (trello) {
      let board: unknown;
      try {
        board = JSON.parse(content);
      } catch {
        throw bad("This is not a Trello board exported as JSON");
      }
      rows = trelloRows(board, lang);
    } else rows = csvRows(content);
    const allowed = new Set(targetsFor(p.kind, lang).map((t) => t.id as string).concat("comments"));
    const mapping: Record<string, Target> = trello ? TRELLO_MAPPING : {};
    if (!trello && b.mapping && typeof b.mapping === "object") {
      for (const [i, t] of Object.entries(b.mapping as Record<string, unknown>)) if (typeof t === "string" && allowed.has(t) && t !== "comments") mapping[i] = t as Target;
    }
    const columnValues: Record<string, string> = {};
    for (const [v, c] of Object.entries((b.columnValues ?? {}) as Record<string, unknown>)) if (typeof c === "string") columnValues[v] = c;
    const space = await one(`SELECT kind, user_id FROM spaces WHERE id = $1`, [p.space_id]);
    // Possible owners: the members who could be given a task (signed in once, not disabled).
    const people = await query(
      `SELECT u.id, u.name, u.email FROM space_members m JOIN users u ON u.id = m.user_id
       WHERE m.space_id = $1 AND u.disabled_at IS NULL AND (u.auth_kind <> 'outline' OR u.last_login_at IS NOT NULL)`,
      [p.space_id]
    );
    const plan = planImport(p.kind, lang, { rows, mapping, taskType: typeof b.taskType === "string" ? b.taskType : undefined, columnValues },
      people.rows as Person[], space?.kind === "user" ? space.user_id : null);
    return { p, plan, lang, source: trello ? "trello" : "csv", people: people.rows };
  }

  const IMPORT_BODY = { bodyLimit: 12 * 1024 * 1024 };

  // What an import would do: the columns and their targets, the first tasks, every error.
  app.post("/pipes/:id/import/preview", { ...IMPORT_BODY, ...rateLimited(LIMITS.pipeImportPreview) }, async (req: Req) => {
    const { p, plan, lang, people } = await importPlan(req);
    const names = new Map(people.map((u) => [u.id as string, u.name as string]));
    return {
      headers: plan.headers,
      mapping: plan.mapping,
      targets: targetsFor(p.kind, lang),
      taskTypes: taskTypesOf(p.kind).map((t) => ({ id: t.id, label: localize(lang, t.label) })),
      columns: columnsFor(p.kind, lang),
      columnValues: plan.columnValues,
      count: plan.tasks.length,
      tasks: plan.tasks.slice(0, 20).map((t) => ({ ...t, owner: t.assigneeId ? names.get(t.assigneeId) ?? null : null })),
      errors: plan.errors.slice(0, 200),
      errorCount: plan.errors.length,
    };
  });

  // The import itself: all lines or none, in one transaction, without e-mail notifications.
  app.post("/pipes/:id/import", { ...IMPORT_BODY, ...rateLimited(LIMITS.pipeImport) }, async (req: Req, reply) => {
    const uid = me(req);
    const { p, plan, lang, source } = await importPlan(req);
    if (plan.errors.length) {
      return reply.code(400).send({
        error: tr(lang, "{n} lines cannot be imported: nothing was imported", { n: plan.errors.length }),
        errors: plan.errors.slice(0, 200),
      });
    }
    if (!plan.tasks.length) throw bad("The file holds no task");
    const created = await tx(async (client) => {
      const positions = new Map<string, number>();
      for (const t of plan.tasks) {
        const position = (positions.get(t.stage) ?? (await nextPosition(client, p.space_id, p.id, t.stage)) - 1) + 1;
        positions.set(t.stage, position);
        const row = await one(
          `INSERT INTO tasks (title, description, space_id, pipe_id, status, stage, position, assignee_id, due_date, author_id, task_type, fields, points, start_date)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14) RETURNING id`,
          [t.title, t.description, p.space_id, p.id, t.status, t.stage, position, t.assigneeId, t.dueDate, uid, t.taskType, JSON.stringify(t.fields), t.points, t.startDate],
          client
        ).then((r) => getTaskRow(r!.id, client));
        for (const [i, item] of t.items.entries()) {
          await client.query(
            `INSERT INTO task_items (task_id, text, done, position, done_by, done_at)
             VALUES ($1, $2, $3, $4, CASE WHEN $3 THEN $5::uuid END, CASE WHEN $3 THEN now() END)`,
            [row!.id, item.text, item.done, i + 1, uid]
          );
        }
        const s = snapshot(row!);
        await recordEvent(client, row!.id, uid, "created", null, s, null, { imported: source }, false);
        for (const c of t.comments) await recordEvent(client, row!.id, uid, "comment", s, s, c, null, false);
      }
      return plan.tasks.length;
    });
    req.log.info({ pipeId: p.id, created, source }, "Tasks imported");
    notifySpace(p.space_id, { type: "task.updated" }, skipActor(uid));
    return { created };
  });

  // Moving a pipe to a team, with all its tasks: from one's personal space (its owner), or from a team (one of its
  // admins, as it leaves that team). Tasks follow, each noted in its history; labels go to the team's labels of the
  // same name (made when missing); personal tasks go to the space's owner, and owners who are not members of the team
  // are unassigned.
  app.post("/pipes/:id/move", async (req: Req) => {
    const uid = me(req);
    const { p, role } = await loadPipeFor(req.params.id, uid);
    if (!role) throw forbidden();
    const from = (await one(`SELECT id, kind, name, user_id FROM spaces WHERE id = $1`, [p.space_id]))!;
    if (from.kind === "team" && role !== "admin") throw forbidden("Only an admin of the team can move its pipes elsewhere");
    if (p.is_default) throw bad("The default pipe of a personal space cannot be moved");
    const target = uuid(req.body?.spaceId, "Space");
    if (target === p.space_id) throw bad("This pipe is already in this space");
    const to = await one(
      `SELECT s.id, s.kind, s.name FROM spaces s JOIN space_members m ON m.space_id = s.id AND m.user_id = $2 WHERE s.id = $1`,
      [target, uid]
    );
    if (!to) throw notFound("Space not found");
    if (to.kind !== "team") throw bad("A pipe can only be moved to a team");

    const moved = await tx(async (client) => {
      await client.query(
        `UPDATE pipes SET space_id = $2, position = (SELECT COALESCE(max(position), 0) + 1 FROM pipes WHERE space_id = $2), updated_at = now()
         WHERE id = $1`,
        [p.id, to.id]
      );
      // Labels: the team's own of the same name, made with the same colour when it has none.
      const used = await client.query(
        `SELECT DISTINCT l.id, l.name, l.color FROM task_labels tl JOIN space_labels l ON l.id = tl.label_id
         JOIN tasks t ON t.id = tl.task_id WHERE t.pipe_id = $1`,
        [p.id]
      );
      for (const l of used.rows) {
        const same = await one(
          `INSERT INTO space_labels (space_id, name, color, created_by, position)
           VALUES ($1, $2, $3, $4, (SELECT COALESCE(max(position), 0) + 1 FROM space_labels WHERE space_id = $1))
           ON CONFLICT (space_id, lower(name)) DO UPDATE SET name = space_labels.name RETURNING id`,
          [to.id, l.name, l.color, uid],
          client
        );
        await client.query(
          `INSERT INTO task_labels (task_id, label_id)
           SELECT tl.task_id, $2 FROM task_labels tl JOIN tasks t ON t.id = tl.task_id WHERE t.pipe_id = $3 AND tl.label_id = $1
           ON CONFLICT DO NOTHING`,
          [l.id, same!.id, p.id]
        );
        await client.query(
          `DELETE FROM task_labels tl USING tasks t WHERE t.id = tl.task_id AND t.pipe_id = $2 AND tl.label_id = $1`,
          [l.id, p.id]
        );
      }
      const tasks = await client.query(`SELECT id FROM tasks WHERE pipe_id = $1 ORDER BY number`, [p.id]);
      for (const { id } of tasks.rows) {
        const before = (await getTaskRow(id, client))!;
        // A personal task belongs to the space's owner without naming them: in the team, they become its owner.
        await client.query(
          `UPDATE tasks SET space_id = $2,
             assignee_id = CASE WHEN EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = $2 AND m.user_id = COALESCE(assignee_id, $3::uuid))
                           THEN COALESCE(assignee_id, $3::uuid) END,
             updated_at = now()
           WHERE id = $1`,
          [id, to.id, from.user_id ?? null]
        );
        const after = (await getTaskRow(id, client))!;
        await recordEvent(client, id, uid, "moved", snapshot(before), snapshot(after), null, { withPipe: true }, false);
      }
      return tasks.rows.length;
    });
    req.log.info({ pipeId: p.id, from: from.id, to: to.id, tasks: moved, userId: uid }, "Pipe moved");
    // Both spaces' pages reload (the person who moved it included: their sidebar changes too).
    notifySpace(from.id, { type: "task.updated" });
    notifySpace(to.id, { type: "task.updated" });
    return { ok: true, tasks: moved };
  });

  app.patch("/pipes/:id", async (req: Req) => {
    const { p, role } = await loadPipeFor(req.params.id, me(req));
    if (!role) throw forbidden();
    const b = req.body || {};
    if (b.archived && !p.archived_at) {
      if (p.is_default) throw bad("The default pipe of a personal space cannot be archived");
      // Like a task, a pipe is closed once its work is over: no task left in progress.
      const open = await one(`SELECT count(*) AS n FROM tasks WHERE pipe_id = $1 AND status NOT IN ('done','abandoned')`, [p.id]);
      if (open!.n > 0) {
        throw bad("This pipe still has {n} open task(s): finish, drop or move them before archiving it.", { n: open!.n });
      }
    }
    const kind = "kind" in b ? pipeKind(b.kind, me(req), p.kind) : p.kind;
    if (kind !== p.kind) await assertKindAllowed(kind, p.space_id);
    await tx(async (client) => {
    await client.query(
      `UPDATE pipes SET name = $2, description = $3, visibility = $4, color = $5, kind = $6, icon = $8,
         archived_at = CASE WHEN $7::boolean IS NULL THEN archived_at WHEN $7 THEN COALESCE(archived_at, now()) END,
         daily_report = $9, weekly_report = $10, sprint_settings = $11, poker = $12, updated_at = now()
       WHERE id = $1`,
      [
        p.id,
        "name" in b ? text(b.name, "Name", { required: true, max: 120 }) : p.name,
        "description" in b ? text(b.description, "Description") : p.description,
        // A confidential type (sensitive personal data) is never open.
        pipeTypeById(kind)?.confidential ? "private" : "visibility" in b ? (b.visibility === "open" ? "open" : "private") : p.visibility,
        "color" in b ? color(b.color) : p.color,
        kind,
        "archived" in b ? Boolean(b.archived) : null,
        "icon" in b ? icon(b.icon) : p.icon,
        // Reports sent by e-mail: the weekly time report is for development pipes only.
        "dailyReport" in b ? b.dailyReport === true : p.daily_report,
        pipeTypeById(kind)?.timeReport ? ("weeklyReport" in b ? b.weeklyReport === true : p.weekly_report) : false,
        // Kept when the type changes, for a return to a type in sprints.
        "sprintSettings" in b && worksInSprints(kind)
          ? JSON.stringify(cleanSprintSettings(b.sprintSettings, sprintSettings(p.sprint_settings)))
          : p.sprint_settings === null ? null : JSON.stringify(p.sprint_settings),
        "poker" in b ? (b.poker === null ? null : b.poker === true) : p.poker,
      ]
    );
    // A new type brings new columns: each task goes to the matching one.
    if (kind !== p.kind) {
      const { rows } = await client.query(`SELECT id, stage, status FROM tasks WHERE pipe_id = $1`, [p.id]);
      for (const t of rows) {
        const c = resolveStage(kind, t.stage, t.status);
        await client.query(`UPDATE tasks SET stage = $2, status = $3 WHERE id = $1`, [t.id, c.id, c.status]);
      }
    }
    });
    return { ok: true };
  });

  app.delete("/pipes/:id", async (req: Req) => {
    const { p, role } = await loadPipeFor(req.params.id, me(req));
    if (!role) throw forbidden();
    if (p.is_default) throw bad("The default pipe of a personal space cannot be deleted");
    const n = await one(`SELECT count(*) AS n FROM tasks WHERE pipe_id = $1`, [p.id]);
    if (n!.n > 0) throw bad("This pipe still holds tasks: move them before deleting it.");
    await query(`DELETE FROM pipes WHERE id = $1`, [p.id]);
    return { ok: true };
  });

  // ----- Tasks --------------------------------------------------------------

  app.post("/tasks", async (req: Req) => ({ id: await createTask(me(req), req.user!.name, req.body || {}) }));

  app.get("/tasks/:id", async (req: Req) => {
    const { t, perms } = await loadTaskFor(req.params.id, me(req));
    const [events, files, items, links, dependencies] = await Promise.all([
      getEvents(t.id, localeOf(req)),
      query(
        `SELECT f.id, f.field, f.name, f.mime, f.size, f.created_at, u.name AS uploaded_by_name
         FROM task_files f JOIN users u ON u.id = f.uploaded_by WHERE f.task_id = $1 ORDER BY f.created_at`,
        [t.id]
      ),
      getItems(t.id),
      query(
        `SELECT provider, kind, url, number, title, state, repo, author, updated_at FROM task_links
         WHERE task_id = $1 ORDER BY kind = 'commit', updated_at DESC LIMIT 100`,
        [t.id]
      ),
      dependenciesOf(pool, t.id, me(req)),
    ]);
    return {
      ...presentTask(t),
      permissions: perms,
      ...dependencies,
      recurrence: t.recurrence_id ? presentRecurrence(await one(`SELECT * FROM task_recurrences WHERE id = $1`, [t.recurrence_id])) : null,
      occurrenceOn: t.occurrence_on,
      events,
      items,
      key: `${TASK_KEY_PREFIX}-${t.number}`,
      timing: stepTimes(events),
      gitConnected: Boolean(t.pipe_id && (await one(`SELECT 1 FROM pipe_integrations WHERE pipe_id = $1 AND provider IN ('github', 'gitlab') LIMIT 1`, [t.pipe_id]))),
      links: links.rows.map((l) => ({
        provider: l.provider, kind: l.kind, url: l.url, number: l.number, title: l.title, state: l.state,
        repo: l.repo, author: l.author, updatedAt: l.updated_at,
      })),
      files: files.rows.map((f) => ({
        id: f.id, field: f.field, name: f.name, mime: f.mime, size: f.size, createdAt: f.created_at, uploadedBy: f.uploaded_by_name,
      })),
    };
  });

  // The AI assistant proposes a better title, description and fields; nothing is saved (the person applies them).
  // With what the person answered to its questions or discussed with it (lot 3), when given.
  app.post("/tasks/:id/assist", rateLimited(LIMITS.assistant), async (req: Req) => {
    const { t } = await loadTaskFor(req.params.id, me(req), "editContent");
    return assistTask(t, cleanExchange(req.body));
  });

  // "Rephrase": a clearer version of the description being written, on a task or a new one (where it will be made);
  // never for a confidential or team-only one. Nothing is saved: the person takes it or not.
  app.post("/assist/rephrase", rateLimited(LIMITS.assistant), async (req: Req) => {
    const b = req.body || {};
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    let where: { pipe_kind: string | null; pipe_name: string | null; task_type: string };
    if (b.taskId) {
      const { t } = await loadTaskFor(String(b.taskId), me(req), "editContent");
      where = { pipe_kind: t.pipe_kind, pipe_name: t.pipe_name ?? null, task_type: t.task_type };
    } else {
      const pipe = b.pipeId && UUID.test(String(b.pipeId)) ? await one(`SELECT kind, name, space_id FROM pipes WHERE id = $1`, [b.pipeId]) : null;
      if (b.pipeId && (!pipe || !(await memberRole(pipe.space_id, me(req))))) throw new HttpError(404, "Not found");
      where = { pipe_kind: pipe?.kind ?? null, pipe_name: pipe?.name ?? null, task_type: taskType(b.taskType).id };
    }
    if (isConfidential(where)) throw forbidden("The AI assistant never sees confidential tasks");
    const type = taskTypeById(where.task_type);
    return { text: await rephrase({ text: str(b.text), title: str(b.title), type: type ? localize(localeOf(req), type.label) : null, pipe: where.pipe_name }) };
  });

  // The assistant's questions on what is missing or vague, with the answers it guesses.
  app.post("/tasks/:id/assist/questions", rateLimited(LIMITS.assistant), async (req: Req) => {
    const { t } = await loadTaskFor(req.params.id, me(req), "editContent");
    return { questions: await assistQuestions(t) };
  });

  // "Let's discuss it": the assistant's next message in a short discussion about the task (kept by the page only).
  app.post("/tasks/:id/assist/discussion", rateLimited(LIMITS.assistant), async (req: Req) => {
    const { t } = await loadTaskFor(req.params.id, me(req), "editContent");
    const { discussion } = cleanExchange({ discussion: req.body?.messages });
    return { reply: await assistDiscussion(t, discussion ?? []) };
  });

  app.patch("/tasks/:id", async (req: Req) => {
    const uid = me(req);
    const { t, perms } = await loadTaskFor(req.params.id, uid, "editContent");
    await assertEditable(t.id, uid);
    const b = req.body || {};
    if (["assigneeId", "assigneeAgent", "dueDate", "startDate", "outlineDoc", "status", "stage", "sprintId"].some((k) => k in b) && !perms.manage) throw forbidden();

    const title = "title" in b ? text(b.title, "Title", { required: true, max: 300 }) : t.title;
    const description = "description" in b ? text(b.description, "Description") : t.description;
    const assigneeId =
      "assigneeId" in b ? await checkAssignee(t.space_id, await ensureUser(optUuid(b.assigneeId, "Owner"))) : t.assignee_id;
    // To its owner's AI agent: as asked, else kept while the owner stays.
    const assigneeAgent = "assigneeAgent" in b
      ? await cleanAssigneeAgent(b.assigneeAgent, t.space_user_id ?? assigneeId, uid)
      : Boolean(t.assignee_agent) && assigneeId === t.assignee_id;
    const dueDate = "dueDate" in b ? dateOrNull(b.dueDate) : t.due_date;
    const startDate = "startDate" in b ? startDateOrNull(b.startDate) : (t.start_date ?? null);
    if ("startDate" in b || "dueDate" in b) checkDates(startDate, dueDate);
    let st: Status = "status" in b ? status(b.status) : t.status;
    let stage: string | null = t.stage;
    if (t.pipe_id && ("stage" in b || "status" in b)) {
      const c = resolveStage(t.pipe_kind, b.stage, st);
      st = c.status;
      stage = c.id;
    }
    const doc = "outlineDoc" in b ? docOrNull(b.outlineDoc) : snapshot(t).doc;
    const comment = text(b.comment, "Comment") || null;
    // Task type and its fields (field values are merged; null clears one).
    const type = "taskType" in b ? taskType(b.taskType) : taskType(t.task_type);
    assertTaskTypeUsable(type, uid, t.pipe_kind, t.task_type);
    const { values, labels } = "fields" in b ? cleanFields(type, b.fields) : { values: {}, labels: [] };
    const priority = "priority" in b ? cleanPriority(b.priority) : t.priority;
    const points = "points" in b ? cleanPoints(b.points) : (t.points ?? null);
    const estimate = "estimateMinutes" in b ? cleanEstimate(b.estimateMinutes) : t.estimate_minutes;
    // Planned in a sprint of its pipe, or back to the backlog (null).
    const sprint = "sprintId" in b ? await cleanSprintId(b.sprintId, t.pipe_id, t.pipe_kind) : undefined;
    const sprintId = sprint === undefined ? (t.sprint_id ?? null) : (sprint?.id ?? null);
    const labelIds = "labelIds" in b ? await cleanLabelIds(b.labelIds, t.space_id) : null;
    const details: Record<string, unknown> = {
      ...(type.id !== t.task_type ? { taskType: { from: taskTypeById(t.task_type)?.label ?? t.task_type, to: type.label } } : {}),
      ...(labels.length ? { fields: labels } : {}),
      ...(priority !== (t.priority ?? null) ? { priority: { from: t.priority ?? null, to: priority } } : {}),
      ...(points !== (t.points ?? null) ? { points: { from: t.points ?? null, to: points } } : {}),
      ...(estimate !== (t.estimate_minutes ?? null) ? { estimate: { from: t.estimate_minutes ?? null, to: estimate } } : {}),
      ...(startDate !== (t.start_date ?? null) ? { startDate: { from: t.start_date ?? null, to: startDate } } : {}),
      ...(sprintId !== (t.sprint_id ?? null)
        ? sprintChange(t.sprint_id ? await one(`SELECT id, name FROM sprints WHERE id = $1`, [t.sprint_id]) : null, sprint) : {}),
    };

    await tx(async (client) => {
      const row = await one(
        `UPDATE tasks SET title = $2, description = $3, assignee_id = $4, due_date = $5, status = $6, stage = $10,
           outline_doc_id = $7, outline_doc_title = $8, outline_doc_url = $9,
           task_type = $11, fields = jsonb_strip_nulls(fields || $12::jsonb), priority = $13, estimate_minutes = $14, points = $15, sprint_id = $16, start_date = $17,
           assignee_agent = $18, updated_at = now()
         WHERE id = $1 RETURNING id`,
        [t.id, title, description, assigneeId, dueDate, st, doc?.id ?? null, doc?.title ?? null, doc?.url ?? null, stage,
         type.id, JSON.stringify(values), priority, estimate, points, sprintId, startDate, assigneeAgent],
        client
      ).then(() => getTaskRow(t.id, client));
      if (labelIds) {
        const changed = await setTaskLabels(client, t.id, labelIds);
        if (changed.added.length || changed.removed.length) details.labels = changed;
      }
      const before = snapshot(t);
      const after = snapshot(row!);
      // People newly mentioned in the description are told.
      const mentioned = newMentions(t.description, description);
      const blocked = await movedWhileBlocked(client, t, after.status);
      const all = { ...details, ...(mentioned.length ? { mentioned } : {}), ...(blocked ? { whileBlocked: true } : {}) };
      const d = Object.keys(all).length ? all : null;
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await recordEvent(client, t.id, uid, before.stage !== after.stage ? "status" : "updated", before, after, comment, d);
      } else if (title !== t.title || description !== t.description) {
        await recordEvent(client, t.id, uid, "edited", before, after, comment, d);
      } else if (d) {
        await recordEvent(client, t.id, uid, "fields", before, after, comment, d);
      } else if (comment) {
        await recordEvent(client, t.id, uid, "comment", before, after, comment);
      }
    });
    return { ok: true };
  });

  app.post("/tasks/:id/move", async (req: Req) => {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "manage");
    const b = req.body || {};
    const { p } = await loadPipeFor(b.pipeId, uid);
    if (p.archived_at && p.id !== t.pipe_id) throw bad("This pipe is archived");
    assertStaysInSpace(t, p.space_id);
    // Target column: the one asked for, else the one matching the asked status, else the current column
    // when the pipe type stays the same, else the first one matching the current status.
    const wanted = b.stage ?? (b.status === undefined && p.kind === t.pipe_kind ? t.stage : null);
    const c = resolveStage(p.kind, wanted, b.status === undefined ? t.status : status(b.status));
    const comment = text(b.comment, "Comment") || null;
    // Its type may change on the way, to one the target pipe offers (fields of the same id are kept).
    const type = b.taskType === undefined ? null : taskType(b.taskType);
    if (type && type.id !== t.task_type) {
      if (type.id !== "task" && !pipeTypeById(p.kind)?.taskTypes.includes(type.id)) throw bad("Invalid task type");
      assertTaskTypeUsable(type, uid, p.kind, t.task_type);
    }
    const retyped = type && type.id !== t.task_type ? type : null;
    await tx(async (client) => {
      const position =
        typeof b.position === "number" && Number.isFinite(b.position)
          ? b.position
          : await nextPosition(client, p.space_id, p.id, c.id);
      await client.query(
        `UPDATE tasks SET space_id = $2, pipe_id = $3, status = $4, stage = $7, position = $5, assignee_id = $6,
           task_type = $8, updated_at = now()
         WHERE id = $1`,
        [t.id, p.space_id, p.id, c.status, position, await keptAssignee(p.space_id, t.assignee_id, client), c.id, retyped?.id ?? t.task_type]
      );
      const row = await getTaskRow(t.id, client);
      const before = snapshot(t);
      const after = snapshot(row!);
      const left = await leftSprint(client, t, row!);
      const details = retyped || left
        ? { ...(retyped ? { taskType: { from: taskTypeById(t.task_type)?.label ?? t.task_type, to: retyped.label } } : {}), ...left }
        : null;
      if (before.pipe_id !== after.pipe_id || before.stage !== after.stage || comment) {
        const type = !t.pipe_id ? "accepted" : before.pipe_id !== after.pipe_id ? "moved" : "status";
        const blocked = await movedWhileBlocked(client, t, after.status);
        const d = details || blocked ? { ...details, ...(blocked ? { whileBlocked: true } : {}) } : null;
        await recordEvent(client, t.id, uid, type, before, after, comment, d);
      } else if (details) {
        await recordEvent(client, t.id, uid, "fields", before, after, null, details);
      }
    });
    // Accepted out of an incoming: the other members' counts drop.
    if (!t.pipe_id) notifySpace(t.space_id, { type: "incoming.changed" }, uid);
    return { ok: true };
  });

  app.post("/tasks/:id/send", async (req: Req) => {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "manage");
    const spaceId = uuid(req.body?.spaceId, "Recipient");
    if (!(await spaceVisible(spaceId, uid))) throw notFound("Recipient not found");
    await assertReachable(spaceId);
    if (spaceId === t.space_id && !t.pipe_id) throw bad("The task is already in this incoming");
    assertStaysInSpace(t, spaceId);
    const comment = text(req.body?.comment, "Comment") || null;
    // Sending to a team may name its owner there; sending to a person makes it theirs.
    const requested = await ensureUser(optUuid(req.body?.assigneeId, "Owner"));
    const assigneeId = requested ? await checkAssignee(spaceId, requested) : await keptAssignee(spaceId, t.assignee_id);
    await tx(async (client) => {
      const position = await nextPosition(client, spaceId, null, null);
      await client.query(
        `UPDATE tasks SET space_id = $2, pipe_id = NULL, stage = NULL, sender_id = $3, position = $4, assignee_id = $5, updated_at = now()
         WHERE id = $1`,
        [t.id, spaceId, uid, position, assigneeId]
      );
      // Labels belong to the space it left.
      const lost = await keepSpaceLabels(client, t.id, spaceId);
      const row = await getTaskRow(t.id, client);
      const left = await leftSprint(client, t, row!);
      const sent = { ...(lost.length ? { labels: { added: [], removed: lost } } : {}), ...left };
      await recordEvent(client, t.id, uid, "sent", snapshot(t), snapshot(row!), comment, Object.keys(sent).length ? sent : null);
    });
    notifySpace(spaceId, { type: "task.sent", task: { id: t.id, number: t.number, title: t.title }, by: req.user!.name }, uid);
    // The incoming it left (if any) has one task less.
    if (!t.pipe_id && t.space_id !== spaceId) notifySpace(t.space_id, { type: "incoming.changed" }, uid);
    return { ok: true };
  });

  app.post("/tasks/:id/refuse", async (req: Req) => {
    const uid = me(req);
    const { t, perms } = await loadTaskFor(req.params.id, uid);
    if (!perms.refuse) throw forbidden("Only a task received in your incoming can be refused");
    const reason = text(req.body?.reason, "Reason for refusing", { required: true });
    const target = await personalSpaceId(t.sender_id);
    await tx(async (client) => {
      // Back to the incoming bucket of the person who sent it.
      const position = await nextPosition(client, target, null, null);
      await client.query(
        `UPDATE tasks SET space_id = $2, pipe_id = NULL, stage = NULL, sender_id = $3, position = $4, assignee_id = NULL, updated_at = now()
         WHERE id = $1`,
        [t.id, target, uid, position]
      );
      const lost = await keepSpaceLabels(client, t.id, target);
      const row = await getTaskRow(t.id, client);
      await recordEvent(client, t.id, uid, "refused", snapshot(t), snapshot(row!), reason, lost.length ? { labels: { added: [], removed: lost } } : null);
    });
    notifySpace(target, { type: "task.refused", task: { id: t.id, number: t.number, title: t.title }, by: req.user!.name, reason }, uid);
    notifySpace(t.space_id, { type: "incoming.changed" }, uid);
    return { ok: true };
  });

  // Deleting a task, for the members of its space: for good, with all of it (history, sub-tasks, files, time…).
  app.delete("/tasks/:id", async (req: Req) => {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "manage");
    await query(`DELETE FROM tasks WHERE id = $1`, [t.id]);
    req.log.info({ taskId: t.id, number: t.number, spaceId: t.space_id, userId: uid }, "Task deleted");
    notifySpace(t.space_id, { type: "task.updated", taskId: t.id, actorId: uid }, skipActor(uid));
    return { ok: true };
  });

  app.post("/tasks/:id/comments", async (req: Req) => {
    const { t } = await loadTaskFor(req.params.id, me(req), "comment");
    await commentTask(t, me(req), text(req.body?.body, "Comment", { required: true }));
    return { ok: true };
  });

  // ----- Dependencies between tasks (dependencies.ts) -----------------------------

  // Those who may edit a task choose what it waits for, among the tasks they can open.
  app.post("/tasks/:id/dependencies", rateLimited(LIMITS.dependencies), async (req: Req) => {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "editContent");
    const { t: blocker } = await loadTaskFor(uuid(req.body?.blockerId, "Blocking task"), uid);
    await tx(async (client) => {
      if (!(await addDependency(client, t.id, blocker.id, uid))) return;
      const s = snapshot(t);
      await recordEvent(client, t.id, uid, "dependency", s, s, null, { dependency: "added" });
    });
    return dependenciesOf(pool, t.id, uid);
  });

  // A blocker one cannot open can still be unlinked by those who may edit the task.
  app.delete("/tasks/:id/dependencies/:blockerId", rateLimited(LIMITS.dependencies), async (req: Req) => {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "editContent");
    const blockerId = uuid(req.params.blockerId, "Blocking task");
    await tx(async (client) => {
      const { rowCount } = await client.query(`DELETE FROM task_dependencies WHERE task_id = $1 AND blocker_id = $2`, [t.id, blockerId]);
      if (!rowCount) return;
      const s = snapshot(t);
      await recordEvent(client, t.id, uid, "dependency", s, s, null, { dependency: "removed" });
    });
    return dependenciesOf(pool, t.id, uid);
  });

  // Related tasks, neither waiting for the other: those who may edit a task relate it to a task they can open.
  app.post("/tasks/:id/relations", rateLimited(LIMITS.dependencies), async (req: Req) => {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "editContent");
    const { t: other } = await loadTaskFor(uuid(req.body?.taskId, "Related task"), uid);
    await tx(async (client) => {
      if (!(await addRelation(client, t.id, other.id, uid))) return;
      const s = snapshot(t);
      await recordEvent(client, t.id, uid, "dependency", s, s, null, { relation: "added" });
    });
    return dependenciesOf(pool, t.id, uid);
  });

  // A related task one cannot open can still be unrelated by those who may edit the task.
  app.delete("/tasks/:id/relations/:taskId", rateLimited(LIMITS.dependencies), async (req: Req) => {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "editContent");
    const otherId = uuid(req.params.taskId, "Related task");
    await tx(async (client) => {
      if (!(await removeRelation(client, t.id, otherId))) return;
      const s = snapshot(t);
      await recordEvent(client, t.id, uid, "dependency", s, s, null, { relation: "removed" });
    });
    return dependenciesOf(pool, t.id, uid);
  });

  // ----- Time logged by hand (worklog.ts) -------------------------------------------

  /** Whether someone may delete everyone's entries on a task: an admin of its team. */
  const timeAdmin = async (t: Row, uid: string) => (await memberRole(t.space_id, uid)) === "admin" && t.space_kind === "team";

  app.get("/tasks/:id/time", async (req: Req) => {
    const { t } = await loadTaskFor(req.params.id, me(req));
    return timeEntries(t.id, me(req), await timeAdmin(t, me(req)));
  });

  // Those who edit the task log their own time on it.
  app.post("/tasks/:id/time", rateLimited(LIMITS.timeEntries), async (req: Req) => {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "editContent");
    const b = req.body || {};
    const row = await one(
      `INSERT INTO task_time_entries (task_id, user_id, spent_on, minutes, note) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [t.id, uid, cleanDay(b.spentOn), cleanMinutes(b.minutes), cleanNote(b.note)]
    );
    taskTouched(t, uid);
    return presentEntry({ ...row, name: req.user!.name, avatar_url: req.user!.avatarUrl ?? null }, uid, false);
  });

  /** An entry and its task, for someone who can see the task (404 otherwise). */
  async function entryFor(id: string, uid: string) {
    const e = await getEntry(uuid(id, "Time entry"));
    if (!e) throw notFound("Time entry not found");
    const { t } = await loadTaskFor(e.task_id, uid).catch(() => {
      throw notFound("Time entry not found");
    });
    return { e, t };
  }

  // Only its author changes an entry.
  app.patch("/time/:id", rateLimited(LIMITS.timeEntries), async (req: Req) => {
    const uid = me(req);
    const { e, t } = await entryFor(req.params.id, uid);
    if (e.user_id !== uid) throw forbidden();
    const b = req.body || {};
    const row = await one(
      `UPDATE task_time_entries SET spent_on = $2, minutes = $3, note = $4 WHERE id = $1 RETURNING *`,
      [e.id, "spentOn" in b ? cleanDay(b.spentOn) : e.spent_on, "minutes" in b ? cleanMinutes(b.minutes) : e.minutes, "note" in b ? cleanNote(b.note) : e.note]
    );
    taskTouched(t, uid);
    return presentEntry({ ...row, name: req.user!.name, avatar_url: req.user!.avatarUrl ?? null }, uid, false);
  });

  // Its author deletes an entry, or an admin of the task's team (noted in the task's history).
  app.delete("/time/:id", rateLimited(LIMITS.timeEntries), async (req: Req) => {
    const uid = me(req);
    const { e, t } = await entryFor(req.params.id, uid);
    if (e.user_id !== uid && !(await timeAdmin(t, uid))) throw forbidden();
    await tx(async (client) => {
      await client.query(`DELETE FROM task_time_entries WHERE id = $1`, [e.id]);
      if (e.user_id !== uid) {
        const s = snapshot(t);
        const person = await one(`SELECT name FROM users WHERE id = $1`, [e.user_id], client);
        await recordEvent(client, t.id, uid, "time", s, s, null, { timeRemoved: { minutes: e.minutes, spentOn: e.spent_on, of: person?.name ?? null } });
      }
    });
    if (e.user_id === uid) taskTouched(t, uid);
    return { ok: true };
  });

  // ----- Reports of a pipe ------------------------------------------------------

  // Activity of a day (from the day before at the report hour); the latest finished day by default.
  app.get("/pipes/:id/reports/daily", async (req: Req) => {
    const { p } = await loadPipeFor(req.params.id, me(req));
    const day = reportDay(req.query.date, latestReportDay());
    return { day, hour: config.reportHour, timezone: config.timezone, ...(await pipeDailyReport(p.id, day)) };
  });

  // Time spent per task type over a week ending on a Friday at the report hour (development pipes).
  app.get("/pipes/:id/reports/weekly", async (req: Req) => {
    const { p } = await loadPipeFor(req.params.id, me(req));
    const day = lastWeekday(reportDay(req.query.date, latestReportWeek()), 5);
    return { day, hour: config.reportHour, timezone: config.timezone, ...(await pipeWeeklyReport(p.id, day)) };
  });

  // ----- Git integrations of a pipe (GitHub / GitLab webhooks) -------------

  const integrationOut = (r: Row) => ({
    provider: r.provider,
    url: `${config.appUrl}/hooks/${r.provider}/${r.token}`,
    secret: decrypt(r.secret),
    templates: r.provider === "incoming" ? r.settings?.templates ?? {} : undefined,
    createdAt: r.created_at,
    lastEventAt: r.last_event_at,
  });

  /** Only the members of the pipe's space see and manage its connections (they hold secrets). */
  async function pipeForIntegrations(req: Req) {
    const { p, role } = await loadPipeFor(req.params.id, me(req));
    if (!role) throw forbidden();
    return p;
  }

  app.get("/pipes/:id/integrations", async (req: Req) => {
    const p = await pipeForIntegrations(req);
    const { rows } = await query(`SELECT * FROM pipe_integrations WHERE pipe_id = $1 ORDER BY provider`, [p.id]);
    return rows.map(integrationOut);
  });

  // Connects a repository, or renews the secret of a connection.
  app.post("/pipes/:id/integrations", async (req: Req) => {
    const p = await pipeForIntegrations(req);
    const provider = req.body?.provider;
    if (!PROVIDERS.includes(provider) && provider !== "incoming") throw bad("Unknown provider");
    const settings = provider === "incoming" ? { templates: cleanTemplates(req.body?.templates) } : null;
    const row = await one(
      `INSERT INTO pipe_integrations (pipe_id, provider, token, secret, created_by, settings) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (pipe_id, provider) DO UPDATE SET secret = EXCLUDED.secret
       RETURNING *`,
      [p.id, provider, crypto.randomBytes(18).toString("base64url"), encrypt(crypto.randomBytes(24).toString("base64url")), me(req), settings]
    );
    return integrationOut(row!);
  });

  // The templates of an incoming webhook: how the other application's body becomes a task. Whoever changes them
  // becomes the author of the tasks it makes.
  app.patch("/pipes/:id/integrations/incoming", async (req: Req) => {
    const p = await pipeForIntegrations(req);
    const row = await one(
      `UPDATE pipe_integrations SET settings = jsonb_build_object('templates', $3::jsonb), created_by = $2
       WHERE pipe_id = $1 AND provider = 'incoming' RETURNING *`,
      [p.id, me(req), JSON.stringify(cleanTemplates(req.body?.templates))]
    );
    if (!row) throw notFound("Not found");
    return integrationOut(row);
  });

  app.delete("/pipes/:id/integrations/:provider", async (req: Req) => {
    const p = await pipeForIntegrations(req);
    await query(`DELETE FROM pipe_integrations WHERE pipe_id = $1 AND provider = $2`, [p.id, req.params.provider]);
    return { ok: true };
  });

  // ----- Sub-tasks (checklist) ---------------------------------------------

  app.post("/tasks/:id/items", async (req: Req) => {
    const { t } = await loadTaskFor(req.params.id, me(req), "editContent");
    await assertEditable(t.id, me(req));
    const label = text(req.body?.text, "Sub-task", { required: true, max: 500 });
    const count = await one(`SELECT count(*)::int AS n FROM task_items WHERE task_id = $1`, [t.id]);
    if (count!.n >= MAX_ITEMS) throw bad("{n} sub-tasks at most", { n: MAX_ITEMS });
    const row = await tx(async (client) => {
      const r = await one(
        `INSERT INTO task_items (task_id, text, position)
         VALUES ($1, $2, (SELECT COALESCE(max(position), 0) + 1 FROM task_items WHERE task_id = $1)) RETURNING id`,
        [t.id, label],
        client
      );
      await client.query(`UPDATE tasks SET updated_at = now() WHERE id = $1`, [t.id]);
      return r!;
    });
    taskTouched(t, me(req));
    return { id: row.id };
  });

  app.patch("/items/:id", async (req: Req) => {
    const uid = me(req);
    const item = await one(`SELECT * FROM task_items WHERE id = $1`, [uuid(req.params.id, "Sub-task")]);
    if (!item) throw notFound("Sub-task not found");
    const { t } = await loadTaskFor(item.task_id, uid, "editContent");
    await assertEditable(t.id, uid);
    const b = req.body || {};
    const label = "text" in b ? text(b.text, "Sub-task", { required: true, max: 500 }) : item.text;
    if ("done" in b && typeof b.done !== "boolean") throw bad("Sub-task: invalid state");
    const done = "done" in b ? b.done : item.done;
    if ("position" in b && !Number.isFinite(b.position)) throw bad("Invalid position");
    const position = "position" in b ? b.position : item.position;
    await tx(async (client) => {
      await client.query(
        `UPDATE task_items SET text = $2, done = $3, position = $4,
           done_by = CASE WHEN $3 THEN COALESCE(CASE WHEN done THEN done_by END, $5::uuid) END,
           done_at = CASE WHEN $3 THEN COALESCE(CASE WHEN done THEN done_at END, now()) END
         WHERE id = $1`,
        [item.id, label, done, position, uid]
      );
      await client.query(`UPDATE tasks SET updated_at = now() WHERE id = $1`, [t.id]);
      // Only checking and unchecking show in the history, not edits of the list.
      if (done !== item.done) {
        const s = snapshot(t);
        await recordEvent(client, t.id, uid, "checklist", s, s, null, { item: label, done });
      }
    });
    if (done === item.done) taskTouched(t, uid);
    return { ok: true };
  });

  app.delete("/items/:id", async (req: Req) => {
    const item = await one(`SELECT id, task_id FROM task_items WHERE id = $1`, [uuid(req.params.id, "Sub-task")]);
    if (!item) throw notFound("Sub-task not found");
    const { t } = await loadTaskFor(item.task_id, me(req), "editContent");
    await assertEditable(t.id, me(req));
    await query(`DELETE FROM task_items WHERE id = $1`, [item.id]);
    taskTouched(t, me(req));
    return { ok: true };
  });

  // ----- Files of "files" fields -------------------------------------------

  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: MAX_FILE_SIZE }, (_req, body, done) =>
    done(null, body)
  );

  app.post("/tasks/:id/files", { bodyLimit: MAX_FILE_SIZE }, async (req: Req) => {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "editContent");
    await assertEditable(t.id, uid);
    const field = taskType(t.task_type).fields.find((f) => f.id === req.query.field && f.type === "files");
    if (!field) throw bad("This field does not take files");
    const content = req.body as unknown as Buffer;
    if (!Buffer.isBuffer(content) || !content.length) throw bad("Empty file");
    const name = text(decodeURIComponent(String(req.headers["x-file-name"] || "")), "File name", { required: true, max: 255 });
    const mime = String(req.headers["x-file-type"] || "application/octet-stream").slice(0, 120);
    const id = await tx(async (client) => {
      const row = await one(
        `INSERT INTO task_files (task_id, field, name, mime, size, content, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [t.id, field.id, name, mime, content.length, content, uid],
        client
      );
      const s = snapshot(t);
      await recordEvent(client, t.id, uid, "file", s, s, null, { added: name, field: field.label });
      await client.query(`UPDATE tasks SET updated_at = now() WHERE id = $1`, [t.id]);
      return row!.id as string;
    });
    return { id };
  });

  app.get("/files/:id", async (req: Req, reply) => {
    const f = await one(`SELECT * FROM task_files WHERE id = $1`, [uuid(req.params.id, "File")]);
    if (!f) throw notFound("File not found");
    await loadTaskFor(f.task_id, me(req));
    // Images and PDFs open in the browser; everything else is downloaded.
    const inline = /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain)$/.test(f.mime) && req.query.download === undefined;
    return reply
      .header("Content-Type", f.mime)
      .header("Content-Length", f.size)
      .header("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`)
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "sandbox")
      .header("Cache-Control", "private, max-age=3600")
      .send(f.content);
  });

  app.delete("/files/:id", async (req: Req) => {
    const uid = me(req);
    const f = await one(`SELECT id, task_id, name, field FROM task_files WHERE id = $1`, [uuid(req.params.id, "File")]);
    if (!f) throw notFound("File not found");
    const { t } = await loadTaskFor(f.task_id, uid, "editContent");
    await assertEditable(t.id, uid);
    const label = taskType(t.task_type).fields.find((x) => x.id === f.field)?.label ?? f.field;
    await tx(async (client) => {
      await client.query(`DELETE FROM task_files WHERE id = $1`, [f.id]);
      const s = snapshot(t);
      await recordEvent(client, t.id, uid, "file", s, s, null, { removed: f.name, field: label });
    });
    return { ok: true };
  });

  // ----- Outline documents --------------------------------------------------

  app.get("/outline/documents", async (req: Req) => {
    const q = String(req.query.q || "").trim();
    if (!q) {
      const { data } = await req.outline<OutlineDocument[]>("documents.list", { limit: 15, sort: "updatedAt", direction: "DESC" });
      return data.map((d) => presentDoc(d, req.outlineUrl));
    }
    // A pasted Outline document URL is resolved directly.
    const m = q.match(/\/doc\/([^/?#]+)/);
    if (m) {
      const { data } = await req.outline<OutlineDocument>("documents.info", { id: m[1] });
      return [presentDoc(data, req.outlineUrl)];
    }
    const { data } = await req.outline<{ document: OutlineDocument }[]>("documents.search", { query: q, limit: 15 });
    return data.map((r) => presentDoc(r.document, req.outlineUrl));
  });

  app.get("/outline/collections", async (req) => {
    const { data } = await req.outline<{ id: string; name: string }[]>("collections.list", { limit: 100 });
    return data.map((c) => ({ id: c.id, name: c.name }));
  });

  // ----- Documents linked to a pipe -------------------------------------------

  async function pipeForLinks(req: Req) {
    const { p, role } = await loadPipeFor(req.params.id, me(req));
    if (!role) throw forbidden();
    return p;
  }

  async function addLink(pipeId: string, userId: string, link: { url: string; title: string; outlineDocId?: string | null }) {
    const n = await one(`SELECT count(*)::int AS n FROM pipe_links WHERE pipe_id = $1`, [pipeId]);
    if (n!.n >= MAX_PIPE_LINKS) throw bad("A pipe holds at most {max} links.", { max: MAX_PIPE_LINKS });
    const row = await one(
      `INSERT INTO pipe_links (pipe_id, source, url, title, outline_doc_id, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [pipeId, linkSource(link.url), link.url, link.title, link.outlineDocId ?? null, userId]
    );
    return presentLink(row!);
  }

  // A page anywhere (http or https), or an Outline document picked in the search (its id kept).
  app.post("/pipes/:id/links", async (req: Req) => {
    const p = await pipeForLinks(req);
    const b = req.body || {};
    const url = text(b.url, "Address", { required: true, max: 2000 });
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      /* checked below */
    }
    if (!parsed || !["http:", "https:"].includes(parsed.protocol)) throw bad("Invalid address: it must start with https:// or http://");
    const title = text(b.title, "Title", { max: 500 }) || `${parsed.hostname}${parsed.pathname === "/" ? "" : parsed.pathname}`.slice(0, 500);
    return addLink(p.id, me(req), { url: parsed.href, title, outlineDocId: b.outlineDocId ? text(b.outlineDocId, "Document", { max: 200 }) : null });
  });

  app.delete("/pipes/:id/links/:linkId", async (req: Req) => {
    const p = await pipeForLinks(req);
    const gone = await one(`DELETE FROM pipe_links WHERE id = $1 AND pipe_id = $2 RETURNING id`, [uuid((req.params as { linkId: string }).linkId, "Link"), p.id]);
    if (!gone) throw notFound("Link not found");
    return { ok: true };
  });

  // An Outline document created from the pipe: titled like it, its description and a link back.
  app.post("/pipes/:id/outline-document", async (req: Req) => {
    const p = await pipeForLinks(req);
    const collectionId = text(req.body?.collectionId, "Collection", { required: true, max: 100 });
    const { data } = await req.outline<OutlineDocument>("documents.create", {
      title: p.name,
      text: `${p.description || ""}\n\n---\n[${tr(localeOf(req), "TasksPipes pipe {name}", { name: p.name })}](${config.appUrl}/pipes/${p.id})`,
      collectionId,
      publish: true,
    });
    const doc = presentDoc(data, req.outlineUrl);
    return addLink(p.id, me(req), { url: doc.url ?? `${req.outlineUrl}/doc/${doc.id}`, title: doc.title, outlineDocId: doc.id });
  });

  app.post("/tasks/:id/outline-document", async (req: Req) => {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "manage");
    const collectionId = text(req.body?.collectionId, "Collection", { required: true, max: 100 });
    const { data } = await req.outline<OutlineDocument>("documents.create", {
      title: t.title,
      text: `${t.description || ""}\n\n---\n[${tr(localeOf(req), "TasksPipes task #{n}", { n: t.number })}](${config.appUrl}/?task=${t.id})`,
      collectionId,
      publish: true,
    });
    const doc = presentDoc(data, req.outlineUrl);
    await tx(async (client) => {
      const row = await one(
        `UPDATE tasks SET outline_doc_id = $2, outline_doc_title = $3, outline_doc_url = $4, updated_at = now()
         WHERE id = $1 RETURNING id`,
        [t.id, doc.id, doc.title, doc.url],
        client
      ).then(() => getTaskRow(t.id, client));
      await recordEvent(client, t.id, uid, "updated", snapshot(t), snapshot(row!), null);
    });
    return doc;
  });
}

// ---------------------------------------------------------------------------
// Git webhooks (outside /api: GitHub and GitLab call them without a session)

/** System accounts recorded as the authors of the moves made by GitHub and GitLab. */
const BOT: Record<Provider, string> = {
  github: "00000000-0000-4000-8000-0000000000a1",
  gitlab: "00000000-0000-4000-8000-0000000000a2",
};

/** Links pull/merge requests and commits to the tasks of a pipe they name, and moves those tasks. */
export async function applyGitItems(pipeId: string, provider: Provider, items: GitItem[]) {
  let linked = 0;
  let moved = 0;
  for (const item of items) {
    for (const number of item.keys) {
      const t = await one(`${TASK_SELECT} WHERE t.number = $1 AND t.pipe_id = $2`, [number, pipeId]);
      if (!t) continue;
      const { link } = item;
      const details = { provider, kind: link.kind, url: link.url, number: link.number, title: link.title, repo: link.repo, action: item.action };
      await tx(async (client) => {
        const known = await one(`SELECT id FROM task_links WHERE task_id = $1 AND url = $2`, [t.id, link.url], client);
        await client.query(
          `INSERT INTO task_links (task_id, provider, kind, url, number, title, state, repo, author)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (task_id, url) DO UPDATE SET title = EXCLUDED.title, state = EXCLUDED.state, updated_at = now()`,
          [t.id, provider, link.kind, link.url, link.number, link.title, link.state, link.repo, link.author]
        );
        const before = snapshot(t);
        if (!known) {
          await recordEvent(client, t.id, BOT[provider], "linked", before, before, null, details);
          linked++;
        }
        // A dropped task stays where it is.
        if (item.move && t.status !== "abandoned") {
          const c = resolveStage(t.pipe_kind, null, item.move);
          if (c.id !== t.stage) {
            await client.query(`UPDATE tasks SET stage = $2, status = $3, updated_at = now() WHERE id = $1`, [t.id, c.id, c.status]);
            const row = await getTaskRow(t.id, client);
            await recordEvent(client, t.id, BOT[provider], "status", before, snapshot(row!), null, details);
            moved++;
          }
        }
      });
      notifySpace(t.space_id, { type: "task.updated" });
    }
  }
  return { linked, moved };
}

export async function gitWebhooks(app: FastifyInstance) {
  // The signature covers the raw body: keep it as it came.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 10 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.post<{ Params: { provider: string; token: string } }>("/hooks/:provider/:token", rateLimited(LIMITS.webhook), async (req, reply) => {
    const provider = req.params.provider as Provider | "incoming";
    if (!PROVIDERS.includes(provider as Provider) && provider !== "incoming") return reply.code(404).send({ error: "Not found" });
    const integ = await one(
      `SELECT id, pipe_id, secret, settings, created_by FROM pipe_integrations WHERE provider = $1 AND token = $2`,
      [provider, req.params.token]
    );
    if (!integ) return reply.code(404).send({ error: "Not found" });
    if (provider === "incoming") {
      const r = await receive(integ as Parameters<typeof receive>[0], req.body as Buffer, req.headers, createTask);
      await query(`UPDATE pipe_integrations SET last_event_at = now() WHERE id = $1`, [integ.id]);
      return reply.code(r.status).send(r.body);
    }
    const body = req.body as Buffer;
    const secret = decrypt(integ.secret)!;
    const ok =
      provider === "github"
        ? verifyGithub(secret, body, req.headers["x-hub-signature-256"] as string | undefined)
        : verifyGitlab(secret, req.headers["x-gitlab-token"] as string | undefined);
    if (!ok) return reply.code(401).send({ error: "Invalid signature" });

    let payload: unknown;
    try {
      const text = body.toString("utf8");
      // GitHub can also send form-encoded payloads.
      payload = JSON.parse(String(req.headers["content-type"]).includes("form") ? new URLSearchParams(text).get("payload") ?? "" : text);
    } catch {
      return reply.code(400).send({ error: "Invalid payload" });
    }
    await query(`UPDATE pipe_integrations SET last_event_at = now() WHERE id = $1`, [integ.id]);
    const event = (provider === "github" ? req.headers["x-github-event"] : req.headers["x-gitlab-event"]) as string | undefined;
    if (event === "ping") return { ok: true };
    return { ok: true, ...(await applyGitItems(integ.pipe_id, provider, gitItems(provider, event, payload))) };
  });
}
