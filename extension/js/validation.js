(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const ALLOWED_PROOF_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
  const MAX_PROOF_BYTES = 5 * 1024 * 1024; // 5 MB
  const DEFAULT_PREMIUM_PRICE_INR = 199;

  function toLocalYmd(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function isValidYmdCalendarDate(str) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
      return false;
    }
    const utc = new Date(Date.UTC(year, month - 1, day));
    return (
      utc.getUTCFullYear() === year &&
      utc.getUTCMonth() === month - 1 &&
      utc.getUTCDate() === day
    );
  }

  DevBridge.Validation = {
    ALLOWED_PROOF_TYPES,
    MAX_PROOF_BYTES,
    toLocalYmd,
    isValidYmdCalendarDate,

    validateProjectStep1(data) {
      const errors = {};
      const name = String(data.name || '').trim();
      const folderRef = String(data.folderRef || '').trim();
      const description = String(data.description || '').trim();
      const features = String(data.features || '').trim();
      const projectType = String(data.projectType || '').trim();
      const targetDuration = String(data.targetDuration || '').trim();
      const customDuration = String(data.customDuration || '').trim();

      if (name.length < 3 || name.length > 80) {
        errors.name = 'Please enter a project name between 3 and 80 characters.';
      }
      if (!folderRef || folderRef.length < 2) {
        errors.folderRef = 'Please enter a folder name or path reference (for example: my-website-app).';
      }
      if (description.length < 15) {
        errors.description = 'Please describe what you want to build in at least 15 characters.';
      }
      if (features.length < 10) {
        errors.features = 'Please list at least one main feature you want included.';
      }
      if (!projectType) {
        errors.projectType = 'Please choose a project type.';
      }
      if (targetDuration === 'Custom duration') {
        const mins = Number(customDuration);
        if (!Number.isFinite(mins) || mins < 15 || mins > 2400) {
          errors.customDuration = 'Please enter a custom target between 15 and 2400 minutes.';
        }
      }

      return {
        valid: Object.keys(errors).length === 0,
        errors
      };
    },

    validateImportProject(data) {
      const errors = {};
      const name = String(data.name || '').trim();
      const folderRef = String(data.folderRef || '').trim();
      if (name.length < 3) {
        errors.name = 'Project name must be at least 3 characters.';
      }
      if (folderRef.length < 2) {
        errors.folderRef = 'Please enter the existing project folder reference.';
      }
      return { valid: Object.keys(errors).length === 0, errors };
    },

    validatePaymentProof(data, file, options) {
      const errors = {};
      const utr = String(data.utr || '').trim().toUpperCase();
      const rawAmount = String(data.amount ?? '').trim();
      const amount = Number(rawAmount);
      const expectedAmount = Number(
        options?.expectedAmount ??
          DevBridge.Config?.PLANS?.premium?.priceAmount ??
          DEFAULT_PREMIUM_PRICE_INR
      );
      const paymentDate = String(data.paymentDate || '').trim();
      const todayYmd = options?.todayYmd || toLocalYmd(new Date());

      if (!/^[A-Z0-9]{10,22}$/.test(utr)) {
        errors.utr = 'Please enter a valid 10 to 22 character UPI transaction reference (letters and numbers only).';
      }
      if (!rawAmount || !Number.isFinite(amount) || amount !== expectedAmount) {
        errors.amount = `Payment amount must match the selected Premium plan price of ₹${expectedAmount}.`;
      }
      if (!paymentDate) {
        errors.paymentDate = 'Please select the date you made the UPI payment.';
      } else if (!isValidYmdCalendarDate(paymentDate)) {
        errors.paymentDate = 'Please enter a valid payment date in YYYY-MM-DD format.';
      } else if (paymentDate > todayYmd) {
        errors.paymentDate = 'Payment date cannot be in the future.';
      }
      if (file) {
        if (!ALLOWED_PROOF_TYPES.includes(file.type)) {
          errors.file = 'Please choose a PNG, JPG, or WEBP image screenshot.';
        } else if (file.size > MAX_PROOF_BYTES) {
          errors.file = 'Screenshot file is too large. Maximum allowed size is 5 MB.';
        }
      } else if (!data.fileName) {
        errors.file = 'Please select a payment screenshot file (or choose the sample receipt preview for demo testing).';
      }

      return {
        valid: Object.keys(errors).length === 0,
        errors
      };
    },

    validateBugReport(data) {
      const errors = {};
      if (!String(data.topic || '').trim()) {
        errors.topic = 'Please select a help topic.';
      }
      if (String(data.summary || '').trim().length < 10) {
        errors.summary = 'Please describe what happened in at least 10 characters.';
      }
      return {
        valid: Object.keys(errors).length === 0,
        errors
      };
    }
  };
})(window);

