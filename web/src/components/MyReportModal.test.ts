import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import MyReportModal from "./MyReportModal.svelte";
import { app } from "../lib/app.svelte";

/** The daily report window: the instance's AI sums the day up on demand; otherwise one's MCP agent can. */
const REPORT = {
  day: "2026-12-04", hour: 18, timezone: "UTC",
  period: { start: "2026-12-03T18:00:00Z", end: "2026-12-04T18:00:00Z" },
  counts: { self: 2, agent: 0 },
  groups: [{
    space: { id: "s1", name: "Alice", kind: "user", mine: true }, pipe: { id: "p1", name: "Mine", kind: "dev" }, confidential: false,
    sections: { created: [{ id: "t1", number: 1, title: "Write the notes", stage: "Backlog", viaAgent: false }], started: [], done: [], blocked: [], dropped: [], inProgress: [], stillBlocked: [] },
  }],
};
let posted: { url: string; body: unknown }[];
let groups: unknown[] = REPORT.groups;

beforeEach(() => {
  posted = [];
  groups = REPORT.groups;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (init?.method === "POST") {
      posted.push({ url, body: JSON.parse(String(init.body)) });
      return json({ day: "2026-12-04", summary: "You **wrote** TP-1." });
    }
    return json({ ...REPORT, groups });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const me = (features: object, hasAgent = false) => {
  app.me = { user: { id: "u1", name: "Alice Martin" }, personalSpaceId: "s1", admin: false, features, hasAgent } as unknown as typeof app.me;
};

describe("the daily report window", () => {
  it("sums the day up with the instance's AI, on demand", async () => {
    me({ ai: true });
    render(MyReportModal, { onclose: () => {} });
    await fireEvent.click(await screen.findByRole("button", { name: "Sum up my day" }));
    expect((await screen.findByText("wrote")).tagName).toBe("STRONG");
    expect(posted).toEqual([{ url: expect.stringMatching(/\/api\/me\/daily-report\/summary$/), body: { date: "2026-12-04" } }]);
  });

  it("points to one's AI agent when the instance has no AI", async () => {
    me({ ai: false }, true);
    render(MyReportModal, { onclose: () => {} });
    expect(await screen.findByText("Your AI agent can sum it up: ask it for your daily report (MCP).")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sum up my day" })).toBeNull();
  });

  it("offers nothing to sum up on a day without changes", async () => {
    me({ ai: true }, true);
    groups = [];
    render(MyReportModal, { onclose: () => {} });
    await screen.findByText("You changed nothing during this period.");
    expect(screen.queryByRole("button", { name: "Sum up my day" })).toBeNull();
  });

  it("offers nothing to sum up on a day with only confidential pipes: they never go to an AI", async () => {
    me({ ai: true }, true);
    groups = [{ ...REPORT.groups[0], confidential: true }];
    render(MyReportModal, { onclose: () => {} });
    await screen.findByText("Write the notes");
    expect(screen.queryByRole("button", { name: "Sum up my day" })).toBeNull();
    expect(screen.queryByText("Your AI agent can sum it up: ask it for your daily report (MCP).")).toBeNull();
  });
});
