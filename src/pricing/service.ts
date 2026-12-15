import type { Channel, PricingConfig } from '@prisma/client';
import type { Db, DbOrTx, Tx } from '../lib/db.js';
import { AppError, notFound, unprocessable } from '../lib/errors.js';
import { dec, fromSen, money, toSen, type DecimalLike } from '../lib/money.js';
import { allowedPriceRange, validateListing } from '../grouping/constraints.js';
import { CHANNEL_RULES } from '../grouping/rules.js';
import { enqueue } from '../jobs/queue.js';
import { defaultPriceMyr, effectivePrice } from './price.js';

export const JOB_PUSH_PRICE = 'PUSH_PRICE';

export async function getActivePricingConfig(db: DbOrTx): Promise<PricingConfig> {
  const cfg = await db.pricingConfig.findFirst({
    where: { effectiveFrom: { lte: new Date() } },
    orderBy: { version: 'desc' },
  });
  if (!cfg) throw new AppError(500, 'NO_PRICING_CONFIG', 'no pricing config: run the seed');
  return cfg;
}

const isMarketplace = (c: Channel) => c === 'SHOPEE' || c === 'LAZADA';

/** Enqueue a price push for a marketplace variation (dedupe: one live push job per variation). */
async function queuePush(tx: DbOrTx, variationId: string, channel: Channel): Promise<void> {
  if (!isMarketplace(channel)) return;
  await enqueue(tx, { type: JOB_PUSH_PRICE, payload: { variationId }, dedupeKey: `${JOB_PUSH_PRICE}:${variationId}` });
}

/**
 * Admin price override for one variation on one channel (null clears it).
 * Rejected with 422 when it would break the channel's price-ratio limit for the listing,
 * returning the allowed range so the admin can pick a valid price.
 */
export async function setPriceOverride(
  db: Db,
  input: { variationId: string; priceMyr: DecimalLike | null; by: string },
) {
  return db.$transaction(async (tx) => {
    // lock the listing's variations so two concurrent overrides can't together break 7×
    const v = await tx.variation.findUnique({ where: { id: input.variationId } });
    if (!v) throw notFound('variation');
    await tx.$queryRaw`SELECT "id" FROM "Variation" WHERE "listingId" = ${v.listingId} FOR UPDATE`;

    const override = input.priceMyr === null ? null : money(input.priceMyr);
    if (override !== null && override.lte(0)) throw unprocessable('INVALID_PRICE', 'price must be positive');
    const newEffective = effectivePrice(v.computedPriceMyr, override);
    const listing = await tx.listing.findUniqueOrThrow({ where: { id: v.listingId } });
    const wasViolated = listing.constraintStatus === 'VIOLATED';

    const rules = CHANNEL_RULES[v.channel];
    const others = await tx.variation.findMany({
      where: { listingId: v.listingId, id: { not: v.id }, status: 'ACTIVE' },
      select: { effectivePriceMyr: true },
    });
    const otherSen = others.map((o) => toSen(o.effectivePriceMyr));
    const violations = validateListing(rules, {
      tierCount: 2,
      skuCount: others.length + 1,
      pricesSen: [...otherSen, toSen(newEffective)],
    });
    // A listing already broken by a cost change may need several prices fixed, one at a time: accept
    // a step that leaves fewer conflicting price pairs. It stays HELD (nothing is pushed) until it is valid.
    const maxRatio = rules.maxPriceRatio;
    const conflicts = (sen: number) => (maxRatio === null ? 0 : otherSen.filter((o) => Math.max(o, sen) > maxRatio * Math.min(o, sen)).length);
    const improves = wasViolated && conflicts(toSen(newEffective)) < conflicts(toSen(v.effectivePriceMyr));
    if (violations.length > 0 && !improves) {
      const range = allowedPriceRange(rules, otherSen);
      throw unprocessable('LISTING_LIMIT_VIOLATION', violations.map((x) => x.message).join('; '), {
        violations,
        allowedRangeMyr: {
          min: fromSen(range.minSen).toFixed(2),
          max: range.maxSen === null ? null : fromSen(range.maxSen).toFixed(2),
        },
      });
    }

    await tx.variation.update({
      where: { id: v.id },
      data: {
        overridePriceMyr: override,
        overrideSetBy: input.by,
        overrideSetAt: new Date(),
        effectivePriceMyr: newEffective,
        priceVersion: { increment: 1 },
        priceSyncStatus: isMarketplace(v.channel) ? 'PENDING' : 'NOT_SYNCED',
      },
    });
    // clears the VIOLATED flag when this price fixed the listing, or keeps its pushes HELD
    if (await revalidateListing(tx, v.listingId)) {
      if (wasViolated) await releaseHeldPushes(tx, v.listingId);
      else await queuePush(tx, v.id, v.channel);
    }
    return tx.variation.findUniqueOrThrow({ where: { id: v.id } });
  });
}

