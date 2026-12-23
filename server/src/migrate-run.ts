/**
 * The import of a migration (migrate.ts), run in the background on the instance that started it: pipes (and the
 * models copying the tool's columns) first, then each task in its own transaction, with its sub-tasks, labels,
 * comments (their author and date kept in their text) and attachments (downloaded from the tool, within the file
 * size limit; otherwise listed as links). Each task imported is recorded (migration_ids): resuming, or migrating
 * the same project again, adds no duplicate. Sprints are made with the pipe; the links between tasks (blocked by,
 * related to) come last, once every task is there. The tool's credentials live only in this run's memory.
 */
import type { FastifyBaseLogger } from "fastify";
import { loadCustomTypes, one, pool, query, tx, type Queryable } from "./db.js";
import { HttpError } from "./errors.js";
import { cleanFieldValue } from "./fields.js";
import { tr, type Locale } from "./i18n.js";
import { getTaskRow } from "./access.js";
import { notifySpace } from "./realtime.js";
import { roundPoints } from "./points.js";
import { nextDate } from "./recurrence.js";
import { norm, parseDate } from "./pipe-io.js";
import { allPipeTypes, pipeTypeById, taskTypeById, usableBy, type Column, type Field, type TaskType } from "./pipeTypes.js";
import { validatePipeType, validateTaskType } from "./designer.js";
import { MAX_FILE_SIZE, MAX_ITEMS, nextPosition, recordEvent, snapshot } from "./routes-shared.js";
import { MAX_RELATED, addDependency, addRelation } from "./dependencies.js";
import { markdownUrl } from "./jira-text.js";
import { addDays, localDay } from "./time.js";
import { config } from "./config.js";
import { workDuration } from "./reports.js";
import {
  MAX_MIGRATION_TASKS, arranged, fieldValue, mirrorFieldIds, mirrorTypeLabel, resolvePlan, valueText,
  type Choices, type PlanContext, type ResolvedProject, type Source, type SourceProject, type SourceSprint, type SourceTask,
} from "./migrate.js";
import type { Credentials, Download, Importer } from "./migrate-http.js";

/** A run that has not written its progress for this long stopped (the instance went down): it can be resumed. */
export const STALE = "2 minutes";
/** The status shown: a running import whose heartbeat stopped is "interrupted". */
export const SHOWN_STATUS = `CASE WHEN status IN ('loading', 'running') AND heartbeat_at < now() - interval '${STALE}' THEN 'interrupted' ELSE status END`;
const MAX_REPORT = 500;
const LABEL_COLOR = "#66778F";

/** What a plan is resolved against: the space's members, pipes and allowed types, and earlier migrations' pipes. */
export async function planContext(spaceId: string, userId: string, tool: string, lang: Locale, db: Queryable = pool): Promise<PlanContext & { personal: boolean }> {
  const space = await one(`SELECT kind FROM spaces WHERE id = $1`, [spaceId], db);
  const [members, pipes, previous] = await Promise.all([
    db.query(
      `SELECT u.id, u.name, u.email FROM space_members m JOIN users u ON u.id = m.user_id
       WHERE m.space_id = $1 AND u.disabled_at IS NULL AND (u.auth_kind <> 'outline' OR u.last_login_at IS NOT NULL) ORDER BY u.name`,
      [spaceId]
    ),
    db.query(`SELECT id, name, kind FROM pipes WHERE space_id = $1 AND archived_at IS NULL ORDER BY position, name`, [spaceId]),
    db.query(
      `SELECT i.external_id, i.target_id FROM migration_ids i JOIN pipes p ON p.id = i.target_id AND p.archived_at IS NULL
       WHERE i.space_id = $1 AND i.tool = $2 AND i.kind = 'project'`,
      [spaceId, tool]
    ),
  ]);
  const team = space?.kind === "team";
  return {
    lang,
    members: members.rows.map((m) => ({ id: m.id, name: m.name, email: m.email })),
    pipes: pipes.rows.map((p) => ({ id: p.id, name: p.name, kind: p.kind })),
    kinds: (kind) => {
      const t = pipeTypeById(kind);
      return Boolean(t && usableBy(t, userId) && (team || !t.teamOnly));
    },
    previous: new Map(previous.rows.map((r) => [r.external_id, r.target_id])),
    personal: !team,
  };
}

/** The pipe types someone may choose for a new pipe of this space. */
export const kindsFor = (ctx: PlanContext) => allPipeTypes().filter((t) => ctx.kinds(t.id));

