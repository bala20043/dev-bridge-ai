(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  DevBridge.Pages.Usage = function renderUsage(navigate) {
    const { el, banner, progressBar, formatNumber, formatDate, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;
    const summary = DevBridge.TokenService.getSummary();

    const byProject = {};
    const byOperation = {};
    for (const entry of s.tokenHistory) {
      byProject[entry.projectName] = (byProject[entry.projectName] || 0) + entry.tokensUsed;
      byOperation[entry.operation] = (byOperation[entry.operation] || 0) + entry.tokensUsed;
    }

    const warningBanner = summary.isExhausted
      ? banner(
          'error',
          'Your development tokens have been used',
          'Remaining tokens are 0. New development operations pause safely until you reset demo usage or upgrade to Premium.',
          [
            el('button', { type: 'button', className: 'btn btn-primary btn-sm', onClick: () => navigate('token-limit') }, 'Open Limit Screen')
          ]
        )
      : summary.isLow
        ? banner(
            'warning',
            'Low-token warning',
            `You have used ${summary.percentUsed}% of your available DevBridge tokens (${formatNumber(summary.remaining)} remaining).`
          )
        : null;

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Usage & Token Management' }),
          el('p', { className: 'page-description', text: 'Track your DevBridge coordination token allowance and preview plan limits.' })
        ]),
        el('div', { className: 'page-actions' }, [
          el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('upgrade') }, 'Upgrade to Premium')
        ])
      ]),

      banner(
        'info',
        'About DevBridge Tokens (Configurable Demo Model)',
        'DevBridge tokens track platform coordination steps only. They are separate from your ChatGPT and Google Antigravity usage, and DevBridge does not claim to measure exact external ChatGPT conversation tokens.'
      ),

      warningBanner,

      el('section', { className: 'grid grid-4' }, [
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Total Allocated' }),
          el('div', { className: 'stat-value', text: formatNumber(summary.allocated) }),
          el('div', { className: 'stat-note', text: `${planCfg.name} (${planCfg.autoRefill ? 'Monthly refill' : 'No auto refill'})` })
        ]),
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Used Tokens' }),
          el('div', { className: 'stat-value', text: formatNumber(summary.used) }),
          el('div', { className: 'stat-note', text: `${summary.percentUsed}% consumed` })
        ]),
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Remaining Tokens' }),
          el('div', { className: 'stat-value', text: formatNumber(summary.remaining) }),
          el('div', { className: 'stat-note', text: summary.isExhausted ? 'Paused safely' : 'Available for coordination' })
        ]),
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Projects & Sessions' }),
          el('div', {
            className: 'stat-value',
            text: `${s.plan === 'premium' ? (s.monthlyProjectsCreated || 0) : s.lifetimeProjectsCreated} / ${planCfg.projectsLimit}`
          }),
          el('div', {
            className: 'stat-note',
            text: `${s.plan === 'premium' ? 'Monthly creations' : 'Lifetime creations'} · Max ${planCfg.activeSessionsLimit} active session${planCfg.activeSessionsLimit > 1 ? 's' : ''}`
          })
        ])
      ]),

      el('section', { className: 'card stack' }, [
        el('div', { className: 'row-between' }, [
          el('strong', { text: `Allowance Consumed: ${summary.percentUsed}%` }),
          el('span', { className: 'text-small text-muted', text: `${formatNumber(summary.used)} / ${formatNumber(summary.allocated)} tokens` })
        ]),
        progressBar(
          summary.percentUsed,
          summary.isExhausted ? 'error' : summary.isLow ? 'warning' : 'success'
        ),
        el('div', { className: 'row' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline btn-sm',
              onClick: async () => {
                await DevBridge.TokenService.previewLowTokens();
                toast('Low-token warning preview enabled (88% used).');
              }
            },
            'Preview Low Tokens'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline btn-sm',
              onClick: async () => {
                await DevBridge.TokenService.previewTokenExhaustion();
                navigate('token-limit');
              }
            },
            'Preview Token Exhaustion'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              onClick: async () => {
                await DevBridge.TokenService.resetDemoUsage();
                toast('Demo token usage reset to plan default.', 'success');
              }
            },
            'Reset Demo Usage'
          )
        ])
      ]),

      el('div', { className: 'grid grid-2' }, [
        el('section', { className: 'card stack-sm' }, [
          el('h2', { className: 'card-title', text: 'Usage by Project' }),
          Object.keys(byProject).length
            ? Object.entries(byProject).map(([name, val]) =>
                el('div', { className: 'meta-item row-between' }, [
                  el('span', { text: name }),
                  el('strong', { text: `${formatNumber(val)} tokens` })
                ])
              )
            : el('p', { className: 'text-muted', text: 'No project token usage recorded yet.' })
        ]),
        el('section', { className: 'card stack-sm' }, [
          el('h2', { className: 'card-title', text: 'Usage by Operation' }),
          Object.keys(byOperation).length
            ? Object.entries(byOperation).map(([op, val]) =>
                el('div', { className: 'meta-item row-between' }, [
                  el('span', { text: op }),
                  el('strong', { text: `${formatNumber(val)} tokens` })
                ])
              )
            : el('p', { className: 'text-muted', text: 'No operation usage recorded yet.' })
        ])
      ]),

      el('section', { className: 'card stack-sm' }, [
        el('h2', { className: 'card-title', text: 'Token Usage History (Demo Log)' }),
        s.tokenHistory.length
          ? el('div', { className: 'table-wrap' }, [
              el('table', { className: 'table' }, [
                el('thead', {}, [
                  el('tr', {}, [
                    el('th', { text: 'Date & Time' }),
                    el('th', { text: 'Project' }),
                    el('th', { text: 'Operation' }),
                    el('th', { text: 'Tokens Used' })
                  ])
                ]),
                el(
                  'tbody',
                  {},
                  s.tokenHistory.map((item) =>
                    el('tr', {}, [
                      el('td', { text: formatDate(item.timestamp) }),
                      el('td', { text: item.projectName }),
                      el('td', { text: item.operation }),
                      el('td', { className: 'mono', text: formatNumber(item.tokensUsed) })
                    ])
                  )
                )
              ])
            ])
          : el('p', { className: 'text-muted', text: 'No token history entries yet.' })
      ])
    ]);
  };

  DevBridge.Pages.Upgrade = function renderUpgrade(navigate) {
    const { el, banner, statusBadge } = DevBridge.UI;
    const s = DevBridge.State.get();
    const { free, premium } = DevBridge.Config.PLANS;

    const comparisonRows = [
      ['Price', free.priceLabel, premium.priceLabel],
      ['DevBridge tokens', '100,000 trial', '1,000,000/month'],
      ['Projects', free.projectAllowanceLabel, premium.projectAllowanceLabel],
      ['Active sessions', String(free.activeSessionsLimit), String(premium.activeSessionsLimit)],
      ['ChatGPT integration', 'Included', 'Included'],
      ['Antigravity integration', 'Included', 'Included'],
      ['Project reports', 'Included', 'Included']
    ];

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Upgrade to Premium' }),
          el('p', { className: 'page-description', text: 'Simple monthly allowance when you need more projects and tokens.' })
        ])
      ]),

      banner(
        'info',
        'Important Notice About AI Subscriptions',
        'DevBridge Premium covers DevBridge coordination, project allowances, and platform tokens only. It does NOT include or replace your third-party ChatGPT or Google Antigravity subscriptions.'
      ),

      el('section', { className: 'pricing-grid' }, [
        el('article', { className: 'pricing-card' }, [
          el('div', { className: 'row-between' }, [
            el('h2', { className: 'card-title', text: 'Free Plan' }),
            s.plan === 'free' ? statusBadge('Current Plan', 'primary') : null
          ]),
          el('div', { className: 'price-figure', text: free.priceLabel }),
          el('p', { className: 'text-muted', text: 'Great for trying your first software idea safely.' }),
          el('ul', { className: 'feature-list' }, [
            el('li', { text: '• 100,000 trial DevBridge tokens' }),
            el('li', { text: '• 1 lifetime project' }),
            el('li', { text: '• 1 active development session' }),
            el('li', { text: '• ChatGPT & Antigravity integration' }),
            el('li', { text: '• Full project reports included' })
          ]),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline btn-block',
              onClick: () => navigate('home')
            },
            'Continue Free'
          )
        ]),
        el('article', { className: 'pricing-card is-featured' }, [
          el('div', { className: 'row-between' }, [
            el('h2', { className: 'card-title', text: 'Premium Plan' }),
            s.plan === 'premium'
              ? statusBadge('Current Plan (Demo)', 'success')
              : statusBadge('Recommended', 'primary')
          ]),
          el('div', { className: 'price-figure', text: premium.priceLabel }),
          el('p', { className: 'text-muted', text: 'For builders running multiple apps and regular development sessions.' }),
          el('ul', { className: 'feature-list' }, [
            el('li', { text: '• 1,000,000 DevBridge tokens per month' }),
            el('li', { text: '• Up to 10 projects per month' }),
            el('li', { text: '• Up to 3 active sessions at once' }),
            el('li', { text: '• ChatGPT & Antigravity integration' }),
            el('li', { text: '• Full project reports & priority support' })
          ]),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-primary btn-lg btn-block',
              id: 'btn-choose-premium',
              onClick: () => navigate('upi-payment')
            },
            'Choose Premium'
          )
        ])
      ]),

      el('section', { className: 'card stack-sm' }, [
        el('h2', { className: 'card-title', text: 'Side-by-Side Comparison' }),
        el('div', { className: 'table-wrap' }, [
          el('table', { className: 'table' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { text: 'Feature' }),
                el('th', { text: 'Free' }),
                el('th', { text: 'Premium' })
              ])
            ]),
            el(
              'tbody',
              {},
              comparisonRows.map(([feat, fVal, pVal]) =>
                el('tr', {}, [
                  el('td', { text: feat }),
                  el('td', { text: fVal }),
                  el('td', {}, el('strong', { text: pVal }))
                ])
              )
            )
          ])
        ]),
        el('p', {
          className: 'text-small text-muted mt-4',
          text: 'Payment & Terms: Phase 1 displays configurable proposed pricing. In production, UPI payments require manual verification before Premium access is activated.'
        })
      ]),

      el('section', { className: 'card card-compact subtle-card stack-sm' }, [
        el('strong', { text: 'Phase 1 Screen Previews (For UI Testing)' }),
        el('div', { className: 'row' }, [
          el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('free-project-limit') }, 'Preview Free Project Limit'),
          el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('token-limit') }, 'Preview Token Limit'),
          el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('payment-review') }, 'Preview Payment Under Review'),
          el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('payment-approved') }, 'Preview Premium Activated'),
          el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('payment-rejected') }, 'Preview Payment Needs Correction')
        ])
      ])
    ]);
  };

  DevBridge.Pages.FreeProjectLimit = function renderFreeProjectLimit(navigate) {
    const { el, banner } = DevBridge.UI;
    const s = DevBridge.State.get();
    const isPremium = s.plan === 'premium';
    const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;

    return el('div', { className: 'status-hero-card' }, [
      el('span', {
        className: 'badge badge-warning',
        text: isPremium ? 'Monthly Project Allowance Reached (Demo)' : 'Free Plan Limit Reached'
      }),
      el('h1', {
        className: 'page-heading',
        text: isPremium
          ? 'You have used your monthly project allowance.'
          : 'You have used your free project.'
      }),
      el('p', {
        className: 'text-muted',
        text: isPremium
          ? `You have created ${s.monthlyProjectsCreated || 0} of ${planCfg.projectsLimit} monthly projects allowed on the demo Premium plan. Archiving or deleting a project does not restore your monthly creation allowance.`
          : 'Upgrade to Premium to start another project. You can continue your existing project while tokens remain, and all your reports stay accessible.'
      }),
      banner(
        'info',
        'Existing projects & reports stay open',
        isPremium
          ? 'Your existing projects and downloadable reports remain accessible until your next monthly cycle.'
          : 'Your existing project and downloadable reports are never locked or deleted when you reach the 1-project free allowance.'
      ),
      el('div', { className: 'row' }, [
        !isPremium
          ? el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('upgrade') }, 'Upgrade to Premium')
          : null,
        el('button', { type: 'button', className: 'btn btn-secondary', onClick: () => navigate('projects') }, 'Continue Existing Project'),
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => navigate('usage') }, 'View Usage')
      ])
    ]);
  };

  DevBridge.Pages.TokenLimit = function renderTokenLimit(navigate) {
    const { el, banner } = DevBridge.UI;
    return el('div', { className: 'status-hero-card' }, [
      el('span', { className: 'badge badge-error', text: '0 Tokens Remaining' }),
      el('h1', { className: 'page-heading', text: 'Your development tokens have been used.' }),
      el('p', {
        className: 'text-muted',
        text: 'New development operations must pause safely until additional tokens are available. No work has been lost.'
      }),
      banner(
        'warning',
        'Paused safely — no fake activation',
        'You can still inspect existing projects and export all your reports. Upgrading to Premium requires manual payment verification.'
      ),
      el('div', { className: 'row' }, [
        el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('upgrade') }, 'Upgrade to Premium'),
        el('button', { type: 'button', className: 'btn btn-secondary', onClick: () => navigate('projects') }, 'View Existing Project'),
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => navigate('activity-reports') }, 'Export Reports')
      ])
    ]);
  };
})(window);

