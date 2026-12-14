# TasksPipes for Zapier

A [Zapier](https://zapier.com) app for [TasksPipes](https://taskspipes.com), the task manager in pipes, built with
the Zapier Platform CLI.

- **Triggers**: *New Pipe Event*, instant: a task of a pipe is created, moved, given an owner, commented or done, or a
  sprint starts or closes. Turning the Zap on makes the pipe's webhook; turning it off deletes it. Every delivery's
  signature is checked against the webhook's secret, and a wrong or old one is dropped. *New Task to Do*: a task appears
  among your tasks to do (polling).
- **Actions**: *Create Task*, *Update Task*, *Move Task*, *Add Comment*.
- **Search**: *Find Task*, by words, field values or number (TP-123).

## Connection

- **TasksPipes address**: your instance, e.g. `https://tasks.example.com`.
- **Access token**: in TasksPipes, *Settings › Access tokens*, a token with the **read and write** scope. It acts with
  your rights: the trigger needs you to be a member of the pipe's space. Confidential and team-only pipes have no
  webhooks, so no trigger.

The instance must be reachable by Zapier over https, and Zapier's hook addresses (`hooks.zapier.com`) by the
instance.

## Columns, owners, task types

Columns and task types are given by their ID, owners by people's IDs (the API's `GET /pipes/{id}` and
`GET /spaces/{id}` list them). The trigger's output gives `task.id`, `task.key` (TP-123), `task.column`, `pipe.id`…

## Development

```sh
npm ci
npm test   # Zapier's schema validation, and every step run by Zapier's app tester against a faked TasksPipes
```

## Publishing (maintainers)

With the [Zapier Platform CLI](https://github.com/zapier/zapier-platform) (`npm install -g zapier-platform-cli`):

```sh
zapier login
zapier register "TasksPipes"   # once: creates the integration and .zapierapprc (not committed)
zapier push                    # uploads this version
zapier promote 1.0.0           # makes it the public version, once Zapier has reviewed it
```

Bump `version` in `package.json` before pushing a new version. Then fill in the integration's page in Zapier's
developer platform (logo, description, category) and submit it for publication.

## License

BUSL-1.1, as TasksPipes.
