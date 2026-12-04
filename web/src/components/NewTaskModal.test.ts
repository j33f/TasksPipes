import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import NewTaskModal from "./NewTaskModal.svelte";
import { app } from "../lib/app.svelte";

/** A task being written: @ suggests those who will open it, where it is made. */
const BOB = "22222222-2222-4222-8222-222222222222";
let asked: string[];

beforeEach(() => {
  asked = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    asked.push(String(url));
    const body = String(url).includes("/mentionable") ? [{ id: BOB, name: "Bob Durand", avatarUrl: null, spaceId: "s2" }] : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  app.me = { user: { id: "u1", name: "Alice Martin" }, personalSpaceId: "s1", admin: false, features: {} } as unknown as typeof app.me;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("a new task", () => {
  it("suggests people to mention in its description, among those who will open it", async () => {
    render(NewTaskModal, { pipe: { id: "p1", name: "Board", spaceId: "t1", kind: "dev" }, onclose: () => {} });
    const area = screen.getAllByRole("textbox").find((e) => e.tagName === "TEXTAREA") as HTMLTextAreaElement;
    await userEvent.type(area, "For @bo");
    expect(await screen.findByRole("option", { name: /Bob Durand/ })).toBeTruthy();
    expect(asked.some((u) => /\/api\/spaces\/t1\/mentionable\?pipeId=p1&q=bo$/.test(u))).toBe(true);
    await userEvent.keyboard("{Enter}");
    expect(area.value).toBe(`For @[Bob Durand](mention:${BOB}) `);
  });
});
