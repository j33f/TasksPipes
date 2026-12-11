/**
 * The overview of a space (portfolio): how each of its pipes is going, and how much work each person holds, week by
 * week. For its members only; archived pipes are left out.
 */
import { query } from "./db.js";

/** Weeks of the workload, the current one first. */
export const PORTFOLIO_WEEKS = 6;

export interface PortfolioTask {
  pipeId: string;
  ownerId: string | null;
  status: string;
  dueDate: string | null;
  estimateMinutes: number | null;
  points: number | null;
}
export interface PortfolioPipe {
  id: string;
  name: string;
  kind: string;
  color: string | null;
  icon: string | null;
}
export interface Person {
  id: string;
  name: string;
  avatarUrl: string | null;
}
/** A number of tasks and their estimated minutes. */
export interface Load {
  tasks: number;
  minutes: number;
}

const OPEN = (status: string) => status !== "done" && status !== "abandoned";
const DAY = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
/** The Monday of the week of a day (YYYY-MM-DD). */
export function mondayOf(day: string): string {
  const wd = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((wd + 6) % 7));
}

const empty = (): Load => ({ tasks: 0, minutes: 0 });
const add = (l: Load, t: PortfolioTask) => {
  l.tasks += 1;
  l.minutes += t.estimateMinutes ?? 0;
};

/** Per pipe: tasks open, overdue, blocked, due within 7 days, done, points; and the next due date. */
export function pipeStats(pipe: PortfolioPipe, tasks: PortfolioTask[], today: string) {
  const mine = tasks.filter((t) => t.pipeId === pipe.id && t.status !== "abandoned");
  const open = mine.filter((t) => OPEN(t.status));
  const soon = addDays(today, 7);
  const dues = open.map((t) => t.dueDate).filter((d): d is string => Boolean(d) && d! >= today).sort();
  const pts = (list: PortfolioTask[]) => list.reduce((n, t) => n + (t.points ?? 0), 0);
  const done = mine.filter((t) => t.status === "done");
  return {
    ...pipe,
    total: mine.length,
    open: open.length,
    done: done.length,
    overdue: open.filter((t) => t.dueDate && t.dueDate < today).length,
    blocked: open.filter((t) => t.status === "blocked").length,
    dueSoon: open.filter((t) => t.dueDate && t.dueDate >= today && t.dueDate <= soon).length,
    pointsOpen: pts(open),
    pointsDone: pts(done),
    nextDue: dues[0] ?? null,
  };
}

/**
 * Per person (null: nobody), the open tasks: overdue, due each week from the current one, due later, and with no due
 * date. People with nothing open are kept (members), so that a free person shows.
 */
export function workload(people: Person[], tasks: PortfolioTask[], today: string) {
  const first = mondayOf(today);
  const weeks = Array.from({ length: PORTFOLIO_WEEKS }, (_, i) => addDays(first, i * 7));
  const end = addDays(first, PORTFOLIO_WEEKS * 7);
  const rows = new Map<string | null, { overdue: Load; weeks: Load[]; later: Load; undated: Load; total: Load }>();
  const row = (id: string | null) => {
    let r = rows.get(id);
    if (!r) rows.set(id, (r = { overdue: empty(), weeks: weeks.map(empty), later: empty(), undated: empty(), total: empty() }));
    return r;
  };
  for (const p of people) row(p.id);
  for (const t of tasks) {
    if (!OPEN(t.status)) continue;
    const r = row(t.ownerId);
    add(r.total, t);
    if (!t.dueDate) add(r.undated, t);
    else if (t.dueDate < today) add(r.overdue, t);
    else if (t.dueDate >= end) add(r.later, t);
    else add(r.weeks[Math.floor((Date.parse(`${t.dueDate}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / (7 * DAY))], t);
  }
  const byId = new Map(people.map((p) => [p.id, p]));
  const out = [...rows.entries()].map(([id, r]) => ({
    person: id ? byId.get(id) ?? { id, name: "?", avatarUrl: null } : null,
    ...r,
  }));
  // The busiest first; nobody's tasks last.
  out.sort((a, b) => Number(!a.person) - Number(!b.person) || b.total.tasks - a.total.tasks || (a.person?.name ?? "").localeCompare(b.person?.name ?? ""));
  return { weeks, people: out.filter((r) => r.person || r.total.tasks) };
}

/**
 * The overview of a space for one of its members. `pipeIds`: only those pipes (of the space); otherwise all its
 * pipes still in use, but those of `exclude` (when that leaves any).
 */
export async function spacePortfolio(spaceId: string, opts: { pipeIds?: string[] | null; exclude?: string[] | null } = {}) {
  const [{ rows: pipeRows }, { rows: members }, { rows: today }] = await Promise.all([
    query(`SELECT id, name, kind, color, icon FROM pipes WHERE space_id = $1 AND archived_at IS NULL ORDER BY position, created_at`, [spaceId]),
    query(
      `SELECT u.id, u.name, u.avatar_url FROM space_members m JOIN users u ON u.id = m.user_id
       WHERE m.space_id = $1 AND u.disabled_at IS NULL ORDER BY lower(u.name)`,
      [spaceId]
    ),
    query(`SELECT current_date::text AS d`),
  ]);
  const all = pipeRows;
  const rest = all.filter((p) => !opts.exclude?.includes(p.id));
  const chosen = opts.pipeIds?.length ? all.filter((p) => opts.pipeIds!.includes(p.id)) : rest.length ? rest : all;
  const ids = chosen.map((p) => p.id);
  const { rows } = ids.length
    ? await query(
        // Done tasks count for the progress over their last 90 days only, so that an old pipe is not all "done".
        `SELECT t.pipe_id, t.status, t.due_date, t.estimate_minutes, t.points,
                COALESCE(t.assignee_id, CASE WHEN s.kind = 'user' THEN s.user_id END) AS owner_id
         FROM tasks t JOIN spaces s ON s.id = t.space_id
         WHERE t.pipe_id = ANY($1::uuid[]) AND t.status <> 'abandoned'
           AND (t.status <> 'done' OR t.updated_at > now() - interval '90 days')`,
        [ids]
      )
    : { rows: [] };
  const tasks: PortfolioTask[] = rows.map((r) => ({
    pipeId: r.pipe_id, ownerId: r.owner_id, status: r.status, dueDate: r.due_date, estimateMinutes: r.estimate_minutes, points: r.points,
  }));
  const people: Person[] = members.map((m) => ({ id: m.id, name: m.name, avatarUrl: m.avatar_url }));
  const day = today[0].d as string;
  return {
    today: day,
    pipes: all.map((p) => ({ id: p.id, name: p.name, kind: p.kind, color: p.color, icon: p.icon, chosen: ids.includes(p.id) })),
    stats: chosen.map((p) => pipeStats({ id: p.id, name: p.name, kind: p.kind, color: p.color, icon: p.icon }, tasks, day)),
    workload: workload(people, tasks, day),
  };
}
