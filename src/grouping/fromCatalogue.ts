import type { NormalisedProduct } from '../catalogue/normalise.js';
import { destinationName } from '../catalogue/normalise.js';
import { toSen } from '../lib/money.js';
import { defaultPriceMyr, type PricingRule } from '../pricing/price.js';
import type { GroupingProduct } from './algorithm.js';

export function toGroupingProducts(products: NormalisedProduct[], rule: PricingRule): GroupingProduct[] {
  return products.map((p) => ({
    productCode: p.productCode,
    destinationCode: p.destinationCode,
    destinationName: destinationName(p.destinationCode),
    productType: p.productType,
    isUnlimited: p.isUnlimited,
    dailyDataMb: p.dailyDataMb,
    dataLabel: p.dataLabel,
    dataSortValue: p.dataSortValue,
    usageDays: p.usageDays,
    priceSen: toSen(defaultPriceMyr(p.netPriceUsd, rule)),
  }));
}
