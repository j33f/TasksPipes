import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import PortfolioView from "./PortfolioView.svelte";

const load = (tasks: number, minutes = 0) => ({ tasks, minutes });
const body = {
  today: "2026-12-10",
  pipes: [{ id: "p1", name: "Admissions", kind: "general", color: null, icon: null, chosen: true }, { id: "p2", name: "Exams", kind: "general", color: null, icon: null, chosen: true }],
  stats: [{ id: "p1", name: "Admissions", kind: "general", color: null, icon: null, total: 5, open: 4, done: 1, overdue: 2, blocked: 0, dueSoon: 1, pointsOpen: 0, pointsDone: 0, nextDue: "2026-12-12" }],
  workload: {
    weeks: ["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28", "2027-01-04", "2027-01-11"],
    people: [
      { person: { id: "u1", name: "Ann", avatarUrl: null }, overdue: load(2), weeks: [load(3, 90), load(0), load(0), load(0), load(0), load(0)], later: load(0), undated: load(1), total: load(6, 90) },
      { person: null, overdue: load(0), weeks: [load(1), load(0), load(0), load(0), load(0), load(0)], later: load(0), undated: load(0), total: load(1) },
    ],
  },
};
let urls: string[];
beforeEach(() => {
  urls = [];
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the overview of a space", () => {
  it("shows each pipe's progress and each person's workload", async () => {
    render(PortfolioView, { spaceId: "s1" });
    expect(await screen.findByRole("link", { name: /Admissions/ })).toBeTruthy();
    expect(screen.getByText("Ann")).toBeTruthy();
    expect(screen.getByText("Nobody")).toBeTruthy();
    expect(screen.getAllByText("1 h 30")).toHaveLength(2);
    expect(screen.getByText("This week")).toBeTruthy();
  });

  it("leaves out a pipe unticked, and remembers it", async () => {
    render(PortfolioView, { spaceId: "s1" });
    const exams = await screen.findByRole("checkbox", { name: /Exams/ });
    await fireEvent.click(exams);
    await vi.waitFor(() => expect(urls.at(-1)).toContain("/spaces/s1/portfolio?exclude=p2"));
    expect(JSON.parse(localStorage.getItem("tp:portfolio:s1")!)).toEqual(["p2"]);
    // The last pipe shown cannot be unticked.
    await fireEvent.click(screen.getByRole("checkbox", { name: /Admissions/ }));
    expect(JSON.parse(localStorage.getItem("tp:portfolio:s1")!)).toEqual(["p2"]);
  });
});
