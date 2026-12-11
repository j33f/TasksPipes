<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { prefs, t, tn } from "./lib/i18n.svelte";
  import { app } from "./lib/app.svelte";
  import { live } from "./lib/realtime.svelte";
  import { reloadNow, update } from "./lib/version.svelte";
  import { interceptLinks, navigate, router, setParams } from "./lib/router.svelte";
  import Sidebar from "./components/Sidebar.svelte";
  import TaskModal from "./components/TaskModal.svelte";
  import TaskContextMenu from "./components/TaskContextMenu.svelte";
  import Icon from "./components/Icon.svelte";
  import Login from "./pages/Login.svelte";
  import MagicLogin from "./pages/MagicLogin.svelte";
  import OAuthConsent from "./pages/OAuthConsent.svelte";
  import AccountModal from "./components/AccountModal.svelte";
  import CalendarModal from "./components/CalendarModal.svelte";
  import MyReportModal from "./components/MyReportModal.svelte";
  import AboutModal from "./components/AboutModal.svelte";
  import InviteModal from "./components/InviteModal.svelte";
  import SearchModal from "./components/SearchModal.svelte";
  import PushPrompt from "./components/PushPrompt.svelte";
  import NotificationBell from "./components/NotificationBell.svelte";
  import InboxModal from "./components/InboxModal.svelte";
  import { inbox } from "./lib/inbox.svelte";
  import { isSearchShortcut } from "./lib/search";
  import { onSaveShortcut } from "./lib/save-shortcut";
  import Home from "./pages/Home.svelte";
  import SpacePage from "./pages/SpacePage.svelte";
  import PipePage from "./pages/PipePage.svelte";
  import MyTasks from "./pages/MyTasks.svelte";
  import Next from "./pages/Next.svelte";
  import Calendar from "./pages/Calendar.svelte";
  import Designer from "./pages/Designer.svelte";
  import Admin from "./pages/Admin.svelte";
  import AccountDelete from "./pages/AccountDelete.svelte";
  import AccountMerge from "./pages/AccountMerge.svelte";
  import ChatLink from "./pages/ChatLink.svelte";

  let navOpen = $state(false);

  onMount(() => {
    app.init();
  });

  // Shared data (spaces, users) is loaded on login; then live updates keep it fresh.
  // Polling only stands in while the live connection is down and the page is in use.
  $effect(() => {
    if (!app.me) return inbox.reset();
    app.loadShared().catch(() => {});
    inbox.load();
    live.start();
    const timer = setInterval(() => {
      if (!live.connected && !live.idle && !document.hidden) {
        app.loadShared().catch(() => {});
        inbox.load();
      }
    }, 30_000);
    return () => {
      clearInterval(timer);
      live.stop();
    };
  });

  // Language and theme on <html> (the stylesheet follows data-theme, else the system).
  $effect(() => {
    document.documentElement.lang = prefs.lang;
    if (prefs.theme) document.documentElement.dataset.theme = prefs.theme;
    else delete document.documentElement.dataset.theme;
  });

  // Once signed in, the profile's choices prevail (they follow the person from one browser to another).
  $effect(() => {
    const user = app.me?.user;
    if (user) untrack(() => prefs.set({ locale: user.locale, theme: user.theme }));
  });

  // Pipe and task types come translated by the server: reload them when the language changes.
  let catalogLang = prefs.lang;
  $effect(() => {
    const lang = prefs.lang;
    if (lang !== catalogLang && app.me) {
      catalogLang = lang;
      untrack(() => app.loadCatalog().catch(() => {}));
    }
  });

  // Pending tasks: in the tab title and, where supported, on the installed app's icon.
  $effect(() => {
    const n = app.me ? app.pendingCount : 0;
    document.title = n ? `(${n}) TasksPipes` : "TasksPipes";
    const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    (n ? nav.setAppBadge?.(n) : nav.clearAppBadge?.())?.catch(() => {});
  });

  /**
   * Where to go back after signing in: only the consent page of an OAuth connection (a link from an application),
   * never anywhere else, so that a crafted sign-in link cannot send people to another site.
   */
  const CONSENT = /^\/oauth\/consent\?request=[A-Za-z0-9_-]+$/;
  // …or the page linking a chat account (a link the /taskspipes command gives).
  const CHAT_LINK = /^\/chat\/link\?t=[A-Za-z0-9_.-]+$/;
  const mayReturnTo = (next: string) => CONSENT.test(next) || CHAT_LINK.test(next);
  // Also kept in the tab: signing in with Outline or the company's provider leaves the page and comes back to "/".
  const NEXT_KEY = "tp:oauth-next";
  const remember = (next: string) => {
    try {
      sessionStorage.setItem(NEXT_KEY, next);
    } catch {
      /* the next parameter remains */
    }
  };
  const recall = () => {
    try {
      const next = sessionStorage.getItem(NEXT_KEY) ?? "";
      sessionStorage.removeItem(NEXT_KEY);
      return mayReturnTo(next) ? next : null;
    } catch {
      return null;
    }
  };
  const returnTo = () => {
    const next = router.params.get("next") ?? "";
    return mayReturnTo(next) ? next : recall() ?? "/";
  };

  // Logged out users are sent to the login page, logged in users away from it.
  $effect(() => {
    // Pages of e-mailed links work signed in or not.
    if (["/login/magic", "/account/delete", "/account/merge"].includes(router.path)) return;
    if (app.me === null && (router.path === "/oauth/consent" || router.path === "/chat/link")) {
      remember(router.path + router.search);
      navigate(`/login?next=${encodeURIComponent(router.path + router.search)}`, { replace: true });
      return;
    }
    // Back from a sign-in that left the page, on the way to a consent.
    if (app.me && router.path === "/") {
      const next = recall();
      if (next) navigate(next, { replace: true });
    }
    if (app.me === null && router.path !== "/login") navigate(`/login${router.search}`, { replace: true });
    if (app.me && router.path === "/login") navigate(returnTo(), { replace: true });
  });

  $effect(() => {
    router.path;
    navOpen = false;
  });

  const route = $derived.by(() => {
    const p = router.path;
    let m: RegExpMatchArray | null;
    if (p === "/") return { name: "home" } as const;
    if (p === "/tasks") return { name: "tasks" } as const;
    if (p === "/next") return { name: "next" } as const;
    if (p === "/calendar") return { name: "calendar" } as const;
    if (p === "/designer") return { name: "designer" } as const;
    if (p === "/admin" && app.me?.admin) return { name: "admin" } as const;
    if ((m = p.match(/^\/spaces\/([^/]+)$/))) return { name: "space", id: m[1] } as const;
    if ((m = p.match(/^\/pipes\/([^/]+)$/))) return { name: "pipe", id: m[1] } as const;
    return { name: "notfound" } as const;
  });
  const taskId = $derived(router.params.get("task"));
  // "/?about" (the notification of a new version) opens the About dialog.
  $effect(() => {
    if (app.me && router.params.has("about")) {
      app.dialog = "about";
      setParams({ about: null }, { replace: true });
    }
  });

  // "/?settings" (back from connecting one's daily report to Outline) opens the settings.
  $effect(() => {
    if (app.me && router.params.has("settings")) {
      app.dialog = "settings";
      setParams({ settings: null }, { replace: true });
    }
  });

  // Ctrl/⌘ + K opens the search from anywhere once signed in.
  function onkeydown(e: KeyboardEvent) {
    if (app.me && isSearchShortcut(e)) {
      e.preventDefault();
      app.dialog = "search";
      return;
    }
    // Ctrl/⌘ + Enter presses the save button of what is being edited.
    onSaveShortcut(e);
  }
