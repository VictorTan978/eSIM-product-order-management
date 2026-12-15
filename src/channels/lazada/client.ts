import { fetchJson, type FetchLike } from '../../lib/http.js';
import type {
  ChannelOrder,
  ChannelOrderState,
  ChannelRefund,
  ChannelSettlement,
  ChannelSettlementLine,
  MarketplaceAdapter,
  PriceUpdate,
  PublishListingInput,
  PublishListingResult,
  PushEvent,
} from '../types.js';
import { lazadaSign, verifyLazadaPush } from './sign.js';

export interface LazadaConfig {
  baseUrl: string;
  appKey: string;
  appSecret: string;
  accessToken: string;
  primaryCategoryId?: number;
}

/** Lazada push message types we handle (verify against the app's push settings). */
export const LAZADA_PUSH_TRADE_ORDER = 0;
export const LAZADA_PUSH_REVERSE_ORDER = 10;

export function mapLazadaOrderStatus(statuses: string[]): ChannelOrderState {
  const s = new Set(statuses.map((x) => x.toLowerCase()));
  if (s.has('unpaid')) return 'UNPAID';
  if ([...s].every((x) => x === 'canceled' || x === 'cancelled')) return 'CANCELLED';
  if ([...s].every((x) => x === 'delivered' || x === 'confirmed')) return 'COMPLETED';
  return 'PAID'; // pending / packed / ready_to_ship / shipped: paid
}

/**
 * Lazada Open Platform client (MY). Not exercised against the live API (no credentials);
 * request shapes follow https://open.lazada.com/apps/doc/api. Tests use the fake adapter.
 */
export class LazadaClient implements MarketplaceAdapter {
  readonly channel = 'LAZADA' as const;
  constructor(private readonly cfg: LazadaConfig, private readonly fetchImpl: FetchLike = fetch) {}

  /** Builds the signed URL for an API call. Exposed for tests. */
  signedUrl(apiPath: string, params: Record<string, string>, timestamp = Date.now()): string {
    const all: Record<string, string> = {
      app_key: this.cfg.appKey,
      timestamp: String(timestamp),
      sign_method: 'sha256',
      access_token: this.cfg.accessToken,
      ...params,
    };
    all.sign = lazadaSign(this.cfg.appSecret, apiPath, all);
    return `${this.cfg.baseUrl}${apiPath}?${new URLSearchParams(all).toString()}`;
  }

  private async call<T>(method: 'GET' | 'POST', apiPath: string, params: Record<string, string> = {}): Promise<T> {
    const { status, body } = await fetchJson(this.fetchImpl, this.signedUrl(apiPath, params), { method });
    const r = body as { code?: string; message?: string; data?: T };
    if (status >= 400 || (r?.code && r.code !== '0')) {
      throw new Error(`Lazada ${apiPath} failed: ${status} ${r?.code ?? ''} ${r?.message ?? ''}`);
    }
    return r.data as T;
  }

  async publishListing(input: PublishListingInput): Promise<PublishListingResult> {
    const payload = {
      Request: {
        Product: {
          PrimaryCategory: this.cfg.primaryCategoryId,
          Attributes: { name: input.title, description: input.title, brand: 'No Brand' },
          variation: {
            variation1: { name: input.tier1.name, hasImage: false, customize: true, options: { option: input.tier1.options } },
            variation2: { name: input.tier2.name, hasImage: false, customize: true, options: { option: input.tier2.options } },
          },
          Skus: {
            Sku: input.variations.map((v) => ({
              SellerSku: v.sellerSku,
              [input.tier1.name]: input.tier1.options[v.tier1Index],
              [input.tier2.name]: input.tier2.options[v.tier2Index],
              quantity: 9999,
              price: v.priceMyr,
              package_weight: '0.01',
              package_length: '1',
              package_width: '1',
              package_height: '1',
            })),
          },
        },
      },
    };
    const r = await this.call<{ item_id: number; sku_list: Array<{ seller_sku: string; sku_id: number }> }>(
      'POST',
      '/product/create',
      { payload: JSON.stringify(payload) },
    );
    return {
      externalItemId: String(r.item_id),
      skus: r.sku_list.map((s) => ({ sellerSku: s.seller_sku, externalSkuId: String(s.sku_id) })),
    };
  }

  async updatePrices(updates: PriceUpdate[]): Promise<void> {
    if (updates.length === 0) return;
    const payload = {
      Request: {
        Product: {
          Skus: {
            Sku: updates.map((u) => ({ ItemId: u.externalItemId, SkuId: u.externalSkuId, SellerSku: u.sellerSku, Price: u.priceMyr })),
          },
        },
      },
    };
    await this.call('POST', '/product/price_quantity/update', { payload: JSON.stringify(payload) });
  }

