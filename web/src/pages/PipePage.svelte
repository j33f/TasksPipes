<script lang="ts">
  import { TASK_DRAG } from "../lib/drag";
  import { onMount, tick, untrack } from "svelte";
  import { notePlaces, playMoves } from "../lib/flip";
  import { live } from "../lib/realtime.svelte";
  import { t } from "../lib/i18n.svelte";
  import { api, errorMessage } from "../lib/api";
  import { autosize } from "../lib/autosize";
  import { app } from "../lib/app.svelte";
  import { router } from "../lib/router.svelte";
  import { openTaskCount } from "../lib/constants";
  import type { PipeDetail, Task } from "../lib/types";
  import SpaceIcon from "../components/SpaceIcon.svelte";
  import Icon from "../components/Icon.svelte";
  import Funnel from "@lucide/svelte/icons/funnel";
  import Markdown from "../components/Markdown.svelte";
  import TaskFilter from "../components/TaskFilter.svelte";
  import TaskCard from "../components/TaskCard.svelte";
  import PipeModal from "../components/PipeModal.svelte";
  import ReportModal from "../components/ReportModal.svelte";
  import IconPicker from "../components/IconPicker.svelte";
  import NewTaskModal from "../components/NewTaskModal.svelte";
  import Calendar from "./Calendar.svelte";
  import TransferModal from "../components/TransferModal.svelte";
  import WebhooksModal from "../components/WebhooksModal.svelte";
  import PipeLinks from "../components/PipeLinks.svelte";
  import { confirmWhileBlocked } from "../lib/dependencies";
  import { PRIORITIES, distinctLabels, matches, pointsText, sumPoints, type TaskFilters } from "../lib/labels";
  import { boardLanes, loadLabel, overLimit } from "../lib/lanes";
  import { activeSprint } from "../lib/sprints";
  import SprintBanner from "../components/SprintBanner.svelte";
  import SprintPlanning from "../components/SprintPlanning.svelte";
  import SprintModal from "../components/SprintModal.svelte";
  import Timeline from "../components/Timeline.svelte";
  import PokerModal from "../components/PokerModal.svelte";

  let { id }: { id: string } = $props();

  let pipe = $state<PipeDetail | null>(null);
  let error = $state("");
  let editing = $state(false);
  // Back from Outline after connecting an account for the reports (OutlineAutoPublish): they open again.
  let reports = $state(router.params.has("outline") || router.params.has("outline_error"));
  let transfer = $state(false);
  let webhooks = $state(false);
  /** Column in which to create a task ("" = the first one). */
  let newTaskStage = $state<string | null>(null);
  let filter = $state("");
  // The tasks the AI kept for the filter typed (null: the text is matched as is).
  let smartIds = $state<string[] | null>(null);
  let mineOnly = $state(false);
  // Filters by label, priority, owner and type, chosen among what the pipe's tasks have.
  let labelFilter = $state("");
  let priorityFilter = $state("");
  let ownerFilter = $state("");
  let typeFilter = $state("");
  let pointsFilter = $state("");
  // The filters' panel, folded on a phone; how many filters are on (shown on its button).
  let filtersOpen = $state(false);
  const activeFilters = $derived([labelFilter, priorityFilter, ownerFilter, typeFilter, pointsFilter].filter(Boolean).length + (mineOnly ? 1 : 0));
  const filters = $derived<TaskFilters>({
    labels: labelFilter ? [labelFilter] : [],
    priority: priorityFilter === "" ? undefined : (Number(priorityFilter) as TaskFilters["priority"]),
    owner: ownerFilter || undefined,
    type: typeFilter || undefined,
    points: pointsFilter === "" ? undefined : pointsFilter === "none" ? "none" : Number(pointsFilter),
  });
  const labelChoices = $derived(distinctLabels((pipe?.tasks ?? []).flatMap((x) => x.labels)));
  const ownerChoices = $derived(
    [...new Map((pipe?.tasks ?? []).filter((x) => x.assignee).map((x) => [x.assignee!.id, x.assignee!])).values()].sort((a, b) => a.name.localeCompare(b.name))
  );
  // Points are shown (column totals, filter) once a task of the pipe has some.
  const pointChoices = $derived([...new Set((pipe?.tasks ?? []).flatMap((x) => (x.points === null ? [] : [x.points])))].sort((a, b) => a - b));
  const typeChoices = $derived(app.taskTypesFor(pipe?.kind).filter((tt) => (pipe?.tasks ?? []).some((x) => x.taskType === tt.id)));
  // A filter is offered only when it can sort something out (or while it is on, so that it can be turned off).
  const hasPriorities = $derived((pipe?.tasks ?? []).some((x) => x.priority));
  const isTeam = $derived(pipe?.space.kind === "team");
  const hasMine = $derived((pipe?.tasks ?? []).some((x) => x.assignee?.id === app.me?.user.id));
  const ownerLanes = $derived(isTeam && ownerChoices.length > 0);
  const typeLanes = $derived(typeChoices.length > 1);

  // Drag & drop state
  let draggedId = $state<string | null>(null);
  let drop = $state<{ stage: string; lane: string; index: number } | null>(null);

  // Swimlanes: one row of columns per owner (team pipes) or per task type; remembered in the browser.
  type LanesBy = "none" | "owner" | "type";
  const readLanes = (): LanesBy => {
    try {
      const v = localStorage.getItem("tp:pipeLanes");
      return v === "owner" || v === "type" ? v : "none";
    } catch {
      return "none";
    }
  };
  let lanesBy = $state<LanesBy>(readLanes());
  function setLanes(v: LanesBy) {
    lanesBy = v;
    try { localStorage.setItem("tp:pipeLanes", v); } catch { /* storage unavailable */ }
  }

  // Board (kanban), sprint planning or agenda (calendar) view of the pipe; remembered in the browser.
  type PipeView = "board" | "calendar" | "planning" | "timeline";
  const readView = (): PipeView => {
    try {
      const v = localStorage.getItem("tp:pipeView");
      return v === "calendar" || v === "planning" || v === "timeline" ? v : "board";
    } catch { return "board"; }
  };
  let chosenView = $state<PipeView>(readView());
  // Pipes in sprints: their sprints, and the one the board shows (the one under way by default).
  // The AI never sees a confidential or team-only pipe: no smart filter there.
  const confidentialPipe = $derived(Boolean(app.pipeType(pipe?.kind)?.confidential || app.pipeType(pipe?.kind)?.teamOnly));
  const inSprints = $derived(Boolean(app.pipeType(pipe?.kind)?.sprints && pipe?.sprints));
  const pipeView = $derived<PipeView>((chosenView === "planning" || chosenView === "timeline") && !inSprints ? "board" : chosenView);
  let sprintChoice = $state<string | null>(null);
  const shownSprintId = $derived(inSprints ? (sprintChoice ?? activeSprint(pipe?.sprints)?.id ?? "all") : "all");
  const shownSprint = $derived(pipe?.sprints?.find((s) => s.id === shownSprintId) ?? null);
  let newSprint = $state(false);
  let poker = $state(false);
  // A task reached from a notification is shown on the board, whatever the filters (not remembered).
  $effect(() => {
    const id = app.highlight;
    if (!id || !pipe?.tasks.some((x) => x.id === id)) return;
    untrack(() => {
      chosenView = "board";
      sprintChoice = "all";
      filter = "";
      smartIds = null;
      mineOnly = false;
      labelFilter = priorityFilter = ownerFilter = typeFilter = pointsFilter = "";
    });
  });
  function setPipeView(v: PipeView) {
    chosenView = v;
    try { localStorage.setItem("tp:pipeView", v); } catch { /* storage unavailable */ }
  }

  // Changes made by the others (and by one's agent) show while the board is open, even left untouched.
  onMount(() => live.hold());

  // A reload while a card is dragged would redraw the board under the pointer: it waits for the drop.
  let reloadAfterDrag = false;
  $effect(() => {
    app.version;
    const pipeId = id;
    untrack(() => (draggedId ? (reloadAfterDrag = true) : loadPipe(pipeId)));
  });
  function endDrag() {
    draggedId = null;
    drop = null;
    if (reloadAfterDrag) {
      reloadAfterDrag = false;
      loadPipe(id);
    }
  }

  function loadPipe(pipeId: string) {
    api.get<PipeDetail>(`/pipes/${pipeId}`)
      .then(async (p) => {
        // Changed by someone else meanwhile: the cards glide to their new place (one's own moves are already shown).
        const same = pipe?.id === p.id;
        const before = same ? notePlaces() : new Map();
        pipe = p;
        if (same) {
          await tick();
          playMoves(before);
        }
      })
      .catch((err) => (error = errorMessage(err)));
  }

  const visible = $derived(
    (pipe?.tasks ?? []).filter(
      (x) =>
        (smartIds ? smartIds.includes(x.id) : !filter.trim() || x.title.toLowerCase().includes(filter.trim().toLowerCase())) &&
        (!mineOnly || x.assignee?.id === app.me?.user.id) &&
        (shownSprintId === "all" || (shownSprintId === "backlog" ? !x.sprintId : x.sprintId === shownSprintId)) &&
        matches(x, filters)
    )
  );
  const boardColumns = $derived(app.columnsFor(pipe?.kind));
  // Swimlanes the pipe cannot use (no owner, a single task type) fall back to none; the choice stays remembered.
  const shownLanes = $derived<LanesBy>((lanesBy === "owner" && ownerLanes) || (lanesBy === "type" && typeLanes) ? lanesBy : "none");
  const lanes = $derived(boardLanes(visible, shownLanes));
  // Tasks per lane and column.
  const cells = $derived(
    Object.fromEntries(lanes.map((l) => [l.id, Object.fromEntries(boardColumns.map((c) => [c.id, visible.filter((x) => x.stage === c.id && l.has(x))]))])) as
      Record<string, Record<string, Task[]>>
  );
  // A column's load counts all its tasks, whatever the filters.
  const load = (stage: string) => (pipe?.tasks ?? []).filter((x) => x.stage === stage).length;

  function ondragover(e: DragEvent, stage: string, lane: string) {
    if (!draggedId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const body = e.currentTarget as HTMLElement;
    const cards = [...body.querySelectorAll<HTMLElement>("[data-task-card]")].filter((c) => c.dataset.taskCard !== draggedId);
    let index = cards.length;
    for (let i = 0; i < cards.length; i++) {
      const r = cards[i].getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) {
        index = i;
        break;
      }
    }
    drop = { stage, lane, index };
  }

  // Every task done or abandoned: the pipe can be closed.
  const finished = $derived(Boolean(pipe?.tasks.length) && openTaskCount(pipe!.counts) === 0);

  async function save(body: Record<string, unknown>) {
    if (!pipe) return;
    Object.assign(pipe, body);
    try {
      await api.patch(`/pipes/${pipe.id}`, body);
    } catch (err) {
      app.toast(errorMessage(err), "error");
    }
    app.refresh();
  }

  // Inline title, like an Outline document: saved on blur or Enter, Escape cancels.
  function rename(e: FocusEvent) {
    const input = e.currentTarget as HTMLTextAreaElement;
    const name = input.value.trim();
    if (!pipe || !name || name === pipe.name) {
      input.value = pipe?.name ?? "";
      return;
    }
    save({ name });
  }

  function titleKeydown(e: KeyboardEvent) {
    const input = e.currentTarget as HTMLTextAreaElement;
    if (e.key === "Escape") input.value = pipe?.name ?? "";
    if (e.key === "Enter" || e.key === "Escape") {
      e.preventDefault();
      input.blur();
    }
  }

  async function setArchived(archived: boolean) {
    try {
      await api.patch(`/pipes/${id}`, { archived });
      app.toast(archived ? t("Pipe archived") : t("Pipe unarchived"));
      app.refresh();
    } catch (err) {
      app.toast(errorMessage(err), "error");
    }
  }

  async function ondrop(e: DragEvent) {
    e.preventDefault();
    if (!pipe || !draggedId || !drop) return;
    const task = pipe.tasks.find((x) => x.id === draggedId)!;
    const siblings = cells[drop.lane][drop.stage].filter((x) => x.id !== draggedId);
    // Dropped in another lane: its owner or type changes too.
    const lane = lanes.find((l) => l.id === drop!.lane)!;
    const change = lane.has(task) ? null : lane.change;
    const prev = siblings[drop.index - 1];
    const next = siblings[drop.index];
    const position = prev && next ? (prev.position + next.position) / 2 : prev ? prev.position + 1 : next ? next.position - 1 : 1;
    const { stage } = drop;
    draggedId = null;
    drop = null;
    if (task.stage === stage && task.position === position && !change) return;
    if (!confirmWhileBlocked(task, app.columnsFor(pipe.kind).find((c) => c.id === stage)?.status)) return;
    // Optimistic update, then reconcile with the server.
    pipe.tasks = pipe.tasks.map((x) => (x.id === task.id ? { ...x, stage, position } : x)).sort((a, b) => a.position - b.position);
    try {
      if (task.stage !== stage || task.position !== position) await api.post(`/tasks/${task.id}/move`, { pipeId: pipe.id, stage, position });
      if (change) await api.patch(`/tasks/${task.id}`, change);
    } catch (err) {
      app.toast(errorMessage(err), "error");
    }
    app.refresh();
  }
