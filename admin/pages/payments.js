(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});
  DevBridgeAdmin.Pages = DevBridgeAdmin.Pages || {};

  function openPaymentProofModal(pay) {
    const { el, badge, formatDate, openModal, closeModal, toast } = DevBridgeAdmin.UI;
    const isDuplicate = DevBridgeAdmin.DataService.hasDuplicateUtr(pay);
    let bankVerifiedCheck = Boolean(pay.bankVerified);
    let noteVal = pay.note || '';

    const errMsg = el('div', { className: 'hidden' });

    const confirmDecision = (decision) => {
      if (decision === 'Approved' && !bankVerifiedCheck) {
        errMsg.className = 'alert alert-error';
        errMsg.textContent = 'Mandatory Check: Confirm you verified the actual bank/UPI statement before approving.';
        return;
      }
      openModal({
        title: `Confirm ${decision}?`,
        body: [
          el('p', {
            text: `Are you sure you want to mark payment ${pay.id} (UTR ${pay.utr}) for ${pay.userEmail} as "${decision}"?`
          }),
          isDuplicate && decision === 'Approved'
            ? el('div', { className: 'alert alert-error' }, [
                el('div', { text: 'Warning: This UTR appears on another submission! In production, duplicate UTR approval must be blocked.' })
              ])
            : null
        ],
        footerButtons: [
          el('button', { type: 'button', className: 'btn btn-outline', onClick: closeModal }, 'Cancel'),
          el(
            'button',
            {
              type: 'button',
              className: decision === 'Approved' ? 'btn btn-success' : 'btn btn-danger',
              onClick: async () => {
                const res = await DevBridgeAdmin.DataService.decidePayment(pay.id, decision, noteVal);
                if (!res || !res.ok) {
                  toast((res && res.message) || `Failed to ${decision} payment ${pay.id}.`);
                  return;
                }
                closeModal();
                toast(`Payment ${pay.id} marked ${decision}.`);
              }
            },
            `Confirm ${decision}`
          )
        ]
      });
    };

    openModal({
      title: `Payment Proof — ${pay.id}`,
      body: [
        isDuplicate
          ? el('div', { className: 'alert alert-error' }, [
              el('div', { className: 'alert-title', text: 'Duplicate UTR Detected (Sample Check)' }),
              el('div', { text: `UTR ${pay.utr} appears more than once in the queue. Do not allocate tokens twice.` })
            ])
          : null,
        el('div', { className: 'alert alert-warning' }, [
          el('div', { text: 'Screenshots alone are not proof of payment. Always verify the UTR inside your actual bank/UPI statement.' })
        ]),
        errMsg,
        el('div', { className: 'meta-list' }, [
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'User Email' }),
            el('div', { className: 'meta-value', text: pay.userEmail })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Amount & Plan' }),
            el('div', { className: 'meta-value', text: `₹${pay.amount} · ${pay.requestedPlan}` })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'UPI Reference (UTR)' }),
            el('div', { className: 'meta-value mono', text: pay.utr })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Submitted' }),
            el('div', { className: 'meta-value', text: formatDate(pay.submittedAt) })
          ])
        ]),
        el('div', { className: 'mt-4' }, [
          el('div', { className: 'form-label', text: 'Submitted Receipt Preview (Sample SVG)' }),
          el('img', {
            src: pay.receiptImage,
            alt: 'Sample payment receipt preview',
            className: 'receipt-preview-img'
          })
        ]),
        el('label', { className: 'row mt-4' }, [
          el('input', {
            type: 'checkbox',
            id: 'chk-verify-bank',
            checked: bankVerifiedCheck,
            onChange: (e) => {
              bankVerifiedCheck = e.target.checked;
            }
          }),
          el('strong', { text: 'Verify Actual Bank Transaction: I checked our real bank/UPI statement for this UTR.' })
        ]),
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'pay-admin-note', text: 'Verification / Correction Note' }),
          el('input', {
            id: 'pay-admin-note',
            type: 'text',
            className: 'input',
            placeholder: 'Optional note or correction reason...',
            value: noteVal,
            onInput: (e) => {
              noteVal = e.target.value;
            }
          })
        ])
      ],
      footerButtons: [
        el('button', { type: 'button', className: 'btn btn-outline', onClick: closeModal }, 'Close'),
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => confirmDecision('Correction Requested') }, 'Request Correction'),
        el('button', { type: 'button', className: 'btn btn-danger', onClick: () => confirmDecision('Rejected') }, 'Reject Payment'),
        el('button', { type: 'button', className: 'btn btn-success', onClick: () => confirmDecision('Approved') }, 'Approve Payment')
      ]
    });
  }

  DevBridgeAdmin.Pages.Payments = function renderPayments() {
    const { el, badge, formatDate } = DevBridgeAdmin.UI;
    const s = DevBridgeAdmin.DataService.getState();

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Payment Verification (Demo Preview)' }),
          el('p', { className: 'page-description', text: 'Demonstration only: verify sample submitted UPI UTR references against bank receipts before activating Premium.' })
        ])
      ]),

      el('div', { className: 'alert alert-warning' }, [
        el('div', { className: 'alert-title', text: 'Screenshots alone are not proof of payment' }),
        el('div', {
          text: 'Always verify the actual bank transaction before approving. Phase 2 backend enforcement will block duplicate UTR numbers and repeated token allocation.'
        })
      ]),

      el('div', { className: 'table-wrap' }, [
        el('table', { className: 'table' }, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', { text: 'User Email' }),
              el('th', { text: 'Subscription & Amount' }),
              el('th', { text: 'UPI Reference (UTR)' }),
              el('th', { text: 'Submitted' }),
              el('th', { text: 'Status' }),
              el('th', { text: 'Actions' })
            ])
          ]),
          el(
            'tbody',
            {},
            s.payments.map((pay) => {
              const dup = DevBridgeAdmin.DataService.hasDuplicateUtr(pay);
              return el('tr', {}, [
                el('td', {}, [
                  el('strong', { text: pay.userEmail }),
                  pay.note ? el('div', { className: 'text-small text-muted', text: pay.note }) : null
                ]),
                el('td', {}, [
                  el('div', { text: pay.requestedPlan }),
                  el('strong', { text: `₹${pay.amount}` })
                ]),
                el('td', {}, [
                  el('span', { className: 'mono', text: pay.utr }),
                  dup ? el('div', { className: 'mt-4' }, badge('Duplicate UTR Flag', 'error')) : null
                ]),
                el('td', { className: 'text-small', text: formatDate(pay.submittedAt) }),
                el('td', {}, badge(pay.status)),
                el('td', {}, [
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-primary btn-sm',
                      onClick: () => openPaymentProofModal(pay)
                    },
                    'View Payment Proof'
                  )
                ])
              ]);
            })
          )
        ])
      ])
    ]);
  };
})(window);

