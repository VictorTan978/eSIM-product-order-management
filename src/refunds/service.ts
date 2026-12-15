import { Prisma, type Channel, type RefundSource } from '@prisma/client';
import type { Db, Tx } from '../lib/db.js';
import { AppError, conflict, notFound, unprocessable } from '../lib/errors.js';
import { Decimal, dec, money, sum, type DecimalLike } from '../lib/money.js';
import type { ChannelRefund, MarketplaceAdapter } from '../channels/types.js';
import type { ProviderApi } from '../provider/client.js';
import { getActivePricingConfig } from '../pricing/service.js';
import { refreshOrderStatus } from '../orders/intake.js';
import { sourcesOf } from '../orders/model.js';
import { pickUnitsToRefund, suggestBuyerRefund, type RefundSuggestion } from './policy.js';

export interface RefundDeps {
  db: Db;
  provider: ProviderApi;
  marketplaces: Record<'SHOPEE' | 'LAZADA', MarketplaceAdapter>;
  log?: (m: string, e?: unknown) => void;
}

interface NewRefundItem {
  unitId: string;
  buyerAmountMyr: Decimal;
  usageAtRefund?: 'UNUSED' | 'PARTIALLY_USED' | 'UNKNOWN';
  providerStatusAtRefund?: string | null;
}

/** Allocates `total` across weights (unit prices) to the sen; the rounding remainder goes to the last one. */
export function allocate(total: DecimalLike, weights: DecimalLike[]): Decimal[] {
  const t = money(total);
  const w = weights.map(dec);
  const wsum = sum(w);
  if (w.length === 0) return [];
  if (wsum.isZero()) return w.map((_, i) => (i === w.length - 1 ? t : new Decimal(0)));
  const out = w.map((x) => t.times(x).dividedBy(wsum).toDecimalPlaces(2, Decimal.ROUND_DOWN));
  out[out.length - 1] = t.minus(sum(out.slice(0, -1)));
  return out;
}

/** Creates a refund in REQUESTED state; units are locked and must not be in another live refund. */
async function createRefund(
  tx: Tx,
  input: {
    orderId: string;
    channel: Channel;
    source: RefundSource;
    externalRefundId: string;
    reason?: string | null;
    items: NewRefundItem[];
    raw?: unknown;
  },
) {
  if (input.items.length === 0) throw unprocessable('NOTHING_TO_REFUND', 'no eSIMs to refund');
  const unitIds = input.items.map((i) => i.unitId);
  await tx.$queryRaw`SELECT "id" FROM "EsimUnit" WHERE "id" IN (${Prisma.join(unitIds)}) FOR UPDATE`;
  const units = await tx.esimUnit.findMany({ where: { id: { in: unitIds } }, include: { orderItem: true } });
  for (const id of unitIds) {
    const u = units.find((x) => x.id === id);
    if (!u || u.orderItem.orderId !== input.orderId) throw unprocessable('UNIT_NOT_IN_ORDER', `eSIM ${id} is not part of this order`);
    if (u.status === 'REFUNDED' || u.status === 'CANCELLED') throw conflict('ALREADY_REFUNDED', `eSIM ${id} is already ${u.status.toLowerCase()}`);
  }
  const busy = await tx.refundItem.findMany({ where: { activeUnitId: { in: unitIds } } });
  if (busy.length > 0) throw conflict('REFUND_IN_PROGRESS', 'an eSIM is already in another refund', { unitIds: busy.map((b) => b.esimUnitId) });

  return tx.refund.create({
    data: {
      orderId: input.orderId,
      channel: input.channel,
      source: input.source,
      externalRefundId: input.externalRefundId,
      reason: input.reason ?? null,
      buyerRefundMyr: sum(input.items.map((i) => i.buyerAmountMyr)),
      rawJson: (input.raw ?? Prisma.JsonNull) as Prisma.InputJsonValue,
      items: {
        create: input.items.map((i) => ({
          esimUnitId: i.unitId,
          activeUnitId: i.unitId,
          buyerAmountMyr: money(i.buyerAmountMyr),
          usageAtRefund: i.usageAtRefund ?? 'UNKNOWN',
          providerStatusAtRefund: i.providerStatusAtRefund ?? null,
        })),
      },
    },
    include: { items: true },
  });
}

