/** The signed-in person's own account: avatar, name, TOTP, calendar subscription. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { one, query } from "../db.js";
import { HttpError, bad, notFound } from "../errors.js";
import { isLocale } from "../i18n.js";
import QRCode from "qrcode";
import { decrypt, encrypt } from "../auth.js";
import { newSecret, otpauthUrl, verifyTotp } from "../totp.js";
import { calendarUrl } from "../calendar.js";
import { LIMITS, rateLimited } from "../rate-limit.js";
import { type Req, uuid, text } from "./shared.js";

export async function accountSettingsRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ----- Avatar of e-mail accounts (Outline accounts use their Outline picture) ----

  // A fixed list of checks, not a lookup: a declared type such as "constructor" matches nothing.
  const isAvatarImage = (mime: string, b: Buffer) => {
    switch (mime) {
      case "image/png": return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      case "image/jpeg": return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
      case "image/webp": return b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP";
      case "image/gif": return b.subarray(0, 4).toString() === "GIF8";
      default: return false;
    }
  };

  app.post("/me/avatar", { bodyLimit: 2 * 1024 * 1024 }, async function postMeAvatar(req: Req) {
    if (req.user!.kind === "outline") throw bad("The picture of an Outline account is changed in Outline");
    const content = req.body as unknown as Buffer;
    const mime = String(req.headers["x-file-type"] || "");
    // Checked against the file's first bytes, not only its declared type.
    if (!Buffer.isBuffer(content) || !isAvatarImage(mime, content)) throw bad("The picture must be a PNG, JPEG, WebP or GIF image");
    await query(
      `INSERT INTO user_avatars (user_id, mime, content) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET mime = EXCLUDED.mime, content = EXCLUDED.content, updated_at = now()`,
      [me(req), mime, content]
    );
    // The URL changes with each picture, so that it can be cached for long.
    await query(`UPDATE users SET avatar_url = $2, updated_at = now() WHERE id = $1`, [me(req), `/api/avatars/${me(req)}?v=${Date.now()}`]);
    return { ok: true };
  });

  app.delete("/me/avatar", async function deleteMeAvatar(req: Req) {
    if (req.user!.kind === "outline") throw bad("The picture of an Outline account is changed in Outline");
    await query(`DELETE FROM user_avatars WHERE user_id = $1`, [me(req)]);
    await query(`UPDATE users SET avatar_url = NULL, updated_at = now() WHERE id = $1`, [me(req)]);
    return { ok: true };
  });

  app.get("/avatars/:id", async function getAvatars(req: Req, reply) {
    const a = await one(`SELECT mime, content FROM user_avatars WHERE user_id = $1`, [uuid(req.params.id, "User")]);
    if (!a) throw notFound();
    return reply
      .header("Content-Type", a.mime)
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "sandbox")
      .header("Cache-Control", "private, max-age=31536000, immutable")
      .send(a.content);
  });

  // ----- My account (e-mail accounts: name and TOTP; passkeys in passkeys.ts) -

  // Display preferences (language, theme: null follows the browser), and the name of e-mail accounts.
  app.patch("/me", async function patchMe(req: Req) {
    const b = req.body || {};
    const u = req.user!;
    let name = u.name;
    if ("name" in b) {
      if (u.kind === "outline") throw bad("The name of an Outline account is changed in Outline");
      name = text(b.name, "Name", { required: true, max: 120 });
    }
    const locale = "locale" in b ? (b.locale === null ? null : isLocale(b.locale) ? b.locale : bad("Invalid language")) : u.locale;
    const theme = "theme" in b ? (b.theme === null ? null : ["light", "dark"].includes(b.theme) ? b.theme : bad("Invalid theme")) : u.theme;
    if (locale instanceof HttpError) throw locale;
    if (theme instanceof HttpError) throw theme;
    // The instance's AI answers comments on the tasks handed to one's agent (ai-replies.ts).
    const aiReplies = "aiReplies" in b ? b.aiReplies === true : undefined;
    await query(
      `UPDATE users SET name = $2, locale = $3, theme = $4, ai_replies = COALESCE($5, ai_replies), updated_at = now() WHERE id = $1`,
      [me(req), name, locale, theme, aiReplies ?? null]
    );
    return { ok: true };
  });

  const requireEmailAccount = (req: Req) => {
    if (req.user!.kind === "outline" && !req.user!.emailSignIn) throw bad("Two-factor authentication is for accounts invited by e-mail; an Outline account sets it up in Outline.");
  };

  // Step 1: a new secret, kept aside until a first code confirms the app is set up.
  app.post("/me/totp/setup", rateLimited(LIMITS.totpSettings), async function postMeTotpSetup(req: Req) {
    requireEmailAccount(req);
    if (req.user!.totp) throw bad("Two-factor authentication is already on");
    const secret = newSecret();
    await query(`UPDATE users SET totp_pending = $2 WHERE id = $1`, [me(req), encrypt(secret)]);
    const url = otpauthUrl(secret, req.user!.email ?? req.user!.name);
    return { secret, url, qr: await QRCode.toDataURL(url, { margin: 1, width: 220 }) };
  });

  app.post("/me/totp/enable", rateLimited(LIMITS.totpSettings), async function postMeTotpEnable(req: Req) {
    requireEmailAccount(req);
    const u = await one(`SELECT totp_pending FROM users WHERE id = $1`, [me(req)]);
    const secret = decrypt(u?.totp_pending);
    if (!secret) throw bad("Start the setup again");
    const step = verifyTotp(secret, String(req.body?.code || ""));
    if (step === null) throw bad("Wrong code: check your phone's clock and try again.");
    await query(`UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_last_step = $2 WHERE id = $1`, [me(req), step]);
    return { ok: true };
  });

  app.post("/me/totp/disable", rateLimited(LIMITS.totpSettings), async function postMeTotpDisable(req: Req) {
    requireEmailAccount(req);
    const u = await one(`SELECT totp_secret, totp_last_step FROM users WHERE id = $1`, [me(req)]);
    const secret = decrypt(u?.totp_secret);
    if (!secret) return { ok: true };
    if (verifyTotp(secret, String(req.body?.code || ""), u!.totp_last_step === null ? null : Number(u!.totp_last_step)) === null) {
      throw bad("Wrong code");
    }
    await query(`UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_last_step = NULL WHERE id = $1`, [me(req)]);
    return { ok: true };
  });

  // ----- Calendar subscription (tasks with a due date) ------------------------

  app.get("/me/calendar", async (req) => ({ url: await calendarUrl(me(req)) }));

  // A new link: calendars subscribed with the old one stop receiving tasks.
  app.post("/me/calendar/reset", async (req) => ({ url: await calendarUrl(me(req), { reset: true }) }));
}
