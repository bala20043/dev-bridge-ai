(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});
  DevBridgeAdmin.Pages = DevBridgeAdmin.Pages || {};

  let qrPreviewUrl = 'assets/upi-qr-placeholder.svg';
  let qrFileName = 'upi-qr-placeholder.svg (Default placeholder)';
  let qrError = '';

  DevBridgeAdmin.Pages.Settings = function renderSettings() {
    const { el, toast } = DevBridgeAdmin.UI;
    const s = DevBridgeAdmin.DataService.getState().settings;

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Admin Settings (Demo Preview)' }),
          el('p', { className: 'page-description', text: 'Demonstration only: manage receiver details, local-only UPI QR preview, support info, and policy text.' })
        ])
      ]),

      el('div', { className: 'grid grid-2' }, [
        el('section', { className: 'card stack' }, [
          el('h2', { className: 'card-title', text: 'Administrator Profile & Password' }),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Profile Display (Preview Only)' }),
            el('div', { className: 'meta-value', text: `${s.adminDisplayName} (${s.adminEmailDisplay})` })
          ]),
          el('div', { className: 'alert alert-warning' }, [
            el('div', { text: 'Password changes require active Phase 2 Supabase authentication. No passwords are stored or accepted in Phase 1.' })
          ]),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'adm-pw-change', text: 'Change Password (Disabled in Phase 1)' }),
            el('input', {
              id: 'adm-pw-change',
              type: 'password',
              className: 'input',
              disabled: true,
              placeholder: 'Available in Phase 2 with Supabase Auth'
            })
          ])
        ]),

        el('section', { className: 'card stack' }, [
          el('h2', { className: 'card-title', text: 'UPI QR Image Upload (Local Preview Only)' }),
          el('p', {
            className: 'text-small text-muted',
            text: 'The genuine UPI QR image will be provided by the project owner later. Selecting a file previews locally in memory with zero external uploads.'
          }),
          qrError ? el('div', { className: 'alert alert-error', text: qrError }) : null,
          el('img', { src: qrPreviewUrl, alt: 'UPI QR preview', className: 'qr-preview-img' }),
          el('div', { className: 'text-small text-muted', text: `Active preview: ${qrFileName}` }),
          el('input', {
            type: 'file',
            className: 'input',
            accept: 'image/png,image/jpeg,image/webp,image/svg+xml',
            'aria-label': 'Select UPI QR image for local preview',
            onChange: (e) => {
              const file = e.target.files && e.target.files[0];
              if (!file) return;
              if (!['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'].includes(file.type)) {
                qrError = 'Please select a PNG, JPG, WEBP, or SVG image.';
                DevBridgeAdmin.App.rerender();
                return;
              }
              if (file.size > 5 * 1024 * 1024) {
                qrError = 'File must be 5 MB or smaller.';
                DevBridgeAdmin.App.rerender();
                return;
              }
              qrError = '';
              if (qrPreviewUrl.startsWith('blob:')) URL.revokeObjectURL(qrPreviewUrl);
              qrPreviewUrl = URL.createObjectURL(file);
              qrFileName = `${file.name} (Local memory preview only)`;
              DevBridgeAdmin.App.rerender();
            }
          })
        ]),

        el(
          'form',
          {
            className: 'card stack',
            onSubmit: (e) => {
              e.preventDefault();
              DevBridgeAdmin.DataService.recordAudit('Update Admin Settings (Demo)', 'Platform Settings', 'Old settings', `${s.receiverName} / ₹${s.premiumPriceInr}`, 'Success (Demo)');
              toast('Demo admin settings updated locally.');
            }
          },
          [
            el('h2', { className: 'card-title', text: 'Payment, Support & Policy Settings' }),
            el('div', { className: 'form-field' }, [
              el('label', { className: 'form-label', for: 'adm-recv', text: 'Payment Receiver Name' }),
              el('input', {
                id: 'adm-recv',
                type: 'text',
                className: 'input',
                value: s.receiverName,
                onInput: (e) => {
                  s.receiverName = e.target.value;
                }
              })
            ]),
            el('div', { className: 'form-field' }, [
              el('label', { className: 'form-label', for: 'adm-price', text: 'Premium Pricing (INR/month)' }),
              el('input', {
                id: 'adm-price',
                type: 'number',
                className: 'input',
                value: String(s.premiumPriceInr),
                onInput: (e) => {
                  s.premiumPriceInr = Number(e.target.value);
                }
              })
            ]),
            el('div', { className: 'form-field' }, [
              el('label', { className: 'form-label', for: 'adm-support', text: 'Support Contact Email' }),
              el('input', {
                id: 'adm-support',
                type: 'email',
                className: 'input',
                value: s.supportContact,
                onInput: (e) => {
                  s.supportContact = e.target.value;
                }
              })
            ]),
            el('div', { className: 'form-field' }, [
              el('label', { className: 'form-label', for: 'adm-privacy', text: 'Privacy Policy Summary' }),
              el('textarea', {
                id: 'adm-privacy',
                className: 'textarea',
                value: s.privacyPolicyText,
                onInput: (e) => {
                  s.privacyPolicyText = e.target.value;
                }
              })
            ]),
            el('div', { className: 'form-field' }, [
              el('label', { className: 'form-label', for: 'adm-terms', text: 'Terms of Service Summary' }),
              el('textarea', {
                id: 'adm-terms',
                className: 'textarea',
                value: s.termsText,
                onInput: (e) => {
                  s.termsText = e.target.value;
                }
              })
            ]),
            el('button', { type: 'submit', className: 'btn btn-primary' }, 'Save Settings (Demo)')
          ]
        )
      ])
    ]);
  };
})(window);

