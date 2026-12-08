<script lang="ts">
  // Passkeys as a second factor (Touch ID, Windows Hello, a security key…): besides TOTP or instead of it.
  import { browserSupportsWebAuthn, startRegistration } from "@simplewebauthn/browser";
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { formatDate, relativeTime } from "../lib/constants";
  import type { Passkey } from "../lib/types";
  import { t } from "../lib/i18n.svelte";

  const supported = browserSupportsWebAuthn();
  let passkeys = $state<Passkey[]>([]);
  let name = $state("");
  let busy = $state(false);
  let error = $state("");

  const load = () => api.get<Passkey[]>("/me/passkeys").then((r) => (passkeys = r)).catch((err) => (error = errorMessage(err)));
  load();

  async function add(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    error = "";
    try {
      const optionsJSON = await api.post<Parameters<typeof startRegistration>[0]["optionsJSON"]>("/me/passkeys/options");
      let response;
      try {
        response = await startRegistration({ optionsJSON });
      } catch {
        // Closed, refused, or a device that already has one for this account.
        error = t("No passkey was made (cancelled, or already on this device).");
        return;
      }
      await api.post("/me/passkeys", { name: name.trim(), response });
      app.toast(t("Passkey added"));
      name = "";
      await load();
      await app.init();
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  async function remove(p: Passkey) {
    if (!confirm(t("Remove the passkey “{name}”? It will no longer sign you in.", { name: p.name }))) return;
    error = "";
    try {
      await api.del(`/me/passkeys/${p.id}`);
      app.toast(t("Passkey removed"));
      await load();
      await app.init();
    } catch (err) {
      error = errorMessage(err);
    }
  }
</script>

<p class="small">
  {t("A passkey of this computer, your phone or a security key: at each sign-in, after the link received by e-mail, your fingerprint, face or PIN is enough.")}
</p>
{#each passkeys as p (p.id)}
  <div class="row passkey">
    <span class="grow">
      <strong>{p.name}</strong>
      <span class="small muted">
        {t("added on {date}", { date: formatDate(p.createdAt) })}
        · {p.lastUsedAt ? t("last used {when}", { when: relativeTime(p.lastUsedAt) }) : t("not used yet")}
      </span>
    </span>
    <button class="btn ghost small" onclick={() => remove(p)}>{t("Remove")}</button>
  </div>
{/each}
{#if supported}
  <form class="row" onsubmit={add}>
    <input class="input" placeholder={t("Name, such as “Work laptop”")} aria-label={t("Passkey name")} bind:value={name} maxlength="80" />
    <button class="btn small" disabled={busy || !name.trim()}>{t("Add a passkey")}</button>
  </form>
{:else}
  <p class="small muted">{t("This browser cannot make passkeys.")}</p>
{/if}
{#if error}<p class="error-text small">{error}</p>{/if}

<style>
  .passkey { padding: 6px 0; border-top: 1px solid var(--divider); align-items: center; }
  .grow { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  form { margin-top: 8px; }
  form .input { flex: 1; min-width: 0; }
</style>
