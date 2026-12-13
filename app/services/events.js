import Service, { service } from '@ember/service';
import { tracked } from '@glimmer/tracking';

/**
 * Phase 3 of Plans/Push status updates — SSE replaces polling cap for
 * queue-backed records. Opens a single per-user EventSource against
 * /api/v1/events/ and dispatches each terminal-status notification to
 * the matching record in the store via peekRecord + reload.
 *
 * Architecture choice: the store IS the reactivity layer. We don't
 * register per-record callbacks here; we just keep the store fresh.
 * Templates that read `score.isPending` / `summary.status` / etc.
 * re-render automatically once Ember Data fires its change notification
 * after `reload()`.
 *
 * Polling (`services/pollable.js`) stays in the codebase as a fallback
 * until SSE proves itself. When a page-level action like
 * `record.poll({onComplete, ...})` runs, its callbacks still fire on
 * terminal — both polling and SSE may trigger reloads but the reload
 * is idempotent, and pollable's terminal check is a single-fire.
 *
 * The events service is the cross-page reactivity that the polling
 * design alone couldn't provide: a Score created from the browser
 * extension lands on this page's table just by virtue of being in the
 * store + reachable by id.
 */

// Reconnect backoff.
//
// RECONNECT_MAX_MS is deliberately long. In 2026-08 a proxy misroute made
// /api/v1/events/token/ return 404 on every call; the loop below retried it
// roughly every 6 seconds per open tab, which came to ~70% of all production
// traffic, kept services that should have scaled to zero awake around the
// clock, and produced a budget alert. A ceiling of 30s is still ~2,900
// requests/day/tab against an endpoint that is never coming back. Five
// minutes costs ~290 and is indistinguishable to a user, because the ONLY
// case that reaches the ceiling is one where SSE is already broken.
//
// STABLE_CONNECTION_MS is the other half. See _armStableReset.
const RECONNECT_INITIAL_MS = 1000;
const RECONNECT_MAX_MS = 300_000;
const STABLE_CONNECTION_MS = 60_000;

// ---------------------------------------------------------------------------
// Demand gating (CC-290)
//
// THE STREAM IS BILLED BY WALL-CLOCK, NOT BY TRAFFIC. Cloud Run bills CPU for
// any request in flight, and an SSE stream is one long request. The frontend
// nginx proxies /api/v1/events/ to the `events` service, so a single held
// stream pins TWO Cloud Run instances at full rate around the clock.
//
// Measured 2026-12-13: `events` billed 3,603 seconds per clock hour for
// sixteen consecutive hours — one full instance, all day — off 412 requests.
// Those 412 requests cost more than the other 3,960 requests the whole
// platform served that day combined. The api handled 3 enqueues in the same
// window. The stream was justified for a few minutes and held for sixteen
// hours.
//
// The backoff below was already correct for a BROKEN endpoint and does
// nothing for a HEALTHY one: the server closes at its 300s timeout, that
// surfaces as onerror, _armStableReset has long since reset the delay to the
// floor, and we reconnect one second later. Forever. So the fix is not more
// backoff — it is a budget on healthy operation.
//
// Three independent limits, each of which can close the stream on its own:
//
//   1. DEMAND    — open only while something is waiting on it. A listener
//                  exists iff a record is being watched for terminal status
//                  (pollable._watchViaEvents), so `_listeners.size` IS the
//                  demand signal. No new coupling, and it is exactly right.
//   2. VISIBILITY— a hidden tab is not watching anything. Close on hide.
//   3. BUDGET    — a hard ceiling on cumulative connected time per page load,
//                  so no bug in (1) or (2) can ever reproduce the 16-hour hold.
//
// IDLE_GRACE_MS is the one concession to cross-page reactivity. A Score
// created from the browser extension has no local watcher, so demand gating
// alone would never see it. Holding the stream briefly after the last watcher
// goes away keeps that working while you are actively using the app, at a
// bounded cost. Once the grace expires an extension-created record lands on
// next navigation or reload instead of live. That is an accepted trade:
// two minutes of stream costs ~$0.003, sixteen hours costs ~$3.70.
const IDLE_GRACE_MS = 120_000;
const MAX_SESSION_CONNECTED_MS = 1_800_000;

