/** Tasks. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { one, pool, query, tx, type Queryable, type Row } from "../db.js";
import { HttpError, bad, forbidden, notFound } from "../errors.js";
import { pipeTypeById, resolveStage, taskTypeById } from "../pipeTypes.js";
import { stepTimes } from "../reports.js";
import { TASK_KEY_PREFIX } from "../git.js";
import { cleanFields } from "../fields.js";
import { localeOf, localize } from "../i18n.js";
import { notifySpace } from "../realtime.js";
import { assertEditable } from "../locks.js";
import { newMentions } from "../mentions.js";
import { presentRecurrence } from "../recurrence.js";
import { LIMITS, rateLimited } from "../rate-limit.js";
import { assistDiscussion, assistQuestions, assistTask, cleanExchange, rephrase } from "../assistant.js";
import { cleanLabelIds, cleanPriority, keepSpaceLabels, setTaskLabels } from "../labels.js";
import { cleanPoints } from "../points.js";
import { cleanSprintId, sprintChange } from "../sprints.js";
import { cleanEstimate } from "../worklog.js";
import { dependenciesOf } from "../dependencies.js";
import { type Target } from "../pipe-io.js";
import { getTaskRow, isConfidential, memberRole, spaceVisible } from "../access.js";
import { type Status, UUID, type Req, uuid, optUuid, text, dateOrNull, startDateOrNull, checkDates, status, docOrNull, taskType, assertTaskTypeUsable, personalSpaceId, presentTask, loadTaskFor, loadPipeFor, snapshot, recordEvent, skipActor, leftSprint, movedWhileBlocked, nextPosition, getEvents, getItems, ensureUser, keptAssignee, checkAssignee, commentTask, cleanAssigneeAgent, assertReachable, assertStaysInSpace, createTask } from "./shared.js";

export async function taskRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Tasks --------------------------------------------------------------

  app.post("/tasks", async (req: Req) => ({ id: await createTask(me(req), req.user!.name, req.body || {}) }));

  app.get("/tasks/:id", async function getTasks(req: Req) {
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
  app.post("/tasks/:id/assist", rateLimited(LIMITS.assistant), async function postTasksAssist(req: Req) {
    const { t } = await loadTaskFor(req.params.id, me(req), "editContent");
    return assistTask(t, cleanExchange(req.body));
  });

  // "Rephrase": a clearer version of the description being written, on a task or a new one (where it will be made);
  // never for a confidential or team-only one. Nothing is saved: the person takes it or not.
  app.post("/assist/rephrase", rateLimited(LIMITS.assistant), async function postAssistRephrase(req: Req) {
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
  app.post("/tasks/:id/assist/questions", rateLimited(LIMITS.assistant), async function postTasksAssistQuestions(req: Req) {
    const { t } = await loadTaskFor(req.params.id, me(req), "editContent");
    return { questions: await assistQuestions(t) };
  });

  // "Let's discuss it": the assistant's next message in a short discussion about the task (kept by the page only).
  app.post("/tasks/:id/assist/discussion", rateLimited(LIMITS.assistant), async function postTasksAssistDiscussion(req: Req) {
    const { t } = await loadTaskFor(req.params.id, me(req), "editContent");
    const { discussion } = cleanExchange({ discussion: req.body?.messages });
    return { reply: await assistDiscussion(t, discussion ?? []) };
  });

  app.patch("/tasks/:id", async function patchTasks(req: Req) {
    const uid = me(req);
    const { t, perms } = await loadTaskFor(req.params.id, uid, "editContent");
    await assertEditable(t.id, uid);
    const b = req.body || {};
    if (["assigneeId", "assigneeAgent", "dueDate", "startDate", "outlineDoc", "status", "stage", "sprintId"].some((k) => k in b) && !perms.manage) throw forbidden();

    const v = { ...(await patchedBasics(t, b, uid)), ...(await patchedPlanning(t, b, uid)) };
    const details = await patchDetails(t, v);
    await tx(async (client) => {
      const row = await one(
        `UPDATE tasks SET title = $2, description = $3, assignee_id = $4, due_date = $5, status = $6, stage = $10,
           outline_doc_id = $7, outline_doc_title = $8, outline_doc_url = $9,
           task_type = $11, fields = jsonb_strip_nulls(fields || $12::jsonb), priority = $13, estimate_minutes = $14, points = $15, sprint_id = $16, start_date = $17,
           assignee_agent = $18, updated_at = now()
         WHERE id = $1 RETURNING id`,
        [t.id, v.title, v.description, v.assigneeId, v.dueDate, v.status, v.doc?.id ?? null, v.doc?.title ?? null, v.doc?.url ?? null, v.stage,
         v.type.id, JSON.stringify(v.values), v.priority, v.estimate, v.points, v.sprintId, v.startDate, v.assigneeAgent],
        client
      ).then(() => getTaskRow(t.id, client));
      if (v.labelIds) {
        const changed = await setTaskLabels(client, t.id, v.labelIds);
        if (changed.added.length || changed.removed.length) details.labels = changed;
      }
      await recordPatch(client, t, row!, uid, v, details);
    });
    return { ok: true };
  });

  app.post("/tasks/:id/move", async function postTasksMove(req: Req) {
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
    const retyped = moveTaskType(b, t, p.kind, uid);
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
      await recordMove(client, t, (await getTaskRow(t.id, client))!, uid, retyped, comment);
    });
    // Accepted out of an incoming: the other members' counts drop.
    if (!t.pipe_id) notifySpace(t.space_id, { type: "incoming.changed" }, uid);
    return { ok: true };
  });

  app.post("/tasks/:id/send", async function postTasksSend(req: Req) {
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

  app.post("/tasks/:id/refuse", async function postTasksRefuse(req: Req) {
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
  app.delete("/tasks/:id", async function deleteTasks(req: Req) {
    const uid = me(req);
    const { t } = await loadTaskFor(req.params.id, uid, "manage");
    await query(`DELETE FROM tasks WHERE id = $1`, [t.id]);
    req.log.info({ taskId: t.id, number: t.number, spaceId: t.space_id, userId: uid }, "Task deleted");
    notifySpace(t.space_id, { type: "task.updated", taskId: t.id, actorId: uid }, skipActor(uid));
    return { ok: true };
  });

  app.post("/tasks/:id/comments", async function postTasksComments(req: Req) {
    const { t } = await loadTaskFor(req.params.id, me(req), "comment");
    await commentTask(t, me(req), text(req.body?.body, "Comment", { required: true }));
    return { ok: true };
  });
}

// ----- Editing and moving a task ---------------------------------------------

type Body = Record<string, any>;

/** Title, text, owner, dates, column and document as PATCH /tasks/:id gives them (checked in this order), else the current ones. */
async function patchedBasics(t: Row, b: Body, uid: string) {
  const title: string = "title" in b ? text(b.title, "Title", { required: true, max: 300 }) : t.title;
  const description: string = "description" in b ? text(b.description, "Description") : t.description;
  const assigneeId: string | null =
    "assigneeId" in b ? await checkAssignee(t.space_id, await ensureUser(optUuid(b.assigneeId, "Owner"))) : t.assignee_id;
  // To its owner's AI agent: as asked, else kept while the owner stays.
  const assigneeAgent = "assigneeAgent" in b
    ? await cleanAssigneeAgent(b.assigneeAgent, t.space_user_id ?? assigneeId, uid)
    : Boolean(t.assignee_agent) && assigneeId === t.assignee_id;
  const dueDate: string | null = "dueDate" in b ? dateOrNull(b.dueDate) : t.due_date;
  const startDate: string | null = "startDate" in b ? startDateOrNull(b.startDate) : (t.start_date ?? null);
  if ("startDate" in b || "dueDate" in b) checkDates(startDate, dueDate);
  return { title, description, assigneeId, assigneeAgent, dueDate, startDate, ...patchedColumn(t, b) };
}

