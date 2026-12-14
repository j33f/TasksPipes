/** Creates a task in a pipe; gives it back as the API shows it. */
"use strict";
const { apiBase, taskFields } = require("../lib/shared");
const fields = require("../lib/fields");

async function perform(z, bundle) {
  const base = apiBase(bundle.authData.url);
  const { pipeId, title, ...rest } = bundle.inputData;
  const { id } = (await z.request({ method: "POST", url: `${base}/tasks`, body: { title, pipeId, ...taskFields(rest) } })).data;
  return (await z.request({ url: `${base}/tasks/${id}` })).data;
}

module.exports = {
  key: "create_task",
  noun: "Task",
  display: { label: "Create Task", description: "Creates a task in a pipe." },
  operation: {
    inputFields: [fields.pipe(), { key: "title", label: "Title", required: true }, ...fields.taskFields],
    perform,
    sample: fields.taskSample,
  },
};
