import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import type { AppContext } from '../context.js';
import { refundDeps } from '../context.js';
import { AppError, notFound } from '../lib/errors.js';
import { placeWebsiteOrder } from '../channels/website/orders.js';
import { receiveMarketplacePush } from '../channels/orderSync.js';
import { PROVIDER_ACK, receiveProviderWebhook } from '../orders/providerEvents.js';
import { buyerEsims } from '../orders/delivery.js';
import { resumePurchases } from '../orders/fulfilment.js';
import {
  approveRefund,
  markProviderCreditRequested,
  recordProviderCredit,
  rejectRefund,
  requestWebsiteRefund,
} from '../refunds/service.js';
import { setPriceOverride, setPricingConfig } from '../pricing/service.js';
import { listOrderProfit, orderProfit, serializeProfit } from '../finance/profit.js';
import { profitByDayChannelDestination, refundRateByProduct } from '../finance/reports.js';
import { syncCatalogue } from '../catalogue/sync.js';
import { loadCatalogueFile } from '../catalogue/load.js';
import { repriceProducts } from '../pricing/service.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

const Channel = z.enum(['WEBSITE', 'SHOPEE', 'LAZADA']);
const Money = z.union([z.string().regex(/^\d+(\.\d{1,2})?$/), z.number().nonnegative()]).transform(String);

