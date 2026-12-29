import assert from 'node:assert/strict';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Installs a strict offline network boundary asserting no non-loopback HTTP requests are issued.
 * Loopback URLs forward to `loopbackFetch` (or `routeHandler` if supplied).
 */
export function createOfflineFetchGuard({ routeHandler, loopbackFetch = globalThis.fetch } = {}) {
  const blockedUrls = [];
  const localCalls = [];

  const guardedFetch = async (url, init = {}) => {
    const uStr = String(url);
    if (isLoopbackUrl(uStr)) {
      localCalls.push(uStr);
      return loopbackFetch(url, init);
    }
    if (typeof routeHandler === 'function') {
      const handled = await routeHandler(uStr, init);
      if (handled !== undefined) {
        return handled;
      }
    }
    blockedUrls.push(uStr);
    throw new Error(`NON_LOOPBACK_NETWORK_FORBIDDEN in offline test: ${uStr}`);
  };

  return {
    fetch: guardedFetch,
    getBlockedUrls: () => [...blockedUrls],
    getLocalCalls: () => [...localCalls],
    assertZeroLiveCalls: () => {
      assert.equal(
        blockedUrls.length,
        0,
        `Offline test attempted disallowed external network request(s): ${blockedUrls.join(', ')}`
      );
    }
  };
}

