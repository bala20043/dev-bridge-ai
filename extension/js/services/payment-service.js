(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  function getSupabaseConfig() {
    return (DevBridge.Config && DevBridge.Config.SUPABASE) || null;
  }

  async function supabaseAuthedFetch(path, accessToken, options) {
    const cfg = getSupabaseConfig();
    if (!cfg || !cfg.URL || !cfg.PUBLISHABLE_KEY) {
      return { ok: false, status: 500, data: { message: 'Supabase configuration missing.' } };
    }
    const res = await global.fetch(`${cfg.URL}${path}`, {
      method: (options && options.method) || 'GET',
      headers: {
        apikey: cfg.PUBLISHABLE_KEY,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: options && options.body ? JSON.stringify(options.body) : undefined
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { message: text };
    }
    return { ok: res.ok, status: res.status, data };
  }

  function mapDbStatusToUi(dbStatus) {
    if (dbStatus === 'approved') return 'approved';
    if (dbStatus === 'rejected') return 'needs_correction';
    return 'under_review';
  }

  DevBridge.PaymentService = {
    async submitPaymentProof(formData, file) {
      const s = DevBridge.State.get();
      const utr = String(formData.utr || '').trim().toUpperCase();
      const amount = Number(formData.amount || 199);
      const paymentDate = String(formData.paymentDate || '');
      const fileName = file ? file.name : formData.fileName || 'receipt.png';

      if (s && s.auth && s.auth.status === 'signed_in') {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (!session.ok) {
          return { ok: false, code: session.code || 'SESSION_EXPIRED', message: session.message || 'Sign in again.' };
        }
        let proofStoragePath = null;
        if (file && file.name) {
          const safeName = String(file.name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'receipt.png';
          proofStoragePath = `${session.userId}/${Date.now()}_${safeName}`;
          if (typeof file.arrayBuffer === 'function') {
            const cfg = getSupabaseConfig();
            const uploadRes = await global.fetch(`${cfg.URL}/storage/v1/object/upi-proofs/${proofStoragePath}`, {
              method: 'POST',
              headers: {
                apikey: cfg.PUBLISHABLE_KEY,
                Authorization: `Bearer ${session.accessToken}`,
                'Content-Type': file.type || 'application/octet-stream',
                'x-upsert': 'false'
              },
              body: file
            });
            if (!uploadRes.ok) {
              return {
                ok: false,
                code: 'PROOF_UPLOAD_FAILED',
                message: 'Could not upload payment proof to private storage.'
              };
            }
          }
        }
        const res = await supabaseAuthedFetch('/rest/v1/rpc/submit_upi_payment', session.accessToken, {
          method: 'POST',
          body: {
            p_utr_reference: utr,
            p_amount_inr: amount,
            p_payment_date: paymentDate,
            p_proof_storage_path: proofStoragePath
          }
        });
        if (!res.ok) {
          const msg = res.data && (res.data.message || res.data.details || res.data.hint) || 'Payment submission failed.';
          const isDup = /duplicate|unique|23505/i.test(msg);
          return {
            ok: false,
            code: isDup ? 'DUPLICATE_UTR' : 'PAYMENT_SUBMIT_FAILED',
            message: isDup ? 'This UTR reference has already been submitted.' : msg
          };
        }
        const row = res.data;
        await DevBridge.State.update((draft) => {
          draft.payment = {
            id: row.id,
            status: mapDbStatusToUi(row.status),
            selectedPlan: row.plan_tier || 'premium',
            amount: row.amount_inr || 199,
            utr: row.utr_reference || utr,
            paymentDate: row.payment_date || paymentDate,
            fileName: row.proof_storage_path || fileName,
            submittedAt: row.created_at || new Date().toISOString(),
            correctionReason: row.admin_note || ''
          };
        });
        return { ok: true, payment: row };
      }

      const now = new Date().toISOString();
      await DevBridge.State.update((draft) => {
        draft.payment = {
          status: 'under_review',
          selectedPlan: 'premium',
          amount,
          utr,
          paymentDate,
          fileName,
          submittedAt: now,
          correctionReason: ''
        };
      });
      return { ok: true };
    },

    async refreshPaymentStatus() {
      const s = DevBridge.State.get();
      if (!s || !s.auth || s.auth.status !== 'signed_in') {
        return { ok: false, code: 'NOT_SIGNED_IN' };
      }
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED' };
      }

      const res = await supabaseAuthedFetch(
        `/rest/v1/upi_payments?user_id=eq.${encodeURIComponent(session.userId)}&order=created_at.desc&limit=1`,
        session.accessToken
      );
      if (!res.ok || !Array.isArray(res.data)) {
        return { ok: false, code: 'PAYMENT_FETCH_FAILED' };
      }
      const latest = res.data[0] || null;
      if (latest) {
        await DevBridge.State.update((draft) => {
          draft.payment = {
            id: latest.id,
            status: mapDbStatusToUi(latest.status),
            selectedPlan: latest.plan_tier || 'premium',
            amount: latest.amount_inr,
            utr: latest.utr_reference,
            paymentDate: latest.payment_date || '',
            fileName: latest.proof_storage_path || '',
            submittedAt: latest.created_at,
            correctionReason: latest.admin_note || ''
          };
        });
      }
      if (DevBridge.TokenService && DevBridge.TokenService.syncWalletAndLedger) {
        await DevBridge.TokenService.syncWalletAndLedger();
      }
      return { ok: true, latest };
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
