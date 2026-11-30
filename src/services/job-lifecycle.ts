import { and, eq, lte, or } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
// biome-ignore lint/performance/noNamespaceImport: schema is consumed as a namespace
import * as schema from "../db/schema.ts";
import type { Env, QueueMessage } from "../types.ts";

type DB = DrizzleD1Database;
type JobQueue = Env["JOB_QUEUE"];
type TriggerSource = QueueMessage["trigger_source"];

const MAX_ATTEMPTS = 4;
const DEADLINE_MS = 15 * 60 * 1000;
const retryBackoffMs = (attempt: number): number => 2 ** attempt * 1000;

const STUCK_QUEUE_ERROR =
  "Job stuck in queue past deadline (queue message lost or send failed)";
const DEADLINE_ERROR = "Job exceeded deadline without callback";

const computeDeadline = (fromMs = Date.now()): string =>
  new Date(fromMs + DEADLINE_MS).toISOString();

const now = (): string => new Date().toISOString();

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? error.cause.message : "";
    return `${error.message} ${cause}`;
  }
  return String(error);
}

function isActiveJobConflict(error: unknown): boolean {
  return errorText(error).includes("UNIQUE constraint failed");
}

interface JobRunSource {
  created_at: string;
  id: string;
  repo_id: string;
}

async function insertRun(
  db: DB,
  job: JobRunSource,
  timestamp: string,
  status: "completed" | "failed",
  error?: string
): Promise<string> {
  const runId = crypto.randomUUID();
  await db.insert(schema.runs).values({
    id: runId,
    repo_id: job.repo_id,
    job_id: job.id,
    status,
    started_at: job.created_at,
    finished_at: timestamp,
    ...(error === undefined ? {} : { error }),
    created_at: timestamp,
  });
  return runId;
}

async function missRunning(
  db: DB,
  jobId: string
): Promise<NotFound | WrongStatus<"not-running">> {
  const [job] = await db
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(eq(schema.jobs.id, jobId));
  if (!job) {
    return { ok: false, reason: "not-found" };
  }
  return { ok: false, reason: "not-running" };
}

export type EnqueueJobResult =
  | { ok: true; jobId: string }
  | { ok: false; reason: "active-job" | "queue-failed" };

export async function enqueueJob(
  db: DB,
  queue: JobQueue,
  repoId: string,
  triggerSource: TriggerSource
): Promise<EnqueueJobResult> {
  const jobId = crypto.randomUUID();
  const timestamp = now();
  const message: QueueMessage = {
    job_id: jobId,
    repo_id: repoId,
    idempotency_key: `${triggerSource}_${repoId}_${Date.now()}`,
    attempt: 1,
    trigger_source: triggerSource,
  };

  try {
    await db.insert(schema.jobs).values({
      id: jobId,
      repo_id: repoId,
      trigger_source: triggerSource,
      idempotency_key: message.idempotency_key,
      status: "queued",
      attempt: 1,
      deadline_at: computeDeadline(),
      created_at: timestamp,
      updated_at: timestamp,
    });
  } catch (error) {
    if (isActiveJobConflict(error)) {
      return { ok: false, reason: "active-job" };
    }
    throw error;
  }

  try {
    await queue.send(message);
  } catch (error) {
    await db
      .delete(schema.jobs)
      .where(
        and(
          eq(schema.jobs.id, jobId),
          eq(schema.jobs.status, "queued"),
          eq(schema.jobs.attempt, 1)
        )
      );
    console.error("[lifecycle] queue send failed", {
      job_id: jobId,
      error: errorText(error),
    });
    return { ok: false, reason: "queue-failed" };
  }

  return { ok: true, jobId };
}

interface NotFound {
  ok: false;
  reason: "not-found";
}

interface WrongStatus<S extends string> {
  ok: false;
  reason: S;
}

export type MarkRunningResult =
  | { ok: true }
  | NotFound
  | WrongStatus<"not-queued">
  | WrongStatus<"idempotency-mismatch">
  | WrongStatus<"attempt-mismatch">;

