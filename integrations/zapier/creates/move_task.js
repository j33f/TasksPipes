/** Moves a task to another pipe (and column). */
"use strict";
const { apiBase, taskFields } = require("../lib/shared");
const fields = require("../lib/fields");

async function perform(z, bundle) {
  const base = apiBase(bundle.authData.url);
  const { taskId, pipeId, stage } = bundle.inputData;
  await z.request({ method: "POST", url: `${base}/tasks/${taskId}/move`, body: taskFields({ pipeId, stage }) });
  return (await z.request({ url: `${base}/tasks/${taskId}` })).data;
}

module.exports = {
  key: "move_task",
  noun: "Task",
  display: { label: "Move Task", description: "Moves a task to another pipe, in its first column or the one given." },
  operation: {
    inputFields: [
      { key: "taskId", label: "Task ID", required: true },
      fields.pipe({ label: "To pipe" }),
      { key: "stage", label: "Column", helpText: "A column ID of the target pipe; its first column when empty." },
    ],
    perform,
    sample: fields.taskSample,
  },
};
