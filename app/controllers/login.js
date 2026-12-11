import Controller from '@ember/controller';
import { service } from '@ember/service';
import { tracked } from '@glimmer/tracking';
import { action } from '@ember/object';
import config from 'career-caddy-frontend/config/environment';

export default class LoginController extends Controller {
  @service session;
  @service flashMessages;
  @service router;
  @service health;

  get bootstrapOpen() {
    return this.health.bootstrapOpen;
  }
  @tracked username;
  @tracked password;
  @tracked errorMessage;

  // Hand over from a session that is still live.
  //
  // ESA suppresses the authenticationSucceeded event when the session
  // is already authenticated — `_setup` in its internal session does
  //
  //     trigger = Boolean(trigger) && !this.get('isAuthenticated');
  //
  // so calling authenticate() on top of a live session swaps the tokens
  // in place and fires NOTHING. session.handleAuthentication never
  // runs, which means no redirect (the sign-in looks like it did
  // nothing) and no eviction of the previous identity's records.
  //
  // CC-294: a tryDemo guest session followed by a real sign-in left the
  // user on /login looking at the DEMO account's job-posts, and threw
  // "can't access property _graph" when the cached list walked a
  // relationship on a record the store had since dropped.
  //
  // Invalidating first routes the handover through the real boundary:
  // handleInvalidation tears down the prior identity (store.unloadAll,
  // SSE channel, cached route lists) and the authenticate() that
  // follows then fires a genuine authenticationSucceeded.
  //
  // Both sign-in paths below go through here, including tryDemo — a
  // visitor can land on the demo twice, and the second one must not
  // inherit the first's records either.
  async _releaseLiveSession() {
    if (!this.session.isAuthenticated) return;
    try {
      await this.session.invalidate();
    } catch (error) {
      // Never block a sign-in attempt on a failed teardown. Worst case
      // we fall through to ESA's silent swap, which is the old
      // behaviour, so this is strictly no worse than not trying.
      console.warn('Failed to release the previous session:', error);
    }
  }

  @action async authenticate(e) {
    e.preventDefault();
    let { username, password } = this;
    await this._releaseLiveSession();
    try {
      await this.session.authenticate('authenticator:jwt', username, password);
    } catch (error) {
      this.flashMessages.danger(
        error?.error ||
          error?.errors?.[0]?.detail ||
          error?.message ||
          'Login failed',
      );
      return;
    }
    this.flashMessages.success('Signed in.');
  }

  @action async tryDemo() {
    try {
      // KEEP raw fetch: pre-auth bootstrap — no JWT yet, so
      // the application adapter's auth + 401-refresh chain
      // doesn't apply (and would short-circuit to the docs route).
      const host = config.APP.API_HOST || '';
      const response = await fetch(`${host}/api/v1/guest-session/`);
      if (!response.ok) {
        this.flashMessages.warning(
          'Demo mode is not available on this server.',
        );
        return;
      }
      const tokens = await response.json();
      // After the raw fetch, so releasing the old session cannot affect
      // the unauthenticated bootstrap call above.
      await this._releaseLiveSession();
      await this.session.authenticate('authenticator:jwt', null, null, tokens);
    } catch {
      this.flashMessages.danger('Could not start demo session.');
    }
  }

  @action updatePassword(e) {
    this.password = e.target.value;
  }

  @action updateUsername(e) {
    this.username = e.target.value;
  }
}