export async function markRunning(
  db: DB,
  jobId: string,
  expectedIdempotencyKey: string,
  expectedAttempt: number
): Promise<MarkRunningResult> {
  const timestamp = now();

  // Conditional UPDATE: only transitions if all preconditions still hold.
  // Closes the SELECT-then-UPDATE race a delayed duplicate queue message
  // could otherwise exploit.
  const updated = await db
    .update(schema.jobs)
    .set({
      status: "running",
      deadline_at: computeDeadline(),
      updated_at: timestamp,
    })
    .where(
      and(
        eq(schema.jobs.id, jobId),
        eq(schema.jobs.status, "queued"),
        eq(schema.jobs.idempotency_key, expectedIdempotencyKey),
        eq(schema.jobs.attempt, expectedAttempt)
      )
    )
    .returning({ id: schema.jobs.id });

  if (updated.length > 0) {
    return { ok: true };
  }

  const [job] = await db
    .select()
    .from(schema.jobs)
    .where(eq(schema.jobs.id, jobId));

  if (!job) {
    return { ok: false, reason: "not-found" };
  }
  if (job.status !== "queued") {
    return { ok: false, reason: "not-queued" };
  }
  if (job.idempotency_key !== expectedIdempotencyKey) {
    return { ok: false, reason: "idempotency-mismatch" };
  }
  return { ok: false, reason: "attempt-mismatch" };
}

export type MarkCompletedResult =
  | {
      ok: true;
      runId: string;
      repoId: string;
      finishedAt: string;
    }
  | NotFound
  | WrongStatus<"not-running">
  | WrongStatus<"attempt-mismatch">;

export async function markCompleted(
  db: DB,
  jobId: string,
  expectedAttempt: number
): Promise<MarkCompletedResult> {
  const [job] = await db
    .select()
    .from(schema.jobs)
    .where(eq(schema.jobs.id, jobId));

  if (!job) {
    return { ok: false, reason: "not-found" };
  }
  if (job.status !== "running") {
    return { ok: false, reason: "not-running" };
  }
  if (job.attempt !== expectedAttempt) {
    return { ok: false, reason: "attempt-mismatch" };
  }

  const timestamp = now();
  const updated = await db
    .update(schema.jobs)
    .set({
      status: "completed",
      stage: null,
      stage_updated_at: null,
      deadline_at: null,
      updated_at: timestamp,
    })
    .where(
      and(
        eq(schema.jobs.id, jobId),
        eq(schema.jobs.status, "running"),
        eq(schema.jobs.attempt, expectedAttempt)
      )
    )
    .returning({ id: schema.jobs.id });

  if (updated.length === 0) {
    return missRunning(db, jobId);
  }

  const runId = await insertRun(db, job, timestamp, "completed");
  return {
    ok: true,
    runId,
    repoId: job.repo_id,
    finishedAt: timestamp,
  };
}

export type FailureOutcome =
  | { kind: "retry"; nextAttempt: number; delayMs: number }
  | { kind: "gave-up"; repoId: string; attempts: number };

export type RecordFailureResult =
  | { ok: true; outcome: FailureOutcome }
  | NotFound
  | WrongStatus<"not-running">
  | WrongStatus<"attempt-mismatch">;

const terminalJobUpdate = {
  stage: null,
  stage_updated_at: null,
  deadline_at: null,
} as const;

export async function recordFailure(
  db: DB,
  queue: JobQueue,
  jobId: string,
  error: string,
  expectedAttempt: number
): Promise<RecordFailureResult> {
  const [job] = await db
    .select()
    .from(schema.jobs)
    .where(eq(schema.jobs.id, jobId));

  if (!job) {
    return { ok: false, reason: "not-found" };
  }

  if (job.status !== "running") {
    return { ok: false, reason: "not-running" };
  }
  if (job.attempt !== expectedAttempt) {
    return { ok: false, reason: "attempt-mismatch" };
  }

  const timestamp = now();
  const stillThisAttempt = and(
    eq(schema.jobs.id, jobId),
    eq(schema.jobs.status, "running"),
    eq(schema.jobs.attempt, expectedAttempt)
  );

  if (job.attempt < MAX_ATTEMPTS) {
    const nextAttempt = job.attempt + 1;
    const updated = await db
      .update(schema.jobs)
      .set({
        status: "queued",
        stage: null,
        stage_updated_at: null,
        attempt: nextAttempt,
        deadline_at: computeDeadline(),
        updated_at: timestamp,
      })
      .where(stillThisAttempt)
      .returning({ id: schema.jobs.id });

    if (updated.length === 0) {
      return missRunning(db, jobId);
    }

    const delayMs = retryBackoffMs(job.attempt);
    try {
      await queue.send(
        {
          job_id: jobId,
          repo_id: job.repo_id,
          idempotency_key: job.idempotency_key,
          attempt: nextAttempt,
          trigger_source: job.trigger_source,
        },
        { delaySeconds: Math.ceil(delayMs / 1000) }
      );
    } catch (sendError) {
      const failed = await db
        .update(schema.jobs)
        .set({
          status: "failed",
          ...terminalJobUpdate,
          updated_at: timestamp,
        })
        .where(
          and(
            eq(schema.jobs.id, jobId),
            eq(schema.jobs.status, "queued"),
            eq(schema.jobs.attempt, nextAttempt)
          )
        )
        .returning({
          id: schema.jobs.id,
          repo_id: schema.jobs.repo_id,
          created_at: schema.jobs.created_at,
        });

      const [failedJob] = failed;
      if (!failedJob) {
        return {
          ok: true,
          outcome: { kind: "retry", nextAttempt, delayMs },
        };
      }

      await insertRun(
        db,
        failedJob,
        timestamp,
        "failed",
        `Failed to re-enqueue retry: ${errorText(sendError)}`
      );
      return {
        ok: true,
        outcome: {
          kind: "gave-up",
          repoId: job.repo_id,
          attempts: job.attempt,
        },
      };
    }

    return { ok: true, outcome: { kind: "retry", nextAttempt, delayMs } };
  }

  const updated = await db
    .update(schema.jobs)
    .set({
      status: "failed",
      ...terminalJobUpdate,
      updated_at: timestamp,
    })
    .where(stillThisAttempt)
    .returning({ id: schema.jobs.id });

  if (updated.length === 0) {
    return missRunning(db, jobId);
  }

  await insertRun(db, job, timestamp, "failed", error);
  return {
    ok: true,
    outcome: {
      kind: "gave-up",
      repoId: job.repo_id,
      attempts: MAX_ATTEMPTS,
    },
  };
}

