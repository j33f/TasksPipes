/**
 * The routes of the chat commands (chat-commands.ts): what Slack, Mattermost and Teams call (/integrations/…), checked
 * by their signing secret, tokens or the Bot Framework's token, and the app's own (/api/chat-accounts) to link, list and unlink chat accounts.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { query, type Row } from "./db.js";
import { bad, notFound } from "./errors.js";
import { langOf, tr } from "./i18n.js";
import { LIMITS, rateLimited } from "./rate-limit.js";
import { setting } from "./settings-store.js";
import { type Req, uuid } from "./routes-shared.js";
import {
  actionSignature, cardOf, createFromChat, finishFromChat, linkChatAccount, linkedPerson, mattermostReply, mattermostToken, pipesFor,
  readLinkToken, runCommand, slackApi, slackCard, slackReply, slackSigned, taskById, taskIdInUrl, type ChatUser, type Person,
} from "./chat-commands.js";
import { isConfidential } from "./access.js";
import { fromBotFramework, teamsActivity } from "./teams.js";

const form = (body: string) => Object.fromEntries(new URLSearchParams(body)) as Record<string, string>;
const instanceLang = () => langOf(setting("instance.locale"));

/** Posts to a response_url Slack or Mattermost gave (an answer after the first one). */
async function respond(url: string, body: object) {
  if (!/^https:\/\/hooks\.slack\.com\//.test(url)) return;
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) })
    .catch(() => undefined);
}

/** The form to make a task of a Slack message: its title, description and pipe. */
function createView(p: Person, pipes: { id: string; name: string; space: string }[], text: string, meta: object) {
  const [first = "", ...rest] = text.trim().split("\n");
  const option = (x: (typeof pipes)[number]) => ({
    text: { type: "plain_text", text: (x.space ? `${x.space} › ${x.name}` : x.name).slice(0, 75) }, value: x.id,
  });
  return {
    type: "modal",
    callback_id: "create_task",
    private_metadata: JSON.stringify(meta),
    title: { type: "plain_text", text: tr(p.lang, "New task").slice(0, 24) },
    submit: { type: "plain_text", text: tr(p.lang, "Create") },
    close: { type: "plain_text", text: tr(p.lang, "Cancel") },
    blocks: [
      { type: "input", block_id: "title", label: { type: "plain_text", text: tr(p.lang, "Title") },
        element: { type: "plain_text_input", action_id: "title", max_length: 300, initial_value: first.slice(0, 300) } },
      { type: "input", block_id: "description", optional: true, label: { type: "plain_text", text: tr(p.lang, "Description") },
        element: { type: "plain_text_input", action_id: "description", multiline: true, initial_value: rest.join("\n").trim().slice(0, 3000) } },
      ...(pipes.length ? [{
        type: "input", block_id: "pipe", label: { type: "plain_text", text: tr(p.lang, "Pipe") },
        element: { type: "static_select", action_id: "pipe", options: pipes.map(option), initial_option: option(pipes[0]) },
      }] : []),
    ],
  };
}

