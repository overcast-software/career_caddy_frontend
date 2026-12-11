import { module, test } from 'qunit';
import { setupApplicationTest } from 'career-caddy-frontend/tests/helpers';
import { visit, currentURL, settled } from '@ember/test-helpers';
import {
  authenticateSession,
  invalidateSession,
} from 'ember-simple-auth/test-support';
import Service, { service } from '@ember/service';
import BaseAuthenticator from 'ember-simple-auth/authenticators/base';
import { tracked } from '@glimmer/tracking';

// Minimal JWT-shaped tokens whose payloads decode to a known user_id.
const TOKEN_USER_1 = 'x.eyJ1c2VyX2lkIjoiMSJ9.x'; // user_id: "1"
const TOKEN_USER_2 = 'x.eyJ1c2VyX2lkIjoiMiJ9.x'; // user_id: "2"

const USER_1 = Object.freeze({ id: '1', username: 'admin', isGuest: false });
const USER_2 = Object.freeze({ id: '2', username: 'demouser', isGuest: true });

// What the real jwt authenticator would resolve with, keyed by username
// so a test can sign in as either account through the login controller.
const USERNAME_TO_TOKENS = {
  admin: { access: TOKEN_USER_1, refresh: 'x.x.x', exp: 9999999999 },
  demouser: { access: TOKEN_USER_2, refresh: 'x.x.x', exp: 9999999999 },
};

// Stands in for authenticators/jwt so the login controller's real
// control flow can run without an API. tryDemo passes its tokens
// positionally, which is why the 3rd argument wins when present.
class JwtAuthenticatorStub extends BaseAuthenticator {
  async restore(data) {
    return data;
  }
  async authenticate(username, password, tokens) {
    return tokens ?? USERNAME_TO_TOKENS[username];
  }
  async invalidate() {
    return true;
  }
  scheduleRefresh() {}
  async refresh(data) {
    return data;
  }
}

// A current-user stub that exercises the real session integration without
// needing the Ember Data store. The unit tests for the real CurrentUserService
// already cover the JWT-decode → store.findRecord path; here we care about
// the routing and UI reactivity.
const TOKEN_TO_USER = {
  [TOKEN_USER_1]: USER_1,
  [TOKEN_USER_2]: USER_2,
};

class CurrentUserStub extends Service {
  @service session;
  @tracked user = null;

  get isGuest() {
    return this.user?.isGuest ?? false;
  }

  async load() {
    this.user = null;
    if (!this.session.isAuthenticated) return;
    this.user = TOKEN_TO_USER[this.session.accessToken] ?? null;
  }
}

// Login lands on /job-posts, whose route hits infinity.model('job-post', …).
// Tests have no API; stub both store + infinity so the route resolves
// synchronously to an empty list instead of 404ing back to /login.
class StoreStub extends Service {
  // CC-294 asserts the identity boundary actually evicts records.
  unloadAllCount = 0;

  peekAll() {
    return [];
  }
  async query() {
    return [];
  }
  async queryRecord() {
    return null;
  }
  async findAll() {
    return [];
  }
  unloadAll() {
    this.unloadAllCount += 1;
  }
}

class InfinityStub extends Service {
  // Each model() call is counted and tagged so a test can tell a fresh
  // list from a route singleton handing back a cached one.
  calls = 0;

  model() {
    // <InfinityLoader> calls model.on('infinityModelLoaded', …);
    // a bare [] crashes with "infinityModel.on is not a function".
    this.calls += 1;
    const m = [];
    m.on = () => m;
    m.off = () => m;
    m.reachedInfinity = true;
    m.__listId = this.calls;
    return m;
  }
}

