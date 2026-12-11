import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { SignedXml } from "xml-crypto";
import { agent, signIn, startApp, stopApp, type Agent } from "./helpers.js";
import { config } from "../../src/config.js";
import { pool } from "../../src/db.js";
import { overrideSetting } from "../../src/settings-store.js";
import { resetAllRates } from "../../src/rate-limit.js";

// ---------------------------------------------------------------------------
// A test identity provider: a key, and a self-signed certificate made here (no key is kept in the repository).

const der = (tag: number, body: Buffer) => {
  const n = body.length;
  const len = n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const seq = (...parts: Buffer[]) => der(0x30, Buffer.concat(parts));
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const utc = (d: Date) => der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, "")}Z`));
const SHA256_RSA = seq(oid("2a864886f70d01010b"), Buffer.from([0x05, 0x00]));

function selfSigned(keys: crypto.KeyPairKeyObjectResult, cn: string) {
  const name = seq(der(0x31, seq(oid("550403"), der(0x0c, Buffer.from(cn)))));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1, ...crypto.randomBytes(8)])),
    SHA256_RSA,
    name,
    seq(utc(new Date(Date.now() - 86_400_000)), utc(new Date(Date.now() + 86_400_000))),
    name,
    keys.publicKey.export({ type: "spki", format: "der" }) as Buffer,
  );
  const sig = crypto.sign("sha256", tbs, keys.privateKey);
  return seq(tbs, SHA256_RSA, der(0x03, Buffer.concat([Buffer.from([0]), sig]))).toString("base64");
}

const idp = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const IDP = "https://idp.example.com/metadata";
const SCIM_TOKEN = "scim-test-token-0123456789";

let app: FastifyInstance, alice: Agent;
const acs = () => `${config.appUrl}/auth/saml/acs`;
const entityId = () => `${config.appUrl}/auth/saml/metadata`;

interface Who { nameID: string; format?: string; email?: string; name?: string }

/** A SAML response to a request, its assertion signed by `key`. */
function response(requestId: string, who: Who, key = idp.privateKey, opts: { audience?: string } = {}) {
  const now = new Date();
  const later = new Date(now.getTime() + 5 * 60_000).toISOString();
  const id = `_a${crypto.randomBytes(10).toString("hex")}`;
  const attr = (n: string, v?: string) => (v ? `<saml:Attribute Name="${n}"><saml:AttributeValue>${v}</saml:AttributeValue></saml:Attribute>` : "");
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${now.toISOString()}">`
    + `<saml:Issuer>${IDP}</saml:Issuer>`
    + `<saml:Subject><saml:NameID Format="${who.format ?? "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent"}">${who.nameID}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${requestId}" Recipient="${acs()}" NotOnOrAfter="${later}"/></saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${new Date(now.getTime() - 60_000).toISOString()}" NotOnOrAfter="${later}"><saml:AudienceRestriction><saml:Audience>${opts.audience ?? entityId()}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AuthnStatement AuthnInstant="${now.toISOString()}" SessionIndex="${id}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`
    + `<saml:AttributeStatement>${attr("email", who.email)}${attr("displayName", who.name)}</saml:AttributeStatement>`
    + `</saml:Assertion>`;
  const sig = new SignedXml({ privateKey: key.export({ type: "pkcs8", format: "pem" }) as string });
  sig.signatureAlgorithm = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";
  sig.canonicalizationAlgorithm = "http://www.w3.org/2001/10/xml-exc-c14n#";
  sig.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
    transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"],
  });
  sig.computeSignature(assertion, { location: { reference: "//*[local-name(.)='Issuer']", action: "after" } });
  return `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${crypto.randomBytes(10).toString("hex")}" Version="2.0" IssueInstant="${now.toISOString()}" Destination="${acs()}" InResponseTo="${requestId}">`
    + `<saml:Issuer>${IDP}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`
    + sig.getSignedXml()
    + `</samlp:Response>`;
}

/** Starts a sign-in in a browser: the request's id (its cookie) and where it was sent. */
async function start() {
  const res = await app.inject({ method: "GET", url: "/auth/saml" });
  const cookie = res.cookies.find((c) => c.name === "tp_saml")!;
  return { requestId: cookie.value, location: String(res.headers.location) };
}

/** Posts a response to the service, from a browser holding `cookie`. */
async function post(xml: string, cookie: string | null) {
  const res = await app.inject({
    method: "POST", url: "/auth/saml/acs",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie: `tp_saml=${cookie}` } : {}) },
    payload: new URLSearchParams({ SAMLResponse: Buffer.from(xml).toString("base64"), RelayState: "" }).toString(),
  });
  const session = res.cookies.find((c) => c.name === "tp_session");
  return { status: res.statusCode, location: String(res.headers.location), agent: session ? agent(`tp_session=${session.value}`) : null };
}

