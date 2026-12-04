(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  DevBridge.TokenService = {
    getSummary() {
      const s = DevBridge.State.get();
      const allocated = Math.max(0, Number(s.tokens.allocated || 0));
      const used = Math.max(0, Math.min(allocated, Number(s.tokens.used || 0)));
      const remaining = Math.max(0, allocated - used);
      const percentUsed = allocated > 0 ? Math.round((used / allocated) * 100) : 100;
      const isLow = remaining > 0 && percentUsed >= 80;
      const isExhausted = remaining <= 0;

      return {
        allocated,
        used,
        remaining,
        percentUsed,
        isLow,
        isExhausted
      };
    },

    async previewLowTokens() {
      const current = DevBridge.State.get();
      if (current && current.auth && current.auth.status === 'signed_in') {
        return { ok: false, code: 'DEMO_DISABLED_WHEN_SIGNED_IN' };
      }
      await DevBridge.State.update((draft) => {
        const allocated = draft.tokens.allocated || 100000;
        draft.tokens.used = Math.round(allocated * 0.88);
      });
    },

    async previewTokenExhaustion() {
      const current = DevBridge.State.get();
      if (current && current.auth && current.auth.status === 'signed_in') {
        return { ok: false, code: 'DEMO_DISABLED_WHEN_SIGNED_IN' };
      }
      await DevBridge.State.update((draft) => {
        const allocated = draft.tokens.allocated || 100000;
        draft.tokens.used = allocated;
      });
    },

    async resetDemoUsage() {
      const current = DevBridge.State.get();
      if (current && current.auth && current.auth.status === 'signed_in') {
        return { ok: false, code: 'DEMO_DISABLED_WHEN_SIGNED_IN' };
      }
      await DevBridge.State.update((draft) => {
        const planCfg = DevBridge.Config.PLANS[draft.plan] || DevBridge.Config.PLANS.free;
        draft.tokens.allocated = planCfg.tokens;
        draft.tokens.used = 0;
      });
    }
  };
})(window);

