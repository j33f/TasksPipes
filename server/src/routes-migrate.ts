/**
 * Migration from other tools (migrate.ts), for a space's members: the tools offered, then a migration made from a
 * file or from the tool's API (its projects listed, then the chosen ones read), its choices and their plan, and the
 * import in the background with its progress. Each migration is its author's alone. The tool's credentials are only
 * passed on to the work they are given for; they are never stored nor logged.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { one, query, type Row } from "./db.js";
import { bad, forbidden, notFound, HttpError } from "./errors.js";
import { localeOf, localize, tr, type Locale } from "./i18n.js";
import { memberRole } from "./access.js";
import { LIMITS, rateLimited } from "./rate-limit.js";
import { type Req, uuid } from "./routes-shared.js";
import { IMPORTERS, importerById } from "./migrate-sources.js";
import type { Credentials, Importer } from "./migrate-http.js";
import { MAX_MIGRATION_TASKS, type Choices, type ProjectChoice } from "./migrate.js";
import { SHOWN_STATUS, STALE, claimMigration, kindsFor, loadProjects, migrationPlan, runMigration } from "./migrate-run.js";

/** Largest file a migration reads. */
const MAX_FILE = 25 * 1024 * 1024;
const MAX_PROJECTS = 50;

/** The credentials an importer asks for, as given (strings only, nothing else kept). */
function credentialsOf(importer: Importer, v: unknown): Credentials {
  const given = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const out: Credentials = {};
  for (const c of importer.api?.credentials ?? []) {
    const s = typeof given[c.id] === "string" ? (given[c.id] as string).trim() : "";
    if (!s && !c.optional) throw bad("{label} is required", { label: c.label });
    // (Microsoft's tokens are several thousand characters long.)
    if (s.length > 10_000) throw bad("{label} is too long", { label: c.label });
    out[c.id] = s;
  }
  return out;
}

/** Choices as sent, kept to their known keys and sizes (unknown ids are ignored when the plan is made). */
function cleanChoices(v: unknown): Choices {
  const b = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const str = (x: unknown, max = 200) => (typeof x === "string" ? x.slice(0, max) : undefined);
  const map = (x: unknown, max = 500) => {
    const out: Record<string, string> = {};
    if (x && typeof x === "object" && !Array.isArray(x)) {
      for (const [k, val] of Object.entries(x).slice(0, max)) if (typeof val === "string") out[k.slice(0, 300)] = val.slice(0, 200);
    }
    return out;
  };
  const projects: ProjectChoice[] = (Array.isArray(b.projects) ? b.projects : []).slice(0, MAX_PROJECTS).flatMap((p) => {
    if (!p || typeof p !== "object" || typeof (p as Row).id !== "string") return [];
    const o = p as Row;
    return [{
      id: o.id.slice(0, 300), include: o.include !== false, pipe: str(o.pipe), name: str(o.name, 120), kind: str(o.kind), columnsFrom: str(o.columnsFrom),
      columns: map(o.columns), taskType: str(o.taskType), types: map(o.types), fields: map(o.fields) as ProjectChoice["fields"],
    }];
  });
  return { projects, people: map(b.people, 2000) };
}

/** A migration as its author sees it: where it stands, and its plan once its projects are read. */
async function present(m: Row, lang: Locale) {
  const base = {
    id: m.id,
    spaceId: m.space_id,
    tool: m.tool,
    toolLabel: importerById(m.tool)?.name ?? m.tool,
    via: m.via,
    fileName: m.file_name,
    status: m.shown_status ?? m.status,
    projects: m.projects,
    total: m.total,
    done: m.done,
    created: m.created,
    skipped: m.skipped,
    failed: m.failed,
    report: (m.report ?? []).slice(0, 200),
    error: m.error,
    createdAt: m.created_at,
    finishedAt: m.finished_at,
  };
  if (!m.source) return { ...base, plan: null };
  const { ctx, plan } = await migrationPlan(m as never, lang);
  return {
    ...base,
    // The copied models' details stay on the server: the page shows columns and fields from the plan.
    plan: { ...plan, projects: plan.projects.map(({ mirror, ...p }) => ({ ...p, mirror: Boolean(mirror) })) },
    members: ctx.members,
    pipes: ctx.pipes,
    personal: ctx.personal,
    kinds: kindsFor(ctx).map((t) => ({ id: t.id, label: localize(lang, t.label) })),
  };
}

