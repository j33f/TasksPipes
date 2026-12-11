/**
 * What both nodes share, kept free of n8n so that it can be tested on its own: the API's address, the bodies sent,
 * and the check of a webhook's signature (X-TasksPipes-Signature: sha256=HMAC-SHA256 of "timestamp.body").
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** The /api/v1 address of an instance, whatever slashes the credentials end with. */
export const apiBase = (url: unknown) => `${String(url ?? "").trim().replace(/\/+$/, "")}/api/v1`;

/** The events a pipe's webhook can send. */
export const EVENTS = ["task.created", "task.moved", "task.assigned", "task.commented", "task.done", "sprint.started", "sprint.closed"] as const;

/**
 * The fields of a task to send: empty values left out, dates as YYYY-MM-DD (n8n gives date-times), numbers as
 * numbers. `clear` lists the fields to empty on purpose (sent as null).
 */
export type Fields = { [key: string]: string | number | boolean | null };

export function taskFields(fields: Record<string, unknown>, clear: string[] = []): Fields {
  const out: Fields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === "") continue;
    if (k === "dueDate" || k === "startDate") out[k] = String(v).slice(0, 10);
    else if (k === "priority" || k === "points" || k === "estimateMinutes") out[k] = Number(v);
    else out[k] = typeof v === "number" || typeof v === "boolean" ? v : String(v);
  }
  for (const k of clear) out[k] = null;
  return out;
}

/** Whether a delivery comes from TasksPipes: signed with the webhook's secret, within five minutes. */
export function signedBy(secret: string, timestamp: unknown, body: string | Buffer, signature: unknown, now = Date.now()): boolean {
  const ts = Number(timestamp);
  if (!secret || !Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300 || typeof signature !== "string") return false;
  const expected = `sha256=${createHmac("sha256", secret).update(`${ts}.`).update(body).digest("hex")}`;
  return signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}
