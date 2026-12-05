import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Rephrase from "./Rephrase.svelte";

/** "Rephrase": the AI proposes a clearer version of the description being written; the person takes it or not. */
let posted: unknown[];
beforeEach(() => {
  posted = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ text: "Export the board **as CSV** each month." }), { status: 200, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const TEXT = "need to export the board as csv for the accountant";

describe("the Rephrase button", () => {
  it("waits for a title and a few sentences", () => {
    render(Rephrase, { value: "too short", title: "Export", where: { taskId: "t1" } });
    expect((screen.getByRole("button", { name: "Rephrase" }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    render(Rephrase, { value: TEXT, title: " ", where: { taskId: "t1" } });
    expect((screen.getByRole("button", { name: "Rephrase" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the AI's version, and only keeps it when asked", async () => {
    const props = $state({ value: TEXT, title: "Export", where: { pipeId: "p1", taskType: "bug" } });
    render(Rephrase, props);
    await fireEvent.click(screen.getByRole("button", { name: "Rephrase" }));
    expect((await screen.findByText("as CSV")).tagName).toBe("STRONG");
    expect(posted).toEqual([{ pipeId: "p1", taskType: "bug", title: "Export", text: TEXT }]);
    await fireEvent.click(screen.getByRole("button", { name: "Keep mine" }));
    expect(screen.queryByText("as CSV")).toBeNull();
    expect(props.value).toBe(TEXT);
    await fireEvent.click(screen.getByRole("button", { name: "Rephrase" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Use this version" }));
    expect(props.value).toBe("Export the board **as CSV** each month.");
  });
});
