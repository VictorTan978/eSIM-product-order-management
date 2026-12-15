import { HttpTimeoutError } from '../lib/http.js';
import type { DbOrTx } from '../lib/db.js';

/** Transport = one POST to the provider. Live: fetch. Tests/demo: FakeProviderServer.handle. */
export type ProviderTransport = (
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
) => Promise<{ status: number; body: ProviderEnvelope }>;

export interface ProviderEnvelope {
  code: string;
  msg?: string;
  subCode?: string;
  subMsg?: string;
  data?: any;
}

export interface ProviderOrderInfo {
  orderNo: string;
  channelOrderNo: string;
  productCode?: string;
  orderType?: string;
  orderStatus?: string;
  profileStatus?: string;
  activatedStartTime?: string;
  activatedEndTime?: string;
  latestActivationTime?: string;
  qrCode?: string;
  cardInfo?: { iccid?: string; imsi?: string; msisdn?: string };
}

export interface ProviderUsage {
  dataTotalMb: number | null;
  dataUsageMb: number;
  dataResidualMb: number | null;
}

/** What the purchase job should do after calling order/create. */
export type CreateOutcome =
  | { kind: 'ACCEPTED'; orderNo: string } // wait for the eventType=1 webhook
  | { kind: 'PROCESSING' } // same key still processing: wait for webhook / reconcile, never a new key
  | { kind: 'RETRY_SAME_KEY'; reason: string; delayMs: number } // timeout, 2000, 0429, network, unknown
  | { kind: 'BLOCKED_BALANCE'; reason: string } // 4010: pause purchases, alert, keep the key
  | { kind: 'FAILED'; code: string; reason: string }; // definite: this product cannot be bought

const DEFINITE_FAILURES = new Set(['4001', '4009', '4013', '5013']);

/** Pure mapping from an order/create response (or transport error) to the action to take. */
export function classifyCreateResponse(res: ProviderEnvelope | Error): CreateOutcome {
  if (res instanceof Error) {
    return {
      kind: 'RETRY_SAME_KEY',
      reason: res instanceof HttpTimeoutError ? 'timeout' : `network: ${res.message}`,
      delayMs: 5_000,
    };
  }
  if (res.code === '0000') {
    const orderNo = res.data?.orderNo;
    if (typeof orderNo === 'string' && orderNo) return { kind: 'ACCEPTED', orderNo };
    return { kind: 'RETRY_SAME_KEY', reason: 'success without orderNo', delayMs: 5_000 };
  }
  if (res.code === '0429') return { kind: 'RETRY_SAME_KEY', reason: 'rate limited (0429)', delayMs: 2_000 };
  if (res.code === '2000') return { kind: 'RETRY_SAME_KEY', reason: 'provider unavailable (2000)', delayMs: 10_000 };
  if (res.code === '5000') {
    const sub = res.subCode ?? '';
    if (sub === '5000') return { kind: 'PROCESSING' };
    if (sub === '4010') return { kind: 'BLOCKED_BALANCE', reason: 'provider balance too low (4010)' };
    if (DEFINITE_FAILURES.has(sub)) return { kind: 'FAILED', code: sub, reason: res.subMsg ?? `subCode ${sub}` };
    return { kind: 'RETRY_SAME_KEY', reason: `business error ${sub}`, delayMs: 30_000 };
  }
  if (res.code === '1003') return { kind: 'FAILED', code: '1003', reason: res.msg ?? 'bad parameter' };
  if (res.code === '2001') return { kind: 'FAILED', code: '2001', reason: 'no permission' };
  return { kind: 'RETRY_SAME_KEY', reason: `unexpected code ${res.code}`, delayMs: 30_000 };
}

export interface ProviderApi {
  createOrder(input: { productCode: string; channelOrderNo: string; idempotencyKey: string }): Promise<CreateOutcome>;
  findOrders(q: { orderNo?: string; channelOrderNo?: string; iccid?: string }): Promise<ProviderOrderInfo[]>;
  getUsage(orderNo: string): Promise<ProviderUsage | null>;
  terminate(orderNo: string, iccid: string): Promise<{ ok: boolean; code?: string }>;
}

