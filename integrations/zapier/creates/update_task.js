/** Changes the fields of a task (those given; the others stay). */
"use strict";
const { apiBase, taskFields } = require("../lib/shared");
const fields = require("../lib/fields");

async function perform(z, bundle) {
  const base = apiBase(bundle.authData.url);
  const { taskId, ...rest } = bundle.inputData;
  await z.request({ method: "PATCH", url: `${base}/tasks/${taskId}`, body: taskFields(rest) });
  return (await z.request({ url: `${base}/tasks/${taskId}` })).data;
}

module.exports = {
  key: "update_task",
  noun: "Task",
  display: { label: "Update Task", description: "Changes a task's title, dates, priority, owner or other fields." },
  operation: {
    inputFields: [
      { key: "taskId", label: "Task ID", required: true, helpText: "The task's ID, e.g. from a trigger or Find Task." },
      { key: "title", label: "Title" },
      { key: "status", label: "Status", choices: { backlog: "Backlog", ready: "Ready", started: "Started", ongoing: "Ongoing", blocked: "Blocked", done: "Done", abandoned: "Abandoned" } },
      ...fields.taskFields,
    ],
    perform,
    sample: fields.taskSample,
  },
};
