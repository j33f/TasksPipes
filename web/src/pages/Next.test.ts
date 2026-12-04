import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/svelte";
import Next from "./Next.svelte";
import { app } from "../lib/app.svelte";

/** Next action: a task handed to one's AI agent is the agent's to finish, not one's own. */
const task = (id: string, title: string, status: string, agent = false) => ({
  id, number: 1, title, status, stage: status, taskType: "task", dueDate: null, blockers: 0, position: 0,
  createdAt: "2026-12-01T10:00:00Z", checklist: { done: 0, total: 0, next: null },
  space: { id: "s1", name: "Alice", kind: "user" }, pipe: { id: "p1", name: "Mine", kind: "dev" },
  assignee: { id: "u1", name: "Alice Martin", ...(agent ? { agent: true } : {}) },
});
let tasks: unknown[] = [];

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(tasks), { status: 200, headers: { "content-type": "application/json" } })));
  app.me = { user: { id: "u1", name: "Alice Martin" }, personalSpaceId: "s1", admin: false, features: {}, hasAgent: true } as unknown as typeof app.me;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the next action", () => {
  it("leaves the tasks handed to one's AI agent out of what one has to finish", async () => {
    tasks = [
      task("a", "Mine to write", "started"),
      task("b", "Agent writes the docs", "started", true),
      task("c", "Agent waits", "blocked", true),
      task("d", "Agent sorts the backlog", "ongoing", true),
      task("e", "Agent is finished", "done", true),
    ];
    render(Next);
    expect(await screen.findByText("Mine to write")).toBeTruthy();
    expect(screen.queryByText("Agent writes the docs")).toBeNull();
    expect(screen.queryByText("Agent waits")).toBeNull();
    expect(screen.queryByText(/tasks in progress\. How about finishing one/)).toBeNull();
    expect(screen.getByText(/3 tasks with your AI agent: they are the agent's to finish\./)).toBeTruthy();
  });

  it("says nothing of the agent when it has no task", async () => {
    tasks = [task("a", "Mine to write", "started")];
    render(Next);
    await screen.findByText("Mine to write");
    expect(screen.queryByText(/with your AI agent/)).toBeNull();
  });
});
