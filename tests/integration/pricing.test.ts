import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadCatalogueFile } from '../../src/catalogue/load.js';
import { syncCatalogue } from '../../src/catalogue/sync.js';
import { pushPriceHandler } from '../../src/channels/jobs.js';
import { claim, complete } from '../../src/jobs/queue.js';
import { JOB_PUSH_PRICE, repriceProducts } from '../../src/pricing/service.js';
import { ADMIN, createHarness, type Harness } from './harness.js';

/** Pricing scenarios 18–19: overrides, pushes to the marketplaces, catalogue cost changes. */
let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
});

const SKU = 'CN-D-1GB-4D'; // RM 17.28 by default

async function variation(channel: 'SHOPEE' | 'LAZADA' | 'WEBSITE', sku = SKU) {
  return h.db.variation.findFirstOrThrow({ where: { channel, sellerSku: sku }, include: { listing: true, providerProduct: true } });
}

async function setPrice(id: string, priceMyr: string | null) {
  const res = await h.app.inject({ method: 'PUT', url: `/admin/variations/${id}/price`, headers: ADMIN, payload: { priceMyr } });
  return { status: res.statusCode, body: res.json() };
}

describe('price overrides', () => {
  it('the default price is cost × 1.5 × 4.00 on every channel', async () => {
    for (const ch of ['WEBSITE', 'SHOPEE', 'LAZADA'] as const) {
      const v = await variation(ch);
      expect(v.providerProduct.netPriceUsd.toFixed(2)).toBe('2.88');
      expect(v.effectivePriceMyr.toFixed(2)).toBe('17.28');
    }
  });

  it('an override is pushed to the marketplace; clearing it pushes the default back', async () => {
    const v = await variation('SHOPEE');
    const r = await setPrice(v.id, '19.90');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ effectivePriceMyr: '19.90', overridePriceMyr: '19.90', priceSyncStatus: 'PENDING' });
    await h.work();
    expect(h.fakes.shopee.priceUpdates).toEqual([expect.objectContaining({ externalSkuId: v.externalSkuId, sellerSku: SKU, priceMyr: '19.90' })]);
    expect((await variation('SHOPEE')).priceSyncStatus).toBe('SYNCED');

    await setPrice(v.id, null);
    await h.work();
    expect(h.fakes.shopee.priceUpdates.map((u) => u.priceMyr)).toEqual(['19.90', '17.28']);
    // the other channels were not touched
    expect(h.fakes.lazada.priceUpdates).toHaveLength(0);
  });

  it('#18 the admin changes a price twice quickly: only the latest price is pushed', async () => {
    const v = await variation('LAZADA');
    await setPrice(v.id, '18.00');
    await setPrice(v.id, '18.50');
    await h.work();
    expect(h.fakes.lazada.priceUpdates.map((u) => u.priceMyr)).toEqual(['18.50']);
    expect((await variation('LAZADA')).platformPriceMyr!.toFixed(2)).toBe('18.50');
  });

  it('#18 the price changes while it is being pushed: the newer price is pushed right after', async () => {
    const v = await variation('SHOPEE');
    await setPrice(v.id, '18.00');
    // the platform call is slow; the admin saves another price in the meantime
    const original = h.fakes.shopee.updatePrices.bind(h.fakes.shopee);
    let raced = false;
    h.fakes.shopee.updatePrices = async (u) => {
      await original(u);
      if (!raced) {
        raced = true;
        await setPrice(v.id, '18.80');
      }
    };
    try {
      await h.work();
    } finally {
      h.fakes.shopee.updatePrices = original;
    }
    expect(h.fakes.shopee.priceUpdates.map((u) => u.priceMyr)).toEqual(['18.00', '18.80']);
    const after = await variation('SHOPEE');
    expect(after.platformPriceMyr!.toFixed(2)).toBe('18.80');
    expect(after.priceSyncStatus).toBe('SYNCED');
  });

  it('a push job claimed before a newer price was saved sends the newer price, once', async () => {
    const v = await variation('SHOPEE');
    await setPrice(v.id, '18.00');
    const [job] = await claim(h.db, { workerId: 'w1', types: [JOB_PUSH_PRICE] });
    await setPrice(v.id, '18.80'); // saved while the job is already claimed
    await pushPriceHandler(h.db, h.ctx.marketplaces)(job!); // reads the current price, not the one at enqueue time
    await complete(h.db, job!);
    await h.work();
    expect(h.fakes.shopee.priceUpdates.map((u) => u.priceMyr)).toEqual(['18.80']);
    expect((await variation('SHOPEE')).platformPriceMyr!.toFixed(2)).toBe('18.80');
  });

  it('#18 the marketplace is down: the failure is visible to the admin, and the retry succeeds', async () => {
    const v = await variation('SHOPEE');
    h.fakes.shopee.failPriceUpdates = 1;
    await setPrice(v.id, '19.00');
    await h.work({ includeDelayed: false });
    const failed = await variation('SHOPEE');
    expect(failed.priceSyncStatus).toBe('FAILED');
    expect(failed.listing.lastSyncError).toMatch(/simulated outage/);

    const listings = (await h.app.inject({ method: 'GET', url: '/admin/listings?channel=SHOPEE', headers: ADMIN })).json();
    const shown = listings.find((l: any) => l.id === v.listingId);
    expect(shown.priceSyncFailed).toBe(1);
    expect(shown.failedPricePushes).toEqual([{ variationId: v.id, sku: v.sellerSku, priceMyr: '19.00' }]);
    expect(shown.lastSyncError).toMatch(/simulated outage/);

    await h.work(); // the retry, scheduled with backoff
    const after = (await h.app.inject({ method: 'GET', url: '/admin/listings?channel=SHOPEE', headers: ADMIN })).json();
    expect(after.find((l: any) => l.id === v.listingId)).toMatchObject({ priceSyncFailed: 0, failedPricePushes: [], lastSyncError: null });
    const ok = await variation('SHOPEE');
    expect(ok.priceSyncStatus).toBe('SYNCED');
    expect(ok.platformPriceMyr!.toFixed(2)).toBe('19.00');
  });

  it('#18 an override that breaks Shopee’s 7× rule is refused with the allowed range; the edges are accepted', async () => {
    const v = await variation('SHOPEE');
    const tooHigh = await setPrice(v.id, '9999.00');
    expect(tooHigh.status).toBe(422);
    expect(tooHigh.body.error).toBe('LISTING_LIMIT_VIOLATION');
    const { min, max } = tooHigh.body.details.allowedRangeMyr;
    expect(Number(min)).toBeGreaterThan(0);
    expect(Number(max)).toBeGreaterThan(Number(min));

    expect((await setPrice(v.id, (Number(max) + 0.01).toFixed(2))).status).toBe(422);
    expect((await setPrice(v.id, (Number(min) - 0.01).toFixed(2))).status).toBe(422);
    expect((await setPrice(v.id, max)).status).toBe(200);
    expect((await setPrice(v.id, min)).status).toBe(200);
    // nothing about the refused attempts reached Shopee
    await h.work();
    expect(h.fakes.shopee.priceUpdates.map((u) => u.priceMyr)).toEqual([min]);
  });

  it('Lazada and the website have no price-ratio rule: a big override is accepted there', async () => {
    expect((await setPrice((await variation('LAZADA')).id, '999.00')).status).toBe(200);
    expect((await setPrice((await variation('WEBSITE')).id, '999.00')).status).toBe(200);
  });

  it('zero or negative prices are refused', async () => {
    const v = await variation('SHOPEE');
    expect((await setPrice(v.id, '0')).status).toBe(422);
    expect((await setPrice(v.id, '-5')).status).toBe(400);
  });

  it('admin endpoints need the admin key', async () => {
    const v = await variation('SHOPEE');
    const res = await h.app.inject({ method: 'PUT', url: `/admin/variations/${v.id}/price`, payload: { priceMyr: '1.00' } });
    expect(res.statusCode).toBe(401);
  });

  it('website orders use the override price from the moment it is saved', async () => {
    await setPrice((await variation('WEBSITE')).id, '15.00');
    const res = await h.websiteOrder([{ sku: SKU, quantity: 2 }]);
    expect(res.body.totalPaidMyr).toBe('30.00');
  });
});

