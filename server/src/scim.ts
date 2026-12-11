/**
 * Provisioning over SCIM 2.0 (RFC 7643, 7644) by the company's identity provider (Okta, Entra ID, OneLogin,
 * JumpCloud…), at /scim/v2 with the bearer token of the settings (SCIM_TOKEN): off without one.
 *
 * - Users are the instance's accounts. One the provider creates is an e-mail account (no e-mail sent): it then signs
 *   in with the company sign-in (OIDC or SAML, which link it by its address) or by e-mailed links. userName is the
 *   address; an address already taken answers 409, and the provider finds that account with a filter instead.
 *   Deactivating (active false) or deleting a person disables the account here ('scim': sessions closed, tasks and
 *   history kept); active again lifts only that.
 * - Groups are team spaces, whose members the provider sets (as members; the first one is made admin when the team
 *   has none). Deleting a group deletes its team when it holds no task, and otherwise only stops managing it.
 *
 * Filters: `attr eq "value"` on userName, externalId, emails.value, displayName or id. No bulk, sort or ETags.
 */
import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { one, query, tx, type Queryable, type Row } from "./db.js";
import { HttpError } from "./errors.js";
import { ensurePersonalSpace } from "./auth.js";
import { closeUserConnections } from "./realtime.js";
import { LIMITS, enforceLimit } from "./rate-limit.js";
import { setting } from "./settings-store.js";

const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
const LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RESULTS = 200;

class ScimError extends HttpError {
  constructor(status: number, detail: string, public scimType?: string) {
    super(status, detail);
  }
}

export const scimEnabled = () => Boolean(setting<string>("scim.token"));
const base = () => `${config.appUrl}/scim/v2`;
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : undefined);