module('Acceptance | login flow', function (hooks) {
  setupApplicationTest(hooks);

  hooks.beforeEach(function () {
    // Bypass health check — tests do not have a real API server.
    sessionStorage.setItem('cc:healthy', 'true');
    sessionStorage.setItem('cc:bootstrap-open', 'false');

    // Replace the StubCurrentUser from helpers with our session-aware stub.
    this.owner.unregister('service:current-user');
    this.owner.register('service:current-user', CurrentUserStub);
    this.owner.unregister('service:store');
    this.owner.register('service:store', StoreStub);
    this.owner.unregister('service:infinity');
    this.owner.register('service:infinity', InfinityStub);
    this.owner.register('authenticator:jwt', JwtAuthenticatorStub);
  });

  hooks.afterEach(function () {
    sessionStorage.removeItem('cc:healthy');
    sessionStorage.removeItem('cc:bootstrap-open');
  });

  // ── Navigation ────────────────────────────────────────────────────────────

  test('login redirects to /job-posts after authenticating', async function (assert) {
    await visit('/login');
    assert.strictEqual(currentURL(), '/login', 'starts on login page');

    await authenticateSession({
      access: TOKEN_USER_1,
      refresh: 'x.x.x',
      exp: 9999999999,
    });

    assert.strictEqual(
      currentURL(),
      '/job-posts',
      'redirected to job-posts (dashboard) after login',
    );
  });

  // ── Username display ──────────────────────────────────────────────────────

  test('username appears in top bar after login', async function (assert) {
    await visit('/login');

    await authenticateSession({
      access: TOKEN_USER_1,
      refresh: 'x.x.x',
      exp: 9999999999,
    });

    assert
      .dom('.text-muted')
      .hasText('admin', 'admin username visible in top bar');
  });

  // ── Stale username: switches correctly when account changes ───────────────

  test('top bar shows new username after switching accounts', async function (assert) {
    await visit('/login');

    await authenticateSession({
      access: TOKEN_USER_1,
      refresh: 'x.x.x',
      exp: 9999999999,
    });
    assert.dom('.text-muted').hasText('admin', 'step 1: admin visible');

    // Invalidate and re-authenticate as a different user.
    await invalidateSession();
    await settled();

    await visit('/login');
    await authenticateSession({
      access: TOKEN_USER_2,
      refresh: 'x.x.x',
      exp: 9999999999,
    });

    assert
      .dom('.text-muted')
      .hasText('demouser', 'step 2: demouser visible after account switch');
  });

  test('username is cleared from top bar after logout', async function (assert) {
    await visit('/login');
    await authenticateSession({
      access: TOKEN_USER_1,
      refresh: 'x.x.x',
      exp: 9999999999,
    });
    assert
      .dom('.text-muted')
      .hasText('admin', 'username visible while logged in');

    await invalidateSession();
    await settled();

    assert.dom('.text-muted').doesNotExist('username gone after logout');
  });
  // ── Identity boundary: re-auth without an explicit logout (CC-294) ────────

  test("signing in over a live session redirects and drops the prior identity's list", async function (assert) {
    // The reported bug: a tryDemo guest session was live, Doug signed in
    // as himself from /login, and got no redirect plus the DEMO
    // account's job-posts.
    //
    // Mechanism: ESA suppresses authenticationSucceeded when the session
    // is already authenticated (`_setup`: trigger &&= !isAuthenticated),
    // so handleAuthentication — which owns the redirect AND the store
    // eviction — never ran. controllers/login.js now invalidates a live
    // session before authenticating, so the handover goes through the
    // real boundary.
    //
    // This drives the controller action rather than ESA's
    // authenticateSession test helper, because that helper calls the
    // internal session directly and would bypass the fix.
    const controller = this.owner.lookup('controller:login');
    const infinity = this.owner.lookup('service:infinity');
    const store = this.owner.lookup('service:store');

    await visit('/login');
    controller.username = 'admin';
    controller.password = 'pw';
    await controller.authenticate(new Event('submit'));
    await settled();

    assert.strictEqual(currentURL(), '/job-posts', 'user 1 reached dashboard');
    assert.strictEqual(infinity.calls, 1, 'user 1 fetched a list');
    assert.dom('.text-muted').hasText('admin', 'user 1 in the top bar');

    // Back to /login while STILL authenticated, then sign in as someone
    // else with no explicit logout. Nothing bounces an authenticated
    // visitor off /login — the demo -> real-account upgrade needs that
    // path to stay open.
    await visit('/login');
    assert.strictEqual(
      currentURL(),
      '/login',
      'an authenticated user may sit on /login',
    );

    const unloadsBefore = store.unloadAllCount;
    controller.username = 'demouser';
    controller.password = 'pw';
    await controller.authenticate(new Event('submit'));
    await settled();

    assert.strictEqual(
      currentURL(),
      '/job-posts',
      'the second sign-in redirected — this is the symptom Doug reported',
    );
    assert.ok(
      store.unloadAllCount > unloadsBefore,
      "the handover evicted the prior identity's records",
    );
    assert.strictEqual(
      infinity.calls,
      2,
      "user 2 got a FRESH list, not user 1's cached one",
    );
    assert
      .dom('.text-muted')
      .hasText('demouser', 'top bar reflects the new identity');
  });
});
