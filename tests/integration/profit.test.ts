import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import type { ChannelSettlement, MarketplaceChannel } from '../../src/channels/types.js';
import { syncChannelOrder } from '../../src/channels/orderSync.js';
import { syncSettlement } from '../../src/finance/settlement.js';
import { ADMIN, createHarness, unitsOf, type Harness } from './harness.js';

/**
 * Scenario 20: profit per order from each channel's real payout figures, hand-calculated below.
 * Also the two reports and the database constraints the design relies on.
 *
 * CN-D-1GB-4D sells for RM 17.28 and costs USD 2.88 = RM 11.52 (rate 4.00 at purchase).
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

const SKU = 'CN-D-1GB-4D';

async function get(url: string) {
  const res = await h.app.inject({ method: 'GET', url, headers: ADMIN });
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function deliveredMarketplaceOrder(channel: MarketplaceChannel, id: string, quantity: number) {
  await h.marketplaceOrder(channel, id, [{ sku: SKU, quantity }]);
  await syncChannelOrder(h.db, h.ctx.marketplaces, channel, id);
  await h.work();
  await h.issueAll();
  return h.db.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel, externalOrderId: id } } });
}

/** The marketplace reports the order completed: we fetch its settlement. */
async function complete(channel: MarketplaceChannel, id: string, quantity: number, settlement: ChannelSettlement) {
  (channel === 'SHOPEE' ? h.fakes.shopee : h.fakes.lazada).putSettlement(id, settlement);
  await h.marketplaceOrder(channel, id, [{ sku: SKU, quantity }], 'COMPLETED');
  await h.push(channel, (channel === 'SHOPEE' ? h.fakes.shopee : h.fakes.lazada).orderPush(id, 'COMPLETED', 1_900_000_000));
  await h.work();
}