/** The column (in a pipe), the Outline document and the comment. */
function patchedColumn(t: Row, b: Body) {
  let st: Status = "status" in b ? status(b.status) : t.status;
  let stage: string | null = t.stage;
  if (t.pipe_id && ("stage" in b || "status" in b)) {
    const c = resolveStage(t.pipe_kind, b.stage, st);
    st = c.status;
    stage = c.id;
  }
  const doc = "outlineDoc" in b ? docOrNull(b.outlineDoc) : snapshot(t).doc;
  const comment = text(b.comment, "Comment") || null;
  return { status: st, stage, doc, comment };
}

/** Type, fields, priority, points, estimate, sprint and labels as PATCH /tasks/:id gives them, else the current ones. */
async function patchedPlanning(t: Row, b: Body, uid: string) {
  // Task type and its fields (field values are merged; null clears one).
  const type = "taskType" in b ? taskType(b.taskType) : taskType(t.task_type);
  assertTaskTypeUsable(type, uid, t.pipe_kind, t.task_type);
  const { values, labels } = "fields" in b ? cleanFields(type, b.fields) : { values: {}, labels: [] };
  const priority = "priority" in b ? cleanPriority(b.priority) : t.priority;
  const points = "points" in b ? cleanPoints(b.points) : (t.points ?? null);
  const estimate = "estimateMinutes" in b ? cleanEstimate(b.estimateMinutes) : t.estimate_minutes;
  // Planned in a sprint of its pipe, or back to the backlog (null).
  const sprint = "sprintId" in b ? await cleanSprintId(b.sprintId, t.pipe_id, t.pipe_kind) : undefined;
  const sprintId: string | null = sprint === undefined ? (t.sprint_id ?? null) : (sprint?.id ?? null);
  const labelIds = "labelIds" in b ? await cleanLabelIds(b.labelIds, t.space_id) : null;
  return { type, values, labels, priority, points, estimate, sprint, sprintId, labelIds };
}