// The complete specification of what SSE keeps fresh — one row per
// event type the api emits on the cc_events channel. This used to be
// three parallel constants (a handled-types Set, a type→model map and
// a sparse sideload map); a type could be handled while silently
// having no sideload decision recorded anywhere, which is exactly the
// shape of "the event arrived, the template is reactive, and the data
// is still stale". One row per type makes that omission impossible to
// write by accident: `include` is a required key, and `null` is an
// audited answer rather than a gap.
//
// Pinned rather than derived so a silent rename on the backend
// surfaces as a known-unknown event we drop, not as mysterious store
// divergence. The api's own list is job_hunting/lib/events.py
// `EventType`.
//
//   model   — Ember Data model name. Mostly direct; snake_case →
//             dasherized for cover_letter.
//   include — JSON:API `?include=` passed to record.reload(), or null
//             for "reload the record alone". A non-null value means
//             the api's terminal write for this type ALSO mutates a
//             related record that the event never mentions; Ember Data
//             auto-pushes those from the compound document's
//             `included[]`, so one round-trip keeps both fresh.
//
// The `include` column below was audited against the api's terminal
// writes on 2026-08-26 (job_hunting/lib/tasks.py, lib/scraper.py):
//
//   score / summary / cover_letter / answer — the task writes only its
//     own row (`<Model>.objects.filter(pk=...).update(...)`). Nothing
//     else in the store goes stale, so a bare reload is complete.
//     jp.index's Score column reads `JobPost#topScoreValue`, derived
//     off the live `scores` ManyArray this reload refreshes — NOT the
//     `topScore` belongsTo — so it updates without a sideload.
//   scrape — parse writes back to the parent JobPost (title,
//     description, company, link, apply_url) while emitting only a
//     `scrape` event. Without the sideload, jp.show keeps rendering
//     the old description until the user navigates away.
//   resume — the only unsettled row. Ingest creates CHILD records
//     (experiences, educations, projects, certifications, skills,
//     summaries) rather than mutating a parent, so a hasMany that was
//     already materialized empty stays empty. Left null deliberately:
//     the fix is a multi-relationship include whose api support is
//     unverified, and speculatively sideloading six relationships on
//     every resume event is not a change to make blind. Tracked
//     separately — do not "tidy" this into a guess.
const EVENT_TYPES = new Map([
  ['score', { model: 'score', include: null }],
  ['summary', { model: 'summary', include: null }],
  ['cover_letter', { model: 'cover-letter', include: null }],
  ['answer', { model: 'answer', include: null }],
  ['resume', { model: 'resume', include: null }],
  ['scrape', { model: 'scrape', include: 'job-post' }],
]);

export { EVENT_TYPES };

export default class EventsService extends Service {
  @service api;
  @service session;
  @service store;

  _eventSource = null;
  _reconnectMs = RECONNECT_INITIAL_MS;
  _stopped = false;
  _retryTimer = null;
  // In-flight _connect(). Distinct from _eventSource, which is only set once
  // the token round-trip has already succeeded — so on a failing token
  // endpoint _eventSource stays null forever and cannot guard anything.
  _connecting = false;
  // Fires once a connection has stayed open long enough to count as healthy.
  _stableTimer = null;
  // Listeners notified AFTER a record reload completes. Pollable
  // subscribes here to fire onComplete / onFailed without timer-
  // polling when the SSE channel is healthy. Set rather than array
  // so addListener/removeListener pairs are idempotent and O(1).
  _listeners = new Set();
  // Notified after the stream REOPENS following any closed period —
  // deliberate (idle/hidden) or accidental (network, token expiry).
  // pg_notify has no replay and the api sends no Last-Event-ID, so an
  // event that fires while we are disconnected is gone permanently.
  // Anything watching a record must therefore reconcile on reopen
  // rather than assume it missed nothing. See _notifyReconnect.
  _reconnectListeners = new Set();

  // Demand gating state. See the IDLE_GRACE_MS block above.
  _idleTimer = null;
  // Wall-clock the current stream opened at, or null when closed. The
  // budget counts time the stream was actually OPEN, not time since
  // the page loaded — a tab that sits closed all morning has spent
  // nothing and should not be penalised for the elapsed hours.
  _openedAt = null;
  _connectedMs = 0;
  _budgetSpent = false;
  // Bound so add/removeEventListener see the same reference.
  _onVisibilityChange = null;
  // True once start() has been called and not yet stop()ed. Distinct
  // from _stopped, which means "do not reconnect": a stream suspended
  // for idle or hidden is NOT stopped, it is waiting for demand.
  _enabled = false;

  @tracked connected = false;

