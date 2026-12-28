import { and, eq, lte, or } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../db/schema.ts";
import { fetchGitHubRepo } from "../lib/github.ts";
import type { Env } from "../types.ts";
import { evaluateBackupNeed } from "./change-detection.ts";
import { enqueueJob, markFailedByDeadline } from "./job-lifecycle.ts";

type DB = DrizzleD1Database;

function advanceNextRunAt(
  repo: { interval_minutes: number },
  fromMs = Date.now()
): string {
  return new Date(fromMs + repo.interval_minutes * 60 * 1000).toISOString();
}

async function advanceRepo(
  db: DB,
  repo: { id: string; interval_minutes: number },
  timestamp: string
): Promise<void> {
  await db
    .update(schema.repos)
    .set({
      next_run_at: advanceNextRunAt(repo),
      updated_at: timestamp,
    })
    .where(eq(schema.repos.id, repo.id));
}

async function failJobsPastDeadline(db: DB, timestamp: string): Promise<void> {
  const staleJobs = await db
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(
      and(
        or(eq(schema.jobs.status, "running"), eq(schema.jobs.status, "queued")),
        lte(schema.jobs.deadline_at, timestamp)
      )
    );

  if (staleJobs.length > 0) {
    console.log("[scheduler] found jobs past deadline", {
      count: staleJobs.length,
    });
  }

  for (const job of staleJobs) {
    // biome-ignore lint/performance/noAwaitInLoops: stale-job updates are sequential D1 writes
    const result = await markFailedByDeadline(db, job.id);
    if (!result.ok) {
      console.log("[scheduler] could not mark stale job failed", {
        job_id: job.id,
        reason: result.reason,
      });
    }
  }
}

export async function handleScheduledEvent(env: Env): Promise<void> {
  const db = drizzle(env.DB);
  const timestamp = new Date().toISOString();

  console.log("[scheduler] cron tick");

  await failJobsPastDeadline(db, timestamp);

  const dueRepos = await db
    .select()
    .from(schema.repos)
    .where(
      and(
        eq(schema.repos.enabled, true),
        lte(schema.repos.next_run_at, timestamp)
      )
    );

  console.log("[scheduler] repos due for backup", { count: dueRepos.length });

  for (const repo of dueRepos) {
    // biome-ignore lint/performance/noAwaitInLoops: evaluate repos one at a time to pace GitHub API calls
    const github = await fetchGitHubRepo(repo.owner, repo.name, env.GITHUB_PAT);
    const decision = evaluateBackupNeed(
      repo,
      github.ok ? github.pushed_at : null
    );

    if (decision.action === "skip") {
      await advanceRepo(db, repo, timestamp);
      console.log("[scheduler] skipped unchanged repo", {
        repo: `${repo.owner}/${repo.name}`,
        pushed_at: decision.pushed_at,
      });
      continue;
    }

    console.log("[scheduler] backup needed", {
      repo: `${repo.owner}/${repo.name}`,
      reason: decision.reason,
    });

    const enqueued = await enqueueJob(db, env.JOB_QUEUE, repo.id, "schedule");
    if (!enqueued.ok) {
      console.log("[scheduler] skipped repo", {
        repo: `${repo.owner}/${repo.name}`,
        reason: enqueued.reason,
      });
      switch (enqueued.reason) {
        case "active-job":
          await advanceRepo(db, repo, timestamp);
          break;
        case "queue-failed":
          break;
        default: {
          const unexpected: never = enqueued.reason;
          throw new Error(`Unexpected enqueue failure: ${String(unexpected)}`);
        }
      }
      continue;
    }

    console.log("[scheduler] enqueued job", {
      job_id: enqueued.jobId,
      repo: `${repo.owner}/${repo.name}`,
    });

    await advanceRepo(db, repo, timestamp);
  }
}