describe('#20 profit per order', () => {
  it('website: paid − 3% gateway fee − provider cost, final once the eSIM is delivered', async () => {
    const res = await h.websiteOrder([{ sku: SKU, quantity: 1 }]);
    await h.work();
    // still being issued: the money is final but the cost is not known yet
    expect(await get(`/orders/${res.body.orderId}/profit`)).toMatchObject({ costMyr: '0.00', settlementState: 'FINAL', profitState: 'PROVISIONAL' });
    await h.issueAll();
    const p = await get(`/orders/${res.body.orderId}/profit`);
    expect(p).toMatchObject({
      buyerPaidMyr: '17.28',
      revenueMyr: '16.76', // 17.28 − 0.52 fee
      costMyr: '11.52',
      issuedEsims: 1,
      profitMyr: '5.24',
      settlementState: 'FINAL',
      profitState: 'FINAL',
    });
    expect(p.costSource).toMatch(/rate stored at purchase/);
  });

  it('Shopee: an estimate (amount paid) until escrow is synced, then escrow_amount', async () => {
    const order = await deliveredMarketplaceOrder('SHOPEE', 'SHP-PROFIT-1', 2);
    const estimate = await get(`/orders/${order.id}/profit`);
    expect(estimate).toMatchObject({ revenueMyr: '34.56', costMyr: '23.04', profitMyr: '11.52', profitState: 'PROVISIONAL', settlementState: 'ESTIMATED' });

    await complete('SHOPEE', 'SHP-PROFIT-1', 2, {
      final: true,
      netPayoutMyr: '30.07',
      lines: [
        { type: 'ITEM_PRICE', externalRef: 'escrow:item', amountMyr: '34.56' },
        { type: 'COMMISSION', externalRef: 'escrow:commission_fee', amountMyr: '-2.07' },
        { type: 'SERVICE_FEE', externalRef: 'escrow:service_fee', amountMyr: '-1.73' },
        { type: 'TRANSACTION_FEE', externalRef: 'escrow:seller_transaction_fee', amountMyr: '-0.69' },
      ],
      raw: { escrow_amount: 30.07 },
    });
    const final = await get(`/orders/${order.id}/profit`);
    expect(final).toMatchObject({ revenueMyr: '30.07', costMyr: '23.04', profitMyr: '7.03', settlementState: 'FINAL', profitState: 'FINAL' });
    // fees eat 13% of the sale: the 1.5× markup leaves a 23% margin here, not 33%
  });

  it('Shopee with 1 of 2 eSIMs refunded: escrow already includes the refund, never counted twice', async () => {
    const order = await deliveredMarketplaceOrder('SHOPEE', 'SHP-PROFIT-2', 2);
    h.fakes.shopee.putRefund({
      externalRefundId: 'RET-PROFIT-2',
      externalOrderId: 'SHP-PROFIT-2',
      kind: 'RETURN',
      state: 'ACCEPTED',
      refundAmountMyr: '17.28',
      reason: 'not needed',
      items: [{ sellerSku: SKU, quantity: 1, externalOrderItemIds: [] }],
      raw: {},
    });
    await h.push('SHOPEE', h.fakes.shopee.refundPush('RET-PROFIT-2', 'SHP-PROFIT-2', 'ACCEPTED'));
    await h.work();
    // before escrow: paid 34.56 − our refund line 17.28
    expect((await get(`/orders/${order.id}/profit`)).revenueMyr).toBe('17.28');

    const item = await h.db.refundItem.findFirstOrThrow();
    await h.app.inject({ method: 'POST', url: `/admin/refund-items/${item.id}/provider-credit`, headers: ADMIN, payload: { creditUsd: '2.88' } });

    await complete('SHOPEE', 'SHP-PROFIT-2', 2, {
      final: true,
      netPayoutMyr: '15.03',
      lines: [
        { type: 'ITEM_PRICE', externalRef: 'escrow:item', amountMyr: '34.56' },
        { type: 'REFUND', externalRef: 'escrow:refund', amountMyr: '-17.28' },
        { type: 'COMMISSION', externalRef: 'escrow:commission_fee', amountMyr: '-1.04' },
        { type: 'SERVICE_FEE', externalRef: 'escrow:service_fee', amountMyr: '-0.86' },
        { type: 'TRANSACTION_FEE', externalRef: 'escrow:seller_transaction_fee', amountMyr: '-0.35' },
      ],
      raw: {},
    });
    const p = await get(`/orders/${order.id}/profit`);
    // 15.03 escrow − 23.04 cost (2 eSIMs bought) + 11.52 credited back for the refunded one
    expect(p).toMatchObject({ revenueMyr: '15.03', costMyr: '23.04', providerCreditMyr: '11.52', buyerRefundMyr: '17.28', profitMyr: '3.51', profitState: 'FINAL' });
    // syncing again changes nothing
    await syncSettlement(h.db, h.ctx.marketplaces, order.id);
    expect((await get(`/orders/${order.id}/profit`)).profitMyr).toBe('3.51');
    expect(await h.db.settlementLine.count()).toBe(5);
  });

  it('Lazada: the sum of the order’s finance transactions', async () => {
    const order = await deliveredMarketplaceOrder('LAZADA', 'LZD-PROFIT-1', 1);
    await complete('LAZADA', 'LZD-PROFIT-1', 1, {
      final: true,
      netPayoutMyr: '15.55',
      lines: [
        { type: 'ITEM_PRICE', externalRef: 'txn:1001', amountMyr: '17.28', description: 'Item Price Credit' },
        { type: 'COMMISSION', externalRef: 'txn:1002', amountMyr: '-1.38', description: 'Commission' },
        { type: 'TRANSACTION_FEE', externalRef: 'txn:1003', amountMyr: '-0.35', description: 'Payment Fee' },
      ],
      raw: {},
    });
    expect(await get(`/orders/${order.id}/profit`)).toMatchObject({ revenueMyr: '15.55', costMyr: '11.52', profitMyr: '4.03', profitState: 'FINAL' });
  });

  it('a settlement that is not final yet is fetched again later, until the money is released', async () => {
    const order = await deliveredMarketplaceOrder('SHOPEE', 'SHP-PENDING-ESCROW', 1);
    const s = (final: boolean, net: string) => ({ final, netPayoutMyr: net, lines: [{ type: 'PAYOUT' as const, externalRef: 'escrow:amount', amountMyr: net }], raw: {} });
    h.fakes.shopee.putSettlement('SHP-PENDING-ESCROW', s(false, '15.10'));
    await h.marketplaceOrder('SHOPEE', 'SHP-PENDING-ESCROW', [{ sku: SKU, quantity: 1 }], 'COMPLETED');
    await h.push('SHOPEE', h.fakes.shopee.orderPush('SHP-PENDING-ESCROW', 'COMPLETED', 1_900_000_001));
    await h.work({ includeDelayed: false });
    expect(await get(`/orders/${order.id}/profit`)).toMatchObject({ revenueMyr: '15.10', profitState: 'PROVISIONAL' });

    h.fakes.shopee.putSettlement('SHP-PENDING-ESCROW', s(true, '15.00'));
    await h.work(); // the re-check, scheduled for later
    expect(await get(`/orders/${order.id}/profit`)).toMatchObject({ revenueMyr: '15.00', profitState: 'FINAL' });
  });

  it('a settlement whose lines do not add up is refused (not silently stored)', async () => {
    const order = await deliveredMarketplaceOrder('LAZADA', 'LZD-BAD', 1);
    h.fakes.lazada.putSettlement('LZD-BAD', { final: true, netPayoutMyr: '99.00', lines: [{ type: 'ITEM_PRICE', externalRef: 'txn:1', amountMyr: '17.28' }], raw: {} });
    await expect(syncSettlement(h.db, h.ctx.marketplaces, order.id)).rejects.toThrow(/do not add up/);
    expect((await get(`/orders/${order.id}/profit`)).settlementState).toBe('ESTIMATED');
  });

  it('a failed eSIM costs nothing: only issued eSIMs count as cost', async () => {
    const res = await h.websiteOrder([{ sku: SKU, quantity: 2 }]);
    await h.work();
    const [u1, u2] = await unitsOf(h.db, res.body.orderId);
    await h.providerWebhook(h.fakes.provider.issue(u1!.attempts[0]!.idempotencyKey));
    for (let i = 0; i < 3; i++) {
      const live = (await unitsOf(h.db, res.body.orderId))[1]!.attempts.at(-1)!;
      await h.providerWebhook(h.fakes.provider.failIssue(live.idempotencyKey, '5044'));
      await h.work();
    }
    expect((await h.db.esimUnit.findUniqueOrThrow({ where: { id: u2!.id } })).status).toBe('FAILED');
    const p = await get(`/orders/${res.body.orderId}/profit`);
    expect(p).toMatchObject({ costMyr: '11.52', issuedEsims: 1, profitState: 'PROVISIONAL' }); // the failed eSIM still owes the buyer a refund
  });
});

