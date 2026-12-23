/**
 * Tools whose sub-tasks are tasks like the others (ClickUp, Linear, Todoist, Wrike): each task here keeps those under
 * it, at any depth, as its sub-tasks, and receives what they hold besides a title. Planner, which has none, uses it too.
 */
import { tr, type Locale } from "./i18n.js";
import {
  guessStatus,
  type Source, type SourceAttachment, type SourceComment, type SourceField, type SourcePerson, type SourceProject, type SourceSprint, type SourceStatus,
  type SourceTask, type SourceTime, type SourceValue,
} from "./migrate.js";
import { POINT_NAMES, asNumber, partText, unique } from "./migrate-values.js";
import { norm } from "./pipe-io.js";

/** A task as a tool gives it, its sub-tasks being tasks that name it as their parent. */
export interface TreeItem {
  id: string;
  parent: string | null;
  name: string;
  description: string;
  status: string;
  type: string | null;
  assignees: SourcePerson[];
  dueDate: string | null;
  startDate: string | null;
  priority: number | null;
  points: number | null;
  tags: string[];
  checklist: { text: string; done: boolean }[];
  waitsFor: string[];
  blocks: string[];
  related: string[];
  comments: SourceComment[];
  attachments: SourceAttachment[];
  fields: Record<string, SourceValue>;
  estimateMinutes: number | null;
  /** Id of a sprint of the project. */
  sprint?: string | null;
  repeats?: SourceTask["repeats"];
  /** Tracked time; `key` tells an entry given twice. */
  time: (Omit<SourceTime, "person"> & { person: SourcePerson | null; key?: string })[];
}

/** A project (a list, a team…) with all its tasks, at any depth. */
export interface TreeProject {
  id: string;
  name: string;
  /** What tells it from another list of the same name. */
  within: string;
  description?: string;
  statuses: SourceStatus[];
  fields: SourceField[];
  items: TreeItem[];
  sprints?: SourceSprint[];
}

// ---------------------------------------------------------------------------
// Tasks

/** Lines a task holds here; the sub-tasks past them become tasks related to it. */
const MAX_LINES = 200;

/** The sub-tasks under a task, each with the names above it. */
function descendants(id: string, children: Map<string, TreeItem[]>, above = "", seen = new Set([id])): { item: TreeItem; path: string }[] {
  return (children.get(id) ?? []).flatMap((c) => {
    if (seen.has(c.id)) return [];
    seen.add(c.id);
    const path = above ? `${above} › ${c.name}` : c.name;
    return [{ item: c, path }, ...descendants(c.id, children, path, seen)];
  });
}

/** The top tasks of a list: those without a parent in it, and one of each ring of parents (a damaged file). */
function topItems(items: TreeItem[]): TreeItem[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  const reached = new Set<string>();
  const top: TreeItem[] = [];
  const climb = (i: TreeItem) => {
    const seen = new Set<string>();
    while (i.parent && byId.has(i.parent) && !seen.has(i.id) && !reached.has(i.id)) {
      seen.add(i.id);
      i = byId.get(i.parent)!;
    }
    for (const id of seen) reached.add(id);
    if (!reached.has(i.id) || seen.has(i.id)) {
      reached.add(i.id);
      return i;
    }
    return null;
  };
  for (const i of items) {
    const found = climb(i);
    if (found) top.push(found);
  }
  return top;
}

/** A sub-task's line: its name, who had it and when it was due. */
function subtaskText({ item, path }: { item: TreeItem; path: string }): string {
  const more = [...item.assignees.map((a) => a.name), item.dueDate, item.repeats?.text].filter(Boolean).join(", ");
  return `${path.slice(0, 400)}${more ? ` (${more.slice(0, 95)})` : ""}`;
}

/**
 * Projects as a Source, sub-tasks being folded into the task they are under. `prefix` starts the ids of the tasks,
 * `created` names the field holding their creation date (the value "<prefix>-created" of an item's fields).
 */