/** New pricing rule version (markup / FX). Recomputes every price without an override. */
export async function setPricingConfig(db: Db, input: { markup: DecimalLike; usdToMyr: DecimalLike; by: string }) {
  const markup = dec(input.markup);
  const usdToMyr = dec(input.usdToMyr);
  if (markup.lte(0) || usdToMyr.lte(0)) throw unprocessable('INVALID_PRICING', 'markup and FX must be positive');
  const last = await db.pricingConfig.findFirst({ orderBy: { version: 'desc' } });
  const cfg = await db.pricingConfig.create({
    data: { version: (last?.version ?? 0) + 1, markup, usdToMyr, createdBy: input.by },
  });
  const ids = (await db.variation.findMany({ select: { providerProductId: true } })).map((v) => v.providerProductId);
  await repriceProducts(db, [...new Set(ids)], cfg);
  return cfg;
}

/**
 * Recomputes default prices for the given provider products on every channel (after a catalogue
 * cost change or a pricing-rule change), re-checks the limits of every touched listing and queues
 * price pushes. A listing that now breaks its channel's limits is flagged VIOLATED and its pushes
 * are HELD instead of being sent: the admin decides (override a price or regroup).
 */
export async function repriceProducts(db: Db, providerProductIds: string[], cfg?: PricingConfig) {
  if (providerProductIds.length === 0) return { changed: 0, violatedListings: [] as string[] };
  const config = cfg ?? (await getActivePricingConfig(db));
  const variations = await db.variation.findMany({
    where: { providerProductId: { in: providerProductIds } },
    include: { providerProduct: { select: { netPriceUsd: true } } },
  });
  let changed = 0;
  const listingIds = new Set<string>();
  for (const v of variations) {
    const computed = defaultPriceMyr(v.providerProduct.netPriceUsd, config);
    const newEffective = effectivePrice(computed, v.overridePriceMyr);
    listingIds.add(v.listingId);
    if (computed.equals(v.computedPriceMyr) && newEffective.equals(v.effectivePriceMyr) && v.computedWithConfigId === config.id) {
      continue;
    }
    const priceChanged = !newEffective.equals(v.effectivePriceMyr);
    await db.variation.update({
      where: { id: v.id },
      data: {
        computedPriceMyr: computed,
        computedWithConfigId: config.id,
        effectivePriceMyr: newEffective,
        ...(priceChanged ? { priceVersion: { increment: 1 }, priceSyncStatus: isMarketplace(v.channel) ? 'PENDING' : 'NOT_SYNCED' } : {}),
      },
    });
    if (priceChanged) changed++;
  }

  const violatedListings: string[] = [];
  for (const listingId of listingIds) {
    const ok = await revalidateListing(db, listingId);
    if (!ok) violatedListings.push(listingId);
    else await releaseHeldPushes(db, listingId);
  }
  return { changed, violatedListings };
}

/** Queues every waiting price of a valid listing, including those held while it was VIOLATED. */
async function releaseHeldPushes(db: DbOrTx, listingId: string): Promise<void> {
  const waiting = await db.variation.findMany({ where: { listingId, priceSyncStatus: { in: ['PENDING', 'HELD'] } } });
  for (const v of waiting) {
    await db.variation.update({ where: { id: v.id }, data: { priceSyncStatus: 'PENDING' } });
    await queuePush(db, v.id, v.channel);
  }
}

/** Re-checks a listing against its channel limits; flags it and holds pushes when it fails. */
export async function revalidateListing(db: DbOrTx, listingId: string): Promise<boolean> {
  const listing = await db.listing.findUniqueOrThrow({
    where: { id: listingId },
    include: { variations: { where: { status: 'ACTIVE' }, select: { id: true, effectivePriceMyr: true } } },
  });
  const violations = validateListing(CHANNEL_RULES[listing.channel], {
    tierCount: 2,
    skuCount: listing.variations.length,
    pricesSen: listing.variations.map((v) => toSen(v.effectivePriceMyr)),
  });
  if (violations.length === 0) {
    if (listing.constraintStatus !== 'OK') {
      await db.listing.update({ where: { id: listingId }, data: { constraintStatus: 'OK', constraintNote: null } });
    }
    return true;
  }
  await db.listing.update({
    where: { id: listingId },
    data: { constraintStatus: 'VIOLATED', constraintNote: violations.map((x) => x.message).join('; ') },
  });
  await db.variation.updateMany({
    where: { listingId, priceSyncStatus: 'PENDING' },
    data: { priceSyncStatus: 'HELD' },
  });
  return false;
}

export type { Tx };
