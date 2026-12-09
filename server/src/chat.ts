/**
 * Webhooks posting to a chat channel (Slack, Mattermost, Microsoft Teams, Discord) through its incoming webhook: the
 * delivery of a pipe's webhook (webhooks.ts) is written as a short message, in the webhook's language, with a link to
 * the task.
 */
import { localize, tr, type Locale } from "./i18n.js";

export const FORMATS = ["json", "slack", "mattermost", "teams", "discord"] as const;
export type Format = (typeof FORMATS)[number];

/** The parts of a delivery a message uses (see payload() in webhooks.ts). */
export interface Delivery {
  event: string;
  pipe: { name: string };
  task?: { key: string; title: string; column: string | null; owner: { name: string } | null; url: string };
  sprint?: { name: string; url: string; committedPoints: number | null; completedPoints: number | null };
  actor?: { name: string };
  comment?: string | null;
}

const EXCERPT = 300;
const excerpt = (s: string) => (s.length > EXCERPT ? `${s.slice(0, EXCERPT)}…` : s);

/** What happened, in a sentence: `task` is the task's name as the channel shows a link. */
export function sentence(lang: Locale, d: Delivery, task: string): string {
  const name = d.actor?.name ?? tr(lang, "Someone");
  switch (d.event) {
    case "task.created":
      return tr(lang, "{name} created {task} in {pipe}", { name, task, pipe: d.pipe.name });
    case "task.moved":
      return tr(lang, "{name} moved {task} to {column}", { name, task, column: d.task?.column ? localize(lang, d.task.column) : d.pipe.name });
    case "task.assigned":
      return tr(lang, "{name} made {owner} the owner of {task}", { name, task, owner: d.task?.owner?.name ?? tr(lang, "nobody") });
    case "task.commented":
      return tr(lang, "{name} commented on {task}", { name, task });
    case "task.done":
      return tr(lang, "{name} finished {task}", { name, task });
    // For a sprint, `task` is the sprint's link.
    case "sprint.started":
      return tr(lang, "{name} started {sprint} in {pipe}: {points} points committed", { name, sprint: task, pipe: d.pipe.name, points: d.sprint?.committedPoints ?? 0 });
    case "sprint.closed":
      return tr(lang, "{name} closed {sprint} of {pipe}: {done} of {committed} points done", {
        name, sprint: task, pipe: d.pipe.name, done: d.sprint?.completedPoints ?? 0, committed: d.sprint?.committedPoints ?? 0,
      });
    default:
      return tr(lang, "Test message from TasksPipes, for the pipe {pipe}", { pipe: d.pipe.name });
  }
}

// Slack's text escapes &, < and >; Mattermost, Teams and Discord read Markdown, where brackets would break a link
// (and Discord hides text between || as a spoiler).
const slackText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const markdownText = (s: string) => s.replace(/([\\[\]*_`~])/g, "\\$1");
const discordText = (s: string) => s.replace(/([\\[\]*_`~|])/g, "\\$1");

/** The body posted to the channel, for a format other than "json". */
export function chatBody(format: Exclude<Format, "json">, lang: Locale, d: Delivery): object {
  const quote = d.event === "task.commented" && d.comment ? excerpt(d.comment) : null;
  return CHAT_BODIES[format](lang, d, quote);
}

/** The task's (else the sprint's) link, then the sentence with it, in a chat's own markup. */
function chatText(escape: (s: string) => string, link: (label: string, url: string) => string, lang: Locale, d: Delivery) {
  const target = d.task ? link(escape(`${d.task.key} ${d.task.title}`), d.task.url) : d.sprint ? link(escape(d.sprint.name), d.sprint.url) : "";
  return escape(sentence(lang, d, "\u0000")).replace("\u0000", target);
}

const markdownLink = (label: string, url: string) => `[${label}](${url})`;
const quoted = (s: string) => `> ${s.replace(/\n/g, "\n> ")}`;

/** The message of each chat. */
const CHAT_BODIES: Record<Exclude<Format, "json">, (lang: Locale, d: Delivery, quote: string | null) => object> = {
  slack: (lang, d, quote) => {
    const text = chatText(slackText, (label, url) => `<${url}|${label}>`, lang, d);
    const blocks = [{ type: "section", text: { type: "mrkdwn", text } }];
    if (quote) blocks.push({ type: "section", text: { type: "mrkdwn", text: quoted(slackText(quote)) } });
    return { text, blocks };
  },
  discord: (lang, d, quote) => {
    const text = chatText(discordText, markdownLink, lang, d);
    // No @everyone, role or user ping from a task's title or a comment.
    return { content: quote ? `${text}\n${quoted(discordText(quote))}` : text, allowed_mentions: { parse: [] } };
  },
  mattermost: (lang, d, quote) => {
    const text = chatText(markdownText, markdownLink, lang, d);
    return { text: quote ? `${text}\n${quoted(markdownText(quote))}` : text };
  },
  // Teams: an Adaptive Card, as Workflows incoming webhooks expect it.
  teams: (lang, d, quote) => {
    const text = chatText(markdownText, markdownLink, lang, d);
    const body: Record<string, unknown>[] = [{ type: "TextBlock", text, wrap: true }];
    if (quote) body.push({ type: "TextBlock", text: markdownText(quote), wrap: true, isSubtle: true });
    return {
      type: "message",
      attachments: [{
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body,
          ...teamsAction(lang, d),
        },
      }],
    };
  },
};

/** The card's button: open the task, else the sprint's pipe. */
function teamsAction(lang: Locale, d: Delivery) {
  if (d.task) return { actions: [{ type: "Action.OpenUrl", title: tr(lang, "Open the task"), url: d.task.url }] };
  if (d.sprint) return { actions: [{ type: "Action.OpenUrl", title: tr(lang, "Open the pipe"), url: d.sprint.url }] };
  return {};
}
