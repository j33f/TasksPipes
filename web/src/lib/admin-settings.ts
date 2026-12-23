/** Administration › Settings: what each setting is called and what it does (shown with t()). */

/** One setting of the instance, as the server shows it (a secret's value never comes back). */
export interface Setting {
  key: string;
  section: "instance" | "smtp" | "outline" | "outlineOauth" | "signin" | "oidc" | "saml" | "scim" | "push" | "updates" | "mcp" | "ai" | "chat" | "microsoft";
  kind: "string" | "url" | "bool" | "int" | "list" | "secret";
  locked: boolean;
  env: string;
  default: unknown;
  value: unknown;
  isSet?: boolean;
  /** The values a text setting may take (shown as a list). */
  choices?: string[];
}

/** Label and help of each setting. */
export const LABELS: Record<string, [string, string?]> = {
  "instance.locale": ["Language of the instance", "For e-mails, reports and AI summaries, when a person chose no language and their browser's is not known"],
  "smtp.host": ["SMTP server"],
  "smtp.port": ["Port"],
  "smtp.secure": ["TLS from the start (port 465)"],
  "smtp.user": ["User"],
  "smtp.pass": ["Password"],
  "smtp.from": ["Sender", "An address, or “Name <address>”"],
  "outline.enabled": ["Outline is on", "Off: Outline accounts are signed out and can no longer sign in; their tasks stay."],
  "outline.url": ["Main Outline server", "OAuth sign-in works with it; e.g. https://docs.example.com"],
  "outline.apiUrl": ["Address of its API seen by the server (optional)", "When it differs, e.g. an internal address"],
  "outline.allowedHosts": ["Other Outline servers allowed", "Host names, one per line (*.example.com allowed); empty: any public https server"],
  "outline.allowPrivate": ["Allow servers on an internal address or in plain http"],
  "outline.teamId": ["Only this workspace of the main server (team id, optional)"],
  "outline.apiKeyLogin": ["Sign-in with a personal Outline API key"],
  "outline.oauthClientId": ["OAuth client id"],
  "outline.oauthClientSecret": ["OAuth client secret"],
  "signin.emailSignup": ["Anyone can create an account with an e-mail address", "Needs e-mail sending"],
  "signin.emailInvitations": ["People can invite others by e-mail"],
  "signin.emailDomains": ["E-mail domains allowed to sign up or be invited", "One per line; empty: every domain"],
  "oidc.enabled": ["Company sign-in is on"],
  "oidc.issuer": ["Issuer URL", "e.g. https://sso.example.com/realms/acme"],
  "oidc.clientId": ["Client id"],
  "oidc.clientSecret": ["Client secret"],
  "oidc.name": ["Button label", "Shown as “Continue with …”"],
  "oidc.scopes": ["Scopes"],
  "oidc.allowedDomains": ["E-mail domains allowed (optional)", "One per line; empty: every domain"],
  "saml.enabled": ["SAML sign-in is on"],
  "saml.entryPoint": ["Sign-in URL of the identity provider", "Its SAML 2.0 single sign-on URL (HTTP-Redirect)"],
  "saml.idpIssuer": ["Entity ID of the identity provider (optional)", "Checked when set"],
  "saml.idpCert": ["Signing certificate of the identity provider", "Paste it whole (PEM or base64); several separated by commas"],
  "saml.name": ["Button label", "Shown as “Continue with …”"],
  "saml.allowedDomains": ["E-mail domains allowed (optional)", "One per line; empty: every domain"],
  "scim.token": ["SCIM token", "The bearer token the identity provider sends; empty: provisioning off"],
  "push.vapidPublicKey": ["Public key (VAPID)", "base64url; generate a pair below, or leave empty to derive one from the app's secret"],
  "push.vapidPrivateKey": ["Private key (VAPID)"],
  "push.vapidSubject": ["Contact for push services", "A mailto: or https: address; defaults to the app's address"],
  "updates.check": ["Check for new versions", "Asks GitHub for the latest release every hour; administrators are told of a new one"],
  "mcp.enabled": ["Allow AI agents", "People can make agent tokens for AI assistants (Claude, Cursor…) acting for them over MCP"],
  "ai.provider": ["AI provider", "A well-known provider, or Other for any compatible server"],
  "ai.url": ["Address of the API", "Up to the version, e.g. https://llm.example.com/v1; empty: the provider's address"],
  "ai.api": ["API spoken by the server"],
  "ai.apiKey": ["API key", "Kept encrypted on the server, never shown again"],
  "ai.model": ["Model", "Find the models below, or type its name"],
  "ai.effort": ["Effort", "How much the model thinks before answering, when it can"],
  "ai.allowPrivate": ["Allow a server on an internal address or in plain http", "e.g. Ollama on this machine"],
  "microsoft.clientId": ["Application (client) ID"],
  "microsoft.clientSecret": ["Client secret"],
  "microsoft.tenantId": ["Directory (tenant) ID (optional)", "For an application of one organization; empty: any organization"],
  "chat.slackSigningSecret": ["Slack signing secret", "Basic Information › App Credentials of the Slack app"],
  "chat.slackBotToken": ["Slack bot token", "xoxb-…, OAuth & Permissions of the Slack app: for link previews and the form to create a task"],
  "chat.mattermostTokens": ["Mattermost command tokens", "The token of each /taskspipes slash command, comma-separated"],
  "chat.teamsAppId": ["Teams bot app ID", "Application (client) ID of the bot's app in Microsoft Entra"],
  "chat.teamsAppPassword": ["Teams bot client secret", "Certificates & secrets of the same app"],
  "chat.teamsTenantId": ["Teams bot tenant ID", "For a single-tenant bot; empty for a multi-tenant one"],
};

