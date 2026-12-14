/**
 * An instant trigger on a pipe's events (REST hook): turning the Zap on makes a webhook on the pipe
 * (POST /pipes/{id}/webhooks) to Zapier's address, turning it off deletes it. Each delivery is checked against the
 * secret TasksPipes gave, and dropped when it is wrong, old, or the "ping" sent to try the address.
 */
"use strict";
const { apiBase, EVENTS, signedBy, header } = require("../lib/shared");
const { pipe, taskSample } = require("../lib/fields");

async function performSubscribe(z, bundle) {
  const r = await z.request({
    method: "POST",
    url: `${apiBase(bundle.authData.url)}/pipes/${bundle.inputData.pipeId}/webhooks`,
    body: { url: bundle.targetUrl, events: [].concat(bundle.inputData.events ?? Object.keys(EVENTS)) },
  });
  return r.data; // { id, secret, … }: kept by Zapier as bundle.subscribeData.
}

async function performUnsubscribe(z, bundle) {
  const r = await z.request({ method: "DELETE", url: `${apiBase(bundle.authData.url)}/webhooks/${bundle.subscribeData.id}`, skipThrowForStatus: true });
  if (r.status !== 404) r.throwForStatus();
  return {};
}

function perform(z, bundle) {
  const raw = bundle.rawRequest ?? {};
  const headers = typeof raw.headers === "string" ? JSON.parse(raw.headers) : raw.headers;
  const body = typeof raw.content === "string" ? raw.content : JSON.stringify(bundle.cleanedRequest ?? {});
  if (!signedBy(bundle.subscribeData?.secret, header(headers, "X-TasksPipes-Timestamp"), body, header(headers, "X-TasksPipes-Signature"))) {
    z.console.log("Delivery refused: wrong or old signature");
    return [];
  }
  const delivery = JSON.parse(body);
  if (delivery.event === "ping") return [];
  return [{ ...delivery, id: delivery.id ?? `${delivery.event}:${delivery.task?.id ?? delivery.sprint?.id}:${delivery.occurredAt}` }];
}

/** Recent tasks of the pipe, shaped as deliveries: what the Zap editor shows to map fields. */
async function performList(z, bundle) {
  const p = (await z.request({ url: `${apiBase(bundle.authData.url)}/pipes/${bundle.inputData.pipeId}` })).data;
  return (p.tasks ?? []).slice(0, 3).map((t) => ({
    id: `sample:${t.id}`, event: "task.created", occurredAt: t.createdAt ?? new Date().toISOString(),
    pipe: { id: p.id, name: p.name }, task: { ...t, key: t.key ?? `TP-${t.number}` },
  }));
}

module.exports = {
  key: "pipe_event",
  noun: "Pipe event",
  display: { label: "New Pipe Event", description: "Triggers at once when a task of a pipe is created, moved, given, commented or done, or a sprint starts or closes." },
  operation: {
    type: "hook",
    inputFields: [
      pipe(),
      { key: "events", label: "Events", list: true, required: true, choices: EVENTS, default: "task.created" },
    ],
    performSubscribe,
    performUnsubscribe,
    perform,
    performList,
    sample: {
      id: "42", event: "task.created", occurredAt: "2027-01-10T09:30:00.000Z",
      pipe: { id: taskSample.pipeId, name: "Campaigns" },
      task: { id: taskSample.id, key: "TP-123", title: taskSample.title, status: "backlog", column: "To do", owner: null, dueDate: "2027-01-15", priority: 2, points: null, labels: [], url: taskSample.url },
      actor: { id: "01a1473a-0000-7000-8000-000000000001", name: "Alice Martin" },
    },
  },
};
