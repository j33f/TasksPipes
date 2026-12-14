/**
 * Microsoft Teams, the third chat of the chat commands (chat-commands.ts): a bot people write to in a personal chat
 * (`mine`, `new <title>`, `TP-123`, `done TP-123`), a message action that makes a task of a message, and previews of
 * links to tasks. Teams talks to bots through the Bot Framework:
 *
 * - what it sends (`POST /integrations/teams/messages`) carries a token signed by the Bot Framework, checked here
 *   against its published keys, for this bot (TEAMS_APP_ID) and the service that sent it;
 * - answers to messages go back through that service (the Bot Connector), with a token of the bot's own, asked of
 *   Microsoft Entra with its secret (TEAMS_APP_PASSWORD), from the bot's tenant (TEAMS_TENANT_ID) when it is a
 *   single-tenant bot;
 * - the message action and the link previews are "invoke" activities, answered in the HTTP response itself.
 *
 * Teams has no private answers in channels: there, the bot only says to write to it in a personal chat, so that
 * someone's tasks, or the link that links their account, are never shown to a whole channel.
 */
import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { config } from "./config.js";
import type { Row } from "./db.js";
import { isConfidential } from "./access.js";
import { langOf, tr, type Locale } from "./i18n.js";
import { setting } from "./settings-store.js";
import { ZipWriter } from "./zip.js";
import {
  cardOf, createFromChat, finishFromChat, linkedPerson, linkUrl, pipesFor, runCommand, taskById, taskIdInUrl,
  type Card, type ChatUser, type Person, type Reply,
} from "./chat-commands.js";

export const teamsEnabled = () => Boolean(setting<string>("chat.teamsAppId") && setting<string>("chat.teamsAppPassword"));
const instanceLang = () => langOf(setting("instance.locale"));

/** Seam for the tests: how Microsoft is reached. */
export const teamsTransport = { fetch: (url: string, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }) };

// ----- The Bot Framework's token, on what Teams sends ---------------------------------------------------------------

const OPENID = "https://login.botframework.com/v1/.well-known/openidconfiguration";
const ISSUER = "https://api.botframework.com";
const HOUR = 3_600_000;
let botKeys: { keys: Row[]; at: number } | null = null;
let appToken: { value: string; until: number } | null = null;

export function resetTeamsCache() {
  botKeys = null;
  appToken = null;
}

async function getJson(url: string, init?: RequestInit): Promise<Row> {
  const res = await teamsTransport.fetch(url, init);
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || typeof body !== "object") throw new Error(`Microsoft answered ${res.status}`);
  return body as Row;
}

async function keys(refresh = false): Promise<Row[]> {
  if (!refresh && botKeys && Date.now() - botKeys.at < HOUR) return botKeys.keys;
  const meta = await getJson(OPENID);
  if (typeof meta.jwks_uri !== "string" || !meta.jwks_uri.startsWith("https://")) throw new Error("No Bot Framework keys");
  const d = await getJson(meta.jwks_uri);
  botKeys = { keys: Array.isArray(d.keys) ? d.keys : [], at: Date.now() };
  return botKeys.keys;
}

/**
 * Whether a request comes from the Bot Framework for this bot: an RS256 token signed by one of its keys (endorsed
 * for the channel when the key says so), from its issuer, for this bot's app ID, valid now (five minutes of clock
 * skew), and naming the service the activity asks to answer to.
 */
