<script lang="ts">
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { formatDate } from "../lib/constants";
  import { t, tn } from "../lib/i18n.svelte";
  import Avatar from "./Avatar.svelte";
  import PipeIcon from "./PipeIcon.svelte";

  /**
   * The overview of a space (its members only): how each pipe is going, and each person's open tasks week by week
   * (by due date), to see who is overloaded. The pipes shown are chosen here, and remembered in the browser.
   */
  let { spaceId }: { spaceId: string } = $props();

  interface Load { tasks: number; minutes: number }
  interface Stats {
    id: string; name: string; kind: string; color: string | null; icon: string | null;
    total: number; open: number; done: number; overdue: number; blocked: number; dueSoon: number;
    pointsOpen: number; pointsDone: number; nextDue: string | null;
  }
  interface Row {
    person: { id: string; name: string; avatarUrl: string | null } | null;
    overdue: Load; weeks: Load[]; later: Load; undated: Load; total: Load;
  }
  interface Portfolio {
    today: string;
    pipes: { id: string; name: string; kind: string; color: string | null; icon: string | null; chosen: boolean }[];
    stats: Stats[];
    workload: { weeks: string[]; people: Row[] };
  }

  const key = $derived(`tp:portfolio:${spaceId}`);
  const readLeftOut = (k: string): string[] => {
    try { return JSON.parse(localStorage.getItem(k) ?? "[]"); } catch { return []; }
  };
  let leftOut = $state<string[]>([]);
  $effect(() => { leftOut = readLeftOut(key); });

  let data = $state<Portfolio | null>(null);
  let error = $state("");
  $effect(() => {
    app.version;
    const q = leftOut.length ? `?exclude=${leftOut.join(",")}` : "";
    api.get<Portfolio>(`/spaces/${spaceId}/portfolio${q}`)
      .then((d) => (data = d))
      .catch((err) => (error = errorMessage(err)));
  });

  function toggle(id: string) {
    const next = leftOut.includes(id) ? leftOut.filter((x) => x !== id) : [...leftOut, id];
    // At least one pipe stays.
    if (next.length >= (data?.pipes.length ?? 0)) return;
    leftOut = next;
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* storage unavailable */ }
  }

  /** Estimated time, in hours past one. */
  const hours = (min: number) => (min < 60 ? t("{n} min", { n: min })
    : min % 60 ? t("{h} h {m}", { h: Math.floor(min / 60), m: String(min % 60).padStart(2, "0") }) : t("{h} h", { h: min / 60 }));
  const busiest = $derived(Math.max(1, ...(data?.workload.people ?? []).flatMap((r) => r.weeks.map((w) => w.tasks))));
  const heat = (n: number) => (n ? `color-mix(in srgb, var(--accent) ${Math.round(12 + (n / busiest) * 48)}%, transparent)` : "transparent");
  const pct = (s: Stats) => (s.open + s.done ? Math.round((s.done / (s.open + s.done)) * 100) : 0);
</script>

