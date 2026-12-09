import { STATUS_BY_ID, formatDate } from "./constants";
import type { EventSide, TaskEvent } from "./types";
import { t } from "./i18n.svelte";
import { gitKindLabel } from "./git";
import { pointsText, priorityName } from "./labels";
import { formatWork } from "./worklog";

/** "#12 “Title”" for a pull/merge request, "“Title”" for a commit. */
const gitRef = (e: TaskEvent) => {
  const d = e.details;
  const num = d?.number ? `${d.kind === "merge_request" ? "!" : "#"}${d.number} ` : "";
  return `${num}“${d?.title ?? ""}”`;
};

/** What a pull/merge request did (GitHub / GitLab actions, shown with t()). */
export const GIT_ACTIONS: Record<string, string> = {
  opened: "opened", reopened: "reopened", ready_for_review: "ready for review", converted_to_draft: "back to draft",
  merged: "merged", closed: "closed", pushed: "pushed", update: "updated",
};

type Loc = NonNullable<EventSide["location"]>;

export const locLabel = (l: Loc | null) =>
  !l ? "—" : l.incoming ? t("the incoming of {name}", { name: l.spaceName }) : `${l.spaceName} › ${l.pipeName ?? t("(deleted pipe)")}`;

const statusLabel = (s: string | null) => (s ? t(STATUS_BY_ID[s as keyof typeof STATUS_BY_ID]?.label ?? s) : "—");

/** What each type of event says, after the name of who did it. */
const SUMMARIES: Partial<Record<TaskEvent["type"], (e: TaskEvent) => string>> = {
  created: (e) => t("created the task in {place}", { place: locLabel(e.to.location) }),
  sent: (e) => (e.from.location
    ? t("sent the task to {place}", { place: locLabel(e.to.location) })
    : t("created and sent the task to {place}", { place: locLabel(e.to.location) })),
  accepted: (e) => t("accepted the task in {place}", { place: locLabel(e.to.location) }),
  moved: (e) => t("moved the task to {place}", { place: locLabel(e.to.location) }),
  status: (e) => t("moved the task to “{column}”", { column: e.to.stage ?? statusLabel(e.to.status) }),
  refused: (e) => t("refused the task, sent back to {place}", { place: locLabel(e.to.location) }),
  edited: () => t("changed the title or description"),
  updated: () => t("updated the task"),
  comment: () => t("commented"),
  fields: () => t("updated the details"),
  file: (e) => (e.details?.added
    ? t("added the file “{name}”", { name: e.details.added })
    : t("removed the file “{name}”", { name: e.details?.removed ?? "" })),
  linked: (e) => t("linked the {kind} {ref}", { kind: gitKindLabel(e.details?.kind ?? "commit"), ref: gitRef(e) }),
  time: (e) => t("deleted {time} logged by {name} on {day}", {
    time: formatWork(e.details?.timeRemoved?.minutes ?? 0), name: e.details?.timeRemoved?.of ?? t("someone"), day: formatDate(e.details?.timeRemoved?.spentOn),
  }),
  dependency: (e) => {
    if (e.details?.relation) return e.details.relation === "removed" ? t("removed a related task") : t("added a related task");
    return e.details?.dependency === "removed" ? t("removed a task it waited for") : t("added a task it waits for");
  },
  checklist: (e) => t(e.details?.done ? "checked “{item}”" : "unchecked “{item}”", { item: e.details?.item ?? "" }),
};

export function eventSummary(e: TaskEvent): string {
  // The type comes from the server: only the table's own entries, never an inherited one.
  return Object.hasOwn(SUMMARIES, e.type) ? SUMMARIES[e.type]!(e) : e.type;
}

type Side = TaskEvent["to"];
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** Changes of where the task is and of its main properties: null when unchanged. On creation, the initial values. */
const MAIN_CHANGES: ((e: TaskEvent, initial: boolean) => string | null)[] = [
  (e, initial) => (!initial && (e.from.location?.spaceId !== e.to.location?.spaceId || e.from.location?.pipeId !== e.to.location?.pipeId)
    ? t("Place: {from} → {to}", { from: locLabel(e.from.location), to: locLabel(e.to.location) })
    : null),
  (e, initial) => ((initial ? !e.to.location?.incoming : e.from.status !== e.to.status && !(e.to.location?.incoming))
    ? (initial ? t("Column: {to}", { to: columnOf(e.to) }) : t("Column: {from} → {to}", { from: columnOf(e.from), to: columnOf(e.to) }))
    : null),
  (e, initial) => ((initial ? e.to.assignee : !same(owner(e.from.assignee), owner(e.to.assignee)))
    ? (initial ? t("Owner: {to}", { to: who(e.to.assignee) }) : t("Owner: {from} → {to}", { from: who(e.from.assignee), to: who(e.to.assignee) }))
    : null),
  (e, initial) => ((initial ? e.to.dueDate : e.from.dueDate !== e.to.dueDate)
    ? (initial ? t("Due date: {to}", { to: due(e.to.dueDate) }) : t("Due date: {from} → {to}", { from: due(e.from.dueDate), to: due(e.to.dueDate) }))
    : null),
  (e, initial) => ((initial ? e.to.doc : !same(e.from.doc?.id, e.to.doc?.id))
    ? (initial ? t("Outline document: {to}", { to: docTitle(e.to.doc) }) : t("Outline document: {from} → {to}", { from: docTitle(e.from.doc), to: docTitle(e.to.doc) }))
    : null),
];

