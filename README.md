# Pipeline Runner

[![CI](https://github.com/mayur-gupta/test-basepair/actions/workflows/ci.yml/badge.svg)](https://github.com/mayur-gupta/test-basepair/actions/workflows/ci.yml)

A small workflow automation system. A pipeline is a directed graph of tasks; you define it, queue it, and watch it run. Tasks start as soon as everything they depend on has succeeded, independent tasks run concurrently, and the UI updates live.

![A run in progress: three extracts running side by side, later tasks waiting](docs/run-in-progress.png)

## The brief, and where each part is met

| The brief asks for | Where it is |
| --- | --- |
| Define a pipeline: a name, its tasks, and which depend on which | **New pipeline** form with a live preview of the graph. Cycles, duplicate ids and unknown dependencies are refused with a specific message, in the form and again by the API (`server/validation.ts`, `shared/dag.ts`). |
| Queue it; tasks run in the right order, independent ones concurrently | `server/engine.ts`. A task starts when everything it depends on has succeeded; tasks with nothing between them start in the same pass, up to 4 at once. Runs are served oldest first. |
| A list of pipelines with the status of each at a glance | The home page: latest run status, progress, and a strip of the last 14 runs per pipeline. |
| Trigger a run from the UI | **Run** on the list and on each pipeline's page. |
| Inspect a run: each task's state, when it ran, how long it took, what went wrong | The run page: graph coloured by state, a timeline, and a table with attempts, start, finish, duration and the error or skip reason. |
| A task failure must not silently corrupt the pipeline state | See [Failure handling](#failure-handling). The failed task keeps its error, everything downstream is marked skipped with the reason, unrelated branches finish, and the run ends as failed. Every state change is a guarded write, so a late or duplicate result cannot overwrite a finished task. |
| The UI stays current without a manual refresh | One server-sent-events stream per tab (`web/src/live.ts`). After a dropped connection the page reconnects and reloads what it missed. A browser test asserts a run goes from running to succeeded with no reload. |
| Everything runs locally from a single command | `npm start` (or `docker compose up --build`). |
| A README covering how to run it and the tradeoffs | This file; see [Tradeoffs](#tradeoffs) and [What I would do next](#what-i-would-do-next). |

**Beyond the brief.** These were not asked for and can be ignored when checking the list above: cancelling a run, retrying only the unfinished tasks of a failed run, editing and duplicating pipelines, a run history page, schedules (interval or cron), a webhook trigger per pipeline, HTTP request tasks that pass data to later tasks, encrypted secrets, crash recovery, a dark theme and a Docker image.

| The list while a run is going | A failed run |
| --- | --- |
| ![The pipelines list with one run in progress, one succeeded and one failed](docs/pipelines.png) | ![A failed run: the failing task with its error, two downstream tasks skipped, the other branch finished](docs/failed-run.png) |

## Run it

Requires Node.js 22.13 or newer. Nothing else: no database server, no native build step. (Or run it in Docker, below, which needs no Node.js.)

```
npm start
```

Then open http://localhost:3000.

On the first run this installs dependencies (which needs internet access), builds the web UI, creates the SQLite database in `./data`, adds three example pipelines, and runs each of them once so there is run history to look at straight away:

| Example | What it shows |
| --- | --- |
| Nightly ETL | Fan-out and fan-in: three extracts run in parallel, later stages wait for them |
| Release | A flaky task (50% failure) that usually recovers through retries |
| Broken import | A task that always fails: its downstream tasks are skipped, the independent branch still finishes, the run ends as failed |

Other commands:

| Command | Purpose |
| --- | --- |
| `npm run dev` | Same app with hot reload for the UI and auto-restart for the server |
| `npm test` | Engine, scheduler, storage, validation and HTTP API tests (Node's built-in test runner) |
| `npm run test:e2e` | Browser tests (Playwright). They start their own server on port 3199 (set `E2E_PORT` to use another) with throwaway data. First time: `npx playwright install chromium` |
| `npm run typecheck` | TypeScript check of server, shared code, tests and UI |

Settings are environment variables: `PORT` (default 3000), `HOST` (default `127.0.0.1`, so the app is reachable from this machine only), `DATA_DIR` (default `./data`), `MAX_CONCURRENT_TASKS` (default 4), `SECRETS_KEY` (optional; see Secrets below), `ALLOWED_HOSTS` (optional; see "Local only, no login" below). To start from scratch, stop the server and delete `./data`.

One server per data folder: a second copy pointed at the same folder refuses to start. To run two side by side, give each its own, e.g. `DATA_DIR=./data2 PORT=3001 npm start`.

### In Docker

```
docker compose up --build
```

Then open http://localhost:3000. For another port: `PORT=3001 docker compose up --build` (PowerShell: `$env:PORT=3001; docker compose up --build`). The start-up line in the container log always says port 3000, which is the port inside the container.

The database and the secrets key live in a Docker volume (`pipeline-data`), so they survive `docker compose down`; `docker compose down -v` deletes them. The port is published to this machine only, and the API answers only to `localhost` and `127.0.0.1`; to reach it under another name, set `ALLOWED_HOSTS` and change the port mapping in `compose.yaml`. An HTTP task that calls `localhost` reaches the container itself, not your machine: use `host.docker.internal` for services on your machine.

## Using it

Navigation is in the bar on the left, with a light, dark or automatic colour theme switch at the bottom. State is always shown as a colour plus a symbol, never colour alone. The two fonts are bundled with the app, so it still works offline.

- **Pipelines** (home page): every pipeline with its latest run's status, a per-status progress bar, when it started and how long it took, and a strip of its last 14 runs so a streak of failures stands out (each mark opens that run). **Run** queues a new execution without leaving the page, **Cancel run** appears while a run is in progress, and **Delete** removes the pipeline and its history after a confirmation.
- **New pipeline**: name it, add tasks, and for each task pick which tasks it runs after. A graph preview updates as you type, and problems (missing ids, duplicate ids, dependency cycles) are listed before anything is saved. "Fill with an example" gives a working starting point.
- **Pipeline page**: the task graph, the definition, and the run history, with the same run, cancel and delete actions. It also shows the success rate, the average duration of successful runs and the last failure, and has:
  - **Edit**: change the name or tasks. Runs that already exist keep the tasks they started with.
  - **Duplicate**: open the builder pre-filled with a copy.
  - **Schedule**: run the pipeline automatically, either at a fixed interval (30 seconds to once a day) or at set times with a cron expression in a time zone you pick, such as `0 2 * * *` for every day at 02:00. The page previews the next three runs before you save. A scheduled turn is skipped if the previous run is still going.
  - **Webhook trigger**: turn it on to get an address; a POST request to it starts a run, and the JSON sent with it is available to the tasks. The address can be replaced or turned off.
- **Run history**: every run of every pipeline, newest first, updating live. Filter by status and pipeline (the filters are in the URL, so a view can be bookmarked) and page through older runs.
- **Secrets**: store API keys and tokens by name so they do not have to be typed into tasks. Values can be added, replaced and deleted, but never read back.
- **Run page**: the graph coloured by task state, and a table with each task's status, attempts, start time, finish time, duration, and what happened: the error if it failed, which upstream task caused it to be skipped, or what it is waiting for. A summary at the top names the failed tasks. A run in progress can be cancelled.
  - **Timeline**: one bar per attempt on a shared time axis, so it is visible what ran in parallel and where the time went.
  - **Attempt history**: a task that ran more than once lists every attempt with its own error.
  - **Retry unfinished tasks**: on a failed or cancelled run, continue the same run. Tasks that succeeded keep their result; failed, skipped and cancelled ones run again. **Run again** starts a fresh run from the beginning.

A task is one of two types:

- **Simulated work**: takes a set time and fails with a set probability. This is what makes it easy to exercise ordering, concurrency, retries and failure handling.
- **HTTP request**: GET, POST, PUT, PATCH or DELETE with your own headers and body. It fails on a network error or an unexpected status (any non-2xx by default, or the codes you list). The response body is kept (up to 64 KB), shown on the run page, and available to later tasks.

Each task also has a retry count and a per-attempt time limit.

### Passing data between tasks

The URL, headers and body of an HTTP request can contain expressions, which are filled in when the task runs:

| Expression | Value |
| --- | --- |
| `{{tasks.fetch_user.output}}` | The whole response of the task `fetch_user` |
| `{{tasks.fetch_user.output.address.city}}` | One field of a JSON response (`items.0.id` reaches into a list) |
| `{{trigger.body.orderId}}` | A field of the JSON sent to the pipeline's webhook |
| `{{secrets.API_KEY}}` | A stored secret |
| `{{run.id}}`, `{{run.number}}` | The run itself |

Add `| json` to write a value as a JSON literal, quoted and escaped, which is what you want inside a JSON body: `{"name": {{tasks.fetch_user.output.name | json}}}`. Without it the value is inserted as plain text.

A task can only use the output of tasks that run before it (directly or through other tasks); anything else is rejected when the pipeline is saved. If a value turns out not to exist when the task runs (the run was not started by a webhook, the secret was deleted, the response was not JSON), the task fails at once with the reason and its retries are not used, since trying again cannot help.

### Secrets

Secret values are encrypted (AES-256-GCM) before they are stored and decrypted only at the moment a task uses them. No API returns a value, a run stores the task as written (`{{secrets.API_KEY}}`, never the value), and the value is blanked out of the task's response, summary and error before those are saved.

The encryption key is created on first start in `data/secrets.key`. That protects a copy of the database on its own, not a copy of the whole data folder. To keep the key elsewhere, set `SECRETS_KEY` to 32 random bytes in base64 (`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`). If the key is lost or changed, saved secrets cannot be read and have to be entered again; the Secrets page marks the ones affected.

## How it works

```
server/
  index.ts        wiring and startup
  app.ts          REST API + server-sent-events hub
  engine.ts       decides what runs next and executes it
  scheduler.ts    starts scheduled pipelines when they are due
  store.ts        SQLite persistence (the only module that touches the database)
  handlers.ts     what each task type does
  secrets.ts      encrypted secret storage
  validation.ts   request validation
  seed.ts         example pipelines
shared/           types, graph logic, cron and expressions, used by both server and UI
web/src/          React UI
test/             engine, scheduler, storage, validation and API tests
e2e/              browser tests, and the script that takes the README screenshots
```

One Node process serves the API, the event stream and the UI.

**Scheduling.** The database is the single source of truth; the engine holds no state except which task handlers are currently in flight. One function, `schedule()`, looks at every active run and does three things: marks tasks skipped if a dependency did not succeed, starts every pending task whose dependencies have all succeeded (up to the global concurrency limit), and settles the run when nothing is pending or running. It is called after every event that could change the answer (run queued, task finished, cancel, startup). Because it re-derives everything from stored state and is synchronous, it is safe to call any number of times and cannot start a task twice.

**Queueing.** Active runs are processed oldest first, so earlier runs get free slots before later ones. A run stays `queued` until its first task starts.

**Live updates.** The browser holds one server-sent-events connection. Every state change publishes a full snapshot of the affected run, with the status it had before the change, so a filtered list can tell a run that just started matching from one that matched all along; pages fold those into what they fetched. On reconnect, pages refetch, which covers anything missed while disconnected. The navigation bar shows whether the connection is live.

### Failure handling

| Situation | What happens |
| --- | --- |
| A task attempt fails | Retried with exponential backoff until its retry count is used up; the previous attempt's error is visible while it retries |
| A task fails for good | Marked `failed` with its error. Every task downstream of it is marked `skipped` with the reason. Branches that do not depend on it keep running. The run ends as `failed` |
| A task hangs | Its per-attempt time limit fails the attempt, even if the task ignores the cancellation signal |
| A task throws something unexpected | Treated as a failed attempt; handlers cannot crash the engine or leave a task stuck |
| A run is cancelled | Unstarted tasks are cancelled at once, running ones are aborted; the run ends as `cancelled` |
| The server stops mid-run | On the next start, tasks that were running are put back in the queue and the run continues. The interrupted attempt does not count against retries |
| A run is cancelled and the server stops before the abort lands | On the next start the run is finished as `cancelled`; nothing in it runs again |
| A failed or cancelled run is retried | Only tasks that did not succeed are reset, in one transaction, with a fresh retry budget. Earlier attempts stay in the attempt history |
| A second server is started on the same data | It refuses to start. Two engines on one database would each re-run the other's in-flight tasks |
| A database error while a task is finishing | Logged; the server keeps running. If the task's result could not be written at all, the next scheduling pass marks that task failed so the run cannot hang |
| A late or duplicate write | Every state change is a conditional update (`... WHERE status = 'running'`), so a finished task or run can never be overwritten. Multi-row changes run in a transaction |
| Invalid definitions | Rejected by the API with specific messages (unknown dependency, duplicate id, the tasks forming a cycle) before anything is stored |

Each run stores its own copy of the task graph, so a run stays readable and resumable regardless of what later happens to the pipeline.

**Schedules.** A pipeline's schedule and next run time are stored with it, and a one-second timer queues whatever is due. Nothing is kept in memory, so schedules survive a restart. After downtime a pipeline runs once, not once per missed turn. Cron expressions have the usual five fields (lists, ranges, steps, and month and weekday names) and are evaluated on the wall clock of the chosen time zone.

**Database upgrades.** Schema changes are a numbered list in `store.ts`; a database records how many it has applied and runs the rest when opened, so data from an earlier version of the app keeps working.

### API

| Method and path | Purpose |
| --- | --- |
| `GET /api/pipelines` | List pipelines with their latest run |
| `POST /api/pipelines` | Create a pipeline |
| `GET /api/pipelines/:id` | Pipeline with its run history |
| `PUT /api/pipelines/:id` | Replace a pipeline's name and tasks |
| `PUT /api/pipelines/:id/schedule` | `{ "everySeconds": 300 }` (10 to 604800), or `{ "cron": "0 2 * * *", "timeZone": "Europe/Berlin" }`, or `{ "everySeconds": null }` to turn off |
| `PUT /api/pipelines/:id/webhook` | `{ "enabled": true }` to turn the webhook on (add `"regenerate": true` for a new address), `{ "enabled": false }` to turn it off |
| `POST /api/hooks/:token` | The webhook: starts a run. An optional JSON body (64 KB at most) becomes `{{trigger.body}}` |
| `GET /api/secrets` | Secret names, when they last changed, and whether each can still be read with the current key (`readable`) |
| `PUT /api/secrets/:name` | `{ "value": "..." }` to add or replace a secret |
| `DELETE /api/secrets/:name` | Delete a secret |
| `DELETE /api/pipelines/:id` | Delete a pipeline and its history (refused while a run is active) |
| `POST /api/pipelines/:id/runs` | Queue a run |
| `GET /api/runs` | Run history across pipelines. Query: `status`, `pipelineId`, `limit` (max 100), `offset` |
| `GET /api/runs/:id` | Run with every task's state and attempt history |
| `POST /api/runs/:id/cancel` | Cancel a run |
| `POST /api/runs/:id/retry` | Continue a failed or cancelled run from the tasks that did not succeed |
| `GET /api/events` | Server-sent-events stream |

Fields the API does not know are rejected with an error, not ignored.

Creating a pipeline:

```json
{
  "name": "Image upload",
  "tasks": [
    { "id": "fetch", "type": "simulate", "config": { "durationMs": 1500, "failureRate": 0 } },
    { "id": "resize", "type": "simulate", "dependsOn": ["fetch"] },
    { "id": "scan", "type": "http", "config": { "url": "https://example.com/scan", "method": "POST", "headers": { "Authorization": "Bearer {{secrets.SCAN_KEY}}" }, "body": "{\"file\": {{trigger.body.file | json}}}", "expectedStatus": [200, 202] }, "dependsOn": ["fetch"], "retries": 2, "timeoutMs": 10000 },
    { "id": "publish", "type": "simulate", "dependsOn": ["resize", "scan"] }
  ]
}
```

## Tradeoffs

**One process, in-process execution.** The scheduler, the workers and the web server share a process. This is what makes a single command possible and keeps the scheduling logic easy to reason about. The cost is no horizontal scaling and no isolation between tasks and the server. Because the engine already treats the database as the source of truth, the path to separate workers is to have them claim tasks with a lease instead of the engine calling handlers directly; the scheduling rules would not change.

**SQLite through Node's built-in `node:sqlite`.** No native module to compile and no service to start, so `npm start` works on a clean machine. The module is still flagged experimental by Node (the startup warning is silenced), and SQLite allows one writer, which is fine for one process. All SQL is confined to `store.ts`, so moving to Postgres means rewriting one file.

**Resume after a crash means at-least-once execution.** A task interrupted by a restart runs again from the start, so real task implementations would need to be idempotent. The alternative, failing interrupted tasks, is safer for non-idempotent work but turns every deploy into failed runs. A per-task choice would be the right eventual answer.

**Tasks are simulated or HTTP calls, not arbitrary code.** The HTTP task is complete enough to call real APIs, and adding a task type is one handler function plus its config schema. Running user-supplied shell commands from a web form was deliberately left out: it needs isolation from the server that this single process does not have.

**Expressions are substitution, not a language.** There are lookups and one `| json` filter; no arithmetic, conditions or loops. Only HTTP tasks produce output, text responses are passed whole, and a response over 64 KB is cut off, which breaks JSON field lookups on it. Values are inserted as written, so building a URL from data means the data must already be safe for a URL.

**Secret redaction matches known forms only.** The stored value is removed from what a task reports whether it comes back as typed, JSON-escaped or percent-encoded as in a URL (in any mix), and where a response or error excerpt is cut short, the start of a secret left at the cut is removed too. A service that echoes it back in another form (base64, as in Basic auth, or hashed) would not be caught. Secrets are shared by all pipelines.

**A webhook address is its own password.** There is no signature check or sender allow-list; anyone holding the address can start runs, which is why it can be replaced. Calls are not rate-limited and each one queues a run. Because the server listens on this machine only by default, other systems can reach the webhook only if `HOST` is changed or a tunnel forwards to it; webhook calls are accepted under any host name for that reason.

**Fixed failure policy.** A failure stops its own branch and nothing else. There is no fail-fast option and no "run even if upstream failed" for cleanup tasks.

**Retrying continues the same run.** That keeps one record per execution and preserves finished work, but the run's start time is its first start, so a run retried an hour later shows an hour's duration, with the gap visible in the timeline. It also uses the task definitions the run started with, not later edits; "Run again" picks up edits.

**Cron follows the wall clock, including clock changes.** A time skipped when clocks go forward does not run that day, and a time repeated when they go back runs twice. Seconds and year fields, and extensions such as `L` or `#`, are not supported. A turn that falls while the previous run is still going is skipped, not queued. Interval schedules are measured from when the last turn fired and drift by up to the one-second timer tick.

**Edits are not versioned.** Saving replaces the definition. Past runs stay correct because they carry their own copy of the graph, but there is no history of what the pipeline used to be and no undo.

**Local only, no login.** The server listens on 127.0.0.1 by default because anyone who can reach it can create pipelines, and an HTTP task makes the server call any URL, including addresses only it can reach. Setting `HOST=0.0.0.0` exposes it to the network; do that only on a network you trust. A hosted version would need accounts and an allow-list for HTTP task targets.

With no login, the browser is what keeps other websites away from the API, so the server closes the two gaps a browser leaves. It answers only to `localhost`, `127.0.0.1` and `[::1]` (plus any names in `ALLOWED_HOSTS`, comma-separated), which stops a website whose name has been re-pointed at this machine (DNS rebinding). And it refuses any change that a browser says came from another site. With `HOST=0.0.0.0` and no `ALLOWED_HOSTS` it answers to any name. Webhook addresses are exempt from both checks.

**The single-server check uses a lock file holding the process id.** It clears itself after a crash, but in the rare case that the operating system has given the old id to an unrelated program, the app will refuse to start until `data/server.lock` is deleted.

**No process manager such as PM2.** Staying up is left to whatever starts the app. In Docker that is the restart policy in `compose.yaml`, and after any restart the app resumes interrupted runs by itself. With plain `npm start` nothing restarts it after a crash. PM2 would add that, plus log files and start-on-boot, but it means a global install and one more way to start the app, its start-on-boot does not work on Windows without an extra package, and its main feature, running several copies across CPU cores, cannot be used: the app has to run as exactly one process. On a server without Docker, PM2 with a single instance in fork mode (`node --import tsx server/index.ts`) would be a reasonable addition.

**Server-sent events with full snapshots.** SSE is one-directional, runs over plain HTTP and reconnects by itself, which is all this needs. Sending the whole run on each change keeps the client trivial and self-correcting, at the price of larger messages, more so now that snapshots carry task responses; very large pipelines would want deltas. Every browser receives every event because there are no users to scope them to. Each open tab holds one connection, and browsers allow about six per site over HTTP/1.1, so more than about five tabs on the app at once will stall.

**A timeout stops waiting, not necessarily the work.** The engine moves on when the time limit passes. Handlers that honour the abort signal (both built-in ones do) stop too; one that ignored it would keep running in the background with its result discarded.

**Retry backoff holds a worker slot.** Simple, and bounded by the short backoff. A heavily loaded system would release the slot and re-queue instead.

**Scheduling reads the database on every pass.** Clear and correct at this scale; with thousands of concurrent runs it would need an in-memory index of ready tasks. Likewise the pipeline list and the history page run a few extra queries per row. A pipeline's own page shows its latest 50 runs and bases its success rate on those; the run history page pages through all of them.

**No accounts.** "My pipelines" is everything in this instance.

**Tests cover the server in depth and the UI only along its main path.** The engine is where the subtle bugs live (ordering, concurrency limit, skip propagation, retries, timeouts, cancellation, crash recovery, queue order), and those are tested, along with retry-from-failure, schedules, history search, database upgrades, cron, expressions, secret encryption and redaction, the HTTP task against a local test server, the API over real HTTP (every endpoint except the event stream), and which callers the API refuses. Not covered by tests: the event stream and startup wiring (the single-server lock, key file creation, shutdown). In the browser, two automated tests cover the brief's main path: define a pipeline in the form, run it from the UI, see it go from running to succeeded without a reload, and see a failed run report its error and its skipped tasks. The rules that keep the run history list current are tested as plain functions. Everything else in the UI (cancel, schedules, webhooks, secrets, a server kill mid-run, reconnection) was checked by hand. CI runs the typecheck, the server tests, the build and the browser tests on every push to `main` and on every pull request.

**The graph view is a simple layered layout.** It orders nodes to reduce crossings and routes long edges around boxes, but it will not untangle a large dense graph, and there is no zoom or pan.

## What I would do next

In the order I would do them if this were going to production:

1. **Accounts and permissions.** Everything else on a shared server depends on it: who may see, run and edit which pipelines, and an audit trail of who did what. Secrets would be scoped to a user or team rather than shared by all pipelines.
2. **Workers in their own processes.** Today the server and the workers are one process, so a heavy task slows the UI and a crash stops everything. The engine already keeps all its state in the database, which is the property this needs: workers would claim tasks with the same guarded writes, and a lease with a heartbeat would replace "nothing is running after a restart".
3. **Postgres in place of SQLite**, once there is more than one process writing. `server/store.ts` is the only module that touches the database, so the change is contained there.
4. **Retention.** Nothing prunes old runs, and a 10-second schedule (the shortest the API accepts) writes about 8,600 a day. A per-pipeline "keep the last N runs or N days" setting, plus archiving a pipeline in place of deleting it with its history.
5. **Smaller live events.** Each event carries the whole run. Sending only what changed, and fetching task responses on demand, would matter for large pipelines.
6. **More control over failure.** A task that runs even when something upstream failed (cleanup, notification), a limit on how much of the worker pool one pipeline may take, and idempotency keys so that a retried HTTP task is safe to repeat.
7. **Task types that do real work.** A container or script task with resource limits. The handler interface is one function per type, but running arbitrary code safely is its own project.
8. **More browser tests**, for the paths now checked by hand.