</script>

<svelte:document onclick={interceptLinks} />
<svelte:window {onkeydown} />

{#if router.path === "/login/magic"}
  {#if app.me !== undefined}<MagicLogin />{/if}
{:else if router.path === "/oauth/consent"}
  {#if app.me}<OAuthConsent />{/if}
{:else if router.path === "/chat/link"}
  {#if app.me}<ChatLink />{/if}
{:else if router.path === "/account/delete"}
  {#if app.me !== undefined}<AccountDelete />{/if}
{:else if router.path === "/account/merge"}
  {#if app.me !== undefined}<AccountMerge />{/if}
{:else if app.me === null && router.path === "/login"}
  <Login />
{:else if app.me}
  <div class="layout">
    <Sidebar open={navOpen} onclose={() => (navOpen = false)} />
    <main class="main">
      {#if update.available}
        <div class="update-bar" role="status">
          <span>{t("A new version of TasksPipes is available.")}</span>
          <button class="btn small" onclick={reloadNow}>{t("Reload")}</button>
        </div>
      {/if}
      <PushPrompt />
      <div class="mobile-bar">
        <button class="btn ghost icon menu-btn" onclick={() => (navOpen = !navOpen)}
          aria-label={app.pendingCount ? tn(app.pendingCount, "Menu, {n} task waiting", "Menu, {n} tasks waiting") : t("Menu")}>
          <Icon name="menu" />
          {#if app.pendingCount}
            {#key live.arrivals}<span class="pastille" class:pulse={live.arrivals > 0}>{app.pendingCount > 99 ? "99+" : app.pendingCount}</span>{/key}
          {/if}
        </button>
        <strong>TasksPipes</strong>
        <span class="mobile-bar-end"><NotificationBell /></span>
      </div>
      {#if route.name === "home"}
        <Home />
      {:else if route.name === "tasks"}
        <MyTasks />
      {:else if route.name === "next"}
        <Next />
      {:else if route.name === "calendar"}
        <Calendar />
      {:else if route.name === "designer"}
        <Designer />
      {:else if route.name === "admin"}
        <Admin />
      {:else if route.name === "space"}
        {#key route.id}<SpacePage id={route.id} />{/key}
      {:else if route.name === "pipe"}
        {#key route.id}<PipePage id={route.id} />{/key}
      {:else}
        <div class="page"><h1>{t("Page not found")}</h1><p><a href="/">{t("Back to the dashboard")}</a></p></div>
      {/if}
    </main>
  </div>
  {#if app.dialog === "settings"}<AccountModal onclose={() => (app.dialog = null)} />
  {:else if app.dialog === "calendar"}<CalendarModal onclose={() => (app.dialog = null)} />
  {:else if app.dialog === "about"}<AboutModal onclose={() => (app.dialog = null)} />
  {:else if app.dialog === "invite"}<InviteModal onclose={() => (app.dialog = null)} />
  {:else if app.dialog === "search"}<SearchModal onclose={() => (app.dialog = null)} />
  {:else if app.dialog === "inbox"}<InboxModal onclose={() => (app.dialog = null)} />
  {:else if app.dialog === "myReport"}<MyReportModal onclose={() => (app.dialog = null)} />{/if}
  {#if taskId}
    {#key taskId}<TaskModal id={taskId} onclose={() => app.openTask(null)} />{/key}
  {/if}
  {#if app.taskMenu}
    {#key app.taskMenu}<TaskContextMenu {...app.taskMenu} onclose={() => (app.taskMenu = null)} />{/key}
  {/if}
{/if}

{#if app.toastMessage}
  {#key app.toastMessage.id}
    <div class="toast {app.toastMessage.type}" role="status">
      <span>{app.toastMessage.message}</span>
      {#if app.toastMessage.action}
        {@const action = app.toastMessage.action}
        <button class="btn small" onclick={() => { action.run(); app.toastMessage = null; }}>{action.label}</button>
      {/if}
    </div>
  {/key}
{/if}
