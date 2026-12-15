import { execSync } from 'node:child_process';
import { loadEnv } from '../../src/config/env.js';
import { buildContext, buildHandlers } from '../../src/context.js';
import { createDb } from '../../src/lib/db.js';
import { drain } from '../../src/jobs/worker.js';
import { JOB_PUBLISH_LISTING } from '../../src/grouping/apply.js';
import { setupCatalogueAndListings } from '../../src/setup.js';
import { FAKE_MODES, testDatabaseUrl } from './test-env.js';

/**
 * Once per test run: migrate the "test" schema, wipe it, load the real catalogue (570 products)
 * and create the listings on every channel, published to the fake marketplaces.
 */
export default async function setup() {
  const url = testDatabaseUrl();
  if (!url.includes('schema=test')) throw new Error(`refusing to run integration tests outside the test schema: ${url}`);
  execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  const db = createDb(url);
  try {
    await db.$executeRawUnsafe(`
      TRUNCATE "SettlementLine", "OrderSettlement", "RefundItem", "Refund", "ProviderOrder", "EsimUnit", "OrderItem", "Order",
               "WebhookEvent", "IdempotencyRecord", "Job", "SystemState", "Variation", "ListingTierOption", "ListingTier", "Listing",
               "ProviderProductSnapshot", "ProviderProduct", "CatalogSyncRun", "Destination", "PricingConfig" CASCADE`);
    const env = loadEnv({ DATABASE_URL: url, ...FAKE_MODES });
    const ctx = buildContext(env, { db, log: () => {} });
    await setupCatalogueAndListings(db, { markup: '1.5', usdToMyr: '4.00' });
    await drain(db, { [JOB_PUBLISH_LISTING]: buildHandlers(ctx)[JOB_PUBLISH_LISTING]! });
  } finally {
    await db.$disconnect();
  }
}
