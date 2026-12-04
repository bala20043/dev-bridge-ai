(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  DevBridge.PaymentService = {
    async submitPaymentProof(formData, file) {
      // Never persist or upload actual sensitive payment screenshots in Phase 1
      const now = new Date().toISOString();
      await DevBridge.State.update((draft) => {
        draft.payment = {
          status: 'under_review',
          selectedPlan: 'premium',
          amount: Number(formData.amount || 199),
          utr: String(formData.utr || '').trim().toUpperCase(),
          paymentDate: String(formData.paymentDate || ''),
          fileName: file ? file.name : formData.fileName || 'sample-receipt-preview.svg',
          submittedAt: now,
          correctionReason: ''
        };
      });
      return { ok: true };
    },

    async previewStatus(status) {
      const current = DevBridge.State.get();
      if (current && current.auth && current.auth.status === 'signed_in') {
        return { ok: false, code: 'DEMO_DISABLED_WHEN_SIGNED_IN' };
      }
      const now = new Date().toISOString();
      await DevBridge.State.update((draft) => {
        draft.payment.status = status;
        draft.payment.utr = draft.payment.utr || '431988102938';
        draft.payment.amount = draft.payment.amount || 199;
        draft.payment.paymentDate = draft.payment.paymentDate || '2026-12-03';
        draft.payment.submittedAt = draft.payment.submittedAt || now;

        if (status === 'approved') {
          draft.plan = 'premium';
          draft.tokens.allocated = DevBridge.Config.PLANS.premium.tokens;
          draft.tokens.used = Math.min(draft.tokens.used, draft.tokens.allocated);
          draft.subscriptionValidity = '30 days (Phase 1 Demo Preview)';
        } else {
          draft.plan = 'free';
          draft.tokens.allocated = DevBridge.Config.PLANS.free.tokens;
          draft.tokens.used = Math.min(draft.tokens.used, draft.tokens.allocated);
          draft.subscriptionValidity = 'Trial (No expiry on first free project)';
          if (status === 'needs_correction') {
            draft.payment.correctionReason =
              'Demo Sample Reason: The entered UTR could not be matched with the payment date. Please double-check your UPI receipt before re-submitting.';
          }
        }
      });
    }
  };
})(window);