/** Serialises an admin's decision with a marketplace update of the same refund. */
async function lockRefund(tx: Tx, refundId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Refund" WHERE "id" = ${refundId} FOR UPDATE`;
}

/**
 * Approves a refund: the buyer gets their money back (website: PSP refund stub; marketplaces: the
 * platform pays) and every refunded eSIM is revoked, so it is never delivered or shown again.
 * eSIMs we never paid the provider for get a provider credit of 0 recorded automatically.
 */
async function approveInTx(tx: Tx, refundId: string, by: string, amounts?: Array<{ refundItemId: string; buyerAmountMyr: DecimalLike }>) {
  await lockRefund(tx, refundId);
  const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { items: true } });
  if (refund.status === 'APPROVED' || refund.status === 'COMPLETED') return refund;
  if (refund.status !== 'REQUESTED') throw conflict('REFUND_NOT_PENDING', `refund is ${refund.status.toLowerCase()}`);

  for (const a of amounts ?? []) {
    const item = refund.items.find((i) => i.id === a.refundItemId);
    if (!item) throw unprocessable('UNKNOWN_REFUND_ITEM', `item ${a.refundItemId} is not in this refund`);
    if (dec(a.buyerAmountMyr).lt(0)) throw unprocessable('INVALID_AMOUNT', 'amount must be ≥ 0');
    await tx.refundItem.update({ where: { id: item.id }, data: { buyerAmountMyr: money(a.buyerAmountMyr) } });
  }
  const items = await tx.refundItem.findMany({ where: { refundId } });
  const unitIds = items.map((i) => i.esimUnitId);
  await tx.$queryRaw`SELECT "id" FROM "EsimUnit" WHERE "id" IN (${Prisma.join(unitIds)}) FOR UPDATE`;

  const now = new Date();
  const cfg = await getActivePricingConfig(tx);
  for (const item of items) {
    const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: item.esimUnitId }, include: { attempts: true } });
    await tx.esimUnit.updateMany({
      where: { id: unit.id, status: { in: sourcesOf('REFUNDED') } },
      data: { status: 'REFUNDED', revokedAt: now },
    });
    // never bought (or definitely failed) -> nothing to claim from the provider
    const costly = unit.attempts.some((a) => a.status !== 'FAILED');
    if (!costly) {
      await tx.refundItem.update({
        where: { id: item.id },
        data: { providerCreditStatus: 'RECORDED', providerCreditUsd: 0, providerCreditMyr: 0, usdToMyr: cfg.usdToMyr, recordedBy: 'system', recordedAt: now },
      });
    }
  }
  const total = sum(items.map((i) => i.buyerAmountMyr));
  const updated = await tx.refund.update({
    where: { id: refundId },
    data: { status: 'APPROVED', decidedAt: now, buyerRefundMyr: total, reason: refund.reason ?? `approved by ${by}` },
  });
  await addRefundSettlementLine(tx, refund.orderId, refundId, total);
  await completeIfCreditsRecorded(tx, refundId);
  await refreshOrderStatus(tx, refund.orderId);
  return updated;
}

/** The buyer refund reduces what the channel pays us; platform settlement syncs later replace estimates. */
async function addRefundSettlementLine(tx: Tx, orderId: string, refundId: string, amount: Decimal) {
  const s = await tx.orderSettlement.findUnique({ where: { orderId } });
  if (!s || amount.isZero()) return;
  const ref = `refund:${refundId}`;
  const exists = await tx.settlementLine.findUnique({ where: { settlementId_externalRef: { settlementId: s.id, externalRef: ref } } });
  if (exists) return;
  await tx.settlementLine.create({ data: { settlementId: s.id, type: 'REFUND', externalRef: ref, amountMyr: amount.negated(), description: 'buyer refund' } });
  await tx.orderSettlement.update({ where: { id: s.id }, data: { netPayoutMyr: s.netPayoutMyr.minus(amount) } });
}