type Patch = Awaited<ReturnType<typeof patchedBasics>> & Awaited<ReturnType<typeof patchedPlanning>>;

/** What the event of an edit tells, beyond the snapshots: the values that are not in them. */
async function patchDetails(t: Row, v: Patch): Promise<Record<string, unknown>> {
  const change = (from: unknown, to: unknown) => (to !== from ? { from, to } : undefined);
  const details: Record<string, unknown> = {
    taskType: v.type.id !== t.task_type ? { from: taskTypeById(t.task_type)?.label ?? t.task_type, to: v.type.label } : undefined,
    fields: v.labels.length ? v.labels : undefined,
    priority: change(t.priority ?? null, v.priority),
    points: change(t.points ?? null, v.points),
    estimate: change(t.estimate_minutes ?? null, v.estimate),
    startDate: change(t.start_date ?? null, v.startDate),
  };
  for (const k of Object.keys(details)) if (details[k] === undefined) delete details[k];
  if (v.sprintId === (t.sprint_id ?? null)) return details;
  const from = t.sprint_id ? await one(`SELECT id, name FROM sprints WHERE id = $1`, [t.sprint_id]) : null;
  return { ...details, ...sprintChange(from, v.sprint) };
}

/** Records the edit: a change of column or of a traced field, of the text, of other details, or only a comment. */
async function recordPatch(client: Queryable, t: Row, row: Row, uid: string, v: Patch, details: Record<string, unknown>) {
  const before = snapshot(t);
  const after = snapshot(row);
  // People newly mentioned in the description are told.
  const mentioned = newMentions(t.description, v.description);
  const blocked = await movedWhileBlocked(client, t, after.status);
  const all = { ...details, ...(mentioned.length ? { mentioned } : {}), ...(blocked ? { whileBlocked: true } : {}) };
  const d = Object.keys(all).length ? all : null;
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    await recordEvent(client, t.id, uid, before.stage !== after.stage ? "status" : "updated", before, after, v.comment, d);
  } else if (v.title !== t.title || v.description !== t.description) {
    await recordEvent(client, t.id, uid, "edited", before, after, v.comment, d);
  } else if (d) {
    await recordEvent(client, t.id, uid, "fields", before, after, v.comment, d);
  } else if (v.comment) {
    await recordEvent(client, t.id, uid, "comment", before, after, v.comment);
  }
}

/** Its type may change on the way, to one the target pipe offers (fields of the same id are kept): the new one, if any. */
function moveTaskType(b: Body, t: Row, pipeKind: string, uid: string) {
  const type = b.taskType === undefined ? null : taskType(b.taskType);
  if (!type || type.id === t.task_type) return null;
  if (type.id !== "task" && !pipeTypeById(pipeKind)?.taskTypes.includes(type.id)) throw bad("Invalid task type");
  assertTaskTypeUsable(type, uid, pipeKind, t.task_type);
  return type;
}

/** Records a move: accepted, moved or changed of column (with the comment), else only a change of type or sprint. */
async function recordMove(client: Queryable, t: Row, row: Row, uid: string, retyped: ReturnType<typeof moveTaskType>, comment: string | null) {
  const before = snapshot(t);
  const after = snapshot(row);
  const left = await leftSprint(client, t, row);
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
}