/** The bearer token, compared in constant time. */
function authorized(req: FastifyRequest) {
  const token = setting<string>("scim.token");
  const header = String(req.headers.authorization ?? "");
  const given = header.slice(0, 7).toLowerCase() === "bearer " ? header.slice(7).trim() : "";
  const a = crypto.createHash("sha256").update(token).digest();
  const b = crypto.createHash("sha256").update(given).digest();
  return Boolean(token && given) && crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Values

const str = (v: unknown, max = 320) => (typeof v === "string" ? v.trim().slice(0, max) : v == null ? null : String(v).trim().slice(0, max));
/** Entra sends booleans as "True"/"False". */
const bool = (v: unknown) => (typeof v === "boolean" ? v : String(v).toLowerCase() === "true");
const email = (v: unknown) => {
  const s = str(v)?.toLowerCase() ?? "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
};

interface UserInput { userName?: string | null; name?: string; externalId?: string | null; active?: boolean }

/** What a User resource (whole, or the attributes of a path-less PATCH) says. */
function userInput(b: Record<string, unknown>): UserInput {
  const out: UserInput = {};
  const emails = Array.isArray(b.emails) ? (b.emails as { value?: unknown; primary?: unknown }[]) : [];
  const primary = emails.find((e) => bool(e?.primary)) ?? emails[0];
  if ("userName" in b || primary) out.userName = email(b.userName) ?? email(primary?.value);
  const n = (b.name ?? {}) as Record<string, unknown>;
  const name = str(b.displayName, 200) || str(n.formatted, 200) || [str(n.givenName, 100), str(n.familyName, 100)].filter(Boolean).join(" ");
  if (name) out.name = name;
  if ("externalId" in b) out.externalId = str(b.externalId, 200);
  if ("active" in b) out.active = bool(b.active);
  return out;
}

const presentUser = (u: Row) => ({
  schemas: [USER],
  id: u.id,
  ...(u.scim_external_id ? { externalId: u.scim_external_id } : {}),
  userName: u.email ?? u.id,
  displayName: u.name,
  name: { formatted: u.name },
  emails: u.email ? [{ value: u.email, primary: true, type: "work" }] : [],
  active: !u.disabled_at,
  meta: { resourceType: "User", created: iso(u.created_at), location: `${base()}/Users/${u.id}` },
});

async function presentGroup(s: Row, db: Queryable = { query } as Queryable) {
  const { rows } = await db.query(
    `SELECT u.id, u.name FROM space_members m JOIN users u ON u.id = m.user_id WHERE m.space_id = $1 ORDER BY m.created_at`,
    [s.id]
  );
  return {
    schemas: [GROUP],
    id: s.id as string,
    ...(s.scim_external_id ? { externalId: s.scim_external_id } : {}),
    displayName: s.name,
    members: rows.map((m: Row) => ({ value: m.id, display: m.name, $ref: `${base()}/Users/${m.id}` })) as unknown[] | undefined,
    meta: { resourceType: "Group", created: iso(s.created_at), location: `${base()}/Groups/${s.id}` },
  };
}

/** `attr eq "value"` (the only filter providers send for provisioning). */
function parseFilter(filter: unknown, allowed: Record<string, string>): { column: string; value: string } | null {
  if (filter == null || filter === "") return null;
  const m = /^\s*([\w.]+)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(String(filter));
  const column = m ? allowed[m[1].toLowerCase()] : undefined;
  if (!m || !column) throw new ScimError(400, "Only filters like userName eq \"value\" are supported", "invalidFilter");
  return { column, value: m[2].replace(/\\(.)/g, "$1") };
}

const page = (q: Record<string, unknown>) => {
  const start = Math.max(1, Math.floor(Number(q.startIndex)) || 1);
  const asked = q.count === undefined ? 100 : Math.floor(Number(q.count));
  return { start, count: Math.min(MAX_RESULTS, Math.max(0, Number.isFinite(asked) ? asked : 100)) };
};

const list = (resources: unknown[], total: number, start: number) => ({
  schemas: [LIST], totalResults: total, startIndex: start, itemsPerPage: resources.length, Resources: resources,
});

// ---------------------------------------------------------------------------
// Users

const ACCOUNTS = `auth_kind IN ('outline', 'email', 'oidc')`;

async function userById(id: string, db?: Queryable) {
  const u = UUID.test(id) ? await one(`SELECT * FROM users WHERE id = $1 AND ${ACCOUNTS}`, [id], db) : null;
  if (!u) throw new ScimError(404, "User not found");
  return u;
}

/** Disables an account for the provider ('scim'); one disabled otherwise (an administrator) stays as it is. */
async function setActive(db: Queryable, u: Row, active: boolean) {
  if (active) {
    await db.query(`UPDATE users SET disabled_at = NULL, disabled_reason = NULL, disabled_by = NULL WHERE id = $1 AND disabled_reason = 'scim'`, [u.id]);
    return;
  }
  if (u.disabled_at) return;
  await db.query(`UPDATE users SET disabled_at = now(), disabled_reason = 'scim', disabled_by = NULL WHERE id = $1`, [u.id]);
  await db.query(`DELETE FROM sessions WHERE user_id = $1`, [u.id]);
  await db.query(`DELETE FROM login_tokens WHERE user_id = $1 AND used_at IS NULL`, [u.id]);
  closeUserConnections(u.id);
}

async function assertAddressFree(db: Queryable, address: string, except: string | null) {
  const taken = await one(`SELECT id FROM users WHERE lower(email) = $1 AND ${ACCOUNTS} AND id IS DISTINCT FROM $2`, [address, except], db);
  if (taken) throw new ScimError(409, "A user with this userName already exists", "uniqueness");
}

/** Applies what the provider says to an account: name, external id, active; the address of e-mail accounts only. */
async function applyUser(db: Queryable, u: Row, input: UserInput) {
  if (input.userName && input.userName !== String(u.email ?? "").toLowerCase() && u.auth_kind === "email") {
    await assertAddressFree(db, input.userName, u.id);
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [u.id, input.userName]);
  }
  if (input.name) await db.query(`UPDATE users SET name = $2 WHERE id = $1`, [u.id, input.name]);
  if (input.externalId !== undefined) await db.query(`UPDATE users SET scim_external_id = $2 WHERE id = $1`, [u.id, input.externalId]);
  if (input.active !== undefined) await setActive(db, u, input.active);
}

// ---------------------------------------------------------------------------
// Groups (teams)

async function teamById(id: string, db?: Queryable) {
  const s = UUID.test(id) ? await one(`SELECT * FROM spaces WHERE id = $1 AND kind = 'team'`, [id], db) : null;
  if (!s) throw new ScimError(404, "Group not found");
  return s;
}

/** The accounts of the instance among the members given ({ value } or ids); others are ignored. */
async function knownUsers(db: Queryable, given: unknown[]): Promise<string[]> {
  const wanted = [...new Set(given.map((v) => String((v as { value?: unknown })?.value ?? v)).filter((v) => UUID.test(v)))];
  if (!wanted.length) return [];
  const { rows } = await db.query(`SELECT id FROM users WHERE id = ANY($1::uuid[]) AND ${ACCOUNTS}`, [wanted]);
  return rows.map((r: Row) => r.id);
}

