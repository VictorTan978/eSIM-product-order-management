import { describe, expect, it } from 'vitest';
import { LazadaClient } from '../../src/channels/lazada/client.js';
import { ShopeeClient } from '../../src/channels/shopee/client.js';
import type { ChannelRefund } from '../../src/channels/types.js';

/** The real Shopee / Lazada clients, with only the network replaced: how they read and accept refunds. */
function network(reply: unknown) {
  const calls: Array<{ method: string; url: URL; body: any }> = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url: new URL(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(reply));
  };
  return { calls, fetchImpl };
}

function shopee(reply: unknown) {
  const n = network(reply);
  return { ...n, client: new ShopeeClient({ baseUrl: 'https://shopee.test', partnerId: 1, partnerKey: 'k', shopId: 2, accessToken: 't', pushUrl: 'u' }, n.fetchImpl) };
}

function lazada(reply: unknown) {
  const n = network(reply);
  return { ...n, client: new LazadaClient({ baseUrl: 'https://lazada.test/rest', appKey: 'a', appSecret: 's', accessToken: 't' }, n.fetchImpl) };
}

const refund = (r: Partial<ChannelRefund>): ChannelRefund => ({
  externalRefundId: 'R1', externalOrderId: 'O1', kind: 'RETURN', state: 'REQUESTED', refundAmountMyr: '17.28', reason: null, items: [], raw: null, ...r,
});

describe('Shopee refunds', () => {
  const detail = (status: string) => ({
    error: '',
    response: { return_sn: 'R1', order_sn: 'O1', status, refund_amount: 17.3, reason: 'CHANGE_MIND', item: [{ item_sku: 'PARENT', variation_sku: 'CN-D-1GB-4D', amount: 2 }] },
  });

  it('reads the order, amount and SKU; Shopee gives a quantity, not specific eSIMs', async () => {
    const { client, calls } = shopee(detail('REQUESTED'));
    expect(await client.getRefund('R1')).toMatchObject({
      externalRefundId: 'R1',
      externalOrderId: 'O1',
      kind: 'RETURN',
      state: 'REQUESTED',
      refundAmountMyr: '17.30',
      reason: 'CHANGE_MIND',
      items: [{ sellerSku: 'CN-D-1GB-4D', quantity: 2, externalOrderItemIds: [] }],
    });
    expect(calls[0]!.url.pathname).toBe('/api/v2/returns/get_return_detail');
    expect(calls[0]!.url.searchParams.get('return_sn')).toBe('R1');
  });

  it.each([
    ['REQUESTED', 'REQUESTED'],
    ['PROCESSING', 'REQUESTED'],
    ['JUDGING', 'REQUESTED'],
    ['SELLER_DISPUTE', 'REQUESTED'],
    ['ACCEPTED', 'ACCEPTED'],
    ['REFUND_PAID', 'ACCEPTED'],
    ['CANCELLED', 'CANCELLED'],
    ['CLOSED', 'CANCELLED'],
  ])('status %s -> %s: an eSIM is revoked only once Shopee accepted the refund', async (status, state) => {
    expect((await shopee(detail(status)).client.getRefund('R1'))!.state).toBe(state);
  });

  it('accepting: a return is confirmed, a buyer cancellation is accepted', async () => {
    const a = shopee({ error: '', response: {} });
    await a.client.acceptRefund(refund({ kind: 'RETURN' }));
    expect(a.calls[0]).toMatchObject({ method: 'POST', body: { return_sn: 'R1' } });
    expect(a.calls[0]!.url.pathname).toBe('/api/v2/returns/confirm');

    const b = shopee({ error: '', response: {} });
    await b.client.acceptRefund(refund({ kind: 'CANCEL' }));
    expect(b.calls[0]!.url.pathname).toBe('/api/v2/order/handle_buyer_cancellation');
    expect(b.calls[0]!.body).toEqual({ order_sn: 'O1', operation: 'ACCEPT' });
  });

  it('a refusal from Shopee is an error, not a silent success', async () => {
    const { client } = shopee({ error: 'error_return', message: 'return is closed' });
    await expect(client.acceptRefund(refund({}))).rejects.toThrow(/return is closed/);
  });
});

