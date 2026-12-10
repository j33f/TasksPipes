import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { app } from "../lib/app.svelte";
import TaskFilter from "./TaskFilter.svelte";

/** The filter of a list of tasks: a broom clears it; with an AI, a smart filter keeps the tasks that match by meaning. */
let posted: unknown[];
beforeEach(() => {
  posted = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ ids: ["t2"], skipped: 0 }), { status: 200, headers: { "content-type": "application/json" } });
  }));
  app.me = { user: { id: "u1", name: "Alice" }, features: { invitations: true, notifications: true, ai: true } } as typeof app.me;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); app.me = null; });

describe("the task filter", () => {
  it("shows the broom only once something is typed, and the broom clears the filter", async () => {
    const props = $state({ value: "", smart: null as string[] | null, taskIds: ["t1", "t2"] });
    render(TaskFilter, props);
    expect(screen.queryByRole("button", { name: "Clear the filter" })).toBeNull();
    props.value = "invoice";
    await fireEvent.click(await screen.findByRole("button", { name: "Clear the filter" }));
    expect(props.value).toBe("");
    expect(document.activeElement).toBe(screen.getByRole("textbox"));
    expect(screen.queryByRole("button", { name: "Clear the filter" })).toBeNull();
  });

  it("asks the AI for the tasks on screen; typing again or the broom drops its choice", async () => {
    const props = $state({ value: "money matters", smart: null as string[] | null, taskIds: ["t1", "t2"] });
    render(TaskFilter, props);
    await fireEvent.click(screen.getByRole("button", { name: "Smart filter" }));
    await vi.waitFor(() => expect(props.smart).toEqual(["t2"]));
    expect(posted).toEqual([{ request: "money matters", taskIds: ["t1", "t2"] }]);
    await fireEvent.input(screen.getByRole("textbox"), { target: { value: "money" } });
    expect(props.smart).toBeNull();
    props.smart = ["t2"];
    await fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(props).toMatchObject({ value: "", smart: null });
  });

  it("offers no smart filter without an AI, or where the AI may not look", async () => {
    render(TaskFilter, { value: "x", smart: null, taskIds: [], canAsk: false });
    expect(screen.queryByRole("button", { name: "Smart filter" })).toBeNull();
    cleanup();
    app.me = { ...app.me!, features: { ...app.me!.features, ai: false } };
    render(TaskFilter, { value: "x", smart: null, taskIds: [] });
    expect(screen.queryByRole("button", { name: "Smart filter" })).toBeNull();
  });
});
