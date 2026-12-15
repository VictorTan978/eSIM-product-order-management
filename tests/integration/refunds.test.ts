import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelRefund, MarketplaceChannel } from '../../src/channels/types.js';
import { syncChannelOrder } from '../../src/channels/orderSync.js';
import { drain } from '../../src/jobs/worker.js';
import { ADMIN, createHarness, unitsOf, type Harness } from './harness.js';

/**
 * Refund scenarios 13–17. Each test drives the HTTP layer and the job worker, with the fake
 * provider / marketplaces, against a real Postgres.
 */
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

const DAY_PASS = 'CN-D-1GB-4D'; // RM 17.28, cost 2.88 USD (11.52 MYR)
const DATA_PLAN = 'TH-P-10GB-7D';

async function deliveredWebsiteOrder(sku: string, quantity: number) {
  const res = await h.websiteOrder([{ sku, quantity }]);
  expect(res.status).toBe(201);
  await h.work();
  await h.issueAll();
  const units = await unitsOf(h.db, res.body.orderId);
  expect(units.every((u) => u.status === 'DELIVERED')).toBe(true);
  return { orderId: res.body.orderId as string, units };
}

async function deliveredMarketplaceOrder(channel: MarketplaceChannel, id: string, sku: string, quantity: number) {
  await h.marketplaceOrder(channel, id, [{ sku, quantity }]);
  await syncChannelOrder(h.db, h.ctx.marketplaces, channel, id);
  await h.work();
  await h.issueAll();
  const order = await h.db.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel, externalOrderId: id } } });
  return { order, units: await unitsOf(h.db, order.id) };
}

async function post(url: string, payload: unknown = {}, headers: Record<string, string> = ADMIN) {
  const res = await h.app.inject({ method: 'POST', url, headers, payload: payload as object });
  return { status: res.statusCode, body: res.json() };
}

async function requestRefund(orderId: string, unitIds: string[], requestId = `req-${Math.random().toString(36).slice(2, 12)}`) {
  return post(`/orders/${orderId}/refund-requests`, { unitIds, requestId, reason: 'changed my mind' }, {});
}

