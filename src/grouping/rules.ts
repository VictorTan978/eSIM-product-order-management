export type ChannelCode = 'WEBSITE' | 'SHOPEE' | 'LAZADA';

/** Per-channel listing limits and grouping preferences. */
export interface ChannelRules {
  channel: ChannelCode;
  /** Variation types per listing (both marketplaces: 2). */
  maxTiers: number;
  /** Variations (SKUs) per listing; null = no limit. */
  maxSkus: number | null;
  /** Highest price ÷ lowest price inside one listing; null = no limit. */
  maxPriceRatio: number | null;
  /** Put unlimited / very-high-cap day passes in their own listing. */
  splitFamily: boolean;
}

export const CHANNEL_RULES: Record<ChannelCode, ChannelRules> = {
  // Shopee MY: 2 tiers, 50 SKUs, price range ≤ 7×. Unlimited is split off: it is a different purchase
  // reason, a searchable title word, and it costs 3-4x a 1GB/day pass, which would eat the 7x budget.
  SHOPEE: { channel: 'SHOPEE', maxTiers: 2, maxSkus: 50, maxPriceRatio: 7, splitFamily: true },
  // Lazada MY: 2 tiers, 60 SKUs, no price-range limit: one page per destination and type where it fits.
  LAZADA: { channel: 'LAZADA', maxTiers: 2, maxSkus: 60, maxPriceRatio: null, splitFamily: false },
  // Our website: no platform limits: one listing per destination and type.
  WEBSITE: { channel: 'WEBSITE', maxTiers: 2, maxSkus: null, maxPriceRatio: null, splitFamily: false },
};

/** The alternative considered for Lazada: same family split as Shopee, leaving room to grow. */
export const LAZADA_ALT_RULES: ChannelRules = { ...CHANNEL_RULES.LAZADA, splitFamily: true };

/**
 * A day pass with at least this much high-speed data per day belongs to the "unlimited" family
 * (Hong Kong & Macau's 100GB/day is priced and used like the other destinations' Unlimited).
 */
export const HIGH_CAP_DAILY_MB = 50 * 1024;
