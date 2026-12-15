import { Decimal, dec, money, type DecimalLike } from '../lib/money.js';

export interface PricingRule {
  markup: DecimalLike;
  usdToMyr: DecimalLike;
}

/** Default selling price: cost (USD) × markup × FX, rounded half-up to the sen. */
export function defaultPriceMyr(netPriceUsd: DecimalLike, rule: PricingRule): Decimal {
  const m = dec(rule.markup);
  const fx = dec(rule.usdToMyr);
  if (m.lte(0) || fx.lte(0)) throw new Error('markup and FX rate must be positive');
  return money(dec(netPriceUsd).times(m).times(fx));
}

/** Cost of one eSIM in MYR at a given FX rate. */
export function costMyr(netPriceUsd: DecimalLike, usdToMyr: DecimalLike): Decimal {
  return money(dec(netPriceUsd).times(dec(usdToMyr)));
}

/** Effective price = admin override when set, otherwise the computed default. */
export function effectivePrice(computed: DecimalLike, override: DecimalLike | null | undefined): Decimal {
  if (override !== null && override !== undefined) {
    const o = money(override);
    if (o.lte(0)) throw new Error('override price must be positive');
    return o;
  }
  return money(computed);
}
