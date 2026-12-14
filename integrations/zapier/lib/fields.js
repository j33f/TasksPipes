/** Input fields shared by the actions, and the pipe chooser (the hidden "pipe_list" trigger). */
"use strict";

const pipe = (more = {}) => ({ key: "pipeId", label: "Pipe", required: true, dynamic: "pipe_list.id.name", ...more });

const taskFields = [
  { key: "description", label: "Description", type: "text" },
  { key: "stage", label: "Column", helpText: "A column ID of the pipe; its first column when empty." },
  { key: "startDate", label: "Start date", type: "datetime" },
  { key: "dueDate", label: "Due date", type: "datetime" },
  { key: "priority", label: "Priority", choices: { 1: "Urgent", 2: "High", 3: "Medium", 4: "Low" } },
  { key: "points", label: "Points", type: "integer", helpText: "0 1 2 3 5 8 13 21 40 100 (Sprint pipes)." },
  { key: "estimateMinutes", label: "Estimate (minutes)", type: "integer" },
  { key: "assigneeId", label: "Owner ID", helpText: "A member of the team space." },
  { key: "taskType", label: "Task type", helpText: "One the pipe offers." },
];

/** A task as the API gives it: what the Zap editor shows before a real one comes. */
const taskSample = {
  id: "01a2742a-5e5b-7ca3-8fee-a8e5998b4568", number: 123, key: "TP-123", title: "Prepare the quarterly report",
  description: "", status: "backlog", stage: "todo", pipeId: "01a1473a-7761-70f2-83d7-4e0a56278df5", dueDate: "2027-01-15",
  priority: 2, url: "https://tasks.example.com/pipes/01a1473a-7761-70f2-83d7-4e0a56278df5?task=01a2742a-5e5b-7ca3-8fee-a8e5998b4568",
};

module.exports = { pipe, taskFields, taskSample };
