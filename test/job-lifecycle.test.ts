import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import {
  cancel,
  enqueueJob,
  markCompleted,
  markFailedByDeadline,
  recordFailure,
} from "../src/services/job-lifecycle.ts";
import { applyMigrations } from "./helpers/migrations.ts";

const UNIQUE_CONSTRAINT = /UNIQUE constraint failed/u;

async function seedRepo(
  owner = "race-owner",
  name = "race-repo"
): Promise<string> {
  const repoId = crypto.randomUUID();
  const ts = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(repoId, owner, name, 60, 1, ts, ts, ts)
    .run();
  return repoId;
}

async function seedJob(
  repoId: string,
  status: string,
  options: { attempt?: number; deadlineAt?: string; stage?: string } = {}
): Promise<string> {
  const jobId = crypto.randomUUID();
  const ts = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, stage, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(
      jobId,
      repoId,
      "manual",
      `key-${jobId}`,
      status,
      options.stage ?? null,
      options.attempt ?? 1,
      options.deadlineAt ?? ts,
      ts,
      ts
    )
    .run();
  return jobId;
}

function jsonRequest(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      Authorization: "Bearer test-admin-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

describe("job lifecycle", () => {
  beforeEach(async () => {
    await applyMigrations(env.DB);
    await env.DB.prepare("DELETE FROM artifacts").run();
    await env.DB.prepare("DELETE FROM runs").run();
    await env.DB.prepare("DELETE FROM jobs").run();
    await env.DB.prepare("DELETE FROM repos").run();
  });

  it("rejects a second active job for the same repo and allows a finished one", async () => {
    const repoId = await seedRepo();
    await seedJob(repoId, "queued");

    await expect(seedJob(repoId, "running")).rejects.toThrow(UNIQUE_CONSTRAINT);

    const finishedId = crypto.randomUUID();
    const ts = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        finishedId,
        repoId,
        "manual",
        "done-key",
        "completed",
        1,
        null,
        ts,
        ts
      )
      .run();

    const count = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM jobs WHERE repo_id = ?"
    )
      .bind(repoId)
      .first<{ count: number }>();
    expect(count?.count).toBe(2);
  });

  it("drops the job row when the queue rejects the first send", async () => {
    const repoId = await seedRepo();
    const db = drizzle(env.DB);
    const result = await enqueueJob(
      db,
      {
        send: () => Promise.reject(new Error("queue down")),
      } as never,
      repoId,
      "manual"
    );

    expect(result).toEqual({ ok: false, reason: "queue-failed" });
    const count = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM jobs WHERE repo_id = ?"
    )
      .bind(repoId)
      .first<{ count: number }>();
    expect(count?.count).toBe(0);
  });

  it("leaves a cancelled job in place when the first queue send fails", async () => {
    const repoId = await seedRepo();
    const db = drizzle(env.DB);
    const result = await enqueueJob(
      db,
      {
        send: async () => {
          const row = await env.DB.prepare(
            "SELECT id FROM jobs WHERE repo_id = ?"
          )
            .bind(repoId)
            .first<{ id: string }>();
          if (!row) {
            throw new Error("job row missing");
          }
          await cancel(db, row.id);
          throw new Error("queue down");
        },
      } as never,
      repoId,
      "manual"
    );

    expect(result).toEqual({ ok: false, reason: "queue-failed" });
    const job = await env.DB.prepare(
      "SELECT status FROM jobs WHERE repo_id = ?"
    )
      .bind(repoId)
      .first<{ status: string }>();
    expect(job?.status).toBe("failed");
    const runs = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM runs WHERE repo_id = ?"
    )
      .bind(repoId)
      .first<{ count: number }>();
    expect(runs?.count).toBe(1);
  });

  it("fails the job when a retry cannot be enqueued", async () => {
    const repoId = await seedRepo();
    const jobId = await seedJob(repoId, "running");
    const db = drizzle(env.DB);
    const result = await recordFailure(
      db,
      { send: () => Promise.reject(new Error("queue down")) } as never,
      jobId,
      "clone failed",
      1
    );

    expect(result).toMatchObject({
      ok: true,
      outcome: { kind: "gave-up", attempts: 1 },
    });
    const job = await env.DB.prepare("SELECT status FROM jobs WHERE id = ?")
      .bind(jobId)
      .first<{ status: string }>();
    expect(job?.status).toBe("failed");
    const run = await env.DB.prepare("SELECT error FROM runs WHERE job_id = ?")
      .bind(jobId)
      .first<{ error: string }>();
    expect(run?.error).toContain("Failed to re-enqueue retry");
  });

  it("records one run when completion and the deadline sweep overlap", async () => {
    const repoId = await seedRepo();
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const jobId = await seedJob(repoId, "running", { deadlineAt: past });
    const db = drizzle(env.DB);

    await Promise.all([
      markCompleted(db, jobId, 1),
      markFailedByDeadline(db, jobId),
    ]);

    const runs = await env.DB.prepare(
      "SELECT status FROM runs WHERE job_id = ?"
    )
      .bind(jobId)
      .all<{ status: string }>();
    const job = await env.DB.prepare("SELECT status FROM jobs WHERE id = ?")
      .bind(jobId)
      .first<{ status: string }>();

    expect(runs.results).toHaveLength(1);
    expect(job?.status).toBe(runs.results[0]?.status);
  });

  it("sends one retry message when two failure records overlap", async () => {
    const repoId = await seedRepo();
    const jobId = await seedJob(repoId, "running");
    const db = drizzle(env.DB);
    let calls = 0;
    const queue = {
      send: () => {
        calls += 1;
        return Promise.resolve();
      },
    };

    await Promise.all([
      recordFailure(db, queue as never, jobId, "clone failed", 1),
      recordFailure(db, queue as never, jobId, "clone failed", 1),
    ]);

    expect(calls).toBe(1);
    const job = await env.DB.prepare(
      "SELECT status, attempt FROM jobs WHERE id = ?"
    )
      .bind(jobId)
      .first<{ attempt: number; status: string }>();
    expect(job).toEqual({ status: "queued", attempt: 2 });
  });

  it("ignores a failure callback for an attempt that is no longer running", async () => {
    const repoId = await seedRepo();
    const jobId = await seedJob(repoId, "running", { attempt: 2 });
    const db = drizzle(env.DB);
    let calls = 0;
    const queue = {
      send: () => {
        calls += 1;
        return Promise.resolve();
      },
    };

    const result = await recordFailure(
      db,
      queue as never,
      jobId,
      "clone failed",
      1
    );

    expect(result).toEqual({ ok: false, reason: "attempt-mismatch" });
    expect(calls).toBe(0);
    const job = await env.DB.prepare(
      "SELECT status, attempt FROM jobs WHERE id = ?"
    )
      .bind(jobId)
      .first<{ attempt: number; status: string }>();
    expect(job).toEqual({ status: "running", attempt: 2 });
    const runs = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM runs WHERE job_id = ?"
    )
      .bind(jobId)
      .first<{ count: number }>();
    expect(runs?.count).toBe(0);
  });

  it("does not leave a stage on a job that completed during the progress report", async () => {
    const repoId = await seedRepo();
    const jobId = await seedJob(repoId, "running");
    const completeCtx = createExecutionContext();
    const progressCtx = createExecutionContext();

    await Promise.all([
      worker.fetch(
        jsonRequest(`/internal/jobs/${jobId}/complete`, {
          attempt: 1,
          job_id: jobId,
          success: true,
          sha256: "abc",
          size_bytes: 1,
          object_key: "repos/race-owner/race-repo/snapshots/a.tar.gz",
        }),
        env,
        completeCtx
      ),
      worker.fetch(
        jsonRequest(`/internal/jobs/${jobId}/progress`, { stage: "uploading" }),
        env,
        progressCtx
      ),
    ]);
    await waitOnExecutionContext(completeCtx);
    await waitOnExecutionContext(progressCtx);

    const job = await env.DB.prepare(
      "SELECT status, stage FROM jobs WHERE id = ?"
    )
      .bind(jobId)
      .first<{ stage: string | null; status: string }>();
    expect(job).toEqual({ status: "completed", stage: null });
  });
});