async function completeIfCreditsRecorded(tx: Tx, refundId: string) {
  const pending = await tx.refundItem.count({ where: { refundId, providerCreditStatus: { not: 'RECORDED' } } });
  if (pending === 0) {
    await tx.refund.updateMany({ where: { id: refundId, status: 'APPROVED' }, data: { status: 'COMPLETED', completedAt: new Date() } });
  }
}

/** Best effort: stop service on refunded eSIMs that are in use (only some card types support it). */
async function terminateRefunded(deps: RefundDeps, refundId: string) {
  const items = await deps.db.refundItem.findMany({
    where: { refundId },
    include: { esimUnit: { include: { issuedProviderOrder: true } } },
  });
  for (const it of items) {
    const po = it.esimUnit.issuedProviderOrder;
    if (!po?.providerOrderNo || !po.iccid) continue;
    if (po.esimStatus !== 'INUSE' && po.esimStatus !== 'USED' && po.esimStatus !== 'ACTIVATED') continue;
    try {
      const r = await deps.provider.terminate(po.providerOrderNo, po.iccid);
      if (r.ok) await deps.db.providerOrder.update({ where: { id: po.id }, data: { esimStatus: 'TERMINATION' } });
      else deps.log?.('terminate not possible (refund still valid)', { iccid: po.iccid, code: r.code });
    } catch (e) {
      deps.log?.('terminate failed (refund still valid)', e);
    }
  }
}

// ─────────────────────────── website ───────────────────────────

export interface WebsiteRefundResult {
  refundId: string;
  status: string;
  buyerRefundMyr: string;
  items: Array<{ refundItemId: string; unitId: string; suggestedMyr: string; rule: string; needsAdminReview: boolean }>;
}

/**
 * Buyer asks for a refund on the website for some (or all) eSIMs of an order. The system suggests
 * an amount per eSIM from provider data (activation, usage); an admin approves (and may change it).
 * Idempotent on requestId.
 */
export async function requestWebsiteRefund(
  deps: RefundDeps,
  input: { orderId: string; unitIds: string[]; reason?: string; requestId: string },
): Promise<WebsiteRefundResult> {
  const { db } = deps;
  const externalRefundId = `WEB-RF-${input.requestId}`;
  const existing = await db.refund.findUnique({ where: { channel_externalRefundId: { channel: 'WEBSITE', externalRefundId } }, include: { items: true } });
  if (existing) return toWebsiteResult(existing, new Map());

  const order = await db.order.findUnique({ where: { id: input.orderId } });
  if (!order) throw notFound('order');
  if (order.channel !== 'WEBSITE') throw unprocessable('WRONG_CHANNEL', `${order.channel} refunds come from the marketplace`);
  if (input.unitIds.length === 0) throw unprocessable('NOTHING_TO_REFUND', 'choose at least one eSIM');

  const units = await db.esimUnit.findMany({
    where: { id: { in: input.unitIds }, orderItem: { orderId: order.id } },
    include: { orderItem: { include: { providerProduct: true } }, issuedProviderOrder: true },
  });
  if (units.length !== new Set(input.unitIds).size) throw unprocessable('UNIT_NOT_IN_ORDER', 'some eSIMs are not part of this order');

  const suggestions = new Map<string, RefundSuggestion>();
  for (const u of units) {
    if (u.status === 'REFUNDED' || u.status === 'CANCELLED') throw conflict('ALREADY_REFUNDED', `eSIM ${u.id} is already ${u.status.toLowerCase()}`);
    suggestions.set(u.id, await suggestFor(deps, u));
  }

  try {
    const refund = await db.$transaction((tx) =>
      createRefund(tx, {
        orderId: order.id,
        channel: 'WEBSITE',
        source: 'WEBSITE_BUYER',
        externalRefundId,
        reason: input.reason,
        items: units.map((u) => ({
          unitId: u.id,
          buyerAmountMyr: suggestions.get(u.id)!.amountMyr,
          usageAtRefund: suggestions.get(u.id)!.usage,
          providerStatusAtRefund: u.issuedProviderOrder?.esimStatus ?? null,
        })),
      }),
    );
    return toWebsiteResult(refund, suggestions);
  } catch (e) {
    // A concurrent retry of this same request may have won (P2002 on externalRefundId, or our
    // units now look "busy" because its refund holds them): return that refund, not an error.
    const again = await db.refund.findUnique({ where: { channel_externalRefundId: { channel: 'WEBSITE', externalRefundId } }, include: { items: true } });
    if (again) return toWebsiteResult(again, suggestions);
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      throw conflict('REFUND_IN_PROGRESS', 'an eSIM is already in another refund');
    }
    throw e;
  }
}

