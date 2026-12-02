/*
 * Storage adapters. The application never touches localStorage directly:
 * everything goes through an adapter with the small interface below, so a
 * future backend repository can replace it without touching business logic.
 *
 * Interface: { kind, available, read(key), write(key, value), remove(key), keys() }
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function createMemoryAdapter(seed) {
    const map = new Map(Object.entries(seed || {}));
    return {
      kind: 'memory',
      available: true,
      read(key) {
        return map.has(key) ? map.get(key) : null;
      },
      write(key, value) {
        map.set(key, String(value));
      },
      remove(key) {
        map.delete(key);
      },
      keys() {
        return Array.from(map.keys());
      }
    };
  }

  function createLocalStorageAdapter(win) {
    const storage = win && win.localStorage;
    let available = false;
    try {
      const probe = '__cmec_probe__';
      storage.setItem(probe, '1');
      storage.removeItem(probe);
      available = true;
    } catch (err) {
      available = false;
    }
    return {
      kind: 'localStorage',
      available: available,
      read(key) {
        try {
          return storage.getItem(key);
        } catch (err) {
          return null;
        }
      },
      write(key, value) {
        storage.setItem(key, String(value));
      },
      remove(key) {
        storage.removeItem(key);
      },
      keys() {
        const out = [];
        try {
          for (let i = 0; i < storage.length; i += 1) out.push(storage.key(i));
        } catch (err) {
          /* storage unavailable */
        }
        return out;
      }
    };
  }

  function isQuotaError(err) {
    if (!err) return false;
    return (
      err.name === 'QuotaExceededError' ||
      err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      err.code === 22 ||
      err.code === 1014 ||
      /quota/i.test(String(err.message || ''))
    );
  }

  CM.storage = { createMemoryAdapter, createLocalStorageAdapter, isQuotaError };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.storage;
})(typeof window !== 'undefined' ? window : globalThis);
