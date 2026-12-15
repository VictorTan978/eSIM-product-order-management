import { CHANNEL_RULES, HIGH_CAP_DAILY_MB, type ChannelCode, type ChannelRules } from './rules.js';
import { listingTitle } from './titles.js';

/** What grouping needs to know about a product (no DB types: this module is pure). */
export interface GroupingProduct {
  productCode: string;
  destinationCode: string;
  destinationName: string;
  productType: 'DAILY_PACK' | 'DATA_PACK';
  isUnlimited: boolean;
  dailyDataMb: number | null;
  dataLabel: string;
  dataSortValue: number;
  usageDays: number;
  /** Price on this channel, integer sen (RM 17.28 -> 1728). Grouping only uses ratios. */
  priceSen: number;
}

export type Family = 'STANDARD' | 'UNLIMITED';

export interface TierOptionProposal {
  label: string;
  sortValue: number;
}

export interface ProposedVariation {
  productCode: string;
  dataLabel: string;
  daysLabel: string;
  priceSen: number;
}

export interface ProposedListing {
  channel: ChannelCode;
  groupingKey: string;
  destinationCode: string;
  productType: 'DAILY_PACK' | 'DATA_PACK';
  family: Family;
  title: string;
  /** Tier 1 is always Data, tier 2 always Days (a single-value tier is allowed). */
  tier1: { name: 'Data'; options: TierOptionProposal[] };
  tier2: { name: 'Days'; options: TierOptionProposal[] };
  variations: ProposedVariation[];
  skuCount: number;
  minPriceSen: number;
  maxPriceSen: number;
  priceRatio: number;
}

export interface GroupingResult {
  channel: ChannelCode;
  rules: ChannelRules;
  listings: ProposedListing[];
  coveredProductCodes: string[];
}

// ─────────────────────────── matrix ───────────────────────────

/** A price grid for one (destination, type, family): rows = data tiers, columns = days. */
export interface Matrix {
  rows: TierOptionProposal[]; // ascending by sortValue
  cells: Map<string, GroupingProduct>; // key `${rowIndex}:${days}`
}

export function familyOf(p: GroupingProduct, rules: ChannelRules): Family {
  if (!rules.splitFamily || p.productType !== 'DAILY_PACK') return 'STANDARD';
  return p.isUnlimited || (p.dailyDataMb ?? 0) >= HIGH_CAP_DAILY_MB ? 'UNLIMITED' : 'STANDARD';
}

export function buildMatrix(products: GroupingProduct[]): Matrix {
  const rowMap = new Map<string, TierOptionProposal>();
  for (const p of products) {
    const existing = rowMap.get(p.dataLabel);
    if (existing && existing.sortValue !== p.dataSortValue) {
      throw new Error(`data label ${p.dataLabel} has two sort values`);
    }
    rowMap.set(p.dataLabel, { label: p.dataLabel, sortValue: p.dataSortValue });
  }
  const rows = [...rowMap.values()].sort((a, b) => a.sortValue - b.sortValue);
  const rowIndex = new Map(rows.map((r, i) => [r.label, i]));
  const cells = new Map<string, GroupingProduct>();
  for (const p of products) {
    const key = `${rowIndex.get(p.dataLabel)}:${p.usageDays}`;
    if (cells.has(key)) {
      throw new Error(`two products for the same variation ${p.destinationCode} ${p.dataLabel} ${p.usageDays}d: ` +
        `${cells.get(key)!.productCode}, ${p.productCode}`);
    }
    cells.set(key, p);
  }
  return { rows, cells };
}

/** Sorted day values that appear in any of rows r0..r1. */
export function bandColumns(m: Matrix, r0: number, r1: number): number[] {
  const days = new Set<number>();
  for (const [key] of m.cells) {
    const [r, d] = key.split(':').map(Number) as [number, number];
    if (r >= r0 && r <= r1) days.add(d);
  }
  return [...days].sort((a, b) => a - b);
}

// ─────────────────────────── constraints on a block ───────────────────────────

export function ratio(minSen: number, maxSen: number): number {
  return maxSen / minSen;
}

export interface Block {
  r0: number;
  r1: number;
  days: number[];
}

/** Products in a rectangular block, or null when a cell is missing (listings must be full grids). */
export function blockProducts(m: Matrix, b: Block): GroupingProduct[] | null {
  const out: GroupingProduct[] = [];
  for (let r = b.r0; r <= b.r1; r++) {
    for (const d of b.days) {
      const p = m.cells.get(`${r}:${d}`);
      if (!p) return null;
      out.push(p);
    }
  }
  return out;
}