async function suggestFor(
  deps: RefundDeps,
  u: {
    status: any;
    orderItem: { unitPriceMyr: Decimal; providerProduct: { productType: 'DAILY_PACK' | 'DATA_PACK'; usageDays: number } };
    issuedProviderOrder: { providerOrderNo: string | null; esimStatus: string | null } | null;
  },
): Promise<RefundSuggestion> {
  let providerStatus = u.issuedProviderOrder?.esimStatus ?? null;
  let daysUsed: number | null = null;
  let dataUsedFraction: number | null = null;
  const orderNo = u.issuedProviderOrder?.providerOrderNo;
  if (orderNo) {
    try {
      const info = (await deps.provider.findOrders({ orderNo }))[0];
      if (info?.orderStatus) providerStatus = info.orderStatus;
      if (info?.activatedStartTime) daysUsed = (Date.now() - new Date(info.activatedStartTime).getTime()) / 86_400_000;
      if (u.orderItem.providerProduct.productType === 'DATA_PACK') {
        const usage = await deps.provider.getUsage(orderNo);
        if (usage?.dataTotalMb) dataUsedFraction = usage.dataUsageMb / usage.dataTotalMb;
      }
    } catch (e) {
      deps.log?.('provider lookup failed during refund suggestion', e);
    }
  }
  return suggestBuyerRefund({
    unitPaidMyr: u.orderItem.unitPriceMyr,
    productType: u.orderItem.providerProduct.productType,
    usageDays: u.orderItem.providerProduct.usageDays,
    unitStatus: u.status,
    providerStatus,
    daysUsed,
    dataUsedFraction,
  });
}

function toWebsiteResult(
  r: { id: string; status: string; buyerRefundMyr: Decimal; items: Array<{ id: string; esimUnitId: string; buyerAmountMyr: Decimal }> },
  s: Map<string, RefundSuggestion>,
): WebsiteRefundResult {
  return {
    refundId: r.id,
    status: r.status,
    buyerRefundMyr: r.buyerRefundMyr.toFixed(2),
    items: r.items.map((i) => ({
      refundItemId: i.id,
      unitId: i.esimUnitId,
      suggestedMyr: i.buyerAmountMyr.toFixed(2),
      rule: s.get(i.esimUnitId)?.rule ?? '',
      needsAdminReview: s.get(i.esimUnitId)?.needsAdminReview ?? false,
    })),
  };
}

// ─────────────────────────── admin actions ───────────────────────────

export async function approveRefund(
  deps: RefundDeps,
  input: { refundId: string; by: string; amounts?: Array<{ refundItemId: string; buyerAmountMyr: DecimalLike }> },
) {
  const refund = await deps.db.refund.findUnique({ where: { id: input.refundId } });
  if (!refund) throw notFound('refund');
  // marketplace return still open on the platform: accept it there first
  if (refund.status === 'REQUESTED' && refund.channel !== 'WEBSITE' && refund.rawJson) {
    await deps.marketplaces[refund.channel].acceptRefund(refund.rawJson as unknown as ChannelRefund);
  }
  const approved = await deps.db.$transaction((tx) => approveInTx(tx, input.refundId, input.by, input.amounts), { timeout: 20_000 });
  await terminateRefunded(deps, input.refundId);
  return approved;
}

