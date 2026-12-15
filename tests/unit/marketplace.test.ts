import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { shopeePushSignature, shopeeSign, verifyShopeePush } from '../../src/channels/shopee/sign.js';
import { lazadaPushSignature, lazadaSign, verifyLazadaPush } from '../../src/channels/lazada/sign.js';
import { mapShopeeOrderStatus, parseShopeePush, ShopeeClient } from '../../src/channels/shopee/client.js';
import { LazadaClient, mapLazadaOrderStatus, parseLazadaPush } from '../../src/channels/lazada/client.js';

describe('Shopee signing', () => {
  it('signs partner_id + path + timestamp + access_token + shop_id with HMAC-SHA256', () => {
    const expected = createHmac('sha256', 'key').update('1001/api/v2/order/get_order_detail1700000000tok2001').digest('hex');
    expect(shopeeSign({ partnerId: 1001, partnerKey: 'key', path: '/api/v2/order/get_order_detail', timestamp: 1700000000, accessToken: 'tok', shopId: 2001 })).toBe(expected);
  });

  it('builds a signed request URL', () => {
    const c = new ShopeeClient({ baseUrl: 'https://x', partnerId: 1001, partnerKey: 'key', shopId: 2001, accessToken: 'tok', pushUrl: 'u' });
    const url = new URL(c.signedUrl('/api/v2/order/get_order_detail', { order_sn_list: 'SN1' }, 1700000000));
    expect(url.searchParams.get('sign')).toBe(shopeeSign({ partnerId: 1001, partnerKey: 'key', path: '/api/v2/order/get_order_detail', timestamp: 1700000000, accessToken: 'tok', shopId: 2001 }));
    expect(url.searchParams.get('order_sn_list')).toBe('SN1');
  });

  it('verifies push signatures over url|body', () => {
    const body = '{"code":3}';
    const sig = shopeePushSignature('key', 'https://me/webhooks/shopee', body);
    expect(verifyShopeePush('key', 'https://me/webhooks/shopee', body, sig)).toBe(true);
    expect(verifyShopeePush('key', 'https://me/webhooks/shopee', body + ' ', sig)).toBe(false);
    expect(verifyShopeePush('key', 'https://me/webhooks/shopee', body, undefined)).toBe(false);
  });

  it('maps order statuses: only paid orders are fulfilled', () => {
    expect(mapShopeeOrderStatus('UNPAID')).toBe('UNPAID');
    expect(mapShopeeOrderStatus('READY_TO_SHIP')).toBe('PAID');
    expect(mapShopeeOrderStatus('CANCELLED')).toBe('CANCELLED');
    expect(mapShopeeOrderStatus('IN_CANCEL')).toBe('UNPAID'); // buyer asked to cancel: do not start buying
    expect(mapShopeeOrderStatus('COMPLETED')).toBe('COMPLETED');
    expect(mapShopeeOrderStatus('SOMETHING_NEW')).toBe('UNPAID');
  });

  it('parses pushes into the order that changed', () => {
    expect(parseShopeePush({ code: 3, timestamp: 1, data: { ordersn: 'SN1', status: 'READY_TO_SHIP', update_time: 5 } })).toMatchObject({ kind: 'ORDER', externalOrderId: 'SN1' });
    expect(parseShopeePush({ code: 99, data: {} }).kind).toBe('IGNORE');
  });
});

describe('Lazada signing', () => {
  it('signs api path + sorted key/values, uppercase hex', () => {
    const expected = createHmac('sha256', 'sec').update('/order/getaccess_tokentapp_key1order_id9timestamp5').digest('hex').toUpperCase();
    expect(lazadaSign('sec', '/order/get', { timestamp: '5', app_key: '1', order_id: '9', access_token: 't' })).toBe(expected);
  });

  it('builds a signed request URL that verifies', () => {
    const c = new LazadaClient({ baseUrl: 'https://x', appKey: '1', appSecret: 'sec', accessToken: 't' });
    const url = new URL(c.signedUrl('/order/get', { order_id: '9' }, 5));
    const params = Object.fromEntries(url.searchParams.entries());
    expect(params.sign).toBe(lazadaSign('sec', '/order/get', params));
  });

  it('verifies push signatures over app_key + body', () => {
    const sig = lazadaPushSignature('1', 'sec', '{"message_type":0}');
    expect(verifyLazadaPush('1', 'sec', '{"message_type":0}', sig)).toBe(true);
    expect(verifyLazadaPush('1', 'sec', '{"message_type":1}', sig)).toBe(false);
  });

  it('maps order statuses', () => {
    expect(mapLazadaOrderStatus(['unpaid'])).toBe('UNPAID');
    expect(mapLazadaOrderStatus(['pending'])).toBe('PAID');
    expect(mapLazadaOrderStatus(['canceled', 'canceled'])).toBe('CANCELLED');
    expect(mapLazadaOrderStatus(['delivered'])).toBe('COMPLETED');
  });

  it('parses pushes', () => {
    expect(parseLazadaPush({ message_type: 0, data: { trade_order_id: 77, order_status: 'pending' } })).toMatchObject({ kind: 'ORDER', externalOrderId: '77' });
    expect(parseLazadaPush({ message_type: 10, data: { reverse_order_id: 5, trade_order_id: 77 } })).toMatchObject({ kind: 'REFUND', externalRefundId: '5' });
  });
});

describe('Lazada orders with some lines already cancelled', () => {
  const client = (statuses: string[]) => {
    const line = (id: number, status: string) => ({ order_item_id: id, sku: 'CN-D-1GB-4D', sku_id: 9, paid_price: '17.28', item_price: '17.28', status });
    const fetchImpl = (async (url: any) =>
      new Response(
        JSON.stringify({
          code: '0',
          data: String(url).includes('/order/items/get')
            ? statuses.map((s, i) => line(i + 1, s))
            : { order_id: 77, statuses: [...new Set(statuses)], price: '34.56', created_at: '2026-12-01 10:00:00 +0800', updated_at: '2026-12-01 10:00:00 +0800' },
        }),
      )) as typeof fetch;
    return new LazadaClient({ baseUrl: 'https://x', appKey: 'k', appSecret: 's', accessToken: 't' } as any, fetchImpl as any);
  };

  it('only the live lines become eSIMs to buy', async () => {
    const o = await client(['canceled', 'pending']).getOrder('77');
    expect(o!.state).toBe('PAID');
    expect(o!.items).toHaveLength(1);
    expect(o!.items[0]).toMatchObject({ quantity: 1, externalOrderItemIds: ['2'] });
  });

  it('a fully cancelled order keeps its lines and is CANCELLED', async () => {
    const o = await client(['canceled', 'canceled']).getOrder('77');
    expect(o!.state).toBe('CANCELLED');
    expect(o!.items[0]!.quantity).toBe(2);
  });
});
