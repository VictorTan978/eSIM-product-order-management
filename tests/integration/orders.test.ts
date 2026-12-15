import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { claim, complete } from '../../src/jobs/queue.js';
import { JOB_PURCHASE_ESIM } from '../../src/orders/intake.js';
import { purchaseEsim } from '../../src/orders/fulfilment.js';
import { reconcileStuckPurchases } from '../../src/orders/reconcile.js';
import { syncChannelOrder } from '../../src/channels/orderSync.js';
import { ADMIN, createHarness, unitsOf, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
});

const DAY_PASS = 'CN-D-1GB-4D'; // RM 17.28
const DATA_PLAN = 'TH-P-10GB-7D';

describe('website orders', () => {
  it('#3 an order with 2 items (one with qty 3) buys 4 eSIMs, each with its own key, and delivers them', async () => {
    const res = await h.websiteOrder([
      { sku: DAY_PASS, quantity: 3 },
      { sku: DATA_PLAN, quantity: 1 },
    ]);
    expect(res.status).toBe(201);
    expect(res.body.esimCount).toBe(4);

    await h.work();
    const units = await unitsOf(h.db, res.body.orderId);
    expect(units).toHaveLength(4);
    const keys = units.flatMap((u) => u.attempts.map((a) => a.idempotencyKey));
    expect(new Set(keys).size).toBe(4);
    expect(h.fakes.provider.createCalls).toHaveLength(4);

    await h.issueAll();
    const after = await unitsOf(h.db, res.body.orderId);
    expect(after.map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED', 'DELIVERED', 'DELIVERED']);
    // QR / LPA stored against the unit it belongs to
    for (const u of after) expect(u.issuedProviderOrder?.qrCode).toMatch(/^LPA:1\$/);
    expect(new Set(after.map((u) => u.issuedProviderOrder!.iccid)).size).toBe(4);
    const order = await h.db.order.findUniqueOrThrow({ where: { id: res.body.orderId } });
    expect(order.status).toBe('FULFILLED');
    const dataPlan = await h.db.variation.findFirstOrThrow({ where: { channel: 'WEBSITE', sellerSku: DATA_PLAN } });
    expect(order.totalPaidMyr.toFixed(2)).toBe(dataPlan.effectivePriceMyr.plus('51.84').toFixed(2)); // 3 × 17.28 + data plan
  });

  it('#2 a retried POST with the same Idempotency-Key returns the same response and creates one order', async () => {
    const first = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }], 'retry-key-0001');
    const again = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }], 'retry-key-0001');
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await h.db.order.count()).toBe(1);
    await h.work();
    expect(h.fakes.provider.createCalls).toHaveLength(1);
  });

  it('#2 two simultaneous requests with the same key become one order', async () => {
    const [a, b, c] = await Promise.all([
      h.websiteOrder([{ sku: DAY_PASS, quantity: 2 }], 'concurrent-key-01'),
      h.websiteOrder([{ sku: DAY_PASS, quantity: 2 }], 'concurrent-key-01'),
      h.websiteOrder([{ sku: DAY_PASS, quantity: 2 }], 'concurrent-key-01'),
    ]);
    expect(new Set([a.body.orderId, b.body.orderId, c.body.orderId]).size).toBe(1);
    expect(await h.db.order.count()).toBe(1);
    expect(await h.db.esimUnit.count()).toBe(2);
    await h.work();
    expect(h.fakes.provider.createCalls).toHaveLength(2);
  });

  it('the same key with a different body is rejected, not merged', async () => {
    await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }], 'reused-key-0001');
    const other = await h.websiteOrder([{ sku: DAY_PASS, quantity: 5 }], 'reused-key-0001');
    expect(other.status).toBe(422);
    expect(other.body.error).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('prices come from our variation, not from the client; unknown SKUs are rejected', async () => {
    const bad = await h.websiteOrder([{ sku: 'XX-D-1GB-1D', quantity: 1 }]);
    expect(bad.status).toBe(422);
    const noKey = await h.app.inject({ method: 'POST', url: '/orders', payload: { buyerEmail: 'a@b.co', items: [{ sku: DAY_PASS, quantity: 1 }] } });
    expect(noKey.statusCode).toBe(400);
  });
});

