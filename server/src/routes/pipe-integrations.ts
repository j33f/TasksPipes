/** Reports of a pipe, and its Git integrations (GitHub / GitLab webhooks). */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "../config.js";
import { one, query, type Row } from "../db.js";
import { bad, forbidden, notFound } from "../errors.js";
import { latestReportDay, latestReportWeek, pipeDailyReport, pipeWeeklyReport, reportDay } from "../reports.js";
import { lastWeekday } from "../time.js";
import { PROVIDERS } from "../git.js";
import crypto from "node:crypto";
import { decrypt, encrypt } from "../auth.js";
import { cleanTemplates } from "../incoming.js";
import { type Req, loadPipeFor } from "./shared.js";

export async function pipeIntegrationRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Reports of a pipe ------------------------------------------------------

  // Activity of a day (from the day before at the report hour); the latest finished day by default.
  app.get("/pipes/:id/reports/daily", async function getPipesReportsDaily(req: Req) {
    const { p } = await loadPipeFor(req.params.id, me(req));
    const day = reportDay(req.query.date, latestReportDay());
    return { day, hour: config.reportHour, timezone: config.timezone, ...(await pipeDailyReport(p.id, day)) };
  });

  // Time spent per task type over a week ending on a Friday at the report hour (development pipes).
  app.get("/pipes/:id/reports/weekly", async function getPipesReportsWeekly(req: Req) {
    const { p } = await loadPipeFor(req.params.id, me(req));
    const day = lastWeekday(reportDay(req.query.date, latestReportWeek()), 5);
    return { day, hour: config.reportHour, timezone: config.timezone, ...(await pipeWeeklyReport(p.id, day)) };
  });

  // ----- Git integrations of a pipe (GitHub / GitLab webhooks) -------------

  const integrationOut = (r: Row) => ({
    provider: r.provider,
    url: `${config.appUrl}/hooks/${r.provider}/${r.token}`,
    secret: decrypt(r.secret),
    templates: r.provider === "incoming" ? r.settings?.templates ?? {} : undefined,
    createdAt: r.created_at,
    lastEventAt: r.last_event_at,
  });

  /** Only the members of the pipe's space see and manage its connections (they hold secrets). */
  async function pipeForIntegrations(req: Req) {
    const { p, role } = await loadPipeFor(req.params.id, me(req));
    if (!role) throw forbidden();
    return p;
  }

  app.get("/pipes/:id/integrations", async function getPipesIntegrations(req: Req) {
    const p = await pipeForIntegrations(req);
    const { rows } = await query(`SELECT * FROM pipe_integrations WHERE pipe_id = $1 ORDER BY provider`, [p.id]);
    return rows.map(integrationOut);
  });

  // Connects a repository, or renews the secret of a connection.
  app.post("/pipes/:id/integrations", async function postPipesIntegrations(req: Req) {
    const p = await pipeForIntegrations(req);
    const provider = req.body?.provider;
    if (!PROVIDERS.includes(provider) && provider !== "incoming") throw bad("Unknown provider");
    const settings = provider === "incoming" ? { templates: cleanTemplates(req.body?.templates) } : null;
    const row = await one(
      `INSERT INTO pipe_integrations (pipe_id, provider, token, secret, created_by, settings) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (pipe_id, provider) DO UPDATE SET secret = EXCLUDED.secret
       RETURNING *`,
      [p.id, provider, crypto.randomBytes(18).toString("base64url"), encrypt(crypto.randomBytes(24).toString("base64url")), me(req), settings]
    );
    return integrationOut(row!);
  });

  // The templates of an incoming webhook: how the other application's body becomes a task. Whoever changes them
  // becomes the author of the tasks it makes.
  app.patch("/pipes/:id/integrations/incoming", async function patchPipesIntegrationsIncoming(req: Req) {
    const p = await pipeForIntegrations(req);
    const row = await one(
      `UPDATE pipe_integrations SET settings = jsonb_build_object('templates', $3::jsonb), created_by = $2
       WHERE pipe_id = $1 AND provider = 'incoming' RETURNING *`,
      [p.id, me(req), JSON.stringify(cleanTemplates(req.body?.templates))]
    );
    if (!row) throw notFound("Not found");
    return integrationOut(row);
  });

  app.delete("/pipes/:id/integrations/:provider", async function deletePipesIntegrations(req: Req) {
    const p = await pipeForIntegrations(req);
    await query(`DELETE FROM pipe_integrations WHERE pipe_id = $1 AND provider = $2`, [p.id, req.params.provider]);
    return { ok: true };
  });
}
