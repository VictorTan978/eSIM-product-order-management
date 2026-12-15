import { loadEnv } from './config/env.js';
import { buildContext, buildHandlers } from './context.js';
import { buildApp } from './http/app.js';
import { enqueue } from './jobs/queue.js';
import { startWorker } from './jobs/worker.js';
import { JOB_RECONCILE_PROVIDER } from './orders/reconcile.js';
import { JOB_POLL_CHANNEL_ORDERS } from './channels/orderSync.js';

const env = loadEnv();
const ctx = buildContext(env);
const app = buildApp(ctx);
const worker = startWorker(ctx.db, buildHandlers(ctx), { log: ctx.log });

// periodic safety nets: lost provider webhooks and lost marketplace pushes
const every5min = setInterval(async () => {
  const slot = Math.floor(Date.now() / 300_000);
  await enqueue(ctx.db, { type: JOB_RECONCILE_PROVIDER, payload: {}, dedupeKey: `${JOB_RECONCILE_PROVIDER}:${slot}` });
  for (const channel of ['SHOPEE', 'LAZADA']) {
    await enqueue(ctx.db, { type: JOB_POLL_CHANNEL_ORDERS, payload: { channel }, dedupeKey: `${JOB_POLL_CHANNEL_ORDERS}:${channel}:${slot}` });
  }
}, 300_000);

// Fake provider only: play the provider's part and send its signed "issued" webhook shortly after
// each purchase, so an order placed against `npm run dev` is delivered like in production.
const fakeIssuer = env.PROVIDER_MODE === 'fake' && setInterval(async () => {
  const fake = ctx.fakes!.provider;
  for (const o of fake.orders.values()) {
    if (o.state === 'PENDING') await app.inject({ method: 'POST', url: '/webhooks/provider', payload: fake.issue(o.idempotencyKey) });
  }
}, 2_000);

await app.listen({ port: env.PORT, host: '0.0.0.0' });
ctx.log(`listening on http://localhost:${env.PORT} (provider=${env.PROVIDER_MODE}, shopee=${env.SHOPEE_MODE}, lazada=${env.LAZADA_MODE})`);

const shutdown = async () => {
  clearInterval(every5min);
  if (fakeIssuer) clearInterval(fakeIssuer);
  await app.close();
  await worker.stop();
  await ctx.db.$disconnect();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