describe('provider: idempotent purchase and webhooks', () => {
  it('#4 order/create times out after the provider created the order: the retry uses the same key, one eSIM', async () => {
    h.fakes.provider.scriptCreate('timeout-after');
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    expect(unit!.attempts).toHaveLength(1);
    expect(h.fakes.provider.createCalls).toHaveLength(2);
    expect(h.fakes.provider.createCalls[0]!.idempotencyKey).toBe(h.fakes.provider.createCalls[1]!.idempotencyKey);
    expect(h.fakes.provider.esimsBought).toBe(1);
    await h.issueAll();
    expect((await unitsOf(h.db, res.body.orderId))[0]!.status).toBe('DELIVERED');
  });

  it('#5 the same success webhook delivered twice at the same time: one eSIM delivered once', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    const body = h.fakes.provider.issue(unit!.attempts[0]!.idempotencyKey);
    const replies = await Promise.all([h.providerWebhook(body), h.providerWebhook(body), h.providerWebhook(body)]);
    for (const r of replies) expect(r.body).toEqual({ code: '0000', msg: 'success' });
    await h.work();
    expect(h.fakes.delivery.sent).toHaveLength(1);
    const ev = await h.db.webhookEvent.findMany({ where: { source: 'PROVIDER' } });
    expect(ev).toHaveLength(1);
    expect(ev[0]!.receiveCount).toBe(3);
  });

  it('a provider retry with a new timestamp/sign for the same event is still recognised', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    const key = unit!.attempts[0]!.idempotencyKey;
    const first = h.fakes.provider.issue(key);
    const resent = h.fakes.provider.signed({ ...first, sign: undefined, timestamp: '2030-01-01T00:00:00Z' });
    await h.providerWebhook(first);
    await h.providerWebhook(resent);
    await h.work();
    expect(h.fakes.delivery.sent).toHaveLength(1);
  });

  it('#6 the issue webhook arrives before we got the create response', async () => {
    h.fakes.provider.scriptCreate('timeout-after'); // provider created it, our call "timed out"
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work({ includeDelayed: false }); // first attempt: timeout -> retry scheduled later
    const [unit] = await unitsOf(h.db, res.body.orderId);
    expect(unit!.attempts[0]!.status).toBe('CREATED');
    await h.providerWebhook(h.fakes.provider.issue(unit!.attempts[0]!.idempotencyKey));
    await h.work({ includeDelayed: false }); // webhook processed first
    await h.work(); // now the delayed retry runs, sees ISSUED and does nothing
    const [after] = await unitsOf(h.db, res.body.orderId);
    expect(after!.status).toBe('DELIVERED');
    expect(h.fakes.provider.createCalls).toHaveLength(1);
    expect(h.fakes.provider.esimsBought).toBe(1);
    expect(h.fakes.delivery.sent).toHaveLength(1);
  });

  it('#7 a failure webhook (5044 no card) retries with a NEW key; after 3 failures the eSIM is FAILED', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    for (let i = 0; i < 3; i++) {
      await h.work();
      const live = (await unitsOf(h.db, res.body.orderId))[0]!.attempts.at(-1)!;
      await h.providerWebhook(h.fakes.provider.failIssue(live.idempotencyKey, '5044'));
    }
    await h.work();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    expect(unit!.attempts.map((a) => a.status)).toEqual(['FAILED', 'FAILED', 'FAILED']);
    expect(new Set(unit!.attempts.map((a) => a.idempotencyKey)).size).toBe(3);
    expect(unit!.status).toBe('FAILED');
    expect((await h.db.order.findUniqueOrThrow({ where: { id: res.body.orderId } })).status).toBe('FAILED');
    expect(h.fakes.delivery.sent).toHaveLength(0);
  });

  it('a 5044 failure followed by success on the second key delivers exactly one eSIM', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work();
    const first = (await unitsOf(h.db, res.body.orderId))[0]!.attempts[0]!;
    await h.providerWebhook(h.fakes.provider.failIssue(first.idempotencyKey, '5044'));
    await h.work();
    await h.issueAll();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    expect(unit!.attempts.map((a) => a.status)).toEqual(['FAILED', 'ISSUED']);
    expect(unit!.status).toBe('DELIVERED');
    expect(h.fakes.provider.esimsBought).toBe(1);
  });

  it('#8 provider balance too low (4010): purchases pause without burning keys, then resume', async () => {
    h.fakes.provider.scriptCreate({ code: '5000', subCode: '4010' });
    const a = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work({ includeDelayed: false });
    const paused = await h.db.systemState.findUnique({ where: { key: 'provider.purchasesPaused' } });
    expect((paused!.value as any).paused).toBe(true);
    expect(h.logs.some((l) => l.includes('balance too low'))).toBe(true);

    const b = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work({ includeDelayed: false });
    expect((await unitsOf(h.db, b.body.orderId))[0]!.attempts).toHaveLength(0); // no key burned while paused

    const resume = await h.app.inject({ method: 'POST', url: '/admin/provider/resume-purchases', headers: ADMIN });
    expect(resume.statusCode).toBe(200);
    await h.work({ includeDelayed: false });
    await h.issueAll();
    for (const id of [a.body.orderId, b.body.orderId]) {
      const [u] = await unitsOf(h.db, id);
      expect(u!.attempts).toHaveLength(1); // the paused unit kept its original key
      expect(u!.status).toBe('DELIVERED');
    }
    expect(h.fakes.provider.esimsBought).toBe(2);
  });

  it('#9 a worker crashes mid-purchase: another worker takes over and does not buy a second eSIM', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    const [job] = await claim(h.db, { workerId: 'worker-that-dies', lockMs: 50, types: [JOB_PURCHASE_ESIM] });
    expect(job).toBeDefined();
    // the dying worker got as far as buying the eSIM, then crashed before completing the job
    await purchaseEsim({ db: h.db, provider: h.ctx.provider }, (job!.payload as any).unitId);
    await new Promise((r) => setTimeout(r, 80)); // its lock expires
    await h.work();
    expect(h.fakes.provider.createCalls).toHaveLength(1);
    const finished = await h.db.job.findUniqueOrThrow({ where: { id: job!.id } });
    expect(finished.status).toBe('SUCCEEDED');
    expect(finished.lockedBy).not.toBe('worker-that-dies');
    // the dead worker's late "complete" is ignored
    await complete(h.db, { id: job!.id, lockedBy: 'worker-that-dies' });
    expect((await h.db.job.findUniqueOrThrow({ where: { id: job!.id } })).lockedBy).toBe(finished.lockedBy);
    await h.issueAll();
    expect(h.fakes.provider.esimsBought).toBe(1);
  });

  it('#10 the issue webhook is lost: reconciliation finds the eSIM by channelOrderNo', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    h.fakes.provider.issue(unit!.attempts[0]!.idempotencyKey); // issued, but the webhook never arrives
    const summary = await reconcileStuckPurchases(h.db, h.ctx.provider, { olderThanMs: 0 });
    expect(summary.issued).toBe(1);
    await h.work();
    expect((await unitsOf(h.db, res.body.orderId))[0]!.status).toBe('DELIVERED');
  });

  it('#10 the create request never reached the provider: reconciliation re-sends it with the same key', async () => {
    h.fakes.provider.scriptCreate('timeout-before');
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work({ includeDelayed: false });
    const summary = await reconcileStuckPurchases(h.db, h.ctx.provider, { olderThanMs: 0 });
    expect(summary.requeued).toBe(1);
    await h.work();
    await h.issueAll();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    expect(unit!.attempts).toHaveLength(1);
    expect(unit!.status).toBe('DELIVERED');
  });

  it('#11 the provider token expires in the middle of a batch: refreshed once, every purchase succeeds', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 3 }]);
    const before = h.fakes.provider.tokenRequests;
    h.fakes.provider.expireTokens();
    await h.work();
    await h.issueAll();
    expect((await unitsOf(h.db, res.body.orderId)).map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED', 'DELIVERED']);
    expect(h.fakes.provider.tokenRequests - before).toBeLessThanOrEqual(2);
  });

  it('#12 a webhook with a bad signature is rejected and changes nothing', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    const body = h.fakes.provider.issue(unit!.attempts[0]!.idempotencyKey) as any;
    const forged = { ...body, data: { ...body.data, orderInfo: { ...body.data.orderInfo, qrCode: 'LPA:1$evil$X' } } };
    const r = await h.providerWebhook(forged);
    expect(r.status).toBe(401);
    await h.work();
    expect((await unitsOf(h.db, res.body.orderId))[0]!.status).toBe('PURCHASING');
    expect(await h.db.webhookEvent.count({ where: { status: 'REJECTED_SIGNATURE' } })).toBe(1);
  });

  it('a valid webhook for an order we do not know still gets the success reply (handled internally)', async () => {
    const body = h.fakes.provider.signed({ code: '0000', msg: 'success', data: { eventType: 1, idempotencyKey: 'not-ours', orderInfo: { iccid: '1', qrCode: 'LPA:1$x$y' } } });
    const r = await h.providerWebhook(body);
    expect(r.body).toEqual({ code: '0000', msg: 'success' });
    await h.work();
    expect((await h.db.webhookEvent.findFirstOrThrow({ where: { source: 'PROVIDER' } })).status).toBe('IGNORED');
  });
});

