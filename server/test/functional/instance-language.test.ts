/**
 * The language the server writes in for someone (e-mails, reports, AI summaries): the one they chose, else their
 * browser's last seen in the app, else the language of the instance (Administration › Settings, or DEFAULT_LOCALE).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agent, signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { loadSettings, one, pool } from "../../src/db.js";
import { config } from "../../src/config.js";
import { LANG_SQL, langOf } from "../../src/i18n.js";

const env = process.env.DEFAULT_LOCALE;
let alice: Agent, carol: Agent, carolId = "";
const langOfCarol = async () => (await one(`SELECT ${LANG_SQL()} AS locale FROM users u WHERE id = $1`, [carolId]))!.locale;

beforeAll(async () => {
  await startApp();
  alice = await signIn("alice-token");
  carol = await signIn("carol-token");
  carolId = (await carol.get("/api/me")).body.user.id;
});
afterAll(async () => {
  process.env.DEFAULT_LOCALE = env;
  await pool.query(`DELETE FROM instance_settings WHERE key = 'instance.locale'`);
  await loadSettings();
  await carol.patch("/api/me", { locale: null });
  await carol.get("/api/me");
  await stopApp();
});

describe("the language the server writes in", () => {
  it("keeps the browser's language of someone who follows it", async () => {
    await carol.patch("/api/me", { locale: null });
    await agent(carol.cookie, "fr").get("/api/me");
    expect(await langOfCarol()).toBe("fr");
    // An unknown language changes nothing.
    await agent(carol.cookie, "xx").get("/api/me");
    expect(await langOfCarol()).toBe("fr");
    await carol.get("/api/me");
    expect(await langOfCarol()).toBe("en");
  });

  it("puts the language one chose first, whatever the browser", async () => {
    await carol.patch("/api/me", { locale: "fr" });
    await agent(carol.cookie, "en").get("/api/me");
    expect(await langOfCarol()).toBe("fr");
    await carol.patch("/api/me", { locale: null });
  });

  it("falls back on the language of the instance, which the administrators choose", async () => {
    expect(langOf(null)).toBe("en");
    // DEFAULT_LOCALE locks it, as every environment variable does its setting.
    expect((await alice.put("/api/admin/settings", { settings: { "instance.locale": "fr" } })).body.error).toBe("instance.locale is set by the server (DEFAULT_LOCALE): change it there");
    delete process.env.DEFAULT_LOCALE;
    const setting = (await alice.get("/api/admin/settings")).body.settings.find((s: any) => s.key === "instance.locale");
    expect(setting).toMatchObject({ section: "instance", value: "en" });
    expect(setting.choices).toEqual(expect.arrayContaining(["en", "fr", "es"]));
    expect((await alice.put("/api/admin/settings", { settings: { "instance.locale": "xx" } })).status).toBe(400);
    const saved = await alice.put("/api/admin/settings", { settings: { "instance.locale": "fr" } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(config.defaultLocale).toBe("fr");
    expect(langOf(null)).toBe("fr");
    expect(langOf("es")).toBe("es");
    // A language that is no longer available counts as none.
    expect(langOf("xx")).toBe("fr");
  });
});