describe('reports', () => {
  it('profit by day × channel × destination adds up to the per-order profits', async () => {
    const web = await h.websiteOrder([
      { sku: SKU, quantity: 1 },
      { sku: 'TH-P-10GB-7D', quantity: 1 },
    ]);
    await h.work();
    await h.issueAll();
    await deliveredMarketplaceOrder('SHOPEE', 'SHP-REP-1', 1);

    const rows = await get('/reports/profit-by-day');
    expect(rows.map((r: any) => `${r.channel}:${r.destination}`).sort()).toEqual(['SHOPEE:CN', 'WEBSITE:CN', 'WEBSITE:TH']);
    const orders = await get('/admin/orders/profit');
    const total = (xs: any[], k: string) => xs.reduce((a, x) => a + Number(x[k]), 0);
    expect(total(rows, 'profitMyr')).toBeCloseTo(total(orders, 'profitMyr'), 1);
    expect(total(rows, 'costMyr')).toBeCloseTo(total(orders, 'costMyr'), 2);
    const cn = rows.find((r: any) => r.channel === 'WEBSITE' && r.destination === 'CN');
    expect(cn).toMatchObject({ orders: 1, esimsSold: 1, costMyr: '11.52' });
    expect(Number(cn.marginPct)).toBeGreaterThan(0);
    expect(web.body.orderId).toBeTruthy();
  });

  it('refund rate and provider credit recovery by product', async () => {
    const res = await h.websiteOrder([{ sku: SKU, quantity: 2 }]);
    await h.work();
    await h.issueAll();
    const [u] = await unitsOf(h.db, res.body.orderId);
    const req = await h.app.inject({ method: 'POST', url: `/orders/${res.body.orderId}/refund-requests`, payload: { unitIds: [u!.id], requestId: 'report-refund-1' } });
    const refund = req.json();
    await h.app.inject({ method: 'POST', url: `/admin/refunds/${refund.refundId}/approve`, headers: ADMIN, payload: {} });
    await h.app.inject({ method: 'POST', url: `/admin/refund-items/${refund.items[0].refundItemId}/provider-credit`, headers: ADMIN, payload: { creditUsd: '1.44' } });

    const rows = await get('/reports/refund-rate');
    const row = rows.find((r: any) => r.channel === 'WEBSITE');
    expect(row).toMatchObject({ sold: 2, refunded: 1, refundRatePct: '50.0', buyerRefundMyr: '17.28', refundedCostUsd: '2.88', providerCreditUsd: '1.44', recoveryPct: '50.0' });
  });
});

