import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { Db } from '../../lib/db.js';
import { AppError, unprocessable } from '../../lib/errors.js';
import { money, sum } from '../../lib/money.js';
import { upsertOrder } from '../../orders/intake.js';

export const CreateWebsiteOrderSchema = z.object({
  buyerEmail: z.email(),
  buyerName: z.string().min(1).max(200).optional(),
  items: z
    .array(
      z.object({
        /** Website variation SKU, e.g. "TH-P-10GB-7D" */
        sku: z.string().min(1),
        quantity: z.number().int().min(1).max(20),
      }),
    )
    .min(1)
    .max(20),
});
export type CreateWebsiteOrder = z.infer<typeof CreateWebsiteOrderSchema>;

export interface WebsiteOrderResponse {
  orderId: string;
  externalOrderId: string;
  status: string;
  totalPaidMyr: string;
  esimCount: number;
}

/**
 * POST /orders from our website (payment already captured by the PSP: stubbed).
 *
 * Idempotency: the Idempotency-Key header is required.
 *  - our order number is DERIVED from the key, so even two simultaneous requests with the same key
 *    hit the (channel, externalOrderId) unique constraint and become one order;
 *  - the response is stored, so a retry returns exactly the same response;
 *  - the same key with a different body is rejected (422), never silently merged.
 * Prices come from our website variation prices, never from the client.
 */
export async function placeWebsiteOrder(
  db: Db,
  input: { idempotencyKey: string; body: unknown; pspFeeRate: string },
): Promise<{ status: number; body: WebsiteOrderResponse; replayed: boolean }> {
  const key = input.idempotencyKey.trim();
  if (key.length < 8 || key.length > 128) throw unprocessable('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 8-128 characters');
  const body = CreateWebsiteOrderSchema.parse(input.body);
  const requestHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const scope = 'POST /orders';

  const previous = await db.idempotencyRecord.findUnique({ where: { key } });
  if (previous) return replay(previous, requestHash);

  const skus = [...new Set(body.items.map((i) => i.sku))];
  const variations = await db.variation.findMany({
    where: { channel: 'WEBSITE', sellerSku: { in: skus }, status: 'ACTIVE', listing: { status: 'ACTIVE' } },
  });
  const bySku = new Map(variations.map((v) => [v.sellerSku, v]));
  for (const s of skus) if (!bySku.has(s)) throw unprocessable('UNKNOWN_SKU', `unknown or unavailable SKU ${s}`);

  const items = body.items.map((i) => ({ sellerSku: i.sku, quantity: i.quantity, unitPriceMyr: bySku.get(i.sku)!.effectivePriceMyr.toFixed(2) }));
  const total = sum(items.map((i) => money(i.unitPriceMyr).times(i.quantity)));
  const externalOrderId = `WEB-${createHash('sha256').update(key).digest('hex').slice(0, 20).toUpperCase()}`;

  const result = await upsertOrder(
    db,
    {
      channel: 'WEBSITE',
      externalOrderId,
      state: 'PAID',
      rawStatus: 'PAID',
      buyerEmail: body.buyerEmail,
      buyerName: body.buyerName ?? null,
      placedAt: new Date(),
      paidAt: new Date(),
      totalPaidMyr: total.toFixed(2),
      items,
      raw: body,
    },
    { websitePspFeeRate: input.pspFeeRate },
  );
  const response: WebsiteOrderResponse = {
    orderId: result.orderId,
    externalOrderId,
    status: result.status,
    totalPaidMyr: total.toFixed(2),
    esimCount: items.reduce((a, i) => a + i.quantity, 0),
  };
  try {
    await db.idempotencyRecord.create({
      data: { key, scope, requestHash, responseCode: 201, responseBody: response as unknown as Prisma.InputJsonValue },
    });
  } catch (e) {
    // a concurrent request with the same key stored first: answer like it did
    const winner = await db.idempotencyRecord.findUnique({ where: { key } });
    if (winner) return replay(winner, requestHash);
    throw e;
  }
  return { status: 201, body: response, replayed: false };
}

function replay(rec: { requestHash: string; responseCode: number; responseBody: Prisma.JsonValue }, requestHash: string) {
  if (rec.requestHash !== requestHash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'this Idempotency-Key was used with a different request body');
  }
  return { status: rec.responseCode, body: rec.responseBody as unknown as WebsiteOrderResponse, replayed: true };
}
