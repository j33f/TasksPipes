// Minimal fake Outline API for local testing. Tokens: alice-token, bob-token, carol-token (dave-token: a colleague
// listed in the workspace whom the tests never sign in).
import http from "node:http";

const users = {
  "alice-token": { id: "11111111-1111-4111-8111-111111111111", name: "Alice Martin", email: "alice@example.com", avatarUrl: null },
  "bob-token": { id: "22222222-2222-4222-8222-222222222222", name: "Bob Durand", email: "bob@example.com", avatarUrl: null },
  "carol-token": { id: "33333333-3333-4333-8333-333333333333", name: "Carol Petit", email: "carol@example.com", avatarUrl: null },
  "dave-token": { id: "44444444-4444-4444-8444-444444444444", name: "Dave Leroy", email: "dave@example.com", avatarUrl: null },
};
// API keys of people who never sign in nor show in the workspace: the tests revoke them (reports published to Outline).
const apiKeys = {
  "erin-token": { id: "55555555-5555-4555-8555-555555555555", name: "Erin Moreau", email: "erin@example.com", avatarUrl: null },
  "frank-token": { id: "66666666-6666-4666-8666-666666666666", name: "Frank Girard", email: "frank@example.com", avatarUrl: null },
  // Revoked by the tests of the personal daily report in Outline.
  "ivan-token": { id: "88888888-8888-4888-8888-888888888888", name: "Ivan Blanc", email: "ivan@example.com", avatarUrl: null },
  // Connected with OAuth only (code=gina-token).
  "gina-token": { id: "77777777-7777-4777-8777-777777777777", name: "Gina Roux", email: "gina@example.com", avatarUrl: null },
};
const docs = [
  { id: "doc-1", title: "Roadmap 2027", url: "/doc/roadmap-2027-abc123", updatedAt: new Date().toISOString(), collectionId: "col-1" },
  { id: "doc-2", title: "Guide d'onboarding", url: "/doc/guide-onboarding-def456", updatedAt: new Date().toISOString(), collectionId: "col-1" },
];

const collections = [{ id: "col-1", name: "Général", url: "/collection/general-xyz789" }];

let failing = { times: 0, status: 503, created: false };

// OAuth: a code is the token of the person who signs in (code=alice-token), also their first access token. Each
// refresh token is used once: a refresh gives a new access token ("alice-token~3") and a new refresh token.
const refreshTokens = {};
const oauthAccess = {};
let grants = 0;
const issue = (person, access) => {
  const refresh = `refresh-${++grants}`;
  refreshTokens[refresh] = person;
  return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 };
};

const ok = [200, { ok: true }];
const notFound = (message = "Not found") => [404, { ok: false, message }];
const found = (d) => (d ? [200, { data: d }] : notFound());

// Routes of the tests and of OAuth: no access token. Each takes the raw body and answers [status, json].
const OPEN_ROUTES = {
  // Tests: an API key revoked from now on (POST /test/revoke {"token": "erin-token"}); with "oauth": true, the
  // OAuth connections of that person instead (their refresh and access tokens).
  "/test/revoke": (body) => {
    const { token, oauth } = JSON.parse(body || "{}");
    if (!oauth) delete apiKeys[token];
    else for (const map of [refreshTokens, oauthAccess]) for (const [k, v] of Object.entries(map)) if (v === token) delete map[k];
    return ok;
  },
  // Tests: someone of the workspace added, changed or suspended (POST /test/user {"token": "hugo-token", "set":
  // {...}, "suspended": true}), or removed ({"token": …, "remove": true}). As in Outline, a suspended account is
  // listed to administrators only ("admin": true in "set"), and its access no longer works.
  "/test/user": (body) => {
    const { token, set, suspended, remove } = JSON.parse(body || "{}");
    if (remove) delete users[token];
    else users[token] = { ...users[token], ...set, ...(suspended === undefined ? {} : { isSuspended: suspended }) };
    return ok;
  },
  // Tests: the next documents.create calls fail (POST /test/fail {"times": 1, "status": 503}); with "created": true,
  // the document is created all the same, as when Outline answers too late.
  "/test/fail": (body) => {
    failing = { times: 1, status: 503, created: false, ...JSON.parse(body || "{}") };
    return ok;
  },
  "/oauth/token": (body) => {
    const params = new URLSearchParams(body);
    if (params.get("grant_type") === "refresh_token") return refresh(params.get("refresh_token"));
    const code = params.get("code");
    return users[code] || apiKeys[code] ? [200, issue(code, code)] : [400, { error: "invalid_grant", error_description: "Invalid code" }];
  },
};

