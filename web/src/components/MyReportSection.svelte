<script lang="ts">
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { relativeTime } from "../lib/constants";
  import { t } from "../lib/i18n.svelte";
  import type { MyReportSettings, Webhook } from "../lib/types";
  import Icon from "./Icon.svelte";
  import MyReportOutline from "./MyReportOutline.svelte";

  /** Settings: where one's personal daily report goes (e-mail, a URL of one's own), and a look at it. */
  let settings = $state<MyReportSettings | null>(null);
  let url = $state("");
  let format = $state<Webhook["format"]>("json");
  let shown = $state(false);
  let busy = $state(false);
  let error = $state("");

  const FORMATS: { id: Webhook["format"]; label: () => string; placeholder: string }[] = [
    { id: "json", label: () => t("Signed JSON"), placeholder: "https://example.com/hooks/my-report" },
    { id: "slack", label: () => "Slack", placeholder: "https://hooks.slack.com/services/…" },
    { id: "mattermost", label: () => "Mattermost", placeholder: "https://mattermost.example.com/hooks/…" },
    { id: "teams", label: () => "Microsoft Teams", placeholder: "https://….logic.azure.com/workflows/…" },
    { id: "discord", label: () => "Discord", placeholder: "https://discord.com/api/webhooks/…" },
  ];

  const take = (s: MyReportSettings) => {
    settings = s;
    url = s.url ?? "";
    format = s.format ?? "json";
  };
  api.get<MyReportSettings>("/me/daily-report/settings").then(take).catch((err) => (error = errorMessage(err)));

  async function save(body: Record<string, unknown>, message = t("Saved")) {
    busy = true;
    error = "";
    try {
      take(await api.put<MyReportSettings>("/me/daily-report/settings", body));
      app.toast(message);
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  async function test() {
    busy = true;
    error = "";
    try {
      const r = await api.post<{ status: number | null; error: string | null }>("/me/daily-report/test");
      app.toast(r.error ? t("Not delivered: {error}", { error: r.error }) : t("Report sent"), r.error ? "error" : undefined);
      take(await api.get<MyReportSettings>("/me/daily-report/settings"));
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    return save({ url: url.trim(), format });
  };
</script>

<div class="section">
  <div class="section-title"><Icon name="mail" />{t("My daily report")}</div>
  <p class="small">{t("What you did each day, yourself or through your AI agent (marked “via AI”), by team and pipe: sent at the report hour when you did something.")}</p>
  <button type="button" class="btn ghost small" onclick={() => (app.dialog = "myReport")}>{t("See my report")}</button>
  {#if settings}
    {#if settings.mail}
      <label class="check">
        <input type="checkbox" checked={settings.email} disabled={busy} onchange={(e) => save({ email: (e.currentTarget as HTMLInputElement).checked })} />
        {t("Send it to me by e-mail")}
      </label>
    {/if}
    <form class="url-form" onsubmit={submit}>
      <span class="small muted">{t("And/or post it to this address:")}</span>
      <div class="row">
        <select class="input small-select" bind:value={format} aria-label={t("Format")}>
          {#each FORMATS as f (f.id)}<option value={f.id}>{f.label()}</option>{/each}
        </select>
        <input class="input grow" type="url" placeholder={FORMATS.find((f) => f.id === format)?.placeholder ?? FORMATS[0].placeholder} bind:value={url} aria-label={t("Address")} />
        <button class="btn small" disabled={busy || (url.trim() === (settings.url ?? "") && format === settings.format)}>{t("Save")}</button>
      </div>
    </form>
    {#if settings.url}
      <div class="row small wrap">
        <button type="button" class="btn ghost small" disabled={busy} onclick={test}>{t("Test")}</button>
        <button type="button" class="btn ghost small" disabled={busy} onclick={() => save({ url: "" }, t("Address removed"))}>{t("Remove the address")}</button>
        {#if settings.last}
          <span class="muted">
            {settings.last.error
              ? t("Last sending {when}: failed ({error})", { when: relativeTime(settings.last.at), error: settings.last.error })
              : t("Last sending {when}: delivered", { when: relativeTime(settings.last.at) })}
          </span>
        {/if}
      </div>
      {#if settings.format === "json"}
        <div class="small">
          {t("Secret")}:
          {#if shown}<code>{settings.secret}</code>{:else}<button type="button" class="btn ghost small" onclick={() => (shown = true)}>{t("Show")}</button>{/if}
          <button type="button" class="btn ghost small" disabled={busy} onclick={() => save({ newSecret: true })}>{t("New secret")}</button>
        </div>
      {/if}
    {/if}
    <MyReportOutline />
  {/if}
  {#if error}<p class="error-text small">{error}</p>{/if}
</div>

<style>
  .section { margin-top: 24px; }
  .url-form { margin: 8px 0; display: flex; flex-direction: column; gap: 4px; }
  .url-form .row { gap: 6px; }
  .small-select { width: auto; min-height: 32px; font-size: 14px; }
  .check { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
</style>
