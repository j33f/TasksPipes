import { app } from "./app.svelte";
import { t } from "./i18n.svelte";
import { checkServerVersion } from "./version.svelte";
import { inbox } from "./inbox.svelte";

/** Closed after this long without any activity on the page, or this long after the page is hidden. */
const IDLE_MS = 5 * 60_000;
const HIDDEN_MS = 60_000;

interface LiveEvent {
  type: "task.sent" | "task.refused" | "incoming.changed" | "task.updated" | "inbox" | "connection.request" | "connection.accepted" | "mention" | "unblocked" | "hello" | "poker" | "lock";
  /** task.updated: the task, who changed it, and whether through their AI agent or an access token. */
  taskId?: string;
  actorId?: string;
  via?: "agent" | "token";
  /** lock: what happened to who edits the task (server/src/locks.ts). */
  change?: "taken" | "released" | "claimed" | "granted" | "refused" | "handedOver";
  /** poker: the pipe whose session changed; whether it opened or closed. */
  pipeId?: string;
  opened?: boolean;
  /** "hello": version of the server. */
  version?: string;
  spaceId?: string;
  task?: { id: string; number: number; title: string };
  by?: string;
  reason?: string;
}

/**
 * Live updates: tasks sent to me or to my teams, and refused tasks coming back.
 * The socket only stays open while someone is using the page; on return it reopens and the data is reloaded.
 */
class Live {
  connected = $state(false);
  /** Closed on purpose (inactivity, hidden page, logout): no reconnecting until there is activity. */
  idle = $state(false);
  /** Bumped on each arrival, to animate the badge. */
  arrivals = $state(0);
  /** Bumped when a Planning Poker session changes (a vote, the cards shown…): its window fetches the state. */
  poker = $state(0);
  /** The last change of a task, for the window showing it (who made it). */
  taskChange = $state<{ taskId: string; actorId?: string; via?: "agent" | "token"; n: number } | null>(null);
  /** The last change of who edits a task, for the window showing it. */
  lockChange = $state<{ taskId: string; change: NonNullable<LiveEvent["change"]>; by: string; n: number } | null>(null);
  /** Pages that show live data (a pipe, a task): the connection stays open while one is shown, even without activity. */
  #holds = 0;

  #ws: WebSocket | null = null;
  #retry = 0;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  #idleTimer: ReturnType<typeof setInterval> | undefined;
  #lastActivity = Date.now();
  #started = false;

