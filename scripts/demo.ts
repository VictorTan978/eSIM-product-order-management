/**
 * End-to-end walk-through on the dev database, with the fake provider and fake Shopee (no
 * credentials needed). Run after `npx prisma db seed`:
 *
 *   npm run demo
 *
 * 1. A Shopee order for 3 eSIMs arrives by push; the same push is replayed and the poll also sees it.
 * 2. Three eSIMs are bought from the provider (one idempotency key each); the provider's
 *    "issued" webhooks arrive, one of them twice.
 * 3. The buyer returns 1 of the 3 eSIMs: only that one is revoked, its QR code is gone.
 * 4. The admin records what the provider credited back; Shopee's escrow arrives; profit is final.
 *
 * Every run uses new order ids, so it can be repeated.
 */
import { loadEnv } from '../src/config/env.js';
import { buildContext, buildHandlers } from '../src/context.js';
import { buildApp } from '../src/http/app.js';
import { createDb } from '../src/lib/db.js';
import { drain } from '../src/jobs/worker.js';
import { syncChannelOrder } from '../src/channels/orderSync.js';
import type { ChannelOrder } from '../src/channels/types.js';

const env = loadEnv({ PROVIDER_MODE: 'fake', SHOPEE_MODE: 'fake', LAZADA_MODE: 'fake' });
const db = createDb(env.DATABASE_URL);
const ctx = buildContext(env, { db, log: () => {} });
const app = buildApp(ctx);
const handlers = buildHandlers(ctx);
const { provider, shopee, delivery } = ctx.fakes!;
const ADMIN = { 'x-admin-key': env.ADMIN_API_KEY, 'x-admin-user': 'demo-admin' };
const work = () => drain(db, handlers, { includeDelayed: true, maxRounds: 50 });

const step = (n: number, title: string) => console.log(`\n\x1b[1m${n}. ${title}\x1b[0m`);
const say = (s: string) => console.log(`   ${s}`);

