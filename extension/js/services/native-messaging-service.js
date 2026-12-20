(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const eventListeners = new Set();
  let testTransport = null;
  let lastRuntimeState = {
    state: 'disconnected',
    connected: false,
    error: ''
  };

  function hasExtensionRuntime() {
    return Boolean(
      global.chrome &&
        global.chrome.runtime &&
        typeof global.chrome.runtime.sendMessage === 'function'
    );
  }

  function genId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID();
    }
    return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  if (hasExtensionRuntime() && global.chrome.runtime.onMessage) {
    try {
      global.chrome.runtime.onMessage.addListener((msg) => {
        if (!msg || msg.__devbridge_event !== true) return;
        if (msg.type === 'runtime.state') {
          lastRuntimeState = {
            state: msg.state || 'disconnected',
            connected: msg.state === 'connected',
            error: msg.error || ''
          };
        }
        for (const fn of eventListeners) {
          try {
            fn(msg);
          } catch {
            // keep other listeners alive
          }
        }
      });
    } catch {
      // non-extension context
    }
  }

  DevBridge.NativeMessagingService = {
    HOST_NAME: 'com.devbridge.ai.host',
    PROTOCOL_VERSION: '1.0',

    setTransportForTests(fn) {
      testTransport = typeof fn === 'function' ? fn : null;
    },

    getLastRuntimeState() {
      return { ...lastRuntimeState };
    },

    subscribeEvents(fn) {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },

    async getHostState() {
      if (testTransport) {
        return { ok: true, state: 'connected', connected: true, error: '' };
      }
      if (!hasExtensionRuntime()) {
        return {
          ok: false,
          state: 'setup_required',
          connected: false,
          error: 'DevBridge setup is incomplete. Select Repair Setup to continue.'
        };
      }
      return await new Promise((resolve) => {
        try {
          global.chrome.runtime.sendMessage(
            { __devbridge_native: true, op: 'getHostState' },
            (resp) => {
              if (global.chrome.runtime.lastError || !resp) {
                resolve({
                  ok: false,
                  state: 'disconnected',
                  connected: false,
                  error:
                    (global.chrome.runtime.lastError && global.chrome.runtime.lastError.message) ||
                    'Background service worker unavailable.'
                });
                return;
              }
              lastRuntimeState = {
                state: resp.state || 'disconnected',
                connected: Boolean(resp.connected),
                error: resp.error || ''
              };
              resolve(resp);
            }
          );
        } catch (err) {
          resolve({
            ok: false,
            state: 'setup_required',
            connected: false,
            error: (err && err.message) || 'Native Messaging unavailable.'
          });
        }
      });
    },

    async reconnect() {
      if (testTransport) return { ok: true, state: 'connected' };
      if (!hasExtensionRuntime()) {
        return {
          ok: false,
          code: 'SETUP_REQUIRED',
          message: 'DevBridge setup is incomplete. Select Repair Setup to continue.'
        };
      }
      return await new Promise((resolve) => {
        global.chrome.runtime.sendMessage(
          { __devbridge_native: true, op: 'reconnect' },
          (resp) => {
            if (global.chrome.runtime.lastError || !resp) {
              resolve({
                ok: false,
                code: 'HOST_DISCONNECTED',
                message: 'DevBridge is reconnecting automatically.'
              });
              return;
            }
            resolve(resp);
          }
        );
      });
    },

    async send(action, params, auth, options) {
      const opts = options || {};
      const envelope = {
        id: opts.id || genId(),
        type: opts.type || 'request',
        action,
        params: params || {},
        auth: auth || {},
        timeoutMs: opts.timeoutMs || 120000
      };

      if (testTransport) {
        return await testTransport(envelope);
      }

      if (!hasExtensionRuntime()) {
        return {
          ok: false,
          status: 503,
          code: 'SETUP_REQUIRED',
          message: 'DevBridge setup is incomplete. Select Repair Setup to continue.',
          body: {
            ok: false,
            code: 'SETUP_REQUIRED',
            message: 'DevBridge setup is incomplete. Select Repair Setup to continue.'
          }
        };
      }

      return await new Promise((resolve) => {
        try {
          global.chrome.runtime.sendMessage(
            { __devbridge_native: true, op: 'request', envelope },
            (resp) => {
              if (global.chrome.runtime.lastError || !resp) {
                const msg =
                  (global.chrome.runtime.lastError && global.chrome.runtime.lastError.message) ||
                  'DevBridge is reconnecting automatically.';
                resolve({
                  ok: false,
                  status: 503,
                  code: 'HOST_DISCONNECTED',
                  message: 'DevBridge is reconnecting automatically.',
                  technicalDetails: msg,
                  body: {
                    ok: false,
                    code: 'HOST_DISCONNECTED',
                    message: 'DevBridge is reconnecting automatically.',
                    technicalDetails: msg
                  }
                });
                return;
              }
              resolve(resp);
            }
          );
        } catch (err) {
          const msg = (err && err.message) || String(err);
          resolve({
            ok: false,
            status: 503,
            code: 'HOST_DISCONNECTED',
            message: 'DevBridge is reconnecting automatically.',
            technicalDetails: msg,
            body: { ok: false, code: 'HOST_DISCONNECTED', message: msg }
          });
        }
      });
    }
  };
})(window);