</script>

{#if error}
  <div class="page"><div class="callout danger">{error}</div></div>
{:else if pipe}
  <div class="page wide">
    <div class="page-header">
      <div class="grow">
        <div class="breadcrumb">
          <a href={`/spaces/${pipe.space.id}`}><SpaceIcon space={pipe.space} size={16} />{pipe.space.id === app.me?.personalSpaceId ? t("My space") : pipe.space.name}</a>
          <span>›</span><span>{t("Pipe")}</span>
        </div>
        <h1>
          <span class="title-row">
            <IconPicker icon={pipe.icon} color={pipe.color} kind={pipe.kind} editable={pipe.canManage} size={28}
              onchange={(next) => save(next)} />
            {#if pipe.canManage}
              <textarea class="title-input" rows="1" value={pipe.name} use:autosize={pipe.name} maxlength="120" aria-label={t("Pipe name")}
                onblur={rename} onkeydown={titleKeydown}></textarea>
            {:else}
              <span>{pipe.name}</span>
            {/if}
          </span>
          {#if pipe.archived}<span class="badge"><Icon name="archive" size={12} />{t("Archived")}</span>{/if}
          {#if app.pipeType(pipe.kind)}<span class="badge">{app.pipeType(pipe.kind)?.label}</span>{/if}
          {#if pipe.visibility === "open"}
            <span class="badge open"><Icon name="globe" size={12} />{t("Open")}</span>
          {:else}
            <span class="badge">{#if pipe.space.kind === "team"}<Icon name="users" size={12} />{t("Team")}{:else}<Icon name="lock" size={12} />{t("Personal")}{/if}</span>
          {/if}
        </h1>
        {#if pipe.description}<div class="description"><Markdown source={pipe.description} compact /></div>{/if}
        <PipeLinks {pipe} onchange={() => app.refresh()} />
        {#if pipe.archived}
          <div class="callout row archived">
            <Icon name="archive" />
            <span class="grow">{t("This pipe is archived: it no longer shows in lists and takes no new tasks.")}</span>
            {#if pipe.canManage}<button class="btn small neutral" onclick={() => setArchived(false)}>{t("Unarchive")}</button>{/if}
          </div>
        {/if}
        {#if finished && !pipe.archived && !pipe.isDefault && pipe.canManage}
          <div class="callout row archived">
            <Icon name="check" />
            <span class="grow">{t("All the tasks of this pipe are done or dropped.")}</span>
            <button class="btn small" onclick={() => setArchived(true)}><Icon name="archive" size={16} />{t("Archive the pipe")}</button>
          </div>
        {/if}
        {#if !pipe.canManage}
          <div class="subtitle">{t("Open pipe of {name}: you can add tasks and comment; only its members move them forward.", { name: pipe.space.name })}</div>
        {/if}
      </div>
      <div class="row wrap tools">
        <div class="seg" role="group" aria-label={t("View")}>
          <button class:active={pipeView === "board"} onclick={() => setPipeView("board")}>{t("Board")}</button>
          {#if inSprints}<button class:active={pipeView === "planning"} onclick={() => setPipeView("planning")}>{t("Planning")}</button>{/if}
          {#if inSprints}<button class:active={pipeView === "timeline"} onclick={() => setPipeView("timeline")}>{t("Timeline")}</button>{/if}
          <button class:active={pipeView === "calendar"} onclick={() => setPipeView("calendar")}>{t("Agenda")}</button>
        </div>
        {#if (pipeView === "board" || pipeView === "timeline") && inSprints}
          <select class="input sprint-select" value={shownSprintId} aria-label={t("Sprint")}
            onchange={(e) => (sprintChoice = (e.currentTarget as HTMLSelectElement).value)}>
            <option value="all">{t("All the sprints")}</option>
            <option value="backlog">{t("Backlog (no sprint)")}</option>
            {#each pipe.sprints ?? [] as s (s.id)}
              <option value={s.id}>{s.name}{s.status === "active" ? ` · ${t("under way")}` : s.status === "closed" ? ` · ${t("closed")}` : ""}</option>
            {/each}
          </select>
        {/if}
        {#if pipeView === "board"}
        <TaskFilter class="filter" bind:value={filter} bind:smart={smartIds} taskIds={pipe.tasks.map((x) => x.id)} canAsk={!confidentialPipe} />
        <!-- On a phone the filters fold into one button (they took four lines before the board). -->
        <button class="btn neutral filters-toggle" class:active-toggle={activeFilters > 0} aria-expanded={filtersOpen} aria-controls="pipe-filters"
          onclick={() => (filtersOpen = !filtersOpen)}>
          <Funnel size={16} strokeWidth={1.8} />{t("Filters")}{#if activeFilters} <span class="count">{activeFilters}</span>{/if}
        </button>
        <div id="pipe-filters" class="filters" class:open={filtersOpen}>
          {#if labelChoices.length || labelFilter}
            <select class="input filter-select" bind:value={labelFilter} aria-label={t("Label")}>
              <option value="">{t("Any label")}</option>
              {#each labelChoices as l (l.name)}<option value={l.name}>{l.name}</option>{/each}
            </select>
          {/if}
          {#if hasPriorities || priorityFilter}
            <select class="input filter-select" bind:value={priorityFilter} aria-label={t("Priority")}>
              <option value="">{t("Any priority")}</option>
              {#each PRIORITIES as p (p.value)}<option value={String(p.value)}>{t(p.label)}</option>{/each}
              <option value="0">{t("No priority")}</option>
            </select>
          {/if}
          {#if pointChoices.length || pointsFilter}
            <select class="input filter-select" bind:value={pointsFilter} aria-label={t("Points")}>
              <option value="">{t("Any points")}</option>
              {#each pointChoices as n (n)}<option value={String(n)}>{pointsText(n)}</option>{/each}
              <option value="none">{t("No points")}</option>
            </select>
          {/if}
          {#if isTeam && (ownerChoices.length || ownerFilter)}
            <select class="input filter-select" bind:value={ownerFilter} aria-label={t("Owner")}>
              <option value="">{t("Any owner")}</option>
              {#each ownerChoices as u (u.id)}<option value={u.id}>{u.name}</option>{/each}
              <option value="none">{t("Unassigned")}</option>
            </select>
          {/if}
          {#if typeChoices.length > 1 || typeFilter}
            <select class="input filter-select" bind:value={typeFilter} aria-label={t("Task type")}>
              <option value="">{t("Any task type")}</option>
              {#each typeChoices as tt (tt.id)}<option value={tt.id}>{tt.label}</option>{/each}
            </select>
          {/if}
          {#if isTeam && (hasMine || mineOnly)}
            <button class="btn neutral" class:active-toggle={mineOnly} onclick={() => (mineOnly = !mineOnly)}>
              <Icon name="user" size={16} />{t("Mine")}
            </button>
          {/if}
          {#if ownerLanes || typeLanes}
            <select class="input filter-select" value={shownLanes} aria-label={t("Swimlanes")} onchange={(e) => setLanes((e.currentTarget as HTMLSelectElement).value as LanesBy)}>
              <option value="none">{t("No swimlanes")}</option>
              {#if ownerLanes}<option value="owner">{t("Swimlanes by owner")}</option>{/if}
              {#if typeLanes}<option value="type">{t("Swimlanes by task type")}</option>{/if}
            </select>
          {/if}
        </div>
        {/if}
        <button class="btn neutral icon" class:active-toggle={app.isPinned(pipe.id)}
          title={app.isPinned(pipe.id) ? t("Unpin from the menu") : t("Pin to the menu")}
          onclick={() => app.setPinned(pipe!.id, !app.isPinned(pipe!.id)).catch((err) => app.toast(errorMessage(err), "error"))}>
          <Icon name="pin" />
        </button>
        <button class="btn neutral icon" title={t("Reports")} onclick={() => (reports = true)}><Icon name="chart" /></button>
        <button class="btn neutral icon" title={t("Export and import")} onclick={() => (transfer = true)}><Icon name="archive" /></button>
        {#if pipe.canManage && !app.pipeType(pipe.kind)?.confidential && !app.pipeType(pipe.kind)?.teamOnly}
          <button class="btn neutral icon" title={t("Webhooks")} onclick={() => (webhooks = true)}><Icon name="bolt" /></button>
        {/if}
        {#if pipe.canManage}
          <button class="btn neutral icon" title={t("Edit the pipe")} onclick={() => (editing = true)}><Icon name="settings" /></button>
        {/if}
        {#if pipe.canAddTasks}
          <button class="btn" onclick={() => (newTaskStage = "")}><Icon name="plus" size={18} />{t("New task")}</button>
        {/if}
      </div>
    </div>

    {#if pipe.poker?.open && !poker}
      <div class="callout row poker-open" role="status">
        <Icon name="users" />
        <span class="grow">{t("A Planning Poker session is open in this pipe.")}</span>
        <button class="btn small" onclick={() => (poker = true)}>{t("Join it")}</button>
      </div>
    {/if}
    {#if pipeView === "board" && shownSprint}
      <SprintBanner {pipe} sprint={shownSprint} />
    {:else if pipeView === "board" && inSprints && !pipe.sprints?.length && pipe.canManage && !pipe.archived}
      <div class="callout row sprint-start">
        <Icon name="target" />
        <span class="grow">{t("This pipe works in sprints: plan the first one, then put tasks of the backlog in it.")}</span>
        <button class="btn small" onclick={() => (newSprint = true)}><Icon name="plus" size={16} />{t("New sprint")}</button>
      </div>
    {/if}
    {#if pipeView === "planning" && inSprints}
      <SprintPlanning {pipe} onpoker={() => (poker = true)} />
    {:else if pipeView === "timeline" && inSprints}
      <Timeline {pipe} sprintId={shownSprintId} />
    {:else if pipeView === "board"}
    <div class="board" style="--columns:{boardColumns.length}">
      <div class="board-row">
        {#each boardColumns as s (s.id)}
          {@const n = load(s.id)}
          <header class="column-header" class:over={overLimit(n, s.wipLimit)}
            title={s.wipLimit ? t("Work in progress limit: {n}", { n: s.wipLimit }) : undefined}>
            <span class="status-dot" style="background:{s.color}"></span>
            <span>{s.label}</span>
            <span class="count neutral">{loadLabel(n, s.wipLimit)}</span>
            {#if pointChoices.length}
              {@const pts = sumPoints(visible.filter((x) => x.stage === s.id))}
              <span class="col-points" title={t("Points of the tasks shown")}>{t("{n} pts", { n: pts })}</span>
            {/if}
            {#if overLimit(n, s.wipLimit)}<span class="sr-only">{t("Over its limit")}</span>{/if}
            <!-- Adding a task without scrolling down to the end of a long column. -->
            {#if pipe.canAddTasks}
              <button class="btn ghost icon col-add" title={t("Add a task to {column}", { column: s.label })}
                aria-label={t("Add a task to {column}", { column: s.label })} onclick={() => (newTaskStage = s.id)}>
                <Icon name="plus" size={16} />
              </button>
            {/if}
          </header>
        {/each}
      </div>
      {#each lanes as lane (lane.id)}
        {#if lane.label !== null}
          <div class="lane-title">{lane.label}<span class="count neutral">{Object.values(cells[lane.id]).reduce((a, l) => a + l.length, 0)}</span></div>
        {/if}
        <div class="board-row lane">
          {#each boardColumns as s (s.id)}
            {@const tasks = cells[lane.id][s.id]}
            {@const others = tasks.filter((x) => x.id !== draggedId)}
            <div class="column-body" class:drop-target={drop?.stage === s.id && drop.lane === lane.id} role="list"
              data-lane={lane.id} data-stage={s.id}
              ondragover={(e) => ondragover(e, s.id, lane.id)} {ondrop}
              ondragleave={(e) => { if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) drop = null; }}>
              <!-- The dragged card stays in the page, faded, until the drop: taking it out of the page while dragged
                   lets the browser drop the drag (no lift, no drop). -->
              {#each tasks as x (x.id)}
                {#if drop?.stage === s.id && drop.lane === lane.id && x.id !== draggedId && drop.index === others.indexOf(x)}<div class="drop-indicator"></div>{/if}
                <TaskCard task={x} draggable={pipe.canManage} dragging={x.id === draggedId}
                  ondragstart={(e) => {
                    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer?.setData("text/plain", x.id);
                    // For a pipe of the sidebar to take it (Sidebar.svelte).
                    e.dataTransfer?.setData(TASK_DRAG, JSON.stringify({ id: x.id, title: x.title, pipeId: pipe!.id, spaceId: pipe!.space.id }));
                    // Not while the browser takes the card's picture.
                    setTimeout(() => (draggedId = x.id));
                  }}
                  ondragend={endDrag} />
              {/each}
              {#if drop?.stage === s.id && drop.lane === lane.id && drop.index >= others.length}<div class="drop-indicator"></div>{/if}
              {#if pipe.canAddTasks && lane.change === null}
                <button class="btn ghost small add" onclick={() => (newTaskStage = s.id)}><Icon name="plus" size={16} />{t("Add")}</button>
              {/if}
            </div>
          {/each}
        </div>
      {/each}
    </div>
    {:else}
      <Calendar pipe={{ id: pipe.id, name: pipe.name, spaceId: pipe.space.id, kind: pipe.kind, canAddTasks: pipe.canAddTasks }} />
    {/if}
  </div>

  {#if editing}<PipeModal spaceId={pipe.space.id} pipe={pipe} onclose={() => (editing = false)} />{/if}
  {#if reports}<ReportModal {pipe} onclose={() => (reports = false)} />{/if}
  {#if transfer}<TransferModal {pipe} onclose={() => (transfer = false)} />{/if}
  {#if webhooks}<WebhooksModal pipeId={pipe.id} sprints={inSprints} onclose={() => (webhooks = false)} />{/if}
  {#if newTaskStage !== null}
    <NewTaskModal pipe={{ id: pipe.id, name: pipe.name, spaceId: pipe.space.id, kind: pipe.kind }} stage={newTaskStage || null}
      sprintId={shownSprint && shownSprint.status !== "closed" && pipeView === "board" ? shownSprint.id : null}
      onclose={() => (newTaskStage = null)} />
  {/if}
  {#if newSprint}<SprintModal pipeId={pipe.id} onclose={() => (newSprint = false)} />{/if}
  {#if poker}<PokerModal {pipe} onclose={() => (poker = false)} />{/if}
{/if}

<style>
  .page-header { margin-bottom: 16px; }
  .sprint-select { width: auto; max-width: 220px; }
  .sprint-start, .poker-open { margin-bottom: 12px; align-items: center; }
  .poker-open .btn { flex-shrink: 0; }
  .sprint-start .btn { flex-shrink: 0; }
  .archived { margin-top: 10px; align-items: center; }
  /* Keep the button at its natural size on narrow widths; let the message column shrink instead. */
  .archived .btn { flex-shrink: 0; }
  /* The icon and the name on one line (the name wraps); the badges below when they do not fit. */
  .page-header h1 { gap: 6px; flex-wrap: wrap; align-items: flex-start; }
  .title-row { display: flex; align-items: flex-start; gap: 6px; flex: 1 1 100%; min-width: 0; }
  /* The icon (28px and the picker's 4px padding: 36px) centred on the title's first line (line-height 1.2em). */
  .title-row > :global(:first-child) { flex-shrink: 0; margin-top: calc(0.6em - 18px); }
  .page-header h1 :global(.badge) { margin-left: 4px; }
  .title-input {
    font: inherit; color: inherit; border: 0; outline: none; background: none; padding: 0 2px; margin: 0;
    border-radius: 4px; min-width: 0; flex: 1 1 auto; line-height: 1.2; resize: none; overflow: hidden; display: block;
  }
  .title-input:hover { background: var(--list-hover); }
  @media (max-width: 600px) { .page-header h1 { font-size: 22px; } }
  .title-input:focus { background: none; box-shadow: inset 0 -2px 0 var(--accent); border-radius: 0; }
  .description { margin-top: 6px; color: var(--text-secondary); max-width: 760px; }
  :global(.task-filter.filter .input) { width: 180px; }
  /* Wide screens: the filters sit in the toolbar, as if the panel were not there. */
  .filters { display: contents; }
  .filters-toggle { display: none; }
  .filters-toggle .count {
    min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; font-size: 11px; line-height: 18px;
    background: var(--accent); color: #fff; text-align: center;
  }
  @media (max-width: 700px) {
    :global(.task-filter.filter) { flex: 1 1 140px; }
    :global(.task-filter.filter .input) { width: 100%; }
    .filters-toggle { display: inline-flex; }
    .filters { display: none; }
    .filters.open { display: flex; flex-wrap: wrap; gap: 8px; flex-basis: 100%; }
    .filters.open > :global(*) { flex: 1 1 calc(50% - 4px); min-width: 0; }
  }
  .filter-select { width: auto; }
  .active-toggle { box-shadow: inset 0 0 0 1px var(--accent); color: var(--accent); }
  .board { overflow: auto; flex: 1; min-height: 0; padding-bottom: 8px; }
  .board-row { display: grid; grid-template-columns: repeat(var(--columns), 272px); gap: 12px; width: max-content; }
  .column-header {
    display: flex; align-items: center; gap: 8px; padding: 10px 12px 6px; font-weight: 600; font-size: 14px;
    background: var(--background-secondary); border-radius: 10px 10px 0 0; position: sticky; top: 0; z-index: 1;
  }
  .column-header.over { box-shadow: inset 0 3px 0 var(--danger, #ed2651); }
  .column-header .col-points { margin-left: auto; font-size: 12px; color: var(--text-tertiary); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .column-header .col-add { margin: -4px -6px -4px auto; width: 26px; height: 26px; min-height: 26px; padding: 0; color: var(--text-tertiary); }
  .column-header .col-points + .col-add, .column-header .col-points ~ .col-add { margin-left: 4px; }
  .column-header.over .count { background: var(--danger, #ed2651); color: #fff; }
  .column-body { padding: 4px 8px 8px; display: flex; flex-direction: column; gap: 8px; min-height: 80px; background: var(--background-secondary); }
  .board-row:last-child .column-body { border-radius: 0 0 10px 10px; }
  .lane .column-body { min-height: 60px; }
  .column-body.drop-target { box-shadow: inset 0 0 0 2px var(--accent); }
  .lane-title {
    display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 13px; color: var(--text-secondary);
    padding: 10px 4px 4px; background: var(--background); position: sticky; left: 0; width: max-content;
  }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .drop-indicator { height: 3px; background: var(--accent); border-radius: 2px; margin: -4px 0; }
  .add { justify-content: flex-start; color: var(--text-tertiary); width: 100%; }
</style>
