/**
 * One's daily report published to Outline, with one's own Outline account (an API key, or the account connected with
 * OAuth, its tokens refreshed here as for a pipe's publishing), in a collection or under a document of one's choice:
 *
 *   <place> › 2026 › T4 › 2026-12-11-jeff-vial    one document per person and day ("person")
 *   <place> › 2026 › T4 › 2026-12-11              one document per day, each person's report a section of it ("day")
 *
 * The year and quarter documents are found or created as needed; their names, and the heading of a shared day's
 * document, are in the instance's language, so that people who publish to the same place share them. A shared day's
 * document is created by the first report, and the next ones are written below it. Confidential pipes are left out.
 * Published once a day at the report hour, on days with something to tell; when Outline fails for a passing reason,
 * tried again after RETRY_AFTER_MS until midnight, as a pipe's. A refused account stops it, and its owner is told.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { handleOutlineGrant, outlineGrant, startOutlineGrant } from "./auth.js";
import { decrypt, encrypt } from "./crypto-box.js";
import { one, query, type Row } from "./db.js";
import { bad, HttpError } from "./errors.js";
import { intlTag, LANG_SQL, langOf, localeOf, tr, type Locale } from "./i18n.js";
import { escape, mailEnabled, mailLayout, sendHtmlMail } from "./mail.js";
import { myDailyReport, myReportOutline, summaryToSend } from "./my-report.js";
import { absoluteOutlineUrl, outlineApi, OutlineError, type OutlineCall, type OutlineDocument } from "./outline.js";
import { expiryOf, messageOf, refreshGrant, refused, storedCaller, transient, type AccountStore } from "./outline-reports.js";
import { claim } from "./reports.js";
import { dailyPeriod, localDay } from "./time.js";

export type Mode = "person" | "day";

/** Where the reports go: a collection (documents at its root), or a document (under it). */
interface Place {
  collectionId: string;
  parentDocId: string | null;
  title: string;
  url: string | null;
}

interface OutlineCollection {
  id: string;
  name: string;
  url?: string | null;
}

const storeOf = (userId: string): AccountStore => ({ table: "user_outline_reports", key: "user_id", id: userId });

// ---------------------------------------------------------------------------
// Names

/** "2026-12-11-jeff-vial": the day, then the name without accents nor signs. */
export function personDocTitle(day: string, name: string): string {
  const slug = name.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return slug ? `${day}-${slug}`.slice(0, 100) : day;
}

/** The quarter's document: "T4" in French, "Q4" in English… */
export const quarterTitle = (day: string, lang: Locale) => tr(lang, "Q{n}", { n: Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1 });

