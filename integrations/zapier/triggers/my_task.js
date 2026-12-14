/** A polling trigger: a task newly among one's tasks to do (given to you, or added to your Personal pipe). */
"use strict";
const { apiBase } = require("../lib/shared");
const { taskSample } = require("../lib/fields");

module.exports = {
  key: "my_task",
  noun: "Task",
  display: { label: "New Task to Do", description: "Triggers when a task appears among your tasks to do (checked every few minutes)." },
  operation: {
    perform: async (z, bundle) => (await z.request({ url: `${apiBase(bundle.authData.url)}/me/tasks` })).data,
    sample: taskSample,
  },
};
