import { randomUUID } from 'node:crypto';
import type { Job, ProviderOrder } from '@prisma/client';
import type { Db, Tx } from '../lib/db.js';
import { isUniqueViolation } from '../lib/db.js';
import { PermanentFailure, RetryLater } from '../jobs/worker.js';
import { enqueue } from '../jobs/queue.js';
import { getActivePricingConfig } from '../pricing/service.js';
import { costMyr } from '../pricing/price.js';
import type { ProviderApi } from '../provider/client.js';
import { refreshOrderStatus, JOB_PURCHASE_ESIM } from './intake.js';
import { channelOrderNo, MAX_PURCHASE_ATTEMPTS } from './model.js';

export const JOB_DELIVER_ESIM = 'DELIVER_ESIM';
export const PURCHASES_PAUSED_KEY = 'provider.purchasesPaused';

export interface FulfilmentDeps {
  db: Db;
  provider: ProviderApi;
  log?: (msg: string, extra?: unknown) => void;
}

/**
 * PURCHASE_ESIM job: buys ONE eSIM for ONE unit.
 *
 * Idempotency rules:
 *  - the attempt row (with its idempotencyKey) is written BEFORE calling the provider;
 *  - a timeout / unknown error retries the SAME attempt and key, so the provider returns the same
 *    order instead of selling a second eSIM;
 *  - a new attempt (new key) is only created after a DEFINITE failure (failure webhook such as 5044);
 *  - the DB allows one live attempt per unit (ProviderOrder.liveUnitId is UNIQUE).
 */
export function purchaseEsimHandler(deps: FulfilmentDeps) {
  return async (job: Job) => {
    const { unitId } = job.payload as { unitId: string };
    await purchaseEsim(deps, unitId);
  };
}

export async function purchaseEsim(deps: FulfilmentDeps, unitId: string): Promise<void> {
  const { db, provider } = deps;
  const unit = await db.esimUnit.findUnique({
    where: { id: unitId },
    include: { orderItem: { include: { order: true } }, attempts: { orderBy: { attemptNo: 'asc' } } },
  });
  if (!unit) throw new PermanentFailure(`unit ${unitId} not found`);
  if (unit.status !== 'PENDING' && unit.status !== 'PURCHASING') return; // issued, cancelled, refunded, failed
  if (unit.revokedAt) return;

  const paused = await db.systemState.findUnique({ where: { key: PURCHASES_PAUSED_KEY } });
  if ((paused?.value as { paused?: boolean } | undefined)?.paused) {
    throw new RetryLater(60_000, 'purchases paused: provider balance too low', false);
  }

  let attempt: ProviderOrder | undefined = unit.attempts.find((a) => a.status === 'CREATED' || a.status === 'SUBMITTED');
  if (unit.attempts.some((a) => a.status === 'ISSUED')) return; // webhook already issued it
  if (!attempt) {
    const failed = unit.attempts.filter((a) => a.status === 'FAILED').length;
    if (failed >= MAX_PURCHASE_ATTEMPTS) {
      await markUnitFailed(db, unit.id, unit.orderItem.orderId, `gave up after ${failed} failed attempts`);
      return;
    }
    attempt = await createAttempt(db, unit, failed + 1);
    if (!attempt) return; // another worker created it concurrently; its job continues
  }
  if (attempt.status === 'SUBMITTED') return; // provider accepted it: waiting for the eventType=1 webhook

  const outcome = await provider.createOrder({
    productCode: attempt.productCode,
    channelOrderNo: attempt.channelOrderNo,
    idempotencyKey: attempt.idempotencyKey,
  });
  await db.providerOrder.update({ where: { id: attempt.id }, data: { submitCount: { increment: 1 } } });

  switch (outcome.kind) {
    case 'ACCEPTED':
      // conditional: the webhook may already have moved it to ISSUED
      await db.providerOrder.updateMany({
        where: { id: attempt.id, status: 'CREATED' },
        data: { status: 'SUBMITTED', providerOrderNo: outcome.orderNo, lastError: null },
      });
      await db.providerOrder.updateMany({
        where: { id: attempt.id, providerOrderNo: null },
        data: { providerOrderNo: outcome.orderNo },
      });
      return;
    case 'PROCESSING':
      await db.providerOrder.updateMany({ where: { id: attempt.id, status: 'CREATED' }, data: { status: 'SUBMITTED' } });
      return; // the webhook or the reconcile job finishes it
    case 'RETRY_SAME_KEY':
      await db.providerOrder.update({ where: { id: attempt.id }, data: { lastError: outcome.reason } });
      throw new RetryLater(outcome.delayMs, outcome.reason);
    case 'BLOCKED_BALANCE':
      await pausePurchases(db, outcome.reason);
      deps.log?.('ALERT provider balance too low: purchases paused', { unitId });
      await db.providerOrder.update({ where: { id: attempt.id }, data: { lastError: outcome.reason } });
      throw new RetryLater(60_000, outcome.reason, false);
    case 'FAILED':
      // the product cannot be bought (not on sale / no price): a new key would fail the same way
      await db.$transaction(async (tx) => {
        await failAttempt(tx, attempt!.id, outcome.code, outcome.reason);
        await markUnitFailed(tx, unit.id, unit.orderItem.orderId, outcome.reason);
      });
      deps.log?.('ALERT eSIM purchase failed: buyer needs a refund', { unitId, code: outcome.code });
      return;
  }
}

