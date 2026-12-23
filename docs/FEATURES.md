# Features

> This guide is also online at [doc.taskspipes.com](https://doc.taskspipes.com) (and the project at [taskspipes.com](https://taskspipes.com)).

TasksPipes was designed for an adult training centre, but fits other uses just as well:

- **Training centres** — the built-in types cover course design, admissions, session starts, exams, learner and
  disability follow-up, Qualiopi quality, funding and invoicing.
- **Business** — sales (quotes, negotiation, won / lost), prospecting, communication and admin pipes, with fields for
  clients, amounts and documents, and incoming buckets to pass work between people and teams.
- **Software teams** — UX research, UI design, product documentation, translation / i18n, R&D, software development
  and QA pipes, with user stories, bugs, experiments, mock-ups, translation batches, releases and test campaigns, and the
  [GitHub / GitLab integration](GIT-INTEGRATION.md).
- **Personal organisation** — a Personal pipe in every space, *My tasks* across all pipes, a GTD *Next action* view,
  a calendar view, sub-tasks and a calendar subscription with reminders, and [personal life](#pipe-types) pipes for the household,
  moving house, shared custody, home improvement, parties, job and house hunting, health care, paperwork and trips.

Other needs are covered by the [models](#models): design your own pipe and task types.

## People

Once TasksPipes is connected to Outline, everyone in the Outline workspace is there straight away, imported at the
first sign-in, then kept up to date every 10 minutes: a name, e-mail or avatar changed in Outline changes here, and an
account suspended or removed in Outline is disabled here — shown to nobody, signed out — until it is active in Outline
again. Colleagues who have not signed in to TasksPipes yet show greyed out: they get no task, join no team
and get no e-mail until they sign in once. **Invite** them from the sidebar or their page: they get an e-mail asking
them to sign in with their Outline account (on their Outline server), or, when the instance sends no e-mail, the
link to give them is copied.

When the instance is connected to its Outline server with OAuth, the sign-in page needs no address: "Continue with
Outline" signs you in on that server. Otherwise, or for an API key on another server, you type the address of your
Outline server; it is kept in your browser for next time, and you can add others and switch between them. Each server keeps its own people and teams: accounts of one server do not
see those of another.

You can also use TasksPipes [without Outline](#e-mail-accounts), and [invite people by e-mail](#invitations-and-connections):
once connected, you see each other in the app and can send each other tasks.

**Company sign-in (OpenID Connect)** — with a provider set up on the instance (Keycloak, Okta, Entra ID, Google
Workspace, Authentik…), the sign-in page offers *Continue with …*: authorization code with PKCE, the ID token checked
against the provider's keys. The first sign-in creates the account (no Outline features, like an e-mail account),
unless an e-mail account has the address and the provider vouches for it (`email_verified`): that account is then
linked and kept, with its tasks and teams. `OIDC_ALLOWED_DOMAINS` can limit the addresses. An account with a second
factor still asks for it. People signing in this way see others once connected (invitations), as e-mail accounts do.
Such an account is disabled by an administrator, not deleted from the app.

**Company sign-in (SAML 2.0)** — the same with a SAML identity provider (Okta, Entra ID, Google Workspace, ADFS,
Keycloak…), started from the sign-in page (*Continue with …*). Each answer must be signed by the provider's
certificate, be meant for this instance and for the sign-in this very browser started, and is accepted once. The
person is the provider's NameID (persistent or e-mail); the address it gives links an existing e-mail account.
`SAML_ALLOWED_DOMAINS` can limit the addresses.

**Provisioning (SCIM 2.0)** — the company's identity provider can manage accounts and teams at `/scim/v2`, with a
token set by an administrator: it **creates** people (e-mail accounts, no e-mail sent: they sign in with the company
sign-in, which finds their account by its address), changes their name, and **deactivates** them (sessions closed,
sign-in refused; tasks and history stay; active again lifts it, but never a disable made by an administrator).
Its **groups become teams**, whose members it sets; the first member is made admin when a team has none. A group
deleted there deletes its team when the team holds no task; otherwise the team stays, no longer managed.

## Spaces

Everyone has a **personal space**; the personal spaces of the people you can see are visible too. **Team spaces** are
created by picking their members. Governance is shared by promoting other members to *admin*; a team always keeps
at least one admin.

A team's **icon and colour** work as a pipe's: an icon (from the same choices) or an emoji, shown on the team's colour, or
the first letter of its name without one; the colour is one of Outline's palette or any other. Its admins change them
from the avatar at the top of the team's page, or in its settings.

**Overview** (a tab of a space's page, for its members): how each pipe is going and how much work each person holds.
- *Pipes*: for each pipe, its tasks still open, overdue, blocked, due within 7 days and done in the last 90 days, a
  progress bar, the points left and the next due date.
- *Workload*: for each member (busiest first, then the tasks with no owner), the open tasks overdue, due this week and
  each of the five next ones (shaded by how many), due later and with no due date, with their estimated time.
- The pipes counted are chosen by ticking them, remembered in the browser. Also over the API
  (`GET /api/v1/spaces/{id}/portfolio`) and for AI agents (`get_portfolio`, without confidential pipes).

## Pipes

Pipes are extended kanban boards with drag and drop. Each column belongs to a generic state — *Backlog, Ready to
start, Started, In progress, Blocked, Done, Dropped* — which the dashboard, due dates and archiving rely on.

**Dropping a task on a pipe of the sidebar** passes it on: to a pipe of the same space, it moves there (its first
column); to a pipe of another space, it is sent to that space's incoming once you confirm — its members are told,
and accept or refuse it. A confidential task cannot leave its space.

- **Personal** / **Team** (private): only the person, or the team's members, see the pipe.
- **Open** (public): everyone sees it; anyone can add tasks and comment, only the space's members move them forward.
- Every personal space has a **Personal** pipe for general tasks, which cannot be archived or deleted.
- **Work in progress limits**: a column of a pipe type can have a limit (in the designer); its header shows
  `tasks / limit` and turns red once the column holds more tasks. The limit only warns, it never blocks a move.
- **Swimlanes**: a board can show one row of columns per owner (team pipes) or per task type, remembered in the
  browser. Dropping a task in another lane gives it that lane's owner or type.
- **Archiving**: an archived pipe leaves the lists, pickers and "My tasks", and takes no new tasks. It can still be
  viewed and unarchived. A pipe can be archived once all its tasks are done or dropped.
- **Moving a pipe to a team**: drag a pipe of the sidebar onto a team (after confirming) to move it there with all its
  tasks — one's own personal pipes (not the *Personal* one), or a team's pipes for an admin of that team. Its tasks
  keep their history (the move is noted in each), sub-tasks, files, time and sprints; personal tasks get their holder
  as owner, owners who are not members of the team are unassigned, and labels become the team's labels of the same
  name (created when missing). A pipe goes to teams only, never to a personal space. Also over the API
  (`POST /api/v1/pipes/{id}/move`) and for AI agents (`move_pipe`).
- **Timeline**: every pipe's page has a **Timeline** view beside *Board* and *Agenda*: each task with dates is a bar
  from its start date to its due date (a single day when it has only one), with arrows to the tasks it waits for, in
  red when it starts before they end. Members drag a bar to move it, or its ends to change its dates; tasks with no
  date are counted under it. Pipes in sprints add their sprints to it ([see Sprints](#sprints)).
- **Linked documents**: a pipe holds links to its documents (specification, brief, mock-ups, repository…), shown
  under its description. Its members add them by choosing where the document lives, among the sources fitting the
  pipe type — GitHub, GitLab and Figma first for development, Figma, Miro and Canva for design, Outline, Google Docs,
  OneDrive / SharePoint, Dropbox, Notion, Confluence… — or any other address. **Outline** (when it is on, for
  Outline accounts) is searched like for tasks, and a document can be **created in an Outline collection** from the
  pipe: titled like it, with its description and a link back. Other sources take the document's address, whose
  source is recognised and shown with its icon. Up to 50 links per pipe; Outline documents are hidden while Outline
  is turned off.

### Pipe types

Each pipe has a type, with its own columns, task types and starter tasks. The built-in catalog
(`server/src/pipeTypes.ts`) is designed for adult training centres: general tasks, sales, prospecting,
communication, instructional design, documentation, trainers & schedule, learner follow-up, disability follow-up,
quality & Qualiopi, admin & finance, and processes (recruitment / admission, session start, exams / certification,
session end) that can fill their first column with starter tasks.

The *Software* group covers product teams: UX research, UI design, product documentation, translation / i18n,
R&D (hypotheses, experiments and prototypes), software development (with an *In review* column), **Sprint**
(software development in [sprints](#sprints)) and testing / QA. R&D, software development and Sprint pipes get the
weekly time report.

The *Personal life* group covers everyday life: chores in a flat share, as a couple or as a family (who does it,
room, frequency, points for the kids), moving house, shared custody (swaps agreed with the other parent), home
improvement (projects, quotes, supplies), party planning (guests and their answers), job search (one card per
offer), house hunting (listings and viewings), health care (appointments, treatments, refunds), paperwork & budget
(contracts and subscriptions with their renewal dates) and trips (bookings). Shared expenses can be tracked in the
household, custody, party and trip pipes. Shared custody, job search, house hunting, health care and paperwork
pipes are confidential.

- **Confidential** types (learner follow-up, and personal life types holding private data) are always private.
- **Team-only** types (disability follow-up) exist only in team spaces; their tasks cannot be sent or moved out of
  the team, and people who leave the team lose access to them, even as authors.

### Task types

Pipe types offer task types with their own fields: short and long text, number, amount, date, link, e-mail, phone,
choice list, multiple choices, checkbox, person, RNCP / RS qualification (linked to France Compétences), Outline
documents and files (50 MB max per file, stored in the database).

### Models

Anyone can design pipe types (columns and their state, offered task types, confidentiality, starter tasks, rules for
the AI assistant) and task types (fields, rules for the AI assistant, with a live preview), from scratch or from an existing model. A model starts **private** — seen and
used by its author only — and can be made **public**; it is filed in a category. Only its author can change it.
A type in use cannot be deleted, and the kind of a saved field cannot change.

Models can be **exported and imported as YAML files**, to share them between instances or keep them under version
control (see [model files](MODELS.md)).

Each person can **turn off** the pipe types they do not need (all but *General tasks*): they are no longer offered
when creating a pipe, and the task types offered only by turned-off pipe types are turned off too. Existing pipes of
those types keep working. This is a personal choice: others still see every type.

## Tasks

- **Right-click menu**: a right click on a task's card or row (or the keyboard's menu key) opens its menu: open it,
  change its column, priority or owner (one's own AI agent too), move it to another pipe of its space, or delete it.
  Members of its space see all of it; others only *Open the task*.
- **Deleting a task** (members of its space; from its right-click menu, or `DELETE /api/v1/tasks/:id`): for good,
  after a confirmation, with its history, comments, sub-tasks, files, logged time and dependencies. To keep a trace,
  move it to *Dropped* instead. AI agents never delete a task.
- **Owner**: a task in a personal space belongs to its holder; to hand it to someone, send it to their incoming. In a
  team space, the owner is chosen among the team's members.
- **Sub-tasks**: a checklist inside the task. Paste several lines to add several items, rename, reorder by drag and
  drop; progress shows on cards.
- **History**: every change is recorded with the state before and after — place, column, owner, due date, linked
  document, fields, files, checked items — and its comment. What an AI agent did shows an **MCP** tag next to the
  person's name. A deleted task takes its history with it (see *Deleting a task*): move it to *Dropped* to keep one.
- **GitHub / GitLab**: a pipe connected to repositories links the pull/merge requests and commits naming a task (its key,
  `TP-123`) and moves the task along: in progress for a draft, in review for an open request, done when merged. See
  [the integration guide](GIT-INTEGRATION.md).
- **Outline**: search documents or paste a URL, link and unlink, or create an Outline document from a task.
- **Markdown** in descriptions, comments and refusal reasons, with a preview.
- **Ctrl + Enter** (**⌘ + Enter** on a Mac) saves what is being edited, wherever there is a *Save* button: a
  description, a comment, a form, a setting.
- **@mentions** in comments, descriptions and refusal reasons — a new task's too: typing `@` suggests the people who
  can open the task (among those you see; for a new task, those who will open it where it is made), and the mention
  shows as a link to their space. The person mentioned is told at once in the app, and by e-mail if they are not in
  the app then; in a description, only people newly mentioned are told.
  Mentioning someone who cannot open the task tells them nothing.
- **Priority** of any task: *urgent*, *high*, *medium*, *low* or none, shown as a colored flag on cards and lists.
  (The *Priority* field of user stories became this priority: its values were copied once.)
- **Points** of any task, for its complexity: a value of the planning poker scale — 0, 1, 2, 3, 5, 8, 13, 21, 40,
  100 — or none. A card shows them in a small badge; once a task of a pipe has points, each column's header adds up
  those of the tasks shown, and the filters offer them. Set like the priority, kept in the history, copied to the next
  task of a series, exported, imported (rounded up to the scale: 4 gives 5), sent with webhooks and through MCP.
  (The *Points* field of user stories and technical tasks became these points: its values were copied once, rounded
  up; the *Points / reward* field of household chores stays a field.)
- **Labels** of a space (*a space's page › Labels*): a name, unique in the space, and a color. Members of the space
  create, rename, recolor and delete them; a task gets labels of its space only, and loses them when it is sent to
  another space (noted in its history). Priority and labels are set by those who edit the task's fields, recorded in
  its history, copied to the next task of a series, exported with the pipe and sent with webhooks.
- **Estimate and logged time**: a task's *Time* section holds its estimate (typed as `2h30`, `1.5` or `45min`) and
  the time logged by hand — who, which day (today or one of the last 90 days), how long, an optional note — with
  its total against the estimate (red once over), also shown on cards. Those who edit the task's fields set the
  estimate and log their own time; an entry is changed by its author, and deleted by its author or an admin of the
  task's team (noted in the history). Whoever sees the task sees its entries. The time computed per step stays
  beside it. Logged time counts in the **weekly report** (per person and per task, against estimates; durations
  only in the e-mail), the pipe export (in hours) and one's data export.
- **Filters**: a pipe filters its tasks by text, label, priority, points, owner and task type; *My tasks* by label and
  priority, and groups them by priority too; the search filters by label (by name, across spaces) and priority.
  A filter is offered only when it can sort something out: labels, priorities, points, owners or task types that some
  task has (several types), *Mine* once a task is yours, swimlanes once the pipe has owners or several types.
  The text filter has a broom on its right that clears it (Escape too). When the instance has an AI, **Smart filter**
  (or Ctrl/⌘ + Enter in the field) asks it which of the tasks on screen match what was typed by meaning (synonyms,
  subject, owner, urgency, labels…), and only those stay shown; typing again or the broom drops it. Tasks of
  confidential or team-only pipes are never sent to the AI (the button is not offered in such a pipe; in *My tasks*
  they are left out and the page says how many).
- **Dependencies**: a task can wait for other tasks (*Dependencies › Add a task it waits for*), from any space or
  pipe, among the tasks you can open; loops are refused. While one of them is not done (or dropped), the task shows
  *Blocked* on its card and in its page, which also lists the tasks it blocks. Moving a blocked task on (started,
  in progress, done) asks for confirmation and is noted in its history. Once the last one is finished, the task's
  owner and author are told, in the app at once and by e-mail if they are not in the app then. A linked task someone
  cannot open shows them only its title and owner, without a link; a confidential or team-only one shows as *Task not
  accessible*. Those who may edit the task can unlink any task it waits for, even one they cannot open.
- **Related tasks**: two tasks can also simply be linked, neither waiting for the other (*Dependencies › Add a
  related task*): the link shows on both tasks, under *Related to*, blocks nothing and tells no one. Those who may edit
  either task can remove it; the same rules as for dependencies apply to a related task one cannot open.
- **Repeat** — recurring tasks (a task in a pipe, for those who manage it): a new task is made on each date of a rule —
  - every *n* days;
  - every *n* weeks, on chosen days;
  - every *n* months, on a day of the month (the 31st falls on the last day of shorter months), on the first,
    second, third, fourth or last weekday (*the first Monday*, *the last Friday*), or on the last business day
    (Monday to Friday; public holidays are not known);
  - every *n* years, on the task's date (29 February on the 28th in other years);

  until an optional end date. **At fixed dates**, each task is made on its date or a chosen number of days ahead
  (up to 90), whatever happens to the previous one; dates missed while the instance was off are skipped but the
  latest. **Once the previous one is done**, the next is made as soon as it is done (or dropped), for the first date
  still to come. Each new task copies the latest one — title, description, type, fields, owner, linked document and
  sub-tasks (unchecked) — in the first column, due on its date, and is recorded like any creation (notifications,
  webhooks). The task shows the rule in words and the next dates; stopping the repetition keeps the tasks made. A
  series stops by itself when its pipe is archived.

## Sprints

Pipes whose type works in sprints — the built-in *Sprint* type, or a model with *Work in sprints* checked in the
designer — plan their tasks in sprints of a few weeks.

- **Settings** (*Edit the pipe › Sprints*): the length of a sprint (1 to 4 weeks), the day it starts, the days
  worked, and the velocity: learned from the last sprints, or set by hand (points per sprint, also used until
  enough sprints are closed).
- **A sprint** has a name (*Sprint 1*, *Sprint 2*… by default), a goal and dates: a new one follows the last one,
  or starts on the next start day. It is *planned*, then *under way* — one at a time per pipe: starting it commits
  the points of its tasks — then *closed*. Closing it keeps the points done and a short report (committed, done,
  carried over, dropped); its unfinished tasks go to the next sprint (made if there is none) or back to the backlog.
  Only a planned sprint can be deleted (its tasks go back to the backlog). A closed sprint can be marked
  *exceptional* (holidays, an incident…), to leave it out of the learned velocity.
- **The board** shows the sprint under way by default, under a banner: its dates, goal, day of work, points done
  out of planned, against the velocity, and the tasks still without points. A selector shows another sprint, all of
  them, or the backlog (tasks in no sprint). A task added while a sprint is shown goes in it.
- **Planning** (a view beside *Board* and *Agenda*): the backlog beside the sprints still open, with their points
  against the velocity. Tasks go from one to another by drag and drop or with their *Sprint* menu (on a phone too),
  and their points are set there. A task's page also offers its sprint.
- **Velocity**: set by hand, or learned from the last 6 closed sprints, as points done per week (sprints of other
  lengths compare): the sprints marked exceptional are left out, and so are outliers (a modified z-score above 3.5:
  0.6745 × distance to the median ÷ median absolute deviation); the velocity is the mean of the values left that
  are not above their median — a cautious figure — times the length of a sprint. Until 3 sprints count, the velocity
  typed in the settings is used. The planning shows it with where it comes from; *Progress of the work* shows how it
  was learned, sprint by sprint.
- **Burndown** of a sprint (*Burndown* on its banner): the points still to do at the end of each working day, against
  the ideal line, and the points of all its tasks (*scope*, which rises when tasks are added during the sprint); a day
  shows its figures on hover, and all the figures are in a table below. It is read from the tasks' history (their
  sprint, points and status at each moment), so it is right even when opened later.
- **Report** of a closed sprint (*Report* on its banner): points committed, done, carried over and added during the
  sprint, its burndown as it ended, what was done per person and per task type, and the velocity it leads to. It is
  frozen when the sprint closes. With *E-mail the report of each closed sprint* in the settings, the space's members
  get it by e-mail (in their language), without the chart. It can also be published to Outline (see
  [In Outline](#time-and-reports)).
- **Progress of the work** (in the planning): at the start, then at the end of each sprint, the points of the pipe
  done and still to do; the points left, the tasks still without points, and the expected end: the sprint under way
  finishes its own tasks, the rest takes whole sprints at the velocity.
- **Timeline** (a view beside *Planning*), with the same sprint selector as the board: all the sprints — a band each,
  their tasks below, the closed ones folded — one sprint, or the backlog. A task is a bar from its **start date**
  (set on its page, by those who move tasks forward; never after its due date) to its due date; a missing date comes
  from its sprint, and the bar is then dashed. Releases are milestones, with a line down the timeline. Arrows join a
  task to the tasks of the pipe it waits for, in red when it starts before they end. Days off are shaded, today is
  marked, a bar shows its dates, column, points and owner on hover. Members drag a bar to move it, or its ends to
  change its dates (on a phone, the timeline is read only: dates are set on the task's page). Tasks with no date and
  no sprint are counted under it. The start date is also in the task's history, the export and import, webhooks and
  MCP.
- Each change of sprint is kept in the task's history; a task moved to another pipe or sent leaves its sprint
  (noted too).

### Planning Poker

In team pipes only — on by default in *Sprint* pipes (and in model types with *Planning Poker on by default*), turned
on or off per pipe in its settings — the members of the team estimate tasks together.

- **A session** is opened from the planning (*Planning Poker*) with the tasks to estimate, those without points
  chosen first; whoever opens it leads it. One session at a time per pipe: the others see a banner to join it.
- **For the task under estimation**, everyone picks a card — 0, 1, 2, 3, 5, 8, 13, 21, 40, 100, *?* or ☕ — and can
  change it until the cards are shown. The others only see *who* picked one: **no one's card leaves the server
  before**. Those at the table are shown (their page says so every few seconds); those away are faded.
- **The one who leads** shows the cards — with their spread, median, and a suggestion (the median rounded up to the
  scale), or *Everyone agrees* — starts another round if needed, then sets the points: they go on the task, noted
  in its history *(Planning Poker)*, and the next task not yet estimated comes. They can also pick the task to
  estimate. Anyone of the team can take the lead (if the one leading left) or close the session.
- Every page at the table follows at once through the live connection.
- The members of the pipe's space plan sprints and put tasks in them; whoever sees the pipe sees its sprints.

## Time and reports

- **Time per step**: each task shows how long it spent in each column (and in incoming buckets), the step it is in
  and for how long, its lead time (creation to done) and the time it was worked on (first start to done). It is
  computed from the history, so it covers tasks created before the feature too; times are calendar times.
- **Daily activity report** (*Reports* on a pipe, or in its menu): for a day, from the day before at the report hour
  to that day at the report hour — tasks new in the pipe, started, done, blocked, dropped, and those still in
  progress or blocked at the end. Any day can be shown.
- **My daily report** (the *My daily report* button of *My dashboard* and *My tasks*, or *Settings* › *My daily report*, *See my report*): what one did oneself during a day, across
  every pipe, grouped by team (or personal space) then by pipe — tasks created or accepted, started, done, blocked,
  dropped, and those one worked on still in progress or blocked at the end. What one's **AI agent** did over MCP is
  marked **via AI**, and the counts tell both apart. Each person chooses where it goes, every day at the report hour
  when they did something: **by e-mail**, and/or **to an address of theirs** — signed JSON (event `report.daily`,
  same headers and HMAC-SHA256 signature as a pipe's webhooks, with its own secret) or a message for a Slack,
  Mattermost, Microsoft Teams or Discord channel, with the same protections as webhooks (https, no internal
  address). *See my report* opens on the day in progress; **Sum up my day** (once an administrator has connected an
  AI) asks the AI for a short bulleted summary by pipe, on demand, never with confidential pipes — without one, one's AI agent
  can do it over MCP (`daily_report`). With an AI, the report sent by e-mail or to an address opens with that summary
  (`summary` in the JSON), then lists the tasks; *Test* sends that report at once and the settings show how the last sending went. Confidential
  pipes stay in the app: an address only gets how many of their tasks moved.
  It can also be **published in Outline**, with one's own Outline account (connected with OAuth, or an API key), in a
  collection or under a document, filed by year then quarter (`2026 › Q4`): **one document per person and day**
  (`2026-12-11-jeff-vial`), or **one document per day shared** by those who publish there (`2026-12-11`, headed
  *Activity report of 11 December 2026*, each person's report a section under their name, written below the
  others'). With an AI on the instance, each section opens with the summary. Confidential pipes are left out of it
  altogether. When Outline refuses the account, publishing stops and the person is told by e-mail.
- **Weekly time report** (development pipes): over a week ending on Friday at the report hour, the time tasks spent
  in progress and blocked, per task type, the tasks done, and the tasks that took the most time.
- **By e-mail**: members of a pipe's space can have its daily report sent to them every day at the report hour, and
  for development pipes the weekly time report every Friday. Each member gets it in their language; a day without
  any activity sends nothing.
- **In Outline**: the daily activity of a day, the weekly time report and the report of a closed sprint can be
  **published to Outline** as a document (headings, task lists linking back to TasksPipes, tables for the sprint), under a parent document — the
  one the pipe publishes under, or any document picked. This is done with one's own Outline account (*Publish to
  Outline* in the report). A pipe can also **publish by itself** (*Reports* › *In Outline*, for its space's
  members): the daily activity every day at the report hour (days with activity only), for development pipes the
  weekly time report every Friday — under its own document when one is chosen, else under the parent — and, for
  pipes in sprints, each sprint's report when it closes. It needs a parent document and an Outline account:
  **Connect with Outline** (when the instance is connected to Outline with OAuth: Outline asks you to authorize
  TasksPipes, and the connection is kept for this pipe, renewed by itself, independent of your sessions), or an
  **Outline API key** (Outline › Settings › API). Either is stored encrypted and never shown again; reports are
  published as that account, in the language of the member who set it up. A connection revoked in Outline stops
  publishing like a refused key. Other members can turn the reports on or off, but publishing under other documents takes
  their own key. The key stops publishing when the member who gave it leaves the space or their account is closed;
  the settings say so, and another member's key starts it again. When Outline cannot be reached or fails on its side, the pipe is tried again every 10 minutes until
  midnight, without publishing the same report twice. If Outline refuses the key, publishing stops, the settings say
  why, and the member who gave the key is told by e-mail once; a new key starts it again.

The report hour (18:00 by default) and time zone are set by the instance (`REPORT_HOUR`, `TIMEZONE`).

## Export and import

**Export and import** on a pipe's page:

- **Export** — every task of the pipe as **CSV** (key, title, description, column, owner, start date, due date, task type,
  sub-tasks, one column per field of its task types, priority, points, labels, author, dates; semicolons in French for spreadsheets) or as
  **JSON** (the fields' values as stored, with their labels). Anyone who sees the pipe can export it. A cell that a
  spreadsheet would run as a formula (`=`, `+`, `-`, `@`) is written as text.
- **Import** (members of the space, pipes not archived) — a **CSV** file, its separator guessed (comma, semicolon or
  tab): each column of the file is matched to a task property or a field, suggested from its header (in English or
  French, and the usual words of other tools: *Name*, *List*, *Due*, *Checklist*, *Story points*…), or ignored. Values that match no
  column of the pipe (a state from another tool) are placed by hand. Owners are found by name or e-mail among the
  space's members, dates are read as `2026-03-09` or `09/03/2026`, choices without minding case or accents,
  sub-tasks one per line (`[x]` for done ones). An exported file imports back as is.
- **Trello** — a board exported as JSON (*Menu › Print, export and share › Export as JSON*): open cards of open
  lists, with their description, due date, checklists as sub-tasks and comments (written under your name, with their
  author and date). Lists are placed in columns like the values above.
- A **preview** shows how columns map, the first tasks and every line to correct. Nothing is imported while a line is
  wrong; then all lines are created at once, in one transaction (up to 2,000), recorded in their history, without
  e-mail notifications.

### Migrate from another tool

**Migrate from…** on a space's page (members of the space) brings whole projects from another tool, in several
pipes at once:

- **Sources** — a **Trello** board exported as JSON, or Trello's API (an API key and a token); **Jira**, **Asana**, **monday.com**, **ClickUp**, **Notion**, **Linear**, **Todoist**, **Wrike** and **Microsoft Planner** (below); a **CSV** file or an
  **Excel workbook** (`.xlsx`, each sheet a project) whose first line names the columns. The token is sent with each
  step that needs it and used for that migration only: it is never saved nor written in the logs, and only the tool's
  own addresses are called (HTTPS).
- **Where things go** — each project goes to a new pipe or to an existing one. A new pipe either **copies the tool's
  columns and fields** (a private model of yours, made for it) or uses one of the models you may use; then each status
  of the tool is matched to a column and each field to a field of the task type, to the description or to nothing.
  People are matched to the space's members by e-mail, then by name; a task whose owner has no match waits without
  owner, the name noted in its description.
- **What comes along** — title, description, status, owner, start and due dates, priority, points, labels, checklists
  as sub-tasks, the tool's fields, comments (with their author and date) and attachments: through the API, files the
  tool stores are copied when the task type has a file field, within the instance's size limit; otherwise they are
  listed as links.
- **In the background** — up to 50,000 tasks, one at a time, with a progress bar; the window can be closed. A
  migration stopped, interrupted (server restart) or failed can be resumed, and its report lists the tasks not
  imported. Every task remembers where it came from: migrating the same project again only adds what is new, and
  proposes the pipe it went to the first time. Finished migrations are forgotten after 30 days.

#### From Jira

- **Jira Cloud** — the site's address (`example.atlassian.net`), the account's e-mail and an API token *without scopes*
  (*id.atlassian.com › Security › API tokens*). **Jira Data Center** — its address (https) and a personal access token;
  a server on the internal network is refused unless the administrator allows it (`MIGRATION_ALLOW_PRIVATE`). An optional
  **JQL query** keeps only some of the chosen projects' issues.
- **CSV export** (*Export › CSV (all fields)*), in the account's language. Jira exports 1,000 issues at a time: import
  the files one after the other. A sub-task whose parent is in another file becomes a task.
- **Issue types** become task types: one each in the copied model, or matched to those of the model chosen. Statuses
  become columns, in the order of the workflow's families (to do, in progress, done).
- **Story points** are rounded up to the scale of points, original estimates become estimates. **Sprints** (by the
  connection only: the export does not date them, their name becomes a field) are made in the pipe when it works in
  sprints, as the copied model does; closed ones count for the velocity, without a day-by-day burndown.
- **Sub-tasks** become sub-tasks of their parent, which also receives their description, comments and files. **Epics**
  stay tasks, related to those of their issues (50 at most) and named in a field; “blocks” links become dependencies,
  other links related tasks.
- **Components** join the labels; the key, fix versions, reporter, creation date and custom fields become fields.
  Formatted text becomes Markdown. Work logs, watchers and the history are not brought.
- Issues are known by their key: do not migrate two Jira sites using the same project key into the same space.

#### From Asana

- **Connection** — a personal access token (*app.asana.com/0/my-apps*), then the projects to bring. Asana limits the
  requests per minute (150 on its free plan) and each task needs two or more: a large project takes a while to read.
- **CSV export** (*project's menu › Export › CSV*), one project per file, with its English column names. It holds neither
  comments nor attachments, and names parents and dependencies by their title: when several tasks share it, the closest one
  above is taken.
- **Sections** become columns. A completed task goes to the done column, wherever it was; its section is then kept in a
  field.
- **Sub-tasks**, nested ones too, become sub-tasks of the task they are under, with their owner and due date written after
  their name; the task also receives their description, comments and files. Those that are in the project themselves
  become related tasks, as do those past 200.
- **Tags** become labels, dependencies stay dependencies, custom fields become fields; the ones named *Priority*, *Story
  points* or *Estimated time* (a duration, by the connection) fill those of the task. Milestones, approvals and custom
  types become task types.
- A task in several of the projects brought is imported once, in the first. Followers, likes, project briefs, status
  updates and the history are not brought.

#### From monday.com

- **Connection** — your personal API token (*your picture › Developers › API token*), then the boards to bring. monday.com
  limits the requests per day (200 on its free plan, 1,000 on Basic and Standard): 50 items are read per request, fewer
  when they are heavy, and each file copied takes one more. Boards with several levels of sub-items are not offered.
- **Excel export** (*board's menu › More actions › Export board to Excel*), with the updates or the sub-items. It holds no
  files; its columns are recognised by their name only (status, person, date, priority…). An item is known by its name when
  the export does not give its id: import a board either by file or by the connection, not both.
- **Columns come from** the status column, *Done* labels being done; or, as chosen in the plan, from the **groups** or
  another list. What is not chosen becomes a field.
- The people column gives the owner (the first person; the others are kept in a field), the due date column or the
  timeline the dates, tags the labels; columns named *Priority*, *Story points*, *Start date* or *Description* fill
  those of the task. Dependencies stay dependencies, connected items of the boards brought become related tasks, the other
  columns become fields.
- **Sub-items** become sub-tasks, with their owner and due date written after their name; the item also receives their
  updates and files. Updates and their replies become comments.
- monday docs, item descriptions, board updates, automations and the activity log are not brought.

#### From ClickUp

- **Connection** — your personal API token (*Settings › Apps*, it starts with `pk_`), then the lists to bring, each shown
  with its space and folder. ClickUp allows 100 requests per minute up to the Business plan and each task needs two or
  more: 1,000 tasks take 20 minutes or more to read. Archived lists and tasks are left out.
- **CSV export** (*Settings › Imports / Exports › Export items*), with the columns named in English; the exports of a List
  or Table view are not recognised. Attachments stay links, dependencies are not in the file, and statuses are ordered
  and matched by their name only.
- **Each list** is a project, its **statuses** the columns: those of the *Done* and *Closed* groups are done, those of the
  *Active* group ongoing unless their name says blocked, ready or cancelled. A task in several lists comes with its home
  list.
- **Checklists**, then **sub-tasks** (nested ones too) become sub-tasks, with their owners and due date written after their
  name; the task also receives the description, comments, files, estimates and tracked time of its sub-tasks. Past 200
  lines, sub-tasks become related tasks. A sub-task whose parent is in another list is a task related to it.
- **Tracked time** becomes logged time of the member each person is matched to, one entry per day noted *ClickUp*; that of
  people without a match, and that of the CSV export (which does not say whose it is), is a total in the description.
- The first assignee is the owner, the others are kept in a field. Priorities, sprint points and estimates fill those of
  the task, tags become labels, dependencies stay dependencies, linked tasks become related tasks, custom task types task
  types and custom fields fields.
- Docs, chat, goals, list descriptions, watchers, automations and the activity are not brought.

#### From Notion

- **Connection** — the token of an internal connection (*notion.so/my-integrations*) that reads content, comments and users
  with their e-mails; each database must be shared with it (*••• › Connections*). Three requests run at once and Notion
  allows 180 per minute on most plans, two or more per page: 1,000 pages take about 12 minutes to read.
- **Markdown & CSV export** (*••• › Export*), the zip as it is, up to 25 MB, or the CSV of one database. The types of the
  properties are not in it: they are told from their names and values. It brings the content of the pages, but neither
  their files nor their comments.
- **Each database** is a project (each source of a database that has several), each of its pages a task with the content
  as description. Pages outside a database are not brought.
- **Columns come from** the status property, by its groups (to do, in progress, complete), else from a list named *Status*,
  *Stage*…, else from a box named *Done*; or, as chosen in the plan, from any other list.
- The property named *Assignee*, *Owner*… (else the first person property) gives the owner: its first person, all of them
  being kept in a field when there are several. The one named *Due date*, *Deadline*… (else the first date) gives the due
  date, a range the start date too. Those named *Priority*, *Story points* and *Tags* fill those of the task.
- Relations named *Blocked by* and *Blocking* become dependencies, the others (sub-items included) related tasks, when the
  pages they lead to are brought too. The other properties become fields; formulas and rollups keep their result.
- Page content becomes Markdown: callouts are quotes, columns follow one another, a list of to-dos stays in the
  description. Resolved comments and those on a passage of the page are not given by Notion.

#### From Linear

- **Connection** — a personal API key that can read (*Settings › Security & access*), then the choice of whole teams or
  of projects, each becoming a project here. An issue of a team and of a project both chosen is
  brought once, in the first of them; one that is a sub-issue in only one of them may be in both.
- **CSV export** — the workspace's (*Settings › Administration › Import / Export*) or a view's, a project per team.
  Comments, relations and files are not in it.
- **Statuses** become columns, by their type in Linear (the export does not tell it: the dates of the issues do).
- **Cycles** become sprints. The cycles of several teams overlap: in a project shared by teams, they are a field.
- **Sub-issues** become sub-tasks of the issue they are under, at any depth, their descriptions, comments and files
  going to it; estimates (points) add up. *Blocks* and *blocked by* become dependencies, *related* and *duplicate*
  related tasks.
- The project and the milestone of an issue are fields; the plan can turn any field into **labels** instead, for every
  tool.
- Files stored by Linear are copied; the other attachments (pull requests, designs…) stay links.
- Archived and deleted issues, documents, initiatives, project updates, customer requests, reactions and the activity
  are not brought.

#### From Todoist

- **Connection** — an API token (*Settings › Integrations › Developer*), then the choice of projects. In a personal
  space, they can also go to an existing pipe, such as *Personal*.
- **CSV export** — one project per file. It has no ids: a task renamed or moved since is brought again.
- **Sections** become columns, the tasks outside them going to a column *(No section)*; **labels** labels; sub-tasks
  sub-tasks, at any depth.
- **Dates** — the date is the due date; with a deadline too, they are the start and the due date. The time of day is a
  field, a duration in minutes the estimated time.
- **Repeating tasks** repeat here too, *once the previous one is done*, when their words are understood (*every other
  monday*, *tous les 15 du mois*…, in the languages of the app). Otherwise (*every! 3 days*, an end date, several times
  a day), the task keeps its date and the words are noted in its description. A sub-task does not repeat: the words are
  in its text. The CSV gives no first date: *every month* alone is noted there.
- Priorities p1 to p3 are urgent, high and medium; p4, Todoist's default, is none.
- Comments and their files are brought. Completed and archived tasks, comments of a project, reminders, filters and the
  activity are not.

#### From Wrike

- **Connection** — a permanent access token (*Apps & Integrations › API*), then the choice of folders, projects or
  spaces. Each comes with those inside it, except those chosen too; the folder a task is in is then a field. The data
  center of the account (United States, Europe…) is found from the token. Wrike allows 400 requests per minute, one or
  two per task: 1,000 tasks take 3 to 6 minutes to read.
- **Excel export** (*••• › Export project to Excel*), an `.xlsx` file. Comments, files and the days time was spent on
  are not in it, and it has no lasting ids: a task renamed or moved since is brought again.
- **Workflow statuses** become columns, by their group: *Active* (told by their name), *Deferred* (blocked),
  *Completed* and *Cancelled*.
- Importance *High* and *Low* are the high and low priorities; *Normal*, which every task has, is none. Effort is the
  estimated time, tracked time is logged as that of the member each person is matched to.
- Sub-tasks stay sub-tasks, at any depth. *Finish to start* dependencies are dependencies, the other kinds related
  tasks. Milestones are a type of task. Custom fields become fields.
- Several assignees: the first has the task, the others are in a field.
- Files stored by Wrike are copied; those of other services stay links. How a task repeats is not given by Wrike.
- Descriptions and comments of folders and projects, approvals, request forms and blueprints are not brought.

#### From Microsoft Planner

- **Connection** — *Sign in with Microsoft*, with a work or school account, when the administrator registered an
  application (*Administration › Settings*, or `MICROSOFT_CLIENT_ID`…); else an access token copied from Microsoft's
  Graph Explorer. The access is read-only, lasts about an hour and is never stored. An organization may require its
  administrator's approval. The plans offered are those shared with the person, those of their teams, and those they
  have tasks in.
- **Excel export** (*••• › Export plan to Excel*). Column names in English are recognised; in another language,
  columns are told by their place: check the preview. It has no links to files, and only counts the
  checklist items done: they are all checked, or none with the count in the description.
- **Buckets** become columns, finished tasks going to a *Completed* column with their bucket in a field; or the columns
  come from the progress (*Not started*, *In progress*, *Completed*), the bucket being a field.
- Urgent, important, medium and low are the four priorities. Checklists are sub-tasks, labels are labels, attachments
  are links. People are matched by e-mail address through the connection, by name from the file.
- Several assignees: the first has the task, the others are in a field.
- Comments (kept in the group's mailbox), how a task repeats and premium plans (custom fields, dependencies) are not
  brought.

## Public API and webhooks

- **Access tokens** (*Settings › Access tokens*) — for scripts and other tools. A token is shown once, at creation,
  and only its hash is kept; it has a name, an expiry (30 days, 90 days, a year, or never) and a scope: **read only**, or
  **read and write**. It acts with exactly your rights, through the same checks as the app, and can be revoked at
  any time; a disabled account's tokens stop working.
- **API `/api/v1`** — the documented, versioned part of the API: your account, people, spaces, pipes and their tasks,
  your tasks, the calendar, search, creating pipes, creating, changing, moving, sending and commenting tasks,
  dependencies, labels, logged time, sub-tasks, models (pipe and task types: listing, making, changing and deleting
  one's own), and the sprints of a pipe with its velocity, progress and their burndowns. Send the token as
  `Authorization: Bearer tp_…`. Its OpenAPI description is at `/api/v1/openapi.json`, browsable at **`/api/v1/docs`**
  (Swagger UI). Tokens are accepted on `/api/v1` only, and never manage tokens, account settings, data export,
  deletion or administration: those need a signed-in session.
- **AI agents (MCP)** (*Settings › AI agents*, once an administrator turned them on) — let an AI assistant (Claude,
  Cursor…) work on your tasks over MCP, at `/mcp`. It acts with your rights, reads, and does only what you allow
  besides (create and change tasks — everything you could change, sub-tasks and dependencies included —, comment, log
  time, send tasks to others, create pipes and move them to a team, make and change your models, delete sub-tasks, time entries, files and
  your models as you could), in all your spaces or only those
  you pick — and you can change both later (*Change*) without connecting it again: every tool is offered, and one it
  lacks the permission for tells it which one to ask you for; it never sees confidential or team-only pipes and never deletes a task. What it does shows in the history
  and comments with an **MCP** tag, and a task it created shows the tag next to its author; tasks changed through an
  access token show *via* the token. You can hand a task of yours to your agent: the owner list offers
  "<your name> (MCP)" (only to you), and the agent finds these tasks with `agent_tasks`. Connect it with an agent token, or let a connector
  that signs in (claude.ai, OAuth) ask for your consent. A **Claude Code channel** (served by the instance at
  `/taskspipes-channel.mjs`) pushes to a Claude Code session what happens to the tasks handed to the agent — a task
  handed to it, a comment on one — and lets Claude answer with a comment. Without Claude Code, **the instance's AI
  can answer for the agent** (an option of each person): a comment — an answer, or its questions — when a task is
  handed to the agent or someone comments on one. See [MCP.md](MCP.md).
- **n8n** — the `n8n-nodes-taskspipes` community node (in `integrations/n8n`): a *TasksPipes* node creates, changes,
  moves, comments, finds and lists tasks, and reads spaces, their overview and pipes; a *TasksPipes Trigger* starts a
  workflow on a pipe's events, making its webhook when the workflow is activated (and deleting it when deactivated),
  and checks every delivery's signature. It connects with an access token (read and write).
- **Zapier and Make** — apps in `integrations/zapier` and `integrations/make`, with the same access token: an instant
  trigger on a pipe's events (the pipe's webhook is made when the Zap or scenario is turned on, and deleted with it;
  Zapier checks every delivery's signature), a trigger on one's tasks to do, and actions to create, change, move,
  comment and find tasks. A pipe is chosen from a list of the pipes of one's spaces.
- **Webhooks** (*a pipe's page › Webhooks*, members of its space) — task events of the pipe are POSTed as JSON to an
  https address: task created, moved (column or pipe), given an owner, commented, done — and, in pipes in sprints, a
  sprint started (its points committed) or closed (its report: points done, carried over, the velocity it leads to).
  Each task delivery carries the task (key, title, column, owner, start and due dates, points, link), who acted and the
  change; a sprint delivery carries the sprint and who acted. Each one is signed:
  `X-TasksPipes-Signature: sha256=<HMAC-SHA256 of "<X-TasksPipes-Timestamp>.<body>" with the webhook's secret>`.
  A failed delivery is retried after 1 minute, 5 minutes, 30 minutes, 2 hours and 12 hours, then given up; the last
  deliveries show in the dialog, with their answer. A *Test* button sends a `ping`. Addresses on internal networks
  are refused (`WEBHOOK_ALLOW_PRIVATE` lifts it). **Confidential and team-only pipes have no webhooks**: their
  content stays in the app.
- **Incoming webhook** (*a pipe's settings › Incoming webhook*, members of its space) — another application (a form, a
  CRM, Zapier, n8n, a script…) creates tasks in the pipe by POSTing JSON to an address of its own, with the secret in
  `X-TasksPipes-Token` (or `Authorization: Bearer`), or a signature of the body in `X-TasksPipes-Signature:
  sha256=<HMAC-SHA256 of the body with the secret>`. The body's `title`, `description`, `dueDate`, `priority` and
  `externalId` are used, or **templates** pick them out of any body (`Lead: {{contact.name}}`); an `externalId`
  already received makes no second task. Tasks are made as the member who set it up (or last changed its templates),
  with their rights: once they may no longer add to the pipe, the webhook is refused. At most 60 tasks a minute.
- **Slack, Mattermost, Microsoft Teams, Discord** — a webhook can post to a chat channel instead: choose its format
  and paste the channel's incoming webhook address (for Teams, a *Workflows* webhook). Each event becomes a short
  message with a link to the task (*Alice moved TP-12 “Quote” to Done*), comments quoted up to 300 characters, in the
  language of the webhook (its creator's by default, changeable); Discord messages never ping anyone. Same events,
  retries, delivery log and address checks as JSON webhooks.

## Chat commands (Slack, Mattermost and Teams)

Once an administrator has set up the Slack app, the Mattermost command or the Teams bot ([see the hosting
guide](HOSTING.md#slack-mattermost-and-teams)), people work on their tasks from the chat with **`/taskspipes`** (in
Teams, by writing to the TasksPipes bot, without the `/taskspipes`):

- `/taskspipes new <title>` — a task in their *Personal* pipe;
- `/taskspipes mine` — their tasks to do, the most urgent first (ten at most);
- `/taskspipes TP-123` — a task: its column, owner and due date, with a link;
- `/taskspipes done TP-123` — finishes it (its pipe's done column), as does the **Mark as done** button under a task;
- `/taskspipes unlink` — unlinks the chat account; `/taskspipes` alone explains the commands.

The first time, the command gives a link: opened signed in to TasksPipes, it **links the chat account** to the
person (after a click), who then acts in the chat with their own rights, as in the app. Linked accounts are listed,
and can be unlinked, in *Settings › Slack, Mattermost and Teams*. Answers are seen by the person only: in Teams, the
bot works in a personal chat, and in a channel only says to write to it there.

On Slack, a **message shortcut** (*Create a task* in a message's menu) opens a form: title and description taken
from the message, and the pipe (any pipe one is a member of). **Links to tasks** posted in a channel get a preview
(title, column, owner, due date) when the person who posted them is linked and may see the task. Teams does the same:
*Create a task* in a message's *More actions* menu, and previews of links to tasks. Confidential tasks show only their
number in the chat, and get no preview.

## Incoming buckets

Every person and team has an incoming bucket that receives tasks sent by others. A member **accepts** a task into a
pipe and column, or **refuses** it with a reason: it then goes back to the sender's incoming.

A task sent to an incoming can have the plain *Task* type or a type offered by the recipient's pipes that the sender
can see: the **open** pipes of someone else's space (private pipes never show through), every pipe of one's own space
or team; archived pipes do not count. When accepting a task, it can be **turned into another type** offered by the
chosen pipe (the dialog says when the pipe does not offer its current type); fields both types share are kept, and
the change is recorded in the history. In a pipe, a task's page turns it into any type the pipe offers.

## AI assistant

Once an administrator has connected an AI (see [Administration](#administration)), a task's page offers
**Assistant** to whoever may edit it, except in confidential and team-reserved pipes. The assistant reads the task —
title, description, fields, sub-tasks and its last 40 comments — and proposes a clearer **title**, a complete
**description** and values for the **fields** of its type (text, choices, dates, numbers…; never people or files),
without inventing facts: what is missing goes in a note. When the task clearly is of another kind, it proposes another
**type** among those of its pipe (a bug written as a user story…), and then no fields. The proposal shows next to what is there; tick what to keep
and **Apply** (one change, in the history as usual), or **Ask again**. Nothing changes until then.

**Answer its questions** asks the assistant what is missing or vague: at most six questions, each with the answers it
guesses, **Other** (free text) and **Let's discuss it** — a short discussion with the assistant about the task. Then
**Complete the task with my answers**: a new proposal uses what you answered and discussed, shown and applied the same
way. Answers and discussion stay in that window; nothing is saved but what you apply.

**Rephrase**, under the description being written — of a new task or while editing one — asks the AI for a clearer
version of the text (once there is a title and a few sentences): it keeps every fact, link and mention, invents
nothing, and shows below the editor, to **use** or not. Creating a task in a pipe, **Improve it with the AI once
created** opens the assistant on it at once.

It follows general rules, then those of the pipe's type and of the task's type, which any model can set (*Rules for
the AI assistant*). Built in: development pipes ask for short, assertive titles keeping the decisions of the comments;
user stories get "As a… / I want… / So that…" and acceptance criteria (Given… When… Then…); bugs get the observed and
expected behaviour and numbered steps to reproduce. Each person can ask it 30 times an hour.

When the AI fails — an error of its server, an answer that cannot be read, or none because a reasoning model ran out
of tokens — the person sees why, and the server's log gets a line `AI answer refused (…)` with the provider, model,
token limit, HTTP status and the answer as it came (its start and end when long, the key masked). A model that wrote
nothing is asked once more with four times the tokens (32,000 at most) and up to five minutes. An answer given as a
list of parts (some reasoning models) is read too, its reasoning left out, as is reasoning written between `<think>`
tags.

## Search

**Search** at the top of the sidebar, or **Ctrl + K** (**⌘ + K** on a Mac) anywhere, finds tasks in every pipe and
incoming bucket you can see:

- by **title**, **description**, **sub-tasks**, **field values**, the title of the **linked Outline document** and
  **comments** (refusal reasons included), or by **number** (`TP-123`, `tp123` or `123`);
- results come as you type: each word is the start of a word to find, all of them must match, accents do not
  matter, and words are matched in your language — French or English stemming, English for other languages (*inscription* also finds *inscriptions*);
- each result shows its key, title, owner and path (space › pipe › column, or the incoming bucket), and an excerpt
  of what matched, the words found highlighted; tasks of archived pipes are marked as such;
- filters: status (or *not finished*), owner, task type, label and priority; ↑ ↓ and Enter open a task from the keyboard.

A search only finds what you could open in the app, checked in the database query itself. **Confidential** and
**team-only** tasks are found only by those who see them, and show no excerpt: their content stays on their page.

**Ask the assistant** (once an administrator has connected an AI) answers a question typed in the search — *"what is
left to do for ACME?"* — in a few sentences, with the tasks it relies on, to open them. The AI turns the question into
searches, reads only the tasks they find among those you can see (title, place, owner, excerpt; never confidential
ones) and names the ones that answer.

**Sum up my day**, in the daily report window, asks the AI for a short summary of that day, for a status report: a few
factual bullets per pipe (what was achieved, what is under way, what is blocked), drawn from the tasks' titles and the
start of their descriptions, the AI agent's work included. The daily report sent by e-mail or to an address opens with
it. Confidential pipes never reach the AI.

## My tasks and Next action

- **My tasks** lists everything assigned to you and still to do, across all pipes, grouped by state, by pipe or by priority, and filtered by label and priority.
- **Someone else's tasks**: *My tasks* can show what another person still has to do (pick them at the top, or click
  a member's avatar on a team's page): the same view, limited to the tasks you can see yourself — their personal
  pipes stay private.
- **Next action** follows Getting Things Done: capture an idea into your Personal pipe, see the tasks in progress
  (check their next sub-task, finish them), and get a suggestion of the next task to start — late or due soon first,
  then ready, already begun or waiting for long; a task still waiting for other tasks is never suggested. Beyond
  three tasks in progress, it suggests finishing one first. Tasks handed to your AI agent (MCP) are the agent's to
  finish: they are neither suggested nor counted, and a note says how many it has.

## Live updates

A task sent or refused shows up at once for its recipients, with a notification. In a team pipe, what a member
does (a task created, moved, given to someone, commented, a sub-task or time entry added…) shows at once on the other
members' open pages. What your AI agent (MCP) or an access token does in your name shows on your own open pages too.
The connection closes after five minutes of inactivity or one minute in the background, and reopens when the page is
used again; it stays open while a pipe or a task is shown, even left untouched. On a board, a card moved by someone
else glides to its new place, and a new card fades in (not with reduced motion). The number of waiting tasks shows in
the tab title and, on mobile, as a badge on the menu button.

### One person edits a task at a time

- Opening a task you may change **takes it**: the others who open it see **"Opened by <name>"** and read it (they can
  still comment) until you close it. Another tab of yours shows "Opened in another tab of yours".
- **Claim editing** asks the one who holds it to hand it over. They see who asks, with **OK** and **Refuse**; OK saves
  what they were typing first. Without an answer within **30 seconds**, the task goes to the one who asked (what the
  holder had not saved is not kept, and they are told). One claim at a time.
- A task is released when its window closes, or 90 seconds after its page stopped answering (tab closed, computer
  asleep). Once free, the next page showing it takes it.
- AI agents (MCP) and access tokens are not stopped: their change shows at once in the open task, with a notice
  saying who made it.

## Notifications in the app

The **bell** (at the top of the menu, and of the screen on mobile) shows how many notifications are unread. It opens
them as a list in the middle of the page, newest first:

- what happened, by whom, on which task and where (team › pipe, or the incoming), with an excerpt of the comment;
- the news of your teams — a task created by someone else in one of their pipes — and what concerns you: a task
  received, given to you or refused, a comment on a task you wrote or own, a mention, a task no longer blocked;
- a click (or a tap) goes to the task's pipe, scrolled to the task, which shines in yellow a moment (the board is
  shown, and the filters are cleared, so that it can be seen); the notification is then read;
- the ✓ icon marks one as read; on a touch screen, swiping it to the left or the right does the same;
  **Mark all as read** empties the list.

Notifications are for everyone, with or without e-mail or push, and come live. Someone who can no longer see a
task no longer sees what happened on it. Read ones are forgotten after 30 days, unread ones after 90.

After the server is updated, open pages notice the new version and reload themselves — at once if nothing is being
edited, otherwise once the edit is over, with a banner offering to reload.

## Installable app and push notifications

- TasksPipes can be **installed** as an app (on a phone's home screen, or from the browser's address bar on a
  computer): it opens in its own window, with its icon. Its service worker keeps only the interface (the page,
  scripts, styles, fonts and icons) for quick starts; data — tasks, files, avatars, every `/api` request — always
  comes from the server and is never kept by it.
- **Notifications on this device** (*Settings*): once turned on, a device gets a notification for what you chose to
  get *at once* (task received, owned, refused, mention, task no longer blocked…), while TasksPipes is not open — in
  the app, the notification shows live. A click opens the task. Confidential and team-only tasks are only named by
  their key; access is checked again when sending. E-mails follow their own settings. Without e-mail on the
  instance, the choices of notifications are offered to those who turned push on.
- A bar at the top of the app **offers to turn them on** on each device the browser has not asked yet: the browser's
  own prompt opens from its button. "Not now" asks again a month later; *Settings* keeps the switch.
- Signing out turns push off for that device. A device the push service no longer knows is forgotten.

## E-mail notifications

Every e-mail (notifications, reports, sign-in links and invitations) has the look of the app — its colours, a white
card on a blue-grey background, the blue button — and turns **dark** when the mail app is in dark mode; a theme forced
in one's profile (light or dark) applies to one's notifications and reports too.

With e-mail set up on the instance, TasksPipes tells people by e-mail what needs them, even with the app closed:

| Notification | Who gets it | By default |
| --- | --- | --- |
| A task arrives in an incoming | the person, or the members of the team | at once |
| A task becomes yours | its new owner | at once |
| A task you sent is refused | the sender, with the reason | at once |
| A comment (also one written while moving or sending a task) | the task's author and owner | daily digest |
| A mention (`@name` in a comment or a description) | the person mentioned | at once, unless they are in the app then |
| A task is no longer blocked (the last task it waited for is finished) | its author and owner | at once, unless they are in the app then |
| Due dates | the owner: overdue tasks (once), and those due today and tomorrow | in the morning, at 8:00 |

- **Settings** (account menu) let each person choose, for each kind, *at once*, *daily digest* (sent at the report
  hour, with the reports) or *off*, and the hour of the morning reminder.
- E-mails sent at once wait two minutes, so that what follows (a comment after sending a task…) comes in the same
  e-mail, and a task sends at most one e-mail every 15 minutes to a person; what happens meanwhile is grouped in the
  next one.
- Nothing is sent for what you do yourself, nor to accounts that never signed in (an invitation not taken up, an
  Outline colleague who never came); the same goes for reports.
- Access is checked again when sending: someone who can no longer see a task (who left the team, for instance) gets
  nothing about it.
- **Confidential** and **team-only** tasks are only named by their key (`TP-123`) and a link: their title, place,
  comments and reasons stay in the app.
- Every e-mail has an **unsubscribe** link, and supports the one-click unsubscribe of mail apps.
- Without e-mail on the instance, nothing is sent and the settings are not shown.

## Calendar

The **Calendar** page (menu) shows the tasks with a due date, by **month** or **week** (weeks start on Monday): your
own tasks, or everything you see, in the pipes you can see (archived pipes and incoming buckets left out), filtered
by space and pipe, finished tasks on demand. A task shows its priority and title, and opens on a click; overdue tasks are
marked. **Dragging a task to another day changes its due date**, for those who may change it (members of its space).
It shows up to 62 days and 1,000 tasks at a time.

- **Create from a day**: clicking an empty day (or the **+** that appears on it) opens the new-task form with that day
  already set as the due date — in the pipe, on a pipe's agenda, or to a space's incoming on the global calendar.
- **Pipe agenda**: every pipe's page has a **Board / Agenda** switch (and *Timeline*); the agenda is the same calendar, scoped to that
  pipe, so you can see and reschedule its tasks on the days they are due.
- **Future occurrences**: a scheduled [repeat](#tasks) (*at fixed dates*) shows its upcoming occurrences as faint
  ghosts, before the tasks are actually made, so the calendar reads ahead. A ghost cannot be dragged and opens the
  series' latest task. Repeats made *once the previous one is done* have no fixed future dates, so they show none.

**Calendar**, in the account menu, also gives a personal link to subscribe to your tasks with a due date in Google Calendar, Apple Calendar or
any calendar app. Each task is an all-day event with a link back to it, and open tasks carry reminders at 9:00 five
days before, the day before and on the due date. The link can be renewed if it leaks.

## E-mail accounts

People without an Outline account can **create an account** from the sign-in page with just their e-mail address
and a display name: a link sent by e-mail confirms the address and signs them in. They can also be created by an
[invitation](#invitations-and-connections).

E-mail accounts sign in with one-time links (20 minutes when asked from the sign-in page), can turn on two-factor
authentication, change their name and upload a **profile picture**, cropped and
shrunk in the browser. They have no access to Outline documents.

Two-factor authentication is asked only of an account that turned it on, after the e-mailed link or the company's
sign-in. It takes a code from an app (TOTP, e.g. Google Authenticator), **passkeys** (Touch ID, Windows Hello, a phone,
a security key; up to 20, each named, with the date it was last used), or both: with both, the person chooses at each
sign-in. Removing the last passkey and turning TOTP off brings back sign-in with the link alone.

**Merging two accounts** (Settings › Sign-in): someone with two accounts — an Outline one and an e-mail one, say —
gives the other one's address; a link sent there shows both accounts and confirms the merge. The Outline account is
kept when there is one, else the one that asked. Everything of the other moves to it: its personal space's pipes,
tasks and labels (a label of the same name is shared), its teams (the higher role kept), comments, history, files,
time, tokens, passkeys and the rest; its address becomes a sign-in address of the kept account, its company sign-in
and its TOTP too when the kept account has none. Then it is deleted. Two Outline accounts, or two company sign-in
accounts, cannot be merged.

## Invitations and connections

From **Invite people** in the account menu (or the *People* section of the sidebar), invite someone by e-mail, optionally into one of your
teams:

- **a new address**: an e-mail account is created and gets a sign-in link valid for 48 hours; you are connected at once.
  If the link is not used in time, the account is **disabled**: the link no longer works, nobody sees the account any
  more (lists, teams, owner pickers) and it gets no e-mail. Your settings show the invitation as expired: sending a
  new link, or inviting the address again, turns it back on — and so does the person signing up with that address,
  once they use the link they get;
- **someone already on TasksPipes**: they get a **request to connect**, by e-mail, live notification and on their
  dashboard, which they **accept or refuse**. If they had already asked you, your invitation accepts their request.
  The answer is the same whether or not the address has an account, so invitations do not reveal who uses TasksPipes;
  a refused request stays refused without telling you.

Connected people see each other in the app and can send each other tasks; the team you chose is joined on acceptance.
An e-mail account only sees the people it is connected to. Outline accounts of a same server see each other, but
not e-mail accounts, except those they are connected to — and the member list of a team they share. E-mail accounts
only see their own teams.

Invitations can be turned off for the whole instance (`ALLOW_EMAIL_INVITATIONS=false`).

## Account menu and settings

Your name at the bottom of the sidebar opens a menu, like Outline's:

- **Invite people** — invite someone by e-mail (when invitations are on);
- **Settings** — language (English, French, Spanish, German, Italian or Portuguese of Brazil or Portugal — one file per language, see [TRANSLATION.md](TRANSLATION.md) — following the browser unless chosen; e-mails, reports and AI summaries sent without the browser at hand come in the chosen language, else in the browser's last seen in the app, else in the instance's), theme (automatic, light or
  dark), name and picture of e-mail accounts, two-factor authentication, invitations and requests to connect;
- **Calendar** — your calendar subscription link;
- **About** — the version, a link to the source code on GitHub and the license;
- **Administration** — for the administrators of the instance (see below);
- **Sign out**.

## Your data

In **Settings › Your data**:

- **Download my data** gives a zip archive: `data.json` (your profile, teams, the tasks you wrote, sent or own with
  their history and sub-tasks, and every comment you wrote) and the files of those tasks. Only tasks you can still
  see are included; on others, only your own comments are, without the task.
- **Delete my account** (e-mail accounts; an Outline account comes from your Outline workspace and is not deleted
  here) is confirmed by a two-factor code, or else by a link sent by e-mail, valid 30 minutes and once. It deletes
  your account, your personal space and its tasks (tasks others sent you included), and the teams you were alone
  in. What you did elsewhere stays in the history under **Deleted account**, a placeholder of its own that nothing
  links back to you; teams you alone administered get their oldest other member as admin.

## Administration

Administrators of the instance are named by `ADMIN_EMAILS`, never in the app. Only an e-mail account (its address
proven by sign-in links), an Outline account of the server set in `OUTLINE_URL`, or a company sign-in account whose
address the provider vouches for can be one: another Outline server could claim any address. Their **Administration** page lists every account (kind, Outline server, last sign-in,
state) and can **disable** one — its sessions and open pages are closed at once, it can no longer sign in, its tasks
and history stay, and teams show it as disabled — or enable it again. An administrator cannot disable themselves or
another administrator.

An administrator can also **let an Outline account sign in by e-mail** (*Allow e-mail sign-in*, its Outline address):
it then also signs in with a link sent there, and keeps that access when suspended in Outline or gone from it (without
Outline's documents in a session opened by e-mail). It may then turn on two-factor authentication, asked after
Outline too. *×* takes the e-mail sign-in back.

Its **Settings** tab manages the instance while it runs, without a restart:

- **Instance**: its **language**, in which the server writes to people who chose none and whose browser is not
  known yet (e-mails, reports, AI summaries); `DEFAULT_LOCALE` sets it, English by default;
- **E-mail (SMTP)**: server, port, TLS, user, password, sender, and a *Send me a test e-mail* button;
- **Outline**: turn it on or off (off, Outline accounts are signed out and can no longer sign in, their tasks stay, and
  the Outline documents of tasks are hidden), main server, its API address, other servers allowed, internal
  addresses, a single workspace, sign-in with an API key;
- **Outline OAuth**: client id and secret, with the redirect URL to copy;
- **accounts without Outline**: sign-up with an e-mail address, invitations by e-mail, and the **e-mail domains**
  allowed to sign up or be invited;
- **company sign-in (OpenID Connect)**: on or off, issuer, client, secret, button label, scopes, domains;
- **company sign-in (SAML 2.0)**: on or off, the provider's sign-in URL, entity ID and certificate, button label,
  domains, with the addresses to give the provider;
- **provisioning (SCIM 2.0)**: the token, with the URL to give the provider;
- **updates**: check for new versions (on by default);
- **AI assistant**: one AI for the whole instance — a well-known provider (Anthropic, OpenAI, Mistral AI, OpenRouter,
  Ollama) or any server speaking the OpenAI or the Anthropic API, its address, its API key (kept encrypted), the
  model (*Find the models* lists those the AI offers, before saving) and the effort; *Test the connection* asks it a
  short question. A server on an internal address (Ollama on the same machine) must be allowed. Confidential pipes
  are never sent to it. What it does is described in [AI assistant](#ai-assistant).

A setting given by the server's environment (`.env`) wins and shows locked. Secrets are kept encrypted with
`APP_SECRET` and never shown again: they can only be replaced or removed. A change that would leave the administrator
making it, or every administrator, unable to sign in is refused. Every change is listed in **History of changes**
(who, when, before and after; never a secret).

Its **Backups** tab shows how the instance is backed up on its server (backups are made and planned there, with
`scripts/backup.sh`, not in the app): the plan — when, how many kept, encrypted or not, the copy on S3-compatible
storage — the last good backup, and the recent ones (planned, by hand, before an update or a restore) with their size
and errors. The tab is marked when something is wrong, and the administrators are told once, by e-mail and push
notification, when a backup fails, when its off-site copy fails, or when planned backups stop coming (see
*Backups, restore and moving* in [HOSTING.md](HOSTING.md)).

Every hour, the sessions of Outline accounts are checked with Outline: when Outline no longer accepts their access
(revoked, account suspended or deleted), they are closed.

**New versions.** Every hour, the server asks GitHub for the latest release of TasksPipes. When a newer one comes out,
the administrators are told once, by e-mail and on their devices (push notifications), naming the instance by its
`APP_URL` (*TasksPipes 0.44.1 is available on tasks.example.com*) for those who run several; the **About** dialog then shows
the new version to everyone, with a link to its release notes. A release is only offered (and told) once it can be installed: its
images are published on ghcr.io, a few minutes after the release. Opening About checks again at once (at most once a
minute for the instance); administrators see there when it last checked, or why it could not (GitHub unreachable,
an error answer). Turn it off in Settings › Updates (or `UPDATE_CHECK=false`).
Where the host set up the updater, an administrator installs it **in one click** from About: the app restarts with
it, goes back to the previous version by itself if the new one does not start, and open pages reload once it is
running (see *One-click updates* in [HOSTING.md](HOSTING.md)).

## Privacy

The app's styles, scripts and font (Inter) are served by TasksPipes itself, so opening the app sends no visitor's
address to a third party. The only other server the browser reaches is your Outline server, for the profile pictures
of Outline accounts; links you click (Outline documents, France Compétences pages…) open other sites, of course.
On the server side, the check for new versions asks GitHub (`api.github.com`) for the latest release every hour,
sending nothing but the server's version in its User-Agent, and, when there is a newer one, GitHub's registry
(`ghcr.io`) whether its images are published, anonymously; it can be turned off.

## Access rules

| Action | Who |
| --- | --- |
| See a private pipe, a space's incoming | members of the space |
| See an open pipe, add a task to it, comment | everyone who can see its space |
| Find a task with the search | whoever may see it |
| Export a pipe's tasks | everyone who can see the pipe |
| Import tasks into a pipe | members of the space holding the pipe |
| Migrate projects from another tool into a space | members of the space |
| Be suggested in an @mention, be told of it | people who can open the task |
| Make a task wait for another one, or stop it | those who may edit the task, among the tasks they can open |
| See a linked task one cannot open | its title and owner only; nothing of a confidential or team-only one |
| Use the API with a token | the token's owner, with their own rights (read only for a read token) |
| Act through an AI agent (MCP) | the token's owner, with their own rights, limited to its scopes and spaces; never confidential or team-only pipes |
| Move a pipe to a team, with its tasks | its holder for a personal pipe (not the default one), an admin of its team for a team pipe; only to a team they belong to |
| Manage a pipe's webhooks | members of its space (not on confidential pipes) |
| Add or remove a pipe's linked documents | members of its space (Outline documents: Outline accounts) |
| Move, change the column, assign, due date, document, send | members of the space holding the task |
| Plan sprints (create, start, close, delete) and put tasks in them | members of the pipe's space |
| Play Planning Poker (open a session, vote, lead, close) | members of the pipe's team (team spaces only) |
| Edit title, description and fields, priority, points and labels | members, or the author of a task in an open pipe |
| Manage a space's labels | members of the space (whoever sees the space sees them) |
| Set an estimate, log one's own time | as for fields: members, or the author of a task in an open pipe |
| Change or delete a time entry | its author; an admin of the task's team may delete it too |
| Refuse | members of the space whose incoming holds the task (unless they sent it themselves) |
| Manage a team (name, members, roles, deletion) | the team's admins |
| Add someone to a team, send them a task | team admins / members, among the people they can see who have signed in once |
| Invite an Outline colleague who never signed in | anyone who sees them |
| See every account, disable or enable one | administrators of the instance (`ADMIN_EMAILS`) |
| Export one's data; delete one's e-mail account | the person |