export async function rejectRefund(db: Db, input: { refundId: string; by: string; reason?: string }) {
  return db.$transaction(async (tx) => {
    const refund = await tx.refund.findUnique({ where: { id: input.refundId } });
    if (!refund) throw notFound('refund');
    if (refund.status === 'REJECTED') return refund;
    if (refund.status !== 'REQUESTED') throw conflict('REFUND_NOT_PENDING', `refund is ${refund.status.toLowerCase()}`);
    await tx.refundItem.updateMany({ where: { refundId: refund.id }, data: { activeUnitId: null } });
    return tx.refund.update({
      where: { id: refund.id },
      data: { status: 'REJECTED', decidedAt: new Date(), reason: input.reason ?? `rejected by ${input.by}` },
    });
  });
}

/** Admin marks that the refund was requested from provider support (manual, no API). */
export async function markProviderCreditRequested(db: Db, input: { refundItemId: string; ticketRef?: string }) {
  const item = await db.refundItem.findUnique({ where: { id: input.refundItemId } });
  if (!item) throw notFound('refund item');
  if (item.providerCreditStatus === 'RECORDED') return item;
  return db.refundItem.update({ where: { id: item.id }, data: { providerCreditStatus: 'REQUESTED', providerTicketRef: input.ticketRef ?? null } });
}

/**
 * Admin keys in what the provider credited back for one refunded eSIM (USD, may be 0). Converted
 * to MYR at the rate of the original purchase, so a full credit exactly reverses the recorded cost.
 * Can be corrected later (re-recording overwrites, with who/when).
 */
export async function recordProviderCredit(db: Db, input: { refundItemId: string; creditUsd: DecimalLike; by: string; ticketRef?: string }) {
  return db.$transaction(async (tx) => {
    const item = await tx.refundItem.findUnique({
      where: { id: input.refundItemId },
      include: { refund: true, esimUnit: { include: { attempts: true } } },
    });
    if (!item) throw notFound('refund item');
    if (item.refund.status !== 'APPROVED' && item.refund.status !== 'COMPLETED') {
      throw conflict('REFUND_NOT_APPROVED', 'record the provider credit after the refund is approved');
    }
    const usd = money(input.creditUsd);
    if (usd.lt(0)) throw unprocessable('INVALID_AMOUNT', 'credit must be ≥ 0');
    const paid = item.esimUnit.attempts.find((a) => a.status === 'ISSUED') ?? item.esimUnit.attempts.find((a) => a.status !== 'FAILED');
    if (!paid) {
      if (!usd.isZero()) throw unprocessable('NO_PROVIDER_COST', 'this eSIM was never bought from the provider');
    } else if (usd.gt(paid.netPriceUsd)) {
      throw unprocessable('CREDIT_EXCEEDS_COST', `credit ${usd.toFixed(2)} USD is more than the eSIM cost ${paid.netPriceUsd.toFixed(2)} USD`);
    }
    const rate = paid?.usdToMyr ?? (await getActivePricingConfig(tx)).usdToMyr;
    const updated = await tx.refundItem.update({
      where: { id: item.id },
      data: {
        providerCreditStatus: 'RECORDED',
        providerCreditUsd: usd,
        usdToMyr: rate,
        providerCreditMyr: money(usd.times(rate)),
        providerTicketRef: input.ticketRef ?? item.providerTicketRef,
        recordedBy: input.by,
        recordedAt: new Date(),
      },
    });
    await completeIfCreditsRecorded(tx, item.refundId);
    return updated;
  });
}

// ─────────────────────────── marketplaces ───────────────────────────

const SOURCE_FOR: Record<'SHOPEE' | 'LAZADA', { RETURN: RefundSource; CANCEL: RefundSource }> = {
  SHOPEE: { RETURN: 'SHOPEE_RETURN', CANCEL: 'SHOPEE_CANCEL' },
  LAZADA: { RETURN: 'LAZADA_REVERSE', CANCEL: 'LAZADA_REVERSE' },
};

