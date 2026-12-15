import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Shopee Open Platform v2 request signing:
 * shop-level API: sign = HMAC-SHA256(partner_key, partner_id + api_path + timestamp + access_token + shop_id), hex.
 */
export function shopeeSign(input: {
  partnerId: number;
  partnerKey: string;
  path: string;
  timestamp: number;
  accessToken?: string;
  shopId?: number;
}): string {
  const base = `${input.partnerId}${input.path}${input.timestamp}${input.accessToken ?? ''}${input.shopId ?? ''}`;
  return createHmac('sha256', input.partnerKey).update(base).digest('hex');
}

/**
 * Shopee push verification: Authorization header = HMAC-SHA256(partner_key, push_url + "|" + raw_body), hex.
 */
export function shopeePushSignature(partnerKey: string, url: string, rawBody: string): string {
  return createHmac('sha256', partnerKey).update(`${url}|${rawBody}`).digest('hex');
}

export function verifyShopeePush(partnerKey: string, url: string, rawBody: string, authorization: string | undefined): boolean {
  if (!authorization) return false;
  return safeEqual(shopeePushSignature(partnerKey, url, rawBody), authorization);
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
