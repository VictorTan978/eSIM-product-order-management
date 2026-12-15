import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { loadEnv } from '../../src/config/env.js';
import { buildContext, buildHandlers, type AppContext } from '../../src/context.js';
import { buildApp } from '../../src/http/app.js';
import { createDb, type Db } from '../../src/lib/db.js';
import { drain, type HandlerMap } from '../../src/jobs/worker.js';
import type { ChannelOrder, MarketplaceChannel } from '../../src/channels/types.js';
import { FAKE_MODES, testDatabaseUrl } from './test-env.js';

export const ADMIN = { 'x-admin-key': 'test-admin-key', 'x-admin-user': 'tester' };

/**
 * One app instance against the test schema, with a fake provider and fake marketplaces.
 * Requests go through the real HTTP layer (fastify.inject); background jobs run with work().
 */
export interface Harness {
  ctx: AppContext;
  db: Db;
  app: FastifyInstance;
  handlers: HandlerMap;
  fakes: NonNullable<AppContext['fakes']>;
  logs: string[];
  /** Run all due jobs (and jobs scheduled later, unless includeDelayed=false) until none are left. */
  work(opts?: { includeDelayed?: boolean }): Promise<number>;
  reset(): Promise<void>;
  websiteOrder(items: Array<{ sku: string; quantity: number }>, key?: string, buyerEmail?: string): Promise<{ status: number; body: any; key: string }>;
  providerWebhook(body: unknown): Promise<{ status: number; body: any }>;
  /** Issue every eSIM the provider has accepted but not issued yet, through the signed webhook. */
  issueAll(): Promise<void>;
  marketplaceOrder(channel: MarketplaceChannel, id: string, items: Array<{ sku: string; quantity: number }>, state?: ChannelOrder['state']): Promise<ChannelOrder>;
  push(channel: MarketplaceChannel, signed: { rawBody: string; headers: Record<string, string> }): Promise<{ status: number }>;
  close(): Promise<void>;
}

export async function createHarness(): Promise<Harness> {
  const url = testDatabaseUrl();
  const env = loadEnv({ DATABASE_URL: url, ...FAKE_MODES, ADMIN_API_KEY: ADMIN['x-admin-key'], WEBSITE_PSP_FEE_RATE: '0.03' });
  const db = createDb(url);
  const logs: string[] = [];
  const ctx = buildContext(env, { db, log: (m) => logs.push(m) });
  const app = buildApp(ctx);
  await app.ready();
  const handlers = buildHandlers(ctx);
  const fakes = ctx.fakes!;

  const h: Harness = {
    ctx,
    db,
    app,
    handlers,
    fakes,
    logs,
    work: (opts = {}) => drain(db, handlers, { includeDelayed: opts.includeDelayed ?? true, maxRounds: 50 }),
    async reset() {
      fakes.provider.reset();
      fakes.shopee.reset();
      fakes.lazada.reset();
      fakes.delivery.reset();
      logs.length = 0;
      await db.$executeRawUnsafe(`
        TRUNCATE "SettlementLine", "OrderSettlement", "RefundItem", "Refund", "ProviderOrder", "EsimUnit", "OrderItem", "Order",
                 "WebhookEvent", "IdempotencyRecord", "Job", "SystemState" CASCADE`);
      await db.$executeRawUnsafe(`
        UPDATE "Variation" SET "overridePriceMyr" = NULL, "overrideSetBy" = NULL, "overrideSetAt" = NULL,
               "effectivePriceMyr" = "computedPriceMyr", "platformPriceMyr" = "computedPriceMyr", "priceSyncStatus" = 'SYNCED'
        WHERE "channel" <> 'WEBSITE'`);
      await db.$executeRawUnsafe(`
        UPDATE "Variation" SET "overridePriceMyr" = NULL, "effectivePriceMyr" = "computedPriceMyr" WHERE "channel" = 'WEBSITE'`);
      await db.listing.updateMany({ data: { constraintStatus: 'OK', constraintNote: null, lastSyncError: null } });
    },
    async websiteOrder(items, key = randomUUID(), buyerEmail = 'buyer@example.com') {
      const res = await app.inject({
        method: 'POST',
        url: '/orders',
        headers: { 'idempotency-key': key, 'content-type': 'application/json' },
        payload: { buyerEmail, buyerName: 'Test Buyer', items },
      });
      return { status: res.statusCode, body: res.json(), key };
    },
    async providerWebhook(body) {
      const res = await app.inject({ method: 'POST', url: '/webhooks/provider', payload: body as object });
      return { status: res.statusCode, body: res.json() };
    },
    async issueAll() {
      const waiting = await db.providerOrder.findMany({ where: { status: { in: ['CREATED', 'SUBMITTED'] } } });
      for (const a of waiting) {
        if (!fakes.provider.orders.has(a.idempotencyKey)) continue;
        await h.providerWebhook(fakes.provider.issue(a.idempotencyKey));
      }
      await h.work();
    },
    async marketplaceOrder(channel, id, items, state = 'PAID') {
      const variations = await db.variation.findMany({ where: { channel, sellerSku: { in: items.map((i) => i.sku) } } });
      const price = (sku: string) => variations.find((v) => v.sellerSku === sku)!.effectivePriceMyr;
      const total = items.reduce((a, i) => a.plus(price(i.sku).times(i.quantity)), price(items[0]!.sku).times(0));
      const order: ChannelOrder = {
        externalOrderId: id,
        rawStatus: state === 'PAID' ? (channel === 'SHOPEE' ? 'READY_TO_SHIP' : 'pending') : state,
        state,
        buyerName: 'mp-buyer',
        placedAt: new Date(),
        paidAt: state === 'UNPAID' ? null : new Date(),
        totalPaidMyr: total.toFixed(2),
        items: items.map((i, n) => ({
          sellerSku: i.sku,
          externalItemRef: `${channel}-${i.sku}`,
          quantity: i.quantity,
          unitPriceMyr: price(i.sku).toFixed(2),
          // Lazada: one order_item_id per unit
          externalOrderItemIds: channel === 'LAZADA' ? Array.from({ length: i.quantity }, (_, u) => `${id}-${n + 1}-${u + 1}`) : [],
        })),
        raw: { fake: true },
      };
      (channel === 'SHOPEE' ? fakes.shopee : fakes.lazada).putOrder(order);
      return order;
    },
    async push(channel, signed) {
      const res = await app.inject({
        method: 'POST',
        url: `/webhooks/${channel.toLowerCase()}`,
        headers: signed.headers,
        payload: signed.rawBody,
      });
      return { status: res.statusCode };
    },
    async close() {
      await app.close();
      await db.$disconnect();
    },
  };
  return h;
}

/** Units of an order with their attempts, ordered. */
export async function unitsOf(db: Db, orderId: string) {
  return db.esimUnit.findMany({
    where: { orderItem: { orderId } },
    include: { attempts: { orderBy: { attemptNo: 'asc' } }, issuedProviderOrder: true, orderItem: true },
    orderBy: [{ orderItem: { lineNo: 'asc' } }, { unitIndex: 'asc' }],
  });
}
