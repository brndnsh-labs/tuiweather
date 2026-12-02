export const REFRESH_LOOP_MARGIN_MS = 30_000;
export const MIN_REFRESH_LOOP_PERIOD_MS = 60_000 + REFRESH_LOOP_MARGIN_MS;

/**
 * Cache freshness is compared inclusively at `refresh_minutes`
 * (`age <= TTL` is a hit), so a loop scheduled at or below the TTL gets served
 * its own cache entry on alternating ticks. The period therefore sits strictly
 * above the TTL, by `REFRESH_LOOP_MARGIN_MS`, so every tick refetches.
 */
export function refreshLoopPeriodMs(refreshMinutes: number): number {
  return Math.max(MIN_REFRESH_LOOP_PERIOD_MS, refreshMinutes * 60_000 + REFRESH_LOOP_MARGIN_MS);
}
