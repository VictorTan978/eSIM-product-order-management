import { randomUUID } from 'node:crypto';
import { Prisma, type Job } from '@prisma/client';
import type { DbOrTx } from '../lib/db.js';

/**
 * Transactional outbox / job queue in Postgres.
 *  - enqueue() is called inside the same transaction as the domain change, so a job can never be
 *    lost (order saved but job missing) or orphaned (job for an order that rolled back).
 *  - "activeKey" is UNIQUE while a job is PENDING/RUNNING: enqueueing the same dedupeKey twice is a no-op.
 *  - claim() uses FOR UPDATE SKIP LOCKED so several workers never take the same job, and re-claims
 *    RUNNING jobs whose lock expired (a worker that crashed mid-job).
 */
export interface EnqueueInput {
  type: string;
  payload: Record<string, unknown>;
  dedupeKey?: string;
  runAt?: Date;
  maxAttempts?: number;
}

export async function enqueue(db: DbOrTx, input: EnqueueInput): Promise<boolean> {
  const id = randomUUID();
  const rows = await db.$executeRaw`
    INSERT INTO "Job" ("id", "type", "payload", "dedupeKey", "activeKey", "status", "runAt", "maxAttempts", "attempts", "createdAt")
    VALUES (${id}, ${input.type}, ${JSON.stringify(input.payload)}::jsonb, ${input.dedupeKey ?? null},
            ${input.dedupeKey ?? null}, 'PENDING', ${input.runAt ?? new Date()}, ${input.maxAttempts ?? 10}, 0, now())
    ON CONFLICT ("activeKey") DO NOTHING`;
  return rows === 1;
}

export async function claim(
  db: DbOrTx,
  opts: { workerId: string; limit?: number; lockMs?: number; types?: string[]; now?: Date },
): Promise<Job[]> {
  const now = opts.now ?? new Date();
  const lockedUntil = new Date(now.getTime() + (opts.lockMs ?? 60_000));
  const typeFilter = opts.types?.length ? Prisma.sql`AND "type" IN (${Prisma.join(opts.types)})` : Prisma.empty;
  return db.$queryRaw<Job[]>`
    UPDATE "Job" SET "status" = 'RUNNING', "lockedBy" = ${opts.workerId}, "lockedUntil" = ${lockedUntil},
                     "attempts" = "attempts" + 1
    WHERE "id" IN (
      SELECT "id" FROM "Job"
      WHERE ((("status" = 'PENDING' AND "runAt" <= ${now}) OR ("status" = 'RUNNING' AND "lockedUntil" < ${now})))
        ${typeFilter}
      ORDER BY "runAt", "createdAt"
      LIMIT ${opts.limit ?? 10}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING *`;
}

/** Only the worker that still holds the lock may finish the job (a crashed worker's late write is ignored). */
export async function complete(db: DbOrTx, job: Pick<Job, 'id' | 'lockedBy'>): Promise<void> {
  await db.job.updateMany({
    where: { id: job.id, status: 'RUNNING', lockedBy: job.lockedBy },
    data: { status: 'SUCCEEDED', activeKey: null, completedAt: new Date(), lockedUntil: null, lastError: null },
  });
}

export async function retryLater(
  db: DbOrTx,
  job: Pick<Job, 'id' | 'lockedBy'>,
  runAt: Date,
  error: string,
  countAttempt = true,
): Promise<void> {
  await db.job.updateMany({
    where: { id: job.id, status: 'RUNNING', lockedBy: job.lockedBy },
    data: {
      status: 'PENDING',
      runAt,
      lastError: error.slice(0, 2000),
      lockedBy: null,
      lockedUntil: null,
      ...(countAttempt ? {} : { attempts: { decrement: 1 } }),
    },
  });
}

export async function failJob(db: DbOrTx, job: Pick<Job, 'id' | 'lockedBy'>, error: string): Promise<void> {
  await db.job.updateMany({
    where: { id: job.id, status: 'RUNNING', lockedBy: job.lockedBy },
    data: { status: 'FAILED', activeKey: null, lastError: error.slice(0, 2000), completedAt: new Date(), lockedUntil: null },
  });
}

/** Exponential backoff with a cap: 5s, 10s, 20s, ... up to 15 min. */
export function backoffMs(attempt: number, baseMs = 5_000, capMs = 15 * 60_000): number {
  if (attempt < 1) return baseMs;
  return Math.min(capMs, baseMs * 2 ** (attempt - 1));
}