export function isFullGrid(m: Matrix, b: Block): boolean {
  return blockProducts(m, b) !== null;
}

/** Whether a block may be one listing on this channel; returns its metric (lower is better) or null. */
export function blockMetric(m: Matrix, b: Block, rules: ChannelRules): { ok: true; ratio: number; size: number } | null {
  const ps = blockProducts(m, b);
  if (!ps) return null;
  if (rules.maxSkus !== null && ps.length > rules.maxSkus) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const p of ps) {
    min = Math.min(min, p.priceSen);
    max = Math.max(max, p.priceSen);
  }
  // max <= R * min (integer sen, avoids division rounding at the limit)
  if (rules.maxPriceRatio !== null && max > rules.maxPriceRatio * min) return null;
  return { ok: true, ratio: ratio(min, max), size: ps.length };
}

// ─────────────────────────── day segmentation (DP) ───────────────────────────

interface Plan {
  count: number; // number of listings
  worst: number; // secondary objective: worst ratio (ratio-capped channels) or largest listing
  blocks: Block[];
}

function better(a: Plan, b: Plan | null): boolean {
  if (!b) return true;
  if (a.count !== b.count) return a.count < b.count;
  return a.worst < b.worst - 1e-12;
}

/**
 * Splits the day columns of one data band into the fewest contiguous segments that are each a
 * valid listing; among those, minimises the worst price ratio (Shopee: leaves headroom for price
 * overrides) or the largest listing (no ratio cap: balanced listings). Returns null if impossible.
 */
export function segmentDays(m: Matrix, r0: number, r1: number, rules: ChannelRules): Plan | null {
  const cols = bandColumns(m, r0, r1);
  const n = cols.length;
  // best[j] = best plan covering cols[0..j-1]
  const best: (Plan | null)[] = Array.from({ length: n + 1 }, () => null);
  best[0] = { count: 0, worst: 0, blocks: [] };
  for (let j = 1; j <= n; j++) {
    for (let i = 0; i < j; i++) {
      const prev = best[i];
      if (!prev) continue;
      const block: Block = { r0, r1, days: cols.slice(i, j) };
      const metric = blockMetric(m, block, rules);
      if (!metric) continue;
      const own = rules.maxPriceRatio !== null ? metric.ratio : metric.size;
      const cand: Plan = { count: prev.count + 1, worst: Math.max(prev.worst, own), blocks: [...prev.blocks, block] };
      if (better(cand, best[j] ?? null)) best[j] = cand;
    }
  }
  return best[n] ?? null;
}

// ─────────────────────────── data bands ───────────────────────────

/** All ways to cut rows 0..n-1 into contiguous bands (2^(n-1) of them), as [r0, r1] pairs. */
export function bandsOf(n: number): Array<Array<[number, number]>> {
  if (n === 0) return [[]];
  const out: Array<Array<[number, number]>> = [];
  for (let mask = 0; mask < 1 << (n - 1); mask++) {
    const bands: Array<[number, number]> = [];
    let start = 0;
    for (let i = 0; i < n - 1; i++) {
      if (mask & (1 << i)) {
        bands.push([start, i]);
        start = i + 1;
      }
    }
    bands.push([start, n - 1]);
    out.push(bands);
  }
  return out;
}

export interface MatrixPlan {
  count: number;
  bandCount: number;
  worst: number;
  blocks: Block[];
}

/** Best partition of a matrix: fewest listings, then fewest data bands, then best secondary metric. */
export function chooseBest(m: Matrix, rules: ChannelRules): MatrixPlan {
  if (rules.maxTiers < 2) throw new Error('grouping needs at least 2 variation tiers');
  const memo = new Map<string, Plan | null>();
  const seg = (r0: number, r1: number) => {
    const k = `${r0}:${r1}`;
    if (!memo.has(k)) memo.set(k, segmentDays(m, r0, r1, rules));
    return memo.get(k)!;
  };
  let best: MatrixPlan | null = null;
  for (const bands of bandsOf(m.rows.length)) {
    let count = 0;
    let worst = 0;
    const blocks: Block[] = [];
    let feasible = true;
    for (const [r0, r1] of bands) {
      const plan = seg(r0, r1);
      if (!plan) {
        feasible = false;
        break;
      }
      count += plan.count;
      worst = Math.max(worst, plan.worst);
      blocks.push(...plan.blocks);
    }
    if (!feasible) continue;
    const cand: MatrixPlan = { count, bandCount: bands.length, worst, blocks };
    if (
      !best ||
      cand.count < best.count ||
      (cand.count === best.count && cand.bandCount < best.bandCount) ||
      (cand.count === best.count && cand.bandCount === best.bandCount && cand.worst < best.worst - 1e-12)
    ) {
      best = cand;
    }
  }
  // Single-row bands with single-column segments are always feasible, so this cannot happen
  // unless a single product breaks a limit (e.g. maxSkus < 1).
  if (!best) throw new Error('no valid grouping for matrix');
  return best;
}

