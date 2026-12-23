# Pipeline Runner

A small workflow automation system. A pipeline is a directed graph of tasks; you define it, queue it, and watch it run. Tasks start as soon as everything they depend on has succeeded, independent tasks run concurrently, and the UI updates live.

## Run it

Requires Node.js 22.13 or newer. Nothing else: no database server, no Docker, no native build step.

```
npm start
```

Then open http://localhost:3000.

On the first run this installs dependencies, builds the web UI, creates the SQLite database in `./data`, adds three example pipelines, and runs each of them once so there is run history to look at straight away:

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
| `npm run typecheck` | TypeScript check of server, shared code, tests and UI |

Settings are environment variables: `PORT` (default 3000), `HOST` (default `127.0.0.1`, so the app is reachable from this machine only), `DATA_DIR` (default `./data`), `MAX_CONCURRENT_TASKS` (default 4). To start from scratch, stop the server and delete `./data`.

One server per data folder: a second copy pointed at the same folder refuses to start. To run two side by side, give each its own, e.g. `DATA_DIR=./data2 PORT=3001 npm start`.

## Using it

- **Pipelines** (home page): every pipeline with its latest run's status, a per-status progress bar, when it started and how long it took. **Run** queues a new execution without leaving the page, **Cancel run** appears while a run is in progress, and **Delete** removes the pipeline and its history after a confirmation.
- **New pipeline**: name it, add tasks, and for each task pick which tasks it runs after. A graph preview updates as you type, and problems (missing ids, duplicate ids, dependency cycles) are listed before anything is saved. "Fill with an example" gives a working starting point.
- **Pipeline page**: the task graph, the definition, and the run history, with the same run, cancel and delete actions. It also shows the success rate, the average duration of successful runs and the last failure, and has:
  - **Edit**: change the name or tasks. Runs that already exist keep the tasks they started with.
  - **Duplicate**: open the builder pre-filled with a copy.
  - **Schedule**: run the pipeline automatically at a fixed interval (30 seconds to once a day). A scheduled turn is skipped if the previous run is still going.
- **Run history**: every run of every pipeline, newest first, updating live. Filter by status and pipeline (the filters are in the URL, so a view can be bookmarked) and page through older runs.
- **Run page**: the graph coloured by task state, and a table with each task's status, attempts, start time, finish time, duration, and what happened: the error if it failed, which upstream task caused it to be skipped, or what it is waiting for. A summary at the top names the failed tasks. A run in progress can be cancelled.
  - **Timeline**: one bar per attempt on a shared time axis, so it is visible what ran in parallel and where the time went.
  - **Attempt history**: a task that ran more than once lists every attempt with its own error.
  - **Retry unfinished tasks**: on a failed or cancelled run, continue the same run. Tasks that succeeded keep their result; failed, skipped and cancelled ones run again. **Run again** starts a fresh run from the beginning.

A task is one of two types:

- **Simulated work**: takes a set time and fails with a set probability. This is what makes it easy to exercise ordering, concurrency, retries and failure handling.
- **HTTP request**: calls a URL and fails on a network error or non-2xx response.

Each task also has a retry count and a per-attempt time limit.

## How it works

```
server/
  index.ts        wiring and startup
  app.ts          REST API + server-sent-events hub
  engine.ts       decides what runs next and executes it
  scheduler.ts    starts scheduled pipelines when they are due
  store.ts        SQLite persistence (the only module that touches the database)
  handlers.ts     what each task type does
  validation.ts   request validation
  seed.ts         example pipelines
shared/           types and graph logic used by both server and UI
web/src/          React UI
test/             engine, scheduler, storage, validation and API tests
```

One Node process serves the API, the event stream and the UI.

**Scheduling.** The database is the single source of truth; the engine holds no state except which task handlers are currently in flight. One function, `schedule()`, looks at every active run and does three things: marks tasks skipped if a dependency did not succeed, starts every pending task whose dependencies have all succeeded (up to the global concurrency limit), and settles the run when nothing is pending or running. It is called after every event that could change the answer (run queued, task finished, cancel, startup). Because it re-derives everything from stored state and is synchronous, it is safe to call any number of times and cannot start a task twice.

**Queueing.** Active runs are processed oldest first, so earlier runs get free slots before later ones. A run stays `queued` until its first task starts.

**Live updates.** The browser holds one server-sent-events connection. Every state change publishes a full snapshot of the affected run; pages fold those into what they fetched. On reconnect, pages refetch, which covers anything missed while disconnected. The header shows whether the connection is live.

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

**Schedules.** A pipeline's interval and next run time are stored with it, and a one-second timer queues whatever is due. Nothing is kept in memory, so schedules survive a restart. After downtime a pipeline runs once, not once per missed interval.

**Database upgrades.** Schema changes are a numbered list in `store.ts`; a database records how many it has applied and runs the rest when opened, so data from an earlier version of the app keeps working.

### API

