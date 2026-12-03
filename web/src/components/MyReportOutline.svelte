<script lang="ts">
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { relativeTime } from "../lib/constants";
  import { t } from "../lib/i18n.svelte";
  import { router, setParams } from "../lib/router.svelte";
  import type { MyOutlineSettings } from "../lib/types";

  /**
   * One's daily report published to Outline too, with one's own Outline account (connected with OAuth, or an API
   * key), in a collection or under a document: year › quarter › day, one document per person or one shared per day.
   * Connecting goes to Outline's page, then back to the app with the settings open (?my_report_outline=connected or
   * ?my_report_outline_error).
   */
  let settings = $state<MyOutlineSettings | null>(null);
  let loaded = $state(false);
  let editing = $state(false);
  let busy = $state(false);
  let error = $state("");
  let place = $state("");
  let mode = $state<MyOutlineSettings["mode"]>("person");
  let apiKey = $state("");
  const canConnect = $derived(Boolean(app.me?.features.outlineConnect));
  const now = new Date();
  const example = `${now.getFullYear()} › ${t("Q{n}", { n: Math.floor(now.getMonth() / 3) + 1 })}`;

  // Back from Outline: says how the connection went, once.
  const connected = router.params.get("my_report_outline") === "connected";
  const returnedError = router.params.get("my_report_outline_error");
  if (connected || returnedError !== null) {
    setParams({ my_report_outline: null, my_report_outline_error: null }, { replace: true });
    if (connected) app.toast(t("Outline account connected"));
    else error = returnedError ?? "";
  }

  api.get<MyOutlineSettings | null>("/me/daily-report/outline")
    .then((s) => (settings = s))
    .catch(() => (settings = null))
    .finally(() => (loaded = true));

  function edit() {
    place = settings?.placeUrl ?? "";
    mode = settings?.mode ?? "person";
    apiKey = "";
    error = "";
    editing = true;
  }

  // The place is sent only when changed: a kept one is not looked up again.
  const choices = () => ({ mode, ...(place.trim() !== (settings?.placeUrl ?? "") ? { place: place.trim() } : {}) });

  async function save(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    error = "";
    try {
      settings = await api.put<MyOutlineSettings>("/me/daily-report/outline", { ...choices(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
      editing = false;
      app.toast(t("Saved"));
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  /** Off to Outline to connect one's account; the choices are saved when it sends one back. */
  async function connect() {
    busy = true;
    error = "";
    try {
      location.assign((await api.post<{ url: string }>("/me/daily-report/outline/connect", { place: place.trim(), mode })).url);
    } catch (err) {
      error = errorMessage(err);
      busy = false;
    }
  }

  async function stop() {
    busy = true;
    error = "";
    try {
      await api.del("/me/daily-report/outline");
      settings = null;
      app.toast(t("Publishing to Outline stopped"));
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }
</script>

{#if loaded && !app.noOutline}
  <div class="outline">
    <span class="small muted">{t("And/or publish it in Outline:")}</span>
    {#if editing}
      <form onsubmit={save}>
        <label class="check"><input type="radio" name="my-outline-mode" value="person" bind:group={mode} />{t("One document per day of mine")}</label>
        <label class="check"><input type="radio" name="my-outline-mode" value="day" bind:group={mode} />{t("One document per day, shared with those who publish there")}</label>
        <label class="field">
          <span class="small muted">{t("Collection or document")}</span>
          <input class="input" required bind:value={place} placeholder={t("Address of an Outline collection or document")} />
          <span class="small muted">{t("Filed by year, then quarter: {path}.", { path: example })}</span>
        </label>
        {#if canConnect}
          <div class="row">
            <button type="button" class="btn small" disabled={busy || !place.trim()} onclick={connect}>{t("Connect with Outline")}</button>
            <span class="small muted">{t("Your reports are published as your Outline account.")}</span>
          </div>
        {/if}
        <label class="field">
          <span class="small muted">{canConnect ? t("Or an Outline API key") : t("Outline API key")}</span>
          <input class="input" type="password" autocomplete="off" bind:value={apiKey} required={!settings && !canConnect}
            placeholder={settings ? t("Leave empty to keep the current key") : "ol_api_…"} />
        </label>
        <div class="row">
          <button class="btn small" disabled={busy || !place.trim() || (!settings && !apiKey.trim())}>{t("Save")}</button>
          <button type="button" class="btn ghost small" disabled={busy} onclick={() => (editing = false)}>{t("Cancel")}</button>
        </div>
      </form>
    {:else if settings}
      <p class="small">
        {settings.mode === "day" ? t("One document per day, shared, in") : t("One document per day of mine, in")}
        {#if settings.placeUrl}<a href={settings.placeUrl} target="_blank" rel="noopener">{settings.placeTitle}</a>{:else}{settings.placeTitle}{/if}
        {#if settings.outlineUser}· {t("as {name}", { name: settings.outlineUser })}{/if}
      </p>
      {#if settings.keyRefused}
        <p class="error-text small">{t("Outline refused your account: connect it again to start again.")}</p>
      {:else if settings.lastError && settings.lastErrorAt}
        <p class="error-text small">{t("Last attempt {when}: {error}", { when: relativeTime(settings.lastErrorAt), error: settings.lastError })}</p>
      {:else if settings.lastExportAt}
        <p class="small muted">
          {t("Last published {when}", { when: relativeTime(settings.lastExportAt) })}
          {#if settings.lastExportUrl}· <a href={settings.lastExportUrl} target="_blank" rel="noopener">{t("Open")}</a>{/if}
        </p>
      {/if}
      <div class="row">
        <button type="button" class="btn ghost small" disabled={busy} onclick={edit}>{t("Change")}</button>
        <button type="button" class="btn ghost small" disabled={busy} onclick={stop}>{t("Stop publishing in Outline")}</button>
      </div>
    {:else}
      <div><button type="button" class="btn ghost small" onclick={edit}>{t("Publish it in Outline")}</button></div>
    {/if}
    {#if error}<p class="error-text small">{error}</p>{/if}
  </div>
{/if}

<style>
  .outline { margin-top: 12px; display: flex; flex-direction: column; gap: 6px; }
  form { display: flex; flex-direction: column; gap: 8px; }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .check { display: flex; align-items: center; gap: 8px; }
  .row { gap: 6px; flex-wrap: wrap; align-items: center; }
  p { margin: 0; }
</style>
