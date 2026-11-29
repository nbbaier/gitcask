# Operations gotchas

The routine steps (secrets, migrations, deploy) are in the README's "Production Deployment" section. This file covers what the README doesn't: things that bit previous sessions.

## Wrangler and local dev

- Call the globally installed `wrangler`; the project-local copy lags behind.
- `wrangler dev` needs Docker with Buildx, because the worker defines a container binding (`BackupContainer`, image `./container/Dockerfile`).
- Docker runs via OrbStack: the active context should be `orbstack`, and `docker-buildx` must resolve (Homebrew plugin path in `~/.docker/config.json` `cliPluginsExtraDirs`).

## Bindings

`env.production` in `wrangler.jsonc` does **not** inherit top-level bindings: D1, R2, Queues, the container/DO binding, and vars. When you add a binding, add it in both places, otherwise production deploys without it. Wrangler only warns about this; it doesn't fail.

## Secrets

- `.dev.vars` holds the Worker secrets: `ADMIN_TOKEN` (same value as production), `GITHUB_PAT`, and `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`.
- `.env` holds the CLI config: `GITCASK_URL`, `GITCASK_TOKEN`. Bun loads it automatically.

## Migration `0004_jobs_active_repo_idx`

Deploy the Worker that handles an active-job conflict before applying this migration. The new `enqueueJob` inserts normally while the index is absent, and the manual trigger still rejects a second active job in application code. The previous Worker already has that pre-check but does not handle the `UNIQUE constraint failed` error. With the index in place, a second insert throws `UNIQUE constraint failed`: a manual trigger returns 500, and `handleScheduledEvent` throws inside the due-repo loop, so later repos in that tick are not scheduled.

Before creating the index, cancel or finish any repo that already has two `queued` or `running` jobs. `CREATE UNIQUE INDEX` fails if those rows exist.

A rollback of the Worker does not drop the index. Drop `jobs_active_repo_idx` by hand before deploying the old code:

```sql
DROP INDEX IF EXISTS jobs_active_repo_idx;
```

## Production checks

- Health: `curl -s https://gitcask.com/health`. Only D1 decides `ok` vs `degraded`. `container: "unreachable"` right after a deploy is a cold start, not an outage.
- Remote D1: `wrangler d1 execute gitcask-db --remote --env=production --command "..."`. Without `--env=production`, wrangler targets the top-level config.
- Logs: `wrangler tail --env=production`. Start it before triggering a backup and keep it running for the whole job (up to 15 min); a short-lived tail misses the consumer and callback logs.

## Verifying R2 objects

Verify backups through the S3 API (the same path the container uses), not with `wrangler r2 object get`. The wrangler CLI has shown a stale, divergent view of `gitcask-backups`, with missing keys and checksum mismatches on objects that were fine (#26). Run any S3 scratch script from the repo root so it resolves `@aws-sdk/client-s3`; the `aws` CLI isn't installed.
