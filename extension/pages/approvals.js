(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let activeTab = 'pending'; // 'pending' | 'history'

  function openApprovalDetails(ap) {
    const { el, statusBadge, formatDate, closeModal } = DevBridge.UI;
    DevBridge.UI.openModal({
      title: 'Permission Request Details',
      body: [
        el('div', { className: 'row-between' }, [
          el('strong', { text: ap.operation }),
          statusBadge(ap.riskLevel)
        ]),
        el('div', { className: 'meta-list' }, [
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Project Name' }),
            el('div', { className: 'meta-value', text: ap.projectName })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Requesting AI' }),
            el('div', { className: 'meta-value', text: ap.requestingAi })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Affected File or Resource' }),
            el('div', { className: 'meta-value mono', text: ap.affectedResource })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Request Time' }),
            el('div', { className: 'meta-value', text: formatDate(ap.requestedAt) })
          ])
        ]),
        el('div', {}, [
          el('div', { className: 'form-label', text: 'Reason for Request' }),
          el('p', { className: 'text-muted', text: ap.reason })
        ]),
        el('div', { className: 'alert alert-warning' }, [
          el('div', {}, [
            el('div', { className: 'alert-title', text: 'Possible Consequences' }),
            el('div', { text: ap.consequences })
          ])
        ])
      ],
      footerButtons: [
        el('button', { type: 'button', className: 'btn btn-primary', onClick: closeModal }, 'Close')
      ]
    });
  }

  async function decideApproval(apId, decision) {
    const now = new Date().toISOString();
    await DevBridge.State.update((draft) => {
      const target = draft.approvals.find((a) => a.id === apId);
      if (!target) return;
      target.status = decision;
      target.decidedAt = now;
      target.decisionNote = `User selected "${decision}" in Phase 1 demo UI.`;
      draft.activities.unshift({
        id: `ACT-${Date.now()}`,
        projectId: target.projectId,
        category: 'Approval Request',
        tone: decision === 'Approved' ? 'success' : 'error',
        actor: 'User (Demo)',
        message: `${decision} permission request: ${target.operation} (demo preview only).`,
        timestamp: now
      });
    });
  }

  DevBridge.Pages.Approvals = function renderApprovals() {
    const { el, banner, statusBadge, formatDate, emptyState, confirmDialog, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const pendingList = s.approvals.filter((a) => a.status === 'Pending');
    const historyList = s.approvals.filter((a) => a.status !== 'Pending');
    const visible = activeTab === 'pending' ? pendingList : historyList;

    const sensitiveTypes = [
      'Delete files',
      'Execute destructive terminal commands',
      'Access folders outside the approved project',
      'Modify sensitive configuration',
      'Change production databases',
      'Install additional software'
    ];

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Approvals' }),
          el('p', { className: 'page-description', text: 'AI helpers always ask your permission before risky actions.' })
        ])
      ]),

      banner(
        'warning',
        'Phase 1 Interface Demonstration',
        'Approving or denying here updates the demo queue only. Real command, file, and database permissions are enforced at the execution layer in Phase 2.'
      ),

      el('div', { className: 'tabs', role: 'tablist' }, [
        el(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': activeTab === 'pending' ? 'true' : 'false',
            className: `tab-btn${activeTab === 'pending' ? ' is-active' : ''}`,
            onClick: () => {
              activeTab = 'pending';
              DevBridge.Router.rerender();
            }
          },
          `Pending Requests (${pendingList.length})`
        ),
        el(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': activeTab === 'history' ? 'true' : 'false',
            className: `tab-btn${activeTab === 'history' ? ' is-active' : ''}`,
            onClick: () => {
              activeTab = 'history';
              DevBridge.Router.rerender();
            }
          },
          `Approval History (${historyList.length})`
        )
      ]),

      visible.length === 0
        ? emptyState(
            activeTab === 'pending' ? 'No pending permission requests' : 'No approval decisions recorded yet',
            'Sensitive operations requiring approval appear here automatically once projects run.',
            s.approvals.length === 0
              ? [
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline',
                      onClick: async () => {
                        await DevBridge.State.loadSampleWorkspace();
                        toast('Sample approval requests loaded.', 'success');
                      }
                    },
                    'Load Sample Project & Approvals'
                  )
                ]
              : null
          )
        : el(
            'div',
            { className: 'stack' },
            visible.map((ap) =>
              el('article', { className: 'card stack-sm' }, [
                el('div', { className: 'row-between' }, [
                  el('div', {}, [
                    el('h2', { className: 'card-title', text: ap.operation }),
                    el('div', { className: 'card-subtitle', text: `${ap.projectName} · Requested by ${ap.requestingAi}` })
                  ]),
                  el('div', { className: 'row' }, [
                    statusBadge(ap.riskLevel),
                    statusBadge(ap.status)
                  ])
                ]),
                el('p', { text: ap.reason }),
                el('div', { className: 'meta-list' }, [
                  el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Affected File or Resource' }),
                    el('div', { className: 'meta-value mono', text: ap.affectedResource })
                  ]),
                  el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Request Time' }),
                    el('div', { className: 'meta-value', text: formatDate(ap.requestedAt) })
                  ])
                ]),
                el('div', { className: 'alert alert-warning' }, [
                  el('div', {}, [
                    el('div', { className: 'alert-title', text: 'Possible Consequences' }),
                    el('div', { text: ap.consequences })
                  ])
                ]),
                el('div', { className: 'row' }, [
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: () => openApprovalDetails(ap)
                    },
                    'View Details'
                  ),
                  ap.status === 'Pending'
                    ? el(
                        'button',
                        {
                          type: 'button',
                          className: 'btn btn-success btn-sm',
                          onClick: () =>
                            confirmDialog({
                              title: 'Approve demo permission request?',
                              message: `Approve "${ap.operation}" on ${ap.affectedResource}? (Phase 1 demo UI only.)`,
                              confirmLabel: 'Approve',
                              confirmVariant: 'success',
                              onConfirm: async () => {
                                await decideApproval(ap.id, 'Approved');
                                toast('Permission marked Approved (demo UI).', 'success');
                              }
                            })
                        },
                        'Approve'
                      )
                    : null,
                  ap.status === 'Pending'
                    ? el(
                        'button',
                        {
                          type: 'button',
                          className: 'btn btn-danger btn-sm',
                          onClick: () =>
                            confirmDialog({
                              title: 'Deny permission request?',
                              message: `Deny "${ap.operation}"? Development will stay paused on this step until resolved.`,
                              confirmLabel: 'Deny',
                              confirmVariant: 'danger',
                              onConfirm: async () => {
                                await decideApproval(ap.id, 'Denied');
                                toast('Permission marked Denied (demo UI).');
                              }
                            })
                        },
                        'Deny'
                      )
                    : null
                ])
              ])
            )
          ),

      el('section', { className: 'card subtle-card' }, [
        el('h2', { className: 'card-title', text: 'Operations that always require your permission' }),
        el(
          'ul',
          { className: 'mt-4 text-muted' },
          sensitiveTypes.map((item) => el('li', { text: item }))
        )
      ])
    ]);
  };
})(window);

