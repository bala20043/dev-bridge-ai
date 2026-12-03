(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  document.addEventListener('DOMContentLoaded', async () => {
    await DevBridge.State.init();
    DevBridge.Router.init();
  });
})(window);

