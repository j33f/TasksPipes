/** Comments on a task. */
"use strict";
const { apiBase } = require("../lib/shared");

module.exports = {
  key: "add_comment",
  noun: "Comment",
  display: { label: "Add Comment", description: "Adds a comment to a task." },
  operation: {
    inputFields: [
      { key: "taskId", label: "Task ID", required: true },
      { key: "body", label: "Comment", type: "text", required: true },
    ],
    perform: async (z, bundle) =>
      (await z.request({ method: "POST", url: `${apiBase(bundle.authData.url)}/tasks/${bundle.inputData.taskId}/comments`, body: { body: bundle.inputData.body } })).data,
    sample: { id: "01a2742a-0000-7000-8000-000000000002", body: "Sent to the printer.", createdAt: "2027-01-10T09:30:00.000Z" },
  },
};
