<script lang="ts">
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { LOCALES, t } from "../lib/i18n.svelte";
  import { BRANDS, CHOICES, LABELS, SECTIONS, SHOWN_WHEN, type Setting } from "../lib/admin-settings";


  let settings = $state<Setting[]>([]);
  let redirects = $state<{
    oauthRedirect: string; oidcRedirect: string; microsoftRedirect?: string;
    saml?: { metadata: string; acs: string }; scimUrl?: string;
    chatUrls?: { slackCommands: string; slackInteractions: string; slackEvents: string; mattermostCommands: string; teamsMessages?: string };
  } | null>(null);
  /** Values being edited, by key (lists as text, one per line). */
  let draft = $state<Record<string, unknown>>({});
  let busy = $state<string | null>(null);
  let error = $state("");

  const toDraft = (list: Setting[]) =>
    Object.fromEntries(list.map((s) => [s.key, s.kind === "secret" ? "" : s.kind === "list" ? ((s.value as string[]) ?? []).join("\n") : s.value]));

  async function load() {
    try {
      const r = await api.get<{ settings: Setting[]; oauthRedirect: string; oidcRedirect: string; microsoftRedirect?: string; saml?: { metadata: string; acs: string }; scimUrl?: string }>("/admin/settings");
      settings = r.settings;
      redirects = r;
      draft = toDraft(r.settings);
    } catch (err) {
      error = errorMessage(err);
    }
  }
  load();

  /** What changed in a section (locked settings left out; an empty secret keeps the current one). */
  function changes(section: Setting["section"]) {
    const out: Record<string, unknown> = {};
    for (const s of settings.filter((x) => x.section === section && !x.locked)) {
      const v = draft[s.key];
      if (s.kind === "secret") {
        if (v) out[s.key] = v;
      } else if (s.kind === "list") {
        const list = String(v ?? "").split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
        if (JSON.stringify(list) !== JSON.stringify(s.value ?? [])) out[s.key] = list;
      } else if (s.kind === "int") {
        if (Number(v) !== s.value) out[s.key] = Number(v);
      } else if (v !== s.value) {
        out[s.key] = v;
      }
    }
    return out;
  }

  async function save(section: Setting["section"]) {
    const body = changes(section);
    if (!Object.keys(body).length) return app.toast(t("Nothing changed"));
    busy = section;
    error = "";
    try {
      const r = await api.put<{ settings: Setting[] }>("/admin/settings", { settings: body });
      settings = r.settings;
      // This section shows what was saved; the others keep what is being typed.
      const saved = toDraft(r.settings.filter((s) => s.section === section));
      draft = { ...draft, ...saved };
      app.toast(t("Settings saved"));
      // What the instance offers may have changed (AI agents, e-mail…): this page shows it at once.
      void app.refreshMe();
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = null;
    }
  }

  async function clearSecret(s: Setting) {
    if (!confirm(t("Remove the stored value of “{name}”?", { name: t(LABELS[s.key]?.[0] ?? s.key) }))) return;
    busy = s.section;
    try {
      const r = await api.put<{ settings: Setting[] }>("/admin/settings", { settings: { [s.key]: null } });
      settings = r.settings;
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = null;
    }
  }

  async function testMail() {
    busy = "test";
    try {
      const r = await api.post<{ to: string }>("/admin/settings/test-mail");
      app.toast(t("Test e-mail sent to {email}", { email: r.to }));
    } catch (err) {
      app.toast(errorMessage(err), "error");
    } finally {
      busy = null;
    }
  }

  /** Models offered by the AI being set up (the values typed, not saved yet). */
  let aiModels = $state<{ id: string; name: string }[]>([]);

  async function findModels() {
    busy = "ai";
    try {
      aiModels = (await api.post<{ models: { id: string; name: string }[] }>("/admin/ai/models", { settings: changes("ai") })).models;
      app.toast(aiModels.length ? t("{count} models found: choose one in the Model field", { count: aiModels.length }) : t("The AI offers no model"));
    } catch (err) {
      app.toast(errorMessage(err), "error");
    } finally {
      busy = null;
    }
  }

  async function testAi() {
    busy = "ai";
    try {
      const r = await api.post<{ model: string; answer: string }>("/admin/ai/test", { settings: changes("ai") });
      app.toast(t("The AI answers ({model}): {answer}", { model: r.model, answer: r.answer }));
    } catch (err) {
      app.toast(errorMessage(err), "error");
    } finally {
      busy = null;
    }
  }

  // Fills the key fields with a fresh pair; the administrator then saves the section to use it.
  async function generateVapid() {
    busy = "push";
    try {
      const r = await api.post<{ publicKey: string; privateKey: string }>("/admin/settings/vapid-keys");
      draft["push.vapidPublicKey"] = r.publicKey;
      draft["push.vapidPrivateKey"] = r.privateKey;
      app.toast(t("A key pair was generated — review and save."));
    } catch (err) {
      app.toast(errorMessage(err), "error");
    } finally {
      busy = null;
    }
  }
