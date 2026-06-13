const DEFAULT_TTL_MS = 5 * 60 * 1000;

function createCache(loader, options = {}) {
  let items = [];
  let loadedAt = 0;
  let loading = null;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;

  async function refresh() {
    loading = Promise.resolve(loader())
      .then((nextItems) => {
        items = Array.isArray(nextItems) ? nextItems : [];
        loadedAt = Date.now();
        return items;
      })
      .finally(() => {
        loading = null;
      });

    return loading;
  }

  async function getItems() {
    const isStale = !loadedAt || Date.now() - loadedAt > ttlMs;
    if (isStale && !loading) return await refresh();
    if (loading) return await loading;
    return items;
  }

  function snapshot() {
    return items.slice();
  }

  function clear() {
    items = [];
    loadedAt = 0;
    loading = null;
  }

  return {
    clear,
    getItems,
    refresh,
    snapshot,
  };
}

module.exports = {
  createCache,
};
