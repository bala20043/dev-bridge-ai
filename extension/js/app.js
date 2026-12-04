(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  document.addEventListener('DOMContentLoaded', async () => {
    await DevBridge.State.init();
    const s = DevBridge.State.get();
    if (s && s.auth && s.auth.status === 'signed_in' && DevBridge.AuthService) {
      await DevBridge.AuthService.ensureValidSession();
    }
    DevBridge.Router.init();
  });
})(window);

