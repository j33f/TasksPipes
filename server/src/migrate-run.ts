/**
 * The import of a migration (migrate.ts), run in the background on the instance that started it: pipes (and the
 * models copying the tool's columns) first, then each task in its own transaction, with its sub-tasks, labels,
 * comments (their author and date kept in their text) and attachments (downloaded from the tool, within the file
 * size limit; otherwise listed as links). Each task imported is recorded (migration_ids): resuming, or migrating
 * the same project again, adds no duplicate. The tool's credentials live only in this run's memory.
 */
import type { FastifyBaseLogger } from "fastify";
import { loadCustomTypes, one, pool, query, tx, type Queryable } from "./db.js";
import { HttpError } from "./errors.js";
import { cleanFieldValue } from "./fields.js";
import { tr, type Locale } from "./i18n.js";
import { getTaskRow } from "./access.js";
import { notifySpace } from "./realtime.js";
import { roundPoints } from "./points.js";
import { norm, parseDate } from "./pipe-io.js";
import { allPipeTypes, pipeTypeById, taskTypeById, usableBy, type Column, type Field, type TaskType } from "./pipeTypes.js";
import { validatePipeType, validateTaskType } from "./designer.js";
import { MAX_FILE_SIZE, MAX_ITEMS, nextPosition, recordEvent, snapshot } from "./routes-shared.js";
import {
  fieldValue, mirrorFieldIds, resolvePlan, valueText,
  type Choices, type PlanContext, type ResolvedProject, type Source, type SourceProject, type SourceTask,
} from "./migrate.js";
import type { Credentials, Download, Importer } from "./migrate-sources.js";

