/** Injectable clock so tests can control time (lock expiry, reconcile thresholds). */
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };
