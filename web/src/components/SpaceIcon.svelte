<script lang="ts">
  import Avatar from "./Avatar.svelte";
  import Icon, { isIconName } from "./Icon.svelte";
  import { colorFor, initials } from "../lib/constants";

  let { space, size = 24 }: {
    space: { id: string; kind: "user" | "team"; name: string; userId?: string | null; avatarUrl?: string | null; color?: string | null; icon?: string | null };
    size?: number;
  } = $props();
</script>

{#if space.kind === "user"}
  <Avatar user={{ id: space.userId || space.id, name: space.name, avatarUrl: space.avatarUrl }} {size} />
{:else}
  <span class="team-icon" style="width:{size}px;height:{size}px;font-size:{size * 0.45}px;background:{space.color || colorFor(space.id)}">
    {#if space.icon && isIconName(space.icon)}<Icon name={space.icon} size={Math.round(size * 0.6)} />{:else if space.icon}<span
      style="font-size:{Math.round(size * 0.6)}px;line-height:1">{space.icon}</span>{:else}{initials(space.name).slice(0, 1)}{/if}
  </span>
{/if}
