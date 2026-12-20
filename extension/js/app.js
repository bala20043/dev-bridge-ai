(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  document.addEventListener('DOMContentLoaded', async () => {
    await DevBridge.State.init();
    const s = DevBridge.State.get();
    if (s && s.auth && s.auth.status === 'signed_in' && DevBridge.AuthService) {
      const session = await DevBridge.AuthService.ensureValidSession();
      if (session && session.ok) {
        const syncJobs = [];
        if (DevBridge.ProjectService && typeof DevBridge.ProjectService.syncFromSupabase === 'function') {
          syncJobs.push(DevBridge.ProjectService.syncFromSupabase());
        }
        if (DevBridge.TokenService && typeof DevBridge.TokenService.syncWalletAndLedger === 'function') {
          syncJobs.push(DevBridge.TokenService.syncWalletAndLedger());
        }
        if (DevBridge.PaymentService && typeof DevBridge.PaymentService.refreshPaymentStatus === 'function') {
          syncJobs.push(DevBridge.PaymentService.refreshPaymentStatus());
        }
        await Promise.allSettled(syncJobs);
        if (DevBridge.NativeMessagingService && typeof DevBridge.NativeMessagingService.subscribeEvents === 'function') {
          DevBridge.NativeMessagingService.subscribeEvents((ev) => {
            if (!ev || ev.type !== 'runtime.state') return;
            if (ev.state === 'setup_required' || ev.state === 'reconnecting') {
              void DevBridge.State.update((draft) => {
                draft.connections = draft.connections || {};
                draft.connections.bridge = {
                  ...(draft.connections.bridge || {}),
                  status: ev.state === 'setup_required' ? 'Setup Required' : 'Reconnecting',
                  error:
                    ev.state === 'setup_required'
                      ? 'DevBridge setup is incomplete. Select Repair Setup to continue.'
                      : 'DevBridge is reconnecting automatically.',
                  technicalDetails: ev.error || ''
                };
              });
            }
          });
        }
        if (DevBridge.ConnectionService) {
          if (typeof DevBridge.ConnectionService.hydrateManualPreferences === 'function') {
            await DevBridge.ConnectionService.hydrateManualPreferences().catch(() => {});
          }
          if (typeof DevBridge.ConnectionService.refreshAllConnections === 'function') {
            void DevBridge.ConnectionService.refreshAllConnections().catch(() => {});
          }
        }
      }
    }
    DevBridge.Router.init();
  });
})(window);
