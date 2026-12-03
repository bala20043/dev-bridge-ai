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

    decidePayment(paymentId, decision, note) {
      const pay = state.payments.find((p) => p.id === paymentId);
      if (!pay) return;
      const prev = pay.status;
      pay.status = decision;
      pay.bankVerified = decision === 'Approved';
      pay.note = note || '';
      if (decision === 'Approved') {
        const user = state.users.find((u) => u.email === pay.userEmail);
        if (user && user.plan !== 'Premium') {
          user.plan = 'Premium';
          user.tokensAllocated = state.plansConfig.premiumMonthlyTokens;
          user.validity = `${state.plansConfig.subscriptionDays} days (Demo)`;
        }
      }
      this.recordAudit(
        `Payment ${decision} (Demo)`,
        `${pay.userEmail} (UTR: ${pay.utr})`,
        prev,
        decision,
        'Success (Demo)'
      );
      this.notify();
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

