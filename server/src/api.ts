/**
 * The public API: personal access tokens, and /api/v1 — a documented, versioned subset of the app's API (OpenAPI at
 * /api/v1/openapi.json, Swagger UI at /api/v1/docs). A token acts with exactly the rights of its owner, through the
 * same routes and checks as the app; a read token only reads. Tokens are accepted on /api/v1 only.
 */
import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest, RouteOptions } from "fastify";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { config } from "./config.js";
import { one, query } from "./db.js";
import { HttpError, bad, forbidden, notFound } from "./errors.js";
import { LIMITS, enforceLimit, rateLimited } from "./rate-limit.js";
import { FIELD_TYPES, STATUSES } from "./pipeTypes.js";

export const V1 = "/api/v1";
const TOKEN = /^tp_[A-Za-z0-9_-]{43}$/;
export const MAX_TOKEN_DAYS = 366;
/** Agent tokens (MCP) live 90 days at most when they expire; any token may also never expire (days: null). */
export const MAX_AGENT_TOKEN_DAYS = 90;
/** What an agent token may do over MCP (mcp.ts); reading is always among them. */
export const MCP_SCOPES = [
  "tasks:read", "tasks:write", "comments:write", "time:write", "tasks:send", "pipes:write", "models:write", "tasks:delete",
] as const;
export type McpScope = (typeof MCP_SCOPES)[number];
/**
 * The MCP endpoint calls /api/v1 itself (app.inject) with the agent's token and this header: agent tokens are refused
 * on /api/v1 otherwise, so that the limits of mcp.ts (scopes, spaces, confidential tasks) cannot be bypassed.
 */
export const INTERNAL_HEADER = "x-taskspipes-internal";
export const INTERNAL_SECRET = crypto.randomBytes(32).toString("hex");
const hash = (v: string) => crypto.createHash("sha256").update(v).digest("hex");

export interface ApiToken {
  id: string;
  scope: "read" | "write";
  kind: "personal" | "agent";
  /** The name its owner gave it (an agent's, shown in the history). */
  name: string;
  /** Agent tokens: what they may do, and the only spaces they may reach (null: all their owner's). */
  scopes: McpScope[];
  spaceIds: string[] | null;
}

declare module "fastify" {
  interface FastifyRequest {
    /** The access token the request came with (public API), if any. */
    apiToken: ApiToken | null;
    /** A token was given but is unknown, expired, revoked, or its account disabled. */
    apiTokenRefused: boolean;
  }
}

/** An access token issued by OAuth (oauth.ts) for /mcp: it acts with the agent grant it belongs to. */
export const OAUTH_ACCESS_TOKEN = /^tpo_[A-Za-z0-9_-]{43}$/;

/**
 * The account and scope of a bearer token, or null. Last use is recorded at most once a minute. An OAuth access
 * token answers with its grant (an agent row of api_tokens), so that it has the same scopes, spaces and "via".
 */
