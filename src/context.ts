import type { Env } from './config/env.js';
import { createDb, type Db } from './lib/db.js';
import { FakeMarketplace } from './channels/fake.js';
import { ShopeeClient } from './channels/shopee/client.js';
import { LazadaClient } from './channels/lazada/client.js';
import { publishListingHandler, pushPriceHandler, type Marketplaces } from './channels/jobs.js';
import {
  JOB_POLL_CHANNEL_ORDERS,
  JOB_SYNC_CHANNEL_ORDER,
  JOB_SYNC_CHANNEL_REFUND,
  pollChannelOrders,
  syncChannelOrderHandler,
  syncChannelRefundHandler,
} from './channels/orderSync.js';
import { JOB_PUBLISH_LISTING } from './grouping/apply.js';
import { JOB_PUSH_PRICE } from './pricing/service.js';
import { FakeProviderServer } from './provider/fake.js';
import { httpTransport, ProviderClient, type ProviderApi } from './provider/client.js';
import { JOB_PURCHASE_ESIM } from './orders/intake.js';
import { JOB_DELIVER_ESIM, purchaseEsimHandler } from './orders/fulfilment.js';
import { JOB_PROCESS_PROVIDER_EVENT, processProviderEventHandler } from './orders/providerEvents.js';
import { deliverEsimHandler, JOB_MARK_CHANNEL_DELIVERED, markChannelDeliveredHandler, StubDelivery, type DeliveryChannel } from './orders/delivery.js';
import { JOB_RECONCILE_PROVIDER, reconcileStuckPurchases } from './orders/reconcile.js';
import { JOB_SYNC_SETTLEMENT, syncSettlementHandler } from './finance/settlement.js';
import type { HandlerMap } from './jobs/worker.js';
import type { RefundDeps } from './refunds/service.js';

export type Log = (msg: string, extra?: unknown) => void;

/** Everything the app needs, built once and passed down (no globals): tests build their own. */
export interface AppContext {
  env: Env;
  db: Db;
  provider: ProviderApi;
  marketplaces: Marketplaces;
  delivery: DeliveryChannel;
  log: Log;
  /** Present when running with fakes (tests, demo, local dev without credentials). */
  fakes?: { provider: FakeProviderServer; shopee: FakeMarketplace; lazada: FakeMarketplace; delivery: StubDelivery };
}

export function buildContext(env: Env, opts: { db?: Db; log?: Log } = {}): AppContext {
  const db = opts.db ?? createDb(env.DATABASE_URL);
  const log: Log = opts.log ?? ((msg, extra) => console.log(`[esim] ${msg}`, extra ?? ''));

  const fakeProvider = new FakeProviderServer(env.PROVIDER_WEBHOOK_SECRET);
  const provider = new ProviderClient(
    env.PROVIDER_MODE === 'live' ? httpTransport(env.PROVIDER_BASE_URL) : fakeProvider.transport,
    { accountId: env.PROVIDER_ACCOUNT_ID, secret: env.PROVIDER_SECRET },
    db,
  );

  const secrets = {
    shopee: { partnerKey: env.SHOPEE_PARTNER_KEY, pushUrl: env.SHOPEE_PUSH_URL },
    lazada: { appKey: env.LAZADA_APP_KEY, appSecret: env.LAZADA_APP_SECRET },
  };
  const fakeShopee = new FakeMarketplace('SHOPEE', secrets);
  const fakeLazada = new FakeMarketplace('LAZADA', secrets);
  const marketplaces: Marketplaces = {
    SHOPEE:
      env.SHOPEE_MODE === 'live'
        ? new ShopeeClient({
            baseUrl: env.SHOPEE_BASE_URL,
            partnerId: env.SHOPEE_PARTNER_ID,
            partnerKey: env.SHOPEE_PARTNER_KEY,
            shopId: env.SHOPEE_SHOP_ID,
            accessToken: env.SHOPEE_ACCESS_TOKEN,
            pushUrl: env.SHOPEE_PUSH_URL,
          })
        : fakeShopee,
    LAZADA:
      env.LAZADA_MODE === 'live'
        ? new LazadaClient({ baseUrl: env.LAZADA_BASE_URL, appKey: env.LAZADA_APP_KEY, appSecret: env.LAZADA_APP_SECRET, accessToken: env.LAZADA_ACCESS_TOKEN })
        : fakeLazada,
  };
  const delivery = new StubDelivery(log);
  return {
    env,
    db,
    provider,
    marketplaces,
    delivery,
    log,
    fakes: { provider: fakeProvider, shopee: fakeShopee, lazada: fakeLazada, delivery },
  };
}

export function refundDeps(ctx: AppContext): RefundDeps {
  return { db: ctx.db, provider: ctx.provider, marketplaces: ctx.marketplaces, log: ctx.log };
}

/** Every background job type and its handler. */
export function buildHandlers(ctx: AppContext): HandlerMap {
  const { db, marketplaces } = ctx;
  return {
    [JOB_PUBLISH_LISTING]: publishListingHandler(db, marketplaces),
    [JOB_PUSH_PRICE]: pushPriceHandler(db, marketplaces),
    [JOB_SYNC_CHANNEL_ORDER]: syncChannelOrderHandler(db, marketplaces),
    [JOB_SYNC_CHANNEL_REFUND]: syncChannelRefundHandler(refundDeps(ctx)),
    [JOB_PURCHASE_ESIM]: purchaseEsimHandler({ db, provider: ctx.provider, log: ctx.log }),
    [JOB_PROCESS_PROVIDER_EVENT]: processProviderEventHandler(db, ctx.log),
    [JOB_DELIVER_ESIM]: deliverEsimHandler(db, ctx.delivery),
    [JOB_MARK_CHANNEL_DELIVERED]: markChannelDeliveredHandler(db, marketplaces),
    [JOB_SYNC_SETTLEMENT]: syncSettlementHandler(db, marketplaces),
    [JOB_RECONCILE_PROVIDER]: async () => {
      await reconcileStuckPurchases(db, ctx.provider);
    },
    [JOB_POLL_CHANNEL_ORDERS]: async (job) => {
      const { channel } = job.payload as { channel: 'SHOPEE' | 'LAZADA' };
      await pollChannelOrders(db, marketplaces, channel);
    },
  };
}
