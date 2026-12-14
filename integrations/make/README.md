# TasksPipes for Make

A [Make](https://www.make.com) custom app for [TasksPipes](https://taskspipes.com), the task manager in pipes, in
Make's local development format (`makecomapp.json` and its code files).

- **Watch Pipe Events** (instant): a task of a pipe is created, moved, given an owner, commented or done, or a sprint
  starts or closes. Creating the scenario's webhook makes the pipe's webhook; deleting it deletes it. The ping sent to
  try the address is left out.
- **Watch My Tasks to Do**: a task appears among your tasks to do (polling, by ID).
- **Create a Task**, **Update a Task**, **Move a Task**, **Add a Comment**, **Get a Task**, **Search Tasks**.

A pipe is chosen from a list (every pipe in use of your spaces).

## Connection

- **TasksPipes address**: your instance, e.g. `https://tasks.example.com`.
- **Access token**: in TasksPipes, *Settings › Access tokens*, a token with the **read and write** scope. It acts with
  your rights. Confidential and team-only pipes have no webhooks, so no trigger.

Make's webhook addresses are secret and unguessable; the module does not check the deliveries' signature
(`X-TasksPipes-Signature`), which Make's custom apps cannot compute on the raw body. Scenarios that need it can use
the n8n node or Zapier app, which do.

## Files

| File | In Make's app editor |
| --- | --- |
| `general/base.iml.json` | Base |
| `connections/taskspipes/*` | Connections › TasksPipes (Communication, Parameters) |
| `webhooks/pipeEvent/*` | Webhooks › Pipe events (Communication, Parameters, Attach, Detach) |
| `modules/<name>/*` | Modules (Communication, Static and Mappable parameters, Interface, Samples, Scope; Epoch) |
| `rpcs/listPipes/*` | Remote procedures › List pipes |
| `general/groups.json` | Groups |

## Development

```sh
npm test   # every file exists and is JSON, components name what exists, every request is a route of the API
```

## Publishing (maintainers)

With the [Make Apps Editor](https://marketplace.visualstudio.com/items?itemName=Integromat.apps-sdk) extension for
VS Code: add an origin for your Make account (its API key stays outside the repository), then *Deploy to Make* from
`makecomapp.json`. Without it, create the app in Make (*Custom apps › Create a new app*, name `taskspipes`) and paste
each file into the tab the table above gives. Then test the modules in a scenario and ask Make to review the app to
make it public.

## License

BUSL-1.1, as TasksPipes.
