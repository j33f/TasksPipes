/** The health checks: /live (the process answers) and /health (it also reaches the database), under their old names too. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agent, startApp, stopApp } from "./helpers.js";

beforeAll(startApp);
afterAll(stopApp);

describe("the health checks", () => {
  it.each(["/live", "/health", "/livez", "/healthz"])("%s answers without signing in", async (url) => {
    const res = await agent().get(url);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });
});
