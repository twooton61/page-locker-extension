// Shared URL matching for the service worker and isolated content script.
(() => {
  if (globalThis.pageLockerScope) return;

  function scopeUrl(href, mode = "exact") {
    const url = new URL(href);
    if (mode === "domain") {
      if (!["http:", "https:"].includes(url.protocol)) {
        throw new Error("Domain locks require a web page");
      }
      return url.hostname;
    }
    if (mode === "page") {
      url.search = "";
      url.hash = "";
    }
    return url.href;
  }

  function key(href, mode = "exact") {
    const value = scopeUrl(href, mode);
    return mode === "exact" ? value : `${mode}:${value}`;
  }

  function matches(lock, href) {
    try {
      const mode = lock.mode || "exact";
      return scopeUrl(lock.href, mode) === scopeUrl(href, mode);
    } catch (_) {
      return false;
    }
  }

  function find(locks, href) {
    // Prefer the most specific saved rule when scopes overlap.
    for (const mode of ["exact", "page", "domain"]) {
      try {
        const lockKey = key(href, mode);
        const lock = locks[lockKey];
        if (lock && matches(lock, href)) return { ...lock, mode, key: lockKey };
      } catch (_) {
        // Some scopes, such as domain locks on file URLs, do not apply.
      }
    }
    return null;
  }

  globalThis.pageLockerScope = { key, matches, find };
})();
