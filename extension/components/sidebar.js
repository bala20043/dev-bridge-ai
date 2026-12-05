(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  DevBridge.Components = DevBridge.Components || {};

  DevBridge.Components.renderSidebar = function renderSidebar(activeRoute, isOpen, onNavigate, onCloseDrawer) {
    const { el, icon, formatNumber } = DevBridge.UI;
    const s = DevBridge.State.get();
    const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;
    const remainingTokens =
      typeof s.tokens.remaining === 'number'
        ? Math.max(0, s.tokens.remaining)
        : Math.max(0, (s.tokens.allocated || 0) - (s.tokens.used || 0));
    const pendingApprovalsCount = s.approvals.filter((a) => a.status === 'Pending').length;

    const navItems = DevBridge.Config.SIDEBAR_NAV.map((item) => {
      const isCurrent =
        activeRoute === item.id ||
        (item.id === 'projects' && (activeRoute === 'project-workspace' || activeRoute === 'delivery-report')) ||
        (item.id === 'create-project' && activeRoute === 'free-project-limit') ||
        (item.id === 'usage' &&
          ['upgrade', 'token-limit', 'upi-payment', 'payment-proof', 'payment-review', 'payment-approved', 'payment-rejected'].includes(activeRoute));

      let badgeCount = null;
      if (item.id === 'approvals' && pendingApprovalsCount > 0) {
        badgeCount = String(pendingApprovalsCount);
      }

      return el(
        'button',
        {
          type: 'button',
          className: `nav-item${isCurrent ? ' is-active' : ''}`,
          'aria-current': isCurrent ? 'page' : null,
          dataset: { route: item.id },
          onClick: () => {
            onCloseDrawer();
            onNavigate(item.id);
          }
        },
        [
          el('span', { className: 'nav-item-left' }, [
            icon(item.icon, 'nav-icon'),
            el('span', { text: item.label })
          ]),
          badgeCount ? el('span', { className: 'nav-badge', text: badgeCount }) : null
        ]
      );
    });

    const sidebar = el(
      'aside',
      {
        className: `sidebar${isOpen ? ' is-open' : ''}`,
        'aria-label': 'Workspace navigation'
      },
      [
        el('div', { className: 'sidebar-brand' }, [
          el('div', { className: 'brand-lockup' }, [
            el('img', {
              src: 'assets/images/devbridge-logo.svg',
              alt: 'DevBridge AI logo',
              className: 'brand-logo'
            }),
            el('div', {}, [
              el('div', { className: 'brand-name', text: 'DevBridge AI' }),
              el('div', { className: 'brand-subtitle', text: 'ChatGPT + Antigravity' })
            ])
          ]),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-ghost btn-sm menu-toggle-btn',
              'aria-label': 'Close navigation menu',
              onClick: onCloseDrawer
            },
            icon('close', 'nav-icon')
          )
        ]),
        el('nav', { className: 'sidebar-nav' }, navItems),
        el('div', { className: 'sidebar-footer' }, [
          el('div', { className: 'account-summary-box' }, [
            el('div', { className: 'row', style: { alignItems: 'center', gap: '8px' } }, [
              s.auth.status === 'signed_in' && s.auth.avatarUrl
                ? el('img', {
                    src: s.auth.avatarUrl,
                    alt: s.auth.displayName || 'User avatar',
                    style: { width: '28px', height: '28px', borderRadius: '999px', objectFit: 'cover' }
                  })
                : null,
              el('div', { style: { minWidth: 0 } }, [
                el('div', {
                  className: 'account-summary-name',
                  text: s.auth.status === 'signed_in' ? (s.auth.displayName || s.auth.email || 'Signed In') : 'Not Signed In'
                }),
                s.auth.status === 'signed_in' && s.auth.email
                  ? el('div', {
                      className: 'text-small text-muted',
                      style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                      text: s.auth.email
                    })
                  : null
              ])
            ].filter(Boolean)),
            el('div', { className: 'account-summary-meta' }, [
              el('span', {
                className: `plan-pill${s.plan === 'premium' ? ' is-premium' : ''}`,
                text: s.plan === 'premium' ? 'Premium Plan' : 'Free Plan'
              }),
              el('span', { text: `${formatNumber(remainingTokens)} DevBridge credits` })
            ])
          ]),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-sidebar-upgrade btn-sm btn-block',
              onClick: () => {
                onCloseDrawer();
                onNavigate('upgrade');
              }
            },
            s.plan === 'premium' ? 'View Premium Plan' : 'Upgrade to Premium'
          )
        ])
      ]
    );

    const backdrop = el('div', {
      className: `sidebar-backdrop${isOpen ? ' is-open' : ''}`,
      'aria-hidden': 'true',
      onClick: onCloseDrawer
    });

    return { sidebar, backdrop };
  };
})(window);

