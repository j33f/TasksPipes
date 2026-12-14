/**
 * The Make app, checked without Make: every file of makecomapp.json exists and is JSON, every component it names
 * exists, the token is never logged, and every request goes to a route of the TasksPipes API (api.ts, V1_ROUTES)
 * with its method.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "makecomapp.json"), "utf8"));
const read = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));
const { connection, webhook, module: modules, rpc } = manifest.components;

/** The API's routes, "METHOD /path/:id", from the server's sources. */
const apiSource = readFileSync(join(root, "../../server/src/api.ts"), "utf8");
const routes = new Set([...apiSource.matchAll(/^ {2}"([A-Z]+ \/[^"]*)":/gm)].map((m) => m[1]));

/** The requests of a communication file: one, or several in a row. */
const requests = (c) => (Array.isArray(c) ? c : [c]).filter((r) => r && r.url);
/** "/tasks/{{parameters.taskId}}/move" → "/tasks/:id/move". */
const routeOf = (method, url) => `${method ?? "GET"} ${url.replace(/\{\{[^}]+\}\}/g, ":id")}`;

test("every file named exists and is JSON", () => {
  const files = [...Object.values(manifest.generalCodeFiles)];
  for (const kind of Object.values(manifest.components)) for (const c of Object.values(kind)) files.push(...Object.values(c.codeFiles ?? {}));
  assert.ok(files.length > 40);
  for (const f of files) {
    assert.ok(existsSync(join(root, f)), `${f} is missing`);
    if (f.endsWith(".json")) assert.doesNotThrow(() => read(f), `${f} is not JSON`);
  }
});

test("components name what exists", () => {
  for (const [name, m] of Object.entries(modules)) {
    assert.ok(connection[m.connection], `${name}: no connection ${m.connection}`);
    if (m.moduleType === "instant_trigger") assert.ok(webhook[m.webhook], `${name}: no webhook ${m.webhook}`);
    for (const f of Object.values(m.codeFiles)) assert.ok(f.startsWith(`modules/${name}/${name}.`), `${name}: ${f}`);
  }
  for (const w of Object.values(webhook)) assert.ok(connection[w.connection]);
  // Pipe choosers ("rpc://name") name an RPC of the app.
  const text = JSON.stringify(manifest) + Object.values(modules).concat(Object.values(webhook)).flatMap((c) => Object.values(c.codeFiles)).map((f) => readFileSync(join(root, f), "utf8")).join("");
  for (const [, name] of text.matchAll(/rpc:\/\/(\w+)/g)) assert.ok(rpc[name], `no RPC ${name}`);
  const groups = read(manifest.generalCodeFiles.groups).flatMap((g) => g.modules);
  assert.deepEqual([...groups].sort(), Object.keys(modules).sort());
});

test("the token goes in the Authorization header, and is never logged", () => {
  const base = read(manifest.generalCodeFiles.base);
  assert.equal(base.headers.Authorization, "Bearer {{connection.token}}");
  assert.match(base.baseUrl, /\/api\/v1$/);
  assert.deepEqual(base.log.sanitize, ["request.headers.authorization"]);
  const check = read(connection.taskspipes.codeFiles.communication);
  assert.deepEqual(check.log.sanitize, ["request.headers.authorization"]);
  assert.match(check.url, /\/api\/v1\/me$/);
  assert.equal(read(connection.taskspipes.codeFiles.params).find((p) => p.name === "token").type, "password");
});

test("every request goes to a route of the API, with its method", () => {
  assert.ok(routes.size > 30, "the API's routes were found");
  const files = [
    ...Object.values(modules).map((m) => m.codeFiles.communication),
    ...Object.values(modules).filter((m) => m.codeFiles.epoch).map((m) => m.codeFiles.epoch),
    ...Object.values(rpc).map((r) => r.codeFiles.communication),
    ...Object.values(webhook).flatMap((w) => [w.codeFiles.attach, w.codeFiles.detach]),
  ];
  let n = 0;
  for (const f of files) {
    for (const r of requests(read(f))) {
      n++;
      assert.ok(routes.has(routeOf(r.method, r.url)), `${f}: ${routeOf(r.method, r.url)} is not a route of the API`);
    }
  }
  assert.ok(n >= 12);
});

test("the trigger's webhook is made on the pipe, deleted with the scenario, and leaves out the ping", () => {
  const w = webhook.pipeEvent;
  assert.equal(w.webhookType, "dedicated-attached");
  const attach = read(w.codeFiles.attach);
  assert.deepEqual(attach.body, { url: "{{webhook.url}}", events: "{{parameters.events}}" });
  assert.equal(attach.response.data.externalHookId, "{{body.id}}");
  assert.equal(read(w.codeFiles.detach).url, "/webhooks/{{webhook.externalHookId}}");
  assert.match(read(w.codeFiles.communication).condition, /ping/);
});

test("dates are sent as the API wants them (YYYY-MM-DD)", () => {
  for (const name of ["createTask", "updateTask"]) {
    const [first] = requests(read(modules[name].codeFiles.communication));
    for (const k of ["dueDate", "startDate"]) assert.match(first.body[k], /formatDate\(parameters\.\w+; "YYYY-MM-DD"\)/);
  }
});
