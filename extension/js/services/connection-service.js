(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  DevBridge.ConnectionService = {
    async testConnection(provider) {
      await new Promise((resolve) => global.setTimeout(resolve, 400));
      const now = new Date().toISOString();
      const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';
      const msg = `Phase 1 Check: ${label} MCP integration package is not installed yet. Real connection verification activates in Phase 2.`;

      await DevBridge.State.update((draft) => {
        draft.connections[provider].lastVerified = now;
        draft.connections[provider].error = msg;
        draft.connections[provider].status = 'Not Connected';
        draft.connections[provider].previewConnected = false;
      });

      return { ok: false, message: msg };
    },

    async togglePreviewState(provider) {
      const now = new Date().toISOString();
      await DevBridge.State.update((draft) => {
        const current = draft.connections[provider];
        const nextPreview = !current.previewConnected;
        current.previewConnected = nextPreview;
        current.status = nextPreview ? 'Preview Connected (Demo)' : 'Not Connected';
        current.lastVerified = nextPreview ? now : current.lastVerified;
        current.error = nextPreview
          ? 'UI Preview Mode only — no live AI connection is open.'
          : 'Disconnected in demo UI.';
        if (provider === 'antigravity') {
          current.version = nextPreview ? 'Preview UI (Demo)' : 'Not detected (Phase 1)';
        }
      });
    },

    async disconnect(provider) {
      await DevBridge.State.update((draft) => {
        draft.connections[provider].previewConnected = false;
        draft.connections[provider].status = 'Not Connected';
        draft.connections[provider].error = 'Disconnected by user. Reconnect when Phase 2 MCP packages are ready.';
        if (provider === 'antigravity') {
          draft.connections[provider].version = 'Not detected (Phase 1)';
        }
      });
    }
  };
})(window);