  /** Open the EventSource. Idempotent — calling twice while already
   *  connected is a no-op. Call from the application route after auth
   *  succeeds. */
  async start() {
    // Three states mean "a connection is already being handled": streaming,
    // mid-connect, or waiting out a backoff.
    //
    // Guarding on _eventSource ALONE is what made the 2026-08 retry storm
    // possible. When the token fetch fails, _eventSource is never assigned,
    // so every subsequent start() re-entered _connect() immediately and
    // skipped the pending _retryTimer entirely — the backoff existed but
    // nothing was subject to it.
    this._enabled = true;
    this._stopped = false;
    this._installVisibilityHandler();
    // NOTE start() is called from the application route's beforeModel,
    // which runs on EVERY transition — not once per page load. So
    // nothing here may extend the grace window, or simply clicking
    // around would hold the stream open for as long as the user
    // browses, which is the behaviour this ticket exists to remove.
    // Arming lives in _requestOpen, guarded, for exactly that reason.
    if (this._eventSource || this._connecting || this._retryTimer) return;
    await this._requestOpen();
  }

  /** Close + stop auto-reconnect. Call on logout. */
  stop() {
    this._stopped = true;
    this._enabled = false;
    this._removeVisibilityHandler();
    this._clearIdleTimer();
    this._closeStream();
    this._reconnectMs = RECONNECT_INITIAL_MS;
  }

  willDestroy() {
    super.willDestroy(...arguments);
    this.stop();
  }

  // -------------------------------------------------------------------------
  // Demand gating
  // -------------------------------------------------------------------------

  /** Open the stream if every gate allows it. The gates are deliberately
   *  all checked here rather than at each call site, so a new caller
   *  cannot bypass one by forgetting it. */
  async _requestOpen() {
    if (!this._enabled || this._stopped) return;
    if (this._budgetSpent) return;
    if (this._isHidden()) return;
    if (this._eventSource || this._connecting || this._retryTimer) return;
    // A stream opened with nothing watching is on the clock from the
    // moment it opens. The `!_idleTimer` guard is load-bearing: it
    // makes the window start once and never be extended by a repeat
    // open (see the note in start()). Without it, an open with no
    // demand would have no close path at all.
    if (this._listeners.size === 0 && !this._idleTimer) this._armIdleTimer();
    await this._connect();
  }

  /** Close the stream WITHOUT disabling reconnection. A suspended
   *  stream is waiting for demand; a stopped one is finished. Keeping
   *  these distinct is what lets a hidden tab come back without a
   *  re-login, and is why `_stopped` is untouched here. */
  _suspend() {
    this._clearIdleTimer();
    this._closeStream();
  }

  /** Shared teardown for stop() and _suspend(): bank the time the
   *  stream was open, drop the connection, cancel the timers that only
   *  make sense while connected. */
  _closeStream() {
    this._accrueConnectedTime();
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    this._clearStableTimer();
    if (this._eventSource) {
      this._eventSource.close();
      this._eventSource = null;
    }
    this._connecting = false;
    this.connected = false;
  }

  /** Add the elapsed open time to the session budget and trip the
   *  ceiling if it is spent. Idempotent — a null `_openedAt` means the
   *  stream was already closed and there is nothing to bank. */
  _accrueConnectedTime() {
    if (this._openedAt == null) return;
    this._connectedMs += Date.now() - this._openedAt;
    this._openedAt = null;
    if (this._connectedMs >= MAX_SESSION_CONNECTED_MS) {
      this._budgetSpent = true;
      console.warn(
        `[events] session stream budget spent (${Math.round(
          this._connectedMs / 1000,
        )}s); not reopening until the page reloads`,
      );
    }
  }

