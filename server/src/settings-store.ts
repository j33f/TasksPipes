/**
 * Settings of the instance that administrators can change in the app (settings.ts): e-mail, Outline, sign-in. Each
 * one is read, in order, from its environment variable (which then locks it: the host keeps the last word), from the
 * database (instance_settings, kept here in memory), or its default. An empty environment variable counts as unset.
 * This module has no dependency, so that config.ts can read it.
 */

export type SettingKind = "string" | "url" | "bool" | "int" | "list" | "secret";

export interface SettingDef {
  key: string;
  env: string;
  kind: SettingKind;
  section: "instance" | "smtp" | "outline" | "outlineOauth" | "signin" | "oidc" | "saml" | "scim" | "push" | "updates" | "mcp" | "ai" | "chat" | "microsoft";
  default: string | number | boolean | string[] | null;
  /** The values a string may take (empty always allowed). */
  choices?: string[];
}

export const SETTINGS: SettingDef[] = [
  // Language of the instance: what the server writes in when a person chose none and their browser's is unknown
  // (e-mails, reports, AI summaries). Its choices are the files of locales/, given by i18n.ts.
  { key: "instance.locale", env: "DEFAULT_LOCALE", kind: "string", section: "instance", default: "en", choices: [] },

  { key: "smtp.host", env: "SMTP_HOST", kind: "string", section: "smtp", default: "" },
  { key: "smtp.port", env: "SMTP_PORT", kind: "int", section: "smtp", default: 587 },
  // null: TLS from the start on port 465 only.
  { key: "smtp.secure", env: "SMTP_SECURE", kind: "bool", section: "smtp", default: null },
  { key: "smtp.user", env: "SMTP_USER", kind: "string", section: "smtp", default: "" },
  { key: "smtp.pass", env: "SMTP_PASS", kind: "secret", section: "smtp", default: "" },
  { key: "smtp.from", env: "MAIL_FROM", kind: "string", section: "smtp", default: "" },

  { key: "outline.enabled", env: "OUTLINE_ENABLED", kind: "bool", section: "outline", default: true },
  { key: "outline.url", env: "OUTLINE_URL", kind: "url", section: "outline", default: "" },
  { key: "outline.apiUrl", env: "OUTLINE_API_URL", kind: "url", section: "outline", default: "" },
  { key: "outline.allowedHosts", env: "OUTLINE_ALLOWED_HOSTS", kind: "list", section: "outline", default: [] },
  { key: "outline.allowPrivate", env: "OUTLINE_ALLOW_PRIVATE", kind: "bool", section: "outline", default: false },
  { key: "outline.teamId", env: "OUTLINE_TEAM_ID", kind: "string", section: "outline", default: "" },
  { key: "outline.apiKeyLogin", env: "ALLOW_API_KEY_LOGIN", kind: "bool", section: "outline", default: true },

  { key: "outline.oauthClientId", env: "OUTLINE_OAUTH_CLIENT_ID", kind: "string", section: "outlineOauth", default: "" },
  { key: "outline.oauthClientSecret", env: "OUTLINE_OAUTH_CLIENT_SECRET", kind: "secret", section: "outlineOauth", default: "" },

  { key: "signin.emailSignup", env: "ALLOW_EMAIL_SIGNUP", kind: "bool", section: "signin", default: true },
  { key: "signin.emailInvitations", env: "ALLOW_EMAIL_INVITATIONS", kind: "bool", section: "signin", default: true },
  { key: "signin.emailDomains", env: "EMAIL_DOMAINS", kind: "list", section: "signin", default: [] },

  { key: "oidc.enabled", env: "OIDC_ENABLED", kind: "bool", section: "oidc", default: true },
  { key: "oidc.issuer", env: "OIDC_ISSUER", kind: "url", section: "oidc", default: "" },
  { key: "oidc.clientId", env: "OIDC_CLIENT_ID", kind: "string", section: "oidc", default: "" },
  { key: "oidc.clientSecret", env: "OIDC_CLIENT_SECRET", kind: "secret", section: "oidc", default: "" },
  { key: "oidc.name", env: "OIDC_NAME", kind: "string", section: "oidc", default: "SSO" },
  { key: "oidc.scopes", env: "OIDC_SCOPES", kind: "string", section: "oidc", default: "openid email profile" },
  { key: "oidc.allowedDomains", env: "OIDC_ALLOWED_DOMAINS", kind: "list", section: "oidc", default: [] },

  // Migration from Microsoft Planner by signing in with Microsoft (planner-connect.ts): the application registered.
  { key: "microsoft.clientId", env: "MICROSOFT_CLIENT_ID", kind: "string", section: "microsoft", default: "" },
  { key: "microsoft.clientSecret", env: "MICROSOFT_CLIENT_SECRET", kind: "secret", section: "microsoft", default: "" },
  { key: "microsoft.tenantId", env: "MICROSOFT_TENANT_ID", kind: "string", section: "microsoft", default: "" },

  // Company sign-in with SAML 2.0 (saml.ts): on once the provider's sign-in URL and certificate are set.
  { key: "saml.enabled", env: "SAML_ENABLED", kind: "bool", section: "saml", default: true },
  { key: "saml.entryPoint", env: "SAML_ENTRY_POINT", kind: "url", section: "saml", default: "" },
  { key: "saml.idpIssuer", env: "SAML_IDP_ISSUER", kind: "string", section: "saml", default: "" },
  { key: "saml.idpCert", env: "SAML_IDP_CERT", kind: "string", section: "saml", default: "" },
  { key: "saml.name", env: "SAML_NAME", kind: "string", section: "saml", default: "SSO" },
  { key: "saml.allowedDomains", env: "SAML_ALLOWED_DOMAINS", kind: "list", section: "saml", default: [] },
  // Provisioning over SCIM 2.0 (scim.ts): on once a token is set, the identity provider's bearer token.
  { key: "scim.token", env: "SCIM_TOKEN", kind: "secret", section: "scim", default: "" },

  // Web Push (push.ts). Empty keys: one is derived from APP_SECRET. The subject is a contact for push services.
  { key: "push.vapidPublicKey", env: "VAPID_PUBLIC_KEY", kind: "string", section: "push", default: "" },
  { key: "push.vapidPrivateKey", env: "VAPID_PRIVATE_KEY", kind: "secret", section: "push", default: "" },
  { key: "push.vapidSubject", env: "VAPID_SUBJECT", kind: "string", section: "push", default: "" },

  { key: "updates.check", env: "UPDATE_CHECK", kind: "bool", section: "updates", default: true },

  // AI agents acting for people over MCP (mcp.ts): off until an administrator turns it on.
  { key: "mcp.enabled", env: "MCP_ENABLED", kind: "bool", section: "mcp", default: false },

  // The AI assistant (ai.ts): one AI for the instance; no provider, no assistant. Choices are kept in step with ai.ts.
  { key: "ai.provider", env: "AI_PROVIDER", kind: "string", section: "ai", default: "", choices: ["anthropic", "openai", "mistral", "openrouter", "ollama", "other"] },
  { key: "ai.url", env: "AI_URL", kind: "url", section: "ai", default: "" },
  { key: "ai.api", env: "AI_API", kind: "string", section: "ai", default: "openai", choices: ["openai", "anthropic"] },
  { key: "ai.apiKey", env: "AI_API_KEY", kind: "secret", section: "ai", default: "" },
  { key: "ai.model", env: "AI_MODEL", kind: "string", section: "ai", default: "" },
  { key: "ai.effort", env: "AI_EFFORT", kind: "string", section: "ai", default: "", choices: ["low", "medium", "high"] },
  { key: "ai.allowPrivate", env: "AI_ALLOW_PRIVATE", kind: "bool", section: "ai", default: false },

  // Chat commands (chat-commands.ts): a Slack app (its signing secret, and its bot token for previews and forms) and
  // Mattermost slash commands (their tokens, comma-separated: one per command). Empty: off.
  { key: "chat.slackSigningSecret", env: "SLACK_SIGNING_SECRET", kind: "secret", section: "chat", default: "" },
  { key: "chat.slackBotToken", env: "SLACK_BOT_TOKEN", kind: "secret", section: "chat", default: "" },
  { key: "chat.mattermostTokens", env: "MATTERMOST_COMMAND_TOKENS", kind: "secret", section: "chat", default: "" },
  // Microsoft Teams (teams.ts): the bot's Microsoft Entra app ID and client secret, and its tenant for a
  // single-tenant bot (empty: a multi-tenant one). Both the ID and the secret: on.
  { key: "chat.teamsAppId", env: "TEAMS_APP_ID", kind: "string", section: "chat", default: "" },
  { key: "chat.teamsAppPassword", env: "TEAMS_APP_PASSWORD", kind: "secret", section: "chat", default: "" },
  { key: "chat.teamsTenantId", env: "TEAMS_TENANT_ID", kind: "string", section: "chat", default: "" },
];