describe('#19 the provider changes a cost so a Shopee listing would break 7×', () => {
  it('the listing is flagged and its pushes held; other channels update; restoring the cost releases it', async () => {
    const raw = loadCatalogueFile() as Array<Record<string, unknown>>;
    const code = (await variation('SHOPEE')).providerProduct.productCode;
    const changed = raw.map((p) => (p.productCode === code ? { ...p, netPrice: 100 } : p));
    try {
      const sync = await syncCatalogue(h.db, changed);
      expect(sync.changedProductIds).toHaveLength(1);
      const r = await repriceProducts(h.db, sync.changedProductIds);
      await h.work();

      const shopee = await variation('SHOPEE');
      expect(shopee.effectivePriceMyr.toFixed(2)).toBe('600.00');
      expect(shopee.listing.constraintStatus).toBe('VIOLATED');
      expect(shopee.listing.constraintNote).toMatch(/7/);
      expect(shopee.priceSyncStatus).toBe('HELD');
      expect(r.violatedListings).toEqual([shopee.listingId]);
      expect(h.fakes.shopee.priceUpdates).toHaveLength(0); // never sent to Shopee

      // Lazada has no ratio rule: the new price goes out
      expect(h.fakes.lazada.priceUpdates.map((u) => u.priceMyr)).toEqual(['600.00']);
      expect((await variation('WEBSITE')).effectivePriceMyr.toFixed(2)).toBe('600.00');

      // provider fixes the cost: the listing is OK again and the price is pushed
      const back = await syncCatalogue(h.db, raw);
      await repriceProducts(h.db, back.changedProductIds);
      await h.work();
      const restored = await variation('SHOPEE');
      expect(restored.listing.constraintStatus).toBe('OK');
      expect(restored.effectivePriceMyr.toFixed(2)).toBe('17.28');
      expect(restored.priceSyncStatus).toBe('SYNCED');
    } finally {
      const back = await syncCatalogue(h.db, raw);
      await repriceProducts(h.db, back.changedProductIds);
    }
  });

  it('an override on a VIOLATED listing that fixes it lets pushes through again', async () => {
    const raw = loadCatalogueFile() as Array<Record<string, unknown>>;
    const code = (await variation('SHOPEE')).providerProduct.productCode;
    try {
      const sync = await syncCatalogue(h.db, raw.map((p) => (p.productCode === code ? { ...p, netPrice: 100 } : p)));
      await repriceProducts(h.db, sync.changedProductIds);
      const v = await variation('SHOPEE');
      expect(v.listing.constraintStatus).toBe('VIOLATED');
      // the admin keeps the old selling price on Shopee (accepting a loss on this SKU)
      expect((await setPrice(v.id, '18.00')).status).toBe(200);
      await h.work();
      const after = await variation('SHOPEE');
      expect(after.listing.constraintStatus).toBe('OK');
      expect(after.priceSyncStatus).toBe('SYNCED');
      expect(h.fakes.shopee.priceUpdates.map((u) => u.priceMyr)).toEqual(['18.00']);
    } finally {
      const back = await syncCatalogue(h.db, raw);
      await repriceProducts(h.db, back.changedProductIds);
    }
  });

  it('two prices break the listing: the admin can fix them one at a time; nothing is pushed until it is valid', async () => {
    const raw = loadCatalogueFile() as Array<Record<string, unknown>>;
    const a = await variation('SHOPEE');
    const b = await variation('SHOPEE', 'CN-D-1GB-5D');
    expect(b.listingId).toBe(a.listingId);
    const costs: Record<string, number> = { [a.providerProduct.productCode]: 100, [b.providerProduct.productCode]: 90 };
    try {
      const sync = await syncCatalogue(h.db, raw.map((p) => (costs[String(p.productCode)] ? { ...p, netPrice: costs[String(p.productCode)] } : p)));
      await repriceProducts(h.db, sync.changedProductIds);
      await h.work();
      // first fix: still not valid (b is too high), but better than before -> accepted and held
      const first = await setPrice(a.id, '18.00');
      expect(first.status).toBe(200);
      expect(first.body.priceSyncStatus).toBe('HELD');
      // making it worse is still refused
      expect((await setPrice(b.id, '9999.00')).status).toBe(422);
      await h.work();
      expect(h.fakes.shopee.priceUpdates).toHaveLength(0);
      // second fix: valid again -> both prices go out
      expect((await setPrice(b.id, '22.00')).status).toBe(200);
      await h.work();
      expect((await variation('SHOPEE')).listing.constraintStatus).toBe('OK');
      expect(h.fakes.shopee.priceUpdates.map((u) => u.priceMyr).sort()).toEqual(['18.00', '22.00']);
    } finally {
      const back = await syncCatalogue(h.db, raw);
      await repriceProducts(h.db, back.changedProductIds);
    }
  });

  it('re-syncing an unchanged catalogue changes nothing', async () => {
    const sync = await syncCatalogue(h.db, loadCatalogueFile());
    expect(sync.changedProductIds).toHaveLength(0);
    expect((await repriceProducts(h.db, sync.changedProductIds)).changed).toBe(0);
  });
});
