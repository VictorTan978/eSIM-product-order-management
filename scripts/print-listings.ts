/**
 * Prints the listing grouping for every channel as Markdown tables (used in the README).
 * Pure: runs the grouping algorithm on provider-products.json, no database needed.
 *
 *   npm run listings:print          # Website, Shopee, Lazada
 *   npm run listings:print -- --alt # also the alternative Lazada grouping (Unlimited split off)
 *   npm run listings:print -- --channel SHOPEE
 */
import { loadNormalisedCatalogue } from '../src/catalogue/load.js';
import { groupForChannel, type GroupingResult } from '../src/grouping/algorithm.js';
import { validateListing } from '../src/grouping/constraints.js';
import { toGroupingProducts } from '../src/grouping/fromCatalogue.js';
import { CHANNEL_RULES, LAZADA_ALT_RULES, type ChannelRules } from '../src/grouping/rules.js';

const args = process.argv.slice(2);
const only = args.includes('--channel') ? args[args.indexOf('--channel') + 1] : undefined;
const markup = process.env.PRICING_MARKUP ?? '1.5';
const fx = process.env.PRICING_USD_TO_MYR ?? '4.00';

const catalogue = loadNormalisedCatalogue();
const products = toGroupingProducts(catalogue, { markup, usdToMyr: fx });

const runs: Array<{ label: string; rules: ChannelRules }> = [
  { label: 'Website', rules: CHANNEL_RULES.WEBSITE },
  { label: 'Shopee MY', rules: CHANNEL_RULES.SHOPEE },
  { label: 'Lazada MY', rules: CHANNEL_RULES.LAZADA },
];
if (args.includes('--alt')) runs.push({ label: 'Lazada MY (alternative: Unlimited split off)', rules: LAZADA_ALT_RULES });

const rm = (sen: number) => (sen / 100).toFixed(2);
const compactDays = (labels: string[]) => labels.map((l) => l.replace(/ Days?$/, '')).join(', ');

console.log(`Pricing: cost × ${markup} at 1 USD = ${fx} MYR. Products in catalogue: ${catalogue.length}.\n`);
for (const { label, rules } of runs) {
  if (only && rules.channel !== only) continue;
  const g: GroupingResult = groupForChannel(products, rules);
  const covered = new Set(g.coveredProductCodes);
  const violations = g.listings.flatMap((l) =>
    validateListing(rules, { tierCount: 2, skuCount: l.skuCount, pricesSen: l.variations.map((v) => v.priceSen) }),
  );
  const limits = `${rules.maxSkus ?? '∞'} SKUs, ${rules.maxPriceRatio ? `≤ ${rules.maxPriceRatio}×` : 'no'} price range limit`;
  console.log(`## ${label}: ${g.listings.length} listings, ${covered.size}/${catalogue.length} products (${limits})\n`);
  console.log(
    `Largest listing: ${Math.max(...g.listings.map((l) => l.skuCount))} SKUs · widest price range: ${Math.max(...g.listings.map((l) => l.priceRatio)).toFixed(2)}× · limit violations: ${violations.length}\n`,
  );
  console.log('| # | Listing | Tier 1 (Data) | Tier 2 (Days) | SKUs | Price range (MYR) |');
  console.log('|---|---|---|---|---|---|');
  g.listings.forEach((l, i) => {
    console.log(
      `| ${i + 1} | ${l.title} | ${l.tier1.options.map((o) => o.label).join(', ')} | ${compactDays(l.tier2.options.map((o) => o.label))} | ${l.skuCount} | ${rm(l.minPriceSen)} – ${rm(l.maxPriceSen)} (${l.priceRatio.toFixed(1)}×) |`,
    );
  });
  console.log('');
}