describe('Lazada refunds', () => {
  const line = (id: number, sku: string, amount: string, reverse_status: string) => ({
    trade_order_line_id: id, seller_sku_id: sku, refund_amount: amount, reverse_status, reason_text: 'Change of mind',
  });
  const detail = (...lines: unknown[]) => ({ code: '0', data: { reverse_order_id: 5, trade_order_id: 77, request_type: 'RETURN', reverse_order_lines: lines } });

  it('reads exactly which eSIMs (order lines) are refunded and adds up their amounts', async () => {
    const s = 'REQUEST_INITIATE';
    const { client, calls } = lazada(detail(line(11, 'CN-D-1GB-4D', '0.10', s), line(12, 'CN-D-1GB-4D', '0.20', s), line(13, 'TH-P-10GB-7D', '44.28', s)));
    expect(await client.getRefund('5')).toMatchObject({
      externalRefundId: '5',
      externalOrderId: '77',
      kind: 'RETURN',
      state: 'REQUESTED',
      refundAmountMyr: '44.58',
      reason: 'Change of mind',
      items: [
        { sellerSku: 'CN-D-1GB-4D', quantity: 2, externalOrderItemIds: ['11', '12'] },
        { sellerSku: 'TH-P-10GB-7D', quantity: 1, externalOrderItemIds: ['13'] },
      ],
    });
    expect(calls[0]!.url.searchParams.get('reverse_order_id')).toBe('5');
  });

  it.each([
    ['REQUEST_INITIATE', 'REQUESTED'],
    ['REFUND_SUCCESS', 'ACCEPTED'],
    ['REQUEST_REJECT', 'REJECTED'],
    ['REQUEST_CANCEL', 'CANCELLED'],
  ])('status %s -> %s: an eSIM is revoked only once Lazada accepted the refund', async (status, state) => {
    expect((await lazada(detail(line(11, 'CN-D-1GB-4D', '17.28', status))).client.getRefund('5'))!.state).toBe(state);
  });

  it('accepts one eSIM and rejects the other: only the accepted one is refunded, at its own amount', async () => {
    for (const refused of ['REQUEST_REJECT', 'REQUEST_CANCEL']) {
      const r = await lazada(detail(line(11, 'CN-D-1GB-4D', '17.28', 'REFUND_SUCCESS'), line(12, 'CN-D-1GB-4D', '17.28', refused))).client.getRefund('5');
      expect(r).toMatchObject({ state: 'ACCEPTED', refundAmountMyr: '17.28', items: [{ sellerSku: 'CN-D-1GB-4D', quantity: 1, externalOrderItemIds: ['11'] }] });
    }
  });

  it('one eSIM accepted, the other not decided yet: wait, do not revoke either', async () => {
    const r = await lazada(detail(line(11, 'CN-D-1GB-4D', '17.28', 'REFUND_SUCCESS'), line(12, 'CN-D-1GB-4D', '17.28', 'REQUEST_INITIATE'))).client.getRefund('5');
    expect(r).toMatchObject({ state: 'REQUESTED', refundAmountMyr: '34.56', items: [{ quantity: 2, externalOrderItemIds: ['11', '12'] }] });
  });

  it('every eSIM refused: the refund is rejected and keeps its lines', async () => {
    const r = await lazada(detail(line(11, 'CN-D-1GB-4D', '17.28', 'REQUEST_REJECT'), line(12, 'CN-D-1GB-4D', '17.28', 'REQUEST_CANCEL'))).client.getRefund('5');
    expect(r).toMatchObject({ state: 'REJECTED', items: [{ quantity: 2, externalOrderItemIds: ['11', '12'] }] });
  });

  it('accepting sends only the refunded order lines', async () => {
    const { client, calls } = lazada({ code: '0', data: {} });
    await client.acceptRefund(refund({ externalRefundId: '5', items: [{ sellerSku: 'CN-D-1GB-4D', quantity: 1, externalOrderItemIds: ['12'] }] }));
    const { method, url } = calls[0]!;
    expect(method).toBe('POST');
    expect(url.pathname).toBe('/rest/order/reverse/return/update');
    expect(url.searchParams.get('action')).toBe('agreeRefund');
    expect(url.searchParams.get('reverse_order_item_ids')).toBe('["12"]');
  });

  it('a refusal from Lazada is an error, not a silent success', async () => {
    const { client } = lazada({ code: '30', message: 'reverse order is closed' });
    await expect(client.acceptRefund(refund({}))).rejects.toThrow(/reverse order is closed/);
  });
});
