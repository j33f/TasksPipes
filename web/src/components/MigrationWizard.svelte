<script lang="ts">
  import Modal from "./Modal.svelte";
  import Icon from "./Icon.svelte";
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { t, tn } from "../lib/i18n.svelte";
  import { relativeTime } from "../lib/constants";
  import type { Migration, MigrationFieldTarget, MigrationProjectPlan, MigrationSummary, MigrationTool } from "../lib/types";

  // Migration from another tool into a space: the tool, its export file or a connection to its API, the projects,
  // where their columns, fields and people go, then the import in the background, followed here until it ends.
  let { spaceId, onclose }: { spaceId: string; onclose: () => void } = $props();

  const MAX_FILE = 25 * 1024 * 1024;

  let tools = $state<MigrationTool[]>([]);
  let earlier = $state<MigrationSummary[]>([]);
  let tool = $state<MigrationTool | null>(null);
  let via = $state<"file" | "api">("file");
  // The tool's credentials stay in this page only: sent with each step that needs them, never stored.
  let credentials = $state<Record<string, string>>({});
  let migration = $state<Migration | null>(null);
  let picked = $state<string[]>([]);
  let error = $state("");
  let busy = $state(false);
  let touched = $state(false);

  const loadEarlier = () => api.get<MigrationSummary[]>(`/spaces/${spaceId}/migrations`).then((v) => (earlier = v)).catch(() => {});
  $effect(() => {
    api.get<MigrationTool[]>("/migrations/tools").then((v) => (tools = v)).catch((err) => (error = errorMessage(err)));
    loadEarlier();
  });

  const running = $derived(migration?.status === "running" || migration?.status === "loading");
  const plan = $derived(migration?.plan ?? null);
  const hasCredentials = $derived(Boolean(tool?.api?.credentials.every((c) => c.optional || credentials[c.id]?.trim())));

  // A running import (or a reading of projects) is followed until it ends.
  $effect(() => {
    if (!migration || !running) return;
    const id = migration.id;
    const timer = setInterval(async () => {
      try {
        migration = await api.get<Migration>(`/migrations/${id}`);
        if (migration.status === "done") app.refresh();
      } catch (err) {
        error = errorMessage(err);
      }
    }, 1000);
    return () => clearInterval(timer);
  });

  function choose(next: MigrationTool) {
    stopWaiting();
    tool = next;
    via = next.file ? "file" : "api";
    credentials = {};
    error = "";
  }

  // Signing in with the tool, in another window, which hands its token over to this page alone (planner-connect.ts).
  let waiting: BroadcastChannel | null = null;
  const stopWaiting = () => {
    waiting?.close();
    waiting = null;
  };
  $effect(() => stopWaiting);

  function signIn(then: () => void) {
    if (!tool?.api?.signIn) return;
    stopWaiting();
    error = "";
    const { path } = tool.api.signIn;
    const id = tool.api.credentials[0].id;
    const channel = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    waiting = new BroadcastChannel(`microsoft-${channel}`);
    waiting.onmessage = ({ data }: MessageEvent<{ token?: string; error?: string }>) => {
      stopWaiting();
      if (!data.token) return void (error = data.error ?? "");
      credentials = { ...credentials, [id]: data.token };
      then();
    };
    if (!window.open(`${path}?channel=${channel}`, "_blank", "popup,width=520,height=680")) {
      stopWaiting();
      error = t("Your browser blocked the sign-in window: allow it for this site, then try again");
    }
  }

  async function open(id: string) {
    error = "";
    try {
      migration = await api.get<Migration>(`/migrations/${id}`);
      tool = tools.find((x) => x.id === migration!.tool) ?? null;
      via = migration.via;
      picked = migration.projects.map((p) => p.id);
    } catch (err) {
      error = errorMessage(err);
    }
  }

  const base64 = (buf: ArrayBuffer) => {
    const bytes = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };

  async function pick(e: Event) {
    const file = (e.currentTarget as HTMLInputElement).files?.[0];
    if (!file || !tool) return;
    if (file.size > MAX_FILE) return (error = t("File too large"));
    await create({ tool: tool.id, file: { name: file.name, content: base64(await file.arrayBuffer()) } });
  }

  async function create(body: unknown) {
    busy = true;
    error = "";
    try {
      migration = await api.post<Migration>(`/spaces/${spaceId}/migrations`, body);
      picked = migration.projects.map((p) => p.id);
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  async function step(path: string, body: unknown) {
    if (!migration) return;
    busy = true;
    error = "";
    try {
      await api.post(`/migrations/${migration.id}/${path}`, body);
      migration = await api.get<Migration>(`/migrations/${migration.id}`);
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  // Every choice is sent at once; the server answers with the plan it gives.
  type Choice = { id: string; include: boolean; pipe: string; name: string; kind: string; columnsFrom: string; columns: Record<string, string>; taskType: string; types: Record<string, string>; fields: Record<string, MigrationFieldTarget> };
  const choiceOf = (p: MigrationProjectPlan): Choice => ({
    id: p.id, include: p.include, pipe: p.pipe, name: p.pipeName, kind: p.kind, columnsFrom: p.columnsFrom, taskType: p.taskType,
    columns: Object.fromEntries(p.columns.map((c) => [c.status, c.column])),
    types: Object.fromEntries(p.types.map((x) => [x.type, x.taskType])),
    fields: Object.fromEntries(p.fields.map((f) => [f.id, f.target])),
  });

  async function change(projectId: string | null, update: (c: Choice) => Choice, people?: Record<string, string>) {
    if (!migration?.plan) return;
    touched = true;
    const choices = {
      projects: migration.plan.projects.map((p) => (p.id === projectId ? update(choiceOf(p)) : choiceOf(p))),
      people: { ...Object.fromEntries(migration.plan.people.map((p) => [p.id, p.match])), ...people },
    };
    try {
      migration = await api.post<Migration>(`/migrations/${migration.id}/plan`, { choices });
    } catch (err) {
      error = errorMessage(err);
    }
  }

  const value = (e: Event) => (e.currentTarget as HTMLSelectElement | HTMLInputElement).value;
  const reset = (c: Choice): Choice => ({ ...c, columns: {}, fields: {}, taskType: "", types: {} });

  function back() {
    stopWaiting();
    migration = null;
    tool = null;
    error = "";
    touched = false;
    loadEarlier();
  }

  const statusLabel = (s: string) => ({
    choosing: t("Projects to choose"), loading: t("Reading the projects…"), ready: t("Ready"), running: t("Importing…"), done: t("Finished"),
    failed: t("Failed"), cancelled: t("Cancelled"), interrupted: t("Interrupted"),
  })[s] ?? s;
  const fieldTargets = (p: MigrationProjectPlan) => [
    ...(p.mirror ? [{ id: "new", label: t("A field of the new model") }] : p.fieldChoices.map((f) => ({ id: `field:${f.id}`, label: f.label }))),
    { id: "label", label: t("Labels") },
    { id: "description", label: t("The description") },
    { id: "ignore", label: t("(ignore)") },
  ];
  const percent = $derived(migration?.total ? Math.round((migration.done / migration.total) * 100) : 0);
  const resumable = $derived(["failed", "interrupted", "cancelled"].includes(migration?.status ?? ""));
</script>

{#snippet credentialFields(prefix: string)}
  {#each tool?.api?.credentials ?? [] as c (c.id)}
    <div class="field">
      <label class="label-text" for={`${prefix}-${c.id}`}>{c.label}{#if c.optional}{" "}<span class="muted">{t("(optional)")}</span>{/if}</label>
      <input id={`${prefix}-${c.id}`} class="input" type={c.secret ? "password" : "text"} autocomplete="off" bind:value={credentials[c.id]} />
    </div>
  {/each}
{/snippet}

<Modal title={t("Migrate from another tool")} {onclose} large>
  {#if !tool && !migration}
    <p class="small">{t("Bring your projects, tasks, comments and attachments from another tool. Nothing is imported before you have checked where everything goes.")}</p>
    <div class="tools">
      {#each tools as x (x.id)}
        <button class="card tool" onclick={() => choose(x)}>
          <strong>{x.label}</strong>
          <span class="muted small">{[x.file ? t("Export file") : "", x.api ? t("Connection") : ""].filter(Boolean).join(" · ")}</span>
        </button>
      {/each}
    </div>
    {#if earlier.length}
      <div class="section-title">{t("Earlier migrations")}</div>
      <ul class="earlier">
        {#each earlier as m (m.id)}
          <li>
            <button class="link-title" onclick={() => open(m.id)}>{m.toolLabel}{m.fileName ? ` — ${m.fileName}` : ""}</button>
            <span class="muted small">{statusLabel(m.status)} · {relativeTime(m.createdAt)}{m.created ? ` · ${tn(m.created, "{n} task imported", "{n} tasks imported")}` : ""}</span>
          </li>
        {/each}
      </ul>
    {/if}
  {:else if tool && !migration}
    <button class="btn ghost small" onclick={back}><Icon name="return" size={16} />{t("Back")}</button>
    <h3>{tool.label}</h3>
    {#if tool.file && tool.api}
      <div class="tabs">
        <button class="tab" class:active={via === "file"} onclick={() => (via = "file")}>{t("Export file")}</button>
        <button class="tab" class:active={via === "api"} onclick={() => (via = "api")}>{t("Connection")}</button>
      </div>
    {/if}
    {#if via === "file" && tool.file}
      <p class="small">{tool.file.help}</p>
      <label class="btn neutral file">
        {busy ? t("Reading…") : t("Choose a file…")}
        <input type="file" accept={tool.file.extensions.join(",")} onchange={pick} disabled={busy} />
      </label>
    {:else if tool.api}
      <p class="small">{tool.api.help}</p>
      <p class="muted small">{t("The token is used for this migration only: it is never saved.")}</p>
      {#if tool.api.signIn}
        <button class="btn" disabled={busy} onclick={() => signIn(() => create({ tool: tool!.id, credentials }))}>{busy ? t("Reading…") : tool.api.signIn.label}</button>
      {:else}
        {@render credentialFields("cred")}
        <button class="btn" disabled={busy || !hasCredentials} onclick={() => create({ tool: tool!.id, credentials })}>{t("Connect")}</button>
      {/if}
    {/if}
  {:else if migration}
    {#if !running}<button class="btn ghost small" onclick={back}><Icon name="return" size={16} />{t("Back")}</button>{/if}
    <h3>{migration.toolLabel}{migration.fileName ? ` — ${migration.fileName}` : ""} <span class="badge">{statusLabel(migration.status)}</span></h3>
    {#if migration.error}<div class="callout danger" role="alert">{migration.error}</div>{/if}

    {#if migration.status === "loading"}
      <p>{t("Reading the projects…")}</p>
    {:else if migration.status === "running"}
      <div class="progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><span style="width:{percent}%"></span></div>
      <p>{t("{done} of {total} tasks", { done: migration.done, total: migration.total })} · {tn(migration.created, "{n} task imported", "{n} tasks imported")}</p>
      <p class="muted small">{t("You can close this window: the import goes on.")}</p>
      <div class="modal-actions"><button class="btn ghost" onclick={() => step("cancel", {})}>{t("Stop the import")}</button></div>
    {:else if !plan && migration.via === "api"}
      <div class="section-title">{t("Projects to migrate")}</div>
      {#each migration.projects as p (p.id)}
        <label class="check"><input type="checkbox" checked={picked.includes(p.id)}
          onchange={(e) => (picked = (e.currentTarget as HTMLInputElement).checked ? [...picked, p.id] : picked.filter((x) => x !== p.id))} />{p.name}</label>
      {/each}
      {#if !hasCredentials}
        <p class="muted small">{t("The token is used for this migration only: it is never saved.")}</p>
        {#if tool?.api?.signIn}
          <button class="btn neutral" onclick={() => signIn(() => {})}>{tool.api.signIn.label}</button>
        {:else}
          {@render credentialFields("cred2")}
        {/if}
      {/if}
      <div class="modal-actions">
        <button class="btn" disabled={busy || !picked.length || !hasCredentials} onclick={() => step("load", { projects: picked, credentials })}>{t("Read these projects")}</button>
      </div>
    {:else if plan}
      {#if migration.status === "done"}
        <div class="callout info">
          {tn(migration.created, "{n} task imported", "{n} tasks imported")}{#if migration.skipped} · {tn(migration.skipped, "{n} task already imported", "{n} tasks already imported")}{/if}{#if migration.failed} · {tn(migration.failed, "{n} task not imported", "{n} tasks not imported")}{/if}
        </div>
      {/if}
      {#if migration.report.length}
        <div class="callout danger errors">
          <ul>{#each migration.report as r, i (i)}<li>{r.project} › {r.task} : {r.message}</li>{/each}</ul>
        </div>
      {/if}

      {#each plan.projects as p (p.id)}
        <div class="card project" class:off={!p.include}>
          <label class="check head">
            <input type="checkbox" checked={p.include} onchange={(e) => change(p.id, (c) => ({ ...c, include: (e.currentTarget as HTMLInputElement).checked }))} />
            <strong>{p.name}</strong>
            <span class="muted small">{tn(p.tasks, "{n} task", "{n} tasks")} · {tn(p.comments, "{n} comment", "{n} comments")} · {tn(p.attachments, "{n} attachment", "{n} attachments")}</span>
          </label>
          {#if p.include}
            <div class="grid2">
              <label class="label-text" for={`pipe-${p.id}`}>{t("Goes to")}</label>
              <select id={`pipe-${p.id}`} class="input" value={p.pipe} onchange={(e) => change(p.id, (c) => ({ ...reset(c), pipe: value(e) }))}>
                <option value="new">{t("A new pipe")}</option>
                {#each migration.pipes ?? [] as x (x.id)}<option value={x.id}>{x.name}</option>{/each}
              </select>
              {#if p.pipe === "new"}
                <label class="label-text" for={`name-${p.id}`}>{t("Name")}</label>
                <input id={`name-${p.id}`} class="input" value={p.pipeName} onchange={(e) => change(p.id, (c) => ({ ...c, name: value(e) }))} />
                <label class="label-text" for={`kind-${p.id}`}>{t("Model")}</label>
                <select id={`kind-${p.id}`} class="input" value={p.kind} onchange={(e) => change(p.id, (c) => ({ ...reset(c), kind: value(e) }))}>
                  <option value="mirror">{t("Copy the columns of {tool}", { tool: migration.toolLabel })}</option>
                  {#each migration.kinds ?? [] as k (k.id)}<option value={k.id}>{k.label}</option>{/each}
                </select>
              {/if}
              {#if p.columnsFromChoices.length > 1}
                <label class="label-text" for={`from-${p.id}`}>{t("Columns come from")}</label>
                <select id={`from-${p.id}`} class="input" value={p.columnsFrom} onchange={(e) => change(p.id, (c) => ({ ...c, columnsFrom: value(e), columns: {}, fields: {} }))}>
                  {#each p.columnsFromChoices as x (x.id)}<option value={x.id}>{x.label}</option>{/each}
                </select>
              {/if}
              {#if p.taskTypes.length > 1}
                <label class="label-text" for={`type-${p.id}`}>{t("Task type")}</label>
                <select id={`type-${p.id}`} class="input" value={p.taskType} onchange={(e) => change(p.id, (c) => ({ ...c, taskType: value(e), fields: {} }))}>
                  {#each p.taskTypes as tt (tt.id)}<option value={tt.id}>{tt.label}</option>{/each}
                </select>
              {/if}
            </div>

            <table class="mapping">
              <thead><tr><th>{p.columnsFrom ? p.columnsFromChoices.find((x) => x.id === p.columnsFrom)?.label : t("Status in {tool}", { tool: migration.toolLabel })}</th><th>{t("Column")}</th></tr></thead>
              <tbody>
                {#each p.columns as c (c.status)}
                  <tr>
                    <td>{c.status} <span class="muted small">({c.count})</span></td>
                    <td>
                      {#if p.mirror}
                        {p.columnChoices.find((x) => x.id === c.column)?.label ?? c.column}
                      {:else}
                        <select class="input" value={c.column} aria-label={c.status}
                          onchange={(e) => change(p.id, (x) => ({ ...x, columns: { ...x.columns, [c.status]: value(e) } }))}>
                          {#each p.columnChoices as col (col.id)}<option value={col.id}>{col.label}</option>{/each}
                        </select>
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>

            {#if p.types.length && !p.mirror && p.taskTypes.length > 1}
              <table class="mapping">
                <thead><tr><th>{t("Type in {tool}", { tool: migration.toolLabel })}</th><th>{t("Task type")}</th></tr></thead>
                <tbody>
                  {#each p.types as x (x.type)}
                    <tr>
                      <td>{x.type} <span class="muted small">({x.count})</span></td>
                      <td>
                        <select class="input" value={x.taskType} aria-label={x.type}
                          onchange={(e) => change(p.id, (c) => ({ ...c, types: { ...c.types, [x.type]: value(e) } }))}>
                          {#each p.taskTypes as tt (tt.id)}<option value={tt.id}>{tt.label}</option>{/each}
                        </select>
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            {/if}
            {#if p.sprints}
              <p class="muted small">
                {tn(p.sprints, "{n} sprint", "{n} sprints")} · {p.inSprints ? t("The pipe works in sprints: they are made in it.") : t("This model does not work in sprints: their name goes to the description.")}
              </p>
            {/if}

            {#if p.fields.length}
              <table class="mapping">
                <thead><tr><th>{t("Field in {tool}", { tool: migration.toolLabel })}</th><th>{t("Goes to")}</th></tr></thead>
                <tbody>
                  {#each p.fields as f (f.id)}
                    <tr>
                      <td>{f.name} <span class="muted small">({f.count})</span></td>
                      <td>
                        <select class="input" value={f.target} aria-label={f.name}
                          onchange={(e) => change(p.id, (x) => ({ ...x, fields: { ...x.fields, [f.id]: value(e) as MigrationFieldTarget } }))}>
                          {#each fieldTargets(p) as o (o.id)}<option value={o.id}>{o.label}</option>{/each}
                        </select>
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            {/if}
            {#if p.attachments}
              <p class="muted small">
                {#if !p.attachmentsField}{t("Attachments will be listed as links in the description: this pipe's task type has no field for files.")}
                {:else if migration.via === "file"}{t("Attachments will be listed as links: only a connection to the tool can copy the files.")}
                {:else}{t("Files stored by the tool are copied, within the size limit of this instance; the others are listed as links.")}{/if}
              </p>
            {/if}
          {/if}
        </div>
      {/each}

      {#if plan.people.length && !migration.personal}
        <div class="section-title">{t("People")}</div>
        <p class="muted small">{t("Their tasks go to the member chosen; with no one, they wait unassigned, the name of their owner noted in the description.")}</p>
        <table class="mapping">
          <tbody>
            {#each plan.people as person (person.id)}
              <tr>
                <td>{person.name}{person.email ? ` (${person.email})` : ""} <span class="muted small">({tn(person.tasks, "{n} task", "{n} tasks")})</span></td>
                <td>
                  <select class="input" value={person.match} aria-label={person.name} onchange={(e) => change(null, (c) => c, { [person.id]: value(e) })}>
                    <option value="none">{t("No one")}</option>
                    {#each migration.members ?? [] as m (m.id)}<option value={m.id}>{m.name}</option>{/each}
                  </select>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}

      {#if migration.via === "api" && !hasCredentials && plan.projects.some((p) => p.include && p.attachments)}
        <p class="muted small">{t("Enter the connection again to copy the attachments:")}</p>
        {@render credentialFields("cred3")}
      {/if}

      <div class="modal-actions">
        <button class="btn ghost" onclick={onclose}>{t("Close")}</button>
        {#if migration.status !== "done" || touched}
          <button class="btn" disabled={busy || !plan.total} onclick={() => step("start", migration?.via === "api" && hasCredentials ? { credentials } : {})}>
            {resumable ? t("Resume the import") : tn(plan.total, "Import {n} task", "Import {n} tasks")}
          </button>
        {/if}
      </div>
    {/if}
  {/if}
  {#if error}<p class="error-text" role="alert">{error}</p>{/if}
</Modal>

<style>
  .tools { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 12px; margin: 16px 0; }
  .tool { display: flex; flex-direction: column; gap: 4px; align-items: flex-start; padding: 14px; cursor: pointer; text-align: left; }
  .earlier { list-style: none; padding: 0; margin: 8px 0; }
  .earlier li { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; padding: 4px 0; }
  .file { position: relative; overflow: hidden; }
  .file input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
  .field { margin: 12px 0; }
  .check { display: flex; gap: 8px; align-items: center; margin: 6px 0; }
  .project { padding: 14px; margin: 12px 0; }
  .project.off { opacity: 0.7; }
  .head { flex-wrap: wrap; }
  .grid2 { display: grid; grid-template-columns: max-content 1fr; gap: 8px 12px; align-items: center; margin: 12px 0; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; margin: 12px 0; }
  th { text-align: left; font-weight: 500; color: var(--text-secondary); padding: 4px 8px; border-bottom: 1px solid var(--divider); }
  td { padding: 4px 8px; border-bottom: 1px solid var(--divider); }
  .mapping select, .grid2 select, .grid2 input { min-height: 30px; padding: 2px 8px; font-size: 14px; }
  .progress { height: 8px; border-radius: 4px; background: var(--divider); overflow: hidden; margin: 16px 0 8px; }
  .progress span { display: block; height: 100%; background: var(--primary, #2bc2ff); transition: width 0.3s; }
  .errors { display: block; max-height: 200px; overflow: auto; }
  .errors ul { margin: 0; padding-left: 18px; }
</style>
