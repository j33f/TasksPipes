/**
 * What the importers of the migration share (migrate-sources.ts, jira.ts): the shape of an importer, and the requests
 * to the tools. Requests go only to the tool's own hosts, over HTTPS; a redirect is followed only to another of them.
 * A tool people host themselves is reached at the address they give, never an internal one unless the instance's
 * administrator allows it (MIGRATION_ALLOW_PRIVATE), and no redirect is followed.
 */
import net from "node:net";
import { config } from "./config.js";
import { HttpError } from "./errors.js";
import type { Locale } from "./i18n.js";
import { getBody, guardedLookup, isPrivateIp } from "./net.js";
import type { ProjectRef, Source, SourceAttachment } from "./migrate.js";

export type Credentials = Record<string, string>;

export interface Credential {
  id: string;
  /** Untranslated label (shown through the translations). */
  label: string;
  secret: boolean;
  /** May be left empty. */
  optional?: boolean;
}

export interface Download {
  data: Buffer;
  mime: string;
}

export interface Importer {
  id: string;
  /** The tool's name (never translated). */
  name: string;
  file?: {
    /** Extensions accepted (with the dot). */
    extensions: string[];
    /** Untranslated: how to export from the tool. */
    help: string;
    read(buf: Buffer, name: string, lang: Locale): Source;
  };
  api?: {
    credentials: Credential[];
    /** Untranslated: where to get the token. */
    help: string;
    /** A sign-in with the tool, in a window of its own, giving the first credential; the instance must be set up for it. */
    signIn?: {
      path: string;
      /** Untranslated, like `help`, which it replaces. */
      label: string;
      help: string;
      ready(): boolean;
    };
    projects(c: Credentials, lang: Locale): Promise<ProjectRef[]>;
    read(c: Credentials, ids: string[], lang: Locale): Promise<Source>;
    /** An attachment stored by the tool; null when it cannot be downloaded. */
    download?(c: Credentials, a: SourceAttachment, maxBytes: number): Promise<Download | null>;
  };
}

// ---------------------------------------------------------------------------
// Requests to the tools

/** The way out to the tools' APIs, replaced in the tests. */
export const migrationTransport = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  /** To an address the person gave. */
  async fetchChosen(url: string, headers: Record<string, string>, maxResponse: number): Promise<Response> {
    const { status, body, headers: answered } = await getBody(url, headers, guardedLookup(config.migrationAllowPrivate), { timeoutMs: 60_000, maxResponse });
    const kept = new Headers();
    for (const k of ["content-type", "retry-after"]) if (typeof answered[k] === "string") kept.set(k, answered[k]);
    return new Response(status === 204 || status === 304 ? null : new Uint8Array(body), { status, headers: kept });
  },
};

const TIMEOUT_MS = 30_000;

/**
 * A request to one of `hosts` (the URL is rebuilt on the allowed host, so nothing else is ever reached). Redirects
 * are followed, three at most, and only to another allowed host; headers (credentials) are kept only on the same
 * host.
 */
export async function toolFetch(hosts: readonly string[], url: string, init: RequestInit = {}, redirects = 3): Promise<Response> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new HttpError(400, "Invalid address");
  }
  const host = hosts.find((h) => h === u.hostname.toLowerCase());
  if (u.protocol !== "https:" || !host || u.port) throw new HttpError(400, "This address is not one of the tool's");
  const target = `https://${host}${u.pathname}${u.search}`;
  const res = await migrationTransport.fetch(target, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status >= 300 && res.status < 400 && res.headers.get("location") && redirects > 0) {
    const next = new URL(res.headers.get("location")!, target);
    const same = next.hostname.toLowerCase() === host;
    return toolFetch(hosts, next.toString(), same ? init : { method: init.method }, redirects - 1);
  }
  return res;
}

/** A JSON answer of a tool; its errors said without the address (which may hold the token). */
export async function toolJson(tool: string, hosts: readonly string[], url: string, init: RequestInit = {}): Promise<unknown> {
  return answerJson(tool, () => toolFetch(hosts, url, init));
}