describe('marketplace orders', () => {
  it('#1 Shopee push, a duplicate push and the poll all pick up the same order at the same time: one order', async () => {
    await h.marketplaceOrder('SHOPEE', 'SHP240601A', [{ sku: DAY_PASS, quantity: 2 }]);
    const push = h.fakes.shopee.orderPush('SHP240601A', 'READY_TO_SHIP', 1_700_000_000);
    await Promise.all([
      h.push('SHOPEE', push),
      h.push('SHOPEE', push),
      syncChannelOrder(h.db, h.ctx.marketplaces, 'SHOPEE', 'SHP240601A'),
      syncChannelOrder(h.db, h.ctx.marketplaces, 'SHOPEE', 'SHP240601A'),
    ]);
    await h.work();
    expect(await h.db.order.count()).toBe(1);
    expect(await h.db.esimUnit.count()).toBe(2);
    expect(h.fakes.provider.createCalls).toHaveLength(2);
    await h.issueAll();
    const order = await h.db.order.findFirstOrThrow();
    expect(order.status).toBe('FULFILLED');
    // every eSIM delivered -> Shopee told the order is shipped (digital goods)
    expect(h.fakes.shopee.delivered.map((d) => d.externalOrderId)).toEqual(['SHP240601A']);
  });

  it('an unpaid Shopee order is stored but nothing is bought until it is paid', async () => {
    await h.marketplaceOrder('SHOPEE', 'SHP-UNPAID', [{ sku: DAY_PASS, quantity: 1 }], 'UNPAID');
    await h.push('SHOPEE', h.fakes.shopee.orderPush('SHP-UNPAID', 'UNPAID', 1));
    await h.work();
    expect((await h.db.order.findFirstOrThrow()).status).toBe('RECEIVED');
    expect(h.fakes.provider.createCalls).toHaveLength(0);
    await h.marketplaceOrder('SHOPEE', 'SHP-UNPAID', [{ sku: DAY_PASS, quantity: 1 }], 'PAID');
    await h.push('SHOPEE', h.fakes.shopee.orderPush('SHP-UNPAID', 'READY_TO_SHIP', 2));
    await h.work();
    expect(h.fakes.provider.createCalls).toHaveLength(1);
  });

  it('Lazada: one unit per order_item_id', async () => {
    await h.marketplaceOrder('LAZADA', '900001', [{ sku: DATA_PLAN, quantity: 2 }]);
    await h.push('LAZADA', h.fakes.lazada.orderPush('900001', 'pending', 1));
    await h.work();
    const units = await h.db.esimUnit.findMany({ orderBy: { unitIndex: 'asc' } });
    expect(units.map((u) => u.externalOrderItemId)).toEqual(['900001-1-1', '900001-1-2']);
  });

  it('#12 a marketplace push with a bad signature is rejected', async () => {
    await h.marketplaceOrder('SHOPEE', 'SHP-FORGED', [{ sku: DAY_PASS, quantity: 1 }]);
    const push = h.fakes.shopee.orderPush('SHP-FORGED', 'READY_TO_SHIP');
    const r = await h.push('SHOPEE', { rawBody: push.rawBody, headers: { ...push.headers, authorization: 'f'.repeat(64) } });
    expect(r.status).toBe(401);
    await h.work();
    expect(await h.db.order.count()).toBe(0);
  });

  it('a lost push is recovered by the poll', async () => {
    await h.marketplaceOrder('LAZADA', '900002', [{ sku: DAY_PASS, quantity: 1 }]);
    await h.db.job.create({ data: { type: 'POLL_CHANNEL_ORDERS', payload: { channel: 'LAZADA' } } });
    await h.work();
    expect(await h.db.order.count()).toBe(1);
    expect(h.fakes.provider.createCalls).toHaveLength(1);
  });

  it('a marketplace cancellation before purchase cancels the eSIMs without buying anything', async () => {
    await h.marketplaceOrder('SHOPEE', 'SHP-CANCEL-EARLY', [{ sku: DAY_PASS, quantity: 2 }], 'UNPAID');
    await syncChannelOrder(h.db, h.ctx.marketplaces, 'SHOPEE', 'SHP-CANCEL-EARLY');
    await h.marketplaceOrder('SHOPEE', 'SHP-CANCEL-EARLY', [{ sku: DAY_PASS, quantity: 2 }], 'CANCELLED');
    await syncChannelOrder(h.db, h.ctx.marketplaces, 'SHOPEE', 'SHP-CANCEL-EARLY');
    await h.work();
    expect((await h.db.order.findFirstOrThrow()).status).toBe('CANCELLED');
    expect((await h.db.esimUnit.findMany()).map((u) => u.status)).toEqual(['CANCELLED', 'CANCELLED']);
    expect(h.fakes.provider.createCalls).toHaveLength(0);
  });
});
