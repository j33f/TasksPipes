<script lang="ts">
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { router } from "../lib/router.svelte";
  import { t } from "../lib/i18n.svelte";

  type Account = { name: string; email: string | null; kind: "outline" | "email" | "oidc" };
  // As for sign-in links: the token is posted on a click, so that mail scanners following the link do not use it.
  const token = router.params.get("token") ?? "";
  let plan = $state<{ keep: Account; gone: Account; problem: string | null } | null>(null);
  let busy = $state(false);
  let error = $state("");
  let done = $state(false);

  if (token) {
    api
      .post<{ keep: Account; gone: Account; problem: string | null }>("/auth/merge/preview", { token })
      .then((p) => (plan = p))
      .catch((err) => (error = errorMessage(err)));
  }

  const kind = (a: Account) => (a.kind === "outline" ? t("Outline account") : a.kind === "oidc" ? t("company account (single sign-on)") : t("e-mail account"));

  async function merge() {
    busy = true;
    error = "";
    try {
      await api.post("/auth/merge", { token });
      done = true;
      // The merged account's sessions are closed: if this browser was signed in to it, it is signed out.
      await app.init().catch(() => {});
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="login">
  <div class="login-box">
    <h1>{t("Merge two accounts")}</h1>
    {#if done}
      <p>{t("The accounts are merged: {name} now signs in both ways.", { name: plan?.keep.name ?? "" })}</p>
      <p class="small"><a href={app.me ? "/" : "/login"}>{app.me ? t("Back to TasksPipes") : t("Back to the sign-in page")}</a></p>
    {:else}
      {#if error}<div class="callout danger">{error}</div>{/if}
      {#if !token}
        <div class="callout danger">{t("Incomplete link.")}</div>
      {:else if plan}
        <div class="accounts">
          <div class="account">
            <div class="small muted">{t("Merged, then deleted")}</div>
            <strong>{plan.gone.name}</strong>
            <div class="small">{kind(plan.gone)}{plan.gone.email ? ` · ${plan.gone.email}` : ""}</div>
          </div>
          <div class="arrow" aria-hidden="true">↓</div>
          <div class="account">
            <div class="small muted">{t("Kept, with everything of both")}</div>
            <strong>{plan.keep.name}</strong>
            <div class="small">{kind(plan.keep)}{plan.keep.email ? ` · ${plan.keep.email}` : ""}</div>
          </div>
        </div>
        {#if plan.problem}
          <div class="callout danger">{plan.problem}</div>
        {:else}
          <p class="muted">{t("Its personal space's pipes and tasks, its teams, comments, history and passkeys move to the kept account, and its address then signs in to it. This cannot be undone.")}</p>
          <button class="btn full" disabled={busy} onclick={merge}>{t("Merge the accounts")}</button>
        {/if}
      {/if}
    {/if}
  </div>
</div>

<style>
  .login { min-height: 100%; display: flex; align-items: center; justify-content: center; padding: 24px; }
  .login-box { width: 100%; max-width: 420px; }
  h1 { font-size: 28px; margin: 16px 0 12px; }
  .accounts { display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; }
  .account { border: 1px solid var(--divider); border-radius: 8px; padding: 10px 12px; }
  .arrow { text-align: center; color: var(--text-secondary); }
  .full { width: 100%; height: 40px; font-size: 15px; margin-top: 8px; }
  .small { margin-top: 2px; }
</style>
