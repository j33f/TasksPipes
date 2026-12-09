/** Designer: pipe and task types made by users. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { loadCustomTypes, one, query, syncStages, tx } from "../db.js";
import { bad, forbidden, notFound } from "../errors.js";
import { allPipeTypes, pipeTypeById, taskTypeById } from "../pipeTypes.js";
import { validatePipeType, validateTaskType } from "../designer.js";
import { exportModels, importModels } from "../models-io.js";
import { localeOf, localize } from "../i18n.js";
import { viaToken } from "../via.js";
import { LIMITS, rateLimited } from "../rate-limit.js";
import { pipeSprints, pipeVelocity, worksInSprints } from "../sprints.js";
import { pokerEnabled } from "../poker.js";
import { SPACE_NAME, TASK_SELECT, getTaskRow, memberRole } from "../access.js";
import { type Req, uuid, text, status, color, icon, pipeKind, getSpace, presentTask, presentPipe, PIPE_COUNTS, loadPipeFor, snapshot, recordEvent, assertKindAllowed, presentLink } from "./shared.js";

export async function designerRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Designer: pipe and task types made by users -----------------------

  app.get("/catalog/usage", rateLimited(LIMITS.catalogUsage), async function getCatalogUsage() {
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
  app.get("/catalog/export", async function getCatalogExport(req: Req, reply) {
    const ids = (v: unknown) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);
    const yaml = exportModels(ids(req.query.pipeTypes), ids(req.query.taskTypes), me(req), localeOf(req));
    return reply
      .type("application/yaml; charset=utf-8")
      .header("Content-Disposition", 'attachment; filename="taskspipes-models.yml"')
      .send(yaml);
  });

  // …and import a file as new private models, all or nothing.
  app.post("/catalog/import", async function postCatalogImport(req: Req) {
    const text = typeof req.body?.yaml === "string" ? req.body.yaml : "";
    if (!text.trim()) throw bad("Choose a model file");
    if (text.length > 512 * 1024) throw bad("This file is too large for a model file");
    const created = await tx((client) => importModels(client, text, me(req)));
    await loadCustomTypes();
    return { created };
  });

  app.post("/catalog/:kind", async function postCatalog(req: Req) {
    const kind = catalogKind(req.params.kind);
    const definition = kind === "pipe" ? validatePipeType(req.body, me(req)) : validateTaskType(req.body);
    const row = await one(
      `INSERT INTO custom_types (id, kind, definition, created_by) VALUES (gen_uuidv7()::text, $1, $2, $3) RETURNING id`,
      [kind, JSON.stringify(definition), me(req)]
    );
    await loadCustomTypes();
    return { id: row!.id };
  });

  app.put("/catalog/:kind/:id", async function putCatalog(req: Req) {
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

  app.delete("/catalog/:kind/:id", async function deleteCatalog(req: Req) {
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
  app.get("/sidebar", async function getSidebar(req) {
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

  app.put("/pipes/:id/pin", async function putPipesPin(req: Req) {
    const { p } = await loadPipeFor(req.params.id, me(req));
    await query(`INSERT INTO pipe_pins (user_id, pipe_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [me(req), p.id]);
    return { ok: true };
  });

  app.delete("/pipes/:id/pin", async function deletePipesPin(req: Req) {
    await query(`DELETE FROM pipe_pins WHERE user_id = $1 AND pipe_id = $2`, [me(req), uuid(req.params.id, "Pipe")]);
    return { ok: true };
  });

  app.post("/spaces/:id/pipes", async function postSpacesPipes(req: Req) {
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

  app.get("/pipes/:id", async function getPipes(req: Req) {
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
  app.get("/pipes/:id/dependencies", async function getPipesDependencies(req: Req) {
    const { p } = await loadPipeFor(req.params.id, me(req));
    const { rows } = await query(
      `SELECT d.task_id, d.blocker_id FROM task_dependencies d
       JOIN tasks a ON a.id = d.task_id JOIN tasks b ON b.id = d.blocker_id WHERE a.pipe_id = $1 AND b.pipe_id = $1`,
      [p.id]
    );
    return rows.map((r) => ({ taskId: r.task_id, waitsFor: r.blocker_id }));
  });
}
