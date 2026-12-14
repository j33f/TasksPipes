/**
 * TasksPipes for Zapier: an instant trigger on a pipe's events (signed webhooks), a trigger on one's tasks to do,
 * actions to create, update, move and comment tasks, and a search. Published by the TasksPipes maintainers with the
 * Zapier Platform CLI (`zapier push`): see README.md.
 */
"use strict";
const { version } = require("./package.json");
const { version: platformVersion } = require("zapier-platform-core");
const authentication = require("./authentication");

const pipeList = require("./triggers/pipe_list");
const pipeEvent = require("./triggers/pipe_event");
const myTask = require("./triggers/my_task");
const createTask = require("./creates/create_task");
const updateTask = require("./creates/update_task");
const moveTask = require("./creates/move_task");
const addComment = require("./creates/add_comment");
const findTask = require("./searches/find_task");

/** Every request: the token, and JSON. */
const addAuth = (request, z, bundle) => {
  request.headers = { ...request.headers, Authorization: `Bearer ${bundle.authData.token}`, Accept: "application/json" };
  return request;
};

/** TasksPipes's error messages, as Zapier shows them. */
const explainErrors = (response, z) => {
  if (response.skipThrowForStatus) return response;
  if (response.status === 401) throw new z.errors.RefreshAuthError("The access token is wrong, expired or revoked: reconnect TasksPipes.");
  if (response.status >= 400) {
    let message = `TasksPipes answered ${response.status}`;
    try {
      message = JSON.parse(response.content).error || message;
    } catch {
      /* not JSON */
    }
    throw new z.errors.Error(message, "ApiError", response.status);
  }
  return response;
};

module.exports = {
  version,
  platformVersion,
  authentication,
  beforeRequest: [addAuth],
  afterResponse: [explainErrors],
  triggers: { [pipeList.key]: pipeList, [pipeEvent.key]: pipeEvent, [myTask.key]: myTask },
  creates: { [createTask.key]: createTask, [updateTask.key]: updateTask, [moveTask.key]: moveTask, [addComment.key]: addComment },
  searches: { [findTask.key]: findTask },
};
