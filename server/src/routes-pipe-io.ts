/** Export and import of a pipe's tasks. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { one, query, tx, type Queryable, type Row } from "./db.js";
import { bad, forbidden, notFound } from "./errors.js";
import { pipeTypeById, resolveStage } from "./pipeTypes.js";
import { TASK_KEY_PREFIX } from "./git.js";
import { csvSeparator, localeOf, localize, tr } from "./i18n.js";
import { notifySpace } from "./realtime.js";
import { LIMITS, rateLimited } from "./rate-limit.js";
import { cleanSprintSettings, sprintSettings, worksInSprints } from "./sprints.js";
import { columnsFor, csvRows, exportCsv, exportJson, planImport, targetsFor, taskTypesOf, trelloRows, TRELLO_MAPPING, type ExportedTask, type Person, type Target } from "./pipe-io.js";
import { getTaskRow } from "./access.js";
import { UUID, type Req, uuid, text, status, color, taskType, icon, pipeKind, loadPipeFor, snapshot, recordEvent, skipActor, nextPosition, assertKindAllowed } from "./routes-shared.js";

function trelloBoard(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    throw bad("This is not a Trello board exported as JSON");
  }
}

/** Which CSV column goes where (by column index): only targets of the pipe's type (comments are not mapped). */
function csvMapping(v: unknown, targets: string[]): Record<string, Target> {
  const mapping: Record<string, Target> = {};
  if (!v || typeof v !== "object") return mapping;
  for (const [i, t] of Object.entries(v as Record<string, unknown>)) {
    if (typeof t === "string" && t !== "comments" && targets.includes(t)) mapping[i] = t as Target;
  }
  return mapping;
}

export async function pipeIoRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Export and import of a pipe's tasks --------------------------------

  // Anyone who sees the pipe may export it, as CSV (one column per field) or JSON.
  app.get("/pipes/:id/export", rateLimited(LIMITS.pipeExport), async function getPipesExport(req: Req, reply) {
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
    const rows = trello ? trelloRows(trelloBoard(content), lang) : csvRows(content);
    const mapping = trello ? TRELLO_MAPPING : csvMapping(b.mapping, targetsFor(p.kind, lang).map((t) => t.id as string));
    const columnValues = Object.fromEntries(Object.entries((b.columnValues ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"));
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
  app.post("/pipes/:id/import/preview", { ...IMPORT_BODY, ...rateLimited(LIMITS.pipeImportPreview) }, async function postPipesImportPreview(req: Req) {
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
  app.post("/pipes/:id/import", { ...IMPORT_BODY, ...rateLimited(LIMITS.pipeImport) }, async function postPipesImport(req: Req, reply) {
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
  app.post("/pipes/:id/move", async function postPipesMove(req: Req) {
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

  app.patch("/pipes/:id", async function patchPipes(req: Req) {
    const { p, role } = await loadPipeFor(req.params.id, me(req));
    if (!role) throw forbidden();
    const b = req.body || {};
    if (b.archived && !p.archived_at) await assertArchivable(p);
    const kind = "kind" in b ? pipeKind(b.kind, me(req), p.kind) : p.kind;
    if (kind !== p.kind) await assertKindAllowed(kind, p.space_id);
    const values = pipeValues(p, b, kind);
    await tx(async (client) => {
      await client.query(
        `UPDATE pipes SET name = $2, description = $3, visibility = $4, color = $5, kind = $6, icon = $8,
           archived_at = CASE WHEN $7::boolean IS NULL THEN archived_at WHEN $7 THEN COALESCE(archived_at, now()) END,
           daily_report = $9, weekly_report = $10, sprint_settings = $11, poker = $12, updated_at = now()
         WHERE id = $1`,
        [p.id, ...values]
      );
      if (kind !== p.kind) await restage(client, p.id, kind);
    });
    return { ok: true };
  });

  app.delete("/pipes/:id", async function deletePipes(req: Req) {
    const { p, role } = await loadPipeFor(req.params.id, me(req));
    if (!role) throw forbidden();
    if (p.is_default) throw bad("The default pipe of a personal space cannot be deleted");
    const n = await one(`SELECT count(*) AS n FROM tasks WHERE pipe_id = $1`, [p.id]);
    if (n!.n > 0) throw bad("This pipe still holds tasks: move them before deleting it.");
    await query(`DELETE FROM pipes WHERE id = $1`, [p.id]);
    return { ok: true };
  });
}

/** Like a task, a pipe is closed once its work is over: no task left in progress. */
async function assertArchivable(p: Row) {
  if (p.is_default) throw bad("The default pipe of a personal space cannot be archived");
  const open = await one(`SELECT count(*) AS n FROM tasks WHERE pipe_id = $1 AND status NOT IN ('done','abandoned')`, [p.id]);
  if (open!.n > 0) {
    throw bad("This pipe still has {n} open task(s): finish, drop or move them before archiving it.", { n: open!.n });
  }
}

/** The pipe's new settings ($2 to $12 of its update), as given, else the current ones. */
function pipeValues(p: Row, b: Record<string, any>, kind: string) {
  const type = pipeTypeById(kind);
  return [
    "name" in b ? text(b.name, "Name", { required: true, max: 120 }) : p.name,
    "description" in b ? text(b.description, "Description") : p.description,
    // A confidential type (sensitive personal data) is never open.
    type?.confidential ? "private" : pipeVisibility(p, b),
    "color" in b ? color(b.color) : p.color,
    kind,
    "archived" in b ? Boolean(b.archived) : null,
    "icon" in b ? icon(b.icon) : p.icon,
    // Reports sent by e-mail: the weekly time report is for development pipes only.
    "dailyReport" in b ? b.dailyReport === true : p.daily_report,
    type?.timeReport ? ("weeklyReport" in b ? b.weeklyReport === true : p.weekly_report) : false,
    pipeSprintSettings(p, b, kind),
    "poker" in b ? (b.poker === null ? null : b.poker === true) : p.poker,
  ];
}

const pipeVisibility = (p: Row, b: Record<string, any>) => ("visibility" in b ? (b.visibility === "open" ? "open" : "private") : p.visibility);

/** Kept when the type changes, for a return to a type in sprints. */
function pipeSprintSettings(p: Row, b: Record<string, any>, kind: string) {
  if ("sprintSettings" in b && worksInSprints(kind)) return JSON.stringify(cleanSprintSettings(b.sprintSettings, sprintSettings(p.sprint_settings)));
  return p.sprint_settings === null ? null : JSON.stringify(p.sprint_settings);
}

/** A new type brings new columns: each task goes to the matching one. */
async function restage(client: Queryable, pipeId: string, kind: string) {
  const { rows } = await client.query(`SELECT id, stage, status FROM tasks WHERE pipe_id = $1`, [pipeId]);
  for (const t of rows) {
    const c = resolveStage(kind, t.stage, t.status);
    await client.query(`UPDATE tasks SET stage = $2, status = $3 WHERE id = $1`, [t.id, c.id, c.status]);
  }
}
