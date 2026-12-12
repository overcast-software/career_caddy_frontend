import { module, test } from 'qunit';
import {
  formatInstant,
  formatCalendarDate,
  toCalendarString,
  LOCAL_TZ,
  instantFromCalendarDate,
} from 'career-caddy-frontend/utils/tz';

module('Unit | Utility | tz', function () {
  test('LOCAL_TZ is America/Los_Angeles', function (assert) {
    assert.strictEqual(LOCAL_TZ, 'America/Los_Angeles');
  });

  test('formatCalendarDate passes through calendar string without Date', function (assert) {
    // Regardless of browser TZ, a calendar date keeps its day.
    assert.strictEqual(
      formatCalendarDate('2024-01-15', 'MMM D, YYYY'),
      'Jan 15, 2024',
    );
    assert.strictEqual(formatCalendarDate('2024-06-30', 'MM.YYYY'), '06.2024');
  });

  test('formatCalendarDate returns empty on falsy / malformed', function (assert) {
    assert.strictEqual(formatCalendarDate(null), '');
    assert.strictEqual(formatCalendarDate(''), '');
    assert.strictEqual(formatCalendarDate('not-a-date'), '');
  });

  test('formatInstant renders a UTC instant in PST', function (assert) {
    // 2024-04-21 07:00 UTC = 2024-04-21 00:00 PDT (still Apr 21).
    assert.strictEqual(
      formatInstant('2024-04-21T07:00:00Z', 'MMM D, YYYY'),
      'Apr 21, 2024',
    );
    // 2024-04-21 06:00 UTC = 2024-04-20 23:00 PDT (previous day in PST).
    assert.strictEqual(
      formatInstant('2024-04-21T06:00:00Z', 'MMM D, YYYY'),
      'Apr 20, 2024',
    );
  });

  test('formatInstant handles Date objects and falsy values', function (assert) {
    assert.strictEqual(formatInstant(null), '');
    assert.strictEqual(formatInstant(undefined), '');
    assert.strictEqual(formatInstant(''), '');
    const d = new Date('2024-04-21T07:00:00Z');
    assert.strictEqual(formatInstant(d, 'YYYY-MM-DD'), '2024-04-21');
  });

  test('toCalendarString slices strings and reads local date from Date objects', function (assert) {
    assert.strictEqual(toCalendarString('2024-01-15'), '2024-01-15');
    assert.strictEqual(toCalendarString('2024-01-15T00:00:00Z'), '2024-01-15');
    assert.strictEqual(toCalendarString(null), '');
    assert.strictEqual(toCalendarString(''), '');
    // Local-midnight Date — uses local date parts (no UTC shift).
    const d = new Date(2024, 0, 15); // Jan 15 local
    assert.strictEqual(toCalendarString(d), '2024-01-15');
  });
  // ── Calendar day -> instant (CC-297) ──────────────────────────────────────
  //
  // These must hold whatever zone the suite runs in, which is the whole
  // point: the browser's zone must not influence the stored value.

  test('instantFromCalendarDate lands on that day in LOCAL_TZ', function (assert) {
    const d = instantFromCalendarDate('2026-01-15');
    assert.strictEqual(
      formatInstant(d, 'YYYY-MM-DD'),
      '2026-01-15',
      'reads back as the day that was picked',
    );
  });

  test('instantFromCalendarDate survives a save/reopen/save cycle', function (assert) {
    // The compounding day-walk: picking a day, rendering it into the
    // input, and saving that reading again must be a fixed point.
    let picked = '2026-01-15';
    for (let i = 0; i < 5; i++) {
      const stored = instantFromCalendarDate(picked);
      picked = formatInstant(stored, 'YYYY-MM-DD');
    }
    assert.strictEqual(picked, '2026-01-15', 'five cycles did not drift');
  });

  test('instantFromCalendarDate holds across a DST boundary', function (assert) {
    // LOCAL_TZ springs forward on 2026-03-08 and falls back 2026-11-01.
    for (const day of [
      '2026-03-07',
      '2026-03-08',
      '2026-03-09',
      '2026-10-31',
      '2026-11-01',
      '2026-11-02',
    ]) {
      assert.strictEqual(
        formatInstant(instantFromCalendarDate(day), 'YYYY-MM-DD'),
        day,
        `${day} round-trips`,
      );
    }
  });

  test('instantFromCalendarDate returns null for empty input', function (assert) {
    assert.strictEqual(instantFromCalendarDate(''), null, 'empty string');
    assert.strictEqual(instantFromCalendarDate(null), null, 'null');
    assert.strictEqual(instantFromCalendarDate(undefined), null, 'undefined');
  });

  test('instantFromCalendarDate is not midnight UTC', function (assert) {
    // Guards the regression directly. valueAsDate produced exactly this,
    // and west of UTC it reads back as the previous day.
    const d = instantFromCalendarDate('2026-01-15');
    assert.notStrictEqual(
      d.toISOString(),
      '2026-01-15T00:00:00.000Z',
      'offset from UTC midnight by the LOCAL_TZ offset',
    );
    assert.strictEqual(
      d.toISOString().slice(0, 10),
      '2026-01-15',
      'still the same calendar day in UTC, so UTC readers agree too',
    );
  });
});
