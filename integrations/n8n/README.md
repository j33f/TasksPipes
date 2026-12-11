# n8n-nodes-taskspipes

[n8n](https://n8n.io) nodes for [TasksPipes](https://taskspipes.com), the task manager in pipes.

- **TasksPipes**: create, update, move and comment tasks; search them; get your tasks to do; get a pipe (its columns
  and tasks), a space (its pipes and members) or a space's overview.
- **TasksPipes Trigger**: start a workflow when tasks of a pipe are created, moved, given an owner, commented or done,
  or when a sprint starts or closes. Activating the workflow makes the pipe's webhook; deactivating it deletes it.
  Every delivery's signature is checked, and a wrong one is refused.

## Install

In n8n: *Settings › Community nodes › Install*, then `n8n-nodes-taskspipes`.

## Credentials

- **Address of TasksPipes**: your instance, e.g. `https://tasks.example.com`.
- **Access token**: in TasksPipes, *Settings › Access tokens*, a token with the **read and write** scope (a read
  token only reads: no task created, no trigger). It acts with your rights: the trigger needs you to be a member of the
  pipe's space. Confidential and team-only pipes have no webhooks, so no trigger.

The instance must be able to reach n8n's webhook address over https (`WEBHOOK_ALLOW_PRIVATE` on the TasksPipes
server for an n8n on an internal network).

## Columns, owners, task types

Columns and task types are given by their ID: *Get Pipe* lists them. Owners are people's IDs: *Get Space* lists the
members. In expressions, the trigger's output gives `task.id`, `task.key` (TP-123), `task.column`, `pipe.id`…

## Development

```sh
npm ci
npm test   # builds into dist/ and runs the tests
```

Publishing (maintainers): `npm publish` from this folder, after bumping `version` here.

## License

BUSL-1.1, as TasksPipes.
