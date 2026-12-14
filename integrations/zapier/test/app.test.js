/**
 * The Zapier app, run by Zapier's own app tester against a faked TasksPipes (nock): its definition is valid, every
 * request carries the token, webhooks are made and deleted with the Zap, and deliveries are checked by signature.
 */
"use strict";
const { test, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const nock = require("nock").default ?? require("nock");
const zapier = require("zapier-platform-core");
// What `zapier validate` runs: the app compiled (functions made references), then checked against Zapier's schema.
const { compileApp, validateApp } = require("zapier-platform-core/src/tools/schema");
const App = require("../index");
const { taskFields, signedBy, apiBase } = require("../lib/shared");

const appTester = zapier.createAppTester(App);
const URL_ = "https://tasks.example.com";
const authData = { url: `${URL_}/`, token: "tp_test_token" };
const api = () => nock(`${URL_}/api/v1`, { reqheaders: { authorization: "Bearer tp_test_token" } });

before(() => nock.disableNetConnect());
afterEach(() => {
  assert.deepEqual(nock.pendingMocks(), []);
  nock.cleanAll();
});
after(() => nock.enableNetConnect());

test("the app's definition is valid for Zapier", () => {
  assert.deepEqual(validateApp(compileApp(App)).map((e) => e.stack), []);
});

test("helpers: the API's address, fields sent, signatures", () => {
  assert.equal(apiBase("https://x.test//"), "https://x.test/api/v1");
  assert.deepEqual(taskFields({ title: "A", dueDate: "2027-01-15T10:00:00+01:00", priority: "2", stage: "", points: null }), { title: "A", dueDate: "2027-01-15", priority: 2 });
  const ts = Math.floor(Date.now() / 1000);
  const sig = `sha256=${createHmac("sha256", "s3cret").update(`${ts}.{"a":1}`).digest("hex")}`;
  assert.equal(signedBy("s3cret", ts, '{"a":1}', sig), true);
  assert.equal(signedBy("other", ts, '{"a":1}', sig), false);
  assert.equal(signedBy("s3cret", ts - 600, '{"a":1}', sig), false);
});

test("the connection is checked by asking who it is", async () => {
  api().get("/me").reply(200, { user: { name: "Alice Martin" } });
  const r = await appTester(App.authentication.test, { authData });
  assert.equal(r.user.name, "Alice Martin");
});

test("a wrong token asks to reconnect; other errors give TasksPipes's message", async () => {
  api().get("/me").reply(401, { error: "Invalid token" });
  await assert.rejects(appTester(App.authentication.test, { authData }), /reconnect TasksPipes/);
  api().post("/tasks").reply(400, { error: "Pipe not found" });
  await assert.rejects(appTester(App.creates.create_task.operation.perform, { authData, inputData: { pipeId: "p1", title: "A" } }), /Pipe not found/);
});

test("Create Task sends the fields given, and gives the task back", async () => {
  api().post("/tasks", { title: "Print flyers", pipeId: "p1", dueDate: "2027-01-15", priority: 1 }).reply(200, { id: "t1" });
  api().get("/tasks/t1").reply(200, { id: "t1", key: "TP-7", title: "Print flyers" });
  const r = await appTester(App.creates.create_task.operation.perform, {
    authData, inputData: { pipeId: "p1", title: "Print flyers", dueDate: "2027-01-15T00:00:00Z", priority: "1", description: "" },
  });
  assert.equal(r.key, "TP-7");
});

test("Update, Move and Comment call their routes", async () => {
  api().patch("/tasks/t1", { status: "done" }).reply(200, {});
  api().get("/tasks/t1").reply(200, { id: "t1", status: "done" });
  assert.equal((await appTester(App.creates.update_task.operation.perform, { authData, inputData: { taskId: "t1", status: "done" } })).status, "done");
  api().post("/tasks/t1/move", { pipeId: "p2" }).reply(200, {});
  api().get("/tasks/t1").reply(200, { id: "t1", pipeId: "p2" });
  assert.equal((await appTester(App.creates.move_task.operation.perform, { authData, inputData: { taskId: "t1", pipeId: "p2", stage: "" } })).pipeId, "p2");
  api().post("/tasks/t1/comments", { body: "Done, thanks" }).reply(200, { ok: true });
  await appTester(App.creates.add_comment.operation.perform, { authData, inputData: { taskId: "t1", body: "Done, thanks" } });
});

test("Find Task and the tasks to do", async () => {
  api().get("/search").query({ q: "TP-7", status: "open" }).reply(200, [{ id: "t1" }]);
  assert.deepEqual(await appTester(App.searches.find_task.operation.perform, { authData, inputData: { q: "TP-7", status: "open" } }), [{ id: "t1" }]);
  api().get("/me/tasks").reply(200, [{ id: "t2" }]);
  assert.deepEqual(await appTester(App.triggers.my_task.operation.perform, { authData }), [{ id: "t2" }]);
});

test("the pipe chooser lists the pipes in use of every space", async () => {
  api().get("/spaces").reply(200, [{ id: "s1" }]);
  api().get("/spaces/s1").reply(200, { name: "Marketing", pipes: [{ id: "p1", name: "Campaigns" }, { id: "p0", name: "Old", archived: true }] });
  assert.deepEqual(await appTester(App.triggers.pipe_list.operation.perform, { authData }), [{ id: "p1", name: "Marketing › Campaigns" }]);
});

test("New Pipe Event: a webhook made and deleted with the Zap", async () => {
  const op = App.triggers.pipe_event.operation;
  api().post("/pipes/p1/webhooks", { url: "https://hooks.zapier.com/x", events: ["task.done"] }).reply(200, { id: "w1", secret: "s3cret" });
  const sub = await appTester(op.performSubscribe, { authData, inputData: { pipeId: "p1", events: ["task.done"] }, targetUrl: "https://hooks.zapier.com/x" });
  assert.deepEqual(sub, { id: "w1", secret: "s3cret" });
  api().delete("/webhooks/w1").reply(200, { ok: true });
  await appTester(op.performUnsubscribe, { authData, subscribeData: sub });
  // Already deleted in TasksPipes: turning the Zap off still works.
  api().delete("/webhooks/w1").reply(404, { error: "Webhook not found" });
  await appTester(op.performUnsubscribe, { authData, subscribeData: sub });
});

test("New Pipe Event: only deliveries signed with the webhook's secret, without the ping", async () => {
  const op = App.triggers.pipe_event.operation;
  const deliver = (body, secret = "s3cret", ts = Math.floor(Date.now() / 1000)) => {
    const content = JSON.stringify(body);
    const sig = `sha256=${createHmac("sha256", secret).update(`${ts}.${content}`).digest("hex")}`;
    return appTester(op.perform, {
      authData, subscribeData: { id: "w1", secret: "s3cret" }, cleanedRequest: body,
      rawRequest: { content, headers: { "Http-X-Taskspipes-Timestamp": String(ts), "Http-X-Taskspipes-Signature": sig } },
    });
  };
  const body = { id: "9", event: "task.done", occurredAt: "2027-01-10T09:30:00.000Z", task: { id: "t1", key: "TP-7" } };
  assert.deepEqual(await deliver(body), [body]);
  assert.deepEqual(await deliver(body, "forged"), []);
  assert.deepEqual(await deliver(body, "s3cret", Math.floor(Date.now() / 1000) - 3600), []);
  assert.deepEqual(await deliver({ id: "10", event: "ping" }), []);
});

test("New Pipe Event: recent tasks as samples", async () => {
  api().get("/pipes/p1").reply(200, { id: "p1", name: "Campaigns", tasks: [{ id: "t1", number: 7, title: "A" }] });
  const r = await appTester(App.triggers.pipe_event.operation.performList, { authData, inputData: { pipeId: "p1" } });
  assert.equal(r[0].task.key, "TP-7");
  assert.equal(r[0].pipe.name, "Campaigns");
});
