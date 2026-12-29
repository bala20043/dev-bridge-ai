(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});
  DevBridgeAdmin.Pages = DevBridgeAdmin.Pages || {};

  DevBridgeAdmin.Pages.Dashboard = function renderDashboard(navigate) {
    const { el, badge, formatNumber, formatDate } = DevBridgeAdmin.UI;
    const s = DevBridgeAdmin.DataService.getState();
    const m = DevBridgeAdmin.DataService.getDashboardMetrics();

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Admin Dashboard' }),
          el('p', { className: 'page-description', text: 'Platform metrics, user plans, pending UPI verifications, and recent audit activity (Sample Data).' })
        ]),
        el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('payments') }, `Review Pending Payments (${m.pendingPayments})`)
      ]),

      el('div', { className: 'alert alert-info' }, [
        el('div', { className: 'alert-title', text: 'Example Data Only (Phase 1 Design Preview)' }),
        el('div', { text: 'All figures below come from non-sensitive sample records until Phase 2 Supabase backend and RLS policies are connected.' })
      ]),

      el('section', { className: 'grid grid-4' }, [
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Total Registered Users' }),
          el('div', { className: 'stat-value', text: String(m.totalUsers) }),
          el('div', { className: 'stat-note', text: `${m.freeUsers} Free · ${m.premiumUsers} Premium (Sample)` })
        ]),
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Active Subscriptions' }),
          el('div', { className: 'stat-value', text: String(m.activeSubs) }),
          el('div', { className: 'stat-note', text: 'Verified Premium accounts (Sample)' })
        ]),
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Pending Payment Requests' }),
          el('div', { className: 'stat-value', text: String(m.pendingPayments) }),
          el('div', { className: 'stat-note', text: 'Awaiting manual bank verification' })
        ]),
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Revenue Summary (Sample)' }),
          el('div', { className: 'stat-value', text: `₹${formatNumber(m.approvedRevenue)}` }),
          el('div', { className: 'stat-note', text: 'From approved sample payments' })
        ])
      ]),

      el('section', { className: 'grid grid-2' }, [
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Total Projects (Sample)' }),
          el('div', { className: 'stat-value', text: String(m.totalProjects) }),
          el('div', { className: 'stat-note', text: 'Across all sample accounts' })
        ]),
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Platform Token Usage (Sample)' }),
          el('div', { className: 'stat-value', text: formatNumber(m.totalTokensUsed) }),
          el('div', { className: 'stat-note', text: 'Coordination tokens consumed in sample dataset' })
        ])
      ]),

      el('section', { className: 'card stack-sm' }, [
        el('div', { className: 'row-between' }, [
          el('h2', { className: 'card-title', text: 'Recent Administrative Activity (Sample)' }),
          el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('audit') }, 'View Full Audit Log')
        ]),
        el('div', { className: 'table-wrap' }, [
          el('table', { className: 'table' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { text: 'Action' }),
                el('th', { text: 'Affected Account' }),
                el('th', { text: 'Admin' }),
                el('th', { text: 'Date & Time' }),
                el('th', { text: 'Result' })
              ])
            ]),
            el(
              'tbody',
              {},
              s.auditLogs.slice(0, 5).map((log) =>
                el('tr', {}, [
                  el('td', { text: log.action }),
                  el('td', { text: log.affectedAccount }),
                  el('td', { className: 'text-small text-muted', text: log.adminIdentity }),
                  el('td', { className: 'text-small', text: formatDate(log.timestamp) }),
                  el('td', {}, badge(log.result))
                ])
              )
            )
          ])
        ])
      ])
    ]);
  };
})(window);

