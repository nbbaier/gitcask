import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleScheduledEvent } from "../src/services/scheduler.ts";
import { applyMigrations } from "./helpers/migrations.ts";

describe("handleScheduledEvent change detection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  beforeEach(async () => {
    await applyMigrations(env.DB);
    await env.DB.prepare("DELETE FROM runs").run();
    await env.DB.prepare("DELETE FROM jobs").run();
    await env.DB.prepare("DELETE FROM repos").run();
  });

  it("skips unchanged repos without enqueueing a backup job", async () => {
    const now = new Date("2026-03-02T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const repoId = crypto.randomUUID();
    const ts = "2026-03-01T12:00:00.000Z";

    await env.DB.prepare(
      "INSERT INTO repos (id, owner, name, interval_minutes, enabled, last_pushed_at, last_backup_at, min_full_backup_days, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        repoId,
        "test-owner",
        "test-repo",
        60,
        1,
        "2026-03-01T12:00:00.000Z",
        "2026-03-01T12:05:00.000Z",
        7,
        ts,
        ts,
        ts
      )
      .run();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ pushed_at: "2026-03-01T12:00:00.000Z" }), {
        status: 200,
      })
    );

    const send = vi.fn();
    await handleScheduledEvent({ ...env, JOB_QUEUE: { send } as never });

    expect(send).not.toHaveBeenCalled();

    const jobCount = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM jobs WHERE repo_id = ?"
    )
      .bind(repoId)
      .first<{ count: number }>();
    expect(jobCount?.count).toBe(0);

    const runCount = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM runs WHERE repo_id = ?"
    )
      .bind(repoId)
      .first<{ count: number }>();
    expect(runCount?.count).toBe(0);

    const repo = await env.DB.prepare(
      "SELECT next_run_at FROM repos WHERE id = ?"
    )
      .bind(repoId)
      .first<{ next_run_at: string }>();
    expect(repo?.next_run_at).toBe("2026-03-02T13:00:00.000Z");
  });

  it("enqueues a backup when pushed_at changed", async () => {
    const now = new Date("2026-03-02T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const repoId = crypto.randomUUID();
    const ts = "2026-03-01T12:00:00.000Z";

    await env.DB.prepare(
      "INSERT INTO repos (id, owner, name, interval_minutes, enabled, last_pushed_at, last_backup_at, min_full_backup_days, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        repoId,
        "test-owner",
        "test-repo",
        60,
        1,
        "2026-03-01T12:00:00.000Z",
        "2026-03-01T12:05:00.000Z",
        7,
        ts,
        ts,
        ts
      )
      .run();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ pushed_at: "2026-03-02T08:00:00.000Z" }), {
        status: 200,
      })
    );

    const send = vi.fn();
    await handleScheduledEvent({ ...env, JOB_QUEUE: { send } as never });

    expect(send).toHaveBeenCalledTimes(1);

    const run = await env.DB.prepare(
      "SELECT status FROM runs WHERE repo_id = ?"
    )
      .bind(repoId)
      .first<{ status: string }>();
    expect(run).toBeNull();
  });

  it("skips a repo that already has an active job and advances next_run_at", async () => {
    const now = new Date("2026-03-02T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const repoId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const ts = "2026-03-01T12:00:00.000Z";
    const futureDeadline = "2026-03-02T13:00:00.000Z";

    await env.DB.prepare(
      "INSERT INTO repos (id, owner, name, interval_minutes, enabled, last_pushed_at, last_backup_at, min_full_backup_days, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        repoId,
        "test-owner",
        "test-repo",
        60,
        1,
        "2026-03-01T12:00:00.000Z",
        "2026-03-01T12:05:00.000Z",
        7,
        ts,
        ts,
        ts
      )
      .run();

    await env.DB.prepare(
      "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        jobId,
        repoId,
        "schedule",
        "active-key",
        "queued",
        1,
        futureDeadline,
        ts,
        ts
      )
      .run();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ pushed_at: "2026-03-02T08:00:00.000Z" }), {
        status: 200,
      })
    );

    const send = vi.fn();
    await handleScheduledEvent({ ...env, JOB_QUEUE: { send } as never });

    expect(send).not.toHaveBeenCalled();
    const jobs = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM jobs WHERE repo_id = ?"
    )
      .bind(repoId)
      .first<{ count: number }>();
    expect(jobs?.count).toBe(1);
    const repo = await env.DB.prepare(
      "SELECT next_run_at FROM repos WHERE id = ?"
    )
      .bind(repoId)
      .first<{ next_run_at: string }>();
    expect(repo?.next_run_at).toBe("2026-03-02T13:00:00.000Z");
  });
});

