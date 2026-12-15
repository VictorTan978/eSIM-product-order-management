import { createHmac } from 'node:crypto';
import { safeEqual } from '../shopee/sign.js';

/**
 * Lazada Open Platform request signing (sign_method=sha256):
 *   sort all request params (system + business, except `sign`) by name,
 *   concatenate api_path + name1value1name2value2...,
 *   sign = HMAC-SHA256(app_secret, that string), UPPERCASE hex.
 */
export function lazadaSign(appSecret: string, apiPath: string, params: Record<string, string>): string {
  const keys = Object.keys(params).filter((k) => k !== 'sign').sort();
  const base = apiPath + keys.map((k) => `${k}${params[k]}`).join('');
  return createHmac('sha256', appSecret).update(base).digest('hex').toUpperCase();
}

/** Lazada push verification: Authorization header = HMAC-SHA256(app_secret, app_key + raw_body), hex. */
export function lazadaPushSignature(appKey: string, appSecret: string, rawBody: string): string {
  return createHmac('sha256', appSecret).update(appKey + rawBody).digest('hex');
}

export function verifyLazadaPush(appKey: string, appSecret: string, rawBody: string, authorization: string | undefined): boolean {
  if (!authorization) return false;
  return safeEqual(lazadaPushSignature(appKey, appSecret, rawBody), authorization.toLowerCase());
}
