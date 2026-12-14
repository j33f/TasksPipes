/**
 * Chat commands: Slack, Mattermost and Microsoft Teams (teams.ts), both ways. People type /taskspipes in the chat (or
 * write to the bot, in Teams) to create a task, list theirs, show one (TP-123) or finish it; on Slack and Teams, a
 * message action makes a task of a message (a form), and links to tasks get a preview. A chat account is linked once to a TasksPipes account, through a link the command gives.
 *
 * What a command does goes through the app's own routes, as the linked person (app.inject, internal header: see
 * auth.ts), with every check of the app. Confidential tasks show only their number in the chat.
 */
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { config } from "./config.js";
import { one, query, type Row } from "./db.js";
import { INTERNAL_HEADER, INTERNAL_SECRET, INTERNAL_USER_HEADER } from "./api.js";
import { isConfidential, taskPermissions, TASK_SELECT } from "./access.js";
import { TASK_KEY_PREFIX } from "./git.js";
import { langOf, localize, tr, type Locale } from "./i18n.js";
import { pipeTypeById } from "./pipeTypes.js";
import { taskNumber } from "./search.js";
import { setting } from "./settings-store.js";

export type ChatProvider = "slack" | "mattermost" | "teams";
/** Who typed the command, as the chat tells it. */
export interface ChatUser {
  provider: ChatProvider;
  workspace: string;
  externalId: string;
  name: string;
}
/** A linked person. */
export interface Person {
  id: string;
  name: string;
  lang: Locale;
}

// ----- Linking ------------------------------------------------------------------------------------------------------

const LINK_MINUTES = 30;
const linkKey = crypto.createHash("sha256").update(`chat-link:${config.appSecret}`).digest();
const sign = (data: string) => crypto.createHmac("sha256", linkKey).update(data).digest("base64url");

/** A link to sign in and link this chat account, valid 30 minutes. */
export function linkUrl(u: ChatUser, now = Date.now()): string {
  const data = Buffer.from(JSON.stringify({ p: u.provider, w: u.workspace, u: u.externalId, n: u.name, e: now + LINK_MINUTES * 60_000 })).toString("base64url");
  return `${config.appUrl}/chat/link?t=${data}.${sign(data)}`;
}

/** The chat account a link names, or null when it is forged or expired. */
export function readLinkToken(token: unknown, now = Date.now()): ChatUser | null {
  const [data, mac] = String(token ?? "").split(".");
  if (!data || !mac) return null;
  const expected = sign(data);
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const v = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (typeof v.e !== "number" || v.e < now || !["slack", "mattermost", "teams"].includes(v.p)) return null;
    return { provider: v.p, workspace: String(v.w), externalId: String(v.u), name: String(v.n ?? "") };
  } catch {
    return null;
  }
}

/** Links a chat account to a person (it leaves whoever had it). */
export async function linkChatAccount(userId: string, u: ChatUser) {
  await query(
    `INSERT INTO chat_accounts (user_id, provider, workspace, external_id, external_name) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (provider, workspace, external_id) DO UPDATE SET user_id = $1, external_name = $5, created_at = now()`,
    [userId, u.provider, u.workspace, u.externalId, u.name.slice(0, 120)]
  );
}

/** The person a chat account is linked to (accounts disabled left out), or null. */
export async function linkedPerson(u: Pick<ChatUser, "provider" | "workspace" | "externalId">): Promise<Person | null> {
  const r = await one(
    `UPDATE chat_accounts c SET last_used_at = now() FROM users x
     WHERE c.provider = $1 AND c.workspace = $2 AND c.external_id = $3 AND x.id = c.user_id AND x.disabled_at IS NULL
     RETURNING x.id, x.name, COALESCE(x.locale, x.browser_locale) AS lang`,
    [u.provider, u.workspace, u.externalId]
  );
  return r ? { id: r.id, name: r.name, lang: langOf(r.lang) } : null;
}

// ----- Acting as the person -----------------------------------------------------------------------------------------

