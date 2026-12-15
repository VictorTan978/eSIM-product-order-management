import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Provider webhook signature (docs/provider-api.md §7.5):
 *   1. every field except top-level `sign`, skipping null / undefined / "" values
 *   2. nested objects flattened with dot paths: data.orderInfo.iccid
 *   3. "key + value" strings sorted ascending (ASCII), joined with no separator
 *   4. sign = md5(secret + joined + secret), 32-char lowercase hex
 *
 * Arrays are not specified by the provider. Our rule: each element gets its index in brackets,
 * e.g. data.data[0].iccid, data.data[0].iccidOrderList[0]. Why: deterministic, keeps element order
 * (which is meaningful), cannot collide with object keys, and reads as a natural extension of the
 * dot-path rule. Empty arrays/objects contribute nothing. The rule is isolated in flatten() so it can
 * be swapped in one place if the provider confirms another convention.
 */
export function flatten(value: unknown, prefix = '', out: Array<[string, string]> = []): Array<[string, string]> {
  if (value === null || value === undefined || value === '') return out;
  if (Array.isArray(value)) {
    value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
    return out;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      flatten(v, prefix ? `${prefix}.${k}` : k, out);
    }
    return out;
  }
  out.push([prefix, String(value)]);
  return out;
}

export function signingString(body: Record<string, unknown>): string {
  const { sign: _sign, ...rest } = body;
  return flatten(rest)
    .map(([k, v]) => k + v)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .join('');
}

export function providerSign(body: Record<string, unknown>, secret: string): string {
  return createHash('md5').update(secret + signingString(body) + secret).digest('hex');
}

export function verifyProviderSignature(body: unknown, secret: string): boolean {
  if (!body || typeof body !== 'object') return false;
  const sign = (body as Record<string, unknown>).sign;
  if (typeof sign !== 'string' || sign.length !== 32) return false;
  const expected = providerSign(body as Record<string, unknown>, secret);
  return timingSafeEqual(Buffer.from(expected), Buffer.from(sign.toLowerCase()));
}
