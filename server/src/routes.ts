import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { one, query, tx } from "./db.js";
import { HttpError, notFound } from "./errors.js";
import { resolveStage } from "./pipeTypes.js";
import { latestReportDay, reportDay } from "./reports.js";
import { localDay } from "./time.js";
import { PROVIDERS, gitItems, verifyGithub, verifyGitlab, type GitItem, type Provider } from "./git.js";
import { isLocale } from "./i18n.js";
import { decrypt } from "./auth.js";
import { notifySpace } from "./realtime.js";
import { lockRoutes } from "./locks.js";
import { inboxRoutes } from "./inbox.js";
import { receive } from "./incoming.js";
import { adminRoutes } from "./admin.js";
import { requestIsAdmin } from "./admin-check.js";
import { accountRoutes } from "./account.js";
import { passkeyRoutes } from "./passkeys.js";
import { mergeRoutes, signInEmails } from "./accounts.js";
import { tokenRoutes } from "./api.js";
import { webhookRoutes } from "./webhooks.js";
import { myReportRoutes } from "./my-report.js";
import { myReportOutlineRoutes } from "./my-report-outline.js";
import { recurrenceRoutes } from "./recurrence.js";
import { LIMITS, rateLimited } from "./rate-limit.js";
import { cleanPrefs, notificationState, prefsOf, savePrefs } from "./notifications.js";
import { hasDevices, pushRoutes } from "./push.js";
import { updateRoutes } from "./updates.js";
import { aiReady } from "./ai.js";
import { labelRoutes } from "./labels.js";
import { sprintRoutes } from "./sprints.js";
import { sendSprintReport } from "./sprint-report.js";
import { exportSprintToOutline, outlineReportRoutes } from "./outline-reports.js";
import { pokerRoutes } from "./poker.js";
import { TASK_SELECT, getTaskRow } from "./access.js";
import { MAX_FILE_SIZE, type Req, text, status, personalSpaceId, presentTask, loadTaskFor, loadPipeFor, snapshot, recordEvent, getEvents, hasAgent, createTask } from "./routes-shared.js";
import { accountSettingsRoutes } from "./routes-account.js";
import { invitationRoutes } from "./routes-invitations.js";
import { homeRoutes } from "./routes-home.js";
import { spaceRoutes } from "./routes-spaces.js";
import { chatAccountRoutes } from "./routes-chat.js";
import { teamsEnabled } from "./teams.js";
import { setting } from "./settings-store.js";
import { pipeRoutes } from "./routes-pipes.js";
import { designerRoutes } from "./routes-designer.js";
import { pipeIoRoutes } from "./routes-pipe-io.js";
import { migrationRoutes } from "./routes-migrate.js";
import { taskRoutes } from "./routes-tasks.js";
import { taskPartRoutes } from "./routes-task-parts.js";
import { pipeIntegrationRoutes } from "./routes-pipe-integrations.js";
import { documentRoutes } from "./routes-documents.js";

// Used by other modules (index.ts, tests), as before the routes were split.
export { commentTask, recordOccurrence } from "./routes-shared.js";

// ---------------------------------------------------------------------------
// Routes (mounted under /api, all require a session)

