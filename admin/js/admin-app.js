(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});

  const NAV_ITEMS = [
    { id: 'dashboard', label: 'Dashboard', page: () => DevBridgeAdmin.Pages.Dashboard },
    { id: 'users', label: 'Users', page: () => DevBridgeAdmin.Pages.Users },
    { id: 'payments', label: 'Payments', page: () => DevBridgeAdmin.Pages.Payments },
    { id: 'plans', label: 'Plans & Tokens', page: () => DevBridgeAdmin.Pages.Plans },
    { id: 'audit', label: 'Audit History', page: () => DevBridgeAdmin.Pages.Audit },
    { id: 'settings', label: 'Settings', page: () => DevBridgeAdmin.Pages.Settings }
  ];

  let activeRoute = 'dashboard';
  let drawerOpen = false;
  let sessionExpiredPreview = false;

  function renderAccessDeniedGate(isExpired) {
    const { el } = DevBridgeAdmin.UI;
    return el('main', { className: 'admin-login-shell' }, [
      el('section', { className: 'admin-login-card stack' }, [
        el('div', { className: 'row' }, [
          el('img', { src: 'assets/admin-logo.svg', alt: 'DevBridge Admin', className: 'brand-logo' }),
          el('div', {}, [
            el('h1', { className: 'page-heading', text: isExpired ? 'Session Expired' : 'Access Denied' }),
            el('p', { className: 'text-small text-muted', text: 'DevBridge Private Admin Console' })
          ])
        ]),
        el('div', { className: 'alert alert-error' }, [
          el('div', {
            className: 'alert-title',
            text: isExpired ? 'Administrator session has expired' : 'Fail-Closed Security Guard Active'
          }),
          el('div', {
            text: isExpired
              ? 'Your preview session was closed. Sign in again once Phase 2 backend authentication is active.'
              : 'No active administrator session exists. Phase 1 backend authentication is not configured.'
          })
        ]),
        el('div', { className: 'stack-sm' }, [
          el('a', { href: 'login.html', className: 'btn btn-primary btn-block' }, 'Go to Admin Sign In'),
          el(
            'a',
            {
              href: 'index.html?preview=phase1-design',
              className: 'btn btn-outline btn-block',
              onClick: (e) => {
                if (isExpired) {
                  e.preventDefault();
                  sessionExpiredPreview = false;
                  render();
                }
              }
            },
            'Inspect Phase 1 Design Preview (Sample Data Only)'
          )
        ])
      ])
    ]);
  }

  function navigate(next) {
    const valid = NAV_ITEMS.some((n) => n.id === next);
    activeRoute = valid ? next : 'dashboard';
    drawerOpen = false;
    if (global.location.hash !== `#${activeRoute}`) {
      global.location.hash = `#${activeRoute}`;
    }
    render();
  }

  function render() {
    const { el, clear } = DevBridgeAdmin.UI;
    const root = document.getElementById('admin-root');
    if (!root) return;
    clear(root);

    if (sessionExpiredPreview) {
      root.appendChild(renderAccessDeniedGate(true));
      return;
    }

    if (!DevBridgeAdmin.AuthService.isDesignPreviewEnabled()) {
      root.appendChild(renderAccessDeniedGate(false));
      return;
    }

    const activeItem = NAV_ITEMS.find((n) => n.id === activeRoute) || NAV_ITEMS[0];
    const pageFactory = activeItem.page();

    const sidebar = el('aside', { className: `sidebar${drawerOpen ? ' is-open' : ''}`, 'aria-label': 'Admin navigation' }, [
      el('div', { className: 'sidebar-brand' }, [
        el('div', { className: 'brand-lockup' }, [
          el('img', { src: 'assets/admin-logo.svg', alt: 'DevBridge Admin', className: 'brand-logo' }),
          el('div', {}, [
            el('div', { className: 'brand-name', text: 'DevBridge Admin' }),
            el('div', { className: 'brand-subtitle', text: 'Phase 1 Design Preview' })
          ])
        ])
      ]),
      el(
        'nav',
        { className: 'sidebar-nav' },
        NAV_ITEMS.map((item) =>
          el(
            'button',
            {
              type: 'button',
              className: `nav-item${item.id === activeRoute ? ' is-active' : ''}`,
              onClick: () => navigate(item.id)
            },
            item.label
          )
        )
      ),
      el('div', { className: 'sidebar-footer' }, [
        el('div', { className: 'text-small', text: 'Preview Identity: Sample Admin' }),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline btn-sm btn-block',
            onClick: () => {
              sessionExpiredPreview = true;
              render();
            }
          },
          'Test Session Expired'
        ),
        el('a', { href: 'login.html', className: 'btn btn-danger btn-sm btn-block' }, 'Sign Out')
      ])
    ]);

    const backdrop = el('div', {
      className: `sidebar-backdrop${drawerOpen ? ' is-open' : ''}`,
      onClick: () => {
        drawerOpen = false;
        render();
      }
    });

    const previewBar = el('div', { className: 'preview-warning-bar', role: 'region', 'aria-label': 'Design preview banner' }, [
      el('span', {
        text: 'DEVELOPMENT DESIGN PREVIEW ONLY — NOT AUTHENTICATED — NON-SENSITIVE SAMPLE DATA — EXCLUDED FROM PRODUCTION EXTENSION'
      }),
      el('a', { href: 'login.html', className: 'btn btn-outline btn-sm' }, 'Return to Admin Login')
    ]);

    const topbar = el('header', { className: 'topbar' }, [
      el('div', { className: 'row' }, [
        el(
          'button',
          {
            type: 'button',
            className: 'menu-toggle-btn',
            'aria-label': 'Toggle admin menu',
            onClick: () => {
              drawerOpen = true;
              render();
            }
          },
          '☰'
        ),
        el('strong', { text: activeItem.label })
      ]),
      el('span', { className: 'badge badge-warning', text: 'Sample Data Mode' })
    ]);

    const main = el('main', { className: 'page-content' }, pageFactory(navigate));

    root.appendChild(
      el('div', { className: 'app-shell' }, [
        sidebar,
        backdrop,
        el('div', { className: 'main-wrapper' }, [previewBar, topbar, main])
      ])
    );
  }

  DevBridgeAdmin.App = {
    navigate,
    rerender: render
  };

  document.addEventListener('DOMContentLoaded', () => {
    const hash = (global.location.hash || '').replace(/^#/, '').trim();
    if (NAV_ITEMS.some((n) => n.id === hash)) activeRoute = hash;
    DevBridgeAdmin.DataService.subscribe(() => render());
    render();
  });
})(window);

