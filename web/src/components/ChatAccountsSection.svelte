<script lang="ts">
  // Slack, Mattermost and Teams accounts linked to this one, for the chat commands (linked from the chat).
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { relativeTime } from "../lib/constants";
  import Icon from "./Icon.svelte";
  import { t } from "../lib/i18n.svelte";

  type ChatAccount = { id: string; provider: "slack" | "mattermost" | "teams"; name: string; createdAt: string; lastUsedAt: string | null };
  let accounts = $state<ChatAccount[]>([]);
  let error = $state("");

  const load = () => api.get<ChatAccount[]>("/chat-accounts").then((r) => (accounts = r)).catch((err) => (error = errorMessage(err)));
  load();

  const CHATS = { slack: "Slack", mattermost: "Mattermost", teams: "Microsoft Teams" };
  const chat = (a: ChatAccount) => CHATS[a.provider] ?? a.provider;
  async function unlink(a: ChatAccount) {
    if (!confirm(t("Unlink the {chat} account “{name}”? The /taskspipes command will ask to link it again.", { chat: chat(a), name: a.name }))) return;
    await api.del(`/chat-accounts/${a.id}`).then(load).catch((err) => app.toast(errorMessage(err), "error"));
  }
</script>

<div class="section">
  <div class="section-title"><Icon name="comment" />{t("Slack, Mattermost and Teams")}</div>
  <p class="small">{t("Type /taskspipes in Slack or Mattermost, or write to the TasksPipes bot in Teams, to create, list and finish your tasks; the first time, it gives a link to link your chat account here.")}</p>
  {#each accounts as a (a.id)}
    <div class="row account">
      <span class="grow">
        <strong>{chat(a)}</strong> {a.name}
        <span class="small muted">· {a.lastUsedAt ? t("used {when}", { when: relativeTime(a.lastUsedAt) }) : t("never used")}</span>
      </span>
      <button class="btn ghost small" onclick={() => unlink(a)}>{t("Unlink")}</button>
    </div>
  {:else}
    <p class="small muted">{t("No chat account linked.")}</p>
  {/each}
  {#if error}<p class="error-text">{error}</p>{/if}
</div>

<style>
  .section { margin-top: 24px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .grow { flex: 1; min-width: 0; }
  .account { padding: 6px 0; border-top: 1px solid var(--divider); }
</style>