export async function fromBotFramework(authorization: unknown, activity: Row, now = Date.now()): Promise<boolean> {
  const appId = setting<string>("chat.teamsAppId");
  const m = /^Bearer (\S+)$/.exec(String(authorization ?? ""));
  if (!appId || !m) return false;
  const parts = m[1].split(".");
  if (parts.length !== 3) return false;
  let header: Row, claims: Row;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  } catch {
    return false;
  }
  if (header.alg !== "RS256") return false;
  try {
    const pick = (list: Row[]) => list.find((k) => k.kty === "RSA" && (!header.kid || k.kid === header.kid));
    const jwk = pick(await keys()) ?? pick(await keys(true));
    if (!jwk) return false;
    if (Array.isArray(jwk.endorsements) && activity.channelId && !jwk.endorsements.includes(activity.channelId)) return false;
    const key = crypto.createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: "jwk" });
    if (!crypto.verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"))) return false;
  } catch {
    return false;
  }
  const t = Math.floor(now / 1000);
  const skew = 300;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  return claims.iss === ISSUER && aud.includes(appId)
    && typeof claims.exp === "number" && claims.exp + skew >= t && !(typeof claims.nbf === "number" && claims.nbf - skew > t)
    && typeof claims.serviceUrl === "string" && claims.serviceUrl === activity.serviceUrl;
}

// ----- Answering through the Bot Connector --------------------------------------------------------------------------

/** The bot's own token for the Bot Connector, kept until a few minutes before it expires. */
async function connectorToken(): Promise<string> {
  if (appToken && Date.now() < appToken.until) return appToken.value;
  const tenant = setting<string>("chat.teamsTenantId") || "botframework.com";
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: setting<string>("chat.teamsAppId"),
    client_secret: setting<string>("chat.teamsAppPassword"),
    scope: "https://api.botframework.com/.default",
  });
  const r = await getJson(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString(),
  });
  if (typeof r.access_token !== "string") throw new Error("Microsoft Entra gave no token");
  appToken = { value: r.access_token, until: Date.now() + Math.max(60, Number(r.expires_in ?? 3600) - 300) * 1000 };
  return appToken.value;
}

/**
 * The Bot Connector's services: Teams's own, in Microsoft's clouds (commercial, GCC, GCC High, DoD). The token already
 * names the service; answers go only to one of these hosts, taken from this list, whatever the activity says.
 */
const SERVICE_HOSTS = [
  "smba.trafficmanager.net",
  "smba.infra.gcc.teams.microsoft.com",
  "smba.infra.gov.teams.microsoft.us",
  "smba.infra.dod.teams.microsoft.us",
] as const;

/** The service an answer goes to (one of Microsoft's hosts, and the path the activity gives), or null. */
export function serviceOf(url: unknown): { host: (typeof SERVICE_HOSTS)[number]; path: string } | null {
  try {
    const u = new URL(String(url ?? ""));
    const host = SERVICE_HOSTS.find((h) => h === u.hostname);
    if (u.protocol !== "https:" || u.port || !host) return null;
    const path = u.pathname.split("/").filter(Boolean).map((p) => encodeURIComponent(decodeURIComponent(p))).join("/");
    return { host, path: path ? `/${path}/` : "/" };
  } catch {
    return null;
  }
}

/** Sends a message to the conversation an activity came from, as an answer to it. */
export async function answer(activity: Row, message: Row) {
  const service = serviceOf(activity.serviceUrl);
  if (!service) throw new Error("Invalid service URL");
  const conv = encodeURIComponent(String(activity.conversation?.id ?? ""));
  const url = `https://${service.host}${service.path}v3/conversations/${conv}/activities/${encodeURIComponent(String(activity.id ?? ""))}`;
  const res = await teamsTransport.fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${await connectorToken()}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "message", replyToId: activity.id, ...message }),
  });
  if (!res.ok) throw new Error(`Teams answered ${res.status}`);
}

// ----- Cards --------------------------------------------------------------------------------------------------------

