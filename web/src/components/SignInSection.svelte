<script lang="ts">
  // How one signs in, and merging another account of one's own into this one (a link sent to its address confirms).
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import Icon from "./Icon.svelte";
  import { t } from "../lib/i18n.svelte";

  const user = $derived(app.me!.user);
  const addresses = $derived(app.me?.signInEmails ?? []);
  let email = $state("");
  let busy = $state(false);
  let error = $state("");
  let sent = $state("");

  async function merge(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    error = "";
    sent = "";
    try {
      await api.post("/me/merge", { email: email.trim() });
      sent = email.trim();
      email = "";
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="section">
  <div class="section-title"><Icon name="link" />{t("Sign-in")}</div>
  <p class="small">
    {user.kind === "outline" ? t("You sign in with Outline.") : user.kind === "oidc" ? t("You sign in with your company account.") : t("You sign in with a link sent to {email}.", { email: user.email ?? "" })}
    {#if addresses.length}
      {t("Also with a link sent to: {emails}.", { emails: addresses.join(", ") })}
    {/if}
  </p>
  <h4>{t("Merge another account of yours")}</h4>
  <p class="small muted">
    {t("Two accounts, such as an Outline one and an e-mail one? Merge them: everything of one moves to the other, and you sign in to it both ways. A link sent to the other account's address confirms it.")}
  </p>
  <form class="row" onsubmit={merge}>
    <input class="input" type="email" placeholder={t("Address of the other account")} aria-label={t("Address of the other account")} bind:value={email} />
    <button class="btn small neutral" disabled={busy || !email.includes("@")}>{t("Send the link")}</button>
  </form>
  {#if sent}<p class="small">{t("If an account uses {email}, a link was sent there: open it to review and confirm the merge.", { email: sent })}</p>{/if}
  {#if error}<p class="error-text small">{error}</p>{/if}
</div>

<style>
  .section { margin-top: 24px; }
  h4 { margin: 14px 0 4px; font-size: 14px; }
  form { margin-top: 8px; }
  form .input { flex: 1; min-width: 0; }
</style>
