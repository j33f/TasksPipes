/** Parts of a task: dependencies, time logged by hand, sub-tasks, files. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { one, pool, query, tx, type Row } from "./db.js";
import { bad, forbidden, notFound } from "./errors.js";
import { assertEditable } from "./locks.js";
import { LIMITS, rateLimited } from "./rate-limit.js";
import { cleanDay, cleanMinutes, cleanNote, getEntry, presentEntry, timeEntries } from "./worklog.js";
import { addDependency, addRelation, dependenciesOf, removeRelation } from "./dependencies.js";
import { memberRole } from "./access.js";
import { MAX_FILE_SIZE, type Req, uuid, text, taskType, loadTaskFor, snapshot, recordEvent, taskTouched, MAX_ITEMS } from "./routes-shared.js";

export async function taskPartRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Dependencies between tasks (dependencies.ts) -----------------------------

  // Those who may edit a task choose what it waits for, among the tasks they can open.
  app.post("/tasks/:id/dependencies", rateLimited(LIMITS.dependencies), async function postTasksDependencies(req: Req) {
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
  app.delete("/tasks/:id/dependencies/:blockerId", rateLimited(LIMITS.dependencies), async function deleteTasksDependencies(req: Req) {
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
  app.post("/tasks/:id/relations", rateLimited(LIMITS.dependencies), async function postTasksRelations(req: Req) {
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
  app.delete("/tasks/:id/relations/:taskId", rateLimited(LIMITS.dependencies), async function deleteTasksRelations(req: Req) {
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

  app.get("/tasks/:id/time", async function getTasksTime(req: Req) {
    const { t } = await loadTaskFor(req.params.id, me(req));
    return timeEntries(t.id, me(req), await timeAdmin(t, me(req)));
  });

  // Those who edit the task log their own time on it.
  app.post("/tasks/:id/time", rateLimited(LIMITS.timeEntries), async function postTasksTime(req: Req) {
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
  app.patch("/time/:id", rateLimited(LIMITS.timeEntries), async function patchTime(req: Req) {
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
  app.delete("/time/:id", rateLimited(LIMITS.timeEntries), async function deleteTime(req: Req) {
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

  // ----- Sub-tasks (checklist) ---------------------------------------------

  app.post("/tasks/:id/items", async function postTasksItems(req: Req) {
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

  app.patch("/items/:id", async function patchItems(req: Req) {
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

  app.delete("/items/:id", async function deleteItems(req: Req) {
    const item = await one(`SELECT id, task_id FROM task_items WHERE id = $1`, [uuid(req.params.id, "Sub-task")]);
    if (!item) throw notFound("Sub-task not found");
    const { t } = await loadTaskFor(item.task_id, me(req), "editContent");
    await assertEditable(t.id, me(req));
    await query(`DELETE FROM task_items WHERE id = $1`, [item.id]);
    taskTouched(t, me(req));
    return { ok: true };
  });

  // ----- Files of "files" fields -------------------------------------------

  app.post("/tasks/:id/files", { bodyLimit: MAX_FILE_SIZE }, async function postTasksFiles(req: Req) {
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

  app.get("/files/:id", async function getFiles(req: Req, reply) {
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

  app.delete("/files/:id", async function deleteFiles(req: Req) {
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
}
