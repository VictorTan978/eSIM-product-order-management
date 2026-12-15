import type { Db } from './lib/db.js';
import { loadCatalogueFile } from './catalogue/load.js';
import { syncCatalogue } from './catalogue/sync.js';
import { destinationName, normaliseProduct } from './catalogue/normalise.js';
import { groupForChannel, type GroupingProduct } from './grouping/algorithm.js';
import { applyGrouping } from './grouping/apply.js';
import { CHANNEL_RULES } from './grouping/rules.js';
import { getActivePricingConfig } from './pricing/service.js';
import { defaultPriceMyr } from './pricing/price.js';
import { toSen } from './lib/money.js';

/** Pricing rule v1 (only if none exists). */
export async function ensurePricingConfig(db: Db, markup: string, usdToMyr: string) {
  const existing = await db.pricingConfig.findFirst();
  if (existing) return existing;
  return db.pricingConfig.create({ data: { version: 1, markup, usdToMyr, createdBy: 'seed' } });
}

/** Grouping input from the ACTIVE products in the database, priced with the active rule. */
export async function groupingProductsFromDb(db: Db): Promise<GroupingProduct[]> {
  const cfg = await getActivePricingConfig(db);
  const products = await db.providerProduct.findMany({ where: { status: 'ACTIVE' }, include: { destination: true } });
  return products.map((p) => {
    const n = normaliseProduct(p.rawJson);
    return {
      productCode: p.productCode,
      destinationCode: p.destination.code,
      destinationName: destinationName(p.destination.code),
      productType: p.productType,
      isUnlimited: p.isUnlimited,
      dailyDataMb: p.dailyDataMb,
      dataLabel: p.dataLabel,
      dataSortValue: n.dataSortValue,
      usageDays: p.usageDays,
      priceSen: toSen(defaultPriceMyr(p.netPriceUsd, cfg)),
    };
  });
}

/** Catalogue sync + grouping for every channel. Idempotent: safe to run again. */
export async function setupCatalogueAndListings(db: Db, opts: { markup: string; usdToMyr: string; cataloguePath?: string }) {
  const cfg = await ensurePricingConfig(db, opts.markup, opts.usdToMyr);
  const sync = await syncCatalogue(db, loadCatalogueFile(opts.cataloguePath));
  const products = await groupingProductsFromDb(db);
  const applied: Record<string, { created: number; skipped: number }> = {};
  for (const rules of [CHANNEL_RULES.WEBSITE, CHANNEL_RULES.SHOPEE, CHANNEL_RULES.LAZADA]) {
    applied[rules.channel] = await applyGrouping(db, groupForChannel(products, rules), cfg);
  }
  return { sync, applied };
}