async function profit(orderId: string) {
  const res = await h.app.inject({ method: 'GET', url: `/orders/${orderId}/profit`, headers: ADMIN });
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function qrStatus(unitId: string) {
  return (await h.app.inject({ method: 'GET', url: `/esims/${unitId}/qr` })).statusCode;
}

function channelRefund(r: Partial<ChannelRefund> & Pick<ChannelRefund, 'externalRefundId' | 'externalOrderId' | 'items'>): ChannelRefund {
  return { kind: 'RETURN', state: 'REQUESTED', refundAmountMyr: '17.28', reason: 'buyer request', raw: { fake: true }, ...r };
}

// ───────────────────────────── #13 before activation ─────────────────────────────

describe('#13 refund before activation', () => {
  it('website: 100% suggested, approved, QR gone (410), provider credit recorded, refund completed', async () => {
    const { orderId, units } = await deliveredWebsiteOrder(DAY_PASS, 1);
    const unitId = units[0]!.id;
    expect(await qrStatus(unitId)).toBe(200);

    const req = await requestRefund(orderId, [unitId]);
    expect(req.status).toBe(201);
    expect(req.body.status).toBe('REQUESTED');
    expect(req.body.items[0]).toMatchObject({ unitId, suggestedMyr: '17.28', rule: 'eSIM not activated', needsAdminReview: false });

    const approved = await post(`/admin/refunds/${req.body.refundId}/approve`);
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('APPROVED'); // waiting for the provider credit

    expect(await qrStatus(unitId)).toBe(410);
    const esims = (await h.app.inject({ method: 'GET', url: `/orders/${orderId}/esims` })).json();
    expect(esims[0]).toMatchObject({ status: 'REFUNDED', qrCode: null, iccid: null });

    const item = req.body.items[0].refundItemId;
    expect((await post(`/admin/refund-items/${item}/provider-claim`, { ticketRef: 'PRV-1' })).body.providerCreditStatus).toBe('REQUESTED');
    const credit = await post(`/admin/refund-items/${item}/provider-credit`, { creditUsd: '2.88' });
    expect(credit.status).toBe(200);
    expect(credit.body.providerCreditMyr).toBe('11.52'); // at the purchase rate: reverses the cost exactly

    const refund = await h.db.refund.findUniqueOrThrow({ where: { id: req.body.refundId } });
    expect(refund.status).toBe('COMPLETED');
    expect(refund.buyerRefundMyr.toFixed(2)).toBe('17.28');
    expect((await h.db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('REFUNDED');

    const p = await profit(orderId);
    expect(p).toMatchObject({ buyerRefundMyr: '17.28', costMyr: '11.52', providerCreditMyr: '11.52', pendingProviderCredits: 0 });
    // paid 17.28 − 3% PSP fee = 16.76; refunded 17.28 -> net −0.52; cost fully credited -> profit −0.52 (the lost PSP fee)
    expect(p.revenueMyr).toBe('-0.52');
    expect(p.profitMyr).toBe('-0.52');
  });

  it('website: the provider may credit 0; a credit above the eSIM cost is rejected', async () => {
    const { orderId, units } = await deliveredWebsiteOrder(DAY_PASS, 1);
    const req = await requestRefund(orderId, [units[0]!.id]);
    await post(`/admin/refunds/${req.body.refundId}/approve`);
    const item = req.body.items[0].refundItemId;

    const tooMuch = await post(`/admin/refund-items/${item}/provider-credit`, { creditUsd: '2.89' });
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.error).toBe('CREDIT_EXCEEDS_COST');

    const zero = await post(`/admin/refund-items/${item}/provider-credit`, { creditUsd: '0' });
    expect(zero.status).toBe(200);
    expect((await h.db.refund.findUniqueOrThrow({ where: { id: req.body.refundId } })).status).toBe('COMPLETED');
    const p = await profit(orderId);
    expect(p.providerCreditMyr).toBe('0.00');
    expect(p.profitMyr).toBe('-12.04'); // −0.52 net revenue − 11.52 cost never recovered
  });

  it('a credit cannot be recorded before the refund is approved', async () => {
    const { orderId, units } = await deliveredWebsiteOrder(DAY_PASS, 1);
    const req = await requestRefund(orderId, [units[0]!.id]);
    const early = await post(`/admin/refund-items/${req.body.refundItemId ?? req.body.items[0].refundItemId}/provider-credit`, { creditUsd: '1' });
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('REFUND_NOT_APPROVED');
  });

  it('a retried website refund request (same requestId) returns the same refund', async () => {
    const { orderId, units } = await deliveredWebsiteOrder(DAY_PASS, 1);
    const [a, b] = await Promise.all([requestRefund(orderId, [units[0]!.id], 'same-request-1'), requestRefund(orderId, [units[0]!.id], 'same-request-1')]);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.refundId).toBe(a.body.refundId);
    expect(await h.db.refund.count()).toBe(1);
  });

  it('the same eSIM cannot be in two open refunds', async () => {
    const { orderId, units } = await deliveredWebsiteOrder(DAY_PASS, 1);
    expect((await requestRefund(orderId, [units[0]!.id])).status).toBe(201);
    const second = await requestRefund(orderId, [units[0]!.id]);
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('REFUND_IN_PROGRESS');
  });

  it('a rejected refund frees the eSIM: it stays usable and can be refunded later', async () => {
    const { orderId, units } = await deliveredWebsiteOrder(DAY_PASS, 1);
    const first = await requestRefund(orderId, [units[0]!.id]);
    expect((await post(`/admin/refunds/${first.body.refundId}/reject`, { reason: 'outside policy' })).body.status).toBe('REJECTED');
    expect(await qrStatus(units[0]!.id)).toBe(200);
    expect((await requestRefund(orderId, [units[0]!.id])).status).toBe(201);
  });

  it('Shopee: a return request waits for the admin; approving accepts it on Shopee and revokes the eSIM', async () => {
    const { order, units } = await deliveredMarketplaceOrder('SHOPEE', 'SHP-RET-1', DAY_PASS, 1);
    h.fakes.shopee.putRefund(channelRefund({ externalRefundId: 'RET-1', externalOrderId: 'SHP-RET-1', items: [{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: [] }] }));
    expect((await h.push('SHOPEE', h.fakes.shopee.refundPush('RET-1', 'SHP-RET-1', 'REQUESTED'))).status).toBe(200);
    await h.work();

    const refund = await h.db.refund.findFirstOrThrow({ include: { items: true } });
    expect(refund).toMatchObject({ channel: 'SHOPEE', source: 'SHOPEE_RETURN', status: 'REQUESTED', externalRefundId: 'RET-1' });
    expect(refund.items.map((i) => i.esimUnitId)).toEqual([units[0]!.id]);
    expect(await qrStatus(units[0]!.id)).toBe(200); // not revoked until approved

    const approved = await post(`/admin/refunds/${refund.id}/approve`);
    expect(approved.status).toBe(200);
    expect(h.fakes.shopee.acceptedRefunds).toEqual(['RET-1']);
    expect(await qrStatus(units[0]!.id)).toBe(410);
    expect((await h.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('REFUNDED');

    // Shopee then reports it ACCEPTED: replay is a no-op
    h.fakes.shopee.putRefund(channelRefund({ externalRefundId: 'RET-1', externalOrderId: 'SHP-RET-1', state: 'ACCEPTED', items: [{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: [] }] }));
    await h.push('SHOPEE', h.fakes.shopee.refundPush('RET-1', 'SHP-RET-1', 'ACCEPTED', 2));
    await h.work();
    expect(await h.db.refund.count()).toBe(1);
    expect(await h.db.refundItem.count()).toBe(1);
    expect(h.fakes.shopee.acceptedRefunds).toEqual(['RET-1']);
  });

  it('Lazada: a reverse order for one order_item_id refunds exactly that eSIM, at the amount Lazada gives', async () => {
    const { order, units } = await deliveredMarketplaceOrder('LAZADA', 'LZD-REV-1', DAY_PASS, 2);
    const target = units[1]!;
    h.fakes.lazada.putRefund(
      channelRefund({
        externalRefundId: 'REV-1',
        externalOrderId: 'LZD-REV-1',
        state: 'ACCEPTED',
        refundAmountMyr: '15.00',
        items: [{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: [target.externalOrderItemId!] }],
      }),
    );
    await h.push('LAZADA', h.fakes.lazada.refundPush('REV-1', 'LZD-REV-1', 'REFUND_SUCCESS'));
    await h.work();

    const after = await unitsOf(h.db, order.id);
    expect(after.map((u) => u.status)).toEqual(['DELIVERED', 'REFUNDED']);
    const refund = await h.db.refund.findFirstOrThrow({ include: { items: true } });
    expect(refund).toMatchObject({ source: 'LAZADA_REVERSE', status: 'APPROVED' });
    expect(refund.buyerRefundMyr.toFixed(2)).toBe('15.00');
    expect(refund.items[0]!.esimUnitId).toBe(target.id);
    expect((await h.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PARTIALLY_REFUNDED');
  });

  it('a refund for an order we have not received yet is retried, not lost', async () => {
    h.fakes.shopee.putRefund(channelRefund({ externalRefundId: 'RET-EARLY', externalOrderId: 'SHP-LATE', items: [{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: [] }] }));
    await h.push('SHOPEE', h.fakes.shopee.refundPush('RET-EARLY', 'SHP-LATE', 'REQUESTED'));
    await h.work({ includeDelayed: false });
    expect(await h.db.refund.count()).toBe(0);
    const job = await h.db.job.findFirstOrThrow({ where: { type: 'SYNC_CHANNEL_REFUND' } });
    expect(job.status).toBe('PENDING'); // scheduled to retry

    await deliveredMarketplaceOrder('SHOPEE', 'SHP-LATE', DAY_PASS, 1);
    await h.work();
    expect(await h.db.refund.count()).toBe(1);
  });
});

// ───────────────────────────── #14 after use ─────────────────────────────

describe('#14 refund after the eSIM was used', () => {
  it('day pass in use: pro-rata suggestion, admin overrides the amount, eSIM terminated, partial provider credit', async () => {
    const { orderId, units } = await deliveredWebsiteOrder(DAY_PASS, 1);
    const key = units[0]!.attempts[0]!.idempotencyKey;
    await h.providerWebhook(h.fakes.provider.setUsage(key, 'INUSE', 300, 0.5)); // activated 12h ago
    await h.work();
    expect((await h.db.providerOrder.findFirstOrThrow({ where: { idempotencyKey: key } })).esimStatus).toBe('INUSE');

    const req = await requestRefund(orderId, [units[0]!.id]);
    expect(req.body.items[0]).toMatchObject({ suggestedMyr: '12.96', rule: '3 of 4 days left', needsAdminReview: false }); // 17.28 × 3/4

    const approved = await post(`/admin/refunds/${req.body.refundId}/approve`, {
      amounts: [{ refundItemId: req.body.items[0].refundItemId, buyerAmountMyr: '10.00' }],
    });
    expect(approved.status).toBe(200);
    expect(approved.body.buyerRefundMyr).toBe('10.00');
    expect(h.fakes.provider.orders.get(key)!.orderStatus).toBe('TERMINATION'); // service stopped
    expect((await h.db.providerOrder.findFirstOrThrow({ where: { idempotencyKey: key } })).esimStatus).toBe('TERMINATION');

    await post(`/admin/refund-items/${req.body.items[0].refundItemId}/provider-credit`, { creditUsd: '1.00' });
    const p = await profit(orderId);
    expect(p).toMatchObject({ buyerRefundMyr: '10.00', costMyr: '11.52', providerCreditMyr: '4.00' });
    // 16.76 net − 10.00 refund − 11.52 cost + 4.00 credit
    expect(p.profitMyr).toBe('-0.76');
  });

  it('data plan in use: the suggestion is the smaller of days left and data left', async () => {
    const { orderId, units } = await deliveredWebsiteOrder(DATA_PLAN, 1);
    const key = units[0]!.attempts[0]!.idempotencyKey;
    await h.providerWebhook(h.fakes.provider.setUsage(key, 'INUSE', 7168, 0.5)); // 7 of 10 GB used, day 1 of 7
    await h.work();
    const req = await requestRefund(orderId, [units[0]!.id]);
    const paid = units[0]!.orderItem.unitPriceMyr;
    expect(req.body.items[0].rule).toBe('30% of data left');
    expect(req.body.items[0].suggestedMyr).toBe(paid.times('0.3').toDecimalPlaces(2, 1).toFixed(2));
  });

  it('used up: nothing suggested, but the admin can still refund a goodwill amount', async () => {
    const { orderId, units } = await deliveredWebsiteOrder(DAY_PASS, 1);
    await h.providerWebhook(h.fakes.provider.setUsage(units[0]!.attempts[0]!.idempotencyKey, 'USED', 1024, 5));
    await h.work();
    const req = await requestRefund(orderId, [units[0]!.id]);
    expect(req.body.items[0]).toMatchObject({ suggestedMyr: '0.00', rule: 'eSIM used: nothing left to refund' });
    const approved = await post(`/admin/refunds/${req.body.refundId}/approve`, {
      amounts: [{ refundItemId: req.body.items[0].refundItemId, buyerAmountMyr: '5.00' }],
    });
    expect(approved.body.buyerRefundMyr).toBe('5.00');
  });
});

// ───────────────────────────── #15 partial ─────────────────────────────

describe('#15 partial refund: 1 of 3 eSIMs', () => {
  it('website: only the chosen eSIM is revoked; the other two stay deliverable; profit adjusts', async () => {
    const { orderId, units } = await deliveredWebsiteOrder(DAY_PASS, 3);
    const before = await profit(orderId);
    expect(before.costMyr).toBe('34.56');

    const req = await requestRefund(orderId, [units[1]!.id]);
    await post(`/admin/refunds/${req.body.refundId}/approve`);
    await post(`/admin/refund-items/${req.body.items[0].refundItemId}/provider-credit`, { creditUsd: '2.88' });

    expect(await qrStatus(units[0]!.id)).toBe(200);
    expect(await qrStatus(units[1]!.id)).toBe(410);
    expect(await qrStatus(units[2]!.id)).toBe(200);
    expect((await unitsOf(h.db, orderId)).map((u) => u.status)).toEqual(['DELIVERED', 'REFUNDED', 'DELIVERED']);
    expect((await h.db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PARTIALLY_REFUNDED');

    const after = await profit(orderId);
    expect(after.buyerRefundMyr).toBe('17.28');
    expect(after.providerCreditMyr).toBe('11.52');
    // the refunded eSIM's price and cost both come out: profit drops by 17.28 − 11.52 = 5.76
    expect(Number(before.profitMyr) - Number(after.profitMyr)).toBeCloseTo(5.76, 2);
  });

  it('Shopee (item + quantity): refunds the eSIM the buyer is least likely using, not one in use', async () => {
    const { units } = await deliveredMarketplaceOrder('SHOPEE', 'SHP-PART-3', DAY_PASS, 3);
    await h.providerWebhook(h.fakes.provider.setUsage(units[0]!.attempts[0]!.idempotencyKey, 'INUSE', 100, 0.2));
    await h.work();
    h.fakes.shopee.putRefund(
      channelRefund({ externalRefundId: 'RET-P1', externalOrderId: 'SHP-PART-3', state: 'ACCEPTED', items: [{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: [] }] }),
    );
    await h.push('SHOPEE', h.fakes.shopee.refundPush('RET-P1', 'SHP-PART-3', 'ACCEPTED'));
    await h.work();
    const after = await h.db.esimUnit.findMany({ orderBy: { unitIndex: 'asc' } });
    expect(after.map((u) => u.status)).toEqual(['DELIVERED', 'REFUNDED', 'DELIVERED']); // unit 1 is in use, so unit 2
  });
});

// ───────────────────────────── #16 refund while issuing ─────────────────────────────

describe('#16 refund while the eSIM is still being issued', () => {
  it('approved before the provider issues it: the eSIM issued later is never delivered, and its cost needs a provider claim', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work(); // submitted to the provider, waiting for the webhook
    const [unit] = await unitsOf(h.db, res.body.orderId);
    expect(unit!.status).toBe('PURCHASING');

    const req = await requestRefund(res.body.orderId, [unit!.id]);
    expect(req.body.items[0]).toMatchObject({ suggestedMyr: '17.28', rule: 'eSIM was never issued to the buyer' });
    await post(`/admin/refunds/${req.body.refundId}/approve`);

    await h.issueAll(); // provider finishes issuing it now
    const [after] = await unitsOf(h.db, res.body.orderId);
    expect(after!.status).toBe('REFUNDED');
    expect(after!.issuedProviderOrder?.status).toBe('ISSUED'); // kept on record: we paid for it
    expect(h.fakes.delivery.sent).toHaveLength(0);
    expect(await qrStatus(unit!.id)).toBe(410);

    const refund = await h.db.refund.findUniqueOrThrow({ where: { id: req.body.refundId }, include: { items: true } });
    expect(refund.status).toBe('APPROVED'); // still waiting on the provider credit
    expect(refund.items[0]!.providerCreditStatus).toBe('NOT_REQUESTED');
    expect((await profit(res.body.orderId)).pendingProviderCredits).toBe(1);
  });

  it('approved before the purchase job runs: nothing is bought and the refund completes by itself', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    const [unit] = await unitsOf(h.db, res.body.orderId);
    const req = await requestRefund(res.body.orderId, [unit!.id]);
    await post(`/admin/refunds/${req.body.refundId}/approve`);
    await h.work();
    expect(h.fakes.provider.createCalls).toHaveLength(0);
    const refund = await h.db.refund.findUniqueOrThrow({ where: { id: req.body.refundId }, include: { items: true } });
    expect(refund.status).toBe('COMPLETED');
    expect(refund.items[0]).toMatchObject({ providerCreditStatus: 'RECORDED', recordedBy: 'system' });
    expect(refund.items[0]!.providerCreditUsd!.toFixed(2)).toBe('0.00');
  });

  it('a delivery already queued when the refund is approved is skipped', async () => {
    const res = await h.websiteOrder([{ sku: DAY_PASS, quantity: 1 }]);
    await h.work();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    await h.providerWebhook(h.fakes.provider.issue(unit!.attempts[0]!.idempotencyKey));
    // run only the webhook job: the eSIM is ISSUED and a DELIVER_ESIM job is queued but not run yet
    await drain(h.db, { PROCESS_PROVIDER_EVENT: h.handlers.PROCESS_PROVIDER_EVENT! });
    expect((await unitsOf(h.db, res.body.orderId))[0]!.status).toBe('ISSUED');
    expect(await h.db.job.count({ where: { type: 'DELIVER_ESIM', status: 'PENDING' } })).toBe(1);

    const req = await requestRefund(res.body.orderId, [unit!.id]);
    await post(`/admin/refunds/${req.body.refundId}/approve`);
    await h.work(); // the queued delivery runs now
    expect(h.fakes.delivery.sent).toHaveLength(0);
    expect((await unitsOf(h.db, res.body.orderId))[0]!.status).toBe('REFUNDED');
  });
});

// ───────────────────────────── #17 replays ─────────────────────────────

describe('#17 cancellations and refund pushes replayed', () => {
  it('a Shopee cancellation after purchase, pushed twice at the same time, makes one refund and revokes every eSIM', async () => {
    const { order } = await deliveredMarketplaceOrder('SHOPEE', 'SHP-CXL-2', DAY_PASS, 2);
    await h.marketplaceOrder('SHOPEE', 'SHP-CXL-2', [{ sku: DAY_PASS, quantity: 2 }], 'CANCELLED');
    const push = h.fakes.shopee.orderPush('SHP-CXL-2', 'CANCELLED', 1_800_000_000);
    await Promise.all([h.push('SHOPEE', push), h.push('SHOPEE', push), syncChannelOrder(h.db, h.ctx.marketplaces, 'SHOPEE', 'SHP-CXL-2')]);
    await h.work();
    await syncChannelOrder(h.db, h.ctx.marketplaces, 'SHOPEE', 'SHP-CXL-2'); // and the poll later
    await h.work();

    const refunds = await h.db.refund.findMany({ include: { items: true } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ externalRefundId: 'cancel:SHP-CXL-2', status: 'APPROVED' });
    expect(refunds[0]!.items).toHaveLength(2);
    expect((await unitsOf(h.db, order.id)).map((u) => u.status)).toEqual(['REFUNDED', 'REFUNDED']);
    expect((await h.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('REFUNDED');
  });

  it('the same refund push replayed concurrently is recorded once', async () => {
    await deliveredMarketplaceOrder('LAZADA', 'LZD-REPLAY', DAY_PASS, 1);
    const [u] = await h.db.esimUnit.findMany();
    h.fakes.lazada.putRefund(
      channelRefund({ externalRefundId: 'REV-R', externalOrderId: 'LZD-REPLAY', state: 'ACCEPTED', items: [{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: [u!.externalOrderItemId!] }] }),
    );
    const push = h.fakes.lazada.refundPush('REV-R', 'LZD-REPLAY', 'REFUND_SUCCESS', 1_800_000_000);
    await Promise.all([h.push('LAZADA', push), h.push('LAZADA', push), h.push('LAZADA', push)]);
    await h.work();
    expect(await h.db.refund.count()).toBe(1);
    expect(await h.db.refundItem.count()).toBe(1);
    const settlementLines = await h.db.settlementLine.findMany({ where: { type: 'REFUND' } });
    expect(settlementLines).toHaveLength(1); // the buyer refund is taken off revenue once
  });
});

// ───────────────────────────── the brief's 3 cases on every channel ─────────────────────────────

describe('#21 the 3 refund cases in the brief, on every channel', () => {
  const CASES = [
    { name: 'before activation', quantity: 1, used: false, creditUsd: '2.88', creditMyr: '11.52' },
    { name: 'after a few days of use', quantity: 1, used: true, creditUsd: '1.00', creditMyr: '4.00' },
    { name: 'partial: 1 of 3 eSIMs', quantity: 3, used: false, creditUsd: '2.88', creditMyr: '11.52' },
  ];
  const all = (['WEBSITE', 'SHOPEE', 'LAZADA'] as const).flatMap((channel) => CASES.map((c) => ({ channel, ...c })));

  it.each(all)('$channel, $name', async ({ channel, quantity, used, creditUsd, creditMyr }) => {
    const externalOrderId = `${channel}-CASE`;
    const { orderId, units } =
      channel === 'WEBSITE'
        ? await deliveredWebsiteOrder(DAY_PASS, quantity)
        : await deliveredMarketplaceOrder(channel, externalOrderId, DAY_PASS, quantity).then((o) => ({ orderId: o.order.id, units: o.units }));
    expect(units.map((u) => u.status)).toEqual(Array(quantity).fill('DELIVERED'));
    const [target, ...others] = units;
    const key = target!.attempts[0]!.idempotencyKey;
    if (used) {
      await h.providerWebhook(h.fakes.provider.setUsage(key, 'INUSE', 300, 1.5)); // day 2 of 4
      await h.work();
    }

    // the request: from our website, or pushed by the marketplace with its own refund amount
    let expectedMyr = used ? '8.64' : '17.28'; // website: 2 of 4 days left, or everything
    if (channel === 'WEBSITE') {
      expect((await requestRefund(orderId, [target!.id])).body.buyerRefundMyr).toBe(expectedMyr);
    } else {
      expectedMyr = '9.00';
      const fake = channel === 'SHOPEE' ? h.fakes.shopee : h.fakes.lazada;
      const ids = channel === 'LAZADA' ? [target!.externalOrderItemId!] : [];
      fake.putRefund(channelRefund({ externalRefundId: 'CASE-1', externalOrderId, refundAmountMyr: expectedMyr, items: [{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: ids }] }));
      expect((await h.push(channel, fake.refundPush('CASE-1', externalOrderId, 'REQUESTED'))).status).toBe(200);
      await h.work();
    }
    const refund = await h.db.refund.findFirstOrThrow({ where: { orderId }, include: { items: true } });
    expect(refund.items.map((i) => i.esimUnitId)).toEqual([target!.id]);
    expect(refund.items[0]!.usageAtRefund).toBe(used ? 'PARTIALLY_USED' : 'UNUSED');

    // the admin approves, then records what the provider credited
    expect((await post(`/admin/refunds/${refund.id}/approve`)).status).toBe(200);
    expect((await post(`/admin/refund-items/${refund.items[0]!.id}/provider-credit`, { creditUsd })).status).toBe(200);

    // only the refunded eSIM disappears
    expect(await qrStatus(target!.id)).toBe(410);
    for (const u of others) expect(await qrStatus(u.id)).toBe(200);
    expect((await unitsOf(h.db, orderId)).map((u) => u.status)).toEqual(['REFUNDED', ...others.map(() => 'DELIVERED')]);
    expect(h.fakes.provider.orders.get(key)!.orderStatus).toBe(used ? 'TERMINATION' : 'NOTACTIVE');

    // the buyer's and the provider's money are kept apart, and both reach the profit
    const item = await h.db.refundItem.findUniqueOrThrow({ where: { id: refund.items[0]!.id } });
    expect(item.buyerAmountMyr.toFixed(2)).toBe(expectedMyr);
    expect(item.providerCreditUsd!.toFixed(2)).toBe(creditUsd);
    expect((await h.db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe('COMPLETED');
    expect(await profit(orderId)).toMatchObject({ buyerRefundMyr: expectedMyr, providerCreditMyr: creditMyr, costMyr: (11.52 * quantity).toFixed(2) });
  });
});

describe('#22 a marketplace refund that does not go through', () => {
  async function pendingRefund(channel: MarketplaceChannel) {
    const { order, units } = await deliveredMarketplaceOrder(channel, 'MKT-1', DAY_PASS, 1);
    const fake = channel === 'SHOPEE' ? h.fakes.shopee : h.fakes.lazada;
    const ids = channel === 'LAZADA' ? [units[0]!.externalOrderItemId!] : [];
    const update = async (state: ChannelRefund['state'], at: number) => {
      fake.putRefund(channelRefund({ externalRefundId: 'RF-1', externalOrderId: 'MKT-1', state, items: [{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: ids }] }));
      await h.push(channel, fake.refundPush('RF-1', 'MKT-1', state, at));
      await h.work();
    };
    await update('REQUESTED', 1_800_000_000);
    const refund = await h.db.refund.findFirstOrThrow();
    expect(refund.status).toBe('REQUESTED');
    return { order, unitId: units[0]!.id, fake, update, refund };
  }

  it.each(['SHOPEE', 'LAZADA'] as const)('%s rejects the request: the eSIM keeps working and can be refunded later', async (channel) => {
    const { order, unitId, update, refund } = await pendingRefund(channel);
    await update('REJECTED', 1_800_000_100);
    expect((await h.db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe('REJECTED');
    expect(await qrStatus(unitId)).toBe(200);
    expect((await profit(order.id)).buyerRefundMyr).toBe('0.00');
    expect(await h.db.refundItem.count({ where: { activeUnitId: unitId } })).toBe(0); // free for a new refund
  });

  it.each(['SHOPEE', 'LAZADA'] as const)('%s is down when the admin approves: nothing changes, and approving again works', async (channel) => {
    const { unitId, fake, refund } = await pendingRefund(channel);
    const outage = vi.spyOn(fake, 'acceptRefund').mockRejectedValueOnce(new Error('platform down'));
    expect((await post(`/admin/refunds/${refund.id}/approve`)).status).toBeGreaterThanOrEqual(500);
    expect((await h.db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe('REQUESTED');
    expect(await qrStatus(unitId)).toBe(200); // the buyer was not refunded, so the eSIM must still work
    outage.mockRestore();

    expect((await post(`/admin/refunds/${refund.id}/approve`)).status).toBe(200);
    expect(fake.acceptedRefunds).toEqual(['RF-1']);
    expect(await qrStatus(unitId)).toBe(410);
  });
});

describe('#23 the marketplace decides differently from what the buyer asked', () => {
  it('Lazada: the buyer returns 2 of 3 eSIMs, Lazada accepts 1 and rejects 1: only the accepted eSIM is revoked', async () => {
    const { order, units } = await deliveredMarketplaceOrder('LAZADA', 'LZD-MIX', DAY_PASS, 3);
    const [accepted, rejected, untouched] = units;
    const sync = async (state: ChannelRefund['state'], refundAmountMyr: string, lines: typeof units, at: number) => {
      const ids = lines.map((u) => u.externalOrderItemId!);
      h.fakes.lazada.putRefund(channelRefund({ externalRefundId: 'REV-MIX', externalOrderId: 'LZD-MIX', state, refundAmountMyr, items: [{ sellerSku: DAY_PASS, quantity: ids.length, externalOrderItemIds: ids }] }));
      await h.push('LAZADA', h.fakes.lazada.refundPush('REV-MIX', 'LZD-MIX', state, at));
      await h.work();
    };
    await sync('REQUESTED', '34.56', [accepted!, rejected!], 1_800_000_000);
    expect(await h.db.refundItem.count()).toBe(2);

    await sync('ACCEPTED', '17.28', [accepted!], 1_800_000_100);
    await sync('ACCEPTED', '17.28', [accepted!], 1_800_000_200); // replayed

    expect(await qrStatus(accepted!.id)).toBe(410);
    expect(await qrStatus(rejected!.id)).toBe(200);
    expect(await qrStatus(untouched!.id)).toBe(200);
    expect((await unitsOf(h.db, order.id)).map((u) => u.status)).toEqual(['REFUNDED', 'DELIVERED', 'DELIVERED']);
    const refund = await h.db.refund.findFirstOrThrow({ include: { items: true } });
    expect(refund.items.map((i) => i.esimUnitId)).toEqual([accepted!.id]);
    expect(refund.buyerRefundMyr.toFixed(2)).toBe('17.28');
    expect((await profit(order.id)).buyerRefundMyr).toBe('17.28');

    // the rejected eSIM is free: a new request for it is accepted
    h.fakes.lazada.putRefund(channelRefund({ externalRefundId: 'REV-AGAIN', externalOrderId: 'LZD-MIX', items: [{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: [rejected!.externalOrderItemId!] }] }));
    await h.push('LAZADA', h.fakes.lazada.refundPush('REV-AGAIN', 'LZD-MIX', 'REQUESTED', 1_800_000_300));
    await h.work();
    expect(await h.db.refundItem.count({ where: { activeUnitId: rejected!.id } })).toBe(1);
  });

  it('Lazada rejects one eSIM before the admin decides: approving accepts and revokes only the other', async () => {
    const { units } = await deliveredMarketplaceOrder('LAZADA', 'LZD-MIX2', DAY_PASS, 2);
    const ids = units.map((u) => u.externalOrderItemId!);
    const put = async (refundAmountMyr: string, lines: string[], at: number) => {
      h.fakes.lazada.putRefund(channelRefund({ externalRefundId: 'REV-M2', externalOrderId: 'LZD-MIX2', refundAmountMyr, items: [{ sellerSku: DAY_PASS, quantity: lines.length, externalOrderItemIds: lines }] }));
      await h.push('LAZADA', h.fakes.lazada.refundPush('REV-M2', 'LZD-MIX2', 'REQUESTED', at));
      await h.work();
    };
    await put('34.56', ids, 1_800_000_000);
    await put('17.28', [ids[1]!], 1_800_000_100);
    const accept = vi.spyOn(h.fakes.lazada, 'acceptRefund');
    const refund = await h.db.refund.findFirstOrThrow();
    const approved = await post(`/admin/refunds/${refund.id}/approve`);
    expect(approved.body.buyerRefundMyr).toBe('17.28');
    expect(accept.mock.calls[0]![0].items).toEqual([{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: [ids[1]] }]);
    accept.mockRestore();
    expect(await qrStatus(units[0]!.id)).toBe(200);
    expect(await qrStatus(units[1]!.id)).toBe(410);
  });

  it('Shopee settles on a smaller amount than requested: the final amount is recorded', async () => {
    const { order } = await deliveredMarketplaceOrder('SHOPEE', 'SHP-LESS', DAY_PASS, 1);
    for (const [state, refundAmountMyr, at] of [['REQUESTED', '17.28', 1_800_000_000], ['ACCEPTED', '10.00', 1_800_000_100]] as const) {
      h.fakes.shopee.putRefund(channelRefund({ externalRefundId: 'RET-LESS', externalOrderId: 'SHP-LESS', state, refundAmountMyr, items: [{ sellerSku: DAY_PASS, quantity: 1, externalOrderItemIds: [] }] }));
      await h.push('SHOPEE', h.fakes.shopee.refundPush('RET-LESS', 'SHP-LESS', state, at));
      await h.work();
    }
    expect((await profit(order.id)).buyerRefundMyr).toBe('10.00');
  });
});
