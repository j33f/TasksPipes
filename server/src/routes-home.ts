/** The home page and the search. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { one, query } from "./db.js";
import { HttpError, bad, notFound } from "./errors.js";
import { localeOf } from "./i18n.js";
import { mentionable, mentionableNew } from "./mentions.js";
import { LIMITS, rateLimited } from "./rate-limit.js";
import { searchTasks } from "./search.js";
import { assistFilter, assistSearch } from "./assistant.js";
import { type Person } from "./pipe-io.js";
import { TASK_SELECT, memberRole, spaceVisible, taskVisibleSql, teamOnlyKinds } from "./access.js";
import { CALENDAR_DAYS, CALENDAR_LIMIT, UUID, type Req, uuid, optUuid, text, status, searchPriority, presentTask, calendarOccurrences, loadTaskFor } from "./routes-shared.js";

export async function homeRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Home ---------------------------------------------------------------

  app.get("/home", async function getHome(req) {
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
  app.get("/me/tasks", async function getMeTasks(req) {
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
  app.get("/users/:id/tasks", async function getUsersTasks(req: Req) {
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
  app.get("/calendar", rateLimited(LIMITS.search), async function getCalendar(req: Req) {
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
  app.get("/tasks/:id/mentionable", async function getTasksMentionable(req: Req) {
    const { t } = await loadTaskFor(req.params.id, me(req));
    return mentionable(t.id, me(req), String(req.query.q ?? ""));
  });

  // Whom one may mention in a task being written, in that space (and pipe, or its incoming bucket): those who will
  // open it. Only where one can write it: a pipe of a space one belongs to, or the incoming bucket of a space one reaches.
  app.get<{ Params: { id: string }; Querystring: { pipeId?: string; q?: string } }>("/spaces/:id/mentionable", async function getSpacesMentionable(req) {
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

  // A smart filter: among the tasks on screen (their ids), those the AI finds match the request (never confidential ones).
  app.post("/search/filter", rateLimited(LIMITS.assistant), async (req: Req) =>
    assistFilter(me(req), req.body?.request, req.body?.taskIds));

  app.get("/search", rateLimited(LIMITS.search), async function getSearch(req: Req) {
    const q = req.query;
    return searchTasks(me(req), localeOf(req), String(q.q ?? "").slice(0, 200), {
      status: q.status === "open" ? "open" : q.status ? status(q.status) : null,
      owner: optUuid(q.owner, "Owner"),
      type: q.type ? String(q.type).slice(0, 100) : null,
      label: q.label ? String(q.label).slice(0, 40) : null,
      priority: q.priority === undefined || q.priority === "" ? null : searchPriority(q.priority),
    });
  });
}
