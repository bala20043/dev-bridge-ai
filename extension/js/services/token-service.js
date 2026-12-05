(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  function getSupabaseConfig() {
    return (DevBridge.Config && DevBridge.Config.SUPABASE) || null;
  }

  async function supabaseGet(path, accessToken) {
    const cfg = getSupabaseConfig();
    if (!cfg || !cfg.URL || !cfg.PUBLISHABLE_KEY) {
      return { ok: false, data: [] };
    }
    const res = await global.fetch(`${cfg.URL}${path}`, {
      method: 'GET',
      headers: {
        apikey: cfg.PUBLISHABLE_KEY,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      }
    });
    const data = await res.json().catch(() => []);
    return { ok: res.ok, data };
  }

  DevBridge.TokenService = {
    getSummary() {
      const s = DevBridge.State.get();
      const allocated = Math.max(0, Number(s.tokens.allocated || 0));
      const used = Math.max(0, Number(s.tokens.used || 0));
      const remaining =
        typeof s.tokens.remaining === 'number'
          ? Math.max(0, s.tokens.remaining)
          : Math.max(0, allocated - used);
      const percentUsed = allocated > 0 ? Math.min(100, Math.round((used / allocated) * 100)) : 100;
      const isLow = remaining > 0 && percentUsed >= 80;
      const isExhausted = remaining <= 0;

      return {
        allocated,
        used,
        remaining,
        percentUsed,
        isLow,
        isExhausted,
        providerTokens: s.providerTokens || { input: 0, cached: 0, output: 0 }
      };
    },

    async syncWalletAndLedger() {
      const s = DevBridge.State.get();
      if (!s || !s.auth || s.auth.status !== 'signed_in') {
        return { ok: false, code: 'NOT_SIGNED_IN' };
      }
      const myGen =
        DevBridge.State && typeof DevBridge.State.getAuthGeneration === 'function'
          ? DevBridge.State.getAuthGeneration()
          : 0;
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED' };
      }
      const activeUid = session.userId;
      const isSameAccountSession = () => {
        const cur = DevBridge.State.get();
        const curGen =
          DevBridge.State && typeof DevBridge.State.getAuthGeneration === 'function'
            ? DevBridge.State.getAuthGeneration()
            : myGen;
        const curUid = cur && cur.auth && ((cur.auth.user && cur.auth.user.id) || cur.auth.userId);
        return cur && cur.auth && cur.auth.status === 'signed_in' && curUid === activeUid && curGen === myGen;
      };
      const uid = encodeURIComponent(session.userId);
      let walletRes, subRes, ledgerRes;
      try {
        [walletRes, subRes, ledgerRes] = await Promise.all([
          supabaseGet(`/rest/v1/token_wallets?user_id=eq.${uid}&select=balance,lifetime_granted,lifetime_consumed`, session.accessToken),
          supabaseGet(`/rest/v1/subscriptions?user_id=eq.${uid}&select=plan_tier,status,monthly_token_limit,project_limit,active_sessions_limit,free_projects_created,premium_projects_created_in_period,period_end`, session.accessToken),
          supabaseGet(`/rest/v1/token_ledger?user_id=eq.${uid}&select=id,project_id,task_id,source,delta_tokens,input_tokens,cached_input_tokens,output_tokens,provider_name,created_at&order=created_at.desc&limit=50`, session.accessToken)
        ]);
      } catch (err) {
        if (isSameAccountSession()) {
          await DevBridge.State.update((draft) => {
            const prevSuccess = draft.syncStatus && draft.syncStatus.lastSuccessAt ? draft.syncStatus.lastSuccessAt : null;
            draft.syncStatus = {
              stale: true,
              lastError: err instanceof Error ? err.message : 'Failed to refresh wallet ledger',
              lastAttemptAt: new Date().toISOString(),
              lastSuccessAt: prevSuccess
            };
          });
        }
        return { ok: false, stale: true, code: 'WALLET_SYNC_FAILED' };
      }

      if (!isSameAccountSession()) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE' };
      }
      if (!walletRes.ok) {
        await DevBridge.State.update((draft) => {
          const prevSuccess = draft.syncStatus && draft.syncStatus.lastSuccessAt ? draft.syncStatus.lastSuccessAt : null;
          draft.syncStatus = {
            stale: true,
            lastError: 'Could not refresh DevBridge credit wallet.',
            lastAttemptAt: new Date().toISOString(),
            lastSuccessAt: prevSuccess
          };
        });
        return { ok: false, stale: true, code: 'WALLET_SYNC_FAILED' };
      }

      const wallet = Array.isArray(walletRes.data) ? walletRes.data[0] : null;
      const sub = Array.isArray(subRes.data) ? subRes.data[0] : null;
      const ledger = Array.isArray(ledgerRes.data) ? ledgerRes.data : [];

      const providerTotals = ledger.reduce(
        (acc, row) => {
          acc.input += Number(row.input_tokens || 0);
          acc.cached += Number(row.cached_input_tokens || 0);
          acc.output += Number(row.output_tokens || 0);
          return acc;
        },
        { input: 0, cached: 0, output: 0 }
      );

      await DevBridge.State.update((draft) => {
        if (sub) {
          draft.plan = sub.plan_tier || 'free';
          draft.lifetimeProjectsCreated = Number(sub.free_projects_created || 0);
          draft.monthlyProjectsCreated = Number(sub.premium_projects_created_in_period || 0);
          if (sub.period_end) {
            draft.subscriptionValidity = `Valid until ${String(sub.period_end).slice(0, 10)}`;
          } else {
            draft.subscriptionValidity =
              draft.plan === 'free'
                ? 'Credit-based (Free tier: active while DevBridge credits remain)'
                : 'Active';
          }
        }
        if (wallet) {
          const allocated = (sub && Number(sub.monthly_token_limit)) || 100000;
          draft.tokens = {
            allocated,
            used: Number(wallet.lifetime_consumed || 0),
            remaining: Number(wallet.balance || 0)
          };
        }
        draft.providerTokens = providerTotals;
        draft.tokenHistory = ledger.map((row) => {
          const proj = (draft.projects || []).find((p) => p.id === row.project_id);
          const creditsDelta = Number(row.delta_tokens || 0);
          const opLabel =
            row.source === 'antigravity_run'
              ? 'Antigravity Execution'
              : row.source === 'codex_exec'
                ? 'Codex Planning / Review'
                : String(row.source || 'Credit Adjustment');
          return {
            id: row.id,
            projectId: row.project_id || null,
            projectName: proj ? proj.name : row.project_id || 'Account Wallet',
            operation: opLabel,
            tokensUsed: creditsDelta < 0 ? Math.abs(creditsDelta) : 0,
            source: row.source,
            creditsDelta,
            providerName: row.provider_name || 'devbridge_system',
            providerInputTokens: Number(row.input_tokens || 0),
            providerOutputTokens: Number(row.output_tokens || 0),
            createdAt: row.created_at,
            timestamp: row.created_at
          };
        });
      });

      return { ok: true, wallet, subscription: sub, ledgerCount: ledger.length };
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