  start() {
    if (this.#started) return;
    this.#started = true;
    this.idle = false;
    this.#lastActivity = Date.now();
    for (const e of ["pointerdown", "keydown", "scroll", "touchstart", "mousemove", "focus"]) {
      window.addEventListener(e, this.#onActivity, { passive: true, capture: true });
    }
    document.addEventListener("visibilitychange", this.#onVisibility);
    this.#idleTimer = setInterval(() => {
      if (this.#ws && !this.#holds && Date.now() - this.#lastActivity > IDLE_MS) this.#sleep();
    }, 30_000);
    this.#connect();
  }

  /** Keeps the connection open while something live is shown; returns the function to call when it goes. */
  hold() {
    this.#holds++;
    if (this.idle && this.#started && !document.hidden) this.#wake();
    let held = true;
    return () => {
      if (held) this.#holds--;
      held = false;
    };
  }

  stop() {
    this.#started = false;
    for (const e of ["pointerdown", "keydown", "scroll", "touchstart", "mousemove", "focus"]) {
      window.removeEventListener(e, this.#onActivity, { capture: true });
    }
    document.removeEventListener("visibilitychange", this.#onVisibility);
    clearInterval(this.#idleTimer);
    this.#sleep();
  }

  #onActivity = () => {
    this.#lastActivity = Date.now();
    if (this.idle && !document.hidden) this.#wake();
  };

  #onVisibility = () => {
    clearTimeout(this.#hiddenTimer);
    if (document.hidden) this.#hiddenTimer = setTimeout(() => this.#sleep(), HIDDEN_MS);
    else this.#onActivity();
  };

  /** Back from idle: reconnect and catch up on what happened meanwhile. */
  #wake() {
    this.idle = false;
    this.#retry = 0;
    this.#connect();
    app.refresh();
    inbox.load();
  }

  #sleep() {
    this.idle = true;
    clearTimeout(this.#retryTimer);
    const ws = this.#ws;
    this.#ws = null;
    ws?.close(1000);
    this.connected = false;
  }

  #connect() {
    if (this.#ws || !app.me) return;
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/events`);
    this.#ws = ws;
    ws.onopen = () => {
      this.connected = true;
      // A reconnection after a failure may have missed events.
      if (this.#retry > 0) {
        app.refresh();
        inbox.load();
      }
      this.#retry = 0;
    };
    ws.onmessage = (m) => {
      try {
        this.#handle(JSON.parse(m.data));
      } catch {
        /* ignore malformed messages */
      }
    };
    ws.onclose = (e) => {
      if (this.#ws !== ws) return; // closed on purpose
      this.#ws = null;
      this.connected = false;
      if (e.code === 4401) return app.init(); // session gone
      // Unexpected close: retry with backoff while the page is in use.
      const delay = Math.min(30_000, 1000 * 2 ** this.#retry++);
      this.#retryTimer = setTimeout(() => !this.idle && this.#connect(), delay);
    };
  }

  #handle(e: LiveEvent) {
    if (this.#handleQuiet(e)) return;
    app.refresh();
    // The type comes from the server: only the table's own entries, never an inherited one.
    if (Object.hasOwn(NOTICES, e.type)) return NOTICES[e.type]!(e);
    if (e.type === "incoming.changed" || !e.task) return;
    this.arrivals++;
    app.toast(arrivalMessage(e, e.task), "info", view(e.task.id));
  }

  /** Events that change no page's data, or that only this object follows: true when nothing else is to be done. */
  #handleQuiet(e: LiveEvent): boolean {
    if (e.type === "hello") {
      checkServerVersion(e.version);
      return true;
    }
    if (e.type === "inbox") {
      void inbox.load();
      return true;
    }
    if (e.type === "lock") {
      if (e.task && e.change) this.lockChange = { taskId: e.task.id, change: e.change, by: e.by ?? "", n: (this.lockChange?.n ?? 0) + 1 };
      return true;
    }
    if (e.type === "task.updated" && e.taskId) {
      this.taskChange = { taskId: e.taskId, actorId: e.actorId, via: e.via, n: (this.taskChange?.n ?? 0) + 1 };
    }
    if (e.type === "poker") {
      this.poker++;
      // Opened or closed: the pipe's page shows it; a vote alone reloads nothing else.
      if (e.opened !== undefined) app.refresh();
      return true;
    }
    return false;
  }
}

/** The action of a toast: open the task. */
const view = (taskId: string) => ({ label: t("View"), run: () => app.openTask(taskId) });

/** Toasts of events about the person, by type: nothing else is done for them. */
const NOTICES: Partial<Record<LiveEvent["type"], (e: LiveEvent) => void>> = {
  "connection.request": (e) =>
    app.toast(t("{name} wants to connect with you", { name: e.by ?? "" }), "info", { label: t("View"), run: () => (app.dialog = "settings") }),
  "connection.accepted": (e) => app.toast(t("{name} accepted to connect with you", { name: e.by ?? "" })),
  mention: (e) => e.task && app.toast(t("{name} mentioned you in “{title}”", { name: e.by ?? "", title: e.task.title }), "info", view(e.task.id)),
  unblocked: (e) => e.task && app.toast(t("“{title}” is no longer blocked", { title: e.task.title }), "info", view(e.task.id)),
};

/** A task sent to the person (or their team), or refused by who it was sent to. */
function arrivalMessage(e: LiveEvent, task: NonNullable<LiveEvent["task"]>): string {
  const by = e.by ?? "";
  if (e.type === "task.sent") {
    const where = app.spaces.find((s) => s.id === e.spaceId);
    return where?.kind === "team"
      ? t("{name} sends “{title}” to the team {team}", { name: by, title: task.title, team: where.name })
      : t("{name} sends you “{title}”", { name: by, title: task.title });
  }
  return e.reason
    ? t("{name} refused “{title}”: {reason}", { name: by, title: task.title, reason: e.reason.slice(0, 80) })
    : t("{name} refused “{title}”", { name: by, title: task.title });
}

export const live = new Live();