async function slackInteraction(app: FastifyInstance, payload: Row, reply: FastifyReply) {
  const who: ChatUser = { provider: "slack", workspace: String(payload.team?.id ?? payload.user?.team_id ?? ""), externalId: String(payload.user?.id ?? ""), name: String(payload.user?.username ?? payload.user?.name ?? "") };
  const p = await linkedPerson(who);
  // A message made a task: the form, or first the link to link the account.
  if (payload.type === "message_action" && payload.callback_id === "create_task") {
    if (!p) {
      const r = await runCommand(app, who, "");
      await respond(String(payload.response_url ?? ""), slackReply(r, instanceLang()));
      return reply.send("");
    }
    const link = payload.message?.ts && payload.channel?.id ? { channel: payload.channel.id } : {};
    await slackApi("views.open", { trigger_id: payload.trigger_id, view: createView(p, await pipesFor(p), String(payload.message?.text ?? ""), link) });
    return reply.send("");
  }
  if (payload.type === "view_submission" && payload.view?.callback_id === "create_task") {
    if (!p) return reply.send({ response_action: "errors", errors: { title: tr(instanceLang(), "Link your chat account to TasksPipes first: open this link, signed in to TasksPipes.") } });
    const v = payload.view.state?.values ?? {};
    try {
      const card = await createFromChat(app, p, {
        title: String(v.title?.title?.value ?? "").trim(),
        description: String(v.description?.description?.value ?? ""),
        pipeId: v.pipe?.pipe?.selected_option?.value ?? null,
      });
      const meta = JSON.parse(payload.view.private_metadata || "{}");
      if (meta.channel) {
        await slackApi("chat.postEphemeral", { channel: meta.channel, user: who.externalId, text: tr(p.lang, "Task {key} created.", { key: card.key }), blocks: slackCard(card, p.lang) })
          .catch(() => undefined);
      }
      return reply.send({ response_action: "clear" });
    } catch (err) {
      return reply.send({ response_action: "errors", errors: { title: (err as Error).message } });
    }
  }
  // The Done button of a task.
  if (payload.type === "block_actions") {
    const action = (payload.actions ?? []).find((a: Row) => a.action_id === "done");
    if (!action || !p) return reply.send("");
    const t = await taskById(String(action.value), p);
    let text: string;
    let cards: object[] = [];
    try {
      if (!t) throw new Error(tr(p.lang, "Task not found"));
      const card = await finishFromChat(app, p, t);
      text = tr(p.lang, "Task {key} is done.", { key: card.key });
      cards = slackCard(card, p.lang);
    } catch (err) {
      text = tr(p.lang, "That did not work: {error}", { error: (err as Error).message });
    }
    await respond(String(payload.response_url ?? ""), { replace_original: true, text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }, ...cards] });
    return reply.send("");
  }
  return reply.send("");
}

/** Previews of links to tasks, for the person who posted them, when it is linked and may see them. */
async function unfurl(e: Row, team: string) {
  const p = await linkedPerson({ provider: "slack", workspace: team, externalId: String(e.user ?? "") });
  if (!p) return;
  const unfurls: Record<string, object> = {};
  for (const l of (e.links ?? []).slice(0, 5)) {
    const id = taskIdInUrl(String(l.url ?? ""));
    const t = id ? await taskById(id, p) : null;
    if (t && !isConfidential(t)) unfurls[l.url] = { blocks: slackCard({ ...(await cardOf(t, p)), canFinish: false }, p.lang) };
  }
  if (!Object.keys(unfurls).length) return;
  await slackApi("chat.unfurl", e.unfurl_id ? { unfurl_id: e.unfurl_id, source: e.source, unfurls } : { channel: e.channel, ts: e.message_ts, unfurls });
}