/**
 * A Shopee return / Lazada reverse order (from a push or a poll). Idempotent on
 * (channel, externalRefundId): replays only move the state forward.
 *  - REQUESTED -> recorded, waits for an admin to approve (we then accept it on the platform)
 *  - ACCEPTED  -> the platform refunded the buyer: approve and revoke the eSIMs now
 *  - REJECTED / CANCELLED -> closed, eSIMs stay active
 * The buyer amount is the platform's figure, allocated over the eSIMs by price.
 */
export async function upsertChannelRefund(deps: RefundDeps, channel: 'SHOPEE' | 'LAZADA', r: ChannelRefund) {
  const { db } = deps;
  const order = await db.order.findUnique({
    where: { channel_externalOrderId: { channel, externalOrderId: r.externalOrderId } },
    include: {
      items: {
        include: {
          variation: true,
          // ordered, so ties in pickUnitsToRefund always resolve to the lowest unit (deterministic)
          units: { include: { issuedProviderOrder: true, refundItems: { where: { activeUnitId: { not: null } } } }, orderBy: { unitIndex: 'asc' } },
        },
        orderBy: { lineNo: 'asc' },
      },
    },
  });
  if (!order) throw new AppError(409, 'ORDER_NOT_SYNCED', `order ${r.externalOrderId} not received yet`);

  const result = await db.$transaction(async (tx) => {
    let refund = await tx.refund.findUnique({ where: { channel_externalRefundId: { channel, externalRefundId: r.externalRefundId } } });
    if (!refund) {
      const picked: Array<{ unitId: string; price: Decimal; providerStatus: string | null }> = [];
      for (const it of r.items) {
        const lines = order.items.filter((oi) => oi.variation?.sellerSku === it.sellerSku);
        const units = lines.flatMap((l) => l.units.map((u) => ({ u, price: l.unitPriceMyr })));
        let ids: string[];
        if (it.externalOrderItemIds.length > 0) {
          ids = units.filter((x) => x.u.externalOrderItemId && it.externalOrderItemIds.includes(x.u.externalOrderItemId)).map((x) => x.u.id);
        } else {
          ids = pickUnitsToRefund(
            units.map((x) => ({
              id: x.u.id,
              status: x.u.status,
              providerStatus: x.u.issuedProviderOrder?.esimStatus ?? null,
              inActiveRefund: x.u.refundItems.length > 0 || picked.some((p) => p.unitId === x.u.id),
            })),
            it.quantity,
          );
        }
        for (const id of ids) {
          const x = units.find((y) => y.u.id === id)!;
          picked.push({ unitId: id, price: x.price, providerStatus: x.u.issuedProviderOrder?.esimStatus ?? null });
        }
      }
      const amounts = allocate(r.refundAmountMyr, picked.map((p) => p.price));
      refund = await createRefund(tx, {
        orderId: order.id,
        channel,
        source: SOURCE_FOR[channel][r.kind],
        externalRefundId: r.externalRefundId,
        reason: r.reason,
        raw: r,
        items: picked.map((p, i) => ({
          unitId: p.unitId,
          buyerAmountMyr: amounts[i]!,
          providerStatusAtRefund: p.providerStatus,
          usageAtRefund: (p.providerStatus ?? 'NOTACTIVE') === 'NOTACTIVE' ? 'UNUSED' : 'PARTIALLY_USED',
        })),
      });
    } else if (r.state === 'REQUESTED' || r.state === 'ACCEPTED') {
      refund = await applyPlatformUpdate(tx, refund.id, r);
    }

    if (refund.status === 'REQUESTED' && r.state === 'ACCEPTED') {
      await approveInTx(tx, refund.id, `${channel.toLowerCase()}-platform`);
    } else if (refund.status === 'REQUESTED' && (r.state === 'REJECTED' || r.state === 'CANCELLED')) {
      await tx.refundItem.updateMany({ where: { refundId: refund.id }, data: { activeUnitId: null } });
      await tx.refund.update({ where: { id: refund.id }, data: { status: 'REJECTED', decidedAt: new Date(), reason: `${r.state.toLowerCase()} on ${channel}` } });
    }
    return tx.refund.findUniqueOrThrow({ where: { id: refund.id }, include: { items: true } });
  }, { timeout: 20_000 });
  if (result.status === 'APPROVED' || result.status === 'COMPLETED') await terminateRefunded(deps, result.id);
  return result;
}

