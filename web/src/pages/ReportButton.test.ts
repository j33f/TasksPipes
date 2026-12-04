import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Home from "./Home.svelte";
import MyTasks from "./MyTasks.svelte";
import { app } from "../lib/app.svelte";
import { navigate } from "../lib/router.svelte";

/** The personal daily report opens from the dashboard and from one's own tasks. */
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const body = String(url).endsWith("/home") ? { assigned: [], sent: [], due: [] } : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  app.me = { user: { id: "u1", name: "Alice Martin", email: "a@x.test", avatarUrl: null, kind: "outline", locale: null, theme: null }, personalSpaceId: "s1", admin: false, features: {} } as unknown as typeof app.me;
  app.users = [{ id: "u2", name: "Bob Durand" }] as never;
  app.dialog = null;
  navigate("/");
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); app.dialog = null; });

describe("the daily report button", () => {
  it("opens the report from the dashboard", async () => {
    render(Home);
    await fireEvent.click(screen.getByRole("button", { name: "My daily report" }));
    expect(app.dialog).toBe("myReport");
  });

  it("opens the report from one's own tasks", async () => {
    navigate("/tasks");
    render(MyTasks);
    await fireEvent.click(screen.getByRole("button", { name: "My daily report" }));
    expect(app.dialog).toBe("myReport");
  });

  it("is not offered on someone else's tasks: the report is one's own", () => {
    navigate("/tasks?user=u2");
    render(MyTasks);
    expect(screen.queryByRole("button", { name: "My daily report" })).toBeNull();
  });
});
