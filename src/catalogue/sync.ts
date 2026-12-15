import type { Prisma } from '@prisma/client';
import type { Db } from '../lib/db.js';
import { destinationName, normaliseProduct, type NormalisedProduct } from './normalise.js';

export interface CatalogueSyncResult {
  runId: string;
  seen: number;
  created: number;
  changed: number;
  delisted: number;
  /** Products whose content (e.g. netPrice) changed: callers reprice them and re-check listing limits. */
  changedProductIds: string[];
  createdProductIds: string[];
}

/**
 * Syncs the provider catalogue (products/list has no change feed and the data has no
 * lastModifiedTime, so changes are detected by content hash).
 * - new product      -> created + snapshot
 * - changed content  -> updated + snapshot (price history)
 * - missing from a complete, successful run -> DELISTED and its variations DISABLED (never deleted:
 *   order items reference it)
 */
export async function syncCatalogue(db: Db, rawList: unknown[]): Promise<CatalogueSyncResult> {
  const run = await db.catalogSyncRun.create({ data: { totalReported: rawList.length } });
  try {
    const products = rawList.map(normaliseProduct);
    const seenCodes = new Set<string>();
    const result: CatalogueSyncResult = {
      runId: run.id,
      seen: 0,
      created: 0,
      changed: 0,
      delisted: 0,
      changedProductIds: [],
      createdProductIds: [],
    };

    const destinationIds = new Map<string, string>();
    for (const p of products) {
      if (destinationIds.has(p.destinationCode)) continue;
      const d = await db.destination.upsert({
        where: { code: p.destinationCode },
        create: { code: p.destinationCode, name: destinationName(p.destinationCode), countryCodes: p.countryCodes },
        update: {},
      });
      destinationIds.set(p.destinationCode, d.id);
    }

    const existing = new Map(
      (await db.providerProduct.findMany({ select: { id: true, productCode: true, contentHash: true, status: true } })).map(
        (p) => [p.productCode, p],
      ),
    );

    const now = new Date();
    for (const p of products) {
      if (seenCodes.has(p.productCode)) throw new Error(`duplicate productCode in catalogue: ${p.productCode}`);
      seenCodes.add(p.productCode);
      result.seen++;
      const destinationId = destinationIds.get(p.destinationCode)!;
      const prev = existing.get(p.productCode);

      if (!prev) {
        const created = await db.providerProduct.create({
          data: { ...productData(p, destinationId), lastSeenAt: now, snapshots: { create: snapshotData(p, run.id) } },
        });
        result.created++;
        result.createdProductIds.push(created.id);
      } else if (prev.contentHash !== p.contentHash || prev.status === 'DELISTED') {
        await db.$transaction([
          db.providerProduct.update({
            where: { id: prev.id },
            data: { ...productData(p, destinationId), status: 'ACTIVE', delistedAt: null, lastSeenAt: now },
          }),
          db.providerProductSnapshot.upsert({
            where: { productId_contentHash: { productId: prev.id, contentHash: p.contentHash } },
            create: { productId: prev.id, ...snapshotData(p, run.id) },
            update: {},
          }),
          db.variation.updateMany({ where: { providerProductId: prev.id }, data: { status: 'ACTIVE' } }),
        ]);
        result.changed++;
        result.changedProductIds.push(prev.id);
      } else {
        await db.providerProduct.update({ where: { id: prev.id }, data: { lastSeenAt: now } });
      }
    }

    // Only a complete run may delist: a partial page failure must not hide products.
    const gone = [...existing.values()].filter((p) => p.status === 'ACTIVE' && !seenCodes.has(p.productCode));
    if (gone.length > 0) {
      const ids = gone.map((g) => g.id);
      await db.$transaction([
        db.providerProduct.updateMany({ where: { id: { in: ids } }, data: { status: 'DELISTED', delistedAt: now } }),
        db.variation.updateMany({ where: { providerProductId: { in: ids } }, data: { status: 'DISABLED' } }),
      ]);
      result.delisted = gone.length;
    }

    await db.catalogSyncRun.update({
      where: { id: run.id },
      data: {
        status: 'SUCCEEDED',
        finishedAt: new Date(),
        seenCount: result.seen,
        createdCount: result.created,
        changedCount: result.changed,
        delistedCount: result.delisted,
      },
    });
    return result;
  } catch (e) {
    await db.catalogSyncRun.update({
      where: { id: run.id },
      data: { status: 'FAILED', finishedAt: new Date(), error: String(e) },
    });
    throw e;
  }
}

function productData(p: NormalisedProduct, destinationId: string) {
  return {
    productCode: p.productCode,
    destinationId,
    productName: p.productName,
    productType: p.productType,
    activeType: p.activeType,
    countryCodes: p.countryCodes,
    netPriceUsd: p.netPriceUsd,
    usageDays: p.usageDays,
    validityDays: p.validityDays,
    isUnlimited: p.isUnlimited,
    dailyDataMb: p.dailyDataMb,
    totalDataMb: p.totalDataMb,
    dataLabel: p.dataLabel,
    dataLimited: p.dataLimited,
    highSpeed: p.highSpeed,
    limitSpeed: p.limitSpeed,
    ruleDesc: p.ruleDesc,
    cardType: p.cardType,
    periodType: p.periodType,
    mccList: p.mccList,
    contentHash: p.contentHash,
    rawJson: p.raw as unknown as Prisma.InputJsonValue,
  };
}

function snapshotData(p: NormalisedProduct, syncRunId: string) {
  return {
    syncRunId,
    contentHash: p.contentHash,
    netPriceUsd: p.netPriceUsd,
    rawJson: p.raw as unknown as Prisma.InputJsonValue,
  };
}