export type MarkFailedByDeadlineResult =
  | { ok: true }
  | NotFound
  | WrongStatus<"not-running">;

export async function markFailedByDeadline(
  db: DB,
  jobId: string
): Promise<MarkFailedByDeadlineResult> {
  const timestamp = now();

  const queued = await db
    .update(schema.jobs)
    .set({
      status: "failed",
      ...terminalJobUpdate,
      updated_at: timestamp,
    })
    .where(
      and(
        eq(schema.jobs.id, jobId),
        eq(schema.jobs.status, "queued"),
        lte(schema.jobs.deadline_at, timestamp)
      )
    )
    .returning({
      id: schema.jobs.id,
      repo_id: schema.jobs.repo_id,
      created_at: schema.jobs.created_at,
    });

  const [queuedJob] = queued;
  if (queuedJob) {
    await insertRun(db, queuedJob, timestamp, "failed", STUCK_QUEUE_ERROR);
    return { ok: true };
  }

  const running = await db
    .update(schema.jobs)
    .set({
      status: "failed",
      ...terminalJobUpdate,
      updated_at: timestamp,
    })
    .where(
      and(
        eq(schema.jobs.id, jobId),
        eq(schema.jobs.status, "running"),
        lte(schema.jobs.deadline_at, timestamp)
      )
    )
    .returning({
      id: schema.jobs.id,
      repo_id: schema.jobs.repo_id,
      created_at: schema.jobs.created_at,
    });

  const [runningJob] = running;
  if (runningJob) {
    await insertRun(db, runningJob, timestamp, "failed", DEADLINE_ERROR);
    return { ok: true };
  }

  return missRunning(db, jobId);
}

export type CancelResult =
  | { ok: true }
  | NotFound
  | WrongStatus<"already-completed">
  | WrongStatus<"already-failed">;

export async function cancel(db: DB, jobId: string): Promise<CancelResult> {
  const [job] = await db
    .select()
    .from(schema.jobs)
    .where(eq(schema.jobs.id, jobId));

  if (!job) {
    return { ok: false, reason: "not-found" };
  }
  if (job.status === "completed") {
    return { ok: false, reason: "already-completed" };
  }
  if (job.status === "failed") {
    return { ok: false, reason: "already-failed" };
  }

  const timestamp = now();
  const updated = await db
    .update(schema.jobs)
    .set({
      status: "failed",
      ...terminalJobUpdate,
      updated_at: timestamp,
    })
    .where(
      and(
        eq(schema.jobs.id, jobId),
        or(eq(schema.jobs.status, "queued"), eq(schema.jobs.status, "running"))
      )
    )
    .returning({ id: schema.jobs.id });

  if (updated.length === 0) {
    const [current] = await db
      .select({ status: schema.jobs.status })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, jobId));
    if (!current) {
      return { ok: false, reason: "not-found" };
    }
    if (current.status === "completed") {
      return { ok: false, reason: "already-completed" };
    }
    return { ok: false, reason: "already-failed" };
  }

  await insertRun(db, job, timestamp, "failed", "Manually cancelled");
  return { ok: true };
}
