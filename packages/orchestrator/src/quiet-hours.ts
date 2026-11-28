/**
 * Quiet-hours helper for owner-facing escalation notices (`U-083`):
 * Default quiet window is `00:00–09:00` in `Asia/Shanghai` (UTC+8).
 * Any owner escalation firing inside quiet hours is deferred cleanly until the next `09:00`
 * in the configured timezone, and released on the first watchdog tick at or after `09:00`.
 */
export interface QuietHoursConfig {
  readonly startHour: number; // inclusive, default 0
  readonly endHour: number; // exclusive, default 9
  readonly timezone: string; // default 'Asia/Shanghai'
}

export const DEFAULT_QUIET_HOURS: QuietHoursConfig = {
  startHour: 0,
  endHour: 9,
  timezone: 'Asia/Shanghai',
};

function getLocalClockParts(
  nowMs: number,
  timezone: string,
): { readonly hour: number; readonly minute: number; readonly second: number; readonly dayKey: string } {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(new Date(nowMs));
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '00';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const second = Number(get('second'));
  const dayKey = `${get('year')}-${get('month')}-${get('day')}`;
  return { hour, minute, second, dayKey };
}

export function getLocalDayKey(nowMs: number, timezone = 'Asia/Shanghai'): string {
  return getLocalClockParts(nowMs, timezone).dayKey;
}

export function isInQuietHours(
  nowMs: number,
  config: QuietHoursConfig = DEFAULT_QUIET_HOURS,
): boolean {
  const { hour } = getLocalClockParts(nowMs, config.timezone);
  if (config.startHour < config.endHour) {
    return hour >= config.startHour && hour < config.endHour;
  }
  return hour >= config.startHour || hour < config.endHour;
}

/**
 * Computes the UTC epoch millisecond of the next quiet-hours release time (`endHour:00:00` in `timezone`).
 * If `nowMs` is not in quiet hours, returns `nowMs`.
 */
export function nextQuietHoursReleaseAt(
  nowMs: number,
  config: QuietHoursConfig = DEFAULT_QUIET_HOURS,
): number {
  if (!isInQuietHours(nowMs, config)) {
    return nowMs;
  }
  const { hour, minute, second } = getLocalClockParts(nowMs, config.timezone);
  const currentSecInDay = hour * 3600 + minute * 60 + second;
  const targetSecInDay = config.endHour * 3600;
  let deltaSec = targetSecInDay - currentSecInDay;
  if (deltaSec <= 0) {
    deltaSec += 24 * 3600;
  }
  return nowMs + deltaSec * 1000;
}

/**
 * Computes relative duration in ms from `nowMs` until next-day `10:00` in `timezone`
 * (for `U-083` 30m / 2h / next-day-10:00 obligation escalation ladder).
 */
export function msUntilNextDayTenAm(nowMs: number, timezone = 'Asia/Shanghai'): number {
  const { hour, minute, second } = getLocalClockParts(nowMs, timezone);
  const secsSinceMidnight = hour * 3600 + minute * 60 + second;
  const secsUntilNextMidnight = 24 * 3600 - secsSinceMidnight;
  return (secsUntilNextMidnight + 10 * 3600) * 1000;
}