const columnOf = (side: Side) => side.stage ?? statusLabel(side.status);
const owner = (a: { id: string; agent?: boolean } | null) => (a ? [a.id, Boolean(a.agent)] : null);
// Handed to the person's AI agent: "Toto (MCP)".
const who = (a: { name: string; agent?: boolean } | null) => (a ? (a.agent ? t("{name} (MCP)", { name: a.name }) : a.name) : t("nobody"));
const due = (d: string | null) => formatDate(d) || t("none");
const docTitle = (d: { title: string } | null) => d?.title ?? t("no document");
const orNone = (v: string | null, show: (v: string) => string) => (v ? show(v) : t("none"));

type Details = NonNullable<TaskEvent["details"]>;

/** Changes recorded in an event's details, in their usual order: null when absent. */
const DETAIL_CHANGES: ((d: Details, e: TaskEvent) => string | null)[] = [
  (d, e) => (e.type === "status" && d.url
    ? t("{kind} {ref}: {action}", { kind: gitKindLabel(d.kind ?? "pull_request"), ref: gitRef(e), action: t(GIT_ACTIONS[d.action ?? ""] ?? d.action ?? "") })
    : null),
  (d) => (d.estimate
    ? t("Estimate: {from} → {to}", { from: d.estimate.from ? formatWork(d.estimate.from) : t("none"), to: d.estimate.to ? formatWork(d.estimate.to) : t("none") })
    : null),
  (d) => (d.whileBlocked ? t("While it still waited for other tasks") : null),
  (d) => (d.withPipe ? t("With its whole pipe") : null),
  (d) => (d.priority ? t("Priority: {from} → {to}", { from: priorityName(d.priority.from), to: priorityName(d.priority.to) }) : null),
  (d) => (d.startDate ? t("Start date: {from} → {to}", { from: orNone(d.startDate.from, formatDate), to: orNone(d.startDate.to, formatDate) }) : null),
  (d) => (d.sprint ? t("Sprint: {from} → {to}", { from: d.sprint.from?.name ?? t("Backlog"), to: d.sprint.to?.name ?? t("Backlog") }) : null),
  (d) => {
    if (!d.points) return null;
    const line = t("Points: {from} → {to}", { from: pointsText(d.points.from), to: pointsText(d.points.to) });
    return d.poker ? `${line} (${t("Planning Poker")})` : line;
  },
  (d) => (d.labels?.added.length ? t("Labels added: {names}", { names: d.labels.added.join(", ") }) : null),
  (d) => (d.labels?.removed.length ? t("Labels removed: {names}", { names: d.labels.removed.join(", ") }) : null),
  (d) => (d.taskType ? t("Type: {from} → {to}", { from: d.taskType.from, to: d.taskType.to }) : null),
  (d) => (d.fields?.length ? t("Details: {fields}", { fields: d.fields.join(", ") }) : null),
];

/** Lists the traced fields that changed during an event (or the initial values on creation). */
export function eventChanges(e: TaskEvent): string[] {
  if (e.type === "comment" || e.type === "checklist") return [];
  if (e.type === "file") return e.details?.field ? [t("Field: {name}", { name: e.details.field })] : [];
  const initial = !e.from.location;
  const lines = [
    ...MAIN_CHANGES.map((f) => f(e, initial)),
    ...(e.details ? DETAIL_CHANGES.map((f) => f(e.details!, e)) : []),
  ];
  return lines.filter((l): l is string => Boolean(l));
}

export function eventIcon(type: TaskEvent["type"]) {
  return (
    { created: "plus", sent: "send", accepted: "check", moved: "arrow", status: "pipe", refused: "return", edited: "edit", updated: "edit", comment: "comment", fields: "edit", file: "doc", checklist: "checklist", linked: "branch", dependency: "link", time: "history" } as const
  )[type] ?? "history";
}
