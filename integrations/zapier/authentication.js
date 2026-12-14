/**
 * The connection: the address of the TasksPipes instance and an access token (Settings › Access tokens, with "Read and
 * write"), checked by asking who it is.
 */
"use strict";
const { apiBase } = require("./lib/shared");

module.exports = {
  type: "custom",
  fields: [
    { key: "url", label: "TasksPipes address", required: true, type: "string", helpText: "The address of your TasksPipes, e.g. `https://tasks.example.com`." },
    { key: "token", label: "Access token", required: true, type: "password", helpText: "Made in TasksPipes, *Settings › Access tokens*, with **Read and write** access." },
  ],
  test: async (z, bundle) => (await z.request({ url: `${apiBase(bundle.authData.url)}/me` })).data,
  connectionLabel: (z, bundle) => `${bundle.inputData.user?.name ?? ""} (${String(bundle.authData.url ?? "").replace(/^https?:\/\//, "").replace(/\/+$/, "")})`,
};
