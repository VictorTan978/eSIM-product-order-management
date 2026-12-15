import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { flatten, providerSign, signingString, verifyProviderSignature } from '../../src/provider/signature.js';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

describe('provider webhook signature', () => {
  it('matches the documented example', () => {
    const body = { foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: 'x' };
    expect(signingString(body)).toBe('bar2foo1foo_bar3foobar4');
    expect(providerSign(body, 'secret')).toBe(md5('secret' + 'bar2foo1foo_bar3foobar4' + 'secret'));
  });

  it('flattens nested objects with dot paths', () => {
    expect(flatten({ data: { orderInfo: { iccid: '89' } } })).toEqual([['data.orderInfo.iccid', '89']]);
  });

  it('flattens arrays with index paths (our documented rule)', () => {
    expect(flatten({ data: { data: [{ iccid: 'A', list: ['x', 'y'] }] } })).toEqual([
      ['data.data[0].iccid', 'A'],
      ['data.data[0].list[0]', 'x'],
      ['data.data[0].list[1]', 'y'],
    ]);
  });

  it('skips null, undefined and empty values', () => {
    expect(signingString({ a: null, b: '', c: undefined, d: 0, e: false })).toBe('d0efalse');
  });

  it('verifies a correctly signed body and rejects tampering', () => {
    const body: Record<string, unknown> = { code: '0000', msg: 'success', data: { eventType: 1, idempotencyKey: 'k', orderInfo: { iccid: '1', qrCode: 'LPA:1$a$b' } } };
    const signed = { ...body, sign: providerSign(body, 's3cret') };
    expect(verifyProviderSignature(signed, 's3cret')).toBe(true);
    expect(verifyProviderSignature(signed, 'other')).toBe(false);
    const tampered = JSON.parse(JSON.stringify(signed));
    tampered.data.orderInfo.qrCode = 'LPA:1$evil$c';
    expect(verifyProviderSignature(tampered, 's3cret')).toBe(false);
  });

  it('rejects bodies without a valid sign', () => {
    expect(verifyProviderSignature({ code: '0000' }, 's')).toBe(false);
    expect(verifyProviderSignature({ code: '0000', sign: 'short' }, 's')).toBe(false);
    expect(verifyProviderSignature(null, 's')).toBe(false);
  });
});
