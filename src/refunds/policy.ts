import { Decimal, dec, money, type DecimalLike } from '../lib/money.js';

export interface RefundPolicyInput {
  /** What the buyer paid for this one eSIM (MYR). */
  unitPaidMyr: DecimalLike;
  productType: 'DAILY_PACK' | 'DATA_PACK';
  usageDays: number;
  unitStatus: 'PENDING' | 'PURCHASING' | 'ISSUED' | 'DELIVERED' | 'FAILED' | 'CANCELLED' | 'REFUNDED';
  /** Provider orderStatus: NOTACTIVE / ACTIVATED / INUSE / USED / EXPIRED / ... (null = unknown) */
  providerStatus: string | null;
  /** Days since activation (from activatedStartTime), null when unknown. */
  daysUsed: number | null;
  /** Data plans: share of the allowance already used, 0..1, null when the card cannot report it. */
  dataUsedFraction: number | null;
}

export type UsageClass = 'UNUSED' | 'PARTIALLY_USED' | 'UNKNOWN';

export interface RefundSuggestion {
  amountMyr: Decimal;
  usage: UsageClass;
  rule: string;
  /** true when the system cannot judge usage: an admin must decide the amount. */
  needsAdminReview: boolean;
}

/**
 * Website refund policy (marketplaces decide the buyer amount themselves). The admin can always
 * override the suggested amount.
 *  - never delivered / never activated            -> 100 %
 *  - in use: day pass  -> share of days left
 *            data plan -> the smaller of days left and data left
 *  - used up / expired / terminated                -> 0 %
 *  - in use but no usage information               -> 0 %, flagged for admin review
 */
export function suggestBuyerRefund(input: RefundPolicyInput): RefundSuggestion {
  const paid = money(input.unitPaidMyr);
  const full = (rule: string): RefundSuggestion => ({ amountMyr: paid, usage: 'UNUSED', rule, needsAdminReview: false });

  if (input.unitStatus === 'REFUNDED' || input.unitStatus === 'CANCELLED') {
    throw new Error(`unit is already ${input.unitStatus.toLowerCase()}`);
  }
  if (input.unitStatus !== 'DELIVERED' && input.unitStatus !== 'ISSUED') {
    return full('eSIM was never issued to the buyer');
  }
  const status = input.providerStatus ?? 'NOTACTIVE';
  if (status === 'NOTACTIVE' || status === 'ABANDON') return full('eSIM not activated');
  if (status === 'USED' || status === 'EXPIRED' || status === 'TERMINATION') {
    return { amountMyr: new Decimal(0), usage: 'PARTIALLY_USED', rule: `eSIM ${status.toLowerCase()}: nothing left to refund`, needsAdminReview: false };
  }

  // ACTIVATED / INUSE
  if (input.daysUsed === null) {
    return { amountMyr: new Decimal(0), usage: 'UNKNOWN', rule: 'in use, activation date unknown', needsAdminReview: true };
  }
  const daysLeft = Math.max(0, input.usageDays - Math.ceil(input.daysUsed));
  let fraction = daysLeft / input.usageDays;
  let rule = `${daysLeft} of ${input.usageDays} days left`;
  if (input.productType === 'DATA_PACK') {
    if (input.dataUsedFraction === null) {
      return { amountMyr: new Decimal(0), usage: 'UNKNOWN', rule: 'data plan in use, usage not reported', needsAdminReview: true };
    }
    const dataLeft = Math.max(0, 1 - input.dataUsedFraction);
    if (dataLeft < fraction) {
      fraction = dataLeft;
      rule = `${Math.round(dataLeft * 100)}% of data left`;
    }
  }
  return {
    amountMyr: paid.times(dec(fraction.toFixed(6))).toDecimalPlaces(2, Decimal.ROUND_DOWN),
    usage: 'PARTIALLY_USED',
    rule,
    needsAdminReview: false,
  };
}

export interface PickableUnit {
  id: string;
  status: string;
  providerStatus: string | null;
  inActiveRefund: boolean;
}

/**
 * Shopee reports a refund as (item, quantity), not as specific eSIMs. Which units to refund:
 * the ones the buyer is least likely to be using: not delivered first, then delivered but not
 * activated, then the rest. Units already refunded or in another refund are never picked.
 */
export function pickUnitsToRefund(units: PickableUnit[], quantity: number): string[] {
  const rank = (u: PickableUnit) => {
    if (u.status === 'PENDING' || u.status === 'PURCHASING' || u.status === 'FAILED') return 0;
    if (u.status === 'ISSUED') return 1;
    if (u.status === 'DELIVERED' && (u.providerStatus ?? 'NOTACTIVE') === 'NOTACTIVE') return 2;
    return 3;
  };
  const eligible = units
    .filter((u) => !u.inActiveRefund && u.status !== 'REFUNDED' && u.status !== 'CANCELLED')
    .map((u, i) => ({ u, i }))
    .sort((a, b) => rank(a.u) - rank(b.u) || a.i - b.i);
  if (eligible.length < quantity) throw new Error(`only ${eligible.length} refundable eSIMs, ${quantity} requested`);
  return eligible.slice(0, quantity).map((x) => x.u.id);
}