describe('database constraints (the last line of defence)', () => {
  it('a second live provider attempt for the same eSIM is impossible', async () => {
    const res = await h.websiteOrder([{ sku: SKU, quantity: 1 }]);
    await h.work();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    const a = unit!.attempts[0]!;
    const second = h.db.providerOrder.create({
      data: {
        esimUnitId: a.esimUnitId,
        attemptNo: 2,
        idempotencyKey: 'another-key-0000000000000000000000',
        channelOrderNo: 'another-channel-order-no',
        productCode: a.productCode,
        netPriceUsd: a.netPriceUsd,
        usdToMyr: a.usdToMyr,
        costMyr: a.costMyr,
        pricingConfigId: a.pricingConfigId,
        liveUnitId: a.esimUnitId,
      },
    });
    await expect(second).rejects.toMatchObject({ code: 'P2002' });
  });

  it('a live attempt must hold the live slot (CHECK)', async () => {
    const res = await h.websiteOrder([{ sku: SKU, quantity: 1 }]);
    await h.work();
    const [unit] = await unitsOf(h.db, res.body.orderId);
    await expect(h.db.providerOrder.update({ where: { id: unit!.attempts[0]!.id }, data: { liveUnitId: null } })).rejects.toThrow(/ProviderOrder_live_slot|check constraint/i);
  });

  it('an eSIM cannot be REFUNDED without being revoked (CHECK)', async () => {
    const res = await h.websiteOrder([{ sku: SKU, quantity: 1 }]);
    const [unit] = await unitsOf(h.db, res.body.orderId);
    await expect(h.db.esimUnit.update({ where: { id: unit!.id }, data: { status: 'REFUNDED' } })).rejects.toThrow(/EsimUnit_refunded_is_revoked|check constraint/i);
  });

  it('the same marketplace order cannot be stored twice', async () => {
    await deliveredMarketplaceOrder('SHOPEE', 'SHP-UNIQ', 1);
    const o = await h.db.order.findFirstOrThrow();
    await expect(
      h.db.order.create({ data: { channel: 'SHOPEE', externalOrderId: 'SHP-UNIQ', status: 'RECEIVED', totalPaidMyr: new Prisma.Decimal(1), placedAt: o.placedAt } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('a product is listed at most once per channel', async () => {
    const v = await h.db.variation.findFirstOrThrow({ where: { channel: 'SHOPEE' } });
    const other = await h.db.listing.findFirstOrThrow({ where: { channel: 'SHOPEE', id: { not: v.listingId } }, include: { tiers: { include: { options: true } } } });
    const [t1, t2] = other.tiers.sort((a, b) => a.level - b.level);
    await expect(
      h.db.variation.create({
        data: {
          listingId: other.id,
          channel: 'SHOPEE',
          providerProductId: v.providerProductId,
          sellerSku: 'DUPLICATE-SKU',
          tier1OptionId: t1!.options[0]!.id,
          tier2OptionId: t2!.options[0]!.id,
          computedPriceMyr: v.computedPriceMyr,
          computedWithConfigId: v.computedWithConfigId,
          effectivePriceMyr: v.effectivePriceMyr,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});