function refresh(token) {
  const person = refreshTokens[token];
  if (!person) return [400, { error: "invalid_grant", error_description: "Invalid refresh token" }];
  delete refreshTokens[token];
  const access = `${person}~${grants + 1}`;
  oauthAccess[access] = person;
  return [200, issue(person, access)];
}

// parentDocumentId null: the documents at the root of the collection.
function listDocuments(input) {
  if (input.parentDocumentId) return docs.filter((d) => d.parentDocumentId === input.parentDocumentId).reverse();
  if (input.parentDocumentId === null) return docs.filter((d) => d.collectionId === input.collectionId && !d.parentDocumentId).reverse();
  return docs;
}

function createDocument(input, user) {
  const parent = input.parentDocumentId && docs.find((x) => x.id === input.parentDocumentId);
  if (input.parentDocumentId && !parent) return notFound("Parent document not found");
  const d = {
    id: `doc-${docs.length + 1}`, title: input.title, url: `/doc/new-${docs.length + 1}`, updatedAt: new Date().toISOString(),
    collectionId: input.collectionId ?? parent?.collectionId, parentDocumentId: input.parentDocumentId ?? null, text: input.text ?? "",
    createdBy: user.name,
  };
  if (failing.times > 0) {
    failing.times--;
    if (failing.created) docs.push(d);
    return [failing.status, { ok: false, message: "Service unavailable" }];
  }
  docs.push(d);
  return [200, { data: d }];
}

// Outline's API methods, for the person of the access token. Each takes the JSON input and answers [status, json].
const API = {
  "/api/auth.info": (_input, user) => [200, { data: { user, team: { id: "team-1", name: "Demo" } } }],
  "/api/users.list": (input, user) => [200, { data: input.offset ? [] : Object.values(users).filter((u) => user.admin || !u.isSuspended) }],
  "/api/documents.list": (input) => {
    const listed = listDocuments(input);
    if (!("parentDocumentId" in input)) return [200, { data: listed }];
    const offset = input.offset ?? 0;
    return [200, { data: listed.slice(offset, offset + (input.limit ?? 25)) }];
  },
  "/api/collections.info": (input) => found(collections.find((x) => x.id === input.id || x.url.endsWith(input.id))),
  "/api/documents.update": (input) => {
    const d = docs.find((x) => x.id === input.id);
    if (!d) return notFound();
    d.text = input.append || input.editMode === "append" ? `${d.text ?? ""}${input.text}` : input.text;
    return [200, { data: d }];
  },
  "/api/documents.search": (input) =>
    [200, { data: docs.filter((d) => d.title.toLowerCase().includes(String(input.query).toLowerCase())).map((document) => ({ document })) }],
  "/api/documents.info": (input) => found(docs.find((x) => x.id === input.id || x.url.endsWith(input.id))),
  "/api/collections.list": () => [200, { data: collections }],
  "/api/documents.create": (input, user) => createDocument(input, user),
};

/** The answer to a request: an open route, else an API method for a valid, unsuspended token. */
function answer(req, body) {
  if (Object.hasOwn(OPEN_ROUTES, req.url)) return OPEN_ROUTES[req.url](body);
  const bearer = (req.headers.authorization || "").replace("Bearer ", "");
  const person = oauthAccess[bearer] ?? bearer;
  const user = users[person] ?? apiKeys[person];
  if (!user || user.isSuspended) return [401, { ok: false, error: "authentication_required", message: "Authentication required" }];
  if (!Object.hasOwn(API, req.url)) return notFound(`Unknown method ${req.url}`);
  return API[req.url](body ? JSON.parse(body) : {}, user);
}

http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const [status, json] = answer(req, body);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(json));
  });
}).listen(Number(process.env.PORT || 4000), () => console.log(`Mock Outline on :${process.env.PORT || 4000}`));