interface MigrationRow {
  id: string;
  space_id: string;
  user_id: string;
  tool: string;
  source: Source;
  choices: Partial<Choices> | null;
}

/** The plan of a migration, as stored (its choices) and against the space as it is now. */
export async function migrationPlan(m: MigrationRow, lang: Locale) {
  const ctx = await planContext(m.space_id, m.user_id, m.tool, lang);
  return { ctx, plan: resolvePlan(m.source, m.choices ?? undefined, ctx) };
}

/** An error as the person reads it. */
const message = (err: unknown, lang: Locale) =>
  err instanceof HttpError ? tr(lang, err.message, err.params) : tr(lang, "Something went wrong");

// ---------------------------------------------------------------------------
// Reading the chosen projects through the tool's API

/** Reads the chosen projects (status "loading"), then saves them for the choices (status "ready"). */
export async function loadProjects(id: string, importer: Importer, credentials: Credentials, ids: string[], lang: Locale, log: FastifyBaseLogger) {
  const beat = setInterval(() => {
    query(`UPDATE migrations SET heartbeat_at = now() WHERE id = $1 AND status = 'loading'`, [id]).catch(() => {});
  }, 20_000);
  try {
    const source = await importer.api!.read(credentials, ids, lang);
    const total = source.projects.reduce((n, p) => n + p.tasks.length, 0);
    if (total > MAX_MIGRATION_TASKS) throw new HttpError(400, "At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
    await query(
      `UPDATE migrations SET status = 'ready', source = $2, choices = NULL, total = $3, error = NULL, heartbeat_at = NULL, updated_at = now()
       WHERE id = $1 AND status = 'loading'`,
      [id, JSON.stringify(source), total]
    );
    log.info({ migrationId: id, tool: importer.id, projects: source.projects.length, tasks: total }, "Migration: projects read");
  } catch (err) {
    log.warn({ migrationId: id, tool: importer.id, err: err instanceof HttpError ? err.message : String(err) }, "Migration: reading the projects failed");
    await query(
      `UPDATE migrations SET status = 'failed', error = $2, heartbeat_at = NULL, updated_at = now() WHERE id = $1 AND status = 'loading'`,
      [id, message(err, lang)]
    );
  } finally {
    clearInterval(beat);
  }
}

// ---------------------------------------------------------------------------
// The import

interface Run {
  id: string;
  /** When the migration was made: what it imported before a resume is known by it. */
  since: Date;
  spaceId: string;
  userId: string;
  tool: string;
  lang: Locale;
  importer: Importer;
  credentials: Credentials | null;
  personal: boolean;
  /** Person of the tool → member. */
  people: Map<string, string>;
  /** Person of the tool → their name. */
  names: Map<string, string>;
  labels: Map<string, string>;
  counts: { done: number; created: number; skipped: number; failed: number };
  report: { project: string; task: string; message: string }[];
}

/** Writes the progress; says whether the run must stop (cancelled). */
async function progress(run: Run): Promise<boolean> {
  const r = await one(
    `UPDATE migrations SET done = $2, created = $3, skipped = $4, failed = $5, report = $6, heartbeat_at = now(), updated_at = now()
     WHERE id = $1 RETURNING status`,
    [run.id, run.counts.done, run.counts.created, run.counts.skipped, run.counts.failed, JSON.stringify(run.report)]
  );
  return r?.status !== "running";
}

function note(run: Run, project: string, task: string, err: unknown) {
  run.counts.failed++;
  if (run.report.length < MAX_REPORT) run.report.push({ project, task, message: message(err, run.lang) });
}

/**
 * Imports a migration whose status was just set to "running" (see claimMigration). Never throws: a failure is
 * written in the migration.
 */
export async function runMigration(id: string, importer: Importer, credentials: Credentials | null, lang: Locale, log: FastifyBaseLogger) {
  const m = await one(`SELECT id, space_id, user_id, tool, source, choices, created_at FROM migrations WHERE id = $1`, [id]);
  if (!m) return;
  try {
    const { ctx, plan } = await migrationPlan(m as MigrationRow, lang);
    const source = arranged(m.source as Source, m.choices ?? undefined);
    const run: Run = {
      id, since: m.created_at, spaceId: m.space_id, userId: m.user_id, tool: m.tool, lang, importer, credentials, personal: ctx.personal,
      people: new Map(plan.people.filter((p) => p.match !== "none").map((p) => [p.id, p.match])),
      names: new Map(source.people.map((p) => [p.id, p.name])),
      labels: new Map(), counts: { done: 0, created: 0, skipped: 0, failed: 0 }, report: [],
    };
    await query(`UPDATE migrations SET total = $2, done = 0, created = 0, skipped = 0, failed = 0, report = '[]' WHERE id = $1`, [id, plan.total]);
    log.info({ migrationId: id, tool: m.tool, spaceId: m.space_id, tasks: plan.total }, "Migration started");
    let stopped = false;
    for (const p of plan.projects.filter((x) => x.include)) {
      stopped = await importProject(run, p, source.projects.find((x) => x.id === p.id)!);
      if (stopped) break;
    }
    if (!stopped) await linkTasks(run, plan.projects.filter((x) => x.include).flatMap((p) => source.projects.find((x) => x.id === p.id)!.tasks));
    await progress(run);
    await query(
      `UPDATE migrations SET status = CASE WHEN status = 'running' THEN 'done' ELSE status END, heartbeat_at = NULL, finished_at = now(), updated_at = now()
       WHERE id = $1`,
      [id]
    );
    log.info({ migrationId: id, ...run.counts, stopped }, "Migration finished");
  } catch (err) {
    log.error({ migrationId: id, err: err instanceof HttpError ? err.message : err }, "Migration failed");
    await query(
      `UPDATE migrations SET status = 'failed', error = $2, heartbeat_at = NULL, updated_at = now() WHERE id = $1`,
      [id, message(err, lang)]
    ).catch(() => {});
  }
  // The space's open pages reload once, at the end.
  notifySpace(m.space_id, { type: "task.updated" });
}

interface Target {
  pipeId: string;
  column: Column;
  type: TaskType;
  /** Source field id → field id of the task type. */
  fieldIds: Map<string, string>;
  /** The sprint it goes to; `sprintName`: its sprint in the tool, when the pipe does not work in sprints. */
  sprintId: string | null;
  sprintName: string | null;
}

/** Imports the tasks of one project; true when the run was cancelled. */
async function importProject(run: Run, p: ResolvedProject, project: SourceProject): Promise<boolean> {
  const pipe = await ensurePipe(run, p);
  const type = taskTypeById(pipe.taskType)!;
  const types = new Map([...pipe.types].map(([name, id]) => [name, taskTypeById(id) ?? type]));
  const sprints = pipeTypeById(pipe.kind)!.sprints ? await ensureSprints(run, project, pipe.id) : null;
  const sprintNames = new Map((project.sprints ?? []).map((s) => [s.id, s.name]));
  const columns = new Map(p.columns.map((c) => [norm(c.status), c.column]));
  const kindColumns = pipeTypeById(pipe.kind)!.columns;
  const fieldIds = p.mirror ? mirrorFieldIds(p) : new Map(p.fields.filter((f) => f.target.startsWith("field:")).map((f) => [f.id, f.target.slice(6)]));
  const done = new Set(
    (await query(
      `SELECT i.external_id FROM migration_ids i JOIN tasks t ON t.id = i.target_id
       WHERE i.space_id = $1 AND i.tool = $2 AND i.kind = 'task' AND i.external_id = ANY($3)`,
      [run.spaceId, run.tool, project.tasks.map((t) => t.id)]
    )).rows.map((r) => r.external_id as string)
  );
  let last = Date.now();
  for (const t of project.tasks) {
    if (done.has(t.id)) run.counts.skipped++;
    else {
      try {
        const column = kindColumns.find((c) => c.id === columns.get(norm(t.status))) ?? kindColumns[0];
        await importTask(run, p, t, {
          pipeId: pipe.id, column, type: types.get(norm(t.type)) ?? type, fieldIds,
          sprintId: (t.sprint && sprints?.get(t.sprint)) || null, sprintName: t.sprint && !sprints ? sprintNames.get(t.sprint) ?? null : null,
        });
        run.counts.created++;
      } catch (err) {
        note(run, p.name, t.title, err);
      }
    }
    run.counts.done++;
    if (run.counts.done % 25 === 0 || Date.now() - last > 2000) {
      last = Date.now();
      if (await progress(run)) return true;
    }
  }
  if (sprints?.size) await closeSprints(run, [...sprints.values()]);
  return false;
}

/**
 * The project's sprints in its pipe, by their id in the tool: those an earlier migration made, else new ones after
 * the pipe's own. A pipe has one sprint under way: another one waits as planned.
 */
async function ensureSprints(run: Run, project: SourceProject, pipeId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const key = (s: SourceSprint) => `${project.id}:${s.id}`;
  const sorted = [...(project.sprints ?? [])].sort((a, b) => (a.startsOn ?? "9999").localeCompare(b.startsOn ?? "9999"));
  if (!sorted.length) return out;
  await tx(async (client) => {
    const { rows } = await client.query(
      `SELECT i.external_id, s.id FROM migration_ids i JOIN sprints s ON s.id = i.target_id
       WHERE i.space_id = $1 AND i.tool = $2 AND i.kind = 'sprint' AND s.pipe_id = $3`,
      [run.spaceId, run.tool, pipeId]
    );
    const known = new Map(rows.map((r) => [r.external_id as string, r.id as string]));
    const last = await one(
      `SELECT COALESCE(max(number), 0)::int AS n, max(ends_on)::text AS ends, COALESCE(bool_or(status = 'active'), false) AS active FROM sprints WHERE pipe_id = $1`,
      [pipeId], client
    );
    let number = last!.n as number;
    let active = last!.active as boolean;
    let end = (last!.ends as string | null)?.slice(0, 10) ?? null;
    for (const s of sorted) {
      const found = known.get(key(s));
      if (found) {
        out.set(s.id, found);
        continue;
      }
      // Without dates in the tool: two weeks, after the one before.
      const starts = s.startsOn ?? (end ? addDays(end, 1) : localDay(new Date(), config.timezone));
      const ends = s.endsOn && s.endsOn >= starts ? s.endsOn : addDays(starts, 13);
      const status = s.status === "active" && active ? "planned" : s.status;
      if (status === "active") active = true;
      if (!end || ends > end) end = ends;
      const row = await one(
        `INSERT INTO sprints (pipe_id, number, name, goal, starts_on, ends_on, status, created_by, started_at, started_by, closed_at, closed_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::text, $8,
           CASE WHEN $7 <> 'planned' THEN $5::date::timestamptz END, CASE WHEN $7 <> 'planned' THEN $8::uuid END,
           CASE WHEN $7 = 'closed' THEN $6::date + interval '1 day' END, CASE WHEN $7 = 'closed' THEN $8::uuid END) RETURNING id`,
        [pipeId, ++number, s.name.slice(0, 120) || `Sprint ${number}`, s.goal.slice(0, 2000), starts, ends, status, run.userId],
        client
      );
      out.set(s.id, row!.id);
      await client.query(
        `INSERT INTO migration_ids (space_id, tool, kind, external_id, target_id) VALUES ($1, $2, 'sprint', $3, $4)
         ON CONFLICT (space_id, tool, kind, external_id) DO UPDATE SET target_id = EXCLUDED.target_id, created_at = now()`,
        [run.spaceId, run.tool, key(s), row!.id]
      );
    }
  });
  return out;
}

/**
 * The points of the sprints this migration made, from the tasks they got: what the velocity is learned from. The
 * tool's day-by-day history is not known, so their report has no burndown.
 */
async function closeSprints(run: Run, ids: string[]) {
  await query(
    `UPDATE sprints s SET committed_points = x.points,
       completed_points = CASE WHEN s.status = 'closed' THEN x.done_points END,
       report = CASE WHEN s.status = 'closed' THEN jsonb_build_object('committed', x.points, 'completed', x.done_points, 'done', x.done,
         'carried', x.open, 'carriedPoints', x.points - x.done_points, 'abandoned', x.abandoned, 'carriedTo', NULL, 'burndown', '[]'::jsonb) END
     FROM (
       SELECT sp.id, COALESCE(sum(t.points) FILTER (WHERE t.status <> 'abandoned'), 0)::int AS points,
         COALESCE(sum(t.points) FILTER (WHERE t.status = 'done'), 0)::int AS done_points,
         count(t.id) FILTER (WHERE t.status = 'done')::int AS done,
         count(t.id) FILTER (WHERE t.status NOT IN ('done', 'abandoned'))::int AS open,
         count(t.id) FILTER (WHERE t.status = 'abandoned')::int AS abandoned
       FROM sprints sp LEFT JOIN tasks t ON t.sprint_id = sp.id WHERE sp.id = ANY($1::uuid[]) GROUP BY sp.id
     ) x
     WHERE s.id = x.id AND s.status <> 'planned'
       AND EXISTS (SELECT 1 FROM migration_ids i WHERE i.kind = 'sprint' AND i.space_id = $2 AND i.target_id = s.id AND i.created_at >= $3)`,
    [ids, run.spaceId, run.since]
  );
}

/**
 * The links between tasks, once all are there: also with tasks of an earlier migration. Only links with a task this
 * migration imported are made, so that one removed here since does not come back.
 */
async function linkTasks(run: Run, tasks: SourceTask[]) {
  const linked = tasks.filter((t) => t.waitsFor?.length || t.blocks?.length || t.related?.length);
  if (!linked.length) return;
  const ids = [...new Set(linked.flatMap((t) => [t.id, ...(t.waitsFor ?? []), ...(t.blocks ?? []), ...(t.related ?? [])]))];
  const { rows } = await query(
    `SELECT i.external_id, i.target_id, i.created_at >= $4 AS fresh FROM migration_ids i JOIN tasks t ON t.id = i.target_id
     WHERE i.space_id = $1 AND i.tool = $2 AND i.kind = 'task' AND i.external_id = ANY($3)`,
    [run.spaceId, run.tool, ids, run.since]
  );
  const known = new Map(rows.map((r) => [r.external_id as string, { id: r.target_id as string, fresh: r.fresh as boolean }]));
  const pairs = (from: string, others: string[] | undefined) => (others ?? []).flatMap((o) => {
    const a = known.get(from);
    const b = known.get(o);
    return a && b && a.id !== b.id && (a.fresh || b.fresh) ? [[a.id, b.id]] : [];
  });
  let last = Date.now();
  const each = async (list: string[][], link: (a: string, b: string) => Promise<unknown>) => {
    for (const [a, b] of list) {
      // A loop, or more links than a task takes: this one is left out.
      await link(a, b).catch((err) => {
        if (!(err instanceof HttpError)) throw err;
      });
      if (Date.now() - last > 2000) {
        last = Date.now();
        await progress(run);
      }
    }
  };
  for (const t of linked) {
    const waits = [...pairs(t.id, t.waitsFor), ...pairs(t.id, t.blocks).map(([a, b]) => [b, a])];
    await each(waits, (a, b) => tx((client) => addDependency(client, a, b, run.userId)));
    await each(pairs(t.id, t.related), (a, b) => tx(async (client) => {
      const n = await one(`SELECT count(*)::int AS n FROM task_relations WHERE $1 IN (a_id, b_id)`, [b], client);
      if (n!.n < MAX_RELATED) await addRelation(client, a, b, run.userId);
    }));
  }
}

/** The pipe a project goes to: the existing one chosen, else a new one (and its copied model). */
async function ensurePipe(run: Run, p: ResolvedProject): Promise<{ id: string; kind: string; taskType: string; types: Map<string, string> }> {
  const types = new Map(p.types.map((t) => [norm(t.type), t.taskType]));
  if (p.pipe !== "new") {
    const row = await one(`SELECT id, kind FROM pipes WHERE id = $1 AND space_id = $2 AND archived_at IS NULL`, [p.pipe, run.spaceId]);
    if (!row) throw new HttpError(400, "The pipe chosen for “{name}” no longer exists", { name: p.name });
    return { id: row.id, kind: row.kind, taskType: p.taskType, types };
  }
  // Resumed: the pipe this migration made goes on.
  const made = await one(
    `SELECT pi.id, pi.kind FROM migration_ids i JOIN pipes pi ON pi.id = i.target_id AND pi.archived_at IS NULL
     WHERE i.space_id = $1 AND i.tool = $2 AND i.kind = 'project' AND i.external_id = $3 AND i.created_at >= $4`,
    [run.spaceId, run.tool, p.id, run.since]
  );
  const madeType = made && pipeTypeById(made.kind);
  if (made && madeType && !p.mirror && made.kind === p.kind) return { id: made.id, kind: made.kind, taskType: p.taskType, types };
  if (made && madeType && p.mirror && madeType.taskTypes.length) {
    return { id: made.id, kind: made.kind, taskType: madeType.taskTypes[0], types: mirrorTypes(p.mirror.types, madeType.taskTypes) };
  }
  let kind = p.kind;
  let taskType = p.taskType;
  let taskTypes = types;
  if (p.mirror) {
    const models = await createModels(run, p, p.mirror);
    kind = models.kind;
    taskType = models.taskTypes[0];
    taskTypes = mirrorTypes(p.mirror.types, models.taskTypes);
  }
  const id = await tx(async (client) => {
    const row = await one(
      `INSERT INTO pipes (space_id, name, description, visibility, kind, created_by, position)
       VALUES ($1, $2, $3, 'private', $4, $5, (SELECT COALESCE(max(position), 0) + 1 FROM pipes WHERE space_id = $1)) RETURNING id`,
      [run.spaceId, p.pipeName, tr(run.lang, "Migrated from {tool}", { tool: run.importer.name }), kind, run.userId],
      client
    );
    await client.query(
      `INSERT INTO migration_ids (space_id, tool, kind, external_id, target_id) VALUES ($1, $2, 'project', $3, $4)
       ON CONFLICT (space_id, tool, kind, external_id) DO UPDATE SET target_id = EXCLUDED.target_id, created_at = now()`,
      [run.spaceId, run.tool, p.id, row!.id]
    );
    return row!.id as string;
  });
  return { id, kind, taskType, types: taskTypes };
}

/** The task type of a copied model each type of the tool has (made in the same order). */
const mirrorTypes = (types: string[], ids: string[]) => new Map(types.flatMap((t, i): [string, string][] => (ids[i] ? [[norm(t), ids[i]]] : [])));

/**
 * The private models copying a project: a task type per type of the tool (one when it has none), all with its fields,
 * and a pipe type with its columns, in sprints when the project is.
 */
async function createModels(run: Run, p: ResolvedProject, mirror: { columns: Column[]; fields: Field[]; types: string[] }) {
  const label = `${p.name} (${run.importer.name})`.slice(0, 60);
  const description = tr(run.lang, "Migrated from {tool}", { tool: run.importer.name });
  const labels = mirror.types.length ? mirror.types.map((t) => mirrorTypeLabel(t, p.name)) : [label];
  const taskDefs = labels.map((l) => validateTaskType({ label: l, icon: "check", visibility: "private", fields: mirror.fields, description }));
  const ids = await tx(async (client) => {
    const taskTypes: string[] = [];
    for (const def of taskDefs) {
      const tt = await one(
        `INSERT INTO custom_types (id, kind, definition, created_by) VALUES (gen_uuidv7()::text, 'task', $1, $2) RETURNING id`,
        [JSON.stringify(def), run.userId], client
      );
      taskTypes.push(tt!.id);
    }
    const pipeDef = validatePipeType(
      { label, icon: "pipe", visibility: "private", columns: mirror.columns, taskTypes, sprints: p.inSprints, description },
      run.userId, undefined, taskTypes
    );
    const pt = await one(
      `INSERT INTO custom_types (id, kind, definition, created_by) VALUES (gen_uuidv7()::text, 'pipe', $1, $2) RETURNING id`,
      [JSON.stringify(pipeDef), run.userId], client
    );
    return { kind: pt!.id as string, taskTypes };
  });
  await loadCustomTypes();
  return ids;
}

/** The label of this name in the space, made when missing. */
async function labelId(run: Run, client: Queryable, name: string): Promise<string> {
  const key = name.toLowerCase();
  const known = run.labels.get(key);
  if (known) return known;
  const row = await one(
    `INSERT INTO space_labels (space_id, name, color, created_by, position)
     VALUES ($1, $2, $3, $4, (SELECT COALESCE(max(position), 0) + 1 FROM space_labels WHERE space_id = $1))
     ON CONFLICT (space_id, lower(name)) DO UPDATE SET name = space_labels.name RETURNING id`,
    [run.spaceId, name, LABEL_COLOR, run.userId],
    client
  );
  run.labels.set(key, row!.id);
  return row!.id;
}

/** The field values a task keeps, and lines of its description for the others. */
function taskFields(run: Run, p: ResolvedProject, t: SourceTask, target: Target) {
  const values: Record<string, unknown> = {};
  const lines: string[] = [];
  const labels: string[] = [];
  const person = (name: string) => {
    const found = [...run.names].find(([, n]) => norm(n) === norm(name));
    return found ? run.people.get(found[0]) ?? null : null;
  };
  for (const f of p.fields) {
    const v = t.fields[f.id];
    if (v === undefined || v === "" || f.target === "ignore") continue;
    if (f.target === "label") {
      // A box that is ticked says its name.
      labels.push(...(Array.isArray(v) ? v : [v === true ? f.name : valueText(v)]));
      continue;
    }
    const id = f.target === "description" ? undefined : target.fieldIds.get(f.id);
    const field = id ? target.type.fields.find((x) => x.id === id) : undefined;
    if (field) {
      try {
        const raw = fieldValue(field, v, person);
        if (raw !== undefined) {
          const clean = cleanFieldValue(field, raw);
          if (clean !== null) values[field.id] = clean;
          continue;
        }
      } catch {
        // A value the field does not take is kept in the description.
      }
    }
    const text = valueText(v);
    if (text) lines.push(`**${f.name}:** ${text}`);
  }
  return { values, lines, labels };
}

/** The task's attachments: those the tool stores, downloaded; the others (or those that fail) as links. */
async function attachments(run: Run, t: SourceTask, field: string | undefined) {
  const files: (Download & { name: string })[] = [];
  const links: string[] = [];
  for (const a of t.attachments) {
    let file: Download | null = null;
    if (field && a.upload && run.credentials && run.importer.api?.download) {
      file = await run.importer.api.download(run.credentials, a, MAX_FILE_SIZE).catch(() => null);
    }
    if (file?.data.length) files.push({ ...file, name: a.name });
    else if (/^https?:\/\//i.test(a.url)) links.push(`- [${a.name.replace(/[[\]]/g, "")}](${markdownUrl(a.url)})`);
  }
  return { files, links };
}

const MAX_TIME_ENTRIES = 500;
const DAY_MINUTES = 1440;

/** The time tracked by people who are members here, one entry per person and day; the total of the rest is `noted`. */
function timeLogged(run: Run, t: SourceTask) {
  const days = new Map<string, { userId: string; date: string; minutes: number }>();
  let noted = 0;
  for (const e of t.time ?? []) {
    const userId = e.person && e.date ? run.people.get(e.person) : undefined;
    if (!userId) {
      noted += e.minutes;
      continue;
    }
    const key = `${userId} ${e.date}`;
    const day = days.get(key) ?? { userId, date: e.date!, minutes: 0 };
    // A day has 24 hours (a timer left running): what is past them is noted.
    const taken = Math.min(e.minutes, DAY_MINUTES - day.minutes);
    day.minutes += taken;
    noted += e.minutes - taken;
    days.set(key, day);
  }
  const all = [...days.values()];
  for (const e of all.slice(MAX_TIME_ENTRIES)) noted += e.minutes;
  return { entries: all.slice(0, MAX_TIME_ENTRIES), noted };
}

/** One task, in its own transaction, with what belongs to it. */
async function importTask(run: Run, p: ResolvedProject, t: SourceTask, target: Target) {
  const { values, lines, labels } = taskFields(run, p, t, target);
  const filesField = target.type.fields.find((f) => f.type === "files")?.id;
  const { files, links } = await attachments(run, t, filesField);
  if (target.sprintName) lines.push(`**Sprint:** ${target.sprintName}`);
  const assigneeId = run.personal || !t.assignee ? null : run.people.get(t.assignee) ?? null;
  if (!run.personal && t.assignee && !assigneeId) {
    lines.push(tr(run.lang, "Assigned to {name} in {tool}", { name: run.names.get(t.assignee) ?? "?", tool: run.importer.name }));
  }
  const { entries, noted } = timeLogged(run, t);
  if (noted) lines.push(tr(run.lang, "Time spent in {tool}: {time}", { tool: run.importer.name, time: workDuration(noted, run.lang) }));
  const due = parseDate(t.dueDate ?? "") ?? null;
  const over = ["done", "abandoned"].includes(target.column.status);
  const rule = due && !over ? t.repeats?.rule : null;
  if (t.repeats && !rule) lines.push(tr(run.lang, "Date in {tool}: {date}", { tool: run.importer.name, date: t.repeats.text.slice(0, 300) }));
  let description = t.description;
  if (lines.length) description += `${description ? "\n\n" : ""}${lines.join("\n")}`;
  if (links.length) description += `${description ? "\n\n" : ""}**${tr(run.lang, "Attachments")}**\n${links.join("\n")}`;
  let start = parseDate(t.startDate ?? "") ?? null;
  if (start && due && due < start) start = null;
  const points = t.points === null ? null : roundPoints(t.points) ?? null;
  const priority = t.priority && t.priority >= 1 && t.priority <= 4 ? t.priority : null;
  const estimate = t.estimateMinutes && t.estimateMinutes >= 1 ? Math.min(60_000, Math.round(t.estimateMinutes)) : null;
  const title = t.title.replace(/\s+/g, " ").trim().slice(0, 300) || tr(run.lang, "Untitled");

  await tx(async (client) => {
    const position = await nextPosition(client, run.spaceId, target.pipeId, target.column.id);
    const row = await one(
      `INSERT INTO tasks (title, description, space_id, pipe_id, status, stage, position, assignee_id, due_date, start_date, author_id, task_type, fields, points, priority, estimate_minutes, sprint_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17) RETURNING id`,
      [title, description.slice(0, 100_000), run.spaceId, target.pipeId, target.column.status, target.column.id, position, assigneeId, due, start,
        run.userId, target.type.id, JSON.stringify(values), points, priority, estimate, target.sprintId],
      client
    );
    const taskId = row!.id as string;
    if (due && rule) {
      const series = await one(
        `INSERT INTO task_recurrences (rule, mode, starts_on, next_on, created_by) VALUES ($1, 'after_done', $2, $3, $4) RETURNING id`,
        [JSON.stringify(rule), due, nextDate(rule, due, due), run.userId], client
      );
      await client.query(`UPDATE tasks SET recurrence_id = $2, occurrence_on = $3 WHERE id = $1`, [taskId, series!.id, due]);
    }
    for (const [i, item] of t.items.slice(0, MAX_ITEMS).entries()) {
      await client.query(
        `INSERT INTO task_items (task_id, text, done, position, done_by, done_at)
         VALUES ($1, $2, $3, $4, CASE WHEN $3 THEN $5::uuid END, CASE WHEN $3 THEN now() END)`,
        [taskId, item.text.slice(0, 500), item.done, i + 1, run.userId]
      );
    }
    for (const name of [...new Set([...t.labels, ...labels].map((l) => l.trim().slice(0, 60)).filter(Boolean))].slice(0, 20)) {
      await client.query(`INSERT INTO task_labels (task_id, label_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [taskId, await labelId(run, client, name)]);
    }
    for (const f of files) {
      await client.query(
        `INSERT INTO task_files (task_id, field, name, mime, size, content, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [taskId, filesField, f.name.slice(0, 255), f.mime, f.data.length, f.data, run.userId]
      );
    }
    for (const e of entries) {
      await client.query(`INSERT INTO task_time_entries (task_id, user_id, spent_on, minutes, note) VALUES ($1, $2, $3, $4, $5)`, [taskId, e.userId, e.date, e.minutes, run.importer.name]);
    }
    const s = snapshot((await getTaskRow(taskId, client))!);
    await recordEvent(client, taskId, run.userId, "created", null, s, null, { imported: run.tool, migration: run.id }, false);
    for (const c of t.comments) {
      const head = tr(run.lang, "{name} on {tool}, {date}:", { name: c.author, tool: run.importer.name, date: (c.date ?? "").slice(0, 10) || "?" });
      await recordEvent(client, taskId, run.userId, "comment", s, s, `${head}\n\n${c.text}`.slice(0, 20_000), null, false);
    }
    await client.query(
      `INSERT INTO migration_ids (space_id, tool, kind, external_id, target_id) VALUES ($1, $2, 'task', $3, $4)
       ON CONFLICT (space_id, tool, kind, external_id) DO UPDATE SET target_id = EXCLUDED.target_id, created_at = now()`,
      [run.spaceId, run.tool, t.id, taskId]
    );
  });
}

/**
 * Takes a migration for a run (status "running"), unless one runs already: ready, failed, cancelled, finished, or
 * interrupted (its heartbeat stopped). Returns whether it was taken.
 */
export async function claimMigration(id: string, choices: Partial<Choices> | null): Promise<boolean> {
  const r = await one(
    `UPDATE migrations SET status = 'running', heartbeat_at = now(), error = NULL, finished_at = NULL, updated_at = now(),
       choices = COALESCE($2::jsonb, choices)
     WHERE id = $1 AND source IS NOT NULL
       AND (status IN ('ready', 'failed', 'cancelled', 'done') OR (status IN ('running', 'loading') AND heartbeat_at < now() - interval '${STALE}'))
     RETURNING id`,
    [id, choices ? JSON.stringify(choices) : null]
  );
  return Boolean(r);
}

/** Finished migrations are kept 30 days (their report), then forgotten; the tasks stay, and so do their ids. */
export async function cleanupMigrations(): Promise<number> {
  const r = await query(`DELETE FROM migrations WHERE COALESCE(finished_at, updated_at) < now() - interval '30 days' AND status <> 'running'`);
  return r.rowCount ?? 0;
}
