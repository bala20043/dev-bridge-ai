(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});

  const state = {
    users: [
      {
        id: 'USR-1001',
        email: 'aarav.student@example.test',
        registeredAt: '2026-11-18T09:10:00Z',
        status: 'Active',
        plan: 'Free',
        projectsCreated: 1,
        tokensAllocated: 100000,
        tokensConsumed: 24500,
        validity: 'Trial (1 lifetime project)'
      },
      {
        id: 'USR-1002',
        email: 'meera.designer@example.test',
        registeredAt: '2026-11-21T14:25:00Z',
        status: 'Active',
        plan: 'Premium',
        projectsCreated: 3,
        tokensAllocated: 1000000,
        tokensConsumed: 192400,
        validity: 'Valid until 2026-12-21'
      },
      {
        id: 'USR-1003',
        email: 'rohan.builder@example.test',
        registeredAt: '2026-11-26T11:40:00Z',
        status: 'Active',
        plan: 'Free',
        projectsCreated: 1,
        tokensAllocated: 100000,
        tokensConsumed: 100000,
        validity: 'Trial exhausted (0 tokens left)'
      },
      {
        id: 'USR-1004',
        email: 'kavya.trial@example.test',
        registeredAt: '2026-11-29T17:05:00Z',
        status: 'Suspended',
        plan: 'Free',
        projectsCreated: 1,
        tokensAllocated: 100000,
        tokensConsumed: 15200,
        validity: 'Suspended (Sample)'
      }
    ],

    payments: [
      {
        id: 'PAY-9001',
        userEmail: 'aarav.student@example.test',
        requestedPlan: 'Premium Monthly',
        amount: 199,
        utr: '431988102938',
        receiptImage: 'assets/sample-receipt-preview.svg',
        submittedAt: '2026-12-03T11:20:00Z',
        status: 'Pending',
        bankVerified: false,
        note: ''
      },
      {
        id: 'PAY-9002',
        userEmail: 'rohan.builder@example.test',
        requestedPlan: 'Premium Monthly',
        amount: 199,
        utr: '431988102938',
        receiptImage: 'assets/sample-receipt-preview.svg',
        submittedAt: '2026-12-03T12:05:00Z',
        status: 'Pending',
        bankVerified: false,
        note: 'Flagged in sample data: duplicate UTR matches PAY-9001.'
      },
      {
        id: 'PAY-9000',
        userEmail: 'meera.designer@example.test',
        requestedPlan: 'Premium Monthly',
        amount: 199,
        utr: '431900554412',
        receiptImage: 'assets/sample-receipt-preview.svg',
        submittedAt: '2026-11-21T14:15:00Z',
        status: 'Approved',
        bankVerified: true,
        note: 'Sample historical verified payment.'
      }
    ],

    plansConfig: {
      freeTokens: 100000,
      freeLifetimeProjects: 1,
      premiumPriceInr: 199,
      premiumMonthlyTokens: 1000000,
      premiumMonthlyProjects: 10,
      freeConcurrentLimit: 1,
      premiumConcurrentLimit: 3,
      subscriptionDays: 30
    },

    auditLogs: [
      {
        id: 'AUD-501',
        action: 'Approve Payment (Sample)',
        affectedAccount: 'meera.designer@example.test',
        adminIdentity: 'admin-preview@devbridge.local (Demo)',
        timestamp: '2026-11-21T14:22:00Z',
        previousValue: 'Free Plan (100,000 tokens)',
        updatedValue: 'Premium Plan (1,000,000 tokens)',
        result: 'Success'
      },
      {
        id: 'AUD-502',
        action: 'Suspend Account (Sample)',
        affectedAccount: 'kavya.trial@example.test',
        adminIdentity: 'admin-preview@devbridge.local (Demo)',
        timestamp: '2026-11-30T08:45:00Z',
        previousValue: 'Active',
        updatedValue: 'Suspended',
        result: 'Success'
      }
    ],

    settings: {
      adminDisplayName: 'Platform Owner (Preview Only)',
      adminEmailDisplay: 'admin-preview@devbridge.local',
      receiverName: 'DevBridge AI (Owner QR Pending)',
      premiumPriceInr: 199,
      supportContact: 'support@devbridge.example',
      privacyPolicyText: 'Phase 1 local preview privacy summary.',
      termsText: 'Phase 1 local preview terms summary.'
    }
  };

  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  const listeners = new Set();

  DevBridgeAdmin.DataService = {
    getState() {
      return state;
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    notify() {
      for (const fn of listeners) fn(state);
    },

    recordAudit(action, affectedAccount, previousValue, updatedValue, result) {
      state.auditLogs.unshift({
        id: `AUD-${Date.now().toString().slice(-5)}`,
        action,
        affectedAccount,
        adminIdentity: `${state.settings.adminEmailDisplay} (Demo Preview)`,
        timestamp: new Date().toISOString(),
        previousValue: String(previousValue),
        updatedValue: String(updatedValue),
        result: result || 'Success (Demo)'
      });
    },

    getDashboardMetrics() {
      const freeUsers = state.users.filter((u) => u.plan === 'Free').length;
      const premiumUsers = state.users.filter((u) => u.plan === 'Premium').length;
      const activeSubs = state.users.filter((u) => u.plan === 'Premium' && u.status === 'Active').length;
      const pendingPayments = state.payments.filter((p) => p.status === 'Pending').length;
      const totalProjects = state.users.reduce((acc, u) => acc + u.projectsCreated, 0);
      const totalTokensUsed = state.users.reduce((acc, u) => acc + u.tokensConsumed, 0);
      const approvedRevenue = state.payments
        .filter((p) => p.status === 'Approved')
        .reduce((acc, p) => acc + Number(p.amount || 0), 0);

      return {
        totalUsers: state.users.length,
        freeUsers,
        premiumUsers,
        activeSubs,
        pendingPayments,
        totalProjects,
        totalTokensUsed,
        approvedRevenue
      };
    },

    hasDuplicateUtr(payment) {
      return state.payments.filter((p) => p.utr === payment.utr).length > 1;
    },

    allocateTokens(userId, extraTokens) {
      const user = state.users.find((u) => u.id === userId);
      if (!user) return;
      const prev = user.tokensAllocated;
      user.tokensAllocated += Number(extraTokens || 0);
      this.recordAudit('Allocate Tokens (Demo)', user.email, prev, user.tokensAllocated, 'Success (Demo)');
      this.notify();
    },

    changeUserPlan(userId, nextPlan) {
      const user = state.users.find((u) => u.id === userId);
      if (!user) return;
      const prev = user.plan;
      user.plan = nextPlan;
      if (nextPlan === 'Premium') {
        user.tokensAllocated = state.plansConfig.premiumMonthlyTokens;
        user.validity = `${state.plansConfig.subscriptionDays} days (Demo)`;
      } else {
        user.tokensAllocated = state.plansConfig.freeTokens;
        user.validity = 'Trial (1 lifetime project)';
      }
      this.recordAudit('Change Plan (Demo)', user.email, prev, nextPlan, 'Success (Demo)');
      this.notify();
    },

    setUserStatus(userId, nextStatus) {
      const user = state.users.find((u) => u.id === userId);
      if (!user) return;
      const prev = user.status;
      user.status = nextStatus;
      this.recordAudit(
        nextStatus === 'Suspended' ? 'Suspend Account (Demo)' : 'Restore Account (Demo)',
        user.email,
        prev,
        nextStatus,
        'Success (Demo)'
      );
      this.notify();
    },

    async loadFromSupabase(session) {
      if (!session || !session.accessToken) return { ok: false };
      const headers = {
        apikey: 'sb_publishable_py1EAH_XlYfDfUUAuORDCw_adBXunfj',
        Authorization: `Bearer ${session.accessToken}`,
        'Content-Type': 'application/json'
      };
      const base = 'https://szupymtumvpuujqzdvaa.supabase.co';
      const [profRes, subRes, walRes, payRes] = await Promise.all([
        global.fetch(`${base}/rest/v1/profiles?select=id,email,display_name,role,created_at&order=created_at.desc`, { headers }),
        global.fetch(`${base}/rest/v1/subscriptions?select=user_id,plan_tier,status,monthly_token_limit,free_projects_created,period_end`, { headers }),
        global.fetch(`${base}/rest/v1/token_wallets?select=user_id,balance,lifetime_granted,lifetime_consumed`, { headers }),
        global.fetch(`${base}/rest/v1/upi_payments?select=id,user_id,utr_reference,amount_inr,plan_tier,status,proof_storage_path,admin_note,created_at&order=created_at.desc`, { headers })
      ]);

      if (!profRes.ok) return { ok: false };
      const profiles = await profRes.json().catch(() => []);
      const subs = subRes.ok ? await subRes.json().catch(() => []) : [];
      const wallets = walRes.ok ? await walRes.json().catch(() => []) : [];
      const payments = payRes.ok ? await payRes.json().catch(() => []) : [];

      const subByUser = new Map(subs.map((s) => [s.user_id, s]));
      const walletByUser = new Map(wallets.map((w) => [w.user_id, w]));
      const emailByUser = new Map(profiles.map((p) => [p.id, p.email || p.display_name || p.id]));

      state.users = profiles.map((p) => {
        const sub = subByUser.get(p.id) || {};
        const wal = walletByUser.get(p.id) || {};
        return {
          id: p.id,
          email: p.email || p.display_name || p.id,
          registeredAt: p.created_at,
          status: sub.status === 'active' ? 'Active' : 'Inactive',
          plan: sub.plan_tier === 'premium' ? 'Premium' : 'Free',
          projectsCreated: Number(sub.free_projects_created || 0),
          tokensAllocated: Number(sub.monthly_token_limit || 100000),
          tokensConsumed: Number(wal.lifetime_consumed || 0),
          validity: sub.period_end ? `Valid until ${String(sub.period_end).slice(0, 10)}` : 'Trial (1 lifetime project)'
        };
      });

      state.payments = payments.map((pay) => ({
        id: pay.id,
        userEmail: emailByUser.get(pay.user_id) || pay.user_id,
        requestedPlan: 'Premium Monthly',
        amount: pay.amount_inr,
        utr: pay.utr_reference,
        receiptImage: pay.proof_storage_path || 'assets/sample-receipt-preview.svg',
        submittedAt: pay.created_at,
        status: pay.status === 'approved' ? 'Approved' : pay.status === 'rejected' ? 'Rejected' : 'Pending',
        bankVerified: pay.status === 'approved',
        note: pay.admin_note || ''
      }));

      this.notify();
      return { ok: true };
    },

    async decidePayment(paymentId, decision, note) {
      const authCheck = DevBridgeAdmin.AuthService && DevBridgeAdmin.AuthService.verifyActiveAdminSession
        ? await DevBridgeAdmin.AuthService.verifyActiveAdminSession()
        : { ok: false };

      if (authCheck.ok && authCheck.session) {
        const res = await global.fetch('https://szupymtumvpuujqzdvaa.supabase.co/rest/v1/rpc/review_upi_payment', {
          method: 'POST',
          headers: {
            apikey: 'sb_publishable_py1EAH_XlYfDfUUAuORDCw_adBXunfj',
            Authorization: `Bearer ${authCheck.session.accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            p_payment_id: paymentId,
            p_decision: decision === 'Approved' ? 'approved' : 'rejected',
            p_admin_note: note || ''
          })
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          return { ok: false, message: payload.message || 'Server rejected payment review.' };
        }
        await this.loadFromSupabase(authCheck.session);
        return { ok: true, payment: payload };
      }

      const pay = state.payments.find((p) => p.id === paymentId);
      if (!pay) return { ok: false };
      const prev = pay.status;
      pay.status = decision;
      pay.bankVerified = decision === 'Approved';
      pay.note = note || '';
      if (decision === 'Approved') {
        const user = state.users.find((u) => u.email === pay.userEmail);
        if (user && user.plan !== 'Premium') {
          user.plan = 'Premium';
          user.tokensAllocated = state.plansConfig.premiumMonthlyTokens;
          user.validity = `${state.plansConfig.subscriptionDays} days`;
        }
      }
      this.recordAudit(`Payment ${decision}`, `${pay.userEmail} (UTR: ${pay.utr})`, prev, decision, 'Success');
      this.notify();
      return { ok: true };
    },

    savePlansConfig(nextCfg) {
      const prev = clone(state.plansConfig);
      Object.assign(state.plansConfig, nextCfg);
      this.recordAudit(
        'Update Plans Config (Demo)',
        'Global Plans',
        `Free:${prev.freeTokens}, Premium:₹${prev.premiumPriceInr}`,
        `Free:${nextCfg.freeTokens}, Premium:₹${nextCfg.premiumPriceInr}`,
        'Success (Demo)'
      );
      this.notify();
    }
  };
})(window);