/** What Slack and Mattermost call: raw bodies, so that Slack's signature can be checked. */
export async function chatIntegrationRoutes(app: FastifyInstance) {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "string", bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));
  const limit = rateLimited(LIMITS.chat);

  const fromSlack = (req: FastifyRequest) =>
    slackSigned(setting<string>("chat.slackSigningSecret"), String(req.body ?? ""), req.headers["x-slack-request-timestamp"], req.headers["x-slack-signature"]);

  app.post("/integrations/slack/commands", limit, async function postSlackCommands(req, reply) {
    if (!fromSlack(req)) return reply.code(401).send({ error: "Invalid signature" });
    const b = form(String(req.body));
    const who: ChatUser = { provider: "slack", workspace: b.team_id ?? "", externalId: b.user_id ?? "", name: b.user_name ?? "" };
    const r = await runCommand(app, who, b.text ?? "");
    const p = await linkedPerson(who);
    return slackReply(r, p?.lang ?? instanceLang());
  });

  app.post("/integrations/slack/interactions", limit, async function postSlackInteractions(req, reply) {
    if (!fromSlack(req)) return reply.code(401).send({ error: "Invalid signature" });
    let payload: Row;
    try {
      payload = JSON.parse(form(String(req.body)).payload ?? "");
    } catch {
      return reply.code(400).send({ error: "Invalid payload" });
    }
    try {
      return await slackInteraction(app, payload, reply);
    } catch (err) {
      req.log.warn({ err }, "Slack interaction failed");
      return reply.send("");
    }
  });

  app.post("/integrations/slack/events", limit, async function postSlackEvents(req, reply) {
    if (!fromSlack(req)) return reply.code(401).send({ error: "Invalid signature" });
    let b: Row;
    try {
      b = JSON.parse(String(req.body));
    } catch {
      return reply.code(400).send({ error: "Invalid payload" });
    }
    if (b.type === "url_verification") return { challenge: b.challenge };
    // Slack wants an answer within 3 seconds: the previews are made after.
    if (b.type === "event_callback" && b.event?.type === "link_shared") {
      unfurl(b.event, String(b.team_id ?? "")).catch((err) => req.log.warn({ err }, "Slack link preview failed"));
    }
    return { ok: true };
  });

  app.post("/integrations/mattermost/commands", limit, async function postMattermostCommands(req, reply) {
    const b = form(String(req.body));
    if (!mattermostToken(b.token)) return reply.code(401).send({ error: "Invalid token" });
    const who: ChatUser = { provider: "mattermost", workspace: b.team_id ?? "", externalId: b.user_id ?? "", name: b.user_name ?? "" };
    const r = await runCommand(app, who, b.text ?? "");
    const p = await linkedPerson(who);
    return mattermostReply(r, p?.lang ?? instanceLang(), who.externalId);
  });

  // The Done button of a task in Mattermost: its context is signed for the person it was shown to.
  app.post("/integrations/mattermost/actions", limit, async function postMattermostActions(req, reply) {
    let b: Row;
    try {
      b = JSON.parse(String(req.body));
    } catch {
      return reply.code(400).send({ error: "Invalid payload" });
    }
    const c = b.context ?? {};
    const user = String(b.user_id ?? "");
    const sig = String(c.sig ?? "");
    if (c.action !== "done" || !user || sig !== actionSignature(String(c.taskId), user)) return reply.code(401).send({ error: "Invalid action" });
    const p = await linkedPerson({ provider: "mattermost", workspace: String(b.team_id ?? ""), externalId: user });
    if (!p) return { ephemeral_text: tr(instanceLang(), "Link your chat account to TasksPipes first: open this link, signed in to TasksPipes.") };
    const t = await taskById(String(c.taskId), p);
    try {
      if (!t) throw new Error(tr(p.lang, "Task not found"));
      const card = await finishFromChat(app, p, t);
      return { ephemeral_text: tr(p.lang, "Task {key} is done.", { key: card.key }) };
    } catch (err) {
      return { ephemeral_text: tr(p.lang, "That did not work: {error}", { error: (err as Error).message }) };
    }
  });
}

/** What Microsoft Teams sends to the bot (teams.ts): JSON, checked by the Bot Framework's token. */
export async function teamsRoutes(app: FastifyInstance) {
  app.post("/integrations/teams/messages", rateLimited(LIMITS.chat), async function postTeamsMessages(req, reply) {
    const activity = (req.body && typeof req.body === "object" ? req.body : {}) as Row;
    if (!(await fromBotFramework(req.headers.authorization, activity))) return reply.code(401).send({ error: "Invalid token" });
    try {
      const body = await teamsActivity(app, activity, req.log);
      return body ? reply.send(body) : reply.code(200).send();
    } catch (err) {
      req.log.warn({ err }, "Teams activity failed");
      return reply.code(200).send();
    }
  });
}

/** The person's chat accounts, in the app (signed in). */
export async function chatAccountRoutes(app: FastifyInstance) {
  app.get("/chat-accounts", async function getChatAccounts(req: Req) {
    const { rows } = await query(
      `SELECT id, provider, external_name, created_at, last_used_at FROM chat_accounts WHERE user_id = $1 ORDER BY created_at`,
      [req.user!.id]
    );
    return rows.map((r) => ({ id: r.id, provider: r.provider, name: r.external_name, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  });

  // Links the chat account a link from the chat names (signed, 30 minutes) to the person signed in.
  app.post("/chat-accounts", rateLimited(LIMITS.chatLink), async function postChatAccounts(req: Req) {
    const u = readLinkToken(req.body?.token);
    if (!u) throw bad("This link is invalid or has expired: type the command in the chat again");
    await linkChatAccount(req.user!.id, u);
    return { ok: true, provider: u.provider, name: u.name };
  });

  app.delete("/chat-accounts/:id", async function deleteChatAccounts(req: Req) {
    const r = await query(`DELETE FROM chat_accounts WHERE id = $1 AND user_id = $2`, [uuid(req.params.id, "Chat account"), req.user!.id]);
    if (!r.rowCount) throw notFound("Chat account not found");
    return { ok: true };
  });
}
