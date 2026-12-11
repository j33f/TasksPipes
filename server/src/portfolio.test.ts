import { describe, expect, it } from "vitest";
import { mondayOf, pipeStats, workload, type PortfolioTask } from "./portfolio.js";

const task = (over: Partial<PortfolioTask>): PortfolioTask => ({
  pipeId: "p", ownerId: "ann", status: "ready", dueDate: null, estimateMinutes: null, points: null, ...over,
});
const ann = { id: "ann", name: "Ann", avatarUrl: null };
const ben = { id: "ben", name: "Ben", avatarUrl: null };
const TODAY = "2026-12-10"; // a Thursday

describe("the overview of a space", () => {
  it("finds the Monday of a week", () => {
    expect(mondayOf("2026-12-10")).toBe("2026-12-07");
    expect(mondayOf("2026-12-07")).toBe("2026-12-07");
    expect(mondayOf("2026-12-13")).toBe("2026-12-07");
  });

  it("sums up a pipe: open, overdue, blocked, due soon, done, points and the next due date", () => {
    const tasks = [
      task({ dueDate: "2026-12-01", points: 3 }),
      task({ status: "blocked", dueDate: "2026-12-12", points: 5 }),
      task({ dueDate: "2026-12-30" }),
      task({ status: "done", points: 8 }),
      task({ status: "abandoned" }),
      task({ pipeId: "other" }),
    ];
    expect(pipeStats({ id: "p", name: "P", kind: "general", color: null, icon: null }, tasks, TODAY)).toMatchObject({
      total: 4, open: 3, done: 1, overdue: 1, blocked: 1, dueSoon: 1, pointsOpen: 8, pointsDone: 8, nextDue: "2026-12-12",
    });
  });

  it("spreads each person's open tasks over the weeks, with overdue, later and undated ones apart", () => {
    const tasks = [
      task({ dueDate: "2026-12-09", estimateMinutes: 60 }), // overdue
      task({ dueDate: "2026-12-10", estimateMinutes: 30 }), // this week
      task({ dueDate: "2026-12-14" }), // next week
      task({ dueDate: "2027-03-01" }), // later
      task({}), // no due date
      task({ status: "done", dueDate: "2026-12-10" }),
      task({ ownerId: null, dueDate: "2026-12-11" }),
    ];
    const w = workload([ann, ben], tasks, TODAY);
    expect(w.weeks).toEqual(["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28", "2027-01-04", "2027-01-11"]);
    expect(w.people.map((r) => r.person?.name ?? null)).toEqual(["Ann", "Ben", null]);
    const a = w.people[0];
    expect(a.overdue).toEqual({ tasks: 1, minutes: 60 });
    expect(a.weeks[0]).toEqual({ tasks: 1, minutes: 30 });
    expect(a.weeks[1]).toEqual({ tasks: 1, minutes: 0 });
    expect(a.later.tasks).toBe(1);
    expect(a.undated.tasks).toBe(1);
    expect(a.total).toEqual({ tasks: 5, minutes: 90 });
    // A member with nothing to do still shows; nobody's tasks come last.
    expect(w.people[1].total.tasks).toBe(0);
    expect(w.people[2].weeks[0].tasks).toBe(1);
  });
});
