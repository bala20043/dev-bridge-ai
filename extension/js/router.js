(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const PAGE_RENDERERS = {
    login: () => DevBridge.Pages.Login,
    home: () => DevBridge.Pages.Home,
    projects: () => DevBridge.Pages.Projects,
    'create-project': () => DevBridge.Pages.CreateProject,
    'project-workspace': () => DevBridge.Pages.ProjectWorkspace,
    tasks: () => DevBridge.Pages.Tasks,
    'activity-reports': () => DevBridge.Pages.ActivityReports,
    'project-memory': () => DevBridge.Pages.ProjectMemory,
    approvals: () => DevBridge.Pages.Approvals,
    connections: () => DevBridge.Pages.Connections,
    usage: () => DevBridge.Pages.Usage,
    upgrade: () => DevBridge.Pages.Upgrade,
    'free-project-limit': () => DevBridge.Pages.FreeProjectLimit,
    'token-limit': () => DevBridge.Pages.TokenLimit,
    'upi-payment': () => DevBridge.Pages.UpiPayment,
    'payment-proof': () => DevBridge.Pages.PaymentProof,
    'payment-review': () => DevBridge.Pages.PaymentReview,
    'payment-approved': () => DevBridge.Pages.PaymentApproved,
    'payment-rejected': () => DevBridge.Pages.PaymentRejected,
    settings: () => DevBridge.Pages.Settings,
    help: () => DevBridge.Pages.Help,
    'delivery-report': () => DevBridge.Pages.DeliveryReport
  };

  let currentRoute = 'login';
  let drawerOpen = false;

  function parseHashRoute() {
    const raw = (global.location.hash || '').replace(/^#/, '').trim();
    if (!raw || !PAGE_RENDERERS[raw]) return null;
    return raw;
  }

  function resolveInitialRoute() {
    const requested = parseHashRoute();
    const s = DevBridge.State.get();
    if (s.auth.status === 'signed_out') {
      return requested && requested !== 'login' ? 'login' : 'login';
    }
    return requested || 'home';
  }

  function render() {
    const { el, clear } = DevBridge.UI;
    const root = document.getElementById('app-root');
    if (!root) return;
    clear(root);

    const s = DevBridge.State.get();
    if (s.auth.status === 'signed_out' && currentRoute !== 'login') {
      currentRoute = 'login';
    }

    // Reduced motion preference toggle via CSS class (no inline style mutations)
    if (s.settings?.appearance?.reducedMotion) {
      document.documentElement.classList.add('no-transitions');
    } else {
      document.documentElement.classList.remove('no-transitions');
    }

    if (currentRoute === 'login') {
      const loginView = DevBridge.Pages.Login(navigate);
      root.appendChild(el('main', { id: 'main-content', tabindex: '-1' }, loginView));
      return;
    }

    const { sidebar, backdrop } = DevBridge.Components.renderSidebar(
      currentRoute,
      drawerOpen,
      navigate,
      () => {
        drawerOpen = false;
        render();
      }
    );

    const { topbar, demoBanner } = DevBridge.Components.renderHeader(
      currentRoute,
      () => {
        drawerOpen = true;
        render();
      },
      navigate
    );

    const factory = PAGE_RENDERERS[currentRoute] || PAGE_RENDERERS.home;
    let pageNode;
    try {
      const pageFn = factory();
      pageNode = pageFn ? pageFn(navigate) : el('div', { text: 'Page not found.' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pageNode = el('section', { className: 'card stack', role: 'alert' }, [
        el('h2', { className: 'card-title', text: 'Something went wrong rendering this view' }),
        el('p', { className: 'text-muted', text: msg }),
        el('div', { className: 'row' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-primary btn-sm',
              onClick: () => navigate('home')
            },
            'Return to Home'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline btn-sm',
              onClick: () => render()
            },
            'Retry Page'
          )
        ])
      ]);
    }

    const main = el('main', { id: 'main-content', className: 'page-content', tabindex: '-1' }, pageNode);

    const shell = el('div', { className: 'app-shell' }, [
      sidebar,
      backdrop,
      el('div', { className: 'main-wrapper' }, [topbar, demoBanner, main])
    ]);

    root.appendChild(shell);
  }

  function navigate(nextRoute, options) {
    let target = PAGE_RENDERERS[nextRoute] ? nextRoute : 'home';

    // Guard create-project entry when free limit, monthly limit, or token limit reached
    if (target === 'create-project' && !options?.bypassLimits) {
      const check = DevBridge.ProjectService.checkCreationEligibility();
      if (!check.allowed) {
        if (check.reason === 'TOKEN_LIMIT_REACHED') {
          target = 'token-limit';
        } else if (
          check.reason === 'FREE_PROJECT_LIMIT_REACHED' ||
          check.reason === 'MONTHLY_PROJECT_LIMIT_REACHED'
        ) {
          target = 'free-project-limit';
        }
      }
    }

    currentRoute = target;
    drawerOpen = false;
    if (global.location.hash !== `#${target}`) {
      global.location.hash = `#${target}`;
    }
    render();
    const main = document.getElementById('main-content');
    if (main && options?.focusMain !== false) {
      main.focus({ preventScroll: true });
    }
    global.scrollTo({ top: 0, behavior: 'auto' });
  }

  DevBridge.Router = {
    init() {
      currentRoute = resolveInitialRoute();
      if (global.location.hash !== `#${currentRoute}`) {
        global.location.hash = `#${currentRoute}`;
      }
      global.addEventListener('hashchange', () => {
        const next = parseHashRoute();
        if (next && next !== currentRoute) {
          navigate(next, { focusMain: false });
        }
      });
      DevBridge.State.subscribe(() => render());
      render();
    },
    navigate,
    getCurrentRoute: () => currentRoute,
    rerender: render
  };
})(window);