async function main() {
  await app.ready();
  const sku = 'CN-D-1GB-4D';
  const v = await db.variation.findFirst({ where: { channel: 'SHOPEE', sellerSku: sku }, include: { listing: true } });
  if (!v) throw new Error('No listings found: run `npx prisma db seed` first.');
  const orderSn = `DEMO${Date.now().toString(36).toUpperCase()}`;

  step(1, `Shopee order ${orderSn}: 3 × ${sku} (listing "${v.listing.title}")`);
  const order: ChannelOrder = {
    externalOrderId: orderSn,
    rawStatus: 'READY_TO_SHIP',
    state: 'PAID',
    buyerName: 'demo-buyer',
    placedAt: new Date(),
    paidAt: new Date(),
    totalPaidMyr: v.effectivePriceMyr.times(3).toFixed(2),
    items: [{ sellerSku: sku, externalItemRef: 'demo-item', quantity: 3, unitPriceMyr: v.effectivePriceMyr.toFixed(2), externalOrderItemIds: [] }],
    raw: { demo: true },
  };
  shopee.putOrder(order);
  const push = shopee.orderPush(orderSn, 'READY_TO_SHIP');
  const sendPush = () => app.inject({ method: 'POST', url: '/webhooks/shopee', headers: push.headers, payload: push.rawBody });
  await Promise.all([sendPush(), sendPush(), syncChannelOrder(db, ctx.marketplaces, 'SHOPEE', orderSn)]);
  say('push delivered twice + the poll ran at the same time');
  await work();
  const saved = await db.order.findUniqueOrThrow({
    where: { channel_externalOrderId: { channel: 'SHOPEE', externalOrderId: orderSn } },
    include: { items: { include: { units: { include: { attempts: true }, orderBy: { unitIndex: 'asc' } } } } },
  });
  const units = saved.items[0]!.units;
  say(`orders stored: ${await db.order.count({ where: { externalOrderId: orderSn } })}, eSIM units: ${units.length}`);

  step(2, 'Buying the eSIMs from the provider');
  for (const u of units) say(`unit ${u.unitIndex}: key ${u.attempts[0]!.idempotencyKey.slice(0, 8)}…  channelOrderNo ${u.attempts[0]!.channelOrderNo}`);
  say(`order/create calls: ${provider.createCalls.length}`);
  for (const u of units) {
    const hook = provider.issue(u.attempts[0]!.idempotencyKey);
    await app.inject({ method: 'POST', url: '/webhooks/provider', payload: hook });
    if (u.unitIndex === 1) await app.inject({ method: 'POST', url: '/webhooks/provider', payload: hook }); // duplicate
  }
  await work();
  say(`"issued" webhooks: 4 (one duplicated) -> eSIMs bought: ${provider.esimsBought}, deliveries sent: ${delivery.sent.length}`);
  say(`order status: ${(await db.order.findUniqueOrThrow({ where: { id: saved.id } })).status}; Shopee told it is shipped: ${shopee.delivered.some((d) => d.externalOrderId === orderSn)}`);

  step(3, 'Buyer returns 1 of the 3 eSIMs on Shopee');
  shopee.putRefund({
    externalRefundId: `RET-${orderSn}`,
    externalOrderId: orderSn,
    kind: 'RETURN',
    state: 'ACCEPTED',
    refundAmountMyr: v.effectivePriceMyr.toFixed(2),
    reason: 'did not travel',
    items: [{ sellerSku: sku, quantity: 1, externalOrderItemIds: [] }],
    raw: {},
  });
  const rp = shopee.refundPush(`RET-${orderSn}`, orderSn, 'ACCEPTED');
  await app.inject({ method: 'POST', url: '/webhooks/shopee', headers: rp.headers, payload: rp.rawBody });
  await work();
  const after = await db.esimUnit.findMany({ where: { orderItem: { orderId: saved.id } }, orderBy: { unitIndex: 'asc' } });
  for (const u of after) {
    const qr = await app.inject({ method: 'GET', url: `/esims/${u.id}/qr` });
    say(`unit ${u.unitIndex}: ${u.status.padEnd(9)} QR endpoint -> HTTP ${qr.statusCode}`);
  }

  step(4, 'Provider credit and Shopee escrow');
  const item = await db.refundItem.findFirstOrThrow({ where: { refund: { orderId: saved.id } } });
  const cost = units[0]!.attempts[0]!.netPriceUsd;
  await app.inject({ method: 'POST', url: `/admin/refund-items/${item.id}/provider-credit`, headers: ADMIN, payload: { creditUsd: cost.toFixed(2) } });
  say(`provider credited USD ${cost.toFixed(2)} (full cost, eSIM never activated)`);
  const before = (await app.inject({ method: 'GET', url: `/orders/${saved.id}/profit`, headers: ADMIN })).json();
  say(`profit before escrow (estimate): RM ${before.profitMyr} [${before.profitState}]`);

  const paid = v.effectivePriceMyr.times(3);
  const refund = v.effectivePriceMyr;
  const commission = paid.minus(refund).times('0.06').toDecimalPlaces(2);
  const service = paid.minus(refund).times('0.05').toDecimalPlaces(2);
  const txn = paid.minus(refund).times('0.02').toDecimalPlaces(2);
  const net = paid.minus(refund).minus(commission).minus(service).minus(txn);
  shopee.putSettlement(orderSn, {
    final: true,
    netPayoutMyr: net.toFixed(2),
    lines: [
      { type: 'ITEM_PRICE', externalRef: 'escrow:item', amountMyr: paid.toFixed(2) },
      { type: 'REFUND', externalRef: 'escrow:refund', amountMyr: refund.negated().toFixed(2) },
      { type: 'COMMISSION', externalRef: 'escrow:commission_fee', amountMyr: commission.negated().toFixed(2) },
      { type: 'SERVICE_FEE', externalRef: 'escrow:service_fee', amountMyr: service.negated().toFixed(2) },
      { type: 'TRANSACTION_FEE', externalRef: 'escrow:seller_transaction_fee', amountMyr: txn.negated().toFixed(2) },
    ],
    raw: {},
  });
  shopee.putOrder({ ...order, state: 'COMPLETED', rawStatus: 'COMPLETED' });
  const cp = shopee.orderPush(orderSn, 'COMPLETED');
  await app.inject({ method: 'POST', url: '/webhooks/shopee', headers: cp.headers, payload: cp.rawBody });
  await work();
  const p = (await app.inject({ method: 'GET', url: `/orders/${saved.id}/profit`, headers: ADMIN })).json();
  console.log();
  console.table({
    'buyer paid': p.buyerPaidMyr,
    'Shopee escrow (after fees & refund)': p.revenueMyr,
    'provider cost (3 eSIMs)': `-${p.costMyr}`,
    'provider credit (1 eSIM)': p.providerCreditMyr,
    'profit': `${p.profitMyr} (${p.profitState})`,
  });
  say('See also: npm run report');
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await app.close();
    await db.$disconnect();
  });