/** Keeps a team with an admin: its earliest member, when none is left. */
async function ensureAdmin(db: Queryable, teamId: string) {
  await db.query(
    `UPDATE space_members SET role = 'admin' WHERE space_id = $1 AND user_id = (
       SELECT user_id FROM space_members WHERE space_id = $1 ORDER BY created_at, user_id LIMIT 1)
     AND NOT EXISTS (SELECT 1 FROM space_members WHERE space_id = $1 AND role = 'admin')`,
    [teamId]
  );
}

async function addMembers(db: Queryable, teamId: string, ids: string[]) {
  for (const id of ids) {
    await db.query(`INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`, [teamId, id]);
  }
  await ensureAdmin(db, teamId);
}

async function removeMembers(db: Queryable, teamId: string, ids: string[] | "all") {
  if (ids === "all") await db.query(`DELETE FROM space_members WHERE space_id = $1`, [teamId]);
  else if (ids.length) await db.query(`DELETE FROM space_members WHERE space_id = $1 AND user_id = ANY($2::uuid[])`, [teamId, ids]);
  await ensureAdmin(db, teamId);
}

async function setMembers(db: Queryable, teamId: string, ids: string[]) {
  await db.query(`DELETE FROM space_members WHERE space_id = $1 AND NOT (user_id = ANY($2::uuid[]))`, [teamId, ids]);
  await addMembers(db, teamId, ids);
}

// ---------------------------------------------------------------------------
// PATCH (RFC 7644 §3.5.2): the operations providers send

interface Op { op: string; path: string; value?: unknown }

function operations(body: unknown): Op[] {
  const b = (body ?? {}) as { Operations?: unknown };
  if (!Array.isArray(b.Operations)) throw new ScimError(400, "A PatchOp with Operations is expected", "invalidSyntax");
  return (b.Operations as { op?: unknown; path?: unknown; value?: unknown }[]).map((o) => ({
    op: String(o?.op ?? "").toLowerCase(), path: String(o?.path ?? ""), value: o?.value,
  }));
}

/** What the operations set on a user: path-less ones carry attributes; simple paths name one. */
export function userPatch(ops: Op[]): UserInput {
  const out: UserInput = {};
  for (const o of ops) {
    if (o.op !== "replace" && o.op !== "add") continue;
    const path = o.path.toLowerCase();
    if (!path) Object.assign(out, userInput((o.value ?? {}) as Record<string, unknown>));
    else if (path === "active") out.active = bool(o.value);
    else if (path === "username" || path.startsWith("emails")) {
      out.userName = email(Array.isArray(o.value) ? (o.value[0] as { value?: unknown })?.value : o.value);
    } else if (path === "displayname" || path === "name.formatted") {
      const name = str(o.value, 200);
      if (name) out.name = name;
    } else if (path === "externalid") out.externalId = str(o.value, 200);
  }
  return out;
}

/** Applies the operations to a team. */
async function patchTeam(db: Queryable, teamId: string, ops: Op[]) {
  const rename = (v: unknown) => {
    const name = str(v, 120);
    return name ? db.query(`UPDATE spaces SET name = $2 WHERE id = $1`, [teamId, name]) : null;
  };
  for (const o of ops) {
    const path = o.path.toLowerCase();
    const values = Array.isArray(o.value) ? o.value : o.value != null ? [o.value] : [];
    // members[value eq "<id>"]: that member.
    const member = /^members\[value eq "([^"]+)"\]$/i.exec(o.path)?.[1];
    if (!path && o.value && typeof o.value === "object" && !Array.isArray(o.value)) {
      const v = o.value as Record<string, unknown>;
      if ("displayName" in v) await rename(v.displayName);
      if ("externalId" in v) await db.query(`UPDATE spaces SET scim_external_id = $2 WHERE id = $1`, [teamId, str(v.externalId, 200)]);
      if (Array.isArray(v.members)) {
        const ids = await knownUsers(db, v.members);
        await (o.op === "replace" ? setMembers(db, teamId, ids) : addMembers(db, teamId, ids));
      }
    } else if (path === "displayname" && o.op !== "remove") await rename(o.value);
    else if (path === "externalid") {
      await db.query(`UPDATE spaces SET scim_external_id = $2 WHERE id = $1`, [teamId, o.op === "remove" ? null : str(o.value, 200)]);
    } else if (member && o.op === "remove") await removeMembers(db, teamId, await knownUsers(db, [member]));
    else if (path === "members") {
      if (o.op === "add") await addMembers(db, teamId, await knownUsers(db, values));
      else if (o.op === "replace") await setMembers(db, teamId, await knownUsers(db, values));
      else if (o.op === "remove") await removeMembers(db, teamId, values.length ? await knownUsers(db, values) : "all");
    }
  }
}

