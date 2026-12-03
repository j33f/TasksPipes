<script lang="ts">
  import { api, errorMessage } from "../lib/api";
  import { intlLocale, t } from "../lib/i18n.svelte";
  import type { MyReport, MyReportSection } from "../lib/types";
  import Modal from "./Modal.svelte";

  /** The personal daily report: what one did, oneself or through one's AI agent, by space and pipe. */
  let { onclose }: { onclose: () => void } = $props();

  let day = $state("");
  let report = $state<MyReport | null>(null);
  let error = $state("");

  async function load() {
    error = "";
    try {
      report = await api.get<MyReport>(`/me/daily-report${day ? `?date=${day}` : ""}`);
      day = report.day;
    } catch (err) {
      error = errorMessage(err);
    }
  }
  load();

  const SECTIONS: [MyReportSection, () => string][] = [
    ["created", () => t("Created or accepted")], ["started", () => t("Started")], ["done", () => t("Done")],
    ["blocked", () => t("Blocked")], ["dropped", () => t("Dropped")], ["inProgress", () => t("Still in progress")],
    ["stillBlocked", () => t("Still blocked")],
  ];
  const when = (iso: string) =>
    new Intl.DateTimeFormat(intlLocale(), { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
</script>

<Modal large title={t("My daily report")} {onclose}>
  <div class="row wrap toolbar">
    <label class="row">
      <span class="small muted">{t("Day")}</span>
      <input class="input date" type="date" bind:value={day} onchange={load} />
    </label>
    {#if report}
      <span class="small muted">{t("From {start} to {end}", { start: when(report.period.start), end: when(report.period.end) })}</span>
    {/if}
  </div>

  {#if error}<div class="error-text">{error}</div>{/if}

  {#if report}
    <p class="small">{t("{self} changes by you, {agent} by your AI agent (MCP).", { self: report.counts.self, agent: report.counts.agent })}</p>
    {#each report.groups as g (`${g.space.id}|${g.pipe?.id ?? ""}`)}
      <div class="group">
        <h3>
          {g.space.mine ? t("My space") : g.space.name} › {g.pipe ? g.pipe.name : t("Incoming")}
          {#if g.confidential}<span class="badge">{t("Confidential")}</span>{/if}
        </h3>
        {#each SECTIONS.filter(([s]) => g.sections[s].length) as [s, label] (s)}
          <div class="section-title">{label()}<span class="count neutral">{g.sections[s].length}</span></div>
          <ul>
            {#each g.sections[s] as task (task.id)}
              <li>
                <a href={g.pipe ? `/pipes/${g.pipe.id}?task=${task.id}` : `/?task=${task.id}`} onclick={onclose}>TP-{task.number}</a> {task.title}
                {#if task.stage}<span class="muted small"> · {task.stage}</span>{/if}
                {#if task.viaAgent}<span class="badge ai">{t("via AI")}</span>{/if}
              </li>
            {/each}
          </ul>
        {/each}
      </div>
    {:else}
      <div class="empty">{t("You changed nothing during this period.")}</div>
    {/each}
  {/if}
</Modal>

<style>
  .toolbar { margin-bottom: 12px; gap: 12px; }
  .date { min-height: 32px; }
  .group { margin-top: 18px; }
  h3 { font-size: 15px; margin: 0 0 6px; display: flex; align-items: center; gap: 8px; }
  .section-title { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text-secondary); margin: 8px 0 2px; }
  ul { margin: 0; padding-left: 18px; }
  li { margin: 2px 0; }
  .ai { margin-left: 6px; }
  .empty { color: var(--text-tertiary); padding: 16px 0; }
</style>
