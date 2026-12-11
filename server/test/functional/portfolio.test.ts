/** The overview of a space (portfolio.ts): pipes' progress and members' workload, for members only. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signIn, startApp, stopApp, type Agent } from "./helpers.js";

let alice: Agent, bob: Agent, carol: Agent;
let bobId: string, team: string, one: string, two: string;

beforeAll(async () => {
  await startApp();
  alice = await signIn("alice-token");
  bob = await signIn("bob-token");
  carol = await signIn("carol-token");
  bobId = (await bob.get("/api/me")).body.user.id;
  team = (await alice.post("/api/spaces", { name: "Portfolio team", members: [{ userId: bobId }] })).body.id;
  one = (await alice.post(`/api/spaces/${team}/pipes`, { name: "Portfolio one" })).body.id;
  two = (await alice.post(`/api/spaces/${team}/pipes`, { name: "Portfolio two" })).body.id;
  await alice.post("/api/tasks", { title: "Late", pipeId: one, dueDate: "2020-01-01", assigneeId: bobId, estimateMinutes: 45 });
  await alice.post("/api/tasks", { title: "Open", pipeId: one, assigneeId: bobId });
  await alice.post("/api/tasks", { title: "Nobody's", pipeId: two });
});
afterAll(stopApp);

describe("the overview of a space", () => {
  it("sums up each pipe and each member's open tasks", async () => {
    const r = (await alice.get(`/api/spaces/${team}/portfolio`)).body;
    expect(r.pipes.map((p: { name: string }) => p.name)).toEqual(["Portfolio one", "Portfolio two"]);
    expect(r.stats.find((p: { id: string }) => p.id === one)).toMatchObject({ open: 2, overdue: 1, done: 0 });
    expect(r.workload.weeks).toHaveLength(6);
    const bobRow = r.workload.people.find((x: { person: { id: string } | null }) => x.person?.id === bobId);
    expect(bobRow).toMatchObject({ overdue: { tasks: 1, minutes: 45 }, undated: { tasks: 1 }, total: { tasks: 2 } });
    expect(r.workload.people.at(-1)).toMatchObject({ person: null, total: { tasks: 1 } });
  });

  it("keeps to the chosen pipes", async () => {
    const r = (await bob.get(`/api/spaces/${team}/portfolio?pipes=${two}`)).body;
    expect(r.pipes.find((p: { id: string }) => p.id === one).chosen).toBe(false);
    expect(r.stats.map((p: { id: string }) => p.id)).toEqual([two]);
    expect(r.workload.people.find((x: { person: { id: string } | null }) => x.person?.id === bobId).total.tasks).toBe(0);
  });

  it("leaves out excluded pipes, but never all of them", async () => {
    expect((await alice.get(`/api/spaces/${team}/portfolio?exclude=${one}`)).body.stats.map((p: { id: string }) => p.id)).toEqual([two]);
    expect((await alice.get(`/api/spaces/${team}/portfolio?exclude=${one},${two}`)).body.stats).toHaveLength(2);
  });

  it("is for the space's members only", async () => {
    expect((await carol.get(`/api/spaces/${team}/portfolio`)).status).toBe(404);
    expect((await alice.get(`/api/spaces/${team}/portfolio?pipes=nope`)).status).toBe(400);
  });
});