// ─────────────────────────── whole catalogue ───────────────────────────

function daysLabel(d: number): string {
  return `${d} Day${d === 1 ? '' : 's'}`;
}

function toListing(
  m: Matrix,
  b: Block,
  rules: ChannelRules,
  family: Family,
  first: GroupingProduct,
): ProposedListing {
  const ps = blockProducts(m, b)!;
  const rows = m.rows.slice(b.r0, b.r1 + 1);
  const prices = ps.map((p) => p.priceSen);
  const minPriceSen = Math.min(...prices);
  const maxPriceSen = Math.max(...prices);
  const typeKey = first.productType === 'DAILY_PACK' ? 'DAILY' : 'DATA';
  const dataKey = rows.length === 1 ? rows[0]!.label : `${rows[0]!.label}-${rows.at(-1)!.label}`;
  const dayKey = b.days.length === 1 ? `${b.days[0]}D` : `${b.days[0]}-${b.days.at(-1)}D`;
  return {
    channel: rules.channel,
    groupingKey: `${rules.channel}:${first.destinationCode}:${typeKey}:${family}:${dataKey}:${dayKey}`,
    destinationCode: first.destinationCode,
    productType: first.productType,
    family,
    title: listingTitle({
      destinationName: first.destinationName,
      productType: first.productType,
      dataLabels: rows.map((r) => r.label),
      days: b.days,
    }),
    tier1: { name: 'Data', options: rows.map((r) => ({ ...r })) },
    tier2: { name: 'Days', options: b.days.map((d) => ({ label: daysLabel(d), sortValue: d })) },
    variations: ps.map((p) => ({
      productCode: p.productCode,
      dataLabel: p.dataLabel,
      daysLabel: daysLabel(p.usageDays),
      priceSen: p.priceSen,
    })),
    skuCount: ps.length,
    minPriceSen,
    maxPriceSen,
    priceRatio: ratio(minPriceSen, maxPriceSen),
  };
}

const TYPE_ORDER = { DAILY_PACK: 0, DATA_PACK: 1 } as const;
const FAMILY_ORDER = { STANDARD: 0, UNLIMITED: 1 } as const;

/**
 * Groups products into listings for one channel:
 *   1. split by destination and product type (and family, when the channel asks for it)
 *   2. per group, build the data × days price grid
 *   3. choose the best cut into full-grid rectangles that satisfy the channel's limits
 * Deterministic: the same catalogue and prices always give the same listings and grouping keys.
 */
export function groupForChannel(products: GroupingProduct[], rules: ChannelRules = CHANNEL_RULES.WEBSITE): GroupingResult {
  const groups = new Map<string, { family: Family; products: GroupingProduct[] }>();
  for (const p of products) {
    if (!Number.isInteger(p.priceSen) || p.priceSen <= 0) throw new Error(`${p.productCode}: price must be > 0 sen`);
    const family = familyOf(p, rules);
    const key = `${p.destinationCode}|${p.productType}|${family}`;
    if (!groups.has(key)) groups.set(key, { family, products: [] });
    groups.get(key)!.products.push(p);
  }

  const listings: ProposedListing[] = [];
  const sortedGroups = [...groups.values()].sort((a, b) => {
    const pa = a.products[0]!;
    const pb = b.products[0]!;
    return (
      pa.destinationCode.localeCompare(pb.destinationCode) ||
      TYPE_ORDER[pa.productType] - TYPE_ORDER[pb.productType] ||
      FAMILY_ORDER[a.family] - FAMILY_ORDER[b.family]
    );
  });
  for (const g of sortedGroups) {
    const m = buildMatrix(g.products);
    const plan = chooseBest(m, rules);
    const blocks = [...plan.blocks].sort((a, b) => a.r0 - b.r0 || a.days[0]! - b.days[0]!);
    for (const b of blocks) listings.push(toListing(m, b, rules, g.family, g.products[0]!));
  }
  return {
    channel: rules.channel,
    rules,
    listings,
    coveredProductCodes: listings.flatMap((l) => l.variations.map((v) => v.productCode)),
  };
}
