import type { PricingConfig } from '@prisma/client';
import type { Db } from '../lib/db.js';
import { enqueue } from '../jobs/queue.js';
import { defaultPriceMyr } from '../pricing/price.js';
import type { GroupingResult, ProposedListing } from './algorithm.js';

export const JOB_PUBLISH_LISTING = 'PUBLISH_LISTING';

/** Our SKU code for a product, the same on every channel: CN-D-1GB-4D, HK-MO-D-100GB-30D, TH-P-10GB-7D. */
export function sellerSkuFor(p: { destinationCode: string; productType: string; dataLabel: string; usageDays: number }): string {
  const type = p.productType === 'DAILY_PACK' ? 'D' : 'P';
  const data = p.dataLabel === 'Unlimited' ? 'UNL' : p.dataLabel.toUpperCase();
  return `${p.destinationCode}-${type}-${data}-${p.usageDays}D`;
}

/**
 * Stores the algorithm's proposal as listings. Idempotent: a listing whose groupingKey already exists
 * on the channel is left untouched, so re-running never reshuffles live marketplace listings (moving a
 * SKU to another Shopee/Lazada item would lose its sales history and reviews). Marketplace listings are
 * created as DRAFT and published by a PUBLISH_LISTING job.
 */
export async function applyGrouping(db: Db, result: GroupingResult, cfg: PricingConfig) {
  const codes = result.listings.flatMap((l) => l.variations.map((v) => v.productCode));
  const products = new Map(
    (await db.providerProduct.findMany({ where: { productCode: { in: codes } }, include: { destination: true } })).map((p) => [
      p.productCode,
      p,
    ]),
  );
  let created = 0;
  let skipped = 0;
  for (const [i, l] of result.listings.entries()) {
    const exists = await db.listing.findUnique({ where: { channel_groupingKey: { channel: l.channel, groupingKey: l.groupingKey } } });
    if (exists) {
      skipped++;
      continue;
    }
    await createListing(db, l, i, products, cfg);
    created++;
  }
  return { created, skipped };
}

async function createListing(
  db: Db,
  l: ProposedListing,
  sortOrder: number,
  products: Map<string, Awaited<ReturnType<Db['providerProduct']['findMany']>>[number] & { destination: { id: string } }>,
  cfg: PricingConfig,
) {
  const first = products.get(l.variations[0]!.productCode);
  if (!first) throw new Error(`product ${l.variations[0]!.productCode} not in database: sync the catalogue first`);
  const isMarketplace = l.channel !== 'WEBSITE';

  await db.$transaction(async (tx) => {
    const listing = await tx.listing.create({
      data: {
        channel: l.channel,
        groupingKey: l.groupingKey,
        destinationId: first.destination.id,
        productType: l.productType,
        title: l.title,
        status: isMarketplace ? 'DRAFT' : 'ACTIVE',
        syncStatus: isMarketplace ? 'PENDING' : 'NOT_SYNCED',
        sortOrder,
      },
    });
    const t1 = await tx.listingTier.create({ data: { listingId: listing.id, level: 1, name: l.tier1.name } });
    const t2 = await tx.listingTier.create({ data: { listingId: listing.id, level: 2, name: l.tier2.name } });
    const opt1 = new Map<string, string>();
    const opt2 = new Map<string, string>();
    for (const [pos, o] of l.tier1.options.entries()) {
      const row = await tx.listingTierOption.create({
        data: { tierId: t1.id, listingId: listing.id, position: pos, label: o.label, sortValue: Math.min(o.sortValue, 2_147_483_647) },
      });
      opt1.set(o.label, row.id);
    }
    for (const [pos, o] of l.tier2.options.entries()) {
      const row = await tx.listingTierOption.create({
        data: { tierId: t2.id, listingId: listing.id, position: pos, label: o.label, sortValue: o.sortValue },
      });
      opt2.set(o.label, row.id);
    }
    await tx.variation.createMany({
      data: l.variations.map((v) => {
        const p = products.get(v.productCode)!;
        const price = defaultPriceMyr(p.netPriceUsd, cfg);
        return {
          listingId: listing.id,
          channel: l.channel,
          providerProductId: p.id,
          tier1OptionId: opt1.get(v.dataLabel)!,
          tier2OptionId: opt2.get(v.daysLabel)!,
          sellerSku: sellerSkuFor({ destinationCode: l.destinationCode, productType: p.productType, dataLabel: p.dataLabel, usageDays: p.usageDays }),
          computedPriceMyr: price,
          computedWithConfigId: cfg.id,
          effectivePriceMyr: price,
          priceSyncStatus: isMarketplace ? 'PENDING' : 'NOT_SYNCED',
        };
      }),
    });
    if (isMarketplace) {
      await enqueue(tx, { type: JOB_PUBLISH_LISTING, payload: { listingId: listing.id }, dedupeKey: `${JOB_PUBLISH_LISTING}:${listing.id}` });
    }
  });
}
