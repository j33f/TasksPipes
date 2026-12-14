/** Every pipe of every space one can reach, still in use, as "Space › Pipe": the pipe chooser of the other steps. */
"use strict";
const { apiBase } = require("../lib/shared");

async function perform(z, bundle) {
  const base = apiBase(bundle.authData.url);
  const spaces = (await z.request({ url: `${base}/spaces` })).data;
  const out = [];
  for (const s of spaces) {
    const space = (await z.request({ url: `${base}/spaces/${s.id}` })).data;
    for (const p of space.pipes ?? []) if (!p.archived) out.push({ id: p.id, name: `${space.name} › ${p.name}` });
  }
  return out;
}

module.exports = {
  key: "pipe_list",
  noun: "Pipe",
  display: { label: "Pipes", description: "Lists the pipes, to choose one.", hidden: true },
  operation: { perform, sample: { id: "01a1473a-7761-70f2-83d7-4e0a56278df5", name: "Marketing › Campaigns" } },
};
