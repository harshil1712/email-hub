/** Deterministic fixed-window rate-limit helpers shared by Agent-local guards. */

export function fixedWindowStart(nowEpoch: number, windowSeconds: number): number {
  if (!Number.isFinite(nowEpoch) || !Number.isInteger(windowSeconds) || windowSeconds <= 0) {
    throw new Error("Invalid rate-limit window");
  }
  return Math.floor(nowEpoch / windowSeconds) * windowSeconds;
}

export function rateLimitAllows(currentCount: number, limit: number): boolean {
  return Number.isInteger(currentCount) && currentCount >= 0 && Number.isInteger(limit) && limit > 0
    ? currentCount < limit
    : false;
}
