/** Finds tasks by words, field values or number (TP-123), as the app's search does. */
"use strict";
const { apiBase, taskFields } = require("../lib/shared");
const { taskSample } = require("../lib/fields");

module.exports = {
  key: "find_task",
  noun: "Task",
  display: { label: "Find Task", description: "Finds a task by words, field values or its number (TP-123)." },
  operation: {
    inputFields: [
      { key: "q", label: "Search", required: true, helpText: "Words, field values, or a task number (TP-123)." },
      { key: "status", label: "Status", choices: { open: "Open", done: "Done" } },
    ],
    perform: async (z, bundle) =>
      (await z.request({ url: `${apiBase(bundle.authData.url)}/search`, params: taskFields({ q: bundle.inputData.q, status: bundle.inputData.status }) })).data,
    sample: taskSample,
  },
};
