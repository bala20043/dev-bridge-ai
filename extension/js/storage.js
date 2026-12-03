(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const FORBIDDEN_PERSIST_KEYS = [
    'password',
    'apiKey',
    'secret',
    'serviceRoleKey',
    'receiptDataUrl',
    'screenshotDataUrl',
    'adminPassword'
  ];

  function sanitizeForStorage(value) {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map(sanitizeForStorage);
    }
    const clean = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_PERSIST_KEYS.includes(key)) {
        continue;
      }
      clean[key] = sanitizeForStorage(value[key]);
    }
    return clean;
  }

  function hasChromeStorage() {
    return (
      typeof global.chrome !== 'undefined' &&
      global.chrome.storage &&
      global.chrome.storage.local
    );
  }

  DevBridge.Storage = {
    isChromeExtensionStorage: hasChromeStorage,

    async get(key) {
      if (hasChromeStorage()) {
        return new Promise((resolve) => {
          global.chrome.storage.local.get([key], (result) => {
            resolve(result ? result[key] : undefined);
          });
        });
      }
      try {
        const raw = global.localStorage.getItem(key);
        return raw ? JSON.parse(raw) : undefined;
      } catch (_err) {
        return undefined;
      }
    },

    async set(key, value) {
      const safeValue = sanitizeForStorage(value);
      if (hasChromeStorage()) {
        return new Promise((resolve, reject) => {
          global.chrome.storage.local.set({ [key]: safeValue }, () => {
            if (global.chrome.runtime && global.chrome.runtime.lastError) {
              reject(new Error(global.chrome.runtime.lastError.message));
              return;
            }
            resolve();
          });
        });
      }
      try {
        global.localStorage.setItem(key, JSON.stringify(safeValue));
      } catch (_err) {
        // Ignore storage quota errors in non-extension fallback
      }
    },

    async remove(key) {
      if (hasChromeStorage()) {
        return new Promise((resolve) => {
          global.chrome.storage.local.remove([key], () => resolve());
        });
      }
      try {
        global.localStorage.removeItem(key);
      } catch (_err) {
        // No-op
      }
    }
  };
})(window);

