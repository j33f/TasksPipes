<script lang="ts">
  import { api, errorMessage } from "../lib/api";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";
  import Markdown from "./Markdown.svelte";

  /**
   * "Rephrase" under a description being written: the instance's AI proposes a clearer version, shown below, which the
   * person takes or not. Offered once there is a title and enough text (REPHRASE_MIN on the server).
   */
  let { value = $bindable(""), title, where }: {
    value: string;
    title: string;
    /** The task, or where a new one will be made (its pipe, or none for an incoming bucket, and its type). */
    where: { taskId: string } | { pipeId: string | null; taskType: string };
  } = $props();

  const MIN = 30;
  let proposal = $state<string | null>(null);
  let busy = $state(false);
  let error = $state("");
  const ready = $derived(Boolean(title.trim()) && value.trim().length >= MIN);

  async function ask() {
    busy = true;
    error = "";
    proposal = null;
    try {
      proposal = (await api.post<{ text: string }>("/assist/rephrase", { ...where, title, text: value })).text;
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  function take() {
    value = proposal!;
    proposal = null;
  }
</script>

<div class="rephrase">
  <button type="button" class="btn ghost small" disabled={!ready || busy} onclick={ask}
    title={ready ? t("The AI proposes a clearer version; you keep it or not.") : t("Write a title and a few sentences first.")}>
    <Icon name="sparkles" size={16} />{busy ? t("The AI rephrases…") : t("Rephrase")}
  </button>
  {#if error}<span class="error-text small">{error}</span>{/if}
</div>
{#if proposal}
  <div class="callout info proposal" aria-live="polite">
    <Markdown source={proposal} />
    <div class="row" style="justify-content:flex-end; gap:8px">
      <button type="button" class="btn neutral small" onclick={() => (proposal = null)}>{t("Keep mine")}</button>
      <button type="button" class="btn small" onclick={take}>{t("Use this version")}</button>
    </div>
  </div>
{/if}

<style>
  .rephrase { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
  .proposal { margin-top: 8px; }
  .proposal :global(p:first-child) { margin-top: 0; }
</style>