/** A run that has not written its progress for this long stopped (the instance went down): it can be resumed. */
export const STALE = "2 minutes";
/** The status shown: a running import whose heartbeat stopped is "interrupted". */
export const SHOWN_STATUS = `CASE WHEN status IN ('loading', 'running') AND heartbeat_at < now() - interval '${STALE}' THEN 'interrupted' ELSE status END`;
/** Most tasks one migration imports. */
export const MAX_MIGRATION_TASKS = 50_000;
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
  const m = await one(`SELECT id, space_id, user_id, tool, source, choices FROM migrations WHERE id = $1`, [id]);
  if (!m) return;
  try {
    const { ctx, plan } = await migrationPlan(m as MigrationRow, lang);
    const source = m.source as Source;
    const run: Run = {
      id, spaceId: m.space_id, userId: m.user_id, tool: m.tool, lang, importer, credentials, personal: ctx.personal,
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
}

/** Imports the tasks of one project; true when the run was cancelled. */
async function importProject(run: Run, p: ResolvedProject, project: SourceProject): Promise<boolean> {
  const pipe = await ensurePipe(run, p);
  const type = taskTypeById(pipe.taskType)!;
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
        await importTask(run, p, t, { pipeId: pipe.id, column, type, fieldIds });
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
  return false;
}

/** The pipe a project goes to: the existing one chosen, else a new one (and its copied model). */
async function ensurePipe(run: Run, p: ResolvedProject): Promise<{ id: string; kind: string; taskType: string }> {
  if (p.pipe !== "new") {
    const row = await one(`SELECT id, kind FROM pipes WHERE id = $1 AND space_id = $2 AND archived_at IS NULL`, [p.pipe, run.spaceId]);
    if (!row) throw new HttpError(400, "The pipe chosen for “{name}” no longer exists", { name: p.name });
    return { id: row.id, kind: row.kind, taskType: p.taskType };
  }
  let kind = p.kind;
  let taskType = p.taskType;
  if (p.mirror) ({ kind, taskType } = await createModels(run, p, p.mirror));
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
  return { id, kind, taskType };
}

/** The private models copying a project: a task type with its fields, a pipe type with its columns. */
async function createModels(run: Run, p: ResolvedProject, mirror: { columns: Column[]; fields: Field[] }) {
  const label = `${p.name} (${run.importer.name})`.slice(0, 60);
  const description = tr(run.lang, "Migrated from {tool}", { tool: run.importer.name });
  const taskDef = validateTaskType({ label, icon: "check", visibility: "private", fields: mirror.fields, description });
  const ids = await tx(async (client) => {
    const tt = await one(
      `INSERT INTO custom_types (id, kind, definition, created_by) VALUES (gen_uuidv7()::text, 'task', $1, $2) RETURNING id`,
      [JSON.stringify(taskDef), run.userId], client
    );
    const pipeDef = validatePipeType(
      { label, icon: "pipe", visibility: "private", columns: mirror.columns, taskTypes: [tt!.id], description },
      run.userId, undefined, [tt!.id]
    );
    const pt = await one(
      `INSERT INTO custom_types (id, kind, definition, created_by) VALUES (gen_uuidv7()::text, 'pipe', $1, $2) RETURNING id`,
      [JSON.stringify(pipeDef), run.userId], client
    );
    return { kind: pt!.id as string, taskType: tt!.id as string };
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
  const person = (name: string) => {
    const found = [...run.names].find(([, n]) => norm(n) === norm(name));
    return found ? run.people.get(found[0]) ?? null : null;
  };
  for (const f of p.fields) {
    const v = t.fields[f.id];
    if (v === undefined || v === "" || f.target === "ignore") continue;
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
  return { values, lines };
}

/** The task's attachments: those the tool stores, downloaded; the others (or those that fail) as links. */
async function attachments(run: Run, p: ResolvedProject, t: SourceTask) {
  const files: (Download & { name: string })[] = [];
  const links: string[] = [];
  for (const a of t.attachments) {
    let file: Download | null = null;
    if (p.attachmentsField && a.upload && run.credentials && run.importer.api?.download) {
      file = await run.importer.api.download(run.credentials, a, MAX_FILE_SIZE).catch(() => null);
    }
    if (file?.data.length) files.push({ ...file, name: a.name });
    else if (/^https?:\/\//i.test(a.url)) links.push(`- [${a.name.replace(/[[\]]/g, "")}](${a.url.replace(/[()\s]/g, encodeURIComponent)})`);
  }
  return { files, links };
}

/** One task, in its own transaction, with what belongs to it. */
async function importTask(run: Run, p: ResolvedProject, t: SourceTask, target: Target) {
  const { values, lines } = taskFields(run, p, t, target);
  const { files, links } = await attachments(run, p, t);
  const assigneeId = run.personal || !t.assignee ? null : run.people.get(t.assignee) ?? null;
  if (!run.personal && t.assignee && !assigneeId) {
    lines.push(tr(run.lang, "Assigned to {name} in {tool}", { name: run.names.get(t.assignee) ?? "?", tool: run.importer.name }));
  }
  let description = t.description;
  if (lines.length) description += `${description ? "\n\n" : ""}${lines.join("\n")}`;
  if (links.length) description += `${description ? "\n\n" : ""}**${tr(run.lang, "Attachments")}**\n${links.join("\n")}`;
  const due = parseDate(t.dueDate ?? "") ?? null;
  let start = parseDate(t.startDate ?? "") ?? null;
  if (start && due && due < start) start = null;
  const points = t.points === null ? null : roundPoints(t.points) ?? null;
  const priority = t.priority && t.priority >= 1 && t.priority <= 4 ? t.priority : null;
  const title = t.title.replace(/\s+/g, " ").trim().slice(0, 300) || tr(run.lang, "Untitled");

  await tx(async (client) => {
    const position = await nextPosition(client, run.spaceId, target.pipeId, target.column.id);
    const row = await one(
      `INSERT INTO tasks (title, description, space_id, pipe_id, status, stage, position, assignee_id, due_date, start_date, author_id, task_type, fields, points, priority)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15) RETURNING id`,
      [title, description.slice(0, 100_000), run.spaceId, target.pipeId, target.column.status, target.column.id, position, assigneeId, due, start,
        run.userId, target.type.id, JSON.stringify(values), points, priority],
      client
    );
    const taskId = row!.id as string;
    for (const [i, item] of t.items.slice(0, MAX_ITEMS).entries()) {
      await client.query(
        `INSERT INTO task_items (task_id, text, done, position, done_by, done_at)
         VALUES ($1, $2, $3, $4, CASE WHEN $3 THEN $5::uuid END, CASE WHEN $3 THEN now() END)`,
        [taskId, item.text.slice(0, 500), item.done, i + 1, run.userId]
      );
    }
    for (const name of [...new Set(t.labels.map((l) => l.trim().slice(0, 60)).filter(Boolean))].slice(0, 20)) {
      await client.query(`INSERT INTO task_labels (task_id, label_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [taskId, await labelId(run, client, name)]);
    }
    for (const f of files) {
      await client.query(
        `INSERT INTO task_files (task_id, field, name, mime, size, content, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [taskId, p.attachmentsField, f.name.slice(0, 255), f.mime, f.data.length, f.data, run.userId]
      );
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