  _armIdleTimer() {
    this._clearIdleTimer();
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      // Re-check rather than trust the timer: a watcher may have
      // registered during the grace window.
      if (this._listeners.size === 0) this._suspend();
    }, IDLE_GRACE_MS);
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _isHidden() {
    return typeof document !== 'undefined' && document.hidden === true;
  }

  _installVisibilityHandler() {
    if (this._onVisibilityChange) return;
    if (typeof document === 'undefined') return;
    this._onVisibilityChange = () => {
      if (this._isHidden()) {
        // A hidden tab is watching nothing a user can see. Close now
        // rather than at the end of the grace window — this is the
        // single biggest saving, because the 16-hour hold was an
        // unattended tab.
        this._suspend();
      } else {
        // Coming back: reopen if the gates allow. _requestOpen arms
        // the grace window itself when nothing is watching, so this
        // must NOT arm one too — doing so would reset the clock on
        // every tab switch.
        this._requestOpen();
      }
    };
    document.addEventListener('visibilitychange', this._onVisibilityChange);
  }

  _removeVisibilityHandler() {
    if (!this._onVisibilityChange) return;
    if (typeof document !== 'undefined') {
      document.removeEventListener(
        'visibilitychange',
        this._onVisibilityChange,
      );
    }
    this._onVisibilityChange = null;
  }

  async _connect() {
    if (this._stopped) return;
    if (!this.session.isAuthenticated) return;
    if (this._connecting || this._eventSource) return;

    this._connecting = true;
    try {
      await this._openStream();
    } finally {
      this._connecting = false;
    }
  }

  async _openStream() {
    let token;
    try {
      const resp = await fetch(this.api.url('/api/v1/events/token/'), {
        method: 'POST',
        headers: this.api.headers(),
      });
      if (!resp.ok) {
        throw new Error(`events token fetch failed: ${resp.status}`);
      }
      const body = await resp.json();
      token = body.token;
      if (!token) throw new Error('events token missing in response');
    } catch (e) {
      // Auth or network. Back off and retry.
      console.warn('[events] token fetch failed:', e);
      this._scheduleReconnect();
      return;
    }

    const url = this.api.url(
      `/api/v1/events/?token=${encodeURIComponent(token)}`,
    );
    const es = new EventSource(url);
    this._eventSource = es;

    es.onopen = () => {
      this.connected = true;
      this._openedAt = Date.now();
      // Reconcile unconditionally, not only after a known gap.
      //
      // pg_notify is fire-and-forget and the api sends no Last-Event-ID,
      // so anything that fired while we were disconnected is gone. That
      // was already true in the ~1s window between the server's 300s
      // timeout and our reconnect; deliberate idle/hidden closes widen
      // it. Reloading the watched records on every open is cheap (the
      // watcher set is normally 0 or 1) and idempotent, and it also
      // closes an existing race: a job that finished between enqueue
      // and the stream opening used to hang its spinner forever.
      this._notifyReconnect();
      // Deliberately NOT resetting the backoff here.
      //
      // "Opened" is not "healthy". A stream that opens and dies a second
      // later is flapping, and resetting on every open means the backoff can
      // never accumulate — the ceiling becomes unreachable and a broken
      // endpoint is retried forever at the floor delay. Only a connection
      // that STAYS open is evidence the pipe works, so the reset is armed on
      // a timer and cancelled if the stream drops first.
      this._armStableReset();
    };

    es.onmessage = (e) => {
      // A real frame is stronger proof than elapsed time: the token was
      // accepted, the stream is up, and the hub is fanning out to us.
      this._reconnectMs = RECONNECT_INITIAL_MS;
      this._handleMessage(e);
    };

    es.onerror = () => {
      // EventSource has its own native auto-reconnect, but it doesn't
      // re-fetch the token — once our 5-minute signed token expires,
      // the next reconnect would 401 forever. Close, refetch, restart.
      //
      // NOTE this is also the normal end of a HEALTHY stream: the api
      // closes at its 300s timeout and EventSource surfaces that as an
      // error. So this path runs every five minutes in steady state,
      // which is why the budget is banked here and not only on an
      // explicit close.
      this.connected = false;
      this._accrueConnectedTime();
      this._clearStableTimer();
      es.close();
      if (this._eventSource === es) {
        this._eventSource = null;
      }
      this._scheduleReconnect();
    };
  }

  _scheduleReconnect() {
    if (this._stopped) return;
    if (this._retryTimer) return;
    const delay = this._reconnectMs;
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      // _requestOpen, not _connect: a reconnect is subject to the same
      // gates as a first connect. Without this the 300s-timeout cycle
      // reopens a stream nobody is watching, in a hidden tab, past a
      // spent budget — which is the hold this ticket exists to stop.
      this._requestOpen();
    }, delay);
    this._reconnectMs = Math.min(delay * 2, RECONNECT_MAX_MS);
  }

  /** Arm the backoff reset. Fires only if the stream stays open for
   *  STABLE_CONNECTION_MS; onerror cancels it. This is what makes the
   *  backoff monotonic across a flapping endpoint while still letting a
   *  genuinely healthy reconnect start from the floor again. */
  _armStableReset() {
    this._clearStableTimer();
    this._stableTimer = setTimeout(() => {
      this._stableTimer = null;
      this._reconnectMs = RECONNECT_INITIAL_MS;
    }, STABLE_CONNECTION_MS);
  }

  _clearStableTimer() {
    if (this._stableTimer) {
      clearTimeout(this._stableTimer);
      this._stableTimer = null;
    }
  }

  _handleMessage(event) {
    if (!event.data) return;
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    const type = payload?.type;
    const id = payload?.id;
    // Map lookup, not a plain object — an event type off the wire that
    // happens to name an Object.prototype member ('constructor',
    // 'toString') must miss, not resolve to a function.
    const spec = EVENT_TYPES.get(type);
    if (!spec || id == null) return;

    const modelName = spec.model;
    const record = this.store.peekRecord(modelName, String(id));
    if (!record) {
      // Record not in this user's store — they haven't visited a page
      // that loaded it yet, OR it belongs to a hasMany the active page
      // hasn't subscribed to. Either way, reloading would prefetch a
      // record they didn't ask for. Skip.
      return;
    }

    // Wrap in .catch — Ember Data 5.6's reload pipeline can throw
    //   "can't access property 'data', documentHash is undefined"
    // out of the JSON:API cache layer when SSE fires for a record
    // whose cache is in an in-between state (freshly-saved race,
    // evicted record, etc.). Log and continue; the listener still
    // gets notified so the spinner ends and the user sees terminal
    // state on next interaction or page reload.
    //
    // When the type declares an `include`, ask the api to sideload the
    // related record(s) via JSON:API ?include=. Ember Data parses the
    // compound document and auto-pushes any related records from
    // `included[]` into the store — no manual cascade, no peekRecord,
    // no second round-trip. Default JSONAPIAdapter buildQuery reads
    // snapshot.include (set from reload options) and serializes it as
    // `?include=<value>`. A null `include` is an audited "this type's
    // terminal write touches nothing else" — see EVENT_TYPES.
    const reloadOptions = spec.include ? { include: spec.include } : undefined;
    record
      .reload(reloadOptions)
      .catch((e) => console.warn('[events] reload failed:', e))
      .finally(() => this._notify(modelName, record));
  }

  /** Subscribe to post-reload notifications. Returns an unsubscribe
   *  thunk. The callback receives (modelName, record) AFTER the
   *  record's reload promise has settled — its store state is fresh.
   */
  addListener(fn) {
    this._listeners.add(fn);
    // A listener IS demand: pollable registers one per record it is
    // watching for terminal status, and revokes it on terminal. So the
    // size of this set is the count of records waiting on the stream,
    // and no separate registry is needed to know whether the stream is
    // earning its keep.
    this._clearIdleTimer();
    this._requestOpen();
    return () => this.removeListener(fn);
  }

  removeListener(fn) {
    this._listeners.delete(fn);
    // Last watcher gone. Hold the stream for the grace window — an
    // extension-created record has no local watcher and would
    // otherwise never land — then close.
    if (this._listeners.size === 0 && this._enabled && !this._stopped) {
      this._armIdleTimer();
    }
  }

  /** Subscribe to stream-reopened notifications. Returns an
   *  unsubscribe thunk. Fires AFTER the EventSource opens, every time,
   *  because the api cannot replay what it sent while we were away —
   *  see the comment in es.onopen. A subscriber is expected to
   *  re-fetch whatever it is watching rather than wait for an event
   *  that may already have been missed. */
  addReconnectListener(fn) {
    this._reconnectListeners.add(fn);
    return () => this._reconnectListeners.delete(fn);
  }

  removeReconnectListener(fn) {
    this._reconnectListeners.delete(fn);
  }

  _notifyReconnect() {
    // Snapshot so a listener that unsubscribes itself mid-iteration
    // doesn't perturb the walk — same contract as _notify.
    const snapshot = Array.from(this._reconnectListeners);
    for (const fn of snapshot) {
      try {
        fn();
      } catch (e) {
        console.warn('[events] reconnect listener threw:', e);
      }
    }
  }

  _notify(modelName, record) {
    // Snapshot the set so a listener that unsubscribes itself doesn't
    // perturb the iteration.
    const snapshot = Array.from(this._listeners);
    for (const fn of snapshot) {
      try {
        fn(modelName, record);
      } catch (e) {
        console.warn('[events] listener threw:', e);
      }
    }
  }
}