{#if error}
  <div class="callout danger">{error}</div>
{:else if data}
  <div class="portfolio">
    <div class="chips" role="group" aria-label={t("Pipes shown")}>
      {#each data.pipes as p (p.id)}
        <label class="chip" class:off={leftOut.includes(p.id)}>
          <input type="checkbox" checked={!leftOut.includes(p.id)} onchange={() => toggle(p.id)} />
          <PipeIcon pipe={p} size={14} />{p.name}
        </label>
      {/each}
    </div>

    <h2 class="title">{t("Pipes")}</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{t("Pipe")}</th>
            <th class="num">{t("Still open")}</th>
            <th class="num">{t("Overdue")}</th>
            <th class="num">{t("Blocked")}</th>
            <th class="num" title={t("Due within 7 days")}>{t("Due soon")}</th>
            <th class="num" title={t("Done in the last 90 days")}>{t("Done")}</th>
            <th>{t("Progress")}</th>
            <th class="num">{t("Points left")}</th>
            <th>{t("Next due date")}</th>
          </tr>
        </thead>
        <tbody>
          {#each data.stats as s (s.id)}
            <tr>
              <td><a class="pipe" href={`/pipes/${s.id}`}><PipeIcon pipe={s} size={16} />{s.name}</a></td>
              <td class="num">{s.open}</td>
              <td class="num" class:bad={s.overdue}>{s.overdue}</td>
              <td class="num" class:bad={s.blocked}>{s.blocked}</td>
              <td class="num">{s.dueSoon}</td>
              <td class="num">{s.done}</td>
              <td><div class="bar" title={`${pct(s)} %`}><span style="width:{pct(s)}%"></span></div></td>
              <td class="num">{s.pointsOpen || ""}</td>
              <td>{s.nextDue ? formatDate(s.nextDue) : ""}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    <h2 class="title">{t("Workload")}</h2>
    <p class="muted small">{t("Open tasks of each person by due date, with their estimated time.")}</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{t("Person")}</th>
            <th class="num">{t("Overdue")}</th>
            {#each data.workload.weeks as w, i (w)}
              <th class="num">{i === 0 ? t("This week") : t("Week of {date}", { date: formatDate(w) })}</th>
            {/each}
            <th class="num">{t("Later")}</th>
            <th class="num">{t("No due date")}</th>
            <th class="num">{t("Total")}</th>
          </tr>
        </thead>
        <tbody>
          {#each data.workload.people as r (r.person?.id ?? "nobody")}
            <tr>
              <td>
                {#if r.person}
                  <a class="person" href={`/tasks?user=${r.person.id}`}><Avatar user={r.person} size={20} />{r.person.name}</a>
                {:else}
                  <span class="muted">{t("Nobody")}</span>
                {/if}
              </td>
              <td class="num" class:bad={r.overdue.tasks}>{r.overdue.tasks || ""}</td>
              {#each r.weeks as w, i (i)}
                <td class="num" style="background:{heat(w.tasks)}"
                  title={w.tasks ? `${tn(w.tasks, "{n} task", "{n} tasks")}${w.minutes ? ` · ${hours(w.minutes)}` : ""}` : undefined}>
                  {#if w.tasks}{w.tasks}{#if w.minutes}<span class="time">{hours(w.minutes)}</span>{/if}{/if}
                </td>
              {/each}
              <td class="num">{r.later.tasks || ""}</td>
              <td class="num">{r.undated.tasks || ""}</td>
              <td class="num strong">{r.total.tasks}{#if r.total.minutes}<span class="time">{hours(r.total.minutes)}</span>{/if}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </div>
{/if}

<style>
  .portfolio { display: flex; flex-direction: column; gap: 12px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px 3px 6px; border-radius: 14px; font-size: 13px;
    border: 1px solid var(--divider); background: var(--background-secondary); cursor: pointer; user-select: none;
  }
  .chip.off { opacity: 0.5; background: none; }
  .chip input { margin: 0; }
  .title { margin: 12px 0 0; font-size: 16px; }
  .table-wrap { overflow-x: auto; border: 1px solid var(--divider); border-radius: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 6px 10px; border-bottom: 1px solid var(--divider); text-align: left; white-space: nowrap; }
  th { font-weight: 600; color: var(--text-secondary); background: var(--background-secondary); }
  tbody tr:last-child td { border-bottom: 0; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .bad { color: var(--danger, #ed2651); font-weight: 600; }
  .strong { font-weight: 600; }
  .pipe, .person { display: inline-flex; align-items: center; gap: 6px; color: var(--text); text-decoration: none; }
  .pipe:hover, .person:hover { text-decoration: underline; }
  .bar { width: 90px; height: 6px; border-radius: 3px; background: var(--background-tertiary); overflow: hidden; }
  .bar span { display: block; height: 100%; background: #2a9d63; }
  .time { display: block; font-size: 11px; color: var(--text-tertiary); }
</style>