  async getOrder(orderId: string): Promise<ChannelOrder | null> {
    const o = await this.call<LazadaOrder>('GET', '/order/get', { order_id: orderId });
    if (!o?.order_id) return null;
    const all = await this.call<LazadaOrderItem[]>('GET', '/order/items/get', { order_id: orderId });
    // Lines cancelled before we first see the order must not be bought (all cancelled = keep them, the order is CANCELLED).
    const live = all.filter((l) => !/^cancell?ed$/i.test(l.status));
    const lines = live.length > 0 ? live : all;
    // Lazada returns one line per unit; group them by SKU into items with quantity.
    const bySku = new Map<string, LazadaOrderItem[]>();
    for (const l of lines) bySku.set(l.sku, [...(bySku.get(l.sku) ?? []), l]);
    return {
      externalOrderId: String(o.order_id),
      rawStatus: o.statuses.join(','),
      state: mapLazadaOrderStatus(o.statuses),
      buyerName: [o.customer_first_name, o.customer_last_name].filter(Boolean).join(' ') || null,
      placedAt: new Date(o.created_at),
      paidAt: o.statuses.includes('unpaid') ? null : new Date(o.updated_at),
      totalPaidMyr: Number(o.price).toFixed(2),
      items: [...bySku.entries()].map(([sku, ls]) => ({
        sellerSku: sku,
        externalItemRef: String(ls[0]!.sku_id ?? ls[0]!.shop_sku),
        quantity: ls.length,
        unitPriceMyr: Number(ls[0]!.paid_price).toFixed(2),
        externalOrderItemIds: ls.map((l) => String(l.order_item_id)),
      })),
      raw: { order: o, items: all },
    };
  }

  async listUpdatedOrderIds(from: Date, to: Date): Promise<string[]> {
    const ids: string[] = [];
    for (let offset = 0; ; offset += 100) {
      const r = await this.call<{ orders: Array<{ order_id: number }>; countTotal: number }>('GET', '/orders/get', {
        update_after: from.toISOString(),
        update_before: to.toISOString(),
        limit: '100',
        offset: String(offset),
        sort_by: 'updated_at',
      });
      ids.push(...r.orders.map((o) => String(o.order_id)));
      if (r.orders.length < 100) break;
    }
    return ids;
  }

  async getSettlement(orderId: string): Promise<ChannelSettlement | null> {
    const txns = await this.call<LazadaTransaction[]>('GET', '/finance/transaction/details/get', {
      trade_order_id: orderId,
      start_time: '2020-01-01',
      end_time: new Date().toISOString().slice(0, 10),
    });
    if (!txns?.length) return null;
    const lines: ChannelSettlementLine[] = txns.map((t) => ({
      type: mapLazadaFee(t.fee_name),
      externalRef: `lazada:${t.transaction_number}`,
      amountMyr: Number(String(t.amount).replace(/,/g, '')).toFixed(2),
      description: t.fee_name,
    }));
    const net = lines.reduce((a, l) => a + Math.round(Number(l.amountMyr) * 100), 0) / 100;
    return { final: txns.every((t) => t.paid_status === 'paid'), netPayoutMyr: net.toFixed(2), lines, raw: txns };
  }

  async getRefund(reverseOrderId: string): Promise<ChannelRefund | null> {
    const r = await this.call<LazadaReverse>('GET', '/order/reverse/return/detail/list', { reverse_order_id: reverseOrderId });
    if (!r?.reverse_order_id) return null;
    // Lazada decides per line. Refused lines are not refunded, so they are left out (unless every line
    // was refused). ACCEPTED only once every remaining line is: an undecided eSIM must not be revoked.
    const all = r.reverse_order_lines ?? [];
    const open = all.filter((l) => l.reverse_status !== 'REQUEST_REJECT' && l.reverse_status !== 'REQUEST_CANCEL');
    const lines = open.length > 0 ? open : all;
    const accepted = (l: (typeof all)[number]) => l.reverse_status === 'REFUND_SUCCESS' || l.reverse_status === 'REQUEST_APPROVED';
    const state = open.length > 0
      ? open.every(accepted) ? 'ACCEPTED' : 'REQUESTED'
      : all.some((l) => l.reverse_status === 'REQUEST_REJECT') ? 'REJECTED'
        : all.length > 0 ? 'CANCELLED' : 'REQUESTED';
    const bySku = new Map<string, string[]>();
    for (const l of lines) bySku.set(l.seller_sku_id, [...(bySku.get(l.seller_sku_id) ?? []), String(l.trade_order_line_id)]);
    return {
      externalRefundId: String(r.reverse_order_id),
      externalOrderId: String(r.trade_order_id),
      kind: r.request_type === 'ONLY_REFUND' || r.request_type === 'CANCEL' ? 'CANCEL' : 'RETURN',
      state,
      refundAmountMyr: (lines.reduce((a, l) => a + Math.round(Number(l.refund_amount) * 100), 0) / 100).toFixed(2),
      reason: lines[0]?.reason_text ?? null,
      items: [...bySku.entries()].map(([sku, ids]) => ({ sellerSku: sku, quantity: ids.length, externalOrderItemIds: ids })),
      raw: r,
    };
  }

