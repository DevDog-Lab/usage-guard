import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateSchedules,
  findNextScheduleTransition,
  isScheduleRuleActive,
  validateScheduleRule,
} from '../src/core/schedule.ts';
import type { ScheduleRule } from '../src/core/types.ts';

const tokyoWeekdayRule: ScheduleRule = {
  id: 'glm-peak',
  name: 'GLM Weekday 15:00-19:00 JST',
  enabled: true,
  targetProviders: ['zai-glm'],
  timezone: 'Asia/Tokyo',
  weekdays: [1, 2, 3, 4, 5], // Mon-Fri
  startTime: '15:00',
  endTime: '19:00',
};

describe('ScheduleEngine', () => {
  it('enforces [start, end) half-open interval in Asia/Tokyo', () => {
    // 2026-12-07 is Monday
    const mon1459 = Date.parse('2026-12-07T14:59:00+09:00');
    const mon1500 = Date.parse('2026-12-07T15:00:00+09:00');
    const mon1700 = Date.parse('2026-12-07T17:00:00+09:00');
    const mon1859 = Date.parse('2026-12-07T18:59:00+09:00');
    const mon1900 = Date.parse('2026-12-07T19:00:00+09:00');

    assert.equal(isScheduleRuleActive(tokyoWeekdayRule, mon1459), false);
    assert.equal(isScheduleRuleActive(tokyoWeekdayRule, mon1500), true);
    assert.equal(isScheduleRuleActive(tokyoWeekdayRule, mon1700), true);
    assert.equal(isScheduleRuleActive(tokyoWeekdayRule, mon1859), true);
    assert.equal(isScheduleRuleActive(tokyoWeekdayRule, mon1900), false);
  });

  it('anchors overnight windows to the start weekday (Fri 22:00 - Sat 06:00)', () => {
    const overnightRule: ScheduleRule = {
      id: 'fri-night',
      name: 'Friday Overnight',
      enabled: true,
      timezone: 'Asia/Tokyo',
      weekdays: [5], // Friday
      startTime: '22:00',
      endTime: '06:00',
    };

    // 2026-12-04 is Friday, 2026-12-05 is Saturday
    assert.equal(isScheduleRuleActive(overnightRule, Date.parse('2026-12-04T21:59:00+09:00')), false);
    assert.equal(isScheduleRuleActive(overnightRule, Date.parse('2026-12-04T22:00:00+09:00')), true);
    assert.equal(isScheduleRuleActive(overnightRule, Date.parse('2026-12-05T03:30:00+09:00')), true);
    assert.equal(isScheduleRuleActive(overnightRule, Date.parse('2026-12-05T05:59:00+09:00')), true);
    assert.equal(isScheduleRuleActive(overnightRule, Date.parse('2026-12-05T06:00:00+09:00')), false);
    // Saturday night 22:00 must NOT trigger since rule is anchored to Friday
    assert.equal(isScheduleRuleActive(overnightRule, Date.parse('2026-12-05T22:30:00+09:00')), false);
  });

  it('rejects ambiguous start === end and supports explicit allDay', () => {
    const ambiguous: ScheduleRule = {
      id: 'bad',
      name: 'Ambiguous',
      enabled: true,
      timezone: 'Asia/Tokyo',
      weekdays: [1],
      startTime: '09:00',
      endTime: '09:00',
    };
    const res = validateScheduleRule(ambiguous);
    assert.equal(res.valid, false);
    assert.ok(res.errors.includes('ambiguous_equal_start_and_end_use_allDay'));

    const allDayRule: ScheduleRule = {
      id: 'holiday',
      name: 'Specific Holiday',
      enabled: true,
      timezone: 'Asia/Tokyo',
      specificDates: ['2026-12-25'],
      allDay: true,
    };
    assert.equal(validateScheduleRule(allDayRule).valid, true);
    assert.equal(isScheduleRuleActive(allDayRule, Date.parse('2026-12-25T00:00:00+09:00')), true);
    assert.equal(isScheduleRuleActive(allDayRule, Date.parse('2026-12-25T23:59:00+09:00')), true);
    assert.equal(isScheduleRuleActive(allDayRule, Date.parse('2026-12-26T00:00:00+09:00')), false);
  });

  it('handles DST transitions in America/New_York', () => {
    const nyRule: ScheduleRule = {
      id: 'ny-morning',
      name: 'NY 01:00-04:00',
      enabled: true,
      timezone: 'America/New_York',
      weekdays: [0], // Sunday
      startTime: '01:00',
      endTime: '04:00',
    };
    // 2026-03-08 is US DST spring-forward Sunday (02:00 -> 03:00 EDT)
    assert.equal(isScheduleRuleActive(nyRule, Date.parse('2026-03-08T01:30:00-05:00')), true);
    assert.equal(isScheduleRuleActive(nyRule, Date.parse('2026-03-08T03:30:00-04:00')), true);
    assert.equal(isScheduleRuleActive(nyRule, Date.parse('2026-03-08T04:00:00-04:00')), false);
  });

  it('filters by provider/harness and computes next transition timestamp', () => {
    const mon1450 = Date.parse('2026-12-07T14:50:00+09:00');
    const glmTarget = { provider: 'zai-glm', harness: 'claude' };
    const anthropicTarget = { provider: 'anthropic', harness: 'claude' };

    assert.equal(evaluateSchedules([tokyoWeekdayRule], anthropicTarget, Date.parse('2026-12-07T16:00:00+09:00')).length, 0);
    assert.equal(evaluateSchedules([tokyoWeekdayRule], glmTarget, Date.parse('2026-12-07T16:00:00+09:00')).length, 1);

    const next = findNextScheduleTransition([tokyoWeekdayRule], glmTarget, mon1450, 24);
    assert.equal(next, Date.parse('2026-12-07T15:00:00+09:00'));
  });
});
