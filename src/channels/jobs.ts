import type { Job } from '@prisma/client';
import type { Db } from '../lib/db.js';
import { PermanentFailure, RetryLater } from '../jobs/worker.js';
import type { MarketplaceAdapter, MarketplaceChannel } from './types.js';

export type Marketplaces = Record<MarketplaceChannel, MarketplaceAdapter>;

/** PUBLISH_LISTING: create the item with its two tiers and models on Shopee / Lazada. */
export function publishListingHandler(db: Db, marketplaces: Marketplaces) {
  return async (job: Job) => {
    const { listingId } = job.payload as { listingId: string };
    const listing = await db.listing.findUnique({
      where: { id: listingId },
      include: {
        tiers: { include: { options: { orderBy: { position: 'asc' } } }, orderBy: { level: 'asc' } },
        variations: { include: { tier1Option: true, tier2Option: true } },
      },
    });
    if (!listing) throw new PermanentFailure(`listing ${listingId} not found`);
    if (listing.channel === 'WEBSITE' || listing.externalItemId) return; // nothing to do / already published
    if (listing.constraintStatus === 'VIOLATED') throw new PermanentFailure(`listing violates ${listing.channel} limits`);
    const [t1, t2] = listing.tiers;
    if (!t1 || !t2) throw new PermanentFailure('listing must have two tiers');

    const adapter = marketplaces[listing.channel];
    const result = await adapter.publishListing({
      listingId: listing.id,
      title: listing.title,
      tier1: { name: t1.name, options: t1.options.map((o) => o.label) },
      tier2: { name: t2.name, options: t2.options.map((o) => o.label) },
      variations: listing.variations
        .filter((v) => v.status === 'ACTIVE')
        .map((v) => ({
          sellerSku: v.sellerSku,
          tier1Index: v.tier1Option.position,
          tier2Index: v.tier2Option.position,
          priceMyr: v.effectivePriceMyr.toFixed(2),
        })),
    });
    const skuIds = new Map(result.skus.map((s) => [s.sellerSku, s.externalSkuId]));
    await db.$transaction([
      db.listing.update({
        where: { id: listing.id },
        data: { externalItemId: result.externalItemId, status: 'ACTIVE', syncStatus: 'SYNCED', lastSyncedAt: new Date(), lastSyncError: null },
      }),
      ...listing.variations.map((v) =>
        db.variation.update({
          where: { id: v.id },
          data: { externalSkuId: skuIds.get(v.sellerSku) ?? null, platformPriceMyr: v.effectivePriceMyr, priceSyncStatus: 'SYNCED' },
        }),
      ),
    ]);
  };
}

/**
 * PUSH_PRICE: sends a variation's CURRENT effective price to its marketplace. The job reads the
 * price when it runs (not when it was queued), so a burst of edits results in one push of the last
 * value. If the price changed again while pushing, the job re-runs instead of marking it synced.
 */
export function pushPriceHandler(db: Db, marketplaces: Marketplaces) {
  return async (job: Job) => {
    const { variationId } = job.payload as { variationId: string };
    const v = await db.variation.findUnique({ where: { id: variationId }, include: { listing: true } });
    if (!v) throw new PermanentFailure(`variation ${variationId} not found`);
    if (v.channel === 'WEBSITE') return;
    if (v.listing.constraintStatus === 'VIOLATED') {
      await db.variation.update({ where: { id: v.id }, data: { priceSyncStatus: 'HELD' } });
      return;
    }
    if (!v.listing.externalItemId || !v.externalSkuId) return; // not published yet: publish sends current prices
    if (v.platformPriceMyr?.equals(v.effectivePriceMyr)) {
      await db.variation.update({ where: { id: v.id }, data: { priceSyncStatus: 'SYNCED' } });
      return;
    }
    try {
      await marketplaces[v.channel].updatePrices([
        { externalItemId: v.listing.externalItemId, externalSkuId: v.externalSkuId, sellerSku: v.sellerSku, priceMyr: v.effectivePriceMyr.toFixed(2) },
      ]);
    } catch (e) {
      // visible to the admin while it keeps retrying
      await db.variation.update({ where: { id: v.id }, data: { priceSyncStatus: 'FAILED' } });
      await db.listing.update({ where: { id: v.listingId }, data: { lastSyncError: String((e as Error).message) } });
      throw e;
    }
    const updated = await db.variation.updateMany({
      where: { id: v.id, priceVersion: v.priceVersion },
      data: { platformPriceMyr: v.effectivePriceMyr, priceSyncStatus: 'SYNCED' },
    });
    if (updated.count === 0) throw new RetryLater(0, 'price changed while pushing: push the newer price', false);
  };
}
