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