const scim = async (method: string, url: string, body?: unknown, token = SCIM_TOKEN) => {
  const res = await app.inject({
    method: method as "GET", url: `/scim/v2${url}`,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/scim+json" } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  return { status: res.statusCode, body: res.body ? res.json() : null, type: String(res.headers["content-type"] ?? "") };
};
const patchOp = (...Operations: unknown[]) => ({ schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations });

beforeAll(async () => {
  app = await startApp();
  alice = await signIn("alice-token");
  // Pasted as one line, as an input field leaves it.
  overrideSetting("saml.idpCert", `-----BEGIN CERTIFICATE----- ${selfSigned(idp, "test-idp")} -----END CERTIFICATE-----`);
  overrideSetting("saml.entryPoint", "https://idp.example.com/sso");
  overrideSetting("saml.name", "Acme SAML");
  overrideSetting("scim.token", SCIM_TOKEN);
});
afterAll(async () => {
  overrideSetting("saml.entryPoint", "");
  overrideSetting("scim.token", "");
  await stopApp();
});

describe("company sign-in (SAML 2.0)", () => {
  it("is offered on the sign-in page, with metadata for the provider", async () => {
    const cfg = (await agent().get("/api/auth/config")).body;
    expect(cfg.saml).toEqual({ name: "Acme SAML" });
    const meta = await app.inject({ method: "GET", url: "/auth/saml/metadata" });
    expect(meta.headers["content-type"]).toContain("samlmetadata+xml");
    expect(meta.body).toContain(`entityID="${entityId()}"`);
    expect(meta.body).toContain(`Location="${acs()}"`);
  });

  it("signs in with a signed answer to a request of this browser, once", async () => {
    const { requestId, location } = await start();
    expect(location).toMatch(/^https:\/\/idp\.example\.com\/sso\?SAMLRequest=/);
    const xml = response(requestId, { nameID: "emp-1001", email: "Zoe@Acme.example", name: "Zoé Martin" });
    const res = await post(xml, requestId);
    expect(res.location).toBe("/");
    const me = (await res.agent!.get("/api/me")).body;
    expect(me.user).toMatchObject({ name: "Zoé Martin", kind: "oidc" });
    // The same answer again: refused (its request was used).
    expect((await post(xml, requestId)).agent).toBeNull();
    // The next sign-in finds the same account.
    const again = await start();
    const second = await post(response(again.requestId, { nameID: "emp-1001", email: "zoe@acme.example", name: "Zoé Martin" }), again.requestId);
    expect((await second.agent!.get("/api/me")).body.user.id).toBe(me.user.id);
  });

  it("refuses answers not signed by the provider, for another service, another browser's or a transient name", async () => {
    const who = { nameID: "emp-2002", email: "yann@acme.example" };
    const a = await start();
    expect((await post(response(a.requestId, who, stranger.privateKey), a.requestId)).agent).toBeNull();
    const b = await start();
    // Changed after signing.
    expect((await post(response(b.requestId, who).replace("yann@acme.example", "alice@example.com"), b.requestId)).agent).toBeNull();
    const c = await start();
    expect((await post(response(c.requestId, who, idp.privateKey, { audience: "https://other.example.com" }), c.requestId)).agent).toBeNull();
    // An answer made for someone else's request, played in this browser.
    const mine = await start();
    const theirs = await start();
    expect((await post(response(theirs.requestId, who), mine.requestId)).agent).toBeNull();
    expect((await post(response(theirs.requestId, who), null)).agent).toBeNull();
    // Their own browser still can: the refusals above used nothing up.
    expect((await post(response(theirs.requestId, who), theirs.requestId)).agent).not.toBeNull();
    const d = await start();
    expect((await post(response(d.requestId, { ...who, format: "urn:oasis:names:tc:SAML:2.0:nameid-format:transient" }), d.requestId)).agent).toBeNull();
  });

  it("keeps out the addresses of other domains when domains are set", async () => {
    overrideSetting("saml.allowedDomains", ["acme.example"]);
    try {
      const s = await start();
      const res = await post(response(s.requestId, { nameID: "ext-1", email: "someone@elsewhere.example" }), s.requestId);
      expect(res.agent).toBeNull();
    } finally {
      overrideSetting("saml.allowedDomains", []);
    }
  });
});

describe("provisioning (SCIM 2.0)", () => {
  it("needs the token", async () => {
    resetAllRates();
    expect((await scim("GET", "/Users", undefined, "wrong")).status).toBe(401);
    const cfg = await scim("GET", "/ServiceProviderConfig");
    expect(cfg.type).toContain("application/scim+json");
    expect(cfg.body.patch.supported).toBe(true);
  });

  it("creates a person who then signs in with SAML into that account, and deactivates them", async () => {
    const made = await scim("POST", "/Users", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "Xavier@Acme.example", externalId: "okta-77",
      name: { givenName: "Xavier", familyName: "Dupont" }, emails: [{ value: "xavier@acme.example", primary: true }], active: true,
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ userName: "xavier@acme.example", displayName: "Xavier Dupont", externalId: "okta-77", active: true });
    expect((await scim("POST", "/Users", { userName: "xavier@acme.example" })).status).toBe(409);
    const found = await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "XAVIER@acme.example"')}`);
    expect(found.body).toMatchObject({ totalResults: 1, Resources: [{ id: made.body.id }] });
    expect((await scim("GET", `/Users?filter=${encodeURIComponent("name co x")}`)).status).toBe(400);

    const s = await start();
    const signedIn = await post(response(s.requestId, { nameID: "xd-1", email: "xavier@acme.example" }), s.requestId);
    expect((await signedIn.agent!.get("/api/me")).body.user.id).toBe(made.body.id);

    // Entra's way: "False" as a string, path-less.
    const off = await scim("PATCH", `/Users/${made.body.id}`, patchOp({ op: "Replace", value: { active: "False" } }));
    expect(off.body.active).toBe(false);
    expect((await signedIn.agent!.get("/api/me")).status).toBe(401);
    const s2 = await start();
    expect((await post(response(s2.requestId, { nameID: "xd-1", email: "xavier@acme.example" }), s2.requestId)).agent).toBeNull();
    expect((await scim("PATCH", `/Users/${made.body.id}`, patchOp({ op: "replace", path: "active", value: true }))).body.active).toBe(true);
    // Deleting disables; the account and its work stay.
    expect((await scim("DELETE", `/Users/${made.body.id}`)).status).toBe(204);
    expect((await scim("GET", `/Users/${made.body.id}`)).body.active).toBe(false);
    const row = (await pool.query(`SELECT disabled_reason FROM users WHERE id = $1`, [made.body.id])).rows[0];
    expect(row.disabled_reason).toBe("scim");
  });

  it("never lifts a disable made by an administrator", async () => {
    const u = (await scim("POST", "/Users", { userName: "wendy@acme.example", displayName: "Wendy" })).body;
    await pool.query(`UPDATE users SET disabled_at = now(), disabled_reason = 'admin' WHERE id = $1`, [u.id]);
    expect((await scim("PATCH", `/Users/${u.id}`, patchOp({ op: "replace", path: "active", value: true }))).body.active).toBe(false);
  });

  it("makes teams of groups, and sets their members", async () => {
    const a = (await scim("POST", "/Users", { userName: "anna@acme.example", displayName: "Anna" })).body;
    const b = (await scim("POST", "/Users", { userName: "bruno@acme.example", displayName: "Bruno" })).body;
    const g = await scim("POST", "/Groups", { displayName: "Design", externalId: "grp-1", members: [{ value: a.id }, { value: "not-a-user" }] });
    expect(g.status).toBe(201);
    expect(g.body.members.map((m: { value: string }) => m.value)).toEqual([a.id]);
    const role = async (user: string) => (await pool.query(`SELECT role FROM space_members WHERE space_id = $1 AND user_id = $2`, [g.body.id, user])).rows[0]?.role;
    expect(await role(a.id)).toBe("admin");

    await scim("PATCH", `/Groups/${g.body.id}`, patchOp({ op: "add", path: "members", value: [{ value: b.id }] }, { op: "replace", path: "displayName", value: "Design team" }));
    expect(await role(b.id)).toBe("member");
    await scim("PATCH", `/Groups/${g.body.id}`, patchOp({ op: "remove", path: `members[value eq "${a.id}"]` }));
    // The team keeps an admin.
    expect(await role(b.id)).toBe("admin");
    const got = (await scim("GET", `/Groups?filter=${encodeURIComponent('displayName eq "Design team"')}`)).body;
    expect(got.Resources[0]).toMatchObject({ id: g.body.id, members: [{ value: b.id }] });

    // Alice, not a member, does not see it; Bruno does.
    expect((await alice.get(`/api/spaces/${g.body.id}`)).status).toBe(404);

    // A team holding tasks is kept when its group goes, unmanaged.
    await pool.query(`INSERT INTO tasks (space_id, title, author_id) VALUES ($1, 'Kept', $2)`, [g.body.id, b.id]);
    expect((await scim("DELETE", `/Groups/${g.body.id}`)).status).toBe(204);
    expect((await pool.query(`SELECT scim_managed, scim_external_id FROM spaces WHERE id = $1`, [g.body.id])).rows[0]).toEqual({ scim_managed: false, scim_external_id: null });

    const empty = (await scim("POST", "/Groups", { displayName: "Short-lived" })).body;
    expect((await scim("DELETE", `/Groups/${empty.id}`)).status).toBe(204);
    expect((await scim("GET", `/Groups/${empty.id}`)).status).toBe(404);
  });
});
