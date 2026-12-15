import { Prisma, type Job } from '@prisma/client';
import type { Db } from '../lib/db.js';
import { enqueue } from '../jobs/queue.js';
import { PermanentFailure } from '../jobs/worker.js';
import { verifyProviderSignature } from '../provider/signature.js';
import { applyIssued, applyIssueFailed } from './fulfilment.js';

export const JOB_PROCESS_PROVIDER_EVENT = 'PROCESS_PROVIDER_EVENT';

/** The exact reply the provider requires (docs/provider-api.md §7.1). */
export const PROVIDER_ACK = { code: '0000', msg: 'success' } as const;

/**
 * Semantic dedupe key: what the event says, not its bytes. A provider retry may carry a new
 * timestamp/sign for the same fact, so hashing the raw body would not catch it.
 */
export function providerEventDedupeKey(body: any): string {
  const d = body?.data ?? {};
  const type = d.eventType;
  if (type === 1) return `1:${d.idempotencyKey ?? d.orderInfo?.orderNo ?? d.orderInfo?.channelOrderNo}:${body.code}`;
  if (type === 4) {
    return `4:${(d.data ?? []).map((x: any) => `${x.iccid}:${x.state}:${x.updateTime}`).join('|')}`;
  }
  if (type === 5) {
    return `5:${(d.data ?? []).map((x: any) => `${x.orderNo}:${x.orderStatus}:${x.statusChangeTime}`).join('|')}`;
  }
  return `${type}:${body?.timestamp}:${body?.sign}`;
}

/**
 * Webhook intake: verify, store, queue, acknowledge. Processing happens in a job so the provider
 * always gets its reply well within 10 seconds, and a crash after the reply loses nothing.
 * Returns whether the event was accepted (false = bad signature -> HTTP 401).
 */
export async function receiveProviderWebhook(db: Db, body: unknown, secret: string): Promise<{ accepted: boolean; duplicate: boolean }> {
  const valid = verifyProviderSignature(body, secret);
  const b = body as any;
  const dedupeKey = valid ? providerEventDedupeKey(b) : `rejected:${b?.sign ?? ''}:${Date.now()}:${Math.random()}`;
  const eventType = String(b?.data?.eventType ?? 'unknown');
  return db.$transaction(async (tx) => {
    const inserted = await tx.webhookEvent.createMany({
      data: [
        {
          source: 'PROVIDER',
          eventType,
          dedupeKey,
          signatureValid: valid,
          payload: (body ?? {}) as Prisma.InputJsonValue,
          status: valid ? 'RECEIVED' : 'REJECTED_SIGNATURE',
        },
      ],
      skipDuplicates: true,
    });
    if (!valid) return { accepted: false, duplicate: false };
    if (inserted.count === 0) {
      await tx.webhookEvent.update({
        where: { source_dedupeKey: { source: 'PROVIDER', dedupeKey } },
        data: { receiveCount: { increment: 1 } },
      });
      return { accepted: true, duplicate: true };
    }
    const ev = await tx.webhookEvent.findUniqueOrThrow({ where: { source_dedupeKey: { source: 'PROVIDER', dedupeKey } } });
    await enqueue(tx, { type: JOB_PROCESS_PROVIDER_EVENT, payload: { eventId: ev.id }, dedupeKey: `${JOB_PROCESS_PROVIDER_EVENT}:${ev.id}` });
    return { accepted: true, duplicate: false };
  });
}

export function processProviderEventHandler(db: Db, log?: (m: string, e?: unknown) => void) {
  return async (job: Job) => {
    const { eventId } = job.payload as { eventId: string };
    const ev = await db.webhookEvent.findUnique({ where: { id: eventId } });
    if (!ev) throw new PermanentFailure(`event ${eventId} not found`);
    if (ev.status === 'PROCESSED' || ev.status === 'IGNORED') return;
    const result = await processProviderEvent(db, ev.payload as any, log);
    await db.webhookEvent.update({
      where: { id: ev.id },
      data: { status: result.startsWith('ignored') ? 'IGNORED' : 'PROCESSED', processedAt: new Date(), error: result },
    });
  };
}

export async function processProviderEvent(db: Db, body: any, log?: (m: string, e?: unknown) => void): Promise<string> {
  const d = body?.data ?? {};
  switch (d.eventType) {
    case 1: {
      const info = d.orderInfo ?? {};
      const attempt =
        (d.idempotencyKey && (await db.providerOrder.findUnique({ where: { idempotencyKey: d.idempotencyKey } }))) ||
        (info.channelOrderNo && (await db.providerOrder.findUnique({ where: { channelOrderNo: info.channelOrderNo } })));
      if (!attempt) {
        log?.('ALERT provider webhook for an unknown order', { idempotencyKey: d.idempotencyKey, channelOrderNo: info.channelOrderNo });
        return 'ignored: unknown order';
      }
      if (body.code === '0000') {
        if (!info.iccid || !info.qrCode) return 'ignored: success without iccid/qrCode';
        const r = await applyIssued(db, attempt.id, info);
        if (r === 'LATE_AFTER_FAILURE') log?.('ALERT eSIM issued after we recorded a failure: check provider charge', { attemptId: attempt.id });
        if (r === 'ISSUED_BUT_REVOKED') log?.('eSIM issued for a refunded unit: not delivered, claim provider refund', { attemptId: attempt.id });
        return `issued: ${r}`;
      }
      const r = await applyIssueFailed(db, attempt.id, String(body.code), String(body.msg ?? 'issue failed'));
      return `failed: ${r}`;
    }
    case 4: {
      for (const p of d.data ?? []) {
        if (!p.iccid) continue;
        await db.providerOrder.updateMany({ where: { iccid: p.iccid }, data: { profileState: String(p.state ?? '') } });
      }
      return 'profile updated';
    }
    case 5: {
      for (const o of d.data ?? []) {
        if (!o.orderNo) continue;
        await db.providerOrder.updateMany({ where: { providerOrderNo: o.orderNo }, data: { esimStatus: String(o.orderStatus ?? '') } });
      }
      return 'order status updated';
    }
    default:
      return `ignored: eventType ${d.eventType}`;
  }
}