  async acceptRefund(refund: ChannelRefund): Promise<void> {
    await this.call('POST', '/order/reverse/return/update', {
      action: 'agreeRefund',
      reverse_order_id: refund.externalRefundId,
      reverse_order_item_ids: JSON.stringify(refund.items.flatMap((i) => i.externalOrderItemIds)),
    });
  }

  async markDelivered(orderId: string, _deliveryRef: string): Promise<void> {
    const lines = await this.call<LazadaOrderItem[]>('GET', '/order/items/get', { order_id: orderId });
    await this.call('POST', '/order/sof/delivered', { order_item_ids: JSON.stringify(lines.map((l) => l.order_item_id)) });
  }

  verifyPush(input: { rawBody: string; headers: Record<string, string | string[] | undefined> }): boolean {
    const auth = input.headers['authorization'];
    return verifyLazadaPush(this.cfg.appKey, this.cfg.appSecret, input.rawBody, Array.isArray(auth) ? auth[0] : auth);
  }

  parsePush(body: unknown): PushEvent {
    return parseLazadaPush(body);
  }
}

export function parseLazadaPush(body: unknown): PushEvent {
  const b = body as { message_type?: number; timestamp?: number; data?: Record<string, unknown> };
  const d = b?.data ?? {};
  if (b?.message_type === LAZADA_PUSH_TRADE_ORDER && d.trade_order_id !== undefined) {
    return {
      kind: 'ORDER',
      externalOrderId: String(d.trade_order_id),
      status: String(d.order_status ?? ''),
      dedupeKey: `0:${d.trade_order_id}:${d.order_status}:${d.status_update_time ?? b.timestamp}`,
    };
  }
  if (b?.message_type === LAZADA_PUSH_REVERSE_ORDER && d.reverse_order_id !== undefined) {
    return {
      kind: 'REFUND',
      externalRefundId: String(d.reverse_order_id),
      externalOrderId: String(d.trade_order_id ?? ''),
      dedupeKey: `10:${d.reverse_order_id}:${d.reverse_status ?? ''}:${d.status_update_time ?? b.timestamp}`,
    };
  }
  return { kind: 'IGNORE', dedupeKey: `${b?.message_type}:${b?.timestamp}:${JSON.stringify(d).slice(0, 200)}`, reason: `message_type ${b?.message_type} not handled` };
}

function mapLazadaFee(feeName: string): ChannelSettlementLine['type'] {
  const f = feeName.toLowerCase();
  if (f.includes('item price')) return 'ITEM_PRICE';
  if (f.includes('commission')) return 'COMMISSION';
  if (f.includes('payment fee') || f.includes('transaction')) return 'TRANSACTION_FEE';
  if (f.includes('refund') || f.includes('reversal')) return 'REFUND';
  if (f.includes('voucher')) return 'VOUCHER';
  if (f.includes('service')) return 'SERVICE_FEE';
  return 'ADJUSTMENT';
}

interface LazadaOrder {
  order_id: number;
  statuses: string[];
  price: string;
  created_at: string;
  updated_at: string;
  customer_first_name?: string;
  customer_last_name?: string;
}
interface LazadaOrderItem {
  order_item_id: number;
  sku: string;
  sku_id?: number;
  shop_sku?: string;
  paid_price: string;
  item_price: string;
  status: string;
}
interface LazadaTransaction {
  transaction_number: string;
  amount: string;
  fee_name: string;
  paid_status?: string;
}
interface LazadaReverse {
  reverse_order_id: number;
  trade_order_id: number;
  request_type?: string;
  reverse_order_lines?: Array<{
    trade_order_line_id: number;
    seller_sku_id: string;
    refund_amount: string;
    reverse_status: string;
    reason_text?: string;
  }>;
}
