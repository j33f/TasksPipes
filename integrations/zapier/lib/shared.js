/**
 * What the app's parts share: the API's address, the bodies sent, and the check of a webhook's signature
 * (X-TasksPipes-Signature: sha256=HMAC-SHA256 of "timestamp.body", within five minutes). Kept free of Zapier, so that
 * it can be tested on its own; the n8n node has the same (integrations/n8n/nodes/shared.ts).
 */
"use strict";
const { createHmac, timingSafeEqual } = require("node:crypto");

/** An address without the slashes it ends with (no regular expression: nothing to slow down on many slashes). */
function trimSlashes(url) {
  let s = String(url ?? "").trim();
  while (s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/** The /api/v1 address of an instance, whatever slashes the connection's address ends with. */
const apiBase = (url) => `${trimSlashes(url)}/api/v1`;

/** The events a pipe's webhook can send. */
const EVENTS = {
  "task.created": "A task is created",
  "task.moved": "A task changes column or pipe",
  "task.assigned": "A task is given to someone",
  "task.commented": "A task gets a comment",
  "task.done": "A task is done",
  "sprint.started": "A sprint starts",
  "sprint.closed": "A sprint is closed",
};

/** The fields of a task to send: empty values left out, dates as YYYY-MM-DD, numbers as numbers. */
function taskFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    if (k === "dueDate" || k === "startDate") out[k] = String(v).slice(0, 10);
    else if (k === "priority" || k === "points" || k === "estimateMinutes") out[k] = Number(v);
    else out[k] = typeof v === "number" || typeof v === "boolean" ? v : String(v);
  }
  return out;
}

/** Whether a delivery comes from TasksPipes: signed with the webhook's secret, within five minutes. */
function signedBy(secret, timestamp, body, signature, now = Date.now()) {
  const ts = Number(timestamp);
  if (!secret || !Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300 || typeof signature !== "string") return false;
  const expected = `sha256=${createHmac("sha256", secret).update(`${ts}.`).update(body).digest("hex")}`;
  return signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

/** A header of a raw request as Zapier gives it (its names prefixed with "Http-", in any case). */
function header(headers, name) {
  const want = [name.toLowerCase(), `http-${name.toLowerCase()}`];
  for (const [k, v] of Object.entries(headers ?? {})) if (want.includes(k.toLowerCase())) return Array.isArray(v) ? v[0] : v;
  return undefined;
}

module.exports = { apiBase, trimSlashes, EVENTS, taskFields, signedBy, header };
