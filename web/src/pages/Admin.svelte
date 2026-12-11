<script lang="ts">
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { formatDate, relativeTime } from "../lib/constants";
  import type { AdminUser, BackupStatus } from "../lib/types";
  import { t } from "../lib/i18n.svelte";
  import { router, setParams } from "../lib/router.svelte";
  import AdminSettings from "../components/AdminSettings.svelte";
  import AdminBackups from "../components/AdminBackups.svelte";

  type Tab = "accounts" | "settings" | "history" | "backups";
  // "/admin?tab=backups" (the notice of a backup problem) opens that tab.
  let tab = $state<Tab>(router.params.get("tab") === "backups" ? "backups" : "accounts");
  function open(next: Tab) {
    tab = next;
    setParams({ tab: next === "accounts" ? null : next }, { replace: true });
    if (next === "backups") loadBackups();
  }

  // Backups made on the server: read at once, so that the tab shows when something is wrong.
  let backups = $state<BackupStatus | null>(null);
  let backupError = $state("");
  const loadBackups = () =>
    api.get<BackupStatus>("/admin/backups").then((b) => (backups = b)).catch((err) => (backupError = errorMessage(err)));
  loadBackups();
  let history = $state<{ key: string; from: unknown; to: unknown; at: string; by: string | null }[]>([]);
  const show = (v: unknown) => (v === null || v === undefined || v === "" ? "—" : Array.isArray(v) ? v.join(", ") || "—" : String(v));
  function openHistory() {
    open("history");
    api.get<typeof history>("/admin/settings/history").then((h) => (history = h)).catch((err) => (error = errorMessage(err)));
  }

  let users = $state<AdminUser[]>([]);
  let filter = $state("");
  let error = $state("");
  let busy = $state<string | null>(null);

  const load = () => api.get<AdminUser[]>("/admin/users").then((u) => (users = u)).catch((err) => (error = errorMessage(err)));
  load();

  const shown = $derived(users.filter((u) => {
    const q = filter.trim().toLowerCase();
    return !q || u.name.toLowerCase().includes(q) || (u.email ?? "").toLowerCase().includes(q);
  }));

  // An Outline account that may also sign in by e-mailed link: it keeps its access when gone from Outline.
  async function emailSignIn(u: AdminUser, remove?: string) {
    if (!remove && !confirm(t("Let {name} also sign in with a link sent to {email}? They keep their access if they leave Outline.", { name: u.name, email: u.email ?? "" }))) return;
    busy = u.id;
    try {
      if (remove) await api.del(`/admin/users/${u.id}/sign-in-emails/${encodeURIComponent(remove)}`);
      else await api.post(`/admin/users/${u.id}/sign-in-emails`);
      app.toast(remove ? t("E-mail sign-in removed") : t("E-mail sign-in allowed"));
      await load();
    } catch (err) {
      app.toast(errorMessage(err), "error");
    } finally {
      busy = null;
    }
  }

  async function toggle(u: AdminUser) {
    if (!u.disabled && !confirm(t("Disable the account of {name}? Their sessions are closed at once; their tasks and history stay.", { name: u.name }))) return;
    busy = u.id;
    try {
      await api.post(`/admin/users/${u.id}/${u.disabled ? "enable" : "disable"}`);
      app.toast(u.disabled ? t("Account enabled") : t("Account disabled"));
      await load();
    } catch (err) {
      app.toast(errorMessage(err), "error");
    } finally {
      busy = null;
    }
  }
</script>