/** Names of the values that are brands: shown as they are. */
export const BRANDS: Record<string, string> = {
  anthropic: "Anthropic (Claude)", openai: "OpenAI", mistral: "Mistral AI", openrouter: "OpenRouter", ollama: "Ollama",
};
/** Labels of the values of settings given as a list (shown with t()). */
export const CHOICES: Record<string, Record<string, string>> = {
  "ai.provider": { "": "No AI", other: "Other (compatible server)" },
  "ai.api": { openai: "OpenAI-compatible", anthropic: "Anthropic-compatible" },
  "ai.effort": { "": "The model's default", low: "Low", medium: "Medium", high: "High" },
};
/** Settings shown only for some values of another one. */
export const SHOWN_WHEN: Record<string, (draft: Record<string, unknown>) => boolean> = {
  "ai.api": (d) => d["ai.provider"] === "other",
};
export const SECTIONS: { id: Setting["section"]; title: string; intro: string }[] = [
  { id: "instance", title: "Instance", intro: "What applies to everyone on this instance." },
  { id: "smtp", title: "E-mail (SMTP)", intro: "Sign-in links, invitations, notifications and reports." },
  { id: "outline", title: "Outline", intro: "Sign-in with Outline, and the documents linked to tasks." },
  { id: "outlineOauth", title: "Outline OAuth", intro: "Sign-in with Outline in one click: create an application in Outline › Settings › Applications with this redirect URL." },
  { id: "signin", title: "Accounts without Outline", intro: "Accounts that sign in with links sent by e-mail." },
  { id: "oidc", title: "Company sign-in (OpenID Connect)", intro: "Any OpenID Connect provider (Keycloak, Okta, Entra ID…): register a confidential client with this redirect URL." },
  {
    id: "saml", title: "Company sign-in (SAML 2.0)",
    intro: "Okta, Entra ID, Google Workspace, ADFS… Give the identity provider these addresses (or the metadata), with a persistent or e-mail NameID and the email and displayName attributes.",
  },
  {
    id: "scim", title: "Provisioning (SCIM 2.0)",
    intro: "The identity provider creates and deactivates accounts, and makes teams of its groups. Give it this URL and a long random token (openssl rand -hex 32).",
  },
  { id: "push", title: "Push notifications", intro: "Notifications on people's devices, next to e-mail. Without a key pair, one is derived from the app's secret." },
  { id: "updates", title: "Updates", intro: "New versions of TasksPipes, published on GitHub." },
  {
    id: "ai", title: "AI assistant",
    intro: "One AI for the whole instance, reached with the OpenAI or the Anthropic API. It never sees confidential pipes.",
  },
  {
    id: "chat", title: "Slack, Mattermost and Teams",
    intro: "Create and follow tasks from the chat: the /taskspipes command, or the TasksPipes bot in Teams. Set up the Slack app, the Mattermost command or the Teams bot with these addresses.",
  },
  {
    id: "microsoft", title: "Migration from Microsoft Planner",
    intro: "Lets people sign in with Microsoft to migrate their plans. Register a web application in Microsoft Entra with this redirect URL and the delegated permissions Tasks.Read, User.ReadBasic.All and Team.ReadBasic.All of Microsoft Graph.",
  },
  {
    id: "mcp", title: "AI agents (MCP)",
    intro: "Agents act with the rights of the person who made their token, only in the spaces chosen, and never see confidential pipes. Nothing they do deletes.",
  },
];
