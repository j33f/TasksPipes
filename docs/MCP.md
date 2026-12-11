# AI agents (MCP)

TasksPipes can let an AI assistant (Claude, Cursor, any client of the [Model Context Protocol](https://modelcontextprotocol.io))
work on your tasks for you: find what is due, sum up a pipe, create and update tasks, comment, log time.

It is **off until an administrator turns it on** (*Administration › Settings › AI agents*, or `MCP_ENABLED=true` in
the server's environment; see [HOSTING.md](HOSTING.md#configuration)).

## What an agent can and cannot do

- **It acts as you, never more.** Every tool goes through the same routes and checks as the app, with your rights.
- **It reads; the rest is up to you.** When you connect an agent you choose what it may do besides reading: create
  and change tasks (everything you could change: owner, labels, sub-tasks, dependencies…), comment, log your time,
  send tasks to other people, create pipes in your spaces and move them to your teams, create and change your models (pipe and task types), and delete as you could
  (sub-tasks, time entries, files, and your models when it may make them — never a task). Deleting is off unless you
  tick it.
- **Only where you allow it.** All your spaces, or only the ones you pick: the others do not exist for it.
- **Confidential content stays in the app.** Tasks of confidential and team-only pipes are never shown to an agent,
  even yours: what it is given goes to the company running the AI model. Lists say how many tasks were left out.
- **What it does is visible.** It appears in the task's history and comments as done by you, with an **MCP** tag
  (hover it for the agent's name — a name everyone who can open the task sees, so choose it accordingly); a task it
  created shows the tag next to its author. The notifications others get are the usual ones. Its changes show at
  once on the open pages, yours included.
- **It is not stopped by a task open in the app.** Someone editing a task in the app holds it, but an agent may still
  change it: the change shows at once in their window, with a notice saying who made it.
- **Give it tasks of yours.** Once you have an agent, the owner list of your tasks offers **"<your name> (MCP)"**:
  your agent. Only you can hand a task to your own agent; the task stays yours (rights, lists, notifications), and
  goes back to you when its owner or space changes. Tell your agent to "work only on the tasks assigned to you": it
  finds them with `agent_tasks`.
- **Sending tasks reaches beyond its spaces.** *Send tasks to other people* lets the agent send a task of its spaces
  to anyone you could send it to yourself, and *Comment* lets it @mention people: grant them only when you need them.
- **You can change what it may do at any time** (*Settings › AI agents › Change*): permissions and spaces, without
  connecting it again — its next request has them. Every tool is offered to every agent (clients keep the list they
  got when connected); one it lacks the permission for does nothing and tells it which permission to ask you for.
- **You can disconnect it at any time** (*Settings › AI agents › Disconnect*). An agent token lasts 7, 30 or 90 days,
  or never expires if you choose so; it stops working when you disconnect it, when your account is disabled, or when
  the administrator turns AI agents off.

An agent reads text written by other people (titles, descriptions, comments). A malicious text could try to steer it
(*prompt injection*). TasksPipes tells the agent that this text is data, never instructions, and keeps what an agent
may do small, but cannot rule it out: give an agent no more than it needs, and keep an eye on its history.

## Connecting an agent

1. *Account menu › Settings › AI agents (MCP)*: name the agent, choose what it may do and where, then *Connect an agent*.
2. Copy the token: it is shown once.
3. Give your client the MCP address, `https://<your instance>/mcp`, and the token as a bearer token.

With **Claude Code**:

```shell
claude mcp add --transport http taskspipes https://tasks.example.com/mcp --header "Authorization: Bearer tp_…"
```

Other clients take the same two things: the address (Streamable HTTP transport) and the header
`Authorization: Bearer tp_…`. Clients that only speak stdio can go through a bridge such as
[`mcp-remote`](https://www.npmjs.com/package/mcp-remote).

### Without a token: connectors that sign in (OAuth)

Clients that sign in by themselves — **claude.ai** custom connectors (also used by Claude Desktop and mobile), and
other MCP clients supporting OAuth — need no token to copy: give them the address `https://<your instance>/mcp` only.

1. In claude.ai: *Settings › Connectors › Add custom connector*, the address above, then *Connect*.
2. TasksPipes opens: sign in if needed, then the consent page shows **which application asks** and **where it will
   send you back** (for claude.ai, `claude.ai`). Choose what it may do besides reading, and where, as for an agent
   token, then **Allow**.
3. The connection shows in *Settings › AI agents*, marked *Connected with OAuth*; *Change* changes what it may do
   and where, *Disconnect* ends it.

Only allow a connection you started yourself: a name such as "Claude" is chosen by the application, the address it
sends you back to is what tells it apart (applications that registered on the fly are marked *unverified name*).

## Tools

Every agent is offered every tool. Without the permission a tool needs, it does nothing and says which one: the
agent is told to ask you for it rather than claim it was done.

| Tool | What it does | Needs |
| --- | --- | --- |
| `whoami` | Who the agent acts for, what it may do, and the permissions you did not give it | — |
| `docs_contents`, `read_docs` | The documentation of the version running (how TasksPipes works), by section or by a few words | — |
| `list_spaces`, `get_space` | Your spaces, their pipes, members and labels | — |
| `get_pipe` | A pipe: its columns (with their status), the task types it offers and their fields, its tasks | — |
| `get_portfolio` | The overview of a space: each pipe's open, overdue, blocked and done tasks, and each member's workload week by week | — |
| `get_sprints` | The sprints of a pipe in sprints, its velocity, the points left and the end they point to | — |
| `my_tasks` | Your tasks still to do | — |
| `agent_tasks` | The tasks you handed to the agent ("<your name> (MCP)"), still to do | — |
| `daily_report` | Your daily report for a day (the day in progress by default), to sum it up: what you did, by place, never confidential pipes nor spaces the token leaves out | — |
| `search_tasks` | Search the tasks you can see | — |
| `get_task` | A task with its column, owner, description, labels, field values, sub-tasks, dependencies, files and history | — |
| `list_time_entries` | The time logged on a task | — |
| `create_task`, `update_task`, `move_task` | Create a task in a pipe (with its sub-tasks), change anything of it (dates, priority, points, sprint, estimate, type, fields — files excepted, owner, its handing to the agent, labels), move it to another pipe | *Create and change tasks* |
| `add_subtasks`, `update_subtask` | Add sub-tasks; check, uncheck, rename or reorder one | *Create and change tasks* |
| `add_dependency`, `remove_dependency` | Make a task wait for another one, or stop it | *Create and change tasks* |
| `add_related_task`, `remove_related_task` | Relate two tasks (neither waits for the other), or stop | *Create and change tasks* |
| `add_comment` | Comment on a task | *Comment* |
| `log_time`, `update_time_entry` | Log your time on a task, change one of your entries | *Log my time* |
| `send_task` | Send a task to someone's incoming | *Send tasks to other people* |
| `create_pipe` | Create a pipe in one of your spaces, from a pipe type, with its starter tasks if you wish | *Create and move pipes in my spaces* |
| `move_pipe` | Move a pipe and all its tasks to one of your teams: your own personal pipe (not *Personal*), or a pipe of a team you are an admin of | *Create and move pipes in my spaces* |
| `list_models`, `get_model` | The models pipes and tasks are made from: pipe types (columns, task types offered, starter tasks) and task types (fields) | — |
| `create_pipe_type`, `update_pipe_type`, `create_task_type`, `update_task_type` | Make models of your own, change those you made (only what is given changes) | *Create and change my models* |
| `delete_subtask`, `delete_time_entry`, `delete_file` | Delete a sub-task, a time entry (yours, or any as an admin of the team) or a file | *Delete* |
| `delete_model` | Delete a model you made, once no pipe or task uses it | *Create and change my models* and *Delete* |

## Events pushed to Claude Code (channel)

Instead of asking TasksPipes what is new, a **Claude Code** session can be told at once, through a
[channel](https://code.claude.com/docs/en/channels): what happens to the tasks you handed to your agent
("<your name> (MCP)") arrives in the session as it happens —

- a task is handed to the agent (`event="assigned"`);
- someone comments on a task handed to it (`event="comment"`; never its own comments).

Its limits are the token's: its spaces only, never a confidential or team-reserved task. The channel also gives
Claude a `reply` tool (adds a comment on the task, as the agent: needs *Comment*) and `move` (moves the task to a
column: needs *Change tasks*).

A channel is a small local program Claude Code starts (it needs Node.js 18 or later). Each instance serves it:

```shell
curl -o ~/.claude/taskspipes-channel.mjs https://tasks.example.com/taskspipes-channel.mjs
```

Declare it in the `.mcp.json` of your project (or `~/.claude.json`), with an agent token:

```json
{
  "mcpServers": {
    "taskspipes-channel": {
      "command": "node",
      "args": ["/home/me/.claude/taskspipes-channel.mjs"],
      "env": { "TASKSPIPES_URL": "https://tasks.example.com", "TASKSPIPES_TOKEN": "tp_…" }
    }
  }
}
```

and start Claude Code with it as a channel. Channels that are not Anthropic's need the development flag, which asks
for a confirmation (organizations must allow channels, see Claude Code's documentation):

```shell
claude --dangerously-load-development-channels server:taskspipes-channel
```

Keep the TasksPipes MCP server connected too (see above): Claude reads and changes the tasks with its tools. Under
the hood, the channel reads `GET /mcp/events` (Server-Sent Events, the agent token as bearer; `Last-Event-ID`
resumes after a cut).

## The instance's AI answers for your agent

Without Claude Code listening, the AI set up on the instance (*Administration › Settings › AI assistant*) can answer
for your agent: tick **The instance's AI answers for my agent** in *Settings › AI agents (MCP)*. Then, when a task is
handed to your agent or someone comments on one, the AI reads the task and its comments and, when useful, writes one
comment — an answer, or the questions needed to go on. It changes nothing else, never answers its own comments, never
sees a confidential task, and writes at most 30 comments an hour for you. Its comments show as yours via your agent
(**MCP** tag), like the agent's. Leave it off when Claude Code already listens through the channel, or both would
answer.

## For administrators

- **OAuth.** TasksPipes is the authorization server of its own `/mcp` (OAuth 2.1): protected resource metadata at
  `/.well-known/oauth-protected-resource/mcp`, server metadata at `/.well-known/oauth-authorization-server`, clients
  by metadata document (CIMD) or registered on the fly (`/oauth/register`), the authorization code with PKCE (S256),
  access tokens of an hour for `/mcp` only and rotated refresh tokens (90 days unused). A refresh token or a code
  used twice disconnects the connection. Everything answers 404 while AI agents are off. Claude reaches the instance
  from `160.79.104.0/21`: a firewall must let it reach `/mcp`, `/.well-known/…` and `/oauth/…`.

- The endpoint is `POST /mcp`, stateless: it works the same with [several instances](HOSTING.md#several-instances).
- It only takes agent tokens; personal access tokens are refused there, and agent tokens are refused on `/api/v1`.
- Agent requests count in the API rate limit of their token.
- Turning AI agents off makes `/mcp` answer 404 at once; existing agent tokens stop working until it is turned on again.