/**
 * The platform's view of a refund can change until it is decided: it may refuse some of the eSIMs, or
 * settle on another amount. While our refund is still REQUESTED, follow it: eSIMs no longer in the
 * refund are released (they keep working) and the platform's latest amount is split over the rest.
 */
async function applyPlatformUpdate(tx: Tx, refundId: string, r: ChannelRefund) {
  await lockRefund(tx, refundId);
  const refund = await tx.refund.findUniqueOrThrow({
    where: { id: refundId },
    include: { items: { include: { esimUnit: { include: { orderItem: true } } }, orderBy: { id: 'asc' } } },
  });
  if (refund.status !== 'REQUESTED') return refund; // already decided: a replay changes nothing

  // Lazada names the exact eSIMs; Shopee only gives a quantity, so the eSIMs picked at first are kept
  const named = new Set(r.items.flatMap((i) => i.externalOrderItemIds));
  const kept = refund.items.filter((i) => named.size === 0 || named.has(i.esimUnit.externalOrderItemId ?? ''));
  if (kept.length === 0) throw unprocessable('REFUND_ITEMS_MISMATCH', `refund ${r.externalRefundId} no longer matches any of its eSIMs`);
  await tx.refundItem.deleteMany({ where: { refundId, id: { notIn: kept.map((i) => i.id) } } });

  const amounts = allocate(r.refundAmountMyr, kept.map((i) => i.esimUnit.orderItem.unitPriceMyr));
  for (const [n, item] of kept.entries()) {
    await tx.refundItem.update({ where: { id: item.id }, data: { buyerAmountMyr: amounts[n]! } });
  }
  return tx.refund.update({
    where: { id: refundId },
    data: { buyerRefundMyr: money(r.refundAmountMyr), rawJson: r as unknown as Prisma.InputJsonValue },
  });
}

/**
 * The marketplace cancelled an order after some eSIMs were already bought: the platform refunds the
 * buyer in full, so every remaining eSIM is refunded and revoked (runs inside the intake transaction).
 */
export async function refundCancelledOrderInTx(tx: Tx, orderId: string) {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: { include: { units: { include: { refundItems: { where: { activeUnitId: { not: null } } } } } } }, refunds: true },
  });
  if (order.channel === 'WEBSITE') return;
  const externalRefundId = `cancel:${order.externalOrderId}`;
  if (order.refunds.some((r) => r.externalRefundId === externalRefundId)) return;
  const units = order.items.flatMap((i) =>
    i.units
      .filter((u) => u.status !== 'REFUNDED' && u.status !== 'CANCELLED' && u.refundItems.length === 0)
      .map((u) => ({ id: u.id, price: i.unitPriceMyr })),
  );
  if (units.length === 0) return;
  const alreadyRefunded = sum(order.refunds.filter((r) => r.status === 'APPROVED' || r.status === 'COMPLETED').map((r) => r.buyerRefundMyr));
  const remaining = Decimal.max(0, order.totalPaidMyr.minus(alreadyRefunded));
  const amounts = allocate(remaining, units.map((u) => u.price));
  const refund = await createRefund(tx, {
    orderId,
    channel: order.channel,
    source: order.channel === 'SHOPEE' ? 'SHOPEE_CANCEL' : 'LAZADA_REVERSE',
    externalRefundId,
    reason: 'order cancelled on the marketplace',
    items: units.map((u, i) => ({ unitId: u.id, buyerAmountMyr: amounts[i]! })),
  });
  await approveInTx(tx, refund.id, `${order.channel.toLowerCase()}-platform`);
}
