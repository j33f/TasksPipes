<script lang="ts">
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { router } from "../lib/router.svelte";
  import { t } from "../lib/i18n.svelte";

  /**
   * Links a Slack, Mattermost or Teams account to the person signed in: the /taskspipes command (the bot, in Teams)
   * gives this link the first time. The link is used on a click, so that a preview of the chat following it does not use it.
   */
  const token = router.params.get("t") ?? "";
  const who = (() => {
    try {
      const v = JSON.parse(atob(token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/")));
      const chats: Record<string, string> = { slack: "Slack", mattermost: "Mattermost", teams: "Microsoft Teams" };
      return { provider: chats[v.p] ?? String(v.p), bot: v.p === "teams", name: String(v.n ?? "") };
    } catch {
      return null;
    }
  })();
  let busy = $state(false);
  let error = $state("");
  let done = $state(false);

  async function link() {
    busy = true;
    error = "";
    try {
      await api.post("/chat-accounts", { token });
      done = true;
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="login">
  <div class="login-box">
    <h1>{t("Link a chat account")}</h1>
    {#if error}<div class="callout danger">{error}</div>{/if}
    {#if !who}
      <div class="callout danger">{t("Incomplete link.")}</div>
    {:else if done}
      <p>{who.bot
        ? t("Done: the TasksPipes bot now acts as you in {chat}. Go back to the chat.", { chat: who.provider })
        : t("Done: the /taskspipes command now acts as you in {chat}. Go back to the chat.", { chat: who.provider })}</p>
      <p class="small"><a href="/">{t("Back to TasksPipes")}</a></p>
    {:else}
      <p>{who.bot
        ? t("Link the {chat} account “{name}” to your TasksPipes account, {me}? The TasksPipes bot will then create and change tasks as you.", { chat: who.provider, name: who.name, me: app.me?.user.name ?? "" })
        : t("Link the {chat} account “{name}” to your TasksPipes account, {me}? The /taskspipes command will then create and change tasks as you.", { chat: who.provider, name: who.name, me: app.me?.user.name ?? "" })}</p>
      <p class="small muted">{t("You can unlink it at any time with /taskspipes unlink, or in Settings.")}</p>
      <button class="btn full" disabled={busy} onclick={link}>{t("Link the account")}</button>
      <p class="small"><a href="/">{t("Cancel")}</a></p>
    {/if}
  </div>
</div>
