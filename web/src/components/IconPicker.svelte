<script lang="ts">
  import type { Snippet } from "svelte";
  import { app } from "../lib/app.svelte";
  import ColorSwatches from "./ColorSwatches.svelte";
  import IconChoices from "./IconChoices.svelte";
  import PipeIcon from "./PipeIcon.svelte";
  import { t } from "../lib/i18n.svelte";

  /**
   * Outline-style picker: the icon of a pipe (or of a team) is a button opening colours, icons and an emoji field.
   * A team passes its own `preview` (its badge) and `resetLabel`: without an icon, it shows the first letter of its name.
   */
  let { icon, color, kind = "general", editable = true, size = 24, preview, resetLabel, title, onchange }: {
    icon: string | null;
    color: string | null;
    kind?: string;
    editable?: boolean;
    size?: number;
    preview?: Snippet;
    resetLabel?: string;
    title?: string;
    onchange: (next: { icon: string | null; color: string | null }) => void;
  } = $props();

  let open = $state(false);
  let emoji = $state("");
  let root = $state<HTMLElement>();

  const current = $derived(icon || app.pipeType(kind)?.icon || "pipe");

  const pick = (next: { icon?: string | null; color?: string | null }) => onchange({ icon, color, ...next });

  function useEmoji() {
    const first = [...new Intl.Segmenter().segment(emoji.trim())][0]?.segment;
    if (first) pick({ icon: first });
    emoji = "";
    open = false;
  }
</script>

<svelte:window onmousedown={(e) => open && root && !root.contains(e.target as Node) && (open = false)} />

<div class="icon-picker" bind:this={root}>
  <button type="button" class="trigger" class:editable disabled={!editable} title={editable ? (title ?? t("Change the icon and colour")) : undefined}
    aria-label={editable ? (title ?? t("Change the icon and colour")) : undefined} onclick={() => (open = !open)}>
    {#if preview}{@render preview()}{:else}<PipeIcon pipe={{ icon, kind, color }} {size} />{/if}
  </button>
  {#if open}
    <div class="popover">
      <ColorSwatches value={color} onpick={(c) => pick({ color: c })} />
      <div class="choices"><IconChoices selected={preview ? icon : current} {color} onpick={(name) => pick({ icon: name })} /></div>
      <div class="row emoji-row">
        <input class="input" placeholder={t("Or an emoji: 🎓")} bind:value={emoji} maxlength="16"
          onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); useEmoji(); } }} />
        <button type="button" class="btn small neutral" disabled={!emoji.trim()} onclick={useEmoji}>OK</button>
      </div>
      {#if icon}
        <button type="button" class="btn ghost small reset" onclick={() => pick({ icon: null })}>{resetLabel ?? t("Back to the type's icon")}</button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .choices { margin: 12px 0; }
  .icon-picker { position: relative; display: inline-flex; }
  .trigger { border: 0; background: none; padding: 4px; border-radius: 6px; display: inline-flex; color: inherit; }
  .trigger.editable { cursor: pointer; }
  .trigger.editable:hover { background: var(--list-hover); }
  .trigger:disabled { cursor: default; }
  .popover {
    position: absolute; top: calc(100% + 6px); left: 0; z-index: 50; width: 300px; padding: 12px;
    background: var(--modal-background); box-shadow: var(--menu-shadow); border-radius: 8px;
    font-size: 14px; font-weight: 400;
  }
  .emoji-row .input { flex: 1; min-height: 32px; font-size: 14px; }
  .reset { margin-top: 8px; width: 100%; }
</style>
