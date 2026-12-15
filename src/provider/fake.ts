import { randomUUID } from 'node:crypto';
import { HttpTimeoutError } from '../lib/http.js';
import type { ProviderEnvelope, ProviderOrderInfo, ProviderTransport } from './client.js';
import { providerSign } from './signature.js';

type CreateScript =
  | 'ok'
  | 'timeout-before' // request never reached the provider
  | 'timeout-after' // provider created the order but the response was lost (the dangerous case)
  | 'processing' // code 5000 / subCode 5000
  | { code: string; subCode?: string };

interface FakeOrder {
  orderNo: string;
  idempotencyKey: string;
  channelOrderNo: string;
  productCode: string;
  state: 'PENDING' | 'ISSUED' | 'FAILED';
  iccid?: string;
  qrCode?: string;
  orderStatus: string;
  profileStatus: string;
  usageMb: number;
  activatedStartTime?: string;
}

const isoSeconds = (d: Date) => d.toISOString().slice(0, 19) + 'Z';
const hex32 = () => randomUUID().split('-').join('');

/**
 * An in-memory eSIM provider that speaks the provider's HTTP contract (docs/provider-api.md).
 * The real ProviderClient runs on top of it, so tests exercise the real token handling, error
 * classification and idempotency-key behaviour. Like the real provider, re-sending the same
 * idempotencyKey returns the same order instead of buying a second eSIM.
 */
export class FakeProviderServer {
  readonly orders = new Map<string, FakeOrder>(); // by idempotencyKey
  readonly createCalls: Array<{ idempotencyKey: string; channelOrderNo: string; productCode: string }> = [];
  private createScript: CreateScript[] = [];
  private tokens = new Set<string>();
  private expireTokensOnce = false;
  tokenRequests = 0;
  private seq = 1;
  /** Like the real provider, order numbers and ICCIDs are unique across runs (the demo reuses the dev DB). */
  private readonly runId = Date.now().toString(36).toUpperCase();

  constructor(private readonly webhookSecret: string) {}

  /** Forget everything (tests). */
  reset() {
    this.orders.clear();
    this.createCalls.length = 0;
    this.createScript = [];
    this.expireTokensOnce = false;
    this.tokenRequests = 0;
  }

  /** Queue behaviours for the next order/create calls (default 'ok'). */
  scriptCreate(...steps: CreateScript[]) {
    this.createScript.push(...steps);
  }

  /** The next authenticated call answers 2003 (token expired). */
  expireTokens() {
    this.expireTokensOnce = true;
  }

  /** Number of distinct eSIMs actually bought (what the provider would charge us for). */
  get esimsBought(): number {
    return [...this.orders.values()].filter((o) => o.state !== 'FAILED').length;
  }

  readonly transport: ProviderTransport = async (path, body, headers) => {
    if (path === '/oauth/token') {
      this.tokenRequests++;
      const t = hex32();
      this.tokens.add(t);
      return ok({ accessToken: t, expires: 86400 });
    }
    const token = (headers.Authorization ?? '').slice('Bearer '.length);
    if (!token || !this.tokens.has(token)) return env('2004', 'token unknown');
    if (this.expireTokensOnce) {
      this.expireTokensOnce = false;
      this.tokens.delete(token);
      return env('2003', 'token expired');
    }
    switch (path) {
      case '/eSIMApi/v2/order/create':
        return this.create(body as { productCode: string; channelOrderNo: string; idempotencyKey: string });
      case '/eSIMApi/v2/order/orders':
        return this.find(body as { orderNo?: string; channelOrderNo?: string; iccid?: string });
      case '/eSIMApi/v2/order/usage': {
        const o = this.byOrderNo(String(body.orderNo));
        if (!o) return env('5000', 'fail', '5002', 'order does not exist');
        return ok({ dataTotal: '10240', dataUsage: String(o.usageMb), dataResidual: String(10240 - o.usageMb) });
      }
      case '/eSIMApi/v2/order/terminate': {
        const o = this.byOrderNo(String(body.orderNo));
        if (!o) return env('5000', 'fail', '5002', 'order does not exist');
        if (o.orderStatus !== 'INUSE' && o.orderStatus !== 'USED') {
          return env('5000', 'fail', '5003', 'status does not allow termination');
        }
        o.orderStatus = 'TERMINATION';
        return ok({});
      }
      default:
        return env('1003', `unknown path ${path}`);
    }
  };

  private async create(b: { productCode: string; channelOrderNo: string; idempotencyKey: string }) {
    this.createCalls.push({ ...b });
    const step = this.createScript.shift() ?? 'ok';
    if (step === 'timeout-before') throw new HttpTimeoutError('timeout (simulated, request lost)');
    if (typeof step === 'object') return env(step.code, 'fail', step.subCode ?? '', `simulated ${step.subCode ?? step.code}`);
    // idempotency: same key -> same order, never a second eSIM
    let o = this.orders.get(b.idempotencyKey);
    if (!o) {
      o = {
        orderNo: `PV${this.runId}${String(this.seq++).padStart(6, '0')}`,
        idempotencyKey: b.idempotencyKey,
        channelOrderNo: b.channelOrderNo,
        productCode: b.productCode,
        state: 'PENDING',
        orderStatus: 'NOTACTIVE',
        profileStatus: 'ungenerated',
        usageMb: 0,
      };
      this.orders.set(b.idempotencyKey, o);
    }
    if (step === 'timeout-after') throw new HttpTimeoutError('timeout (simulated, order created)');
    if (step === 'processing') return env('5000', 'fail', '5000', 'order with this idempotency key still processing');
    return ok({ orderNo: o.orderNo });
  }

