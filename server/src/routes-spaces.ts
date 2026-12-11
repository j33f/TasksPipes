/** Spaces: the personal one and teams, their members. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { one, query, tx } from "./db.js";
import { bad, notFound } from "./errors.js";
import { SPACE_NAME, TASK_SELECT } from "./access.js";
import { spacePortfolio } from "./portfolio.js";
import { type Req, uuid, optUuid, text, color, icon, getSpace, presentTask, presentPipe, PIPE_COUNTS, ensureUser, assertSignedInOnce, requireTeamAdmin, assertAdminRemains } from "./routes-shared.js";

export async function spaceRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Spaces -------------------------------------------------------------

  app.get("/spaces", async function getSpaces(req) {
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

  app.post("/spaces", async function postSpaces(req: Req) {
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

  app.get("/spaces/:id", async function getSpaces2(req: Req) {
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

  // The overview of a space: its pipes' progress and its members' workload (members only).
  app.get<{ Params: { id: string }; Querystring: { pipes?: string; exclude?: string } }>("/spaces/:id/portfolio", async function getSpacesPortfolio(req) {
    const s = await getSpace(uuid(req.params.id, "Space"), me(req));
    if (!s?.my_role) throw notFound("Space not found");
    const ids = (v?: string) => (v ? String(v).split(",").slice(0, 200).map((x) => uuid(x.trim(), "Pipe")) : null);
    return spacePortfolio(s.id, { pipeIds: ids(req.query.pipes), exclude: ids(req.query.exclude) });
  });

  app.patch("/spaces/:id", async function patchSpaces(req: Req) {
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

  app.delete("/spaces/:id", async function deleteSpaces(req: Req) {
    const s = await requireTeamAdmin(req.params.id, me(req));
    const n = await one(`SELECT count(*) AS n FROM tasks WHERE space_id = $1`, [s.id]);
    if (n!.n > 0) throw bad("The team still holds tasks: move or send them before deleting it.");
    await query(`DELETE FROM spaces WHERE id = $1`, [s.id]);
    return { ok: true };
  });

  app.post("/spaces/:id/members", async function postSpacesMembers(req: Req) {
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

  app.patch("/spaces/:id/members/:userId", async function patchSpacesMembers(req: Req) {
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

  app.delete("/spaces/:id/members/:userId", async function deleteSpacesMembers(req: Req) {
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
}
