# gitcask state machines

Sweep of the application source on 2026-11-29. There is no XState machine in the repo. The explicit machines are the `jobs.status` and `jobs.stage` enums, with transitions in `src/services/job-lifecycle.ts` and `src/routes/callback.ts`. Everything else is implicit: a phase stored as several columns, a row that is only meaningful together with a queue message, or a flag derived per request.

Stately is not connected in this session, so there is no hosted diagram link. The checks below were run locally with the checker from [statelyai/skills](https://github.com/statelyai/skills/tree/main/skills/stately) (`stately-native-check`, XState 6.0.0-beta.3). Model-check results are not application proof. The application results are the tests named under each fixed bug.

## Coverage

| Area                               | Files               | What was read                                                   |
| ---------------------------------- | ------------------- | --------------------------------------------------------------- |
| `src/services/`                    | 5                   | Job lifecycle, scheduler, change detection, dispatch, retention |
| `src/routes/`                      | 5                   | Repos, jobs, runs, callbacks, health                            |
| `src/queue/`                       | 1                   | Queue consumer                                                  |
| `src/lib/`                         | 3                   | Auth, GitHub, webhook                                           |
| `src/db/`                          | 1                   | Schema                                                          |
| `container/`                       | 2                   | Backup process and worker callback delivery                     |
| `src/container.ts`, `src/index.ts` | 2                   | Durable Object proxy and worker entry                           |
| `cli/`                             | commands and client | HTTP client only; no lifecycle of its own                       |
| `src/landing/`                     | static page         | No stored phase                                                 |
| `scripts/r2-migrate-keys.ts`       | 1                   | One-shot script, not a backup lifecycle                         |

## Ranked candidates

| Rank | Machine              | Where                                                              | State                                                           | Risk   | Conflict                                                                                                                                       |
| ---- | -------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Job status           | `src/services/job-lifecycle.ts`, `jobs.status`, `jobs.attempt`     | `queued`, `running`, `completed`, `failed`                      | High   | Two in-flight writers both pass a status read and both insert a run. Fixed.                                                                    |
| 2    | Active-job admission | `jobs_active_repo_idx`, `enqueueJob`, manual trigger, scheduler    | 0 or 1 active job per repo                                      | High   | Scheduler and a second trigger both insert. Fixed.                                                                                             |
| 3    | Queue handoff        | `enqueueJob`, `recordFailure`, deadline sweep                      | Row `queued` with or without a message                          | High   | `queue.send` throws, or the process stops, after the row is written. Fixed.                                                                    |
| 4    | Stage                | `POST /internal/jobs/:id/progress`, `jobs.stage`                   | Six stage names, only meaningful while `running`                | High   | A progress write lands after completion and leaves a stage on a finished job. Fixed.                                                           |
| 5    | Container backup     | `container/server.ts`                                              | Accepted, then clone, archive, hash, upload, metadata, callback | Medium | One callback attempt used to be swallowed. Network and 5xx are now retried. A success that arrives after the deadline sweep is still rejected. |
| 6    | Repo schedule        | `repos.enabled`, `next_run_at`, `last_backup_at`, `last_pushed_at` | Due, skipped, or backed up                                      | Medium | Change detection is a pure function. The scheduler advances `next_run_at` when an active job blocks enqueue (#36).                             |
| 7    | Repo delete          | `DELETE /repos/:id`                                                | Repo present, or gone, while a job may still be running         | Medium | Delete used to remove rows under a live container. Active jobs now get 409. A new enqueue can still land after that check.                     |
| 8    | Run row              | `runs` inserted after the job `UPDATE`                             | Job terminal, run present or missing                            | Medium | A crash between the two statements leaves a terminal job with no run. Not closed.                                                              |
| 9    | Container debug log  | `recentJobs` in `container/server.ts`                              | Last 20 local labels                                            | Low    | The log can disagree with `jobs.status`. It is not the source of truth.                                                                        |
| 10   | Container process    | `BackupContainer` `running` flag                                   | Stopped or started                                              | Low    | One owner, two phases, no stored combination beyond the flag. Left as is.                                                                      |
| 11   | Run status enum      | `runs.status` includes `running`                                   | Writers only insert `completed` or `failed`                     | Low    | `running` is not reachable.                                                                                                                    |
| 12   | Retention            | `src/services/retention.ts`                                        | R2 object, then its row                                         | Low    | A crash after the object delete leaves a row until the next tick, which deletes it again.                                                      |

Health (`ok` / `degraded`) and the webhook are computed per call. They are not machines.

## Job status

Values: `jobs.status` plus `jobs.attempt` (1–4) and `jobs.deadline_at`. `markRunning` was already a conditional update. The other writers were a read, then an update by id. That is the bug the tests and the checker both hit.

### Transitions

| State                   | Event                                        | Guard                                                           | Next        | Effects                                                                                                              | Deciding lines                                                            |
| ----------------------- | -------------------------------------------- | --------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| (none)                  | Enqueue                                      | Partial unique index allows the insert                          | `queued`    | Insert, then `queue.send`. Delete the row if send throws                                                             | `src/services/job-lifecycle.ts:96-124`                                    |
| `queued`                | Queue delivery                               | Status, idempotency key, and attempt still match                | `running`   | Refresh `deadline_at`                                                                                                | `src/services/job-lifecycle.ts:160-176`                                   |
| `queued`                | Deadline sweep                               | `deadline_at` is due and status is still `queued`               | `failed`    | Run error: stuck in queue                                                                                            | `src/services/job-lifecycle.ts:420-444`                                   |
| `running`               | Dispatch or callback failure, attempt &lt; 4 | Status still `running` and the callback names that same attempt | `queued`    | Delayed queue message. A replay for an older attempt is rejected. If that send throws, the same row becomes `failed` | `src/services/job-lifecycle.ts:294-382`                                   |
| `running`               | Failure, attempt = 4                         | Same attempt still `running`                                    | `failed`    | Run stores the error                                                                                                 | `src/services/job-lifecycle.ts:385-407`                                   |
| `running`               | Success callback                             | Status still `running` and the callback names that same attempt | `completed` | One run, then artifact and `latest.json`                                                                             | `src/services/job-lifecycle.ts:223-244`, `src/routes/callback.ts:174-193` |
| `running`               | Deadline sweep                               | `deadline_at` is due and status is still `running`              | `failed`    | Run error: no callback                                                                                               | `src/services/job-lifecycle.ts:447-471`                                   |
| `queued` or `running`   | Cancel                                       | Status still `queued` or `running`                              | `failed`    | Run error: manually cancelled                                                                                        | `src/services/job-lifecycle.ts:499-512`                                   |
| `completed` or `failed` | Any of the above                             | The conditional update matches nothing                          | unchanged   | `409` or `not-running` / `already-*`                                                                                 | The `where` clauses above                                                 |

### Invariants

- A job has one terminal run from these transitions.
- Once `completed` or `failed`, a later callback, cancel, or sweep does not change `status`.
- A retry send that throws does not leave the job `queued` with no message.
- `attempt` increases by one per successful requeue, and only one requeue message is sent.

### Reachable invalid states, before the fix

Confirmed in the app, then in the model.

Overlapping `markCompleted` and `markFailedByDeadline` inserted two runs on 25 of 25 trials. The job status was whichever update landed last. `cancel` and `recordFailure` had the same shape: a status read, then an update by id that did not repeat the status. Two overlapping `recordFailure` calls both sent a queue message, 25 of 25 trials.

Checker, pre-fix model, 13 configurations and 30 steps, both rules broken. Shortest path: `A_ARM_COMPLETE`, `B_ARM_CANCEL`, `A_COMMIT_COMPLETE`, `B_COMMIT_CANCEL`.

Checker, current model, 11 configurations and 28 steps. `OneRun` holds. `NoClobber` holds because the fixed commits no longer write over a status they did not match. Compare: both rules fixed, none still broken, none broken by the fix.

Application replay, after the fix: `test/job-lifecycle.test.ts` ("records one run when completion and the deadline sweep overlap", "sends one retry message when two failure records overlap"). `bun run test` — 44 passed. The replay drives `markCompleted`, `markFailedByDeadline`, and `recordFailure`, which the callback route and the scheduler call.

## Active-job admission

The phase is not a column. It is "this repo has a `queued` or `running` row". Manual trigger used to read, then insert. The scheduler did not read. The database did not constrain it.

### Transitions

| State                                      | Event                       | Guard                                          | Next           | Effects                          | Deciding lines                                                   |
| ------------------------------------------ | --------------------------- | ---------------------------------------------- | -------------- | -------------------------------- | ---------------------------------------------------------------- |
| No active job                              | Manual trigger or scheduler | Insert survives `jobs_active_repo_idx`         | One active job | Queue message                    | `src/db/schema.ts:59-61`, `src/services/job-lifecycle.ts:96-114` |
| One active job                             | Manual trigger              | Pre-check, or the index if the pre-check races | No new row     | `409`                            | `src/routes/repos.ts:302-314`, `src/routes/repos.ts:339-342`     |
| One active job                             | Scheduler                   | Index conflict                                 | No new row     | Log, still advance `next_run_at` | `src/services/scheduler.ts:102-116`                              |
| Active job reaches `completed` or `failed` | Terminal transition         | The row leaves the partial index               | No active job  | The repo can be enqueued again   | The status updates above                                         |

### Invariant

At most one `queued` or `running` job per repo. Retries update that same row, so they do not violate the index.

### Reachable invalid state, before the fix

Two schedules, or two triggers that both pass the read, insert two active jobs. Duplicate container work and two writers of `latest.json`.

Checker, pre-fix model, 15 configurations and 48 steps. `OneActive` broken. Shortest path: `SCHEDULE`, `SCHEDULE`.

Checker, current model, 8 configurations and 24 steps. `OneActive` holds. Compare: fixed, nothing else broken.

Application replay: a second raw `INSERT` of an active job throws `UNIQUE constraint failed` (`test/job-lifecycle.test.ts`). Two overlapping `POST /repos/:id/trigger` calls return 202 and 409 and leave one row (`test/api.test.ts`). A due repo that already has a live job does not get a second message, and `next_run_at` still advances (`test/scheduler.test.ts`).

## Queue handoff and the deadline sweep

`deadline_at` is set for every `queued` and `running` job (15 minutes, refreshed when the job starts or is requeued). Retry delays are at most 8 seconds.

| State                            | Event                   | Guard                                         | Next           | Effects                                                                                                                                               |
| -------------------------------- | ----------------------- | --------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inserted, message not sent       | `queue.send` throws     | The row is still `queued` on attempt 1        | Row deleted    | A job another writer already changed is left in place. Caller gets `queue-failed` (`503` on manual trigger; scheduler does not advance `next_run_at`) |
| `queued`, message never arrives  | Cron, `deadline_at` due | Status still `queued` and deadline still due  | `failed`       | Run: "Job stuck in queue past deadline (queue message lost or send failed)"                                                                           |
| `running`, no callback           | Cron, `deadline_at` due | Status still `running` and deadline still due | `failed`       | Run: "Job exceeded deadline without callback"                                                                                                         |
| `queued`, deadline in the future | Cron                    | Deadline predicate misses                     | Stays `queued` | No run                                                                                                                                                |

The sweep runs before enqueue (`src/services/scheduler.ts:67`), so a due repo whose only active job is already past its deadline is failed and then replaced on that tick.

Invariant: a `queued` job past `deadline_at` does not stay `queued`, and a failed `queue.send` on first enqueue does not leave a `queued` row behind. A job another writer already changed stays as that writer left it.

Application tests: `test/job-lifecycle.test.ts` (send throws on enqueue; send throws on retry) and `test/scheduler.test.ts` (stuck queued job fails, fresh queued job stays, past-deadline job is replaced when the repo is due).

## Stage

Stages, in container order: `cloning`, `archiving`, `hashing`, `uploading`, `fetching_metadata`, `uploading_metadata`. The container may report them out of order. A report is stored only while `jobs.status` is still `running` (`src/routes/callback.ts:42-61`). Completion clears `stage`.

Invariant: a `completed` job has `stage` null.

Before the fix, progress updated by id after reading `running`. Overlapping progress and complete left `stage = uploading` on a `completed` job, 25 of 25 trials. A sequential progress-then-complete already cleared the stage, so this was the overlap.

Checker, pre-fix model, 7 configurations and 16 steps. `NoStageOnCompleted` broken. Path: `ARM_COMPLETE`, `ARM_PROGRESS`, `COMMIT_COMPLETE`, `COMMIT_PROGRESS`.

Checker, current model, 6 configurations and 15 steps. The rule holds. Compare: fixed.

Application replay: `test/job-lifecycle.test.ts` ("does not leave a stage on a job that completed during the progress report"), through `POST /internal/jobs/:id/progress` and `POST /internal/jobs/:id/complete`.

## Container backup

Local phases in `processBackup`: clone, archive, hash, upload, fetch metadata, upload metadata, callback. `recentJobs` is a 20-entry debug log. Progress and the final callback go through `postWorkerJson` (`container/callback.ts:1-35`): three attempts, retry on network errors and HTTP 5xx, no retry on 4xx.

Invariant intended: a finished upload eventually becomes a `completed` job with an artifact, or a `failed` job if the backup itself failed.

A complete callback from the current container names the attempt it was given. `recordFailure` and `markCompleted` apply only while that attempt is still `running`, so a retried failure that arrives after the next attempt has started does not fail the new attempt. A callback that omits `attempt`, which the previous container image does, uses the attempt stored on the running job.

What still does not hold: if every callback attempt fails, the job stays `running` until the deadline sweep marks it failed. The tarball can already be in R2 with no artifact row. A success body that arrives after that sweep is rejected, because the job is no longer `running`. Tests cover the retry helper (`test/container-callback.test.ts`), not a live container.

## Repo schedule

`evaluateBackupNeed` (`src/services/change-detection.ts:18-42`) does not store a phase. Given the repo columns and GitHub `pushed_at`:

| Condition                                     | Decision                    |
| --------------------------------------------- | --------------------------- |
| No `last_backup_at`                           | Run, `first_backup`         |
| Last backup older than `min_full_backup_days` | Run, `periodic_full_backup` |
| GitHub `pushed_at` missing                    | Run, `github_unreachable`   |
| `last_pushed_at` equals current `pushed_at`   | Skip, advance `next_run_at` |
| Otherwise                                     | Run, `changes_detected`     |

`enabled = false` keeps the repo out of the due query. Disabling does not cancel a job already `queued` or `running`.

## Repo delete

`DELETE /repos/:id` returns 409 when a `queued` or `running` job exists and leaves the repo in place (`src/routes/repos.ts:229-241`). Test: `test/api.test.ts` ("rejects deletion while a job is running").

The check and the delete are still two steps. An enqueue that commits after the check and before the delete can remove a new job while its queue message is in flight. That window is not closed.

## What was fixed, by issue

| Issue | Bug                                                           | Fix                                                                                                                  |
| ----- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| #39   | Overlapping complete, failure, deadline, cancel, and progress | Conditional `UPDATE`s; a run or retry message is written only when the update matches                                |
| #36   | Two active jobs per repo                                      | Partial unique index; trigger returns 409; scheduler skips and still advances `next_run_at`                          |
| #40   | `queued` row with no message                                  | Delete the row if the first send throws; fail the job if a retry send throws; sweep `queued` jobs past `deadline_at` |
| #41   | Callback posted once                                          | Retry network errors and 5xx, up to three attempts                                                                   |
| #42   | Delete under a live backup                                    | 409 while a job is `queued` or `running`                                                                             |

## Still reachable

These are not fixed.

1. **Success after the deadline.** The sweep sets `failed` with "Job exceeded deadline without callback". A later success callback gets `not-running` and does not write an artifact. The container is not stopped. Retrying the callback only helps if a try succeeds before the deadline.
2. **Crash between the job update and the run insert.** D1 has no interactive transaction here. A terminal job can exist with no run row. The same gap sits between `markCompleted` and the artifact / `latest.json` writes in `recordSuccessfulBackup`.
3. **Delete versus a new enqueue**, described above.
4. **Stage order while `running`.** A late `cloning` report overwrites `uploading`. Both reports are legal while the job is running.
5. **`runs.status = running`** is in the schema and is never written.

## Checker reproduction

From a checkout of `statelyai/skills` at `skills/stately`:

```sh
sh scripts/stately-check check Flow.json --rules before.rules.json --out before-run --json
sh scripts/stately-check check Flow.json --rules after.rules.json --out after-run --json
sh scripts/stately-check compare before-run after-run
```

The models are in `docs/state-machines/{terminal,admission,progress}/`. Each directory has `Flow.json`, `before.rules.json`, and `after.rules.json`. They are estimates of the source, including the pre-fix commits. The current-code rules are the `after.rules.json` files. The configuration and step counts above come from the local `check-report.json` for those inputs. The run directories are not committed; pass a new empty directory to `--out`.

No Stately connection was available, so nothing was saved to a Stately project. To view a diagram, import the `Flow.json` config into the Stately editor. In Claude Code, run `/mcp` and authenticate `stately`. In Codex, run `codex mcp login stately`.