/** A call to the app's API as the person (see INTERNAL_USER_HEADER). Throws the API's error message. */
export async function asPerson(app: FastifyInstance, p: Person, method: "GET" | "POST" | "PATCH", url: string, body?: unknown) {
  const res = await app.inject({
    method,
    url: `/api${url}`,
    headers: {
      [INTERNAL_HEADER]: INTERNAL_SECRET,
      [INTERNAL_USER_HEADER]: p.id,
      "x-locale": p.lang,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  let parsed: Row | null = null;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    /* not JSON */
  }
  if (res.statusCode >= 400) throw new Error(parsed?.error || `Request failed (${res.statusCode})`);
  return parsed;
}

// ----- Commands -----------------------------------------------------------------------------------------------------

export type Command =
  | { kind: "help" }
  | { kind: "new"; title: string }
  | { kind: "mine" }
  | { kind: "show"; number: number }
  | { kind: "done"; number: number }
  | { kind: "unlink" };

/** What the text after /taskspipes asks for. */
export function parseCommand(text: string): Command {
  const s = text.trim().replace(/\s+/g, " ");
  const [word = "", ...rest] = s.split(" ");
  const arg = rest.join(" ").trim();
  const w = word.toLowerCase();
  if (["new", "add", "create"].includes(w) && arg) return { kind: "new", title: arg.slice(0, 300) };
  if (["mine", "list", "my", "tasks"].includes(w)) return { kind: "mine" };
  if (w === "unlink") return { kind: "unlink" };
  if (["done", "finish", "close"].includes(w) && taskNumber(arg) !== null) return { kind: "done", number: taskNumber(arg)! };
  if (w === "show" && taskNumber(arg) !== null) return { kind: "show", number: taskNumber(arg)! };
  if (s && taskNumber(s) !== null) return { kind: "show", number: taskNumber(s)! };
  return { kind: "help" };
}

/** A task as the chat shows it; a confidential one only by its number. */
export interface Card {
  id: string;
  key: string;
  title: string | null;
  url: string;
  column: string | null;
  owner: string | null;
  due: string | null;
  done: boolean;
  canFinish: boolean;
}
/** The answer to a command, written for any chat. */
export interface Reply {
  text: string;
  cards?: Card[];
  linkUrl?: string;
}

const taskUrl = (t: Row) => (t.pipe_id ? `${config.appUrl}/pipes/${t.pipe_id}?task=${t.id}` : `${config.appUrl}/spaces/${t.space_id}?task=${t.id}`);

export async function cardOf(t: Row, p: Person): Promise<Card> {
  const secret = isConfidential(t);
  const perms = await taskPermissions(t, p.id);
  const col = pipeTypeById(t.pipe_kind)?.columns.find((c) => c.id === t.stage)?.label ?? null;
  return {
    id: t.id,
    key: `${TASK_KEY_PREFIX}-${t.number}`,
    title: secret ? null : t.title,
    url: taskUrl(t),
    column: col ? localize(p.lang, col) : null,
    owner: secret ? null : t.assignee_name ?? null,
    due: secret ? null : t.due_date ?? null,
    done: t.status === "done",
    canFinish: perms.manage && Boolean(t.pipe_id) && !["done", "abandoned"].includes(t.status),
  };
}

/** A task the person may see, by its number, or null. */
export async function taskByNumber(n: number, p: Person): Promise<Row | null> {
  const t = await one(`${TASK_SELECT} WHERE t.number = $1`, [n]);
  return t && (await taskPermissions(t, p.id)).view ? t : null;
}

/** A task the person may see, by its id, or null. */
export async function taskById(id: string, p: Person): Promise<Row | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const t = await one(`${TASK_SELECT} WHERE t.id = $1`, [id]);
  return t && (await taskPermissions(t, p.id)).view ? t : null;
}

/** The pipe a new task goes to without a choice: the person's default (Personal) pipe. */
async function defaultPipe(p: Person): Promise<string | null> {
  const r = await one(`SELECT pp.id FROM pipes pp JOIN spaces s ON s.id = pp.space_id WHERE s.user_id = $1 AND pp.is_default`, [p.id]);
  return r?.id ?? null;
}

/** The pipes the person may add tasks to, in use (for the Slack form): own personal ones first, then teams'. */
export async function pipesFor(p: Person): Promise<{ id: string; name: string; space: string }[]> {
  const { rows } = await query(
    `SELECT pp.id, pp.name, CASE WHEN s.kind = 'user' THEN '' ELSE s.name END AS space
     FROM pipes pp JOIN spaces s ON s.id = pp.space_id JOIN space_members m ON m.space_id = s.id AND m.user_id = $1
     WHERE pp.archived_at IS NULL
     ORDER BY s.kind = 'user' DESC, lower(s.name), pp.is_default DESC, pp.position, pp.created_at LIMIT 100`,
    [p.id]
  );
  return rows.map((r) => ({ id: r.id, name: r.name, space: r.space }));
}

/** A new task, in the chosen pipe or the person's Personal one. */
export async function createFromChat(app: FastifyInstance, p: Person, b: { title: string; description?: string; pipeId?: string | null }): Promise<Card> {
  const pipeId = b.pipeId || (await defaultPipe(p));
  if (!pipeId) throw new Error(tr(p.lang, "Pipe not found"));
  const { id } = (await asPerson(app, p, "POST", "/tasks", { title: b.title, description: b.description ?? "", pipeId }))!;
  return cardOf((await taskById(id, p))!, p);
}

/** Finishes a task (its pipe's done column). */
export async function finishFromChat(app: FastifyInstance, p: Person, t: Row): Promise<Card> {
  await asPerson(app, p, "PATCH", `/tasks/${t.id}`, { status: "done" });
  return cardOf((await taskById(t.id, p))!, p);
}

/**
 * Runs a command for whoever typed it: a link to link the account first when it is not. The prefix is how commands
 * are typed in that chat, for the help ("/taskspipes " for slash commands, nothing in a chat with a bot).
 */
export async function runCommand(app: FastifyInstance, u: ChatUser, text: string, prefix = "/taskspipes "): Promise<Reply> {
  const p = await linkedPerson(u);
  const lang = p?.lang ?? langOf(setting("instance.locale"));
  if (!p) {
    return { text: tr(lang, "Link your chat account to TasksPipes first: open this link, signed in to TasksPipes."), linkUrl: linkUrl(u) };
  }
  const cmd = parseCommand(text);
  try {
    switch (cmd.kind) {
      case "new": {
        const card = await createFromChat(app, p, { title: cmd.title });
        return { text: tr(lang, "Task {key} created.", { key: card.key }), cards: [card] };
      }
      case "mine": {
        const tasks = ((await asPerson(app, p, "GET", "/me/tasks")) as unknown as Row[]).slice(0, 10);
        if (!tasks.length) return { text: tr(lang, "You have no task to do.") };
        const rows = await Promise.all(tasks.map((x) => taskById(x.id, p)));
        const cards = await Promise.all(rows.filter((r): r is Row => Boolean(r)).map((r) => cardOf(r, p)));
        return { text: tr(lang, "Your tasks to do, the most urgent first:"), cards };
      }
      case "show":
      case "done": {
        const t = await taskByNumber(cmd.number, p);
        const key = `${TASK_KEY_PREFIX}-${cmd.number}`;
        if (!t) return { text: tr(lang, "No task {key} that you can see.", { key }) };
        if (cmd.kind === "show") return { text: key, cards: [await cardOf(t, p)] };
        const card = await finishFromChat(app, p, t);
        return { text: tr(lang, "Task {key} is done.", { key }), cards: [card] };
      }
      case "unlink":
        await query(`DELETE FROM chat_accounts WHERE provider = $1 AND workspace = $2 AND external_id = $3`, [u.provider, u.workspace, u.externalId]);
        return { text: tr(lang, "This chat account is no longer linked to TasksPipes.") };
      default:
        return { text: helpText(lang, prefix) };
    }
  } catch (err) {
    return { text: tr(lang, "That did not work: {error}", { error: (err as Error).message }) };
  }
}

export const helpText = (lang: Locale, prefix = "/taskspipes ") =>
  [
    tr(lang, "TasksPipes commands:"),
    `• ${prefix}new ${tr(lang, "<title>")} — ${tr(lang, "a task in your Personal pipe")}`,
    `• ${prefix}mine — ${tr(lang, "your tasks to do")}`,
    `• ${prefix}${TASK_KEY_PREFIX}-123 — ${tr(lang, "show a task")}`,
    `• ${prefix}done ${TASK_KEY_PREFIX}-123 — ${tr(lang, "finish a task")}`,
    `• ${prefix}unlink — ${tr(lang, "unlink this chat account")}`,
  ].join("\n");

// ----- Rendering ----------------------------------------------------------------------------------------------------

const slackText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const markdownText = (s: string) => s.replace(/([\\[\]*_`~|])/g, "\\$1");

const facts = (c: Card, lang: Locale) =>
  [c.column, c.owner, c.due ? tr(lang, "due {date}", { date: c.due }) : null].filter(Boolean).join(" · ");

/** Slack Block Kit: a section per task, with its link and a Done button. */
export function slackCard(c: Card, lang: Locale): object[] {
  const title = c.title === null ? tr(lang, "(confidential)") : slackText(c.title);
  const more = facts(c, lang);
  const blocks: object[] = [
    { type: "section", text: { type: "mrkdwn", text: `*<${c.url}|${c.key}>* ${c.done ? `~${title}~` : title}${more ? `\n${slackText(more)}` : ""}` } },
  ];
  if (c.canFinish) {
    blocks.push({
      type: "actions",
      elements: [{ type: "button", action_id: "done", value: c.id, text: { type: "plain_text", text: tr(lang, "Mark as done") } }],
    });
  }
  return blocks;
}

export function slackReply(r: Reply, lang: Locale): object {
  const blocks: object[] = [{ type: "section", text: { type: "mrkdwn", text: slackText(r.text) } }];
  if (r.linkUrl) {
    blocks.push({
      type: "actions",
      elements: [{ type: "button", style: "primary", url: r.linkUrl, action_id: "link", text: { type: "plain_text", text: tr(lang, "Link my account") } }],
    });
  }
  for (const c of r.cards ?? []) blocks.push(...slackCard(c, lang));
  return { response_type: "ephemeral", text: r.text, blocks };
}

/** A Mattermost button's context is signed, for the person it was shown to, so that it cannot be forged. */
export const actionSignature = (taskId: string, mmUser: string) => sign(`mm:${taskId}:${mmUser}`);

export function mattermostReply(r: Reply, lang: Locale, mmUser: string): object {
  const lines = [markdownText(r.text)];
  if (r.linkUrl) lines.push(`[${tr(lang, "Link my account")}](${r.linkUrl})`);
  const attachments = (r.cards ?? []).map((c) => ({
    fallback: c.key,
    title: `${c.key} ${c.title === null ? tr(lang, "(confidential)") : c.title}`,
    title_link: c.url,
    text: markdownText(facts(c, lang)),
    ...(c.canFinish ? {
      actions: [{
        id: "done", name: tr(lang, "Mark as done"),
        integration: { url: `${config.appUrl}/integrations/mattermost/actions`, context: { action: "done", taskId: c.id, sig: actionSignature(c.id, mmUser) } },
      }],
    } : {}),
  }));
  return { response_type: "ephemeral", text: lines.join("\n"), ...(attachments.length ? { attachments } : {}) };
}

// ----- Slack's checks and API ---------------------------------------------------------------------------------------

/** Whether a request comes from the Slack app (signing secret, timestamp within 5 minutes). */
export function slackSigned(secret: string, body: string, timestamp: unknown, signature: unknown, now = Date.now()): boolean {
  const ts = Number(timestamp);
  if (!secret || !Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300 || typeof signature !== "string") return false;
  const expected = `v0=${crypto.createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
  return signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

/** A Slack Web API call with the bot token; throws Slack's error. */
export async function slackApi(method: string, body: object): Promise<Row> {
  const token = setting<string>("chat.slackBotToken");
  if (!token) throw new Error("No Slack bot token");
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const r = (await res.json().catch(() => ({}))) as Row;
  if (!r.ok) throw new Error(`Slack ${method}: ${r.error ?? res.status}`);
  return r;
}

/** Whether one of the Mattermost command tokens matches. */
export function mattermostToken(token: unknown): boolean {
  const tokens = String(setting<string>("chat.mattermostTokens") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const t = String(token ?? "");
  return tokens.some((x) => x.length === t.length && crypto.timingSafeEqual(Buffer.from(x), Buffer.from(t)));
}

/** The task a link of this instance points to (…?task=<id>), or null. */
export function taskIdInUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.origin !== new URL(config.appUrl).origin) return null;
    const id = u.searchParams.get("task");
    return id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
  } catch {
    return null;
  }
}