const SELECT = `SELECT *, ${SHOWN_STATUS} AS shown_status FROM migrations`;
const busy = (m: Row) => m.shown_status === "running" || m.shown_status === "loading";

export async function migrationRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  /** A migration of one's own, in a space one is still a member of. */
  async function loadMigration(req: Req) {
    const m = await one(`${SELECT} WHERE id = $1 AND user_id = $2`, [uuid(req.params.id, "Migration"), me(req)]);
    if (!m) throw notFound("Migration not found");
    if (!(await memberRole(m.space_id, me(req)))) throw forbidden();
    return m;
  }

  // The tools one can migrate from, and what each needs.
  app.get("/migrations/tools", async function getMigrationTools(req) {
    const lang = localeOf(req);
    const signIn = (i: Importer) => (i.api?.signIn?.ready() ? i.api.signIn : null);
    return IMPORTERS.map((i) => ({
      id: i.id,
      label: i.name,
      file: i.file ? { extensions: i.file.extensions, help: tr(lang, i.file.help) } : null,
      api: i.api ? { help: tr(lang, signIn(i)?.help ?? i.api.help), signIn: signIn(i) && { path: signIn(i)!.path, label: tr(lang, signIn(i)!.label) }, credentials: i.api.credentials.map((c) => ({ id: c.id, label: tr(lang, c.label), secret: c.secret, optional: Boolean(c.optional) })) } : null,
    }));
  });

  // One's migrations into a space, latest first.
  app.get("/spaces/:id/migrations", async function getSpaceMigrations(req: Req) {
    const spaceId = uuid(req.params.id, "Space");
    if (!(await memberRole(spaceId, me(req)))) throw forbidden();
    const { rows } = await query(
      `SELECT id, tool, via, file_name, total, done, created, skipped, failed, error, created_at, finished_at, ${SHOWN_STATUS} AS status
       FROM migrations WHERE space_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 20`,
      [spaceId, me(req)]
    );
    return rows.map((m) => ({
      id: m.id, tool: m.tool, toolLabel: importerById(m.tool)?.name ?? m.tool, via: m.via, fileName: m.file_name, status: m.status,
      total: m.total, done: m.done, created: m.created, skipped: m.skipped, failed: m.failed, error: m.error, createdAt: m.created_at, finishedAt: m.finished_at,
    }));
  });

  // A new migration: a file read at once, or the projects the tool's API offers.
  app.post("/spaces/:id/migrations", { bodyLimit: Math.ceil(MAX_FILE * 1.4) + 4096, ...rateLimited(LIMITS.migrationCreate) }, async function postSpaceMigrations(req: Req) {
    const uid = me(req);
    const lang = localeOf(req);
    const spaceId = uuid(req.params.id, "Space");
    if (!(await memberRole(spaceId, uid))) throw forbidden("Only the space's members can migrate tasks into it");
    const importer = importerById(req.body?.tool);
    if (!importer) throw bad("Unknown tool");
    const file = req.body?.file;
    if (file && typeof file === "object") {
      if (!importer.file) throw bad("{tool} is migrated through its API", { tool: importer.name });
      const name = typeof file.name === "string" ? file.name.slice(0, 255) : "";
      if (!importer.file.extensions.some((e) => name.toLowerCase().endsWith(e))) throw bad("Choose a file: {types}", { types: importer.file.extensions.join(", ") });
      const buf = Buffer.from(typeof file.content === "string" ? file.content : "", "base64");
      if (!buf.length) throw bad("Choose a file");
      if (buf.length > MAX_FILE) throw bad("File too large");
      const source = importer.file.read(buf, name, lang);
      const total = source.projects.reduce((n, p) => n + p.tasks.length, 0);
      if (total > MAX_MIGRATION_TASKS) throw bad("At most {n} tasks can be migrated at once", { n: MAX_MIGRATION_TASKS });
      const row = await one(
        `INSERT INTO migrations (space_id, user_id, tool, via, file_name, status, source, total) VALUES ($1, $2, $3, 'file', $4, 'ready', $5, $6) RETURNING id`,
        [spaceId, uid, importer.id, name, JSON.stringify(source), total]
      );
      req.log.info({ migrationId: row!.id, tool: importer.id, spaceId, tasks: total }, "Migration: file read");
      return present((await one(`${SELECT} WHERE id = $1`, [row!.id]))!, lang);
    }
    if (!importer.api) throw bad("{tool} is migrated from an export file", { tool: importer.name });
    const projects = await importer.api.projects(credentialsOf(importer, req.body?.credentials), lang);
    if (!projects.length) throw bad("{tool} shows no project to this account", { tool: importer.name });
    const row = await one(
      `INSERT INTO migrations (space_id, user_id, tool, via, status, projects) VALUES ($1, $2, $3, 'api', 'choosing', $4) RETURNING id`,
      [spaceId, uid, importer.id, JSON.stringify(projects.slice(0, 500))]
    );
    return present((await one(`${SELECT} WHERE id = $1`, [row!.id]))!, lang);
  });

  app.get("/migrations/:id", async function getMigration(req: Req) {
    return present(await loadMigration(req), localeOf(req));
  });

  // Through the API: the chosen projects are read in the background (credentials given again: never stored).
  app.post("/migrations/:id/load", rateLimited(LIMITS.migrationStart), async function postMigrationLoad(req: Req) {
    const m = await loadMigration(req);
    const importer = importerById(m.tool);
    if (!importer?.api || m.via !== "api") throw bad("This migration reads a file");
    if (busy(m)) throw new HttpError(409, "This migration is already running");
    const offered = new Set((m.projects as { id: string }[]).map((p) => p.id));
    const ids = (Array.isArray(req.body?.projects) ? req.body.projects : []).filter((x: unknown): x is string => typeof x === "string" && offered.has(x)).slice(0, MAX_PROJECTS);
    if (!ids.length) throw bad("Choose at least one project");
    const credentials = credentialsOf(importer, req.body?.credentials);
    const r = await one(
      `UPDATE migrations SET status = 'loading', heartbeat_at = now(), error = NULL, updated_at = now() WHERE id = $1
         AND (status NOT IN ('running', 'loading') OR heartbeat_at < now() - interval '${STALE}') RETURNING id`,
      [m.id]
    );
    if (!r) throw new HttpError(409, "This migration is already running");
    void loadProjects(m.id, importer, credentials, ids, localeOf(req), req.log);
    return { ok: true };
  });

  // The choices made so far, saved, and the plan they give.
  app.post("/migrations/:id/plan", rateLimited(LIMITS.migrationPlan), async function postMigrationPlan(req: Req) {
    const m = await loadMigration(req);
    if (!m.source) throw bad("The projects have not been read yet");
    if (busy(m)) throw new HttpError(409, "This migration is already running");
    const choices = cleanChoices(req.body?.choices);
    await query(`UPDATE migrations SET choices = $2, updated_at = now() WHERE id = $1`, [m.id, JSON.stringify(choices)]);
    return present({ ...m, choices }, localeOf(req));
  });

  // The import, in the background; also to resume one that failed, was cancelled or interrupted.
  app.post("/migrations/:id/start", rateLimited(LIMITS.migrationStart), async function postMigrationStart(req: Req) {
    const m = await loadMigration(req);
    const lang = localeOf(req);
    const importer = importerById(m.tool);
    if (!importer) throw bad("Unknown tool");
    if (!m.source) throw bad("The projects have not been read yet");
    const choices = req.body?.choices ? cleanChoices(req.body.choices) : null;
    const { plan } = await migrationPlan({ ...m, choices: choices ?? m.choices } as never, lang);
    if (!plan.total) throw bad("Choose at least one project");
    // Credentials, when given, download the attachments the tool stores (else they are linked).
    const credentials = importer.api && req.body?.credentials ? credentialsOf(importer, req.body.credentials) : null;
    if (!(await claimMigration(m.id, choices))) throw new HttpError(409, "This migration is already running");
    void runMigration(m.id, importer, credentials, lang, req.log);
    return { ok: true };
  });

  // Stops a running import after the task under way; what was imported stays.
  app.post("/migrations/:id/cancel", async function postMigrationCancel(req: Req) {
    const m = await loadMigration(req);
    await query(
      `UPDATE migrations SET status = 'cancelled', heartbeat_at = NULL, updated_at = now() WHERE id = $1 AND status IN ('running', 'loading', 'choosing', 'ready')`,
      [m.id]
    );
    return { ok: true };
  });

  // Forgets a migration (not what it imported, which a later migration still recognises).
  app.delete("/migrations/:id", async function deleteMigration(req: Req) {
    const m = await loadMigration(req);
    if (busy(m)) throw new HttpError(409, "This migration is already running: cancel it first");
    await query(`DELETE FROM migrations WHERE id = $1`, [m.id]);
    return { ok: true };
  });
}
