import { describe, expect, it } from 'vitest';
import { HttpTimeoutError } from '../../src/lib/http.js';
import { classifyCreateResponse, ProviderClient } from '../../src/provider/client.js';
import { FakeProviderServer } from '../../src/provider/fake.js';

describe('classifyCreateResponse: what to do after order/create', () => {
  it.each([
    [{ code: '0000', data: { orderNo: 'PV1' } }, 'ACCEPTED'],
    [{ code: '0000', data: {} }, 'RETRY_SAME_KEY'],
    [{ code: '0429' }, 'RETRY_SAME_KEY'],
    [{ code: '2000' }, 'RETRY_SAME_KEY'],
    [{ code: '5000', subCode: '5000' }, 'PROCESSING'],
    [{ code: '5000', subCode: '4010' }, 'BLOCKED_BALANCE'],
    [{ code: '5000', subCode: '4001' }, 'FAILED'],
    [{ code: '5000', subCode: '4009' }, 'FAILED'],
    [{ code: '5000', subCode: '4013' }, 'FAILED'],
    [{ code: '5000', subCode: '9999' }, 'RETRY_SAME_KEY'],
    [{ code: '1003' }, 'FAILED'],
    [{ code: '7777' }, 'RETRY_SAME_KEY'],
  ])('%j -> %s', (res, kind) => expect(classifyCreateResponse(res as any).kind).toBe(kind));

  it('a timeout is retried with the same key (the order may exist)', () => {
    const r = classifyCreateResponse(new HttpTimeoutError('t'));
    expect(r).toMatchObject({ kind: 'RETRY_SAME_KEY', reason: 'timeout' });
  });
});

/** Minimal in-memory SystemState for the token cache. */
function memoryDb() {
  const store = new Map<string, unknown>();
  return {
    systemState: {
      findUnique: async ({ where }: any) => (store.has(where.key) ? { key: where.key, value: store.get(where.key) } : null),
      upsert: async ({ where, create, update }: any) => {
        store.set(where.key, store.has(where.key) ? update.value : create.value);
        return {};
      },
    },
  } as any;
}

describe('ProviderClient', () => {
  it('caches the token and refreshes it once on 2003', async () => {
    const fake = new FakeProviderServer('w');
    const client = new ProviderClient(fake.transport, { accountId: 'a', secret: 's' }, memoryDb());
    await client.createOrder({ productCode: 'P', channelOrderNo: 'C1', idempotencyKey: 'k1' });
    await client.createOrder({ productCode: 'P', channelOrderNo: 'C2', idempotencyKey: 'k2' });
    expect(fake.tokenRequests).toBe(1);
    fake.expireTokens();
    const r = await client.createOrder({ productCode: 'P', channelOrderNo: 'C3', idempotencyKey: 'k3' });
    expect(r.kind).toBe('ACCEPTED');
    expect(fake.tokenRequests).toBe(2);
  });

  it('re-sending the same idempotency key returns the same order, not a second eSIM', async () => {
    const fake = new FakeProviderServer('w');
    const client = new ProviderClient(fake.transport, { accountId: 'a', secret: 's' }, memoryDb());
    fake.scriptCreate('timeout-after');
    const first = await client.createOrder({ productCode: 'P', channelOrderNo: 'C1', idempotencyKey: 'same' });
    expect(first.kind).toBe('RETRY_SAME_KEY');
    const retry = await client.createOrder({ productCode: 'P', channelOrderNo: 'C1', idempotencyKey: 'same' });
    expect(retry.kind).toBe('ACCEPTED');
    expect(fake.esimsBought).toBe(1);
  });
});