export function treeSource(projects: TreeProject[], { prefix, created }: { prefix: string; created: string }, lang: Locale): Source {
  const taskId = (id: string) => `${prefix}:${id}`;
  const people = new Map<string, SourcePerson>();
  // The task that now stands for each sub-task, in any of the lists.
  const standsFor = new Map<string, string>();
  const over = (p: TreeProject, name: string) => {
    const s = p.statuses.find((x) => norm(x.name) === norm(name));
    return ["done", "abandoned"].includes(s?.status ?? guessStatus(name));
  };
  const folded = projects.map((p) => {
    const children = Map.groupBy(p.items.filter((i) => i.parent), (i) => i.parent!);
    return topItems(p.items).map((i) => {
      const all = descendants(i.id, children);
      const room = Math.max(0, MAX_LINES - i.checklist.length);
      const kept = all.slice(0, room);
      for (const c of kept) standsFor.set(c.item.id, i.id);
      return { item: i, kept, rest: all.slice(room) };
    });
  });

  const out = projects.map((p, n): SourceProject => {
    const typed = p.items.some((i) => i.type);
    // A number field named "Story points" gives the points, unless the tool's own are used.
    const pointField = p.items.some((i) => i.points !== null) ? undefined
      : p.fields.find((f) => ["points", ...POINT_NAMES].includes(norm(f.name)) && p.items.every((i) => i.fields[f.id] === undefined || asNumber(i.fields[f.id]) !== null));
    const order = new Map([...(p.sprints ?? [])].sort((a, b) => (a.startsOn ?? "9999").localeCompare(b.startsOn ?? "9999")).map((s, n) => [s.id, n]));
    /** Its sprint, else the last one of its sub-tasks. */
    const sprintOf = (all: { item: TreeItem }[]) =>
      all[0].item.sprint ?? all.map((c) => c.item.sprint).filter((s): s is string => Boolean(s)).sort((a, b) => (order.get(b) ?? -1) - (order.get(a) ?? -1))[0] ?? null;
    const task = (i: TreeItem, name: string, kept: { item: TreeItem; path: string }[], parent: string | null): SourceTask => {
      const all = [{ item: i, path: "" }, ...kept];
      const links = (pick: (x: TreeItem) => string[]) => unique(all.flatMap((c) => pick(c.item)).map((id) => standsFor.get(id) ?? id)).filter((id) => id !== i.id).map(taskId);
      const lines = [
        ...i.checklist,
        ...kept.map((c) => ({ text: subtaskText(c), done: over(p, c.item.status) })),
        ...kept.flatMap((c) => c.item.checklist.map((l) => ({ text: `${c.path} › ${l.text}`, done: l.done }))),
      ].map((l) => ({ text: l.text.slice(0, 500), done: l.done }));
      const fields: Record<string, SourceValue> = { ...i.fields };
      if (pointField) delete fields[pointField.id];
      if (i.assignees.length > 1) fields[`${prefix}-others`] = i.assignees.slice(1).map((a) => a.name).join(", ");
      const estimate = all.reduce((sum, c) => sum + (c.item.estimateMinutes ?? 0), 0);
      const time = new Map<string, SourceTime>();
      for (const [at, e] of all.flatMap((c) => c.item.time).entries()) {
        if (e.person) people.set(e.person.id, e.person);
        time.set(e.key ?? `n${at}`, { person: e.person?.id ?? null, date: e.date, minutes: e.minutes });
      }
      if (i.assignees[0]) people.set(i.assignees[0].id, i.assignees[0]);
      return {
        id: taskId(i.id),
        title: name,
        description: [
          i.description,
          ...kept.filter((c) => c.item.description).map((c) => partText(c.path, c.item.description)),
          lines.slice(MAX_LINES).map((l) => `- [${l.done ? "x" : " "}] ${l.text.replace(/\s+/g, " ")}`).join("\n"),
        ].filter(Boolean).join("\n\n"),
        status: i.status,
        assignee: i.assignees[0]?.id ?? null,
        dueDate: i.dueDate,
        startDate: i.startDate,
        priority: i.priority,
        points: pointField && i.fields[pointField.id] !== undefined ? asNumber(i.fields[pointField.id]) : all.some((c) => c.item.points !== null) ? all.reduce((sum, c) => sum + (c.item.points ?? 0), 0) : null,
        labels: unique(i.tags),
        items: lines.slice(0, MAX_LINES),
        comments: all.flatMap((c) => c.item.comments.map((x) => (c.path ? { ...x, text: partText(c.path, x.text) } : x)))
          .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "")),
        attachments: all.flatMap((c) => c.item.attachments),
        fields,
        ...(typed ? { type: i.type ?? tr(lang, "Task") } : {}),
        estimateMinutes: estimate || null,
        ...(p.sprints ? { sprint: sprintOf(all) } : {}),
        ...(i.repeats ? { repeats: i.repeats } : {}),
        time: [...time.values()],
        waitsFor: links((x) => x.waitsFor),
        blocks: links((x) => x.blocks),
        // A sub-task whose parent is in another list is a task related to it.
        related: unique([...links((x) => x.related), ...[parent, i.parent].filter((x): x is string => Boolean(x)).map((x) => taskId(standsFor.get(x) ?? x))]).filter((x) => x !== taskId(i.id)),
      };
    };
    const tasks = folded[n].flatMap(({ item, kept, rest }) => [task(item, item.name, kept, null), ...rest.map((c) => task(c.item, c.path, [], item.id))]);
    const statuses = [...p.statuses];
    for (const t of tasks) if (!statuses.some((s) => norm(s.name) === norm(t.status))) statuses.push({ name: t.status, status: guessStatus(t.status) });
    const fields: SourceField[] = [
      { id: `${prefix}-id`, name: "ID", type: "text" },
      { id: `${prefix}-others`, name: tr(lang, "Other assignees"), type: "text" },
      ...p.fields,
      { id: `${prefix}-created`, name: created, type: "date" },
    ];
    // A first list may just be named "List" (ClickUp): such names, and those several lists have, say where the list is.
    const same = projects.filter((x) => norm(x.name) === norm(p.name)).length > 1 || norm(p.name) === "list";
    return {
      id: p.id, name: same && p.within ? `${p.within} › ${p.name}` : p.name, statuses, fields: fields.filter((f) => tasks.some((t) => t.fields[f.id] !== undefined)), tasks,
      ...(p.description ? { description: p.description } : {}),
      ...(p.sprints ? { sprints: p.sprints.filter((s) => tasks.some((t) => t.sprint === s.id)) } : {}),
    };
  });
  return { people: [...people.values()], projects: out };
}
