import { Prisma } from '@prisma/client';

/** decimal.js via Prisma: exact decimal arithmetic for every money value. Never use JS floats for money. */
export const Decimal = Prisma.Decimal;
export type Decimal = Prisma.Decimal;
export type DecimalLike = Prisma.Decimal | string | number;

export function dec(v: DecimalLike): Decimal {
  // String(number) first: new Decimal(5.24) would carry float noise from some sources.
  return v instanceof Decimal ? v : new Decimal(typeof v === 'number' ? String(v) : v);
}

/** Round half-up to 2 decimal places (sen). */
export function money(v: DecimalLike): Decimal {
  return dec(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

export function sum(values: DecimalLike[]): Decimal {
  return values.reduce<Decimal>((acc, v) => acc.plus(dec(v)), new Decimal(0));
}

/** Integer sen, handy for comparisons in pure algorithms. */
export function toSen(v: DecimalLike): number {
  return money(v).times(100).toNumber();
}

export function fromSen(sen: number): Decimal {
  return new Decimal(sen).dividedBy(100);
}

/** Split `total` into `parts` amounts that add up exactly; the remainder goes to the last part. */
export function splitEvenly(total: DecimalLike, parts: number): Decimal[] {
  if (!Number.isInteger(parts) || parts < 1) throw new Error('parts must be a positive integer');
  const t = money(total);
  const each = t.dividedBy(parts).toDecimalPlaces(2, Decimal.ROUND_DOWN);
  const out = Array.from({ length: parts }, () => each);
  out[parts - 1] = t.minus(each.times(parts - 1));
  return out;
}
