import type { ScheduleRule, SessionIdentity, Weekday } from './types.ts';

export interface ScheduleValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

export interface LocalWallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: Weekday;
  readonly hour: number;
  readonly minute: number;
  readonly dateKey: string; // YYYY-MM-DD
  readonly minutesOfDay: number;
}

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const WEEKDAY_MAP: Record<string, Weekday> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

export function isValidTimezone(timezone: string): boolean {
  if (!timezone || typeof timezone !== 'string') return false;
  try {
    getFormatter(timezone);
    return true;
  } catch {
    return false;
  }
}

export function parseTimeMinutes(value: string): number | null {
  const match = TIME_PATTERN.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour * 60 + minute;
}

function isValidCalendarDate(dateStr: string): boolean {
  if (!DATE_PATTERN.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (y === undefined || m === undefined || d === undefined) return false;
  const check = new Date(Date.UTC(y, m - 1, d));
  return (
    check.getUTCFullYear() === y &&
    check.getUTCMonth() + 1 === m &&
    check.getUTCDate() === d
  );
}

export function validateScheduleRule(rule: ScheduleRule): ScheduleValidationResult {
  const errors: string[] = [];

  if (!rule.id.trim()) errors.push('missing_id');
  if (!isValidTimezone(rule.timezone)) errors.push('invalid_timezone');

  const hasWeekdays = Array.isArray(rule.weekdays) && rule.weekdays.length > 0;
  const hasDates = Array.isArray(rule.specificDates) && rule.specificDates.length > 0;
  if (!hasWeekdays && !hasDates) {
    errors.push('missing_weekdays_or_dates');
  }

  if (rule.weekdays) {
    for (const wd of rule.weekdays) {
      if (!Number.isInteger(wd) || wd < 0 || wd > 6) {
        errors.push(`invalid_weekday:${String(wd)}`);
      }
    }
  }

  if (rule.specificDates) {
    for (const d of rule.specificDates) {
      if (!isValidCalendarDate(d)) {
        errors.push(`invalid_date:${d}`);
      }
    }
  }

  if (!rule.allDay) {
    if (!rule.startTime || !rule.endTime) {
      errors.push('missing_start_or_end_time');
    } else {
      const start = parseTimeMinutes(rule.startTime);
      const end = parseTimeMinutes(rule.endTime);
      if (start === null) errors.push('invalid_start_time');
      if (end === null) errors.push('invalid_end_time');
      if (start !== null && end !== null && start === end) {
        errors.push('ambiguous_equal_start_and_end_use_allDay');
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function decomposeWallClock(epochMs: number, timezone: string): LocalWallClock {
  const parts = getFormatter(timezone).formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let weekday: Weekday = 0;
  let hour = 0;
  let minute = 0;

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'weekday': {
        const mapped = WEEKDAY_MAP[part.value];
        if (mapped !== undefined) weekday = mapped;
        break;
      }
      case 'hour':
        // Some runtimes format midnight as '24' even with h23
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
    }
  }

  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return {
    year,
    month,
    day,
    weekday,
    hour,
    minute,
    dateKey: `${year}-${mm}-${dd}`,
    minutesOfDay: hour * 60 + minute,
  };
}

function previousDateKey(year: number, month: number, day: number): string {
  const prev = new Date(Date.UTC(year, month - 1, day - 1));
  const y = prev.getUTCFullYear();
  const m = String(prev.getUTCMonth() + 1).padStart(2, '0');
  const d = String(prev.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function previousWeekday(weekday: Weekday): Weekday {
  return ((weekday + 6) % 7) as Weekday;
}

export function ruleMatchesTarget(
  rule: ScheduleRule,
  identity: Pick<SessionIdentity, 'provider' | 'harness'>,
): boolean {
  const hasProviderFilter =
    Array.isArray(rule.targetProviders) && rule.targetProviders.length > 0;
  const hasHarnessFilter =
    Array.isArray(rule.targetHarnesses) && rule.targetHarnesses.length > 0;

  if (!hasProviderFilter && !hasHarnessFilter) {
    return true;
  }

  const providerMatch =
    !hasProviderFilter ||
    rule.targetProviders!.includes('*') ||
    rule.targetProviders!.includes(identity.provider);

  const harnessMatch =
    !hasHarnessFilter ||
    rule.targetHarnesses!.includes('*') ||
    rule.targetHarnesses!.includes(identity.harness);

  return providerMatch && harnessMatch;
}

function matchesDaySelector(rule: ScheduleRule, weekday: Weekday, dateKey: string): boolean {
  if (rule.specificDates && rule.specificDates.length > 0) {
    return rule.specificDates.includes(dateKey);
  }
  if (rule.weekdays && rule.weekdays.length > 0) {
    return rule.weekdays.includes(weekday);
  }
  return false;
}

/**
 * Evaluates whether a single schedule rule is active (blocking) at `now`.
 * Half-open interval: [startTime, endTime).
 * Overnight spans (startTime > endTime) are anchored to the start weekday/date.
 */
export function isScheduleRuleActive(rule: ScheduleRule, now: number): boolean {
  if (!rule.enabled) return false;
  const validation = validateScheduleRule(rule);
  if (!validation.valid) return false;

  const clock = decomposeWallClock(now, rule.timezone);

  if (rule.allDay) {
    return matchesDaySelector(rule, clock.weekday, clock.dateKey);
  }

  const startMin = parseTimeMinutes(rule.startTime!)!;
  const endMin = parseTimeMinutes(rule.endTime!)!;

  if (startMin < endMin) {
    // Same-day window: [startMin, endMin)
    return (
      matchesDaySelector(rule, clock.weekday, clock.dateKey) &&
      clock.minutesOfDay >= startMin &&
      clock.minutesOfDay < endMin
    );
  }

  // Overnight window (startMin > endMin):
  // Part A: today >= startMin AND today matches selector
  if (clock.minutesOfDay >= startMin && matchesDaySelector(rule, clock.weekday, clock.dateKey)) {
    return true;
  }
  // Part B: today < endMin AND yesterday matches selector
  if (clock.minutesOfDay < endMin) {
    const prevWd = previousWeekday(clock.weekday);
    const prevDate = previousDateKey(clock.year, clock.month, clock.day);
    return matchesDaySelector(rule, prevWd, prevDate);
  }

  return false;
}

export function evaluateSchedules(
  rules: readonly ScheduleRule[],
  identity: Pick<SessionIdentity, 'provider' | 'harness'>,
  now: number,
): readonly ScheduleRule[] {
  return rules.filter(
    (rule) => ruleMatchesTarget(rule, identity) && isScheduleRuleActive(rule, now),
  );
}

/**
 * Finds the next minute-aligned state transition within `horizonHours` (default 168h = 7 days)
 * for display in the status bar. Uses minute stepping only up to the first transition.
 */
export function findNextScheduleTransition(
  rules: readonly ScheduleRule[],
  identity: Pick<SessionIdentity, 'provider' | 'harness'>,
  now: number,
  horizonHours = 168,
): number | null {
  const applicable = rules.filter(
    (r) => r.enabled && ruleMatchesTarget(r, identity) && validateScheduleRule(r).valid,
  );
  if (applicable.length === 0) return null;

  const initialBlocked = applicable.some((r) => isScheduleRuleActive(r, now));
  const startMinuteMs = Math.floor(now / 60_000) * 60_000 + 60_000;
  const maxSteps = horizonHours * 60;

  for (let i = 0; i < maxSteps; i++) {
    const candidate = startMinuteMs + i * 60_000;
    const blocked = applicable.some((r) => isScheduleRuleActive(r, candidate));
    if (blocked !== initialBlocked) {
      return candidate;
    }
  }
  return null;
}