export function buildApp(ctx: AppContext): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1_000_000 });
  const { db } = ctx;

  // keep the raw body: Shopee / Lazada signatures are computed over the exact bytes
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as FastifyRequest).rawBody = body as string;
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch (e) {
      done(new AppError(400, 'INVALID_JSON', 'body is not valid JSON'), undefined);
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: err.code, message: err.message, details: err.details });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'VALIDATION_ERROR', message: 'invalid request', details: err.issues });
    }
    ctx.log('unhandled error', err);
    return reply.status(500).send({ error: 'INTERNAL', message: 'internal error' });
  });

  const admin = (req: FastifyRequest) => {
    if (req.headers['x-admin-key'] !== ctx.env.ADMIN_API_KEY) throw new AppError(401, 'UNAUTHORIZED', 'admin key required');
    return String(req.headers['x-admin-user'] ?? 'admin');
  };

  app.get('/health', async () => ({ ok: true }));

  // ───────────── shop (website) ─────────────

  /** Listings with their two tiers and variation prices: what a shop page renders. */
  app.get('/listings', async (req) => {
    const q = z.object({ channel: Channel.default('WEBSITE'), destination: z.string().optional() }).parse(req.query);
    const listings = await db.listing.findMany({
      where: { channel: q.channel, ...(q.destination ? { destination: { code: q.destination } } : {}) },
      orderBy: { sortOrder: 'asc' },
      include: {
        destination: true,
        tiers: { orderBy: { level: 'asc' }, include: { options: { orderBy: { position: 'asc' } } } },
        variations: { where: { status: 'ACTIVE' }, include: { tier1Option: true, tier2Option: true } },
      },
    });
    return listings.map((l) => ({
      id: l.id,
      channel: l.channel,
      title: l.title,
      destination: l.destination.code,
      productType: l.productType,
      status: l.status,
      tiers: l.tiers.map((t) => ({ name: t.name, options: t.options.map((o) => o.label) })),
      variations: l.variations
        .sort((a, b) => a.tier1Option.position - b.tier1Option.position || a.tier2Option.position - b.tier2Option.position)
        .map((v) => ({ id: v.id, sku: v.sellerSku, data: v.tier1Option.label, days: v.tier2Option.label, priceMyr: v.effectivePriceMyr.toFixed(2) })),
    }));
  });

  app.post('/orders', async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string') throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
    const r = await placeWebsiteOrder(db, { idempotencyKey: key, body: req.body, pspFeeRate: ctx.env.WEBSITE_PSP_FEE_RATE });
    return reply.status(r.status).header('Idempotent-Replayed', String(r.replayed)).send(r.body);
  });

  app.get('/orders/:id', async (req) => {
    const { id } = req.params as { id: string };
    const order = await db.order.findUnique({ where: { id }, include: { items: true, refunds: { include: { items: true } } } });
    if (!order) throw notFound('order');
    return {
      id: order.id,
      channel: order.channel,
      externalOrderId: order.externalOrderId,
      status: order.status,
      totalPaidMyr: order.totalPaidMyr.toFixed(2),
      items: order.items.map((i) => ({ lineNo: i.lineNo, productCode: i.productCode, productName: i.productName, quantity: i.quantity, unitPriceMyr: i.unitPriceMyr.toFixed(2) })),
      esims: await buyerEsims(db, order.id),
      refunds: order.refunds.map((r) => ({ id: r.id, status: r.status, buyerRefundMyr: r.buyerRefundMyr.toFixed(2), units: r.items.map((i) => i.esimUnitId) })),
    };
  });

  /** The buyer's eSIMs: QR codes are only returned for live eSIMs; refunded ones are hidden. */
  app.get('/orders/:id/esims', async (req) => {
    const { id } = req.params as { id: string };
    if (!(await db.order.findUnique({ where: { id } }))) throw notFound('order');
    return buyerEsims(db, id);
  });

  app.get('/esims/:unitId/qr', async (req, reply) => {
    const { unitId } = req.params as { unitId: string };
    const unit = await db.esimUnit.findUnique({ where: { id: unitId }, include: { issuedProviderOrder: true } });
    if (!unit) throw notFound('eSIM');
    if (unit.revokedAt || unit.status === 'REFUNDED') return reply.status(410).send({ error: 'REFUNDED', message: 'this eSIM was refunded' });
    if (!unit.issuedProviderOrder?.qrCode) return reply.status(409).send({ error: 'NOT_READY', message: 'eSIM not issued yet' });
    return { iccid: unit.issuedProviderOrder.iccid, qrCode: unit.issuedProviderOrder.qrCode };
  });

  app.post('/orders/:id/refund-requests', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ unitIds: z.array(z.string()).min(1), reason: z.string().max(500).optional(), requestId: z.string().min(8).max(100) }).parse(req.body);
    const r = await requestWebsiteRefund(refundDeps(ctx), { orderId: id, ...body });
    return reply.status(201).send(r);
  });

  // ───────────── webhooks ─────────────

  /** Provider webhook: always answer exactly {"code":"0000","msg":"success"} once stored. */
  app.post('/webhooks/provider', async (req, reply) => {
    const r = await receiveProviderWebhook(db, req.body, ctx.env.PROVIDER_WEBHOOK_SECRET);
    if (!r.accepted) return reply.status(401).send({ code: '401', msg: 'invalid signature' });
    return reply.status(200).send(PROVIDER_ACK);
  });

  for (const channel of ['SHOPEE', 'LAZADA'] as const) {
    app.post(`/webhooks/${channel.toLowerCase()}`, async (req, reply) => {
      const r = await receiveMarketplacePush(db, ctx.marketplaces, channel, {
        rawBody: req.rawBody ?? JSON.stringify(req.body ?? {}),
        headers: req.headers,
        url: ctx.env.SHOPEE_PUSH_URL,
      });
      if (!r.accepted) return reply.status(401).send({ error: 'INVALID_SIGNATURE' });
      return reply.status(200).send({});
    });
  }

  // ───────────── admin ─────────────

  app.get('/admin/listings', async (req) => {
    admin(req);
    const q = z.object({ channel: Channel }).parse(req.query);
    const listings = await db.listing.findMany({
      where: { channel: q.channel },
      orderBy: { sortOrder: 'asc' },
      include: { variations: { select: { id: true, sellerSku: true, effectivePriceMyr: true, priceSyncStatus: true } } },
    });
    return listings.map((l) => {
      const prices = l.variations.map((v) => Number(v.effectivePriceMyr));
      const failed = l.variations.filter((v) => v.priceSyncStatus === 'FAILED');
      return {
        id: l.id,
        title: l.title,
        groupingKey: l.groupingKey,
        status: l.status,
        externalItemId: l.externalItemId,
        constraintStatus: l.constraintStatus,
        constraintNote: l.constraintNote,
        skus: l.variations.length,
        minPriceMyr: Math.min(...prices).toFixed(2),
        maxPriceMyr: Math.max(...prices).toFixed(2),
        priceRatio: (Math.max(...prices) / Math.min(...prices)).toFixed(2),
        priceSyncFailed: failed.length,
        failedPricePushes: failed.map((v) => ({ variationId: v.id, sku: v.sellerSku, priceMyr: v.effectivePriceMyr.toFixed(2) })),
        // the stored error outlives a successful retry: only show it while a push is still failing
        lastSyncError: failed.length > 0 ? l.lastSyncError : null,
      };
    });
  });

  app.put('/admin/variations/:id/price', async (req) => {
    const by = admin(req);
    const { id } = req.params as { id: string };
    const body = z.object({ priceMyr: Money.nullable() }).parse(req.body);
    const v = await setPriceOverride(db, { variationId: id, priceMyr: body.priceMyr, by });
    return { id: v.id, channel: v.channel, effectivePriceMyr: v.effectivePriceMyr.toFixed(2), overridePriceMyr: v.overridePriceMyr?.toFixed(2) ?? null, priceSyncStatus: v.priceSyncStatus };
  });

  app.post('/admin/pricing-config', async (req) => {
    const by = admin(req);
    const body = z.object({ markup: Money, usdToMyr: Money }).parse(req.body);
    const cfg = await setPricingConfig(db, { ...body, by });
    return { version: cfg.version, markup: cfg.markup.toString(), usdToMyr: cfg.usdToMyr.toString() };
  });

  app.post('/admin/catalogue/sync', async (req) => {
    admin(req);
    const r = await syncCatalogue(db, loadCatalogueFile());
    const repriced = await repriceProducts(db, r.changedProductIds);
    return { ...r, changedProductIds: undefined, createdProductIds: undefined, repriced };
  });

  app.get('/admin/refunds', async (req) => {
    admin(req);
    const q = z.object({ status: z.enum(['REQUESTED', 'APPROVED', 'REJECTED', 'COMPLETED']).optional() }).parse(req.query);
    return db.refund.findMany({ where: q.status ? { status: q.status } : {}, include: { items: true }, orderBy: { requestedAt: 'desc' }, take: 200 });
  });

  app.post('/admin/refunds/:id/approve', async (req) => {
    const by = admin(req);
    const { id } = req.params as { id: string };
    const body = z.object({ amounts: z.array(z.object({ refundItemId: z.string(), buyerAmountMyr: Money })).optional() }).parse(req.body ?? {});
    return refundView(await approveRefund(refundDeps(ctx), { refundId: id, by, amounts: body.amounts }));
  });

  app.post('/admin/refunds/:id/reject', async (req) => {
    const by = admin(req);
    const { id } = req.params as { id: string };
    const body = z.object({ reason: z.string().optional() }).parse(req.body ?? {});
    return refundView(await rejectRefund(db, { refundId: id, by, reason: body.reason }));
  });

  app.post('/admin/refund-items/:id/provider-claim', async (req) => {
    admin(req);
    const { id } = req.params as { id: string };
    const body = z.object({ ticketRef: z.string().optional() }).parse(req.body ?? {});
    return markProviderCreditRequested(db, { refundItemId: id, ticketRef: body.ticketRef });
  });

  app.post('/admin/refund-items/:id/provider-credit', async (req) => {
    const by = admin(req);
    const { id } = req.params as { id: string };
    const body = z.object({ creditUsd: Money, ticketRef: z.string().optional() }).parse(req.body);
    return recordProviderCredit(db, { refundItemId: id, creditUsd: body.creditUsd, by, ticketRef: body.ticketRef });
  });

  app.post('/admin/provider/resume-purchases', async (req) => {
    admin(req);
    await resumePurchases(db);
    return { resumed: true };
  });

  app.get('/admin/jobs', async (req) => {
    admin(req);
    const q = z.object({ status: z.enum(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED']).default('FAILED') }).parse(req.query);
    return db.job.findMany({ where: { status: q.status }, orderBy: { createdAt: 'desc' }, take: 100 });
  });

  // ───────────── profit & reports ─────────────

  app.get('/orders/:id/profit', async (req) => {
    admin(req);
    const { id } = req.params as { id: string };
    const p = await orderProfit(db, id);
    if (!p) throw notFound('order');
    return serializeProfit(p);
  });

  app.get('/admin/orders/profit', async (req) => {
    admin(req);
    const q = z.object({ channel: Channel.optional() }).parse(req.query);
    return (await listOrderProfit(db, q)).map(serializeProfit);
  });

  app.get('/reports/profit-by-day', async (req) => {
    admin(req);
    const q = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).parse(req.query);
    return profitByDayChannelDestination(db, q);
  });

  app.get('/reports/refund-rate', async (req) => {
    admin(req);
    return refundRateByProduct(db);
  });

  return app;
}

/** Money as 2-decimal strings in API responses (Decimal alone would print "10" for 10.00). */
function refundView<T extends { buyerRefundMyr: { toFixed(n: number): string } }>(r: T) {
  return { ...r, buyerRefundMyr: r.buyerRefundMyr.toFixed(2) };
}