// ---------------------------------------------------------------------------
// Routes

const send = (reply: FastifyReply, status: number, body: unknown) => reply.code(status).type("application/scim+json").send(body);

export async function scimRoutes(app: FastifyInstance) {
  app.addContentTypeParser("application/scim+json", { parseAs: "string", bodyLimit: 1024 * 1024 }, (_req, body, done) => {
    try {
      done(null, body ? JSON.parse(String(body)) : {});
    } catch {
      done(new ScimError(400, "Invalid JSON", "invalidSyntax"), undefined);
    }
  });

  app.addHook("onRequest", async (req) => {
    if (!scimEnabled()) throw new ScimError(404, "Not found");
    await enforceLimit(LIMITS.scim, req.ip);
    if (!authorized(req)) throw new ScimError(401, "Invalid or missing bearer token");
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, "SCIM request failed");
    return send(reply, status, {
      schemas: [ERROR], status: String(status), detail: status >= 500 ? "Internal error" : err.message,
      ...(err instanceof ScimError && err.scimType ? { scimType: err.scimType } : {}),
    });
  });

  app.get("/ServiceProviderConfig", async (_req, reply) => send(reply, 200, {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
    patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: MAX_RESULTS }, changePassword: { supported: false }, sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token", description: "The SCIM token of TasksPipes' settings", primary: true }],
  }));

  app.get("/ResourceTypes", async (_req, reply) => send(reply, 200, list([
    { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "User", name: "User", endpoint: "/Users", schema: USER },
    { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "Group", name: "Group", endpoint: "/Groups", schema: GROUP },
  ], 2, 1)));

  app.get("/Schemas", async (_req, reply) => send(reply, 200, list([
    { id: USER, name: "User", attributes: ["userName", "displayName", "name", "emails", "active", "externalId"].map((name) => ({ name })) },
    { id: GROUP, name: "Group", attributes: ["displayName", "members", "externalId"].map((name) => ({ name })) },
  ], 2, 1)));

  type Q = FastifyRequest<{ Querystring: Record<string, unknown>; Params: { id: string }; Body: Record<string, unknown> }>;

  // ----- Users

  app.get("/Users", async (req: Q, reply) => {
    const f = parseFilter(req.query.filter, { username: "lower(email)", "emails.value": "lower(email)", externalid: "scim_external_id", id: "id::text" });
    const { start, count } = page(req.query);
    const where = `${ACCOUNTS}${f ? ` AND ${f.column} = $1` : ""}`;
    const params = f ? [f.column === "lower(email)" ? f.value.toLowerCase() : f.value] : [];
    const total = (await one(`SELECT count(*)::int AS n FROM users WHERE ${where}`, params))!.n;
    const { rows } = await query(`SELECT * FROM users WHERE ${where} ORDER BY created_at, id OFFSET ${start - 1} LIMIT ${count}`, params);
    return send(reply, 200, list(rows.map(presentUser), total, start));
  });

  app.get("/Users/:id", async (req: Q, reply) => send(reply, 200, presentUser(await userById(req.params.id))));

  app.post("/Users", async (req: Q, reply) => {
    const input = userInput(req.body ?? {});
    if (!input.userName) throw new ScimError(400, "userName must be an e-mail address", "invalidValue");
    const created = await tx(async (db) => {
      await assertAddressFree(db, input.userName!, null);
      const u = await one(
        `INSERT INTO users (id, name, email, auth_kind, scim_external_id) VALUES (gen_uuidv7(), $1, $2, 'email', $3) RETURNING *`,
        [input.name || input.userName, input.userName, input.externalId ?? null],
        db
      );
      await ensurePersonalSpace(db, u!.id);
      if (input.active === false) await setActive(db, u!, false);
      return one(`SELECT * FROM users WHERE id = $1`, [u!.id], db);
    });
    req.log.info({ userId: created!.id }, "User provisioned over SCIM");
    return send(reply, 201, presentUser(created!));
  });

  app.put("/Users/:id", async (req: Q, reply) => {
    const u = await userById(req.params.id);
    await tx((db) => applyUser(db, u, { active: true, ...userInput(req.body ?? {}) }));
    return send(reply, 200, presentUser(await userById(u.id)));
  });

  app.patch("/Users/:id", async (req: Q, reply) => {
    const u = await userById(req.params.id);
    await tx((db) => applyUser(db, u, userPatch(operations(req.body))));
    return send(reply, 200, presentUser(await userById(u.id)));
  });

  app.delete("/Users/:id", async (req: Q, reply) => {
    const u = await userById(req.params.id);
    await tx((db) => setActive(db, u, false));
    req.log.info({ userId: u.id }, "User deprovisioned over SCIM");
    return reply.code(204).send();
  });

  // ----- Groups

  app.get("/Groups", async (req: Q, reply) => {
    const f = parseFilter(req.query.filter, { displayname: "name", externalid: "scim_external_id", id: "id::text" });
    const { start, count } = page(req.query);
    const where = `kind = 'team'${f ? ` AND ${f.column} = $1` : ""}`;
    const params = f ? [f.value] : [];
    const total = (await one(`SELECT count(*)::int AS n FROM spaces WHERE ${where}`, params))!.n;
    const { rows } = await query(`SELECT * FROM spaces WHERE ${where} ORDER BY created_at, id OFFSET ${start - 1} LIMIT ${count}`, params);
    const noMembers = String(req.query.excludedAttributes ?? "").toLowerCase().includes("members");
    const groups = await Promise.all(rows.map(async (s) => {
      const g = await presentGroup(s);
      if (noMembers) delete g.members;
      return g;
    }));
    return send(reply, 200, list(groups, total, start));
  });

  app.get("/Groups/:id", async (req: Q, reply) => send(reply, 200, await presentGroup(await teamById(req.params.id))));

  app.post("/Groups", async (req: Q, reply) => {
    const b = req.body ?? {};
    const name = str(b.displayName, 120);
    if (!name) throw new ScimError(400, "displayName is required", "invalidValue");
    const group = await tx(async (db) => {
      const s = await one(
        `INSERT INTO spaces (kind, name, description, scim_external_id, scim_managed) VALUES ('team', $1, '', $2, true) RETURNING *`,
        [name, str(b.externalId, 200)],
        db
      );
      await addMembers(db, s!.id, await knownUsers(db, Array.isArray(b.members) ? b.members : []));
      return presentGroup(s!, db);
    });
    req.log.info({ spaceId: group.id }, "Team provisioned over SCIM");
    return send(reply, 201, group);
  });

  app.put("/Groups/:id", async (req: Q, reply) => {
    const s = await teamById(req.params.id);
    const b = req.body ?? {};
    await tx(async (db) => {
      await db.query(
        `UPDATE spaces SET name = COALESCE($2, name), scim_external_id = COALESCE($3, scim_external_id), scim_managed = true WHERE id = $1`,
        [s.id, str(b.displayName, 120) || null, str(b.externalId, 200)]
      );
      if (Array.isArray(b.members)) await setMembers(db, s.id, await knownUsers(db, b.members));
    });
    return send(reply, 200, await presentGroup(await teamById(s.id)));
  });

  app.patch("/Groups/:id", async (req: Q, reply) => {
    const s = await teamById(req.params.id);
    const ops = operations(req.body);
    await tx(async (db) => {
      await db.query(`UPDATE spaces SET scim_managed = true WHERE id = $1`, [s.id]);
      await patchTeam(db, s.id, ops);
    });
    return send(reply, 200, await presentGroup(await teamById(s.id)));
  });

  app.delete("/Groups/:id", async (req: Q, reply) => {
    const s = await teamById(req.params.id);
    const tasks = (await one(`SELECT count(*)::int AS n FROM tasks WHERE space_id = $1`, [s.id]))!.n;
    // A team with work in it is kept: only the provider stops managing it.
    if (tasks) await query(`UPDATE spaces SET scim_managed = false, scim_external_id = NULL WHERE id = $1`, [s.id]);
    else await query(`DELETE FROM spaces WHERE id = $1`, [s.id]);
    req.log.info({ spaceId: s.id, kept: tasks > 0 }, "Team deprovisioned over SCIM");
    return reply.code(204).send();
  });
}