export const settingDef = (key: string) => SETTINGS.find((d) => d.key === key);

/** A value from text (an environment variable). */
export function parseSetting(def: SettingDef, raw: string): unknown {
  switch (def.kind) {
    case "bool":
      return !["false", "0", "no", "off"].includes(raw.trim().toLowerCase());
    case "int":
      return Number.isFinite(Number(raw)) ? Number(raw) : def.default;
    case "list":
      return raw.split(",").map((s) => s.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
    case "url":
      return raw.trim().replace(/\/+$/, "");
    default:
      return raw;
  }
}

/** The value of the environment variable, or undefined when it is unset or empty. */
export function envSetting(def: SettingDef): unknown {
  const raw = process.env[def.env];
  return raw === undefined || raw === "" ? undefined : parseSetting(def, raw);
}

/** Whether the environment sets (and so locks) a setting. */
export const lockedSetting = (key: string) => envSetting(settingDef(key)!) !== undefined;

const stored = new Map<string, unknown>();
/** Values set by the tests, above everything else. */
const overrides = new Map<string, unknown>();

/** Replaces the values kept from the database (secrets already decrypted). */
export function setStoredSettings(values: Map<string, unknown>) {
  stored.clear();
  for (const [k, v] of values) stored.set(k, v);
}

export const storedSetting = (key: string) => stored.get(key);

/** For the tests: a value above everything else (undefined removes it). */
export function overrideSetting(key: string, value: unknown) {
  if (value === undefined) overrides.delete(key);
  else overrides.set(key, value);
}

/**
 * The value of a setting: the environment's, else the database's, else its default. `proposed` gives values not
 * saved yet (to check a change before making it).
 */
export function setting<T = unknown>(key: string, proposed?: Record<string, unknown>): T {
  const def = settingDef(key);
  if (!def) throw new Error(`Unknown setting ${key}`);
  if (overrides.has(key)) return overrides.get(key) as T;
  const env = envSetting(def);
  if (env !== undefined) return env as T;
  if (proposed && key in proposed) return (proposed[key] ?? def.default) as T;
  return (stored.has(key) ? stored.get(key) : def.default) as T;
}