</script>

{#if error}<p class="error-text" role="alert">{error}</p>{/if}
<p class="muted small">{t("Changes apply at once. A setting given by the server's environment (.env) is shown locked: change it there.")}</p>

{#each SECTIONS as section (section.id)}
  {@const list = settings.filter((s) => s.section === section.id)}
  {#if list.length}
    <section class="section" data-section={section.id}>
      <h2>{t(section.title)}</h2>
      <p class="small muted">{t(section.intro)}</p>
      {#if section.id === "outlineOauth" && redirects}<code class="redirect">{redirects.oauthRedirect}</code>{/if}
      {#if section.id === "oidc" && redirects}<code class="redirect">{redirects.oidcRedirect}</code>{/if}
      {#if section.id === "microsoft" && redirects?.microsoftRedirect}<code class="redirect">{redirects.microsoftRedirect}</code>{/if}
      {#if section.id === "saml" && redirects?.saml}
        <dl class="sso-urls">
          <dt>{t("Entity ID and metadata")}</dt><dd><code>{redirects.saml.metadata}</code></dd>
          <dt>{t("Reply URL (ACS)")}</dt><dd><code>{redirects.saml.acs}</code></dd>
        </dl>
      {/if}
      {#if section.id === "scim" && redirects?.scimUrl}<code class="redirect">{redirects.scimUrl}</code>{/if}
      {#if section.id === "chat" && redirects?.chatUrls}
        <dl class="chat-urls small">
          <dt>{t("Slack slash command")}</dt><dd><code>{redirects.chatUrls.slackCommands}</code></dd>
          <dt>{t("Slack interactivity")}</dt><dd><code>{redirects.chatUrls.slackInteractions}</code></dd>
          <dt>{t("Slack events (link_shared)")}</dt><dd><code>{redirects.chatUrls.slackEvents}</code></dd>
          <dt>{t("Mattermost slash command")}</dt><dd><code>{redirects.chatUrls.mattermostCommands}</code></dd>
          {#if redirects.chatUrls.teamsMessages}
            <dt>{t("Teams messaging endpoint")}</dt><dd><code>{redirects.chatUrls.teamsMessages}</code></dd>
          {/if}
        </dl>
        {#if settings.find((x) => x.key === "chat.teamsAppId")?.value}
          <p class="small"><a class="btn neutral small" href="/api/admin/settings/teams-app" download>{t("Download the Teams app")}</a></p>
        {/if}
      {/if}
      {#each list.filter((x) => SHOWN_WHEN[x.key]?.(draft) ?? true) as s (s.key)}
        {@const [label, hint] = LABELS[s.key] ?? [s.key]}
        <div class="field">
          {#if s.kind === "bool"}
            <label class="check">
              <input type="checkbox" checked={draft[s.key] === true || (draft[s.key] === null && s.key === "smtp.secure" && Number(draft["smtp.port"]) === 465)}
                disabled={s.locked} onchange={(e) => (draft[s.key] = (e.currentTarget as HTMLInputElement).checked)} />
              {t(label)}
            </label>
          {:else}
            <label for={`set-${s.key}`}>{t(label)}</label>
            {#if s.kind === "list"}
              <textarea id={`set-${s.key}`} class="input" rows="3" disabled={s.locked} bind:value={draft[s.key]}></textarea>
            {:else if s.kind === "secret"}
              <div class="row">
                <input id={`set-${s.key}`} class="input" type="password" autocomplete="new-password" disabled={s.locked}
                  placeholder={s.isSet ? t("Set: type a new value to replace it") : t("Not set")} bind:value={draft[s.key]} />
                {#if s.isSet && !s.locked}<button class="btn ghost small" disabled={busy !== null} onclick={() => clearSecret(s)}>{t("Remove")}</button>{/if}
              </div>
            {:else if s.choices}
              <select id={`set-${s.key}`} class="input" disabled={s.locked} bind:value={draft[s.key]}>
                {#each [...("" in (CHOICES[s.key] ?? {}) ? [""] : []), ...s.choices] as c (c)}
                  <option value={c}>{CHOICES[s.key]?.[c] ? t(CHOICES[s.key][c]) : (BRANDS[c] ?? LOCALES.find((l) => l.id === c && s.key === "instance.locale")?.label ?? c)}</option>
                {/each}
              </select>
            {:else if s.key === "ai.model"}
              <input id={`set-${s.key}`} class="input" list="ai-models" disabled={s.locked} bind:value={draft[s.key]} />
              <datalist id="ai-models">
                {#each aiModels as m (m.id)}<option value={m.id}>{m.name}</option>{/each}
              </datalist>
            {:else}
              <input id={`set-${s.key}`} class="input" type={s.kind === "int" ? "number" : s.kind === "url" ? "url" : "text"} disabled={s.locked} bind:value={draft[s.key]} />
            {/if}
          {/if}
          {#if s.locked}<div class="hint locked">{t("Set by the server ({env})", { env: s.env })}</div>{:else if hint}<div class="hint">{t(hint)}</div>{/if}
        </div>
      {/each}
      <div class="row">
        <button data-save class="btn small" disabled={busy !== null} onclick={() => save(section.id)}>{t("Save")}</button>
        {#if section.id === "smtp"}
          <button class="btn neutral small" disabled={busy !== null} onclick={testMail}>{t("Send me a test e-mail")}</button>
        {/if}
        {#if section.id === "ai"}
          <button class="btn neutral small" disabled={busy !== null || !draft["ai.provider"]} onclick={findModels}>{t("Find the models")}</button>
          <button class="btn neutral small" disabled={busy !== null || !draft["ai.provider"] || !draft["ai.model"]} onclick={testAi}>{t("Test the connection")}</button>
        {/if}
        {#if section.id === "push"}
          <button class="btn neutral small" disabled={busy !== null} onclick={generateVapid}>{t("Generate a key pair")}</button>
        {/if}
      </div>
    </section>
  {/if}
{/each}

<style>
  .section { border-top: 1px solid var(--divider); padding: 16px 0; max-width: 640px; }
  h2 { font-size: 17px; margin: 0 0 4px; }
  .field { margin: 12px 0; }
  .field label { font-size: 14px; }
  .check { display: flex; gap: 8px; align-items: center; }
  .hint { font-size: 12px; color: var(--text-tertiary); margin-top: 2px; }
  .hint.locked { color: var(--text-secondary); }
  .row { display: flex; gap: 8px; align-items: center; }
  .row .input { flex: 1; }
  .redirect { display: block; font-size: 13px; margin: 4px 0 8px; word-break: break-all; }
  .sso-urls { display: grid; grid-template-columns: max-content 1fr; gap: 4px 10px; margin: 4px 0 8px; font-size: 13px; }
  .sso-urls dt { color: var(--text-secondary); }
  .sso-urls dd { margin: 0; word-break: break-all; }
  .chat-urls { display: grid; grid-template-columns: auto 1fr; gap: 2px 12px; margin: 4px 0 8px; }
  .chat-urls dt { color: var(--text-secondary); }
  .chat-urls dd { margin: 0; word-break: break-all; }
</style>
