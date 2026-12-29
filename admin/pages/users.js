(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});
  DevBridgeAdmin.Pages = DevBridgeAdmin.Pages || {};

  let emailQuery = '';

  function openUserDetailModal(user) {
    const { el, badge, formatNumber, formatDate, openModal, closeModal, toast } = DevBridgeAdmin.UI;
    const remaining = Math.max(0, user.tokensAllocated - user.tokensConsumed);
    let extraTokensVal = '50000';

    openModal({
      title: `User Account — ${user.email}`,
      body: [
        el('div', { className: 'alert alert-warning' }, [
          el('div', { text: 'Demo Action Only: Real account changes require verified server-side admin authorization in Phase 2.' })
        ]),
        el('div', { className: 'meta-list' }, [
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'User ID' }),
            el('div', { className: 'meta-value mono', text: user.id })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Registration Date' }),
            el('div', { className: 'meta-value', text: formatDate(user.registeredAt) })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Status & Plan' }),
            el('div', { className: 'row' }, [badge(user.status), badge(user.plan)])
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Subscription Validity' }),
            el('div', { className: 'meta-value', text: user.validity })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Tokens Allocated / Consumed' }),
            el('div', { className: 'meta-value', text: `${formatNumber(user.tokensAllocated)} / ${formatNumber(user.tokensConsumed)}` })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Tokens Remaining' }),
            el('div', { className: 'meta-value', text: formatNumber(remaining) })
          ])
        ]),
        el('div', { className: 'form-field mt-4' }, [
          el('label', { className: 'form-label', for: 'alloc-tokens-input', text: 'Allocate Additional Demo Tokens' }),
          el('div', { className: 'input-group' }, [
            el('input', {
              id: 'alloc-tokens-input',
              type: 'number',
              className: 'input',
              value: extraTokensVal,
              onInput: (e) => {
                extraTokensVal = e.target.value;
              }
            }),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-primary',
                onClick: () => {
                  const amt = Number(extraTokensVal);
                  if (!Number.isFinite(amt) || amt <= 0) return;
                  DevBridgeAdmin.DataService.allocateTokens(user.id, amt);
                  closeModal();
                  toast(`Allocated ${formatNumber(amt)} demo tokens to ${user.email}.`);
                }
              },
              'Allocate Tokens'
            )
          ])
        ])
      ],
      footerButtons: [
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline',
            onClick: () => {
              const nextPlan = user.plan === 'Free' ? 'Premium' : 'Free';
              DevBridgeAdmin.DataService.changeUserPlan(user.id, nextPlan);
              closeModal();
              toast(`Changed sample plan to ${nextPlan} for ${user.email}.`);
            }
          },
          user.plan === 'Free' ? 'Switch to Premium (Demo)' : 'Switch to Free (Demo)'
        ),
        el(
          'button',
          {
            type: 'button',
            className: user.status === 'Active' ? 'btn btn-danger' : 'btn btn-success',
            onClick: () => {
              const nextStatus = user.status === 'Active' ? 'Suspended' : 'Active';
              DevBridgeAdmin.DataService.setUserStatus(user.id, nextStatus);
              closeModal();
              toast(`Updated account status to ${nextStatus} (demo).`);
            }
          },
          user.status === 'Active' ? 'Suspend Account' : 'Restore Account'
        ),
        el('button', { type: 'button', className: 'btn btn-outline', onClick: closeModal }, 'Close')
      ]
    });
  }

  DevBridgeAdmin.Pages.Users = function renderUsers() {
    const { el, badge, formatNumber, formatDate } = DevBridgeAdmin.UI;
    const s = DevBridgeAdmin.DataService.getState();
    const filtered = s.users.filter(
      (u) => !emailQuery.trim() || u.email.toLowerCase().includes(emailQuery.trim().toLowerCase())
    );

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'User Management (Demo Preview)' }),
          el('p', { className: 'page-description', text: 'Demonstration only: inspect sample user accounts, token balances, plans, and account status.' })
        ])
      ]),

      el('div', { className: 'card' }, [
        el('input', {
          type: 'search',
          className: 'input filter-search',
          placeholder: 'Search users by email address...',
          'aria-label': 'Search users by email address',
          value: emailQuery,
          onInput: (e) => {
            emailQuery = e.target.value;
            DevBridgeAdmin.App.rerender();
          }
        })
      ]),

      el('div', { className: 'table-wrap' }, [
        el('table', { className: 'table' }, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', { text: 'Email & Registration' }),
              el('th', { text: 'Status' }),
              el('th', { text: 'Plan & Validity' }),
              el('th', { text: 'Projects' }),
              el('th', { text: 'Tokens (Used / Alloc / Left)' }),
              el('th', { text: 'Actions' })
            ])
          ]),
          el(
            'tbody',
            {},
            filtered.map((u) => {
              const remaining = Math.max(0, u.tokensAllocated - u.tokensConsumed);
              return el('tr', {}, [
                el('td', {}, [
                  el('strong', { text: u.email }),
                  el('div', { className: 'text-small text-muted', text: `Joined ${formatDate(u.registeredAt)}` })
                ]),
                el('td', {}, badge(u.status)),
                el('td', {}, [
                  badge(u.plan),
                  el('div', { className: 'text-small text-muted', text: u.validity })
                ]),
                el('td', { text: String(u.projectsCreated) }),
                el('td', { className: 'mono text-small' }, [
                  el('div', { text: `Used: ${formatNumber(u.tokensConsumed)}` }),
                  el('div', { text: `Alloc: ${formatNumber(u.tokensAllocated)}` }),
                  el('strong', { text: `Left: ${formatNumber(remaining)}` })
                ]),
                el('td', {}, [
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: () => openUserDetailModal(u)
                    },
                    'View / Manage'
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