export class ProviderError extends Error {
  constructor(public readonly envelope: ProviderEnvelope) {
    super(`provider error ${envelope.code}${envelope.subCode ? `/${envelope.subCode}` : ''}: ${envelope.subMsg ?? envelope.msg ?? ''}`);
  }
}

const TOKEN_KEY = 'provider.accessToken';

/**
 * Provider API client: caches the access token in SystemState (shared by all workers), refreshes
 * it once on 2003/2004, and turns responses into outcomes the jobs can act on.
 */
export class ProviderClient implements ProviderApi {
  constructor(
    private readonly transport: ProviderTransport,
    private readonly cfg: { accountId: string; secret: string },
    private readonly db: DbOrTx,
  ) {}

  private async token(forceNew = false): Promise<string> {
    if (!forceNew) {
      const cached = await this.db.systemState.findUnique({ where: { key: TOKEN_KEY } });
      const v = cached?.value as { accessToken?: string; expiresAt?: string } | undefined;
      if (v?.accessToken && v.expiresAt && new Date(v.expiresAt).getTime() > Date.now() + 60_000) return v.accessToken;
    }
    const res = await this.transport('/oauth/token', { accountId: this.cfg.accountId, secret: this.cfg.secret }, {});
    if (res.body.code !== '0000') throw new ProviderError(res.body);
    const { accessToken, expires } = res.body.data as { accessToken: string; expires: number };
    const value = { accessToken, expiresAt: new Date(Date.now() + expires * 1000).toISOString() };
    await this.db.systemState.upsert({ where: { key: TOKEN_KEY }, create: { key: TOKEN_KEY, value }, update: { value } });
    return accessToken;
  }

  /** POST with bearer token; on 2003/2004 fetch a new token and retry once. */
  private async post(path: string, body: Record<string, unknown>): Promise<ProviderEnvelope> {
    let token = await this.token();
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.transport(path, body, {
        'Content-Type': 'application/json;charset=UTF-8',
        Authorization: `Bearer ${token}`,
      });
      if ((res.body.code === '2003' || res.body.code === '2004') && attempt === 0) {
        token = await this.token(true);
        continue;
      }
      return res.body;
    }
    throw new Error('unreachable');
  }

  async createOrder(input: { productCode: string; channelOrderNo: string; idempotencyKey: string }): Promise<CreateOutcome> {
    try {
      return classifyCreateResponse(await this.post('/eSIMApi/v2/order/create', input));
    } catch (e) {
      return classifyCreateResponse(e as Error);
    }
  }

  async findOrders(q: { orderNo?: string; channelOrderNo?: string; iccid?: string }): Promise<ProviderOrderInfo[]> {
    const res = await this.post('/eSIMApi/v2/order/orders', q);
    if (res.code !== '0000') throw new ProviderError(res);
    return (res.data?.list ?? []) as ProviderOrderInfo[];
  }

  async getUsage(orderNo: string): Promise<ProviderUsage | null> {
    const res = await this.post('/eSIMApi/v2/order/usage', { orderNo });
    if (res.code !== '0000') return null; // 5005 card cannot report, 4068 still calculating
    const d = res.data ?? {};
    const num = (x: unknown) => (x === undefined || x === null || x === '' ? null : Number(x));
    return { dataTotalMb: num(d.dataTotal), dataUsageMb: num(d.dataUsage) ?? 0, dataResidualMb: num(d.dataResidual) };
  }

  async terminate(orderNo: string, iccid: string): Promise<{ ok: boolean; code?: string }> {
    const res = await this.post('/eSIMApi/v2/order/terminate', { orderNo, iccid });
    return res.code === '0000' ? { ok: true } : { ok: false, code: res.subCode || res.code };
  }
}

/** Live transport over HTTPS. */
export function httpTransport(baseUrl: string, timeoutMs = 15_000): ProviderTransport {
  return async (path, body, headers) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(baseUrl + path, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
      return { status: res.status, body: (await res.json()) as ProviderEnvelope };
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw new HttpTimeoutError(`timeout ${path}`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };
}