export async function apiRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (req) => {
    if (!req.user) throw new HttpError(401, "Not signed in");
  });
  const me = (req: FastifyRequest) => req.user!.id;
  // Raw bodies (files of tasks, profile pictures): here, so that every route below takes them.
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: MAX_FILE_SIZE }, (_req, body, done) =>
    done(null, body)
  );
  await app.register(adminRoutes);
  await app.register(tokenRoutes);
  await app.register(webhookRoutes);
  await app.register(myReportRoutes);
  await app.register(myReportOutlineRoutes);
  await app.register(recurrenceRoutes);
  await app.register(labelRoutes);
  await app.register(pushRoutes);
  await app.register(inboxRoutes);
  await app.register(updateRoutes);
  await app.register(accountRoutes, { present: presentTask, events: getEvents });
  await app.register(passkeyRoutes);
  await app.register(mergeRoutes);
  await app.register(chatAccountRoutes);
  await app.register(sprintRoutes, {
    loadPipeFor,
    recordSprintChange: async (db, taskId, actorId, details) => {
      const s = snapshot((await getTaskRow(taskId, db))!);
      await recordEvent(db, taskId, actorId, "fields", s, s, null, details, false);
    },
    today: () => localDay(new Date(), config.timezone),
    sendReport: (p, sprint) => sendSprintReport(p, sprint),
    exportReport: (p, sprint) => exportSprintToOutline(p, sprint),
  });
  await app.register(outlineReportRoutes, { loadPipeFor, latestReportDay, reportDay });
  await app.register(lockRoutes, { loadTaskFor });
  await app.register(pokerRoutes, {
    loadPipeFor,
    setPoints: async (db, taskId, actorId, points) => {
      const before = (await getTaskRow(taskId, db))!;
      if ((before.points ?? null) === points) return;
      await db.query(`UPDATE tasks SET points = $2, updated_at = now() WHERE id = $1`, [taskId, points]);
      const s = snapshot(before);
      await recordEvent(db, taskId, actorId, "fields", s, s, null, { points: { from: before.points ?? null, to: points }, poker: true });
    },
  });

  app.get("/me", async function getMe(req) {
    // An account that follows its browser's language: keep it, so that e-mails and reports come in it too.
    const seen = req.headers["x-locale"];
    if (!req.user!.locale && typeof seen === "string" && isLocale(seen)) {
      await query(`UPDATE users SET browser_locale = $2 WHERE id = $1 AND browser_locale IS DISTINCT FROM $2`, [me(req), seen]);
    }
    return {
      user: req.user,
      personalSpaceId: await personalSpaceId(me(req)),
      outlineUrl: req.outlineUrl,
      // Administrator of the instance (ADMIN_EMAILS): the administration page is offered.
      admin: await requestIsAdmin(req),
      features: {
        invitations: config.allowEmailInvitations, notifications: notificationState.enabled, outline: config.outlineEnabled,
        // A pipe's publishing to Outline can connect an Outline account with OAuth (the configured server only).
        outlineConnect: config.outlineEnabled && config.oauthEnabled && req.outlineUrl === config.outlineUrl,
        // AI agents over MCP (mcp.ts): agent tokens can be made.
        mcp: config.mcpEnabled,
        // The AI assistant (ai.ts): an AI is connected with a model chosen.
        ai: aiReady(),
        // Chat commands (chat-commands.ts): a Slack app, Mattermost commands or a Teams bot are set up.
        chat: Boolean(setting<string>("chat.slackSigningSecret") || setting<string>("chat.mattermostTokens") || teamsEnabled()),
      },
      // An AI agent that works: tasks can be handed to it ("me (MCP)").
      hasAgent: await hasAgent(me(req)),
      // Addresses one also signs in with by e-mailed link (given by an administrator, or of a merged account).
      signInEmails: await signInEmails(me(req)),
      // The instance's AI answers comments on the tasks handed to the agent (ai-replies.ts).
      aiReplies: Boolean((await one(`SELECT ai_replies FROM users WHERE id = $1`, [me(req)]))?.ai_replies),
      // Choices of notifications: by e-mail when it is set up, and for push notifications.
      notificationPrefs: prefsOf((await one(`SELECT notification_prefs FROM users WHERE id = $1`, [me(req)]))?.notification_prefs),
    };
  });

  app.put("/me/notifications", async function putMeNotifications(req: Req) {
    // Without e-mail, the choices still apply to push notifications, for those who turned them on.
    if (!notificationState.enabled && !(await hasDevices(me(req)))) throw notFound("Not found");
    return { notificationPrefs: await savePrefs(me(req), cleanPrefs(req.body)) };
  });

  // The routes, by domain (routes-*.ts).
  await app.register(accountSettingsRoutes);
  await app.register(invitationRoutes);
  await app.register(homeRoutes);
  await app.register(spaceRoutes);
  await app.register(pipeRoutes);
  await app.register(designerRoutes);
  await app.register(pipeIoRoutes);
  await app.register(migrationRoutes);
  await app.register(taskRoutes);
  await app.register(taskPartRoutes);
  await app.register(pipeIntegrationRoutes);
  await app.register(documentRoutes);
}

// ---------------------------------------------------------------------------
// Git webhooks (outside /api: GitHub and GitLab call them without a session)