async function createAttempt(
  db: Db,
  unit: { id: string; unitIndex: number; status: string; orderItem: { lineNo: number; productCode: string; providerProductId: string; order: { channel: any; externalOrderId: string } } },
  attemptNo: number,
): Promise<ProviderOrder | undefined> {
  const product = await db.providerProduct.findUniqueOrThrow({ where: { id: unit.orderItem.providerProductId } });
  const cfg = await getActivePricingConfig(db);
  try {
    return await db.$transaction(async (tx) => {
      const moved = await tx.esimUnit.updateMany({
        where: { id: unit.id, status: { in: ['PENDING', 'PURCHASING'] }, revokedAt: null },
        data: { status: 'PURCHASING' },
      });
      if (moved.count === 0) return undefined;
      return tx.providerOrder.create({
        data: {
          esimUnitId: unit.id,
          liveUnitId: unit.id, // UNIQUE: a second live attempt for this unit is impossible
          attemptNo,
          idempotencyKey: randomUUID(),
          channelOrderNo: channelOrderNo({
            channel: unit.orderItem.order.channel,
            externalOrderId: unit.orderItem.order.externalOrderId,
            lineNo: unit.orderItem.lineNo,
            unitIndex: unit.unitIndex,
            attemptNo,
          }),
          productCode: unit.orderItem.productCode,
          netPriceUsd: product.netPriceUsd,
          usdToMyr: cfg.usdToMyr,
          costMyr: costMyr(product.netPriceUsd, cfg.usdToMyr),
          pricingConfigId: cfg.id,
        },
      });
    });
  } catch (e) {
    if (isUniqueViolation(e)) return undefined;
    throw e;
  }
}

export async function failAttempt(tx: Tx | Db, attemptId: string, code: string, reason: string) {
  await tx.providerOrder.updateMany({
    where: { id: attemptId, status: { in: ['CREATED', 'SUBMITTED'] } },
    data: { status: 'FAILED', liveUnitId: null, failureCode: code, lastError: reason },
  });
}

export async function markUnitFailed(tx: Tx | Db, unitId: string, orderId: string, reason: string) {
  await tx.esimUnit.updateMany({ where: { id: unitId, status: { in: ['PENDING', 'PURCHASING'] } }, data: { status: 'FAILED' } });
  await refreshOrderStatus(tx, orderId);
  void reason;
}

export async function pausePurchases(db: Tx | Db, reason: string) {
  const value = { paused: true, reason, since: new Date().toISOString() };
  await db.systemState.upsert({ where: { key: PURCHASES_PAUSED_KEY }, create: { key: PURCHASES_PAUSED_KEY, value }, update: { value } });
}

/** Admin: provider balance topped up -> resume purchases (jobs waiting on the pause continue). */
export async function resumePurchases(db: Db) {
  await db.systemState.upsert({
    where: { key: PURCHASES_PAUSED_KEY },
    create: { key: PURCHASES_PAUSED_KEY, value: { paused: false } },
    update: { value: { paused: false, resumedAt: new Date().toISOString() } },
  });
  await db.job.updateMany({ where: { type: JOB_PURCHASE_ESIM, status: 'PENDING' }, data: { runAt: new Date() } });
}