const RETRIES = 5;
export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Asked to slow down, waits as told (a minute at most) and asks again. */
export async function patiently(request: () => Promise<Response>): Promise<Response> {
  for (let i = 0; ; i++) {
    const res = await request();
    // 529 is Notion's "overloaded".
    if (![429, 529].includes(res.status) || i >= RETRIES) return res;
    // ClickUp only tells when its minute ends (a Unix time).
    const reset = Number(res.headers.get("x-ratelimit-reset") ?? NaN);
    const after = Number(res.headers.get("retry-after") ?? (reset > 1e9 ? Math.max(0, reset - Date.now() / 1000) : NaN));
    await wait(Math.min(60, Number.isFinite(after) && after >= 0 ? after : 2 ** i) * 1000);
  }
}

/** Requests under way at once (Asana allows 50). */
const AT_ONCE = 8;

/** Runs `work` on each item, a few at a time; the first failure stops the rest. */
export async function eachOf<T>(items: T[], work: (item: T) => Promise<void>, atOnce = AT_ONCE) {
  let next = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
    while (next < items.length && !failed) {
      await work(items[next++]).catch((err) => {
        failed = true;
        throw err;
      });
    }
  }));
}

/** The JSON a request to a tool answers with, or the error the person reads. */
export async function answerJson(tool: string, request: () => Promise<Response>): Promise<unknown> {
  let res: Response;
  try {
    res = await request();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, "{tool} did not answer", { tool });
  }
  if (res.status === 401 || res.status === 403) throw new HttpError(400, "{tool} refused the connection: check the token", { tool });
  if (res.status === 429) throw new HttpError(429, "{tool} asks to slow down: try again in a few minutes", { tool });
  if (!res.ok) throw new HttpError(502, "{tool} answered with an error ({status})", { tool, status: res.status });
  try {
    return await res.json();
  } catch {
    throw new HttpError(502, "{tool} did not answer", { tool });
  }
}

/** A file stored by a tool, at most `maxBytes` long; null when it cannot be had. */
export async function toolFile(hosts: readonly string[], url: string, init: RequestInit, maxBytes: number): Promise<Download | null> {
  return answerFile(() => toolFetch(hosts, url, init), maxBytes);
}

/** The file a request to a tool answers with. */
export async function answerFile(request: () => Promise<Response>, maxBytes: number): Promise<Download | null> {
  try {
    const res = await request();
    if (!res.ok || !res.body) return null;
    if (Number(res.headers.get("content-length") ?? 0) > maxBytes) return null;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxBytes) return null;
      chunks.push(Buffer.from(chunk));
    }
    return { data: Buffer.concat(chunks), mime: (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0].slice(0, 120) };
  } catch {
    return null;
  }
}

/** Text of a file: UTF-8 (its BOM dropped), else Latin-1 (old spreadsheets). */
export function fileText(buf: Buffer): string {
  const utf8 = buf.toString("utf8").replace(/^\uFEFF/, "");
  return utf8.includes("\uFFFD") ? buf.toString("latin1") : utf8;
}

/** Most of an answer read in memory from an address the person gave. */
const MAX_ANSWER = 64 * 1024 * 1024;

/** A request to a tool at the address the person gave (`base`, https), nowhere else on that server. */
export async function chosenFetch(base: string, path: string, headers: Record<string, string>, maxBytes = MAX_ANSWER): Promise<Response> {
  const root = new URL(base);
  const u = new URL(base.replace(/\/+$/, "") + path);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (u.protocol !== "https:" || u.origin !== root.origin || u.username || u.password) throw new HttpError(400, "This address is not one of the tool's");
  if (!config.migrationAllowPrivate && net.isIP(host) && isPrivateIp(host)) throw new HttpError(400, "This server is not allowed (internal address)");
  try {
    return await migrationTransport.fetchChosen(u.toString(), headers, maxBytes);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EPRIVATE") throw new HttpError(400, "This server is not allowed (internal address)");
    throw err;
  }
}
