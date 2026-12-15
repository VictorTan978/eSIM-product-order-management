import type { Job } from '@prisma/client';
import type { Db } from '../lib/db.js';
import { backoffMs, claim, complete, failJob, retryLater } from './queue.js';

/** Throw from a handler to retry later without it being an error (e.g. waiting on a webhook). */
export class RetryLater extends Error {
  constructor(public readonly delayMs: number, message = 'retry later', public readonly countsAsAttempt = true) {
    super(message);
  }
}

/** Throw from a handler when retrying cannot help (bad payload, business rule). */
export class PermanentFailure extends Error {}

export type JobHandler = (job: Job) => Promise<void>;
export type HandlerMap = Record<string, JobHandler>;

export interface WorkerOptions {
  workerId?: string;
  types?: string[];
  batchSize?: number;
  lockMs?: number;
  log?: (msg: string, extra?: unknown) => void;
}

/** Claims and runs one batch of due jobs. Returns how many jobs were processed. */
export async function runOnce(db: Db, handlers: HandlerMap, opts: WorkerOptions = {}): Promise<number> {
  const workerId = opts.workerId ?? `worker-${process.pid}`;
  const jobs = await claim(db, {
    workerId,
    limit: opts.batchSize ?? 20,
    lockMs: opts.lockMs,
    types: opts.types ?? Object.keys(handlers),
  });
  for (const job of jobs) {
    const handler = handlers[job.type];
    if (!handler) {
      await failJob(db, job, `no handler for job type ${job.type}`);
      continue;
    }
    try {
      await handler(job);
      await complete(db, job);
    } catch (e) {
      if (e instanceof RetryLater) {
        await retryLater(db, job, new Date(Date.now() + e.delayMs), e.message, e.countsAsAttempt);
      } else if (e instanceof PermanentFailure || job.attempts >= job.maxAttempts) {
        opts.log?.(`job ${job.type} ${job.id} failed permanently`, e);
        await failJob(db, job, errorText(e));
      } else {
        await retryLater(db, job, new Date(Date.now() + backoffMs(job.attempts)), errorText(e));
      }
    }
  }
  return jobs.length;
}

/**
 * Runs due jobs until none are left (used by tests, the demo and the seed). Jobs scheduled in the
 * future are not waited for unless `includeDelayed` moves them to now.
 */
export async function drain(
  db: Db,
  handlers: HandlerMap,
  opts: WorkerOptions & { maxRounds?: number; includeDelayed?: boolean } = {},
): Promise<number> {
  let total = 0;
  for (let round = 0; round < (opts.maxRounds ?? 100); round++) {
    if (opts.includeDelayed) {
      await db.job.updateMany({ where: { status: 'PENDING', runAt: { gt: new Date() } }, data: { runAt: new Date() } });
    }
    const n = await runOnce(db, handlers, opts);
    total += n;
    if (n === 0) break;
  }
  return total;
}

/** Long-running polling loop for the server process. */
export function startWorker(db: Db, handlers: HandlerMap, opts: WorkerOptions & { intervalMs?: number } = {}) {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      try {
        const n = await runOnce(db, handlers, opts);
        if (n === 0) await sleep(opts.intervalMs ?? 1000);
      } catch (e) {
        opts.log?.('worker loop error', e);
        await sleep(opts.intervalMs ?? 1000);
      }
    }
  };
  const done = loop();
  return {
    stop: async () => {
      stopped = true;
      await done;
    },
  };
}

function errorText(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
