(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  function randomNonce() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function normalizeResponse(raw) {
    if (!raw || typeof raw !== 'object') {
      return {
        ok: false,
        status: 503,
        body: { ok: false, code: 'HOST_DISCONNECTED', message: 'DevBridge is reconnecting automatically.' }
      };
    }
    const body = raw.body && typeof raw.body === 'object' ? raw.body : raw;
    const status = typeof raw.status === 'number' ? raw.status : raw.ok ? 200 : 500;
    const ok = typeof raw.ok === 'boolean' ? raw.ok : Boolean(body.ok);
    return { ok, status, body };
  }

  async function call(action, params, accessToken, options) {
    const nm = DevBridge.NativeMessagingService;
    if (!nm || typeof nm.send !== 'function') {
      return {
        ok: false,
        status: 503,
        body: {
          ok: false,
          code: 'SETUP_REQUIRED',
          message: 'DevBridge setup is incomplete. Select Repair Setup to continue.'
        }
      };
    }
    const auth = {};
    if (accessToken) {
      auth.accessToken = accessToken;
      auth.nonce = randomNonce();
      auth.timestamp = Date.now();
    }
    const raw = await nm.send(action, params || {}, auth, options);
    return normalizeResponse(raw);
  }

  /**
   * Typed RPC facade over Edge Native Messaging (`com.devbridge.ai.host`).
   * Covers all 23 unified DevBridge backend operations with zero localhost HTTP calls.
   */
  DevBridge.BackendService = {
    call,
    health: () => call('health.get', {}),
    status: (token) => call('status.get', {}, token),
    pairingChallenge: (token) => call('pairing.challenge', {}, token),
    pairingVerify: (token, params) => call('pairing.verify', params, token),
    pairingRevoke: (token, params) => call('pairing.revoke', params || {}, token),
    connectionsStatus: (token) => call('connections.status', {}, token),
    connectionsDisconnect: (token, provider, opts) =>
      call('connections.disconnect', { provider }, token, opts),
    connectionsConnect: (token, provider) =>
      call('connections.connect', { provider }, token),
    connectionsVerify: (token, provider, explicitConnect) =>
      call('connections.verify', { provider, explicitConnect: Boolean(explicitConnect) }, token),
    workspaceValidate: (token, params) => call('workspace.validate', params, token),
    workspaceBrowse: (token) => call('workspace.browse', { approvedByUser: true }, token),
    workspaceAuthorize: (token, params) => call('workspace.authorize', params, token),
    projectLifecycle: (token, params) => call('project.lifecycle', params, token),
    projectOrchestrate: (token, params) => call('project.orchestrate', params, token),
    projectCancel: (token, params) => call('project.cancel', params, token),
    projectLogs: (token, projectId) => call('project.logs', { projectId }, token),
    projectProgress: (token, projectId) => call('project.progress', { projectId }, token),
    projectLegacyAudit: (token, projectId) => call('project.legacy_audit', { projectId }, token),
    approvalConsume: (token, params) => call('approval.consume', params, token),
    recoveryRun: (token, projectId) => call('recovery.run', { projectId }, token),
    taskRecoveryPreflight: (token, params) => call('task.recovery.preflight', params, token),
    taskRecoveryAuthorize: (token, params) => call('task.recovery.authorize', params, token),
    taskRecoveryCancel: (token, grantId) => call('task.recovery.cancel', { grantId }, token),
    briefReconcilePreview: (token, params) => call('brief.reconcile.preview', params, token),
    briefReconcileApply: (token, params) => call('brief.reconcile.apply', params, token),
    briefReconcileRollback: (token, params) => call('brief.reconcile.rollback', params, token),
    checkReadiness: (token, params) => call('readiness.check', params || {}, token),
    verifyExistingWork: (token, params) => call('recovery.verify_existing', params || {}, token)
  };
})(window);

