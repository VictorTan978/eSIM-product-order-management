import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Decimal, dec } from '../lib/money.js';

/** One ProviderInfo item from POST /eSIMApi/v2/products/list (docs/provider-api.md §4.1). */
export const RawProductSchema = z.object({
  productCode: z.string().min(1),
  productName: z.string(),
  productType: z.enum(['DAILY_PACK', 'DATA_PACK']),
  countryCodeList: z.array(z.string()).min(1),
  netPrice: z.union([z.number(), z.string()]),
  usagePeriod: z.number().int().positive(),
  validityPeriod: z.number().int().positive(),
  dataLimited: z.enum(['Y', 'N']),
  dataTotal: z.number().optional().nullable(),
  dataUnit: z.string().optional().nullable(),
  highSpeed: z.string().optional().nullable(),
  limitSpeed: z.string().optional().nullable(),
  ruleDesc: z.string().optional().nullable(),
  activeType: z.enum(['AUTO_ACTIVATE', 'ACTIVATE_ON_ORDER']),
  cardType: z.string().optional().nullable(),
  periodType: z.number().int().optional().nullable(),
  mccList: z.array(z.string()).optional().nullable(),
  lastModifiedTime: z.string().optional().nullable(),
});
export type RawProduct = z.infer<typeof RawProductSchema>;

export interface NormalisedProduct {
  productCode: string;
  productName: string;
  productType: 'DAILY_PACK' | 'DATA_PACK';
  activeType: 'AUTO_ACTIVATE' | 'ACTIVATE_ON_ORDER';
  countryCodes: string[];
  destinationCode: string;
  netPriceUsd: Decimal;
  usageDays: number;
  validityDays: number;
  isUnlimited: boolean;
  dailyDataMb: number | null;
  totalDataMb: number | null;
  /** Value shown in the "Data" tier: "1GB", "Unlimited", "100GB", "10GB". */
  dataLabel: string;
  /** Numeric sort key for the data tier (MB; unlimited sorts last). */
  dataSortValue: number;
  dataLimited: boolean;
  highSpeed: string | null;
  limitSpeed: string | null;
  ruleDesc: string | null;
  cardType: string | null;
  periodType: number | null;
  mccList: string[];
  contentHash: string;
  raw: RawProduct;
}

export const UNLIMITED_SORT_VALUE = Number.MAX_SAFE_INTEGER;

const DESTINATION_NAMES: Record<string, string> = {
  CN: 'China',
  TH: 'Thailand',
  SG: 'Singapore',
  VN: 'Vietnam',
  'HK-MO': 'Hong Kong & Macau',
};

/** "HK|MO" products are one destination: codes sorted and joined. */
export function destinationCodeOf(countryCodes: string[]): string {
  return [...countryCodes].map((c) => c.toUpperCase()).sort().join('-');
}

export function destinationName(code: string): string {
  return DESTINATION_NAMES[code] ?? code;
}

/** "1GB" -> 1024, "500MB" -> 500, "1.5GB" -> 1536. Returns null when not a size. */
export function parseDataSizeMb(value: string | null | undefined): number | null {
  if (!value) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(MB|GB|TB)\s*$/i.exec(value);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!.toUpperCase();
  const factor = unit === 'TB' ? 1024 * 1024 : unit === 'GB' ? 1024 : 1;
  return Math.round(n * factor);
}

export function formatDataMb(mb: number): string {
  if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024}GB`;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)}GB`;
  return `${mb}MB`;
}

/** Stable hash of the product's content, independent of key order. */
export function contentHash(raw: unknown): string {
  return createHash('sha256').update(canonicalJson(raw)).digest('hex');
}

function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export function normaliseProduct(input: unknown): NormalisedProduct {
  const raw = RawProductSchema.parse(input);
  const netPriceUsd = dec(raw.netPrice);
  if (netPriceUsd.lte(0)) throw new Error(`${raw.productCode}: netPrice must be positive`);

  let isUnlimited = false;
  let dailyDataMb: number | null = null;
  let totalDataMb: number | null = null;
  let dataLabel: string;
  let dataSortValue: number;

  if (raw.productType === 'DAILY_PACK') {
    dailyDataMb = parseDataSizeMb(raw.highSpeed);
    // A day pass without a daily high-speed cap is unlimited ("Unlimited data every day").
    isUnlimited = dailyDataMb === null;
    dataLabel = isUnlimited ? 'Unlimited' : formatDataMb(dailyDataMb!);
    dataSortValue = isUnlimited ? UNLIMITED_SORT_VALUE : dailyDataMb!;
  } else {
    if (raw.dataTotal == null) throw new Error(`${raw.productCode}: DATA_PACK without dataTotal`);
    totalDataMb = parseDataSizeMb(`${raw.dataTotal}${raw.dataUnit ?? 'GB'}`);
    if (totalDataMb === null) throw new Error(`${raw.productCode}: bad dataTotal/dataUnit`);
    dataLabel = formatDataMb(totalDataMb);
    dataSortValue = totalDataMb;
  }

  return {
    productCode: raw.productCode,
    productName: raw.productName,
    productType: raw.productType,
    activeType: raw.activeType,
    countryCodes: raw.countryCodeList,
    destinationCode: destinationCodeOf(raw.countryCodeList),
    netPriceUsd,
    usageDays: raw.usagePeriod,
    validityDays: raw.validityPeriod,
    isUnlimited,
    dailyDataMb,
    totalDataMb,
    dataLabel,
    dataSortValue,
    dataLimited: raw.dataLimited === 'Y',
    highSpeed: raw.highSpeed ?? null,
    limitSpeed: raw.limitSpeed ?? null,
    ruleDesc: raw.ruleDesc ?? null,
    cardType: raw.cardType ?? null,
    periodType: raw.periodType ?? null,
    mccList: raw.mccList ?? [],
    contentHash: contentHash(raw),
    raw,
  };
}
