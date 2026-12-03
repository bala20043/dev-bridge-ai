(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  DevBridge.Components = DevBridge.Components || {};

  const ROUTE_META = {
    home: { title: 'Home Dashboard', subtitle: 'Overview of your projects, AI connections, and tokens' },
    projects: { title: 'My Projects', subtitle: 'Open, continue, archive, or manage your projects' },
    'create-project': { title: 'Create Project', subtitle: 'Simple 3-step guide to describe what you want to build' },
    'project-workspace': { title: 'Project Workspace', subtitle: 'Monitor AI planning, coding, testing, and approvals' },
    tasks: { title: 'Tasks', subtitle: 'Track every step across all 12 development states' },
    'activity-reports': { title: 'Activity & Reports', subtitle: 'Live timeline, test evidence, and local report exports' },
    'project-memory': { title: 'Project Memory', subtitle: 'Saved requirements, decisions, problems, and summaries' },
    approvals: { title: 'Approvals', subtitle: 'Review and control sensitive AI operations' },
    connections: { title: 'Connections', subtitle: 'Connect ChatGPT and Google Antigravity' },
    usage: { title: 'Usage & Premium', subtitle: 'DevBridge token allowance and usage breakdown' },
    upgrade: { title: 'Upgrade to Premium', subtitle: 'Compare Free and Premium allowances' },
    'free-project-limit': { title: 'Free Project Limit', subtitle: 'Free trial project allowance reached' },
    'token-limit': { title: 'Token Limit Reached', subtitle: 'Development operations paused safely' },
    'upi-payment': { title: 'UPI Payment', subtitle: 'Manual UPI checkout preview' },
    'payment-proof': { title: 'Submit Payment Proof', subtitle: 'Enter your UTR and select a screenshot preview' },
    'payment-review': { title: 'Payment Under Review', subtitle: 'Manual verification status preview' },
    'payment-approved': { title: 'Premium Activated', subtitle: 'Demo Premium activation preview' },
    'payment-rejected': { title: 'Payment Needs Correction', subtitle: 'Fix payment proof details safely' },
    settings: { title: 'Settings', subtitle: 'Profile, preferences, data export, and demo reset' },
    help: { title: 'Help & Recovery', subtitle: 'Step-by-step troubleshooting and real diagnostics' },
    'delivery-report': { title: 'Final Project Delivery Report', subtitle: 'Complete summary, files, tests, and setup guide' }
  };

  DevBridge.Components.renderHeader = function renderHeader(route, onOpenDrawer, onNavigate) {
    const { el, icon, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const meta = ROUTE_META[route] || { title: 'DevBridge AI', subtitle: '' };

    const topbar = el('header', { className: 'topbar' }, [
      el('div', { className: 'topbar-left' }, [
        el(
          'button',
          {
            type: 'button',
            className: 'menu-toggle-btn',
            'aria-label': 'Open navigation menu',
            onClick: onOpenDrawer
          },
          icon('menu', 'nav-icon')
        ),
        el('div', { className: 'topbar-title-group' }, [
          el('div', { className: 'topbar-title', text: meta.title }),
          el('div', { className: 'topbar-subtitle', text: meta.subtitle })
        ])
      ]),
      el('div', { className: 'topbar-right' }, [
        el('span', { className: 'badge badge-warning', text: 'Phase 1 Preview Mode' }),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            onClick: () => onNavigate('create-project')
          },
          'Create Project'
        )
      ])
    ]);

    const demoBanner = el('div', { className: 'demo-mode-banner', role: 'region', 'aria-label': 'Phase 1 demo controls' }, [
      el('span', {
        text: 'Phase 1 Frontend Preview: AI bridges and backend billing are not connected yet. All actions update local demo state only.'
      }),
      el('div', { className: 'demo-banner-actions' }, [
        s.projects.length === 0
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline btn-sm',
                onClick: async () => {
                  await DevBridge.State.loadSampleWorkspace();
                  toast('Sample demo project loaded.', 'success');
                }
              },
              'Load Sample Project'
            )
          : null,
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline btn-sm',
            onClick: async () => {
              await DevBridge.State.resetDemoData();
              toast('Demo data reset to clean empty state.');
              onNavigate('home');
            }
          },
          'Reset Demo Data'
        )
      ])
    ]);

    return { topbar, demoBanner };
  };
})(window);

