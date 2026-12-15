/**
 * Prints the two reports from the dev database (same data as GET /reports/...):
 *   1. profit by day × channel × destination, with margin
 *   2. refund rate and provider-credit recovery by product
 *
 *   npm run report
 *   npm run report -- --from 2026-12-01 --to 2026-12-31
 */
import { loadEnv } from '../src/config/env.js';
import { createDb } from '../src/lib/db.js';
import { profitByDayChannelDestination, refundRateByProduct } from '../src/finance/reports.js';

const args = process.argv.slice(2);
const arg = (name: string) => (args.includes(name) ? new Date(args[args.indexOf(name) + 1]!) : undefined);

const env = loadEnv();
const db = createDb(env.DATABASE_URL);

async function main() {
  const profit = await profitByDayChannelDestination(db, { from: arg('--from'), to: arg('--to') });
  console.log('\nProfit by day (Asia/Kuala_Lumpur) × channel × destination (MYR)');
  if (profit.length === 0) console.log('  no orders yet: try `npm run demo` first');
  else console.table(profit);

  const refunds = await refundRateByProduct(db);
  console.log('\nRefund rate and provider-credit recovery by product');
  const refunded = refunds.filter((r) => r.refunded > 0);
  if (refunded.length === 0) console.log('  no refunds yet');
  else console.table(refunded);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