export async function tokenUser(header: string | undefined) {
  const m = String(header ?? "").match(/^Bearer\s+(\S+)$/i);
  if (m && OAUTH_ACCESS_TOKEN.test(m[1])) {
    const row = await one(
      `UPDATE api_tokens t SET last_used_at = CASE WHEN t.last_used_at > now() - interval '1 minute' THEN t.last_used_at ELSE now() END
       FROM oauth_tokens o, users u
       WHERE o.token_hash = $1 AND o.kind = 'access' AND o.expires_at > now() AND t.id = o.grant_id
         AND t.revoked_at IS NULL AND t.kind = 'agent' AND u.id = t.user_id AND u.disabled_at IS NULL
       RETURNING t.id, t.scope, t.kind, t.name AS token_name, t.scopes, t.space_ids, u.id AS user_id, u.name, u.email, u.avatar_url, u.auth_kind, u.totp_secret IS NOT NULL AS totp, u.locale, u.theme`,
      [hash(m[1])]
    );
    return row ?? null;
  }
  if (!m || !TOKEN.test(m[1])) return m ? null : undefined;
  const row = await one(
    `UPDATE api_tokens t SET last_used_at = CASE WHEN t.last_used_at > now() - interval '1 minute' THEN t.last_used_at ELSE now() END
     FROM users u
     WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now())
       AND u.id = t.user_id AND u.disabled_at IS NULL
     RETURNING t.id, t.scope, t.kind, t.name AS token_name, t.scopes, t.space_ids, u.id AS user_id, u.name, u.email, u.avatar_url, u.auth_kind, u.totp_secret IS NOT NULL AS totp, u.locale, u.theme`,
    [hash(m[1])]
  );
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Documentation of the /api/v1 routes: those not listed here answer 404 there.

const uuid = { type: "string", format: "uuid" } as const;
const idParams = { type: "object", required: ["id"], properties: { id: uuid } } as const;
const object = (description: string, properties: Record<string, unknown> = {}) =>
  ({ description, type: "object", additionalProperties: true, properties }) as const;
const list = (description: string) => ({ description, type: "array", items: { type: "object", additionalProperties: true } }) as const;
const ok = object("Done", { ok: { type: "boolean" } });
const task = object("A task", {
  id: uuid, number: { type: "integer" }, title: { type: "string" }, description: { type: "string" },
  status: { type: "string" }, stage: { type: "string", nullable: true }, taskType: { type: "string" },
  fields: { type: "object", additionalProperties: true }, dueDate: { type: "string", format: "date", nullable: true },
});
const taskBody = {
  title: { type: "string", maxLength: 300 },
  description: { type: "string" },
  stage: { type: "string", description: "Column id of the pipe type" },
  dueDate: { type: "string", format: "date", nullable: true },
  startDate: { type: "string", format: "date", nullable: true, description: "When work is planned to start; not after the due date" },
  assigneeId: { ...uuid, nullable: true, description: "Owner, a member of a team space" },
  assigneeAgent: { type: "boolean", description: "Handed to its owner's AI agent (\"Toto (MCP)\"): only that person may set it, with an AI agent that works" },
  taskType: { type: "string" },
  fields: { type: "object", additionalProperties: true, description: "Values by field id of the task type" },
  priority: { type: "integer", minimum: 1, maximum: 4, nullable: true, description: "1 urgent, 2 high, 3 medium, 4 low; null for none" },
  points: { type: "integer", enum: [0, 1, 2, 3, 5, 8, 13, 21, 40, 100], nullable: true, description: "Complexity points; null for none" },
  labelIds: { type: "array", items: uuid, description: "Labels of the task's space (all of them: the others are taken off)" },
  estimateMinutes: { type: "integer", minimum: 1, maximum: 60000, nullable: true, description: "Estimate, in minutes; null for none" },
} as const;

const catalogKindParams = {
  type: "object", required: ["kind"],
  properties: { kind: { type: "string", enum: ["pipe-types", "task-types"], description: "pipe-types or task-types" } },
} as const;
/** A model's definition (see docs/MODELS.md): the pipe type's properties, or the task type's. */
const modelBody = {
  type: "object", required: ["label"],
  properties: {
    label: { type: "string", maxLength: 60 },
    group: { type: "string", maxLength: 40, description: "Category (\"Custom models\" by default)" },
    visibility: { type: "string", enum: ["private", "public"], description: "private (default): only its author may use it" },
    description: { type: "string", maxLength: 500 },
    icon: { type: "string", maxLength: 40, description: "An icon name or an emoji" },
    color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$", description: "Pipe types: the colour" },
    columns: {
      type: "array", maxItems: 15, description: "Pipe types: 2 to 15 columns, one at least in the done state",
      items: { type: "object", required: ["label", "status"], properties: {
        id: { type: "string", description: "Keep it to keep a column's tasks" }, label: { type: "string" },
        status: { type: "string", enum: STATUSES }, color: { type: "string" }, wipLimit: { type: "integer", minimum: 1, maximum: 999 },
      } },
    },
    taskTypes: { type: "array", maxItems: 40, items: { type: "string" }, description: "Pipe types: the ids of the task types its pipes offer" },
    templates: { type: "array", maxItems: 50, items: { type: "string" }, description: "Pipe types: starter tasks, offered when a pipe is made" },
    confidential: { type: "boolean", description: "Pipe types: its tasks never reach AI agents, webhooks or e-mails" },
    teamOnly: { type: "boolean", description: "Pipe types: only in team spaces (and confidential)" },
    timeReport: { type: "boolean" }, sprints: { type: "boolean" }, planningPoker: { type: "boolean" },
    fields: {
      type: "array", maxItems: 40, description: "Task types: its fields (an existing field keeps its id and type)",
      items: { type: "object", required: ["label", "type"], properties: {
        id: { type: "string" }, label: { type: "string" }, type: { type: "string", enum: FIELD_TYPES },
        options: { type: "array", items: { type: "string" }, description: "select and multiselect fields" }, hint: { type: "string" },
      } },
    },
  },
} as const;

interface Doc {
  tag: string;
  summary: string;
  params?: object;
  querystring?: object;
  body?: object;
  response: object;
}

export const V1_ROUTES: Record<string, Doc> = {
  "GET /me": { tag: "Account", summary: "The account of the token", response: object("Account, personal space and features") },
  "GET /users": { tag: "People", summary: "People one can see", response: list("People") },
  "GET /spaces": { tag: "Spaces", summary: "Spaces one can reach: personal spaces and teams", response: list("Spaces") },
  "GET /spaces/:id": { tag: "Spaces", summary: "A space, its members, pipes and incoming", params: idParams, response: object("Space") },
  "GET /spaces/:id/portfolio": {
    tag: "Spaces", summary: "The overview of a space one is a member of: each pipe's progress, and each person's open tasks week by week",
    params: idParams,
    querystring: { type: "object", properties: {
      pipes: { type: "string", description: "Comma-separated pipe ids of the space (default: all its pipes in use)" },
      exclude: { type: "string", description: "Comma-separated pipe ids to leave out (when pipes is not given)" },
    } },
    response: object("Pipes (all, chosen), stats of the chosen pipes, workload: weeks (Mondays) and people"),
  },
  "POST /spaces/:id/pipes": {
    tag: "Pipes", summary: "Create a pipe in a space one is a member of, of a pipe type (kind, see GET /catalog)", params: idParams,
    body: { type: "object", required: ["name"], properties: {
      name: { type: "string", maxLength: 120 },
      kind: { type: "string", description: "The id of a pipe type one may use (\"general\" by default)" },
      description: { type: "string" },
      visibility: { type: "string", enum: ["private", "open"], description: "private (default): its space's members; open: anyone (never for a confidential type)" },
      color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, icon: { type: "string", description: "An icon name or an emoji" },
      withTemplates: { type: "boolean", description: "Add the pipe type's starter tasks" },
    } },
    response: object("The new pipe", { id: uuid }),
  },
  "POST /pipes/:id/move": {
    tag: "Pipes",
    summary: "Move a pipe and all its tasks to a team one is a member of: one's own personal pipe (not the default one), or a pipe of a team one is an admin of",
    params: idParams,
    body: { type: "object", required: ["spaceId"], properties: { spaceId: { type: "string", format: "uuid", description: "The team to move it to" } } },
    response: object("Done, with how many tasks moved", { ok: { type: "boolean" }, tasks: { type: "integer" } }),
  },
  "GET /pipes/:id": { tag: "Pipes", summary: "A pipe and its tasks", params: idParams, response: object("Pipe with its tasks") },
  "GET /pipes/:id/sprints": { tag: "Sprints", summary: "The sprints of a pipe in sprints, latest first", params: idParams, response: list("Sprints") },
  "GET /pipes/:id/sprint-progress": {
    tag: "Sprints", summary: "A pipe's velocity, points done and to do at the end of each sprint, and the expected end", params: idParams,
    response: object("Velocity, progress and projection"),
  },
  "GET /sprints/:id/burndown": { tag: "Sprints", summary: "A sprint's burndown: remaining, ideal and scope per working day", params: idParams, response: list("Burndown points") },
  "GET /spaces/:id/labels": { tag: "Labels", summary: "The labels of a space", params: idParams, response: list("Labels") },
  "POST /spaces/:id/labels": {
    tag: "Labels", summary: "Create a label in a space one is a member of", params: idParams,
    body: { type: "object", required: ["name", "color"], properties: { name: { type: "string", maxLength: 40 }, color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" } } },
    response: object("The label", { id: uuid }),
  },
  "PATCH /labels/:id": {
    tag: "Labels", summary: "Rename, recolor or move a label", params: idParams,
    body: { type: "object", properties: { name: { type: "string", maxLength: 40 }, color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, position: { type: "number" } } },
    response: object("The label"),
  },
  "DELETE /labels/:id": { tag: "Labels", summary: "Delete a label (it is taken off its tasks)", params: idParams, response: ok },
  "GET /calendar": {
    tag: "Tasks", summary: "Tasks due in a period (62 days at most), in the pipes one sees",
    querystring: { type: "object", required: ["from", "to"], properties: {
      from: { type: "string", format: "date" }, to: { type: "string", format: "date" },
      scope: { type: "string", enum: ["mine", "all"], description: "One's own tasks (default), or all those one sees" },
      space: uuid, done: { type: "string", enum: ["0", "1"], description: "1 to include finished tasks" },
    } },
    response: object("Tasks, with canMove when one may change their due date", { truncated: { type: "boolean" } }),
  },
  "GET /me/tasks": { tag: "Tasks", summary: "Tasks one owns, still to do", response: list("Tasks") },
  "GET /search": {
    tag: "Tasks", summary: "Search the tasks one can see",
    querystring: { type: "object", required: ["q"], properties: {
      q: { type: "string" }, status: { type: "string", description: "A status, or \"open\"" }, owner: uuid, type: { type: "string" },
      label: { type: "string", description: "A label name" }, priority: { type: "integer", minimum: 0, maximum: 4, description: "0 for none" },
    } },
    response: list("Found tasks, best first"),
  },
  "POST /tasks": {
    tag: "Tasks", summary: "Create a task in a pipe (pipeId) or send it to a space's incoming (spaceId)",
    body: { type: "object", required: ["title"], properties: { ...taskBody, pipeId: uuid, spaceId: uuid, comment: { type: "string" },
      items: { type: "array", items: { type: "string" } } } },
    response: object("The new task", { id: uuid }),
  },
  "GET /tasks/:id": { tag: "Tasks", summary: "A task, with its history, sub-tasks and files", params: idParams, response: task },
  "PATCH /tasks/:id": {
    tag: "Tasks", summary: "Change a task", params: idParams,
    body: { type: "object", properties: taskBody }, response: task,
  },
  "DELETE /tasks/:id": { tag: "Tasks", summary: "Delete a task for good, with its history, sub-tasks, files and time (members of its space)", params: idParams, response: ok },
  "POST /tasks/:id/move": {
    tag: "Tasks", summary: "Move a task to a pipe of its space", params: idParams,
    body: { type: "object", required: ["pipeId"], properties: {
      pipeId: uuid, stage: { type: "string" }, taskType: { type: "string", description: "A task type the target pipe offers, to change it on the way" },
    } }, response: ok,
  },
  "POST /tasks/:id/send": {
    tag: "Tasks", summary: "Send a task to a space's incoming", params: idParams,
    body: { type: "object", required: ["spaceId"], properties: { spaceId: uuid, assigneeId: uuid, comment: { type: "string" } } }, response: ok,
  },
  "POST /tasks/:id/comments": {
    tag: "Tasks", summary: "Comment on a task", params: idParams,
    body: { type: "object", required: ["body"], properties: { body: { type: "string" } } }, response: ok,
  },
  "POST /tasks/:id/dependencies": {
    tag: "Tasks", summary: "Make a task wait for another one (blockerId), until it is done or abandoned", params: idParams,
    body: { type: "object", required: ["blockerId"], properties: { blockerId: uuid } },
    response: object("The tasks it waits for (blockedBy) and those waiting for it (blocks)"),
  },
  "DELETE /tasks/:id/dependencies/:blockerId": {
    tag: "Tasks", summary: "Stop a task waiting for another one",
    params: { type: "object", required: ["id", "blockerId"], properties: { id: uuid, blockerId: uuid } },
    response: object("The tasks it waits for (blockedBy) and those waiting for it (blocks)"),
  },
  "POST /tasks/:id/relations": {
    tag: "Tasks", summary: "Relate a task to another one (taskId), neither waiting for the other", params: idParams,
    body: { type: "object", required: ["taskId"], properties: { taskId: uuid } },
    response: object("The tasks it waits for (blockedBy), those waiting for it (blocks) and those related to it (related)"),
  },
  "DELETE /tasks/:id/relations/:taskId": {
    tag: "Tasks", summary: "Stop relating two tasks",
    params: { type: "object", required: ["id", "taskId"], properties: { id: uuid, taskId: uuid } },
    response: object("The tasks it waits for (blockedBy), those waiting for it (blocks) and those related to it (related)"),
  },
  "GET /tasks/:id/time": { tag: "Time", summary: "Time logged on a task", params: idParams, response: object("Entries and total", { totalMinutes: { type: "integer" } }) },
  "POST /tasks/:id/time": {
    tag: "Time", summary: "Log one's own time on a task (today, or a day of the last 90 days)", params: idParams,
    body: { type: "object", required: ["minutes"], properties: {
      minutes: { type: "integer", minimum: 1, maximum: 1440 }, spentOn: { type: "string", format: "date" }, note: { type: "string", maxLength: 500 },
    } },
    response: object("The entry", { id: uuid }),
  },
  "PATCH /time/:id": {
    tag: "Time", summary: "Change one's own time entry", params: idParams,
    body: { type: "object", properties: {
      minutes: { type: "integer", minimum: 1, maximum: 1440 }, spentOn: { type: "string", format: "date" }, note: { type: "string", maxLength: 500 },
    } },
    response: object("The entry"),
  },
  "DELETE /time/:id": { tag: "Time", summary: "Delete a time entry (one's own, or any as an admin of the task's team)", params: idParams, response: ok },
  "POST /tasks/:id/items": {
    tag: "Sub-tasks", summary: "Add a sub-task", params: idParams,
    body: { type: "object", required: ["text"], properties: { text: { type: "string", maxLength: 500 } } }, response: object("The sub-task", { id: uuid }),
  },
  "PATCH /items/:id": {
    tag: "Sub-tasks", summary: "Change or check a sub-task", params: idParams,
    body: { type: "object", properties: { text: { type: "string" }, done: { type: "boolean" } } }, response: ok,
  },
  "DELETE /items/:id": { tag: "Sub-tasks", summary: "Delete a sub-task", params: idParams, response: ok },
  "DELETE /files/:id": { tag: "Tasks", summary: "Delete a file of a task's files field", params: idParams, response: ok },
  "GET /catalog": {
    tag: "Models", summary: "The pipe types and task types (built-in and made with the designer), in the language of the request",
    response: object("Pipe types and task types", { pipeTypes: list("Pipe types"), taskTypes: list("Task types") }),
  },
  "POST /catalog/:kind": {
    tag: "Models", summary: "Create a model: a pipe type (pipe-types) or a task type (task-types), private unless made public",
    params: catalogKindParams, body: modelBody, response: object("The new model", { id: { type: "string" } }),
  },
  "PUT /catalog/:kind/:id": {
    tag: "Models", summary: "Replace a model one made (the whole definition; columns and fields keep their ids)",
    params: { type: "object", required: ["kind", "id"], properties: { ...catalogKindParams.properties, id: { type: "string" } } },
    body: modelBody, response: ok,
  },
  "DELETE /catalog/:kind/:id": {
    tag: "Models", summary: "Delete a model one made, once no pipe or task uses it",
    params: { type: "object", required: ["kind", "id"], properties: { ...catalogKindParams.properties, id: { type: "string" } } },
    response: ok,
  },
  // Webhooks, so that tools (n8n, scripts) can subscribe to a pipe's events themselves. Not listed: the list holds
  // the secrets of the others' webhooks, which a token must not read.
  "POST /pipes/:id/webhooks": {
    tag: "Webhooks", summary: "Send a pipe's events to an https address: signed with the secret returned (X-TasksPipes-Signature)", params: idParams,
    body: { type: "object", required: ["url", "events"], properties: {
      url: { type: "string" },
      events: { type: "array", items: { type: "string", enum: ["task.created", "task.moved", "task.assigned", "task.commented", "task.done", "sprint.started", "sprint.closed"] } },
      format: { type: "string", enum: ["json", "slack", "mattermost", "teams", "discord"], description: "json (default), or a chat's incoming webhook" },
    } },
    response: object("The webhook, with its secret"),
  },
  "DELETE /webhooks/:id": { tag: "Webhooks", summary: "Delete a webhook", params: idParams, response: ok },
};

/**
 * What an agent may do and where, as its owner chose (a new agent token, or an OAuth consent): reading always, the
 * other MCP scopes asked for, and either all the owner's spaces (spaceIds null) or some they can see.
 */
export async function agentChoice(userId: string, askedScopes: unknown, askedSpaces: unknown) {
  const asked = Array.isArray(askedScopes) ? askedScopes : [];
  const scopes: McpScope[] = MCP_SCOPES.filter((x) => x === "tasks:read" || asked.includes(x));
  const scope: "read" | "write" = scopes.length > 1 ? "write" : "read";
  let spaceIds: string[] | null = null;
  if (askedSpaces != null) {
    const ids = Array.isArray(askedSpaces) ? [...new Set(askedSpaces.map(String))] : [];
    if (!ids.length || ids.length > 100 || ids.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) throw bad("Choose the spaces the agent may reach");
    const { rows } = await query(`SELECT id FROM spaces WHERE id = ANY($1::uuid[]) AND space_visible($2, id)`, [ids, userId]);
    if (rows.length !== ids.length) throw bad("Choose the spaces the agent may reach");
    spaceIds = ids;
  }
  return { scopes, scope, spaceIds };
}

/**
 * Chat commands (chat-commands.ts) act for the person linked to the chat account through the app's own routes:
 * app.inject with the internal secret and this header, naming the person. Never accepted from outside the process.
 */
export const INTERNAL_USER_HEADER = "x-taskspipes-as-user";

/** A call made by the server itself (MCP endpoint, chat commands), not by a client. */
export function internalCall(req: FastifyRequest) {
  const h = req.headers[INTERNAL_HEADER];
  return typeof h === "string" && h.length === INTERNAL_SECRET.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(INTERNAL_SECRET));
}

const hidden: RouteOptions["handler"] = async () => {
  throw notFound("Not found");
};

/** The TasksPipes mark on the docs' dark top bar (docs/logo-dark.svg) and as their favicon (web/public/favicon.svg). */
const DOCS_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" width="196" height="32" viewBox="0 0 196 32"><rect width="32" height="32" rx="8" fill="#fff"/><rect x="7" y="8" width="5" height="16" rx="2" fill="#111319"/><rect x="14" y="8" width="5" height="11" rx="2" fill="#111319" opacity=".75"/><rect x="21" y="8" width="5" height="7" rx="2" fill="#111319" opacity=".5"/><text x="42" y="23" font-family="Inter, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-size="22" font-weight="600" fill="#fff">TasksPipes</text></svg>`;
const DOCS_FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#111319"/><rect x="7" y="8" width="5" height="16" rx="2" fill="#fff"/><rect x="14" y="8" width="5" height="11" rx="2" fill="#fff" opacity=".75"/><rect x="21" y="8" width="5" height="7" rx="2" fill="#fff" opacity=".5"/></svg>`;

/** Swagger first (it records the routes registered after it), then /api/v1, built from the app's own routes. */
export async function publicApi(app: FastifyInstance, apiRoutes: (app: FastifyInstance) => Promise<void>) {
  await app.register(swagger, {
    openapi: {
      info: {
        title: "TasksPipes API",
        version: config.version,
        description: "Every request acts with the rights of the token's owner. Create tokens in Settings › Access tokens.",
      },
      servers: [{ url: config.appUrl }],
      components: { securitySchemes: { token: { type: "http", scheme: "bearer", description: "A personal access token (tp_…)" } } },
      security: [{ token: [] }],
    },
    hideUntagged: true,
  });
  await app.register(swaggerUi, {
    routePrefix: `${V1}/docs`,
    logo: { type: "image/svg+xml", content: DOCS_LOGO, href: config.appUrl, target: "_self" },
    theme: {
      title: "TasksPipes API",
      favicon: [{ filename: "favicon.svg", rel: "icon", type: "image/svg+xml", sizes: "any", content: DOCS_FAVICON }],
    },
  });
  app.get(`${V1}/openapi.json`, { schema: { hide: true } }, async () => app.swagger());

  await app.register(async (v1) => {
    v1.addHook("onRoute", (route) => {
      const doc = V1_ROUTES[`${route.method} ${route.url.slice(V1.length)}`];
      if (!doc) {
        route.handler = hidden;
        route.schema = { hide: true };
        return;
      }
      route.schema = {
        ...route.schema, tags: [doc.tag], summary: doc.summary,
        ...(doc.params ? { params: doc.params } : {}), ...(doc.querystring ? { querystring: doc.querystring } : {}),
        ...(doc.body ? { body: doc.body } : {}), response: { 200: doc.response },
      };
    });
    v1.addHook("onRequest", async (req) => {
      if (req.apiTokenRefused) {
        await enforceLimit(LIMITS.api, `refused:${req.ip}`);
        throw new HttpError(401, "This access token is invalid, expired or revoked");
      }
      // Calls of the MCP endpoint were counted there, once per tool call.
      if (!internalCall(req)) await enforceLimit(LIMITS.api, req.apiToken?.id ?? req.user?.id ?? req.ip);
      if (req.apiToken?.kind === "agent" && !internalCall(req)) throw forbidden("This token is for AI agents, on the MCP endpoint (/mcp)");
      if (req.apiToken?.scope === "read" && req.method !== "GET" && req.method !== "HEAD") throw forbidden("This access token can only read");
    });
    await v1.register(apiRoutes);
  }, { prefix: V1 });
}

// ---------------------------------------------------------------------------
// Managing one's tokens (with a session only: under /api, where tokens are not accepted)

type TokenBody = { name?: string; scope?: string; days?: number | null; kind?: string; scopes?: unknown; spaceIds?: unknown };

/** What a new token may do: an agent's MCP permissions and spaces, else a personal token's read or write. */
async function tokenRights(userId: string, b: TokenBody | undefined, agent: boolean) {
  if (agent) {
    if (!config.mcpEnabled) throw forbidden("AI agents are not enabled on this instance");
    return agentChoice(userId, b?.scopes, b?.spaceIds);
  }
  const scope = b?.scope === "write" ? "write" : b?.scope === "read" ? "read" : null;
  if (!scope) throw bad("Choose what the token may do");
  return { scope, scopes: null as McpScope[] | null, spaceIds: null as string[] | null };
}

/** How many days a new token lasts; null: it never expires (it stays revocable, and dies with its owner's account). */
function tokenDays(v: unknown, maxDays: number): number | null {
  if (v === null) return null;
  const days = Number(v);
  if (!Number.isInteger(days) || days < 1 || days > maxDays) throw bad("A token expires within {n} days", { n: maxDays });
  return days;
}

export async function tokenRoutes(app: FastifyInstance) {
  app.get("/me/tokens", async function getMeTokens(req: FastifyRequest) {
    const { rows } = await query(
      `SELECT id, name, prefix, scope, kind, scopes, space_ids, expires_at, last_used_at, created_at, oauth_client_id FROM api_tokens
       WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`,
      [req.user!.id]
    );
    return rows.map((t) => ({
      id: t.id, name: t.name, prefix: t.prefix, scope: t.scope, kind: t.kind, scopes: t.scopes ?? [], spaceIds: t.space_ids,
      // Connected with OAuth (an application's own sign-in, oauth.ts) rather than with a token one copied.
      oauth: t.oauth_client_id !== null,
      expiresAt: t.expires_at, lastUsedAt: t.last_used_at, createdAt: t.created_at,
      expired: t.expires_at !== null && new Date(t.expires_at) <= new Date(),
    }));
  });

  // The token is in this answer only: what is kept is its hash.
  app.post<{ Body: TokenBody }>("/me/tokens", rateLimited(LIMITS.apiTokens), async function postMeTokens(req) {
    const name = String(req.body?.name ?? "").trim().slice(0, 100);
    if (!name) throw bad("{label} is required", { label: "Name" });
    const agent = req.body?.kind === "agent";
    const { scope, scopes, spaceIds } = await tokenRights(req.user!.id, req.body, agent);
    const days = tokenDays(req.body?.days, agent ? MAX_AGENT_TOKEN_DAYS : MAX_TOKEN_DAYS);
    const token = `tp_${crypto.randomBytes(32).toString("base64url")}`;
    const row = await one(
      `INSERT INTO api_tokens (user_id, name, token_hash, prefix, scope, kind, scopes, space_ids, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9::int IS NULL THEN NULL ELSE now() + make_interval(days => $9::int) END)
       RETURNING id, expires_at`,
      [req.user!.id, name, hash(token), token.slice(0, 10), scope, agent ? "agent" : "personal", scopes, spaceIds, days]
    );
    req.log.info({ tokenId: row!.id, scope, kind: agent ? "agent" : "personal", scopes }, "Access token created");
    return { id: row!.id, token, expiresAt: row!.expires_at };
  });

  /**
   * Change what an agent may do and where, without connecting it again: its token (or OAuth grant) stays, and its next
   * request has the new permissions (mcp.ts offers every tool and checks them at each call).
   */
  app.patch<{ Params: { id: string }; Body: { scopes?: unknown; spaceIds?: unknown } }>("/me/tokens/:id", async function patchMeTokens(req) {
    if (!config.mcpEnabled) throw forbidden("AI agents are not enabled on this instance");
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw notFound("Not found");
    const { scopes, scope, spaceIds } = await agentChoice(req.user!.id, req.body?.scopes, req.body?.spaceIds);
    const row = await one(
      `UPDATE api_tokens SET scopes = $3, scope = $4, space_ids = $5
       WHERE id = $1 AND user_id = $2 AND kind = 'agent' AND revoked_at IS NULL RETURNING id`,
      [req.params.id, req.user!.id, scopes, scope, spaceIds]
    );
    if (!row) throw notFound("Not found");
    req.log.info({ tokenId: row.id, scopes, spaces: spaceIds?.length ?? "all" }, "Agent permissions changed");
    return { ok: true, scopes, spaceIds };
  });

  app.delete<{ Params: { id: string } }>("/me/tokens/:id", async function deleteMeTokens(req) {
    const r = await query(`UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`, [
      /^[0-9a-f-]{36}$/i.test(req.params.id) ? req.params.id : "00000000-0000-0000-0000-000000000000",
      req.user!.id,
    ]);
    if (!r.rowCount) throw notFound("Not found");
    return { ok: true };
  });
}
