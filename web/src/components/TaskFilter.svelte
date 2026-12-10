<script lang="ts">
  /**
   * The filter of a list of tasks: the text typed (matched by the page), a broom that clears it, and, when the instance
   * has an AI, a smart filter that asks it which of the tasks on screen match the request by meaning. `smart` holds the
   * ids it kept (null: no smart filter); typing again, or the broom, drops it.
   */
  import Broom from "@lucide/svelte/icons/broom";
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  let {
    value = $bindable(""),
    smart = $bindable(null),
    taskIds,
    canAsk = true,
    class: klass = "",
  }: { value: string; smart: string[] | null; taskIds: string[]; canAsk?: boolean; class?: string } = $props();

  let input: HTMLInputElement | undefined = $state();
  let asking = $state(false);
  const offered = $derived(Boolean(app.me?.features.ai) && canAsk);

  function clear() {
    value = "";
    smart = null;
    input?.focus();
  }

  async function ask() {
    const request = value.trim();
    if (!request || asking) return;
    asking = true;
    try {
      const res = await api.post<{ ids: string[]; skipped: number }>("/search/filter", { request, taskIds });
      // Typed again meanwhile: the answer is for another request.
      if (value.trim() !== request) return;
      smart = res.ids;
      if (res.skipped) app.toast(t("{n} confidential tasks were left out: the AI never sees them.", { n: res.skipped }));
    } catch (err) {
      app.toast(errorMessage(err), "error");
    } finally {
      asking = false;
    }
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && (value || smart)) {
      e.stopPropagation();
      clear();
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && offered) {
      e.preventDefault();
      ask();
    }
  }
</script>

<div class="task-filter {klass}">
  <div class="field">
    <input bind:this={input} class="input" class:smart={smart !== null} placeholder={t("Filter…")} aria-label={t("Filter…")}
      bind:value oninput={() => (smart = null)} {onkeydown} />
    {#if value || smart !== null}
      <button type="button" class="clear" title={t("Clear the filter")} aria-label={t("Clear the filter")} onclick={clear}>
        <Broom size={16} strokeWidth={1.8} />
      </button>
    {/if}
  </div>
  {#if offered && value.trim()}
    <button type="button" class="btn neutral small ask" class:on={smart !== null} disabled={asking}
      title={t("Ask the AI which tasks match, by meaning (Ctrl+Enter)")} aria-pressed={smart !== null} onclick={ask}>
      <Icon name="sparkles" size={14} />{asking ? t("Filtering…") : t("Smart filter")}
    </button>
  {/if}
</div>

<style>
  .task-filter { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
  .field { position: relative; flex: 1 1 auto; min-width: 0; display: flex; }
  .field .input { width: 100%; padding-right: 30px; }
  .field .input.smart { border-color: var(--accent); }
  .clear {
    position: absolute; right: 4px; top: 50%; transform: translateY(-50%);
    display: inline-flex; align-items: center; justify-content: center;
    width: 24px; height: 24px; padding: 0; border: 0; border-radius: 4px;
    background: transparent; color: var(--text-tertiary); cursor: pointer;
  }
  .clear:hover, .clear:focus-visible { color: var(--text); background: var(--list-hover); }
  .ask { white-space: nowrap; }
  .ask.on { box-shadow: inset 0 0 0 1px var(--accent); color: var(--accent); }
</style>
