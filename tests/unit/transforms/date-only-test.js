import { module, test } from 'qunit';
import { setupTest } from 'career-caddy-frontend/tests/helpers';

// The date-only transform backs every DateField-sourced attribute:
// job-post postedDate / extractionDate (CC-295) and experience,
// project, education, certification dates (CC-296). Eight attributes
// rest on it, so it gets its own coverage.
//
// The contract is narrow and the whole point is what it REFUSES to do:
// never construct a Date from a calendar string. "2026-01-15" wrapped
// in a Date lands at UTC midnight, and reading that back under the PST
// policy in utils/tz.js returns Jan 14 — which is how a save, reopen,
// save cycle used to walk a date backwards one day at a time.
module('Unit | Transform | date-only', function (hooks) {
  setupTest(hooks);

  function subject(owner) {
    return owner.lookup('transform:date-only');
  }

  test('deserialize passes a calendar string straight through', function (assert) {
    const t = subject(this.owner);
    assert.strictEqual(t.deserialize('2026-01-15'), '2026-01-15');
  });

  test('deserialize truncates a datetime to its calendar date', function (assert) {
    // The api should send a bare date for a DateField, but a serializer
    // change upstream must not silently shift the day.
    const t = subject(this.owner);
    assert.strictEqual(t.deserialize('2026-01-15T00:00:00Z'), '2026-01-15');
  });

  test('serialize passes a calendar string straight through', function (assert) {
    const t = subject(this.owner);
    assert.strictEqual(t.serialize('2026-01-15'), '2026-01-15');
  });

  test('round trip is stable across repeated saves', function (assert) {
    // The compounding-drift regression: each cycle must be a fixed point.
    const t = subject(this.owner);
    let v = '2026-01-15';
    for (let i = 0; i < 5; i++) {
      v = t.deserialize(t.serialize(v));
    }
    assert.strictEqual(v, '2026-01-15', 'five save/load cycles did not drift');
  });

  test('empty values become null, not today', function (assert) {
    const t = subject(this.owner);
    assert.strictEqual(t.deserialize(null), null, 'null in, null out');
    assert.strictEqual(t.deserialize(''), null, 'empty string in, null out');
    assert.strictEqual(t.serialize(null), null, 'null serializes to null');
    assert.strictEqual(t.serialize(undefined), null, 'undefined to null');
  });

  test('a Date is read with LOCAL getters, matching what the user picked', function (assert) {
    // <input type="date"> hands over a string, so this path is the
    // fallback. A Date built from local parts must keep the day the
    // user saw rather than shifting to its UTC date.
    const t = subject(this.owner);
    const local = new Date(2026, 0, 15, 9, 30); // Jan 15 local, any TZ
    assert.strictEqual(t.serialize(local), '2026-01-15');
  });
});