/** System accounts recorded as the authors of the moves made by GitHub and GitLab. */
const BOT: Record<Provider, string> = {
  github: "00000000-0000-4000-8000-0000000000a1",
  gitlab: "00000000-0000-4000-8000-0000000000a2",
};

/** Links pull/merge requests and commits to the tasks of a pipe they name, and moves those tasks. */
export async function applyGitItems(pipeId: string, provider: Provider, items: GitItem[]) {
  let linked = 0;
  let moved = 0;
  for (const item of items) {
    for (const number of item.keys) {
      const t = await one(`${TASK_SELECT} WHERE t.number = $1 AND t.pipe_id = $2`, [number, pipeId]);
      if (!t) continue;
      const { link } = item;
      const details = { provider, kind: link.kind, url: link.url, number: link.number, title: link.title, repo: link.repo, action: item.action };
      await tx(async (client) => {
        const known = await one(`SELECT id FROM task_links WHERE task_id = $1 AND url = $2`, [t.id, link.url], client);
        await client.query(
          `INSERT INTO task_links (task_id, provider, kind, url, number, title, state, repo, author)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (task_id, url) DO UPDATE SET title = EXCLUDED.title, state = EXCLUDED.state, updated_at = now()`,
          [t.id, provider, link.kind, link.url, link.number, link.title, link.state, link.repo, link.author]
        );
        const before = snapshot(t);
        if (!known) {
          await recordEvent(client, t.id, BOT[provider], "linked", before, before, null, details);
          linked++;
        }
        // A dropped task stays where it is.
        if (item.move && t.status !== "abandoned") {
          const c = resolveStage(t.pipe_kind, null, item.move);
          if (c.id !== t.stage) {
            await client.query(`UPDATE tasks SET stage = $2, status = $3, updated_at = now() WHERE id = $1`, [t.id, c.id, c.status]);
            const row = await getTaskRow(t.id, client);
            await recordEvent(client, t.id, BOT[provider], "status", before, snapshot(row!), null, details);
            moved++;
          }
        }
      });
      notifySpace(t.space_id, { type: "task.updated" });
    }
  }
  return { linked, moved };
}

export async function gitWebhooks(app: FastifyInstance) {
  // The signature covers the raw body: keep it as it came.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 10 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.post<{ Params: { provider: string; token: string } }>("/hooks/:provider/:token", rateLimited(LIMITS.webhook), async function postHooks(req, reply) {
    const provider = req.params.provider as Provider | "incoming";
    if (!PROVIDERS.includes(provider as Provider) && provider !== "incoming") return reply.code(404).send({ error: "Not found" });
    const integ = await one(
      `SELECT id, pipe_id, secret, settings, created_by FROM pipe_integrations WHERE provider = $1 AND token = $2`,
      [provider, req.params.token]
    );
    if (!integ) return reply.code(404).send({ error: "Not found" });
    if (provider === "incoming") {
      const r = await receive(integ as Parameters<typeof receive>[0], req.body as Buffer, req.headers, createTask);
      await query(`UPDATE pipe_integrations SET last_event_at = now() WHERE id = $1`, [integ.id]);
      return reply.code(r.status).send(r.body);
    }
    const body = req.body as Buffer;
    const secret = decrypt(integ.secret)!;
    const ok =
      provider === "github"
        ? verifyGithub(secret, body, req.headers["x-hub-signature-256"] as string | undefined)
        : verifyGitlab(secret, req.headers["x-gitlab-token"] as string | undefined);
    if (!ok) return reply.code(401).send({ error: "Invalid signature" });

    let payload: unknown;
    try {
      const text = body.toString("utf8");
      // GitHub can also send form-encoded payloads.
      payload = JSON.parse(String(req.headers["content-type"]).includes("form") ? new URLSearchParams(text).get("payload") ?? "" : text);
    } catch {
      return reply.code(400).send({ error: "Invalid payload" });
    }
    await query(`UPDATE pipe_integrations SET last_event_at = now() WHERE id = $1`, [integ.id]);
    const event = (provider === "github" ? req.headers["x-github-event"] : req.headers["x-gitlab-event"]) as string | undefined;
    if (event === "ping") return { ok: true };
    return { ok: true, ...(await applyGitItems(integ.pipe_id, provider, gitItems(provider, event, payload))) };
  });
}
