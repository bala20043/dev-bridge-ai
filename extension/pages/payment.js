(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let proofDraft = {
    utr: '',
    amount: '199',
    paymentDate: DevBridge.Validation.toLocalYmd(new Date()),
    fileName: ''
  };
  let selectedFile = null;
  let localPreviewUrl = null;
  let proofErrors = {};

  function setLocalPreviewFromFile(file) {
    if (localPreviewUrl && localPreviewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(localPreviewUrl);
    }
    selectedFile = file || null;
    localPreviewUrl = file ? URL.createObjectURL(file) : null;
  }

  DevBridge.Pages.UpiPayment = function renderUpiPayment(navigate) {
    const { el, banner } = DevBridge.UI;
    const { MERCHANT, PLANS } = DevBridge.Config;

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'UPI Payment Checkout (Demo Preview)' }),
          el('p', { className: 'page-description', text: 'Demonstration-only Premium upgrade checkout using any UPI app.' })
        ])
      ]),

      banner(
        'warning',
        'Phase 1 Checkout Preview',
        'The QR code below is a clearly labelled non-scannable placeholder until the project owner uploads the genuine UPI QR image. Do not send real money in Phase 1 preview.'
      ),

      el('div', { className: 'grid grid-2' }, [
        el('section', { className: 'card stack' }, [
          el('h2', { className: 'card-title', text: 'Order Summary' }),
          el('div', { className: 'meta-list' }, [
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Selected Subscription' }),
              el('div', { className: 'meta-value', text: PLANS.premium.name })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Payment Amount' }),
              el('div', { className: 'meta-value', text: `₹${PLANS.premium.priceAmount}` })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Merchant Receiver Name' }),
              el('div', { className: 'meta-value', text: MERCHANT.receiverName })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Validity' }),
              el('div', { className: 'meta-value', text: '30 days after verification' })
            ])
          ]),
          el('h3', { className: 'card-title mt-4', text: 'How to pay with UPI' }),
          el('ol', { className: 'text-muted' }, [
            el('li', { text: 'Open Google Pay, PhonePe, Paytm, or your bank UPI app.' }),
            el('li', { text: 'Scan the official owner UPI QR code once live in production.' }),
            el('li', { text: `Pay exactly ₹${PLANS.premium.priceAmount} and note your 12-digit UTR / transaction reference.` }),
            el('li', { text: 'Click "I Have Paid" below to submit your transaction details for verification.' })
          ]),
          el('div', { className: 'row' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-primary btn-lg',
                id: 'btn-i-have-paid',
                onClick: () => navigate('payment-proof')
              },
              'I Have Paid'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline',
                onClick: () => navigate('upgrade')
              },
              'Back to Plans'
            )
          ])
        ]),

        el('section', { className: 'card stack' }, [
          el('h2', { className: 'card-title', text: 'UPI QR Code Area' }),
          el('div', { className: 'qr-frame' }, [
            el('img', {
              src: 'assets/images/upi-qr-placeholder.svg',
              alt: 'UPI QR Code Placeholder (Not scannable in Phase 1)',
              className: 'qr-placeholder-img'
            }),
            el('strong', { text: 'Official UPI QR Placeholder (Phase 1)' }),
            el('p', {
              className: 'text-small text-muted',
              text: 'Supported UPI apps: Google Pay, PhonePe, Paytm, BHIM, and all major Indian bank UPI apps.'
            })
          ])
        ])
      ])
    ]);
  };

  DevBridge.Pages.PaymentProof = function renderPaymentProof(navigate) {
    const { el, banner, toast } = DevBridge.UI;
    const expectedPrice = DevBridge.Config.PLANS.premium.priceAmount;
    const todayYmd = DevBridge.Validation.toLocalYmd(new Date());
    if (!proofDraft.paymentDate) {
      proofDraft.paymentDate = todayYmd;
    }

    const fieldError = (key) =>
      proofErrors[key] ? el('div', { className: 'form-error', role: 'alert', text: proofErrors[key] }) : null;

    const previewSrc =
      localPreviewUrl ||
      (proofDraft.fileName === 'sample-receipt-preview.svg' ? 'assets/images/sample-receipt-preview.svg' : null);

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Submit Payment Proof (Demo Preview)' }),
          el('p', { className: 'page-description', text: 'Phase 1 demonstration: share your sample UPI reference number and local screenshot preview.' })
        ])
      ]),

      banner(
        'info',
        'Manual Verification & Privacy Notice (Demonstration Only)',
        'Premium access requires manual verification of the actual received bank/UPI transaction. In Phase 1, your selected screenshot previews locally in your browser and is NOT uploaded or saved in browser storage.'
      ),

      el(
        'form',
        {
          className: 'card stack',
          noValidate: true,
          onSubmit: async (e) => {
            e.preventDefault();
            const res = DevBridge.Validation.validatePaymentProof(proofDraft, selectedFile, {
              expectedAmount: expectedPrice,
              todayYmd
            });
            if (!res.valid) {
              proofErrors = res.errors;
              DevBridge.Router.rerender();
              return;
            }
            proofErrors = {};
            await DevBridge.PaymentService.submitPaymentProof(proofDraft, selectedFile);
            toast('Demo payment proof submitted for review.', 'success');
            navigate('payment-review');
          }
        },
        [
          el('div', { className: 'grid grid-3' }, [
            el('div', { className: 'form-field' }, [
              el('label', { className: 'form-label', for: 'utr-input' }, [
                'UPI Transaction Reference (UTR)',
                el('span', { className: 'form-required', text: '*' })
              ]),
              el('input', {
                id: 'utr-input',
                type: 'text',
                className: `input${proofErrors.utr ? ' is-invalid' : ''}`,
                placeholder: 'e.g., 431988102938',
                value: proofDraft.utr,
                onInput: (e) => {
                  proofDraft.utr = e.target.value;
                }
              }),
              fieldError('utr')
            ]),
            el('div', { className: 'form-field' }, [
              el('label', { className: 'form-label', for: 'pay-amount-input' }, [
                `Payment Amount (₹${expectedPrice} INR)`,
                el('span', { className: 'form-required', text: '*' })
              ]),
              el('input', {
                id: 'pay-amount-input',
                type: 'number',
                className: `input${proofErrors.amount ? ' is-invalid' : ''}`,
                value: proofDraft.amount,
                onInput: (e) => {
                  proofDraft.amount = e.target.value;
                }
              }),
              el('div', { className: 'form-hint', text: `Must match the selected Premium plan price (₹${expectedPrice}).` }),
              fieldError('amount')
            ]),
            el('div', { className: 'form-field' }, [
              el('label', { className: 'form-label', for: 'pay-date-input' }, [
                'Payment Date',
                el('span', { className: 'form-required', text: '*' })
              ]),
              el('input', {
                id: 'pay-date-input',
                type: 'date',
                max: todayYmd,
                className: `input${proofErrors.paymentDate ? ' is-invalid' : ''}`,
                value: proofDraft.paymentDate,
                onInput: (e) => {
                  proofDraft.paymentDate = e.target.value;
                }
              }),
              el('div', { className: 'form-hint', text: 'Valid date on or before today.' }),
              fieldError('paymentDate')
            ])
          ]),

          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'proof-file-input' }, [
              'Payment Screenshot (PNG, JPG, or WEBP, max 5 MB)',
              el('span', { className: 'form-required', text: '*' })
            ]),
            el('div', { className: 'row' }, [
              el('input', {
                id: 'proof-file-input',
                type: 'file',
                className: `input filter-search${proofErrors.file ? ' is-invalid' : ''}`,
                accept: 'image/png,image/jpeg,image/webp',
                onChange: (e) => {
                  const file = e.target.files && e.target.files[0];
                  if (file) {
                    setLocalPreviewFromFile(file);
                    proofDraft.fileName = file.name;
                  } else {
                    setLocalPreviewFromFile(null);
                    proofDraft.fileName = '';
                  }
                  DevBridge.Router.rerender();
                }
              }),
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-outline btn-sm',
                  id: 'btn-use-sample-receipt',
                  onClick: () => {
                    setLocalPreviewFromFile(null);
                    proofDraft.utr = proofDraft.utr || '431988102938';
                    proofDraft.fileName = 'sample-receipt-preview.svg';
                    proofErrors = {};
                    DevBridge.Router.rerender();
                  }
                },
                'Use Sample Demo Receipt'
              )
            ]),
            fieldError('file')
          ]),

          previewSrc
            ? el('div', { className: 'receipt-preview-box' }, [
                el('strong', { text: `Local Preview: ${proofDraft.fileName}` }),
                el('img', {
                  src: previewSrc,
                  alt: 'Selected payment screenshot preview',
                  className: 'receipt-preview-img'
                }),
                el('span', {
                  className: 'text-small text-muted',
                  text: 'Preview stays strictly in memory during Phase 1 and is never transmitted.'
                })
              ])
            : null,

          el('div', { className: 'row-between' }, [
            el('button', { type: 'button', className: 'btn btn-outline', onClick: () => navigate('upi-payment') }, 'Back to UPI Checkout'),
            el('button', { type: 'submit', className: 'btn btn-primary btn-lg', id: 'btn-submit-verification' }, 'Submit for Verification')
          ])
        ]
      )
    ]);
  };

  function renderStatusPreviewSwitcher(navigate) {
    const { el } = DevBridge.UI;
    return el('div', { className: 'card card-compact subtle-card stack-sm mt-4' }, [
      el('strong', { text: 'Phase 1 Demo Preview Controls (Inspect All 3 Payment Status Screens)' }),
      el('div', { className: 'row' }, [
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline btn-sm',
            onClick: async () => {
              await DevBridge.PaymentService.previewStatus('under_review');
              navigate('payment-review');
            }
          },
          'Under Review'
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline btn-sm',
            onClick: async () => {
              await DevBridge.PaymentService.previewStatus('approved');
              navigate('payment-approved');
            }
          },
          'Premium Activated (Demo)'
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline btn-sm',
            onClick: async () => {
              await DevBridge.PaymentService.previewStatus('needs_correction');
              navigate('payment-rejected');
            }
          },
          'Needs Correction'
        )
      ])
    ]);
  }

  DevBridge.Pages.PaymentReview = function renderPaymentReview(navigate) {
    const { el, banner, closeModal } = DevBridge.UI;
    const s = DevBridge.State.get();
    const pay = s.payment || {};
    const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;

    return el('div', { className: 'status-hero-card' }, [
      el('span', { className: 'badge badge-warning', text: 'Phase 1 Demo State — Verification Pending' }),
      el('h1', { className: 'page-heading', text: 'Payment Under Review' }),
      el('p', {
        className: 'text-muted',
        text: 'Payment submitted. Manual verification is pending while our team checks the actual received UPI transaction.'
      }),
      el('div', { className: 'meta-list' }, [
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Amount' }),
          el('div', { className: 'meta-value', text: `₹${pay.amount || 199}` })
        ]),
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Transaction Reference (UTR)' }),
          el('div', { className: 'meta-value mono', text: pay.utr || '431988102938 (Sample)' })
        ]),
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Current Plan' }),
          el('div', { className: 'meta-value', text: planCfg.name })
        ]),
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Status' }),
          el('div', { className: 'meta-value', text: 'Verification Pending' })
        ])
      ]),
      banner('info', 'Demonstration Only', 'Real verification and Premium activation occur only after backend approval in Phase 2.'),
      el('div', { className: 'row' }, [
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary',
            onClick: () =>
              DevBridge.UI.openModal({
                title: 'Submitted Payment Details (Demo)',
                body: [
                  el('p', { text: `UTR: ${pay.utr || '431988102938 (Sample)'}` }),
                  el('p', { text: `Amount: ₹${pay.amount || 199}` }),
                  el('p', { text: `Payment Date: ${pay.paymentDate || '2026-12-03'}` }),
                  el('p', { text: `Selected File: ${pay.fileName || 'sample-receipt-preview.svg'}` })
                ],
                footerButtons: [el('button', { type: 'button', className: 'btn btn-primary', onClick: closeModal }, 'Close')]
              })
          },
          'View Payment Details'
        ),
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => navigate('home') }, 'Return to Home')
      ]),
      renderStatusPreviewSwitcher(navigate)
    ]);
  };

  DevBridge.Pages.PaymentApproved = function renderPaymentApproved(navigate) {
    const { el, banner, formatNumber } = DevBridge.UI;
    const s = DevBridge.State.get();

    return el('div', { className: 'status-hero-card' }, [
      el('span', { className: 'badge badge-success', text: 'Phase 1 Demo Preview — Payment Verified' }),
      el('h1', { className: 'page-heading', text: 'Welcome to Premium' }),
      el('p', {
        className: 'text-muted',
        text: 'Payment verified in this Phase 1 demonstration preview. Your demo allowance has been updated to inspect Premium screens.'
      }),
      el('div', { className: 'meta-list' }, [
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Allocated Tokens' }),
          el('div', { className: 'meta-value', text: formatNumber(DevBridge.Config.PLANS.premium.tokens) })
        ]),
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Available Project Allowance' }),
          el('div', { className: 'meta-value', text: DevBridge.Config.PLANS.premium.projectAllowanceLabel })
        ]),
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Subscription Validity' }),
          el('div', { className: 'meta-value', text: s.subscriptionValidity || '30 days (Demo)' })
        ]),
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Active Sessions Allowed' }),
          el('div', { className: 'meta-value', text: 'Up to 3 concurrent sessions' })
        ])
      ]),
      banner('warning', 'Demonstration State Notice', 'This screen is a UI demonstration preview. Real Premium activation happens only after backend verification.'),
      el('div', { className: 'row' }, [
        el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('create-project') }, 'Create New Project'),
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => navigate('usage') }, 'View Usage')
      ]),
      renderStatusPreviewSwitcher(navigate)
    ]);
  };

  DevBridge.Pages.PaymentRejected = function renderPaymentRejected(navigate) {
    const { el, banner } = DevBridge.UI;
    const s = DevBridge.State.get();
    const reason =
      s.payment?.correctionReason ||
      'Sample Reason: Submitted UTR number did not match our received transaction record.';

    return el('div', { className: 'status-hero-card' }, [
      el('span', { className: 'badge badge-error', text: 'Phase 1 Demo State — Payment Needs Correction' }),
      el('h1', { className: 'page-heading', text: 'Payment Verification Unsuccessful' }),
      el('p', { className: 'text-muted', text: reason }),
      banner(
        'error',
        'Important: Do NOT pay again right away',
        'Please check your UPI app or bank statement first to verify whether your previous payment succeeded before making another transfer.'
      ),
      el('div', { className: 'row' }, [
        el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('payment-proof') }, 'Correct Payment Details'),
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => navigate('help') }, 'Contact Support')
      ]),
      renderStatusPreviewSwitcher(navigate)
    ]);
  };
})(window);