| Method and path | Purpose |
| --- | --- |
| `GET /api/pipelines` | List pipelines with their latest run |
| `POST /api/pipelines` | Create a pipeline |
| `GET /api/pipelines/:id` | Pipeline with its run history |
| `PUT /api/pipelines/:id` | Replace a pipeline's name and tasks |
| `PUT /api/pipelines/:id/schedule` | `{ "everySeconds": 300 }` to schedule (10 to 604800), `{ "everySeconds": null }` to turn off |
| `DELETE /api/pipelines/:id` | Delete a pipeline and its history (refused while a run is active) |
| `POST /api/pipelines/:id/runs` | Queue a run |
| `GET /api/runs` | Run history across pipelines. Query: `status`, `pipelineId`, `limit` (max 100), `offset` |
| `GET /api/runs/:id` | Run with every task's state and attempt history |
| `POST /api/runs/:id/cancel` | Cancel a run |
| `POST /api/runs/:id/retry` | Continue a failed or cancelled run from the tasks that did not succeed |
| `GET /api/events` | Server-sent-events stream |

Creating a pipeline:

```json
{
  "name": "Image upload",
  "tasks": [
    { "id": "fetch", "type": "simulate", "config": { "durationMs": 1500, "failureRate": 0 } },
    { "id": "resize", "type": "simulate", "dependsOn": ["fetch"] },
    { "id": "scan", "type": "http", "config": { "url": "https://example.com/scan" }, "dependsOn": ["fetch"], "retries": 2, "timeoutMs": 10000 },
    { "id": "publish", "type": "simulate", "dependsOn": ["resize", "scan"] }
  ]
}
```

## Tradeoffs

**One process, in-process execution.** The scheduler, the workers and the web server share a process. This is what makes a single command possible and keeps the scheduling logic easy to reason about. The cost is no horizontal scaling and no isolation between tasks and the server. Because the engine already treats the database as the source of truth, the path to separate workers is to have them claim tasks with a lease instead of the engine calling handlers directly; the scheduling rules would not change.

**SQLite through Node's built-in `node:sqlite`.** No native module to compile and no service to start, so `npm start` works on a clean machine. The module is still flagged experimental by Node (the startup warning is silenced), and SQLite allows one writer, which is fine for one process. All SQL is confined to `store.ts`, so moving to Postgres means rewriting one file.

**Resume after a crash means at-least-once execution.** A task interrupted by a restart runs again from the start, so real task implementations would need to be idempotent. The alternative, failing interrupted tasks, is safer for non-idempotent work but turns every deploy into failed runs. A per-task choice would be the right eventual answer.

**Tasks are simulated or HTTP calls, not arbitrary code.** The exercise is about orchestration, so the effort went there. Adding a task type is one handler function plus its config schema. Running user-supplied shell commands from a web form was deliberately left out.

**Fixed failure policy.** A failure stops its own branch and nothing else. There is no fail-fast option and no "run even if upstream failed" for cleanup tasks.

**Retrying continues the same run.** That keeps one record per execution and preserves finished work, but the run's start time is its first start, so a run retried an hour later shows an hour's duration, with the gap visible in the timeline. It also uses the task definitions the run started with, not later edits; "Run again" picks up edits.

**Schedules are fixed intervals, not cron.** "Every 15 minutes" covers the common case with no expression parser and no time-zone questions; "at 02:00 on weekdays" is not expressible. Intervals are measured from when a run was queued, so they drift by up to the one-second timer tick, and a turn that falls while the previous run is still going is skipped, not queued.

**Edits are not versioned.** Saving replaces the definition. Past runs stay correct because they carry their own copy of the graph, but there is no history of what the pipeline used to be and no undo.

**Local only, no login.** The server listens on 127.0.0.1 by default because anyone who can reach it can create pipelines, and an HTTP task makes the server call any URL, including addresses only it can reach. Setting `HOST=0.0.0.0` exposes it to the network; do that only on a network you trust. A hosted version would need accounts and an allow-list for HTTP task targets.

**The single-server check uses a lock file holding the process id.** It clears itself after a crash, but in the rare case that the operating system has given the old id to an unrelated program, the app will refuse to start until `data/server.lock` is deleted.

**Server-sent events with full snapshots.** SSE is one-directional, runs over plain HTTP and reconnects by itself, which is all this needs. Sending the whole run on each change keeps the client trivial and self-correcting, at the price of larger messages; very large pipelines would want deltas. Every browser receives every event because there are no users to scope them to.

**A timeout stops waiting, not necessarily the work.** The engine moves on when the time limit passes. Handlers that honour the abort signal (both built-in ones do) stop too; one that ignored it would keep running in the background with its result discarded.

**Retry backoff holds a worker slot.** Simple, and bounded by the short backoff. A heavily loaded system would release the slot and re-queue instead.

**Scheduling reads the database on every pass.** Clear and correct at this scale; with thousands of concurrent runs it would need an in-memory index of ready tasks. Likewise the pipeline list and the history page run one extra query per row. A pipeline's own page shows its latest 50 runs and bases its success rate on those; the run history page pages through all of them.

**No accounts.** "My pipelines" is everything in this instance.

**Tests cover the server, not the UI.** The engine is where the subtle bugs live (ordering, concurrency limit, skip propagation, retries, timeouts, cancellation, crash recovery, queue order), and those are tested, along with retry-from-failure, schedules, history search, database upgrades, and the API over real HTTP (every endpoint except the event stream). Not covered by tests: the event stream, the HTTP task type actually calling a URL (only its validation), and startup wiring (the single-server lock, shutdown). The UI was checked by hand in a browser, including cancel, a server kill mid-run, and reconnection; there are no automated browser tests.

**The graph view is a simple layered layout.** It orders nodes to reduce crossings and routes long edges around boxes, but it will not untangle a large dense graph, and there is no zoom or pan.
