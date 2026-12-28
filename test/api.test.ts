import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { runRetentionCleanup } from "../src/services/retention.ts";
import { applyMigrations } from "./helpers/migrations.ts";

function makeRequest(
  path: string,
  options: RequestInit = {},
  token = "test-admin-token"
): Request {
  const headers = new Headers(options.headers);
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return new Request(`http://localhost${path}`, {
    ...options,
    headers,
  });
}

describe("Gitcask API", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(async () => {
    await applyMigrations(env.DB);
    // Clean tables between tests
    await env.DB.prepare("DELETE FROM artifacts").run();
    await env.DB.prepare("DELETE FROM runs").run();
    await env.DB.prepare("DELETE FROM jobs").run();
    await env.DB.prepare("DELETE FROM repos").run();
  });

  describe("GET /health", () => {
    it("returns ok without auth", async () => {
      const req = new Request("http://localhost/health");
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string };
      expect(body.status).toBe("ok");
    });
  });

  describe("GET /", () => {
    it("returns the landing page without auth", async () => {
      const req = new Request("http://localhost/");
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const body = await res.text();
      expect(body).toContain("the repo");
      expect(body).toContain("gitcask");
    });
  });

  describe("Auth", () => {
    it("rejects requests without auth token", async () => {
      const req = makeRequest("/repos", { method: "GET" }, "");
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(401);
      await expect(res.json()).resolves.toEqual({ error: "Unauthorized" });
    });

    it("rejects malformed auth headers with the same response body", async () => {
      const req = makeRequest(
        "/repos",
        {
          headers: { Authorization: "Basic wrong-token" },
          method: "GET",
        },
        ""
      );
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(401);
      await expect(res.json()).resolves.toEqual({ error: "Unauthorized" });
    });

    it("rejects requests with invalid token", async () => {
      const req = makeRequest("/repos", { method: "GET" }, "wrong-token");
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(401);
      await expect(res.json()).resolves.toEqual({ error: "Unauthorized" });
    });
  });

  describe("GET /repos", () => {
    it("returns empty list initially", async () => {
      const req = makeRequest("/repos");
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual([]);
    });

    it("includes the latest run per repo", async () => {
      const repoId = crypto.randomUUID();
      const jobId = crypto.randomUUID();
      const olderRunId = crypto.randomUUID();
      const newerRunId = crypto.randomUUID();
      const ts = new Date().toISOString();

      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(repoId, "test-owner", "test-repo", 60, 1, ts, ts, ts)
        .run();

      await env.DB.prepare(
        "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(jobId, repoId, "schedule", "test-key", "completed", 1, ts, ts, ts)
        .run();

      await env.DB.prepare(
        "INSERT INTO runs (id, repo_id, job_id, status, started_at, finished_at, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(
          olderRunId,
          repoId,
          jobId,
          "completed",
          "2026-05-24T10:00:00.000Z",
          "2026-05-24T10:05:00.000Z",
          null,
          ts
        )
        .run();

      await env.DB.prepare(
        "INSERT INTO runs (id, repo_id, job_id, status, started_at, finished_at, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(
          newerRunId,
          repoId,
          jobId,
          "failed",
          "2026-05-24T12:00:00.000Z",
          "2026-05-24T12:01:00.000Z",
          "upload failed",
          ts
        )
        .run();

      const req = makeRequest("/repos");
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<{
        id: string;
        last_run: {
          status: string;
          started_at: string;
          finished_at: string;
          error: string;
        } | null;
      }>;

      expect(body).toHaveLength(1);
      expect(body[0]?.id).toBe(repoId);
      expect(body[0]?.last_run).toEqual({
        status: "failed",
        started_at: "2026-05-24T12:00:00.000Z",
        finished_at: "2026-05-24T12:01:00.000Z",
        error: "upload failed",
      });
    });

    it("returns null last_run when a repo has no runs", async () => {
      const repoId = crypto.randomUUID();
      const ts = new Date().toISOString();

      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(repoId, "test-owner", "test-repo", 60, 1, ts, ts, ts)
        .run();

      const req = makeRequest("/repos");
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<{ last_run: null }>;
      expect(body[0]?.last_run).toBeNull();
    });
  });

  describe("PATCH /repos/:id", () => {
    it("returns 404 for nonexistent repo", async () => {
      const req = makeRequest("/repos/nonexistent", {
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
      });
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(404);
    });

    it("updates an existing repo", async () => {
      // Insert a repo directly
      const id = crypto.randomUUID();
      const ts = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(id, "test-owner", "test-repo", 60, 1, ts, ts, ts)
        .run();

      const req = makeRequest(`/repos/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ interval_minutes: 30, enabled: false }),
      });
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        interval_minutes: number;
        enabled: number;
      };
      expect(body.interval_minutes).toBe(30);
      expect(body.enabled).toBeFalsy();
    });
  });

  describe("DELETE /repos/:id", () => {
    it("returns 404 for nonexistent repo", async () => {
      const req = makeRequest("/repos/nonexistent", { method: "DELETE" });
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(404);
    });

    it("deletes an existing repo", async () => {
      const id = crypto.randomUUID();
      const ts = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(id, "test-owner", "test-repo", 60, 1, ts, ts, ts)
        .run();

      const req = makeRequest(`/repos/${id}`, { method: "DELETE" });
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { deleted: boolean };
      expect(body.deleted).toBe(true);

      // Verify it's gone
      const check = await env.DB.prepare("SELECT * FROM repos WHERE id = ?")
        .bind(id)
        .first();
      expect(check).toBeNull();
    });

    it("rejects deletion while a job is running", async () => {
      const repoId = crypto.randomUUID();
      const jobId = crypto.randomUUID();
      const ts = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(repoId, "test-owner", "busy-repo", 60, 1, ts, ts, ts)
        .run();
      await env.DB.prepare(
        "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(jobId, repoId, "manual", "busy-key", "running", 1, ts, ts, ts)
        .run();

      const req = makeRequest(`/repos/${repoId}`, { method: "DELETE" });
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(409);
      const stillThere = await env.DB.prepare(
        "SELECT id FROM repos WHERE id = ?"
      )
        .bind(repoId)
        .first();
      expect(stillThere).not.toBeNull();
    });
  });

  describe("POST /repos/:id/trigger", () => {
    it("returns 404 for nonexistent repo", async () => {
      const req = makeRequest("/repos/nonexistent/trigger", {
        method: "POST",
      });
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(404);
    });

    it("enqueues a manual job instead of dispatching it directly", async () => {
      const repoId = crypto.randomUUID();
      const ts = new Date().toISOString();

      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(repoId, "test-owner", "test-repo", 60, 1, ts, ts, ts)
        .run();

      const req = makeRequest(`/repos/${repoId}/trigger`, {
        method: "POST",
      });
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(202);
      const body = (await res.json()) as { job_id: string; status: string };
      expect(body.status).toBe("queued");

      const job = await env.DB.prepare(
        "SELECT status, trigger_source, attempt FROM jobs WHERE id = ?"
      )
        .bind(body.job_id)
        .first<{ attempt: number; status: string; trigger_source: string }>();

      expect(job).toMatchObject({
        status: "queued",
        trigger_source: "manual",
        attempt: 1,
      });
    });

    it("accepts one of two overlapping manual triggers", async () => {
      const repoId = crypto.randomUUID();
      const ts = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(repoId, "test-owner", "trigger-race", 60, 1, ts, ts, ts)
        .run();

      const firstCtx = createExecutionContext();
      const secondCtx = createExecutionContext();
      const [first, second] = await Promise.all([
        worker.fetch(
          makeRequest(`/repos/${repoId}/trigger`, { method: "POST" }),
          env,
          firstCtx
        ),
        worker.fetch(
          makeRequest(`/repos/${repoId}/trigger`, { method: "POST" }),
          env,
          secondCtx
        ),
      ]);
      await waitOnExecutionContext(firstCtx);
      await waitOnExecutionContext(secondCtx);

      const statuses = [first.status, second.status].sort();
      expect(statuses).toEqual([202, 409]);
      const jobs = await env.DB.prepare(
        "SELECT COUNT(*) as count FROM jobs WHERE repo_id = ?"
      )
        .bind(repoId)
        .first<{ count: number }>();
      expect(jobs?.count).toBe(1);
    });
  });

  describe("GET /runs/:id", () => {
    it("returns 404 for nonexistent run", async () => {
      const req = makeRequest("/runs/nonexistent");
      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(404);
    });
  });

  describe("POST /internal/jobs/:id/complete", () => {
    it("handles successful backup callback", async () => {
      const repoId = crypto.randomUUID();
      const jobId = crypto.randomUUID();
      const ts = new Date().toISOString();

      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(repoId, "test-owner", "test-repo", 60, 1, ts, ts, ts)
        .run();

      await env.DB.prepare(
        "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(jobId, repoId, "manual", "test-key", "running", 1, ts, ts, ts)
        .run();

      const req = makeRequest(`/internal/jobs/${jobId}/complete`, {
        method: "POST",
        body: JSON.stringify({
          attempt: 1,
          job_id: jobId,
          success: true,
          sha256: "abc123",
          size_bytes: 1024,
          object_key: "repos/test-owner/test-repo/snapshots/test.tar.gz",
          metadata_key:
            "repos/test-owner/test-repo/snapshots/test_metadata.json",
          pushed_at: "2026-03-02T08:00:00.000Z",
        }),
      });

      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string };
      expect(body.status).toBe("completed");

      // Verify job is completed
      const job = await env.DB.prepare("SELECT status FROM jobs WHERE id = ?")
        .bind(jobId)
        .first<{ status: string }>();
      expect(job?.status).toBe("completed");

      // Verify run was created
      const run = await env.DB.prepare(
        "SELECT status FROM runs WHERE job_id = ?"
      )
        .bind(jobId)
        .first<{ status: string }>();
      expect(run?.status).toBe("completed");

      // Verify artifact was created
      const artifact = await env.DB.prepare(
        "SELECT sha256, size_bytes FROM artifacts WHERE repo_id = ?"
      )
        .bind(repoId)
        .first<{ sha256: string; size_bytes: number }>();
      expect(artifact?.sha256).toBe("abc123");
      expect(artifact?.size_bytes).toBe(1024);

      // Verify latest.json was written to R2
      const latest = await env.BUCKET.get(
        "repos/test-owner/test-repo/latest.json"
      );
      expect(latest).not.toBeNull();

      const repo = await env.DB.prepare(
        "SELECT last_pushed_at, last_backup_at FROM repos WHERE id = ?"
      )
        .bind(repoId)
        .first<{ last_backup_at: string; last_pushed_at: string }>();
      expect(repo?.last_pushed_at).toBe("2026-03-02T08:00:00.000Z");
      expect(repo?.last_backup_at).toBeTruthy();
    });

    it("handles failed callback with retry", async () => {
      const repoId = crypto.randomUUID();
      const jobId = crypto.randomUUID();
      const ts = new Date().toISOString();

      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(repoId, "test-owner", "test-repo", 60, 1, ts, ts, ts)
        .run();

      await env.DB.prepare(
        "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(jobId, repoId, "manual", "test-key", "running", 1, ts, ts, ts)
        .run();

      const req = makeRequest(`/internal/jobs/${jobId}/complete`, {
        method: "POST",
        body: JSON.stringify({
          attempt: 1,
          job_id: jobId,
          success: false,
          error: "git clone failed",
        }),
      });

      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; attempt: number };
      expect(body.status).toBe("retrying");
      expect(body.attempt).toBe(2);

      // Verify job is back to queued with incremented attempt
      const job = await env.DB.prepare(
        "SELECT status, attempt FROM jobs WHERE id = ?"
      )
        .bind(jobId)
        .first<{ status: string; attempt: number }>();
      expect(job?.status).toBe("queued");
      expect(job?.attempt).toBe(2);
    });

    it("accepts a complete callback that omits attempt", async () => {
      const repoId = crypto.randomUUID();
      const jobId = crypto.randomUUID();
      const ts = new Date().toISOString();

      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(repoId, "test-owner", "test-repo", 60, 1, ts, ts, ts)
        .run();

      await env.DB.prepare(
        "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(jobId, repoId, "manual", "test-key", "running", 2, ts, ts, ts)
        .run();

      const req = makeRequest(`/internal/jobs/${jobId}/complete`, {
        method: "POST",
        body: JSON.stringify({
          job_id: jobId,
          success: true,
          sha256: "abc123",
          size_bytes: 1024,
          object_key: "repos/test-owner/test-repo/snapshots/old.tar.gz",
        }),
      });

      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      const job = await env.DB.prepare("SELECT status FROM jobs WHERE id = ?")
        .bind(jobId)
        .first<{ status: string }>();
      expect(job?.status).toBe("completed");
      const artifact = await env.DB.prepare(
        "SELECT object_key FROM artifacts WHERE repo_id = ?"
      )
        .bind(repoId)
        .first<{ object_key: string }>();
      expect(artifact?.object_key).toBe(
        "repos/test-owner/test-repo/snapshots/old.tar.gz"
      );
    });

    it("rejects a failure callback for an earlier attempt", async () => {
      const repoId = crypto.randomUUID();
      const jobId = crypto.randomUUID();
      const ts = new Date().toISOString();

      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(repoId, "test-owner", "test-repo", 60, 1, ts, ts, ts)
        .run();

      await env.DB.prepare(
        "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(jobId, repoId, "manual", "test-key", "running", 2, ts, ts, ts)
        .run();

      const req = makeRequest(`/internal/jobs/${jobId}/complete`, {
        method: "POST",
        body: JSON.stringify({
          attempt: 1,
          job_id: jobId,
          success: false,
          error: "git clone failed",
        }),
      });

      const ctx = createExecutionContext();
      const res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(409);
      const job = await env.DB.prepare(
        "SELECT status, attempt FROM jobs WHERE id = ?"
      )
        .bind(jobId)
        .first<{ attempt: number; status: string }>();
      expect(job).toEqual({ status: "running", attempt: 2 });
    });
  });

  describe("runRetentionCleanup", () => {
    it("keeps recent artifacts, preserves the 7-day boundary, and caps older ones at 30", async () => {
      const currentTime = new Date("2026-03-28T12:00:00.000Z");
      vi.useFakeTimers();
      vi.setSystemTime(currentTime);

      const repoId = crypto.randomUUID();
      const jobId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      const ts = currentTime.toISOString();

      await env.DB.prepare(
        "INSERT INTO repos (id, owner, name, interval_minutes, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(repoId, "test-owner", "retention-repo", 60, 1, ts, ts, ts)
        .run();

      await env.DB.prepare(
        "INSERT INTO jobs (id, repo_id, trigger_source, idempotency_key, status, attempt, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(
          jobId,
          repoId,
          "manual",
          `retention-${repoId}`,
          "completed",
          1,
          ts,
          ts,
          ts
        )
        .run();

      await env.DB.prepare(
        "INSERT INTO runs (id, repo_id, job_id, status, started_at, finished_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
        .bind(runId, repoId, jobId, "completed", ts, ts, ts)
        .run();

      const repoPrefix = "repos/test-owner/retention-repo/snapshots";
      const retentionThreshold = new Date(
        currentTime.getTime() - 7 * 24 * 60 * 60 * 1000
      ).toISOString();
      const deletedObjectKey = `${repoPrefix}/delete-me.tar.gz`;
      const artifactRows = [
        {
          created_at: currentTime.toISOString(),
          object_key: `${repoPrefix}/recent.tar.gz`,
        },
        {
          created_at: retentionThreshold,
          object_key: `${repoPrefix}/boundary.tar.gz`,
        },
        ...Array.from({ length: 30 }, (_, index) => ({
          created_at: new Date(
            currentTime.getTime() - (8 + index) * 24 * 60 * 60 * 1000
          ).toISOString(),
          object_key: `${repoPrefix}/keep-${index}.tar.gz`,
        })),
        {
          created_at: new Date(
            currentTime.getTime() - 90 * 24 * 60 * 60 * 1000
          ).toISOString(),
          object_key: deletedObjectKey,
        },
      ];

      for (const artifact of artifactRows) {
        // biome-ignore lint/performance/noAwaitInLoops: test seeding of ordered rows
        await env.DB.prepare(
          "INSERT INTO artifacts (id, run_id, repo_id, object_key, sha256, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
        )
          .bind(
            crypto.randomUUID(),
            runId,
            repoId,
            artifact.object_key,
            "abc123",
            1024,
            artifact.created_at
          )
          .run();
        await env.BUCKET.put(artifact.object_key, "archive");
        await env.BUCKET.put(
          artifact.object_key.replace(".tar.gz", "_metadata.json"),
          "metadata"
        );
      }

      await runRetentionCleanup(env);

      const remainingArtifacts = await env.DB.prepare(
        "SELECT COUNT(*) as count FROM artifacts WHERE repo_id = ?"
      )
        .bind(repoId)
        .first<{ count: number }>();

      expect(remainingArtifacts?.count).toBe(32);

      const deletedArtifact = await env.DB.prepare(
        "SELECT id FROM artifacts WHERE object_key = ?"
      )
        .bind(deletedObjectKey)
        .first();
      expect(deletedArtifact).toBeNull();

      const deletedArchive = await env.BUCKET.get(deletedObjectKey);
      const deletedMetadata = await env.BUCKET.get(
        deletedObjectKey.replace(".tar.gz", "_metadata.json")
      );
      expect(deletedArchive).toBeNull();
      expect(deletedMetadata).toBeNull();

      const boundaryArtifact = await env.DB.prepare(
        "SELECT id FROM artifacts WHERE object_key = ?"
      )
        .bind(`${repoPrefix}/boundary.tar.gz`)
        .first();
      expect(boundaryArtifact).not.toBeNull();
    });
  });
});
