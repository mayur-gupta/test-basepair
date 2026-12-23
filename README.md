# Pipeline Runner

A small workflow automation system. A pipeline is a directed graph of tasks; you define it, queue it, and watch it run. Tasks start as soon as everything they depend on has succeeded, independent tasks run concurrently, and the UI updates live.

## Run it

Requires Node.js 22.13 or newer. Nothing else: no database server, no Docker, no native build step.

```
npm start
```

Then open http://localhost:3000.

On the first run this installs dependencies, builds the web UI, creates the SQLite database in `./data`, and adds three example pipelines so there is something to run immediately:

| Example | What it shows |
| --- | --- |
| Nightly ETL | Fan-out and fan-in: three extracts run in parallel, later stages wait for them |
| Release | A flaky task (50% failure) that usually recovers through retries |
| Broken import | A task that always fails: its downstream tasks are skipped, the independent branch still finishes, the run ends as failed |

Other commands:

| Command | Purpose |
| --- | --- |
| `npm run dev` | Same app with hot reload for the UI and auto-restart for the server |
| `npm test` | Engine and validation tests (Node's built-in test runner) |
| `npm run typecheck` | TypeScript check of server, shared code, tests and UI |

Settings are environment variables: `PORT` (default 3000), `DATA_DIR` (default `./data`), `MAX_CONCURRENT_TASKS` (default 4). To start from scratch, stop the server and delete `./data`.

## Using it

- **Pipelines** (home page): every pipeline with its latest run's status, a per-status progress bar, when it started and how long it took. **Run** queues a new execution without leaving the page, **Cancel run** appears while a run is in progress, and **Delete** removes the pipeline and its history after a confirmation.
- **New pipeline**: name it, add tasks, and for each task pick which tasks it runs after. A graph preview updates as you type, and problems (missing ids, duplicate ids, dependency cycles) are listed before anything is saved. "Fill with an example" gives a working starting point.
- **Pipeline page**: the task graph, the definition, and the run history, with the same run, cancel and delete actions.
- **Run page**: the graph coloured by task state, and a table with each task's status, attempts, start time, finish time, duration, and what happened: the error if it failed, which upstream task caused it to be skipped, or what it is waiting for. A summary at the top names the failed tasks. A run in progress can be cancelled.

A task is one of two types:

- **Simulated work**: takes a set time and fails with a set probability. This is what makes it easy to exercise ordering, concurrency, retries and failure handling.
- **HTTP request**: calls a URL and fails on a network error or non-2xx response.

Each task also has a retry count and a per-attempt time limit.

## How it works

```
server/
  index.ts        wiring and startup
  app.ts          REST API + server-sent-events hub
  engine.ts       scheduler and executor
  store.ts        SQLite persistence (the only module that touches the database)
  handlers.ts     what each task type does
  validation.ts   request validation
  seed.ts         example pipelines
shared/           types and graph logic used by both server and UI
web/src/          React UI
test/             engine and validation tests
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
| A late or duplicate write | Every state change is a conditional update (`... WHERE status = 'running'`), so a finished task or run can never be overwritten. Multi-row changes run in a transaction |
| Invalid definitions | Rejected by the API with specific messages (unknown dependency, duplicate id, the tasks forming a cycle) before anything is stored |

Each run stores its own copy of the task graph, so a run stays readable and resumable regardless of what later happens to the pipeline.

### API

| Method and path | Purpose |
| --- | --- |
| `GET /api/pipelines` | List pipelines with their latest run |
| `POST /api/pipelines` | Create a pipeline |
| `GET /api/pipelines/:id` | Pipeline with its run history |
| `DELETE /api/pipelines/:id` | Delete a pipeline and its history (refused while a run is active) |
| `POST /api/pipelines/:id/runs` | Queue a run |
| `GET /api/runs/:id` | Run with every task's state |
| `POST /api/runs/:id/cancel` | Cancel a run |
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

**Fixed failure policy.** A failure stops its own branch and nothing else. There is no fail-fast option, no "run even if upstream failed" for cleanup tasks, and no way to re-run only the failed part of a run; "Run again" starts a fresh run.

**Server-sent events with full snapshots.** SSE is one-directional, runs over plain HTTP and reconnects by itself, which is all this needs. Sending the whole run on each change keeps the client trivial and self-correcting, at the price of larger messages; very large pipelines would want deltas. Every browser receives every event because there are no users to scope them to.

**A timeout stops waiting, not necessarily the work.** The engine moves on when the time limit passes. Handlers that honour the abort signal (both built-in ones do) stop too; one that ignored it would keep running in the background with its result discarded.

**Retry backoff holds a worker slot.** Simple, and bounded by the short backoff. A heavily loaded system would release the slot and re-queue instead.

**Scheduling reads the database on every pass.** Clear and correct at this scale; with thousands of concurrent runs it would need an in-memory index of ready tasks. Likewise the pipeline list runs one query per pipeline, and history shows the latest 50 runs without paging.

**Pipelines cannot be edited.** They are created and deleted. Editing would need versioning to keep past runs meaningful; runs already keep their own copy of the graph, which is the groundwork for that.

**No accounts.** "My pipelines" is everything in this instance.

**Tests cover the engine and validation, not the UI.** The scheduler is where the subtle bugs live (ordering, concurrency limit, skip propagation, retries, timeouts, cancellation, crash recovery, queue order), and those are tested. The UI was checked by hand in a browser, including cancel, a server kill mid-run, and reconnection; there are no automated browser tests.

**The graph view is a simple layered layout.** It orders nodes to reduce crossings and routes long edges around boxes, but it will not untangle a large dense graph, and there is no zoom or pan.
