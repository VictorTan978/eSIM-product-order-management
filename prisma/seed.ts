import { loadEnv } from '../src/config/env.js';
import { buildContext, buildHandlers } from '../src/context.js';
import { drain } from '../src/jobs/worker.js';
import { JOB_PUBLISH_LISTING } from '../src/grouping/apply.js';
import { setupCatalogueAndListings } from '../src/setup.js';

/**
 * Seed: pricing rule v1, the provider catalogue (570 products), and the listings on every channel.
 * With fake marketplaces (default) the Shopee/Lazada listings are "published" to the fakes right away;
 * with live credentials the running worker publishes them.
 */
const env = loadEnv();
const ctx = buildContext(env, { log: () => {} });
try {
  const r = await setupCatalogueAndListings(ctx.db, { markup: env.PRICING_MARKUP, usdToMyr: env.PRICING_USD_TO_MYR });
  console.log(`catalogue: ${r.sync.seen} products (${r.sync.created} new, ${r.sync.changed} changed, ${r.sync.delisted} delisted)`);
  for (const [channel, a] of Object.entries(r.applied)) console.log(`${channel}: ${a.created} listings created, ${a.skipped} already existed`);
  if (env.SHOPEE_MODE === 'fake' && env.LAZADA_MODE === 'fake') {
    const handlers = buildHandlers(ctx);
    const n = await drain(ctx.db, { [JOB_PUBLISH_LISTING]: handlers[JOB_PUBLISH_LISTING]! }, { types: [JOB_PUBLISH_LISTING] });
    console.log(`published ${n} marketplace listings to the fake Shopee/Lazada`);
  }
} finally {
  await ctx.db.$disconnect();
}
