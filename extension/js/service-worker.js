(function () {
  'use strict';

  const HOST_NAME = 'com.devbridge.ai.host';
  const PROTOCOL_VERSION = '1.0';
  const DEFAULT_TIMEOUT_MS = 120000;
  const MAX_RECONNECT_DELAY_MS = 15000;
  const BASE_RECONNECT_DELAY_MS = 500;
  const MAX_PENDING_REQUESTS = 128;

  let port = null;
  let hostState = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'setup_required' | 'reconnecting'
  let lastError = '';
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let helloCompleted = false;
  let subscribedEvents = false;

  const pending = new Map(); // id -> { resolve, reject, timer }
  const chunkBuffers = new Map(); // transferId -> { chunks: Map, total, expectedSha256, id }

  function genId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `nm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function broadcastEvent(payload) {
    try {
      chrome.runtime.sendMessage({ __devbridge_event: true, ...payload }, () => {
        // Ignore "Receiving end does not exist" when no popup/dashboard page is open
        void chrome.runtime.lastError;
      });
    } catch {
      // No active listeners
    }
  }

  function setHostState(nextState, errorMessage) {
    hostState = nextState;
    lastError = errorMessage || '';
    broadcastEvent({
      type: 'runtime.state',
      state: hostState,
      error: lastError
    });
  }

  function clearAllPending(code, message) {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({
        ok: false,
        status: 503,
        code,
        message,
        body: { ok: false, code, message }
      });
      pending.delete(id);
    }
    chunkBuffers.clear();
  }

  async function sha256Hex(text) {
    const data = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function isHostMissingError(msg) {
    const lower = String(msg || '').toLowerCase();
    return (
      lower.includes('not found') ||
      lower.includes('specified native messaging host') ||
      lower.includes('no such file')
    );
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    if (hostState === 'setup_required') return;
    reconnectAttempt += 1;
    const delay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      BASE_RECONNECT_DELAY_MS * Math.pow(2, Math.min(reconnectAttempt - 1, 6))
    );
    setHostState('reconnecting', lastError);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      ensureConnected();
    }, delay);
  }

  async function handleIncomingMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'chunk' && msg.transferId) {
      let buf = chunkBuffers.get(msg.transferId);
      if (!buf) {
        buf = {
          chunks: new Map(),
          total: msg.chunkTotal || 1,
          expectedSha256: msg.sha256 || null,
          id: msg.id
        };
        chunkBuffers.set(msg.transferId, buf);
      }
      if (typeof msg.chunkIndex === 'number' && typeof msg.chunkData === 'string') {
        buf.chunks.set(msg.chunkIndex, msg.chunkData);
      }
      if (buf.chunks.size < buf.total) return;

      chunkBuffers.delete(msg.transferId);
      const parts = [];
      for (let i = 0; i < buf.total; i += 1) {
        if (!buf.chunks.has(i)) {
          const entry = pending.get(buf.id);
          if (entry) {
            clearTimeout(entry.timer);
            pending.delete(buf.id);
            entry.resolve({
              ok: false,
              status: 500,
              code: 'MISSING_CHUNK',
              message: `Missing chunk ${i} from DevBridge backend response.`
            });
          }
          return;
        }
        parts.push(buf.chunks.get(i));
      }
      const joined = parts.join('');
      if (buf.expectedSha256) {
        const actual = await sha256Hex(joined);
        if (actual !== buf.expectedSha256) {
          const entry = pending.get(buf.id);
          if (entry) {
            clearTimeout(entry.timer);
            pending.delete(buf.id);
            entry.resolve({
              ok: false,
              status: 500,
              code: 'CHUNK_INTEGRITY_FAILED',
              message: 'Backend response failed integrity check.'
            });
          }
          return;
        }
      }
      try {
        const reassembled = JSON.parse(joined);
        await handleIncomingMessage(reassembled);
      } catch {
        // Ignore malformed reassembled payload
      }
      return;
    }

    if (msg.type === 'event') {
      broadcastEvent({ type: 'backend.event', event: msg.event });
      return;
    }

    if (msg.type === 'hello_ack') {
      helloCompleted = true;
      reconnectAttempt = 0;
      setHostState('connected', '');
      if (!subscribedEvents && port) {
        subscribedEvents = true;
        try {
          port.postMessage({
            protocolVersion: PROTOCOL_VERSION,
            type: 'subscribe',
            id: `sub-${genId()}`
          });
        } catch {
          subscribedEvents = false;
        }
      }
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
      return;
    }

    const entry = pending.get(msg.id);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  }

  function ensureConnected() {
    if (port) return { ok: true };
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.connectNative !== 'function') {
      setHostState('setup_required', 'Native Messaging API is unavailable in this browser context.');
      return { ok: false, code: 'SETUP_REQUIRED', message: lastError };
    }

    setHostState('connecting', '');
    try {
      const nextPort = chrome.runtime.connectNative(HOST_NAME);
      port = nextPort;
      helloCompleted = false;
      subscribedEvents = false;

      nextPort.onMessage.addListener((msg) => {
        void handleIncomingMessage(msg);
      });

      nextPort.onDisconnect.addListener(() => {
        const err = chrome.runtime.lastError && chrome.runtime.lastError.message;
        port = null;
        helloCompleted = false;
        subscribedEvents = false;
        if (isHostMissingError(err)) {
          const friendly = 'DevBridge setup is incomplete. Select Repair Setup to continue.';
          setHostState('setup_required', err || friendly);
          clearAllPending('SETUP_REQUIRED', friendly);
        } else {
          const msg = err || 'DevBridge backend disconnected unexpectedly.';
          clearAllPending('HOST_DISCONNECTED', 'DevBridge is reconnecting automatically.');
          lastError = msg;
          scheduleReconnect();
        }
      });

      // Perform protocol version handshake immediately
      const helloId = `hello-${genId()}`;
      nextPort.postMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: 'hello',
        id: helloId,
        auth: {
          origin: `chrome-extension://${chrome.runtime.id}`
        }
      });
      return { ok: true };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      port = null;
      if (isHostMissingError(msg)) {
        setHostState('setup_required', msg);
        return {
          ok: false,
          code: 'SETUP_REQUIRED',
          message: 'DevBridge setup is incomplete. Select Repair Setup to continue.',
          technicalDetails: msg
        };
      }
      setHostState('reconnecting', msg);
      scheduleReconnect();
      return {
        ok: false,
        code: 'HOST_CONNECT_FAILED',
        message: 'DevBridge is reconnecting automatically.',
        technicalDetails: msg
      };
    }
  }

  function sendNativeRequest(envelope) {
    return new Promise((resolve) => {
      if (pending.size >= MAX_PENDING_REQUESTS) {
        resolve({
          ok: false,
          status: 429,
          code: 'QUEUE_FULL',
          message: 'Too many concurrent DevBridge requests. Please wait a moment.'
        });
        return;
      }

      const conn = ensureConnected();
      if (!conn.ok) {
        resolve({
          ok: false,
          status: 503,
          code: conn.code || 'SETUP_REQUIRED',
          message: conn.message,
          technicalDetails: conn.technicalDetails || lastError
        });
        return;
      }

      const id = envelope.id || genId();
      const timeoutMs = Math.min(envelope.timeoutMs || DEFAULT_TIMEOUT_MS, 600000);
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({
          ok: false,
          status: 504,
          code: 'REQUEST_TIMEOUT',
          message: 'DevBridge backend took too long to respond. Please try again.'
        });
      }, timeoutMs);

      pending.set(id, { resolve, timer });
      try {
        port.postMessage({
          protocolVersion: PROTOCOL_VERSION,
          type: envelope.type || 'request',
          id,
          action: envelope.action,
          params: envelope.params || {},
          auth: {
            ...(envelope.auth || {}),
            origin: `chrome-extension://${chrome.runtime.id}`
          },
          timeoutMs
        });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        const msg = err && err.message ? err.message : String(err);
        resolve({
          ok: false,
          status: 503,
          code: 'HOST_DISCONNECTED',
          message: 'DevBridge is reconnecting automatically.',
          technicalDetails: msg
        });
        port = null;
        scheduleReconnect();
      }
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.__devbridge_native !== true) return false;

    if (message.op === 'getHostState') {
      sendResponse({
        ok: true,
        hostName: HOST_NAME,
        protocolVersion: PROTOCOL_VERSION,
        state: hostState,
        connected: Boolean(port && helloCompleted),
        error: lastError
      });
      return false;
    }

    if (message.op === 'reconnect') {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (hostState === 'setup_required') {
        hostState = 'disconnected';
      }
      reconnectAttempt = 0;
      if (port) {
        try {
          port.disconnect();
        } catch {
          // ignore
        }
        port = null;
      }
      const res = ensureConnected();
      sendResponse({ ok: res.ok, state: hostState, error: lastError, code: res.code, message: res.message });
      return false;
    }

    if (message.op === 'request') {
      void sendNativeRequest(message.envelope || {}).then(sendResponse);
      return true; // keep async message channel open
    }

    if (message.op === 'cancel' && message.targetId && port) {
      try {
        port.postMessage({
          protocolVersion: PROTOCOL_VERSION,
          type: 'cancel',
          id: `cancel-${genId()}`,
          targetId: message.targetId
        });
      } catch {
        // ignore
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  chrome.runtime.onStartup.addListener(() => {
    ensureConnected();
  });

  chrome.runtime.onInstalled.addListener(() => {
    ensureConnected();
  });
})();