/** "Rapport d'activité du 11 décembre 2026". */
export function dayHeading(day: string, lang: Locale): string {
  const date = new Intl.DateTimeFormat(intlTag(lang), { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(`${day}T00:00:00Z`));
  return tr(lang, "Activity report of {date}", { date });
}

// ---------------------------------------------------------------------------
// Outline

type Where = { collectionId: string; parentDocumentId: null } | { parentDocumentId: string };

/** The document with this title right under a place (the newest first: a day's is among the last created). */
async function childNamed(call: OutlineCall, where: Where, title: string): Promise<OutlineDocument | null> {
  for (let offset = 0; offset < 1000; offset += 100) {
    const { data } = await call<OutlineDocument[]>("documents.list", { ...where, sort: "createdAt", direction: "DESC", limit: 100, offset });
    const found = data.find((d) => d.title === title);
    if (found || data.length < 100) return found ?? null;
  }
  return null;
}

const create = async (call: OutlineCall, where: Where, title: string, text: string) =>
  (await call<OutlineDocument>("documents.create", { ...where, title, text, publish: true })).data;

/** The document with this title under a place, created when missing. */
async function folder(call: OutlineCall, where: Where, title: string): Promise<Where> {
  const doc = (await childNamed(call, where, title)) ?? (await create(call, where, title, ""));
  return { parentDocumentId: doc.id };
}

/**
 * Writes the person's report (`section`, starting with their heading) for `day` under the place, and returns its
 * document. `retrying`: an attempt for that day failed, and may have been written all the same.
 */
export async function writeReport(
  call: OutlineCall, place: Place, mode: Mode, day: string, name: string, lang: Locale, section: string, retrying = false
): Promise<OutlineDocument> {
  const shared = config.defaultLocale;
  const root: Where = place.parentDocId ? { parentDocumentId: place.parentDocId } : { collectionId: place.collectionId, parentDocumentId: null };
  const quarter = await folder(call, await folder(call, root, day.slice(0, 4)), quarterTitle(day, shared));
  const title = mode === "person" ? personDocTitle(day, name) : day;
  const existing = await childNamed(call, quarter, title);
  if (mode === "person") {
    const text = `# ${dayHeading(day, lang)}\n\n${section}\n`;
    if (!existing) return create(call, quarter, title, text);
    if (retrying) return existing;
    // Already there (published again, or another person of that name): it is replaced.
    return (await call<OutlineDocument>("documents.update", { id: existing.id, text, publish: true })).data;
  }
  if (!existing) return create(call, quarter, title, `# ${dayHeading(day, shared)}\n\n${section}\n`);
  if (retrying) {
    const { data } = await call<OutlineDocument & { text?: string }>("documents.info", { id: existing.id });
    if (data.text?.includes(section.split("\n")[0])) return existing;
  }
  // Below what is there: "append" for the Outline versions before "editMode".
  return (await call<OutlineDocument>("documents.update", { id: existing.id, text: `\n\n${section}\n`, append: true, editMode: "append" })).data;
}

/** A place from what the person pasted: the address of a collection or a document, or an id. */
export async function resolvePlace(call: OutlineCall, v: unknown, instance: string): Promise<Place> {
  const s = typeof v === "string" ? v.trim() : "";
  const collection = s.match(/\/collection\/([^/?#]+)/)?.[1];
  const doc = s.match(/\/doc\/([^/?#]+)/)?.[1];
  const id = collection ?? doc ?? s;
  if (!id || id.length > 200 || !/^[\w-]+$/.test(id)) throw bad("Give the address of an Outline collection or document");
  const asCollection = async (): Promise<Place> => {
    const { data } = await call<OutlineCollection>("collections.info", { id });
    return { collectionId: data.id, parentDocId: null, title: data.name.slice(0, 500), url: absoluteOutlineUrl(data.url ?? null, instance) };
  };
  const asDocument = async (): Promise<Place> => {
    const { data } = await call<OutlineDocument & { collectionId?: string }>("documents.info", { id });
    return { collectionId: data.collectionId ?? "", parentDocId: data.id, title: data.title.slice(0, 500), url: absoluteOutlineUrl(data.url, instance) };
  };
  if (collection) return asCollection();
  if (doc) return asDocument();
  try {
    return await asDocument();
  } catch (err) {
    if (err instanceof OutlineError && [400, 404].includes(err.status)) return asCollection();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Settings

export interface MyOutlineSettings {
  mode: Mode;
  placeTitle: string;
  placeUrl: string | null;
  /** "collection": at its root; "document": under it. */
  placeKind: "collection" | "document";
  outlineUser: string | null;
  connection: "oauth" | "key";
  keyRefused: boolean;
  lastError: string | null;
  lastErrorAt: string | null;
  lastExportAt: string | null;
  lastExportUrl: string | null;
}

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : ((d as string | null) ?? null));

const present = (r: Row): MyOutlineSettings => ({
  mode: r.mode,
  placeTitle: r.place_title,
  placeUrl: r.place_url,
  placeKind: r.parent_doc_id ? "document" : "collection",
  outlineUser: r.outline_user,
  connection: r.oauth ? "oauth" : "key",
  keyRefused: r.key_refused,
  lastError: r.last_error,
  lastErrorAt: iso(r.last_error_at),
  lastExportAt: iso(r.last_export_at),
  lastExportUrl: r.last_export_url,
});

const settingsOf = (userId: string) => one(`SELECT * FROM user_outline_reports WHERE user_id = $1`, [userId]);

/** An Outline account given in the settings: an API key typed, or an OAuth connection just made. */
interface Account {
  token: string;
  instance: string;
  oauth: boolean;
  refreshToken: string | null;
  expiresAt: Date | null;
}

const cleanMode = (v: unknown, fallback: Mode): Mode => {
  if (v === undefined) return fallback;
  if (v !== "person" && v !== "day") throw bad("Choose one document per person or one per day");
  return v;
};

/**
 * Turns the publishing on, or changes it, with the account `given`, else the current one: the account and the place
 * are checked against Outline. Settings saved clear the last error and a refused account.
 */
/** The account's name and the place to publish in (given, else the current one), as Outline knows them. */
async function accountAndPlace(call: OutlineCall, given: unknown, current: Row | null | undefined, instance: string) {
  try {
    const { data: who } = await call<{ user?: { name?: string } }>("auth.info");
    const place: Place = given !== undefined ? await resolvePlace(call, given, instance)
      : { collectionId: current!.collection_id, parentDocId: current!.parent_doc_id, title: current!.place_title, url: current!.place_url };
    return { who, place };
  } catch (err) {
    if (err instanceof OutlineError && [400, 401, 403, 404].includes(err.status)) {
      throw bad("Outline refused this key or this place: {error}", { error: err.message });
    }
    throw err;
  }
}

/** Writes the settings; column names come from the code, never from the request. */
async function saveReportSettings(userId: string, exists: boolean, values: Record<string, unknown>) {
  const columns = Object.keys(values);
  const params = [userId, ...Object.values(values)];
  const set = `${columns.map((c, i) => `${c} = $${i + 2}`).join(", ")}, updated_at = now(), key_refused = false, last_error = NULL, last_error_at = NULL`;
  if (exists) {
    await query(`UPDATE user_outline_reports SET ${set} WHERE user_id = $1`, params);
    return;
  }
  await query(
    `INSERT INTO user_outline_reports (user_id, ${columns.join(", ")}) VALUES ($1, ${columns.map((_, i) => `$${i + 2}`).join(", ")})
     ON CONFLICT (user_id) DO UPDATE SET ${set}`,
    params
  );
}

async function configure(userId: string, b: Record<string, unknown>, given: Account | null) {
  const current = await settingsOf(userId);
  if (!given && !decrypt(current?.api_key)) throw bad("An Outline API key is required");
  if (!current && b.place === undefined) throw bad("Give the address of an Outline collection or document");
  const instance: string = given ? given.instance : current!.outline_url;
  const call: OutlineCall = given ? (method, body) => outlineApi(given.token, method, body, instance) : storedCaller(current!, storeOf(userId));
  const mode = cleanMode(b.mode, current?.mode ?? "person");
  const { who, place } = await accountAndPlace(call, b.place, current, instance);
  const values: Record<string, unknown> = {
    // A kept account is not written back: its tokens may have been refreshed meanwhile.
    ...(given ? {
      outline_url: instance, api_key: encrypt(given.token), oauth: given.oauth,
      refresh_token: encrypt(given.refreshToken), token_expires_at: given.expiresAt,
    } : {}),
    outline_user: who.user?.name?.slice(0, 200) ?? null,
    mode,
    collection_id: place.collectionId,
    parent_doc_id: place.parentDocId,
    place_title: place.title,
    place_url: place.url,
  };
  await saveReportSettings(userId, Boolean(current), values);
  return present((await settingsOf(userId))!);
}

// ---------------------------------------------------------------------------
// Publishing

/** Someone whose attempt failed for a passing reason is tried again after this long. */
const RETRY_AFTER_MS = 10 * 60_000;

async function warnOwner(row: Row, message: string) {
  if (!mailEnabled() || !row.email) return;
  const lang: Locale = langOf(row.locale);
  const title = tr(lang, "Your daily report is no longer published to Outline");
  await sendHtmlMail(lang, row.email, title, mailLayout(lang, {
    title,
    intro: row.oauth
      ? tr(lang, "Outline ended the connection made for your daily report: {error}", { error: message })
      : tr(lang, "Outline refused the API key given for your daily report: {error}", { error: message }),
    body: `<p>${escape(tr(lang, "Connect your Outline account again in Settings › My daily report to start again."))}</p>`,
    action: { label: tr(lang, "Open TasksPipes"), url: `${config.appUrl}/` },
    footer: escape(tr(lang, "You receive this e-mail because you asked for your daily report in Outline (Settings › My daily report).")),
  }));
}

/** Publishes a person's report of `day`; records the outcome, and tells them when Outline refuses their account. */
async function publishFor(row: Row, day: string, now: Date, retrying: boolean): Promise<OutlineDocument | null> {
  const lang: Locale = langOf(row.locale);
  const report = await myDailyReport(row.user_id, day);
  const section = myReportOutline(report, lang, row.name, await summaryToSend(report, day, lang));
  if (!section) return null;
  try {
    const place: Place = { collectionId: row.collection_id, parentDocId: row.parent_doc_id, title: row.place_title, url: row.place_url };
    const doc = await writeReport(storedCaller(row, storeOf(row.user_id)), place, row.mode, day, row.name, lang, section, retrying);
    await query(
      `UPDATE user_outline_reports SET last_export_at = $2, last_export_url = $3, last_error = NULL, last_error_at = NULL WHERE user_id = $1`,
      [row.user_id, now, absoluteOutlineUrl(doc.url, row.outline_url)]
    );
    return doc;
  } catch (err) {
    const message = messageOf(err);
    const keyRefused = refused(err);
    await query(
      `UPDATE user_outline_reports SET last_error = $2, last_error_at = $3, key_refused = key_refused OR $4 WHERE user_id = $1`,
      [row.user_id, message, now, keyRefused]
    );
    if (keyRefused && !row.key_refused) await warnOwner(row, message).catch(() => {});
    throw err;
  }
}

const ACTIVE_PERSON = `u.disabled_at IS NULL AND u.deleted_at IS NULL`;

/**
 * Publishes the personal reports of the day once the report hour has passed (call it every minute). Returns how many
 * were published, and who failed (for the logs).
 */
export async function runMyOutlineReports(now = new Date()): Promise<{ published: number; failed: { userId: string; message: string }[] }> {
  const run = { published: 0, failed: [] as { userId: string; message: string }[] };
  if (!config.outlineEnabled) return run;
  const day = localDay(now, config.timezone);
  const end = dailyPeriod(day, config.reportHour, config.timezone).end;
  if (now < end) return run;
  const { rows } = await query(
    `SELECT o.*, u.name, u.email, ${LANG_SQL()} AS locale FROM user_outline_reports o JOIN users u ON u.id = o.user_id
     WHERE NOT o.key_refused AND ${ACTIVE_PERSON} AND (o.last_error_at IS NULL OR o.last_error_at <= $1)
       AND NOT EXISTS (SELECT 1 FROM report_runs r WHERE r.kind = 'my-outline:' || o.user_id::text AND r.period_end = $2)`,
    [new Date(now.getTime() - RETRY_AFTER_MS), end]
  );
  for (const row of rows) {
    const kind = `my-outline:${row.user_id}`;
    if (!(await claim(kind, end))) continue;
    try {
      // Failed since the report hour: Outline may have written it anyway.
      const retrying = Boolean(row.last_error_at && row.last_error_at >= end);
      if (await publishFor(row, day, now, retrying)) run.published++;
    } catch (err) {
      if (transient(err)) await query(`DELETE FROM report_runs WHERE kind = $1 AND period_end = $2`, [kind, end]);
      run.failed.push({ userId: row.user_id, message: messageOf(err) });
    }
  }
  return run;
}

/** Refreshes the OAuth connections unused for a week, so that their refresh token does not expire (call it every hour). */
export async function refreshIdleMyOutlineConnections(now = new Date()): Promise<{ userId: string; message: string }[]> {
  const failed: { userId: string; message: string }[] = [];
  if (!config.outlineEnabled || !config.oauthEnabled) return failed;
  const { rows } = await query(
    `SELECT o.*, u.email, ${LANG_SQL()} AS locale FROM user_outline_reports o JOIN users u ON u.id = o.user_id
     WHERE o.oauth AND NOT o.key_refused AND ${ACTIVE_PERSON} AND o.token_expires_at < $1::timestamptz - interval '7 days'`,
    [now]
  );
  for (const row of rows) {
    try {
      await refreshGrant(storeOf(row.user_id), decrypt(row.api_key));
    } catch (err) {
      if (refused(err)) {
        await query(`UPDATE user_outline_reports SET key_refused = true, last_error = $2, last_error_at = $3 WHERE user_id = $1`, [row.user_id, messageOf(err), now]);
        await warnOwner(row, messageOf(err)).catch(() => {});
      }
      failed.push({ userId: row.user_id, message: messageOf(err) });
    }
  }
  return failed;
}

// ---------------------------------------------------------------------------
// Routes (in the app only: never through an access token)

/** The kind of the OAuth flows that connect one's daily report (see auth.ts). */
const CONNECT = "my-report-outline";

type Req = FastifyRequest<{ Body: Record<string, unknown> | undefined }>;

export async function myReportOutlineRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;
  const enabled = () => {
    if (!config.outlineEnabled) throw bad("Outline is turned off on this instance");
  };

  app.get("/me/daily-report/outline", async function getMeDailyReportOutline(req) {
    const row = await settingsOf(me(req));
    return row ? present(row) : null;
  });

  // With an API key typed, or without one to change the place or the kind of document.
  app.put("/me/daily-report/outline", async function putMeDailyReportOutline(req: Req) {
    enabled();
    const b = req.body || {};
    const typed = typeof b.apiKey === "string" ? b.apiKey.trim() : "";
    if (typed.length > 500 || /\s/.test(typed)) throw bad("Invalid Outline API key");
    const given = typed ? { token: typed, instance: req.outlineUrl, oauth: false, refreshToken: null, expiresAt: null } : null;
    return configure(me(req), b, given);
  });

  // With one's Outline account, connected with OAuth: Outline's page; the choices travel with the flow.
  app.post("/me/daily-report/outline/connect", async function postMeDailyReportOutlineConnect(req: Req, reply) {
    enabled();
    if (!config.oauthEnabled) throw bad("OAuth is not set up");
    if (req.outlineUrl !== config.outlineUrl) throw bad("Your Outline account is on another server: give an API key");
    const b = req.body || {};
    const place = typeof b.place === "string" ? b.place.trim() : "";
    if (!place || place.length > 500) throw bad("Give the address of an Outline collection or document");
    const choices = { place, mode: cleanMode(b.mode, "person") };
    return { url: startOutlineGrant(req, reply, { kind: CONNECT, userId: me(req), choices }) };
  });

  // Back from Outline: the person who started it, still signed in; back to the app, their settings open.
  handleOutlineGrant(CONNECT, async (req, reply, flow, q) => {
    const lang = localeOf(req);
    const back = (params: Record<string, string>) => reply.redirect(`/?${new URLSearchParams({ settings: "", ...params })}`);
    try {
      if (q.error) return back({ my_report_outline_error: q.error_description || q.error });
      if (!req.user || req.user.id !== flow.userId || !q.code) throw bad("Sign-in expired or interrupted, please try again.");
      enabled();
      const t = await outlineGrant(q.code);
      await configure(req.user.id, flow.choices as Record<string, unknown>, {
        token: t.access_token, instance: config.outlineUrl, oauth: true, refreshToken: t.refresh_token ?? null, expiresAt: expiryOf(t),
      });
      return back({ my_report_outline: "connected" });
    } catch (err) {
      req.log.warn({ err }, "Connecting one's daily report to Outline failed");
      const known = err instanceof HttpError || err instanceof OutlineError;
      return back({ my_report_outline_error: known ? tr(lang, err.message, (err as HttpError).params) : tr(lang, "Connecting to Outline failed") });
    }
  });

  app.delete("/me/daily-report/outline", async function deleteMeDailyReportOutline(req) {
    await query(`DELETE FROM user_outline_reports WHERE user_id = $1`, [me(req)]);
    return { ok: true };
  });
}