  private find(q: { orderNo?: string; channelOrderNo?: string; iccid?: string }) {
    if (!q.orderNo && !q.channelOrderNo && !q.iccid) {
      return env('5000', 'fail', '5032', 'one of orderNo/iccid/channelOrderNo required');
    }
    const list = [...this.orders.values()]
      .filter((o) => (q.orderNo ? o.orderNo === q.orderNo : true))
      .filter((o) => (q.channelOrderNo ? o.channelOrderNo === q.channelOrderNo : true))
      .filter((o) => (q.iccid ? o.iccid === q.iccid : true))
      .map((o) => this.info(o));
    return ok({ list });
  }

  private info(o: FakeOrder): ProviderOrderInfo {
    return {
      orderNo: o.orderNo,
      channelOrderNo: o.channelOrderNo,
      productCode: o.productCode,
      orderType: 'DAILY',
      orderStatus: o.orderStatus,
      profileStatus: o.profileStatus,
      activatedStartTime: o.activatedStartTime,
      qrCode: o.qrCode,
      cardInfo: o.iccid ? { iccid: o.iccid, imsi: '454179386020002', msisdn: '852136416970002' } : undefined,
    };
  }

  private byOrderNo(orderNo: string) {
    return [...this.orders.values()].find((o) => o.orderNo === orderNo);
  }

  // ───────────── provider → us: webhook bodies (signed) ─────────────

  /** Issues the eSIM for a key (if not yet) and returns the signed eventType=1 success webhook. */
  issue(idempotencyKey: string): Record<string, unknown> {
    const o = this.orders.get(idempotencyKey);
    if (!o) throw new Error(`fake provider: no order for key ${idempotencyKey}`);
    if (o.state !== 'ISSUED') {
      o.state = 'ISSUED';
      o.iccid = `8997${String(Date.now() % 1e9).padStart(9, '0')}${String(this.seq++).padStart(6, '0')}`;
      o.qrCode = `LPA:1$rsp.provider.example$${hex32().toUpperCase()}`;
      o.profileStatus = 'nodownload';
    }
    return this.signed({
      code: '0000',
      msg: 'success',
      timestamp: isoSeconds(new Date()),
      data: {
        eventType: 1,
        businessType: 'ESIM',
        idempotencyKey,
        orderInfo: {
          orderNo: o.orderNo,
          channelOrderNo: o.channelOrderNo,
          iccid: o.iccid,
          qrCode: o.qrCode,
          imsi: '260036615121111',
          msisdn: '837383282',
          latestActivationTime: isoSeconds(new Date(Date.now() + 60 * 86_400_000)),
          createdTime: isoSeconds(new Date()),
          orderType: 'DAILY',
        },
      },
    });
  }

  /** Fails the eSIM for a key and returns the signed eventType=1 failure webhook (e.g. 5044 no card). */
  failIssue(idempotencyKey: string, code = '5044'): Record<string, unknown> {
    const o = this.orders.get(idempotencyKey);
    if (!o) throw new Error(`fake provider: no order for key ${idempotencyKey}`);
    o.state = 'FAILED';
    return this.signed({
      code,
      msg: 'no card available',
      timestamp: isoSeconds(new Date()),
      data: {
        eventType: 1,
        businessType: 'ESIM',
        idempotencyKey,
        orderInfo: { orderNo: o.orderNo, channelOrderNo: o.channelOrderNo },
      },
    });
  }

  /** Sets an eSIM's usage (refund-after-use scenarios) and returns the signed eventType=5 webhook. */
  setUsage(
    idempotencyKey: string,
    orderStatus: 'INUSE' | 'USED' | 'NOTACTIVE',
    usageMb: number,
    activatedDaysAgo = 0,
  ): Record<string, unknown> {
    const o = this.orders.get(idempotencyKey);
    if (!o) throw new Error(`fake provider: no order for key ${idempotencyKey}`);
    o.orderStatus = orderStatus;
    o.usageMb = usageMb;
    if (orderStatus !== 'NOTACTIVE') o.activatedStartTime = isoSeconds(new Date(Date.now() - activatedDaysAgo * 86_400_000));
    if (orderStatus !== 'NOTACTIVE') o.profileStatus = 'activated';
    return this.signed({
      code: '0000',
      msg: 'success',
      timestamp: isoSeconds(new Date()),
      data: {
        eventType: 5,
        businessType: 'ESIM',
        data: [
          {
            orderNo: o.orderNo,
            channelOrderNo: o.channelOrderNo,
            iccid: o.iccid,
            orderStatus,
            statusChangeTime: isoSeconds(new Date()),
          },
        ],
      },
    });
  }

  keyFor(channelOrderNo: string): string {
    const o = [...this.orders.values()].find((x) => x.channelOrderNo === channelOrderNo);
    if (!o) throw new Error(`no fake order for ${channelOrderNo}`);
    return o.idempotencyKey;
  }

  signed(body: Record<string, unknown>): Record<string, unknown> {
    return { ...body, sign: providerSign(body, this.webhookSecret) };
  }
}

function ok(data: unknown) {
  return { status: 200, body: { code: '0000', msg: 'success', subCode: '', subMsg: '', data } as ProviderEnvelope };
}

function env(code: string, msg: string, subCode = '', subMsg = '') {
  return { status: 200, body: { code, msg, subCode, subMsg } as ProviderEnvelope };
}
