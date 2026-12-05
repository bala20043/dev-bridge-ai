(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  DevBridge.Components = DevBridge.Components || {};

  const ROUTE_META = {
    home: { title: 'Home Dashboard', subtitle: 'Overview of your projects, AI connections, and DevBridge credits' },
    projects: { title: 'My Projects', subtitle: 'Open, continue, archive, or manage your projects' },
    'create-project': { title: 'Create Project', subtitle: 'Simple 3-step guide to describe what you want to build' },
    'project-workspace': { title: 'Project Workspace', subtitle: 'Monitor AI planning, coding, testing, and approvals' },
    tasks: { title: 'Tasks', subtitle: 'Track every step across all 12 development states' },
    'activity-reports': { title: 'Activity & Reports', subtitle: 'Live timeline, test evidence, and local report exports' },
    'project-memory': { title: 'Project Memory', subtitle: 'Saved requirements, decisions, problems, and summaries' },
    approvals: { title: 'Approvals', subtitle: 'Review and control sensitive AI operations' },
    connections: { title: 'Connections', subtitle: 'Connect ChatGPT and Google Antigravity' },
    usage: { title: 'Usage & Premium', subtitle: 'DevBridge credits wallet and monthly usage breakdown' },
    upgrade: { title: 'Upgrade to Premium', subtitle: 'Compare Free and Premium DevBridge credit allowances' },
    'free-project-limit': { title: 'Free Project Limit', subtitle: 'Plan allowance or DevBridge credit check' },
    'token-limit': { title: 'DevBridge Credits Exhausted', subtitle: 'Development operations paused safely' },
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

    const isSignedIn = s.auth && s.auth.status === 'signed_in';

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
        el('span', {
          className: `badge ${isSignedIn ? 'badge-success' : 'badge-neutral'}`,
          text: isSignedIn ? (s.auth.displayName || s.auth.email || 'Signed In') : 'Signed Out'
        }),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            onClick: () => onNavigate('create-project')
          },
          'Create Project'
        ),
        isSignedIn
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline btn-sm',
                id: 'btn-header-signout',
                onClick: async () => {
                  await DevBridge.AuthService.signOut();
                  toast('Signed out.', 'success');
                  onNavigate('login');
                }
              },
              'Sign Out'
            )
          : null
      ].filter(Boolean))
    ]);

    return { topbar, demoBanner: null };
  };
})(window);