<div class="page">
  <h1>{t("Administration")}</h1>
  <div class="tabs" role="tablist">
    <button role="tab" aria-selected={tab === "accounts"} class:active={tab === "accounts"} onclick={() => open("accounts")}>{t("Accounts")}</button>
    <button role="tab" aria-selected={tab === "settings"} class:active={tab === "settings"} onclick={() => open("settings")}>{t("Settings")}</button>
    <button role="tab" aria-selected={tab === "history"} class:active={tab === "history"} onclick={openHistory}>{t("History of changes")}</button>
    <button role="tab" aria-selected={tab === "backups"} class:active={tab === "backups"} onclick={() => open("backups")}>
      {t("Backups")}{#if backups?.problem}<span class="alert-dot" title={t("Something is wrong with the backups")}></span>{/if}
    </button>
  </div>
  {#if error}<p class="error-text">{error}</p>{/if}
  {#if tab === "settings"}
    <AdminSettings />
  {:else if tab === "backups"}
    <AdminBackups status={backups} error={backupError} />
  {:else if tab === "history"}
    {#if !history.length}<p class="muted">{t("No change yet.")}</p>{/if}
    <div class="table-wrap">
      <table>
        <thead><tr><th>{t("When")}</th><th>{t("Who")}</th><th>{t("Setting")}</th><th>{t("Before")}</th><th>{t("After")}</th></tr></thead>
        <tbody>
          {#each history as h, i (i)}
            <tr><td class="small">{relativeTime(h.at)}</td><td class="small">{h.by ?? "—"}</td><td><code>{h.key}</code></td>
              <td class="small">{show(h.from)}</td><td class="small">{show(h.to)}</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
  <p class="muted">{t("Every account of this instance. A disabled account can no longer sign in; its tasks and history stay.")}</p>
  <input class="input filter" type="search" placeholder={t("Filter by name or e-mail…")} bind:value={filter} aria-label={t("Filter by name or e-mail…")} />
  <div class="table-wrap">
    <table>
      <thead>
        <tr><th>{t("Name")}</th><th>{t("Account")}</th><th>{t("Last sign-in")}</th><th>{t("State")}</th><th></th></tr>
      </thead>
      <tbody>
        {#each shown as u (u.id)}
          <tr class:disabled={u.disabled}>
            <td>
              <div class="name">{u.name}{#if u.admin} <span class="badge">{t("Administrator")}</span>{/if}</div>
              <div class="small muted">{u.email ?? "—"}</div>
            </td>
            <td class="small">
              {u.kind === "outline" ? t("Outline ({server})", { server: u.outlineUrl ?? "" }) : u.kind === "oidc" ? t("Company sign-in") : t("E-mail")}
              {#each u.signInEmails as e (e)}
                <div class="sign-in-email">
                  {t("and by e-mail: {email}", { email: e })}
                  {#if u.kind === "outline"}
                    <button class="link-btn" disabled={busy === u.id} onclick={() => emailSignIn(u, e)} title={t("Remove")} aria-label={t("Remove e-mail sign-in {email}", { email: e })}>×</button>
                  {/if}
                </div>
              {/each}
              {#if u.kind === "outline" && !u.signInEmails.length && u.email}
                <div><button class="link-btn" disabled={busy === u.id} onclick={() => emailSignIn(u)}>{t("Allow e-mail sign-in")}</button></div>
              {/if}
            </td>
            <td class="small">{u.lastLoginAt ? relativeTime(u.lastLoginAt) : t("never")}</td>
            <td class="small">
              {#if u.disabled}
                {u.disabled.reason === "admin"
                  ? t("Disabled on {date} by {name}", { date: formatDate(u.disabled.at), name: u.disabled.by ?? "—" })
                  : u.disabled.reason === "outline_suspended"
                    ? t("Disabled: suspended in Outline")
                    : u.disabled.reason === "scim"
                      ? t("Disabled by the identity provider (SCIM)")
                      : t("Disabled: invitation not used")}
              {:else}{t("Active")}{/if}
            </td>
            <td class="actions">
              {#if !u.admin && u.id !== app.me?.user.id}
                <button class="btn small" class:neutral={!u.disabled} disabled={busy === u.id} onclick={() => toggle(u)}>
                  {u.disabled ? t("Enable") : t("Disable")}
                </button>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  {/if}
</div>

<style>
  .filter { max-width: 360px; margin: 16px 0; }
  .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--divider); margin: 12px 0 16px; }
  .tabs button { border: 0; background: none; font: inherit; padding: 8px 12px; color: var(--text-secondary); cursor: pointer; border-bottom: 2px solid transparent; }
  .alert-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--danger); margin-left: 6px; vertical-align: middle; }
  .tabs button.active { color: var(--text); border-bottom-color: var(--accent); font-weight: 500; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th { text-align: left; font-weight: 500; color: var(--text-secondary); padding: 8px; border-bottom: 1px solid var(--divider); }
  td { padding: 8px; border-bottom: 1px solid var(--divider); vertical-align: top; }
  tr.disabled .name { color: var(--text-tertiary); }
  .sign-in-email { color: var(--text-secondary); }
  .link-btn { border: 0; background: none; padding: 0; color: var(--accent); cursor: pointer; font: inherit; }
  .actions { text-align: right; white-space: nowrap; }
</style>
