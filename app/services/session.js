import Service from 'ember-simple-auth/services/session';
import { service } from '@ember/service';
import { getOwner } from '@ember/owner';
import { decodeExp, now } from 'career-caddy-frontend/utils/jwt';
import { buildBaseUrl } from 'career-caddy-frontend/utils/base-url';
import { resetListCaches } from 'career-caddy-frontend/utils/list-model';
import config from 'career-caddy-frontend/config/environment';

export default class SessionService extends Service {
  @service router;
  @service store;

  _activityWatchStarted = false;

  get accessToken() {
    return this.data?.authenticated?.access || null;
  }

  get refreshToken() {
    return this.data?.authenticated?.refresh || null;
  }

  get authorizationHeader() {
    return this.accessToken ? `Bearer ${this.accessToken}` : null;
  }

  async refresh() {
    if (!this.refreshToken) {
      throw new Error('No refresh token available');
    }

    const authenticator = getOwner(this).lookup('authenticator:jwt');
    const newData = await authenticator.refresh(this.data.authenticated);
    this.data.authenticated = newData;
    authenticator.scheduleRefresh(newData);
    return newData;
  }

  handleAuthentication() {
    // Privacy-critical, and the symmetric twin of handleInvalidation.
    //
    // Reset the identity boundary BEFORE loading the new user, so a
    // genuine sign-in can never render whatever the last one left in
    // the store. In practice the store is already empty here; this is
    // the belt to handleInvalidation's braces, and it is what makes
    // this hook safe to reach from any future auth path.
    //
    // What it does NOT cover — and cannot: ESA suppresses the event
    // that calls this hook when the session is ALREADY authenticated.
    // See `_setup` in ember-simple-auth's internal session:
    //
    //     trigger = Boolean(trigger) && !this.get('isAuthenticated');
    //
    // So authenticating on top of a live session swaps the tokens
    // silently — no authenticationSucceeded, no handleAuthentication,
    // no redirect, and nothing evicts the prior identity's records.
    // CC-294: that is how a tryDemo guest session's job-posts rendered
    // under a real account, with the sign-in appearing to "do nothing"
    // because the transition below is the redirect.
    //
    // The fix for that path lives where the swap is initiated —
    // controllers/login.js invalidates a live session first, so the
    // handover runs through handleInvalidation and the authenticate()
    // that follows fires a real authenticationSucceeded. Do not try to
    // solve it here; this hook does not run.
    //
    // Deliberately NOT solved with session.prohibitAuthentication() on
    // the login route either. That would bounce an authenticated
    // visitor off /login and kill the demo -> real-account upgrade,
    // which is a path we want to keep working.
    this._resetIdentityState();

    // application.beforeModel() only runs on first route entry and won't
    // re-fire after the post-login redirect, so we load the user here.
    getOwner(this)
      .lookup('service:current-user')
      .load()
      .catch((err) => console.warn('Failed to load user after login:', err));

    // application beforeModel won't re-fire to start the SSE channel
    // after the login transition, so do it here. _resetIdentityState
    // already stopped any prior channel, so this always opens a stream
    // bound to the NEW token rather than no-op'ing on the old one.
    //
    // The .catch is load-bearing: start() is async and unawaited, so a
    // token-endpoint failure would otherwise surface as a bare
    // "Uncaught (in promise)" with no indication of where it came from.
    const events = getOwner(this).lookup('service:events');
    if (events) {
      events
        .start()
        ?.catch((err) =>
          console.warn('Failed to open the events channel after login:', err),
        );
    }

    // Job Posts is the dashboard — first thing users want to see post-login.
    // The public landing (/) is a marketing surface for cold visitors.
    this.router.transitionTo('job-posts.index');
  }

  // Evict everything scoped to whoever was signed in a moment ago.
  // Shared by both ESA hooks so sign-in and sign-out can never drift
  // apart on what counts as "the previous user's data".
  _resetIdentityState() {
    // Close the SSE channel first. It is bound to the prior identity's
    // token, and events.start() is a no-op while _eventSource is set —
    // so without this stop() the next user would inherit the previous
    // user's event stream.
    const events = getOwner(this).lookup('service:events');
    if (events) {
      events.stop();
    }

    // Every record loaded by the prior session must be evicted before
    // another user's data renders. Without this, Ember Data's identity
    // map retains JobPost / Score / CoverLetter / Summary /
    // JobApplication / Resume records (and their sideloaded
    // relationships, including top_score from
    // /api/v1/job-posts/<id>/) — and the next store.findRecord /
    // peekRecord can hand back the prior user's data before the api
    // roundtrip completes.
    this.store.unloadAll();

    // unloadAll() alone is not enough. Routes are singletons that
    // outlive sessions, and utils/list-model caches each route's
    // InfinityModel on the route itself — so the list survives the
    // store wipe and gets handed straight back on re-entry. Retire
    // those caches on the same boundary.
    resetListCaches();
  }

  handleInvalidation() {
    // ESA fires handleInvalidation after the session has already
    // flipped to unauthenticated, so the store is in a quiescent
    // state — safe to unloadAll. Centralized here so EVERY invalidation
    // path (top-bar logout, /logout route, adapter 401 → invalidate,
    // application beforeModel currentUser-load failure) gets the same
    // cleanup without each caller having to remember.
    getOwner(this).lookup('service:current-user').user = null;
    this._resetIdentityState();
    this.router.transitionTo('login');
  }

  async ensureFreshToken(minBufferSec = 90) {
    if (!this.isAuthenticated) {
      return;
    }

    let exp = this.data?.authenticated?.exp;
    if (!exp && this.accessToken) {
      exp = decodeExp(this.accessToken);
    }

    if (exp) {
      const nowTime = now();
      if (exp - nowTime <= minBufferSec) {
        await this.refresh();
      }
    }
  }

  async bootstrapSuperuser(formData) {
    const bootstrapPath = config.APP.AUTH?.BOOTSTRAP_PATH ?? 'initialize';
    const url = `${buildBaseUrl()}${bootstrapPath}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(formData),
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const err = new Error(
        data.detail || data.message || 'Failed to create account',
      );
      err.status = response.status;
      throw err;
    }

    return response.json();
  }

  startActivityWatch() {
    if (this._activityWatchStarted) {
      return;
    }

    this._activityWatchStarted = true;
    let debounceTimer = null;

    const handleActivity = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }

      debounceTimer = setTimeout(async () => {
        if (document.visibilityState === 'visible' && this.isAuthenticated) {
          try {
            await this.ensureFreshToken(90);
          } catch (error) {
            console.warn('Activity refresh failed:', error);
          }
        }
      }, 100);
    };

    window.addEventListener('focus', handleActivity);
    document.addEventListener('visibilitychange', handleActivity);
  }
}