/**
 * The provider issued the eSIM (eventType=1 success, or found by reconciliation). Idempotent:
 * conditional updates make a duplicate or late event a no-op. Returns what happened.
 */
export async function applyIssued(
  db: Db,
  attemptId: string,
  info: { orderNo?: string; iccid: string; qrCode: string; imsi?: string; msisdn?: string; orderType?: string; latestActivationTime?: string },
): Promise<'ISSUED' | 'DUPLICATE' | 'ISSUED_BUT_REVOKED' | 'LATE_AFTER_FAILURE'> {
  return db.$transaction(async (tx) => {
    const attempt = await tx.providerOrder.findUniqueOrThrow({ where: { id: attemptId } });
    if (attempt.status === 'ISSUED') return 'DUPLICATE';
    if (attempt.status === 'FAILED') return 'LATE_AFTER_FAILURE'; // flagged for admin by the caller
    await tx.providerOrder.updateMany({
      where: { id: attemptId, status: { in: ['CREATED', 'SUBMITTED'] } },
      data: {
        status: 'ISSUED',
        providerOrderNo: attempt.providerOrderNo ?? info.orderNo ?? null,
        iccid: info.iccid,
        qrCode: info.qrCode,
        imsi: info.imsi ?? null,
        msisdn: info.msisdn ?? null,
        orderType: info.orderType ?? null,
        latestActivationTime: info.latestActivationTime ? new Date(info.latestActivationTime) : null,
        esimStatus: 'NOTACTIVE',
        issuedAt: new Date(),
        lastError: null,
      },
    });
    // lock the unit: a refund being approved at the same time waits for us (or we see its result)
    await tx.$queryRaw`SELECT "id" FROM "EsimUnit" WHERE "id" = ${attempt.esimUnitId} FOR UPDATE`;
    const moved = await tx.esimUnit.updateMany({
      where: { id: attempt.esimUnitId, status: 'PURCHASING', revokedAt: null },
      data: { status: 'ISSUED', issuedProviderOrderId: attemptId },
    });
    if (moved.count === 0) {
      // refunded/cancelled while it was being issued: keep the eSIM on record (it costs us money and
      // needs a provider refund), but it is never delivered.
      await tx.esimUnit.updateMany({ where: { id: attempt.esimUnitId, issuedProviderOrderId: null }, data: { issuedProviderOrderId: attemptId } });
      return 'ISSUED_BUT_REVOKED';
    }
    await enqueue(tx, { type: JOB_DELIVER_ESIM, payload: { unitId: attempt.esimUnitId }, dedupeKey: `${JOB_DELIVER_ESIM}:${attempt.esimUnitId}` });
    return 'ISSUED';
  });
}

/** The provider says this attempt failed (eventType=1 with code != 0000). */
export async function applyIssueFailed(db: Db, attemptId: string, code: string, reason: string): Promise<'RETRY' | 'FAILED' | 'DUPLICATE'> {
  return db.$transaction(async (tx) => {
    const attempt = await tx.providerOrder.findUniqueOrThrow({
      where: { id: attemptId },
      include: { esimUnit: { include: { orderItem: true } } },
    });
    if (attempt.status === 'FAILED' || attempt.status === 'ISSUED') return 'DUPLICATE';
    await failAttempt(tx, attemptId, code, reason);
    const definite = code === '4001' || code === '4009' || code === '4013';
    if (definite) {
      await markUnitFailed(tx, attempt.esimUnitId, attempt.esimUnit.orderItem.orderId, reason);
      return 'FAILED';
    }
    if (code === '4010') await pausePurchases(tx, 'provider balance too low (4010 in webhook)');
    // 5044 no card / 4000 provider error / 4010: try again with a NEW key (this one is final)
    await enqueue(tx, {
      type: JOB_PURCHASE_ESIM,
      payload: { unitId: attempt.esimUnitId },
      dedupeKey: `${JOB_PURCHASE_ESIM}:${attempt.esimUnitId}`,
      runAt: new Date(Date.now() + 30_000),
    });
    return 'RETRY';
  });
}
