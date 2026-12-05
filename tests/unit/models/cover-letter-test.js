import { setupTest } from 'career-caddy-frontend/tests/helpers';
import { module, test } from 'qunit';

module('Unit | Model | cover letter', function (hooks) {
  setupTest(hooks);

  test('it exists', function (assert) {
    const store = this.owner.lookup('service:store');
    const model = store.createRecord('cover-letter', {});
    assert.ok(model, 'model exists');
  });

  // CC-293: the demo seeders wrote `complete` while the api's task layer
  // writes `completed`. Only `completed` was terminal, so every seeded
  // letter polled as "Generating…" forever. Both spellings are terminal.
  test('isPending is false for every terminal status and for no status', function (assert) {
    const store = this.owner.lookup('service:store');
    for (const status of ['completed', 'complete', 'done', 'failed', 'error']) {
      const model = store.createRecord('cover-letter', { status });
      assert.false(Boolean(model.isPending), `${status} is terminal`);
    }
    const blank = store.createRecord('cover-letter', { status: null });
    assert.false(Boolean(blank.isPending), 'null status is not pending');
  });

  test('isPending is true while the task is in flight', function (assert) {
    const store = this.owner.lookup('service:store');
    const model = store.createRecord('cover-letter', { status: 'pending' });
    assert.true(model.isPending);
  });
});