describe("handleScheduledEvent deadline sweep", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  beforeEach(async () => {
    await applyMigrations(env.DB);
    await env.DB.prepare("DELETE FROM runs").run();
    await env.DB.prepare("DELETE FROM jobs").run();
    await env.DB.prepare("DELETE FROM repos").run();
  });

  async function seed(
    deadlineAt: string,
    status: string
  ): Promise<{
    jobId: string;
    repoId: string;
  }> {
    const repoId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const ts = "2026-03-01T12:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        repoId,
        "test-owner",
        "sweep-repo",
        60,
        1,
        "2026-03-03T12:00:00.000Z",
        ts,
        ts
      )
      .run();
    await env.DB.prepare(
      "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        jobId,
        repoId,
        "schedule",
        `sweep-${jobId}`,
        status,
        1,
        deadlineAt,
        ts,
        ts
      )
      .run();
    return { jobId, repoId };
  }

  it("fails a queued job stuck past its deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-02T12:00:00.000Z"));
    const { jobId } = await seed("2026-03-02T10:00:00.000Z", "queued");

    await handleScheduledEvent({
      ...env,
      JOB_QUEUE: { send: vi.fn() } as never,
    });

    const job = await env.DB.prepare(
      "SELECT status, deadline_at FROM jobs WHERE id = ?"
    )
      .bind(jobId)
      .first<{ deadline_at: string | null; status: string }>();
    expect(job).toEqual({ status: "failed", deadline_at: null });
    const run = await env.DB.prepare("SELECT error FROM runs WHERE job_id = ?")
      .bind(jobId)
      .first<{ error: string }>();
    expect(run?.error).toBe(
      "Job stuck in queue past deadline (queue message lost or send failed)"
    );
  });

  it("leaves a queued job with a future deadline alone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-02T12:00:00.000Z"));
    const { jobId } = await seed("2026-03-02T13:00:00.000Z", "queued");

    await handleScheduledEvent({
      ...env,
      JOB_QUEUE: { send: vi.fn() } as never,
    });

    const job = await env.DB.prepare("SELECT status FROM jobs WHERE id = ?")
      .bind(jobId)
      .first<{ status: string }>();
    expect(job?.status).toBe("queued");
    const runs = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM runs WHERE job_id = ?"
    )
      .bind(jobId)
      .first<{ count: number }>();
    expect(runs?.count).toBe(0);
  });

  it("replaces a past-deadline queued job when the repo is also due", async () => {
    const now = new Date("2026-03-02T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const repoId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const ts = "2026-03-01T12:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO repos (id, owner, name, interval_minutes, enabled, last_pushed_at, last_backup_at, min_full_backup_days, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        repoId,
        "test-owner",
        "due-repo",
        60,
        1,
        "2026-03-01T12:00:00.000Z",
        "2026-03-01T12:05:00.000Z",
        7,
        ts,
        ts,
        ts
      )
      .run();
    await env.DB.prepare(
      "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        jobId,
        repoId,
        "schedule",
        "stuck-key",
        "queued",
        1,
        "2026-03-02T10:00:00.000Z",
        ts,
        ts
      )
      .run();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ pushed_at: "2026-03-02T08:00:00.000Z" }), {
        status: 200,
      })
    );
    const send = vi.fn();
    await handleScheduledEvent({ ...env, JOB_QUEUE: { send } as never });

    expect(send).toHaveBeenCalledTimes(1);
    const oldJob = await env.DB.prepare("SELECT status FROM jobs WHERE id = ?")
      .bind(jobId)
      .first<{ status: string }>();
    expect(oldJob?.status).toBe("failed");
    const queued = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM jobs WHERE repo_id = ? AND status = 'queued'"
    )
      .bind(repoId)
      .first<{ count: number }>();
    expect(queued?.count).toBe(1);
  });
});
