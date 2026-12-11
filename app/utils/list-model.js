// Returns a cached infinity model when the route is re-entered with the
// same params. Suppresses the loading skeleton on return visits — the
// previous InfinityModel resolves synchronously, so Ember never enters
// the loading substate. New records pushed to the store still appear
// (InfinityModel is reactive). Cache invalidates on any param change.
//
// Cache is also discarded if any cached record was destroyed or
// deleted — routes are singletons that outlive sessions, so a
// store.unloadAll (logout) or per-record destroyRecord (delete,
// dedupe-merge) leaves stale references that throw Glimmer
// "tag … destroyed" / Ember Data "_graph undefined" assertions when
// the template walks the proxy.
//
// isDeleted is checked alongside isDestroyed/isDestroying so that
// verb-DELETE paths (apiAction → model.nuclearDelete + deleteRecord())
// also invalidate the cache. deleteRecord() flips isDeleted=true but
// leaves the identifier in the store (no unloadRecord() — that would
// double-tap inverses and null sibling rows' belongsTo proxies).

// Monotonic identity epoch, baked into every cache key. Bumping it
// retires every route singleton's cached list in one move, without the
// session service needing to know which routes exist.
//
// This is the half the per-record scan below CANNOT cover. unloadAll()
// clears the record arrays BEFORE it destroys the records (warp-drive
// order: graph.identifiers.clear → recordArrayManager.clear →
// instanceCache.clear), so a cached InfinityModel either comes back
// holding rows that still look perfectly live, or comes back empty and
// sails through the scan untouched. Either way the prior identity's
// list survives into the next session.
//
// CC-294: that is how a tryDemo guest session's job-posts rendered
// under a real account. unloadAll() had evicted them from the store,
// and the route handed the dead InfinityModel straight back.
let _epoch = 0;

/** Retire every cached list. Call on any identity boundary — sign-in
 *  AND sign-out, since either can swap whose data is loaded. */
export function resetListCaches() {
  _epoch += 1;
}

/** Current epoch. Exposed for tests and for assertions. */
export function listCacheEpoch() {
  return _epoch;
}

function _hasDestroyedRecord(model) {
  if (!model) return false;
  let records = null;
  if (Array.isArray(model)) records = model;
  else if (Array.isArray(model.content)) records = model.content;
  else if (typeof model[Symbol.iterator] === 'function') records = model;
  if (!records) return false;
  for (const r of records) {
    if (r?.isDestroyed || r?.isDestroying || r?.isDeleted) return true;
  }
  return false;
}

export function infinityModel(route, modelName, options) {
  const key = `${_epoch}:${modelName}:${JSON.stringify(options)}`;
  if (
    route._listCacheKey === key &&
    route._listCacheModel &&
    !_hasDestroyedRecord(route._listCacheModel)
  ) {
    return route._listCacheModel;
  }
  const model = route.infinity.model(modelName, options);
  route._listCacheKey = key;
  route._listCacheModel = model;
  return model;
}
