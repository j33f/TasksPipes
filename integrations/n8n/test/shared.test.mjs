// Tests of what the nodes share (dist/nodes/shared.js, built by `npm test`).
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiBase, signedBy, taskFields } from "../dist/nodes/shared.js";

test("the API's address, whatever slashes end the instance's", () => {
  assert.equal(apiBase("https://tasks.example.com/"), "https://tasks.example.com/api/v1");
  assert.equal(apiBase(" https://tasks.example.com "), "https://tasks.example.com/api/v1");
});

test("task fields: empty ones left out, dates as days, numbers as numbers, cleared ones as null", () => {
  assert.deepEqual(
    taskFields({ title: "Quote", description: "", dueDate: "2026-12-24T00:00:00.000+01:00", priority: "2", points: 5, stage: undefined }, ["assigneeId"]),
    { title: "Quote", dueDate: "2026-12-24", priority: 2, points: 5, assigneeId: null },
  );
});

test("a delivery's signature: right secret, body and recent timestamp only", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  const ts = Math.floor(now / 1000);
  const body = JSON.stringify({ event: "task.created" });
  const sig = `sha256=${createHmac("sha256", "s3cret").update(`${ts}.${body}`).digest("hex")}`;
  assert.equal(signedBy("s3cret", String(ts), body, sig, now), true);
  assert.equal(signedBy("s3cret", String(ts), Buffer.from(body), sig, now), true);
  assert.equal(signedBy("other", String(ts), body, sig, now), false);
  assert.equal(signedBy("s3cret", String(ts), `${body} `, sig, now), false);
  assert.equal(signedBy("s3cret", String(ts), body, sig, now + 10 * 60_000), false);
  assert.equal(signedBy("", String(ts), body, sig, now), false);
});
