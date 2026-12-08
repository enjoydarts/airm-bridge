import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTime } from '../apps/web/src/lib/time-format.ts';

test('an assigned zone sets both the local time and calendar day', () => {
  const iso = '2026-12-07T16:05:00Z';
  const timestamp = Date.parse(iso) / 1000;
  const tokyo = formatTime(iso, 'en', 'Asia/Tokyo');
  assert.match(tokyo, /Dec 8, 2026.*1:05\s+AM.*GMT\+9/u);
  assert.equal(formatTime(timestamp, 'en', 'Asia/Tokyo'), tokyo);
  assert.match(formatTime(timestamp, 'ja', 'Asia/Tokyo'), /2026年12月8日.*1:05/u);
});

test('IANA daylight saving rules apply and missing assignments use UTC', () => {
  const summer = '2026-07-07T00:00:00Z';
  const winter = '2026-01-07T00:00:00Z';
  assert.match(formatTime(summer, 'en', 'America/New_York'), /8:00\s+PM.*EDT/u);
  assert.match(formatTime(winter, 'en', 'America/New_York'), /7:00\s+PM.*EST/u);
  const utc = formatTime(summer, 'en');
  assert.match(utc, /12:00\s+AM.*UTC/u);
  assert.equal(formatTime(summer, 'en', 'Invalid/Zone'), utc);
  assert.equal(formatTime('invalid timestamp', 'en', 'Asia/Tokyo'), null);
  assert.equal(formatTime(null, 'en'), null);
});