/** Text for an Adaptive Card's Markdown: its characters escaped. */
const md = (s: string) => s.replace(/([\\[\]*_`~>#])/g, "\\$1");
const adaptive = (body: object[], actions: object[] = []) => ({
  contentType: "application/vnd.microsoft.card.adaptive",
  content: { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", body, ...(actions.length ? { actions } : {}) },
});

const facts = (c: Card, lang: Locale) =>
  [c.column, c.owner, c.due ? tr(lang, "due {date}", { date: c.due }) : null].filter(Boolean).join(" · ");

/** A task in a card: its key (a link), title and facts, and a Done button when the person may finish it. */
export function taskBlocks(c: Card, lang: Locale, withDone = true): object[] {
  const title = c.title === null ? tr(lang, "(confidential)") : md(c.title);
  const more = facts(c, lang);
  return [{
    type: "Container", separator: true,
    items: [
      { type: "TextBlock", wrap: true, text: `**[${c.key}](${c.url})** ${title}${c.done ? " ✓" : ""}` },
      ...(more ? [{ type: "TextBlock", wrap: true, isSubtle: true, spacing: "None", text: md(more) }] : []),
      ...(withDone && c.canFinish
        ? [{ type: "ActionSet", actions: [{ type: "Action.Submit", title: tr(lang, "Mark as done"), data: { action: "done", taskId: c.id } }] }]
        : []),
    ],
  }];
}

/** The answer to a command, as an Adaptive Card. */
export function teamsReply(r: Reply, lang: Locale): Row {
  // A line a block: a text block's Markdown joins single lines.
  const body: object[] = r.text.split("\n").map((line, i) => ({ type: "TextBlock", wrap: true, ...(i ? { spacing: "None" } : {}), text: md(line) }));
  for (const c of r.cards ?? []) body.push(...taskBlocks(c, lang));
  const actions = r.linkUrl ? [{ type: "Action.OpenUrl", title: tr(lang, "Link my account"), url: r.linkUrl }] : [];
  return { summary: r.text.slice(0, 200), attachments: [adaptive(body, actions)] };
}

/** Text without its markup: tags taken out, then any "<" or ">" left (the text goes into cards, never into HTML). */
const stripTags = (s: string, by: string) => s.replace(/<[^>]*>/g, by).replace(/[<>]/g, "");
const entities = (s: string) => s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

/** The text of a message to the bot: mentions of it and markup taken out. */
export function commandText(activity: Row): string {
  return entities(stripTags(String(activity.text ?? "").replace(/<at>[^<]*<\/at>/gi, " "), " "))
    .replace(/^\s*\/?taskspipes\b/i, "")
    .trim();
}

/** The text of a message, from its HTML. */
const messageText = (html: unknown) => entities(stripTags(String(html ?? "").replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n"), ""));

/** Who sent an activity: their Microsoft Entra ID in their tenant. */
export function teamsUser(activity: Row): ChatUser {
  return {
    provider: "teams",
    workspace: String(activity.conversation?.tenantId ?? activity.channelData?.tenant?.id ?? ""),
    externalId: String(activity.from?.aadObjectId ?? activity.from?.id ?? ""),
    name: String(activity.from?.name ?? ""),
  };
}

const personal = (activity: Row) => activity.conversation?.conversationType === "personal";

// ----- Activities ---------------------------------------------------------------------------------------------------

/** A message to the bot, or the Done button of a card: answered through the Bot Connector. */
async function onMessage(app: FastifyInstance, activity: Row) {
  const who = teamsUser(activity);
  const p = await linkedPerson(who);
  const lang = p?.lang ?? instanceLang();
  if (!personal(activity)) {
    await answer(activity, teamsReply({ text: tr(lang, "Write to me in a personal chat: your tasks, and the link to your account, stay between us.") }, lang));
    return;
  }
  if (activity.value?.action === "done" && p) {
    const t = await taskById(String(activity.value.taskId ?? ""), p);
    let r: Reply;
    try {
      if (!t) throw new Error(tr(p.lang, "Task not found"));
      const card = await finishFromChat(app, p, t);
      r = { text: tr(p.lang, "Task {key} is done.", { key: card.key }), cards: [card] };
    } catch (err) {
      r = { text: tr(p.lang, "That did not work: {error}", { error: (err as Error).message }) };
    }
    await answer(activity, teamsReply(r, p.lang));
    return;
  }
  const r = await runCommand(app, who, commandText(activity), "");
  await answer(activity, teamsReply(r, (await linkedPerson(who))?.lang ?? lang));
}

/** The bot added to a personal chat: it says how to use it (and gives the link when the account is not linked). */
async function onInstalled(app: FastifyInstance, activity: Row) {
  const botAdded = (activity.membersAdded ?? []).some((m: Row) => m.id === activity.recipient?.id);
  if (!botAdded || !personal(activity)) return;
  const who = teamsUser(activity);
  const r = await runCommand(app, who, "", "");
  await answer(activity, teamsReply(r, (await linkedPerson(who))?.lang ?? instanceLang()));
}

/** The form of the message action: title and description from the message, and the pipe. */
function createForm(p: Person, pipes: { id: string; name: string; space: string }[], text: string): Row {
  const [first = "", ...rest] = text.trim().split("\n");
  return adaptive([
    { type: "Input.Text", id: "title", label: tr(p.lang, "Title"), isRequired: true, maxLength: 300, value: first.trim().slice(0, 300) },
    { type: "Input.Text", id: "description", label: tr(p.lang, "Description"), isMultiline: true, value: rest.join("\n").trim().slice(0, 3000) },
    ...(pipes.length ? [{
      type: "Input.ChoiceSet", id: "pipe", label: tr(p.lang, "Pipe"), value: pipes[0].id,
      choices: pipes.map((x) => ({ title: (x.space ? `${x.space} › ${x.name}` : x.name).slice(0, 75), value: x.id })),
    }] : []),
  ], [{ type: "Action.Submit", title: tr(p.lang, "Create") }]);
}

/** An invoke activity (message action, link preview): its answer is the HTTP response. */
async function onInvoke(app: FastifyInstance, activity: Row): Promise<Row> {
  const who = teamsUser(activity);
  const p = await linkedPerson(who);
  const lang = p?.lang ?? instanceLang();
  const v = activity.value ?? {};
  const linkFirst = tr(lang, "Link your chat account to TasksPipes first: open this link, signed in to TasksPipes.");
  switch (activity.name) {
    case "composeExtension/fetchTask": {
      // The form is seen by the person only: the link to link the account may show there.
      const card = p
        ? createForm(p, await pipesFor(p), messageText(v.messagePayload?.body?.content))
        : adaptive([{ type: "TextBlock", wrap: true, text: md(linkFirst) }], [{ type: "Action.OpenUrl", title: tr(lang, "Link my account"), url: linkUrl(who) }]);
      return { task: { type: "continue", value: { title: tr(lang, "New task"), width: "medium", height: "medium", card } } };
    }
    case "composeExtension/submitAction": {
      if (!p) return { task: { type: "message", value: linkFirst } };
      const d = v.data ?? {};
      try {
        const card = await createFromChat(app, p, {
          title: String(d.title ?? "").trim(),
          description: String(d.description ?? ""),
          pipeId: typeof d.pipe === "string" && d.pipe ? d.pipe : null,
        });
        return { task: { type: "message", value: tr(p.lang, "Task {key} created.", { key: card.key }) } };
      } catch (err) {
        return { task: { type: "message", value: tr(p.lang, "That did not work: {error}", { error: (err as Error).message }) } };
      }
    }
    case "composeExtension/queryLink": {
      const id = taskIdInUrl(String(v.url ?? ""));
      const t = p && id ? await taskById(id, p) : null;
      if (!p || !t || isConfidential(t)) return { composeExtension: { type: "result", attachmentLayout: "list", attachments: [] } };
      const c = await cardOf(t, p);
      return {
        composeExtension: {
          type: "result", attachmentLayout: "list",
          attachments: [{
            ...adaptive(taskBlocks(c, p.lang, false)),
            preview: { contentType: "application/vnd.microsoft.card.thumbnail", content: { title: `${c.key} ${c.title ?? ""}`.trim(), text: facts(c, p.lang) } },
          }],
        },
      };
    }
    default:
      return {};
  }
}

/** What Teams sends to the bot. Messages are answered after the HTTP response, invokes in it. */
export async function teamsActivity(app: FastifyInstance, activity: Row, log: FastifyBaseLogger): Promise<Row | null> {
  if (activity.type === "invoke") return onInvoke(app, activity);
  const run = activity.type === "message" ? onMessage(app, activity)
    : activity.type === "conversationUpdate" ? onInstalled(app, activity)
    : null;
  run?.catch((err) => log.warn({ err }, "Teams answer failed"));
  return null;
}

// ----- The app package to upload to Teams ---------------------------------------------------------------------------

/** The web app's icons: from its build, or its sources in development. */
function icon(name: string): Buffer {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dirs = [config.webDir, path.resolve(here, "../web"), path.resolve(here, "../../web/dist"), path.resolve(here, "../../web/public")]
    .filter((d): d is string => Boolean(d));
  for (const d of dirs) {
    const f = path.join(d, "icons", name);
    if (existsSync(f)) return readFileSync(f);
  }
  throw new Error(`Icon not found: ${name}`);
}

/** The Teams app's manifest: the bot, its commands, the message action and the link previews of this instance. */
export function teamsManifest(): Row {
  const appId = setting<string>("chat.teamsAppId");
  const host = new URL(config.appUrl).host;
  const lang = instanceLang();
  return {
    $schema: "https://developer.microsoft.com/en-us/json-schemas/teams/v1.17/MicrosoftTeams.schema.json",
    manifestVersion: "1.17",
    version: "1.0.0",
    id: appId,
    developer: {
      name: "TasksPipes",
      websiteUrl: config.appUrl,
      privacyUrl: "https://doc.taskspipes.com/self-hosting/security-and-privacy",
      termsOfUseUrl: "https://github.com/j33f/TasksPipes/blob/main/LICENSE",
    },
    name: { short: "TasksPipes", full: `TasksPipes (${host})`.slice(0, 100) },
    description: {
      short: tr(lang, "Create, list and finish your TasksPipes tasks from Teams.").slice(0, 80),
      full: tr(lang, "Write to the bot in a personal chat: new <title>, mine, TP-123, done TP-123. Make a task of a message from its menu, and see previews of links to tasks.").slice(0, 4000),
    },
    icons: { color: "color.png", outline: "outline.png" },
    accentColor: "#3AD984",
    bots: [{
      botId: appId, scopes: ["personal", "team", "groupChat"], supportsFiles: false, isNotificationOnly: false,
      commandLists: [{
        scopes: ["personal"],
        commands: [
          { title: "mine", description: tr(lang, "your tasks to do") },
          { title: "new", description: tr(lang, "a task in your Personal pipe") },
          { title: "done", description: tr(lang, "finish a task") },
          { title: "unlink", description: tr(lang, "unlink this chat account") },
        ],
      }],
    }],
    composeExtensions: [{
      botId: appId,
      commands: [{ id: "createTask", type: "action", title: tr(lang, "Create a task").slice(0, 32), context: ["message"], fetchTask: true }],
      messageHandlers: [{ type: "link", value: { domains: [host] } }],
    }],
    permissions: ["identity", "messageTeamMembers"],
    validDomains: [host],
  };
}

/** The app package: the manifest and its two icons, zipped, to upload in Teams or its admin center. */
export function teamsPackage(): Buffer {
  const zip = new ZipWriter();
  return Buffer.concat([
    ...zip.file("manifest.json", JSON.stringify(teamsManifest(), null, 2)),
    ...zip.file("color.png", icon("icon-192.png")),
    ...zip.file("outline.png", icon("teams-outline.png")),
    ...zip.end(),
  ]);
}
