(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  DevBridge.Pages.Usage = function renderUsage(navigate) {
    const { el, banner, staleBanner, progressBar, formatNumber, formatDate, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const signedIn = Boolean(s.auth && s.auth.status === 'signed_in');
    const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;
    const summary = DevBridge.TokenService.getSummary();

    const byProject = {};
    const byOperation = {};
    for (const entry of s.tokenHistory) {
      const pName = entry.projectName || 'Account Wallet';
      const opName = entry.operation || entry.source || 'Coordination';
      const usedVal = Number(entry.tokensUsed || 0);
      byProject[pName] = (byProject[pName] || 0) + usedVal;
      byOperation[opName] = (byOperation[opName] || 0) + usedVal;
    }

    const warningBanner = summary.isExhausted || summary.remaining < 500
      ? banner(
          'error',
          summary.remaining <= 0
            ? 'Your DevBridge credits have been exhausted'
            : 'Insufficient DevBridge credits to start new planning',
          `You have ${formatNumber(summary.remaining)} DevBridge credits remaining. At least 500 DevBridge credits are required to create and plan a project.`,
          [
            el('button', { type: 'button', className: 'btn btn-primary btn-sm', onClick: () => navigate('upgrade') }, 'View Plans')
          ]
        )
      : summary.isLow
        ? banner(
            'warning',
            'Low DevBridge credits warning',
            `You have used ${summary.percentUsed}% of your allocated DevBridge credits (${formatNumber(summary.remaining)} DevBridge credits remaining).`
          )
        : null;

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Usage & DevBridge Credits' }),
          el('p', { className: 'page-description', text: 'Track your DevBridge credit balance, plan limits, and AI provider telemetry.' })
        ]),
        el('div', { className: 'page-actions' }, [
          el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('upgrade') }, 'Upgrade to Premium')
        ])
      ]),

      banner(
        'info',
        signedIn ? 'About DevBridge Credits' : 'About DevBridge Credits (Demo Preview)',
        'DevBridge credits track platform coordination, planning, execution, and review stages. They are separate from your external ChatGPT and Google Antigravity subscriptions.'
      ),

      staleBanner(s.syncStatus),
      warningBanner,

      el('section', { className: 'grid grid-4' }, [
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Plan Allowance' }),
          el('div', { className: 'stat-value', text: formatNumber(summary.allocated) }),
          el('div', { className: 'stat-note', text: `${planCfg.name} (${planCfg.autoRefill ? 'Monthly refill' : 'Credit-based'})` })
        ]),
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'DevBridge Credits Used' }),
          el('div', { className: 'stat-value', text: formatNumber(summary.used) }),
          el('div', { className: 'stat-note', text: `${summary.percentUsed}% consumed` })
        ]),
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Remaining DevBridge Credits' }),
          el('div', { className: 'stat-value', text: formatNumber(summary.remaining) }),
          el('div', { className: 'stat-note', text: summary.remaining < 500 ? 'Below 500-credit planning minimum' : 'Available for projects' })
        ]),
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: 'Projects & Sessions' }),
          el('div', {
            className: 'stat-value',
            text:
              s.plan === 'premium'
                ? `${s.monthlyProjectsCreated || 0} / ${planCfg.projectsLimit}`
                : `${s.lifetimeProjectsCreated || 0} created`
          }),
          el('div', {
            className: 'stat-note',
            text: `${s.plan === 'premium' ? 'Monthly creations' : 'Lifetime history (unlimited while credits remain)'} · Max ${planCfg.activeSessionsLimit} active session${planCfg.activeSessionsLimit > 1 ? 's' : ''}`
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
        s.auth && s.auth.status === 'signed_in'
          ? null
          : el('div', { className: 'row' }, [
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
        el('h2', { className: 'card-title', text: signedIn ? 'Credit Usage History' : 'Token Usage History (Demo Log)' }),
        s.tokenHistory.length
          ? el('div', { className: 'table-wrap' }, [
              el('table', { className: 'table' }, [
                el('thead', {}, [
                  el('tr', {}, [
                    el('th', { text: 'Date & Time' }),
                    el('th', { text: 'Project' }),
                    el('th', { text: 'Operation' }),
                    el('th', { text: 'Credits / Tokens' })
                  ])
                ]),
                el(
                  'tbody',
                  {},
                  s.tokenHistory.map((item) =>
                    el('tr', {}, [
                      el('td', { text: formatDate(item.timestamp || item.createdAt) }),
                      el('td', { text: item.projectName || 'Account Wallet' }),
                      el('td', { text: item.operation || item.source || 'Coordination' }),
                      el('td', { className: 'mono', text: formatNumber(item.tokensUsed || 0) })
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
      ['DevBridge credits', '100,000 starting credits', '1,000,000/month'],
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
            el('li', { text: '• 100,000 starting DevBridge credits' }),
            el('li', { text: '• Create projects while DevBridge credits remain' }),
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
          text: 'Payment & Terms: UPI payments require manual verification before Premium access is activated.'
        })
      ])
    ]);
  };

  DevBridge.Pages.FreeProjectLimit = function renderFreeProjectLimit(navigate) {
    const { el, banner, formatNumber } = DevBridge.UI;
    const s = DevBridge.State.get();
    const isPremium = s.plan === 'premium';
    const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;
    const summary = DevBridge.TokenService.getSummary();

    if (!isPremium && summary.remaining >= 500) {
      return el('div', { className: 'status-hero-card' }, [
        el('span', { className: 'badge badge-success', text: 'Free Plan Eligible' }),
        el('h1', { className: 'page-heading', text: 'You can create another project.' }),
        el('p', {
          className: 'text-muted',
          text: `You have ${formatNumber(summary.remaining)} DevBridge credits remaining (${s.lifetimeProjectsCreated || 0} lifetime project${(s.lifetimeProjectsCreated || 0) === 1 ? '' : 's'} created so far).`
        }),
        el('div', { className: 'row' }, [
          el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('create-project', { bypassLimits: true }) }, 'Create New Project'),
          el('button', { type: 'button', className: 'btn btn-secondary', onClick: () => navigate('projects') }, 'View My Projects')
        ])
      ]);
    }

    return el('div', { className: 'status-hero-card' }, [
      el('span', {
        className: 'badge badge-warning',
        text: isPremium ? 'Monthly Project Allowance Reached' : 'Insufficient DevBridge Credits'
      }),
      el('h1', {
        className: 'page-heading',
        text: isPremium
          ? 'You have used your monthly project allowance.'
          : 'Insufficient DevBridge credits to start a new project.'
      }),
      el('p', {
        className: 'text-muted',
        text: isPremium
          ? `You have created ${s.monthlyProjectsCreated || 0} of ${planCfg.projectsLimit} monthly projects allowed on the Premium plan. Archiving or deleting a project does not restore your monthly creation allowance.`
          : `You have ${formatNumber(summary.remaining)} DevBridge credits remaining. At least 500 DevBridge credits are needed to create and plan a project.`
      }),
      banner(
        'info',
        'Existing projects & reports stay open',
        'Your existing projects and downloadable reports remain accessible and are never locked or deleted.'
      ),
      el('div', { className: 'row' }, [
        !isPremium
          ? el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('upgrade') }, 'Upgrade to Premium')
          : null,
        el('button', { type: 'button', className: 'btn btn-secondary', onClick: () => navigate('projects') }, 'Continue Existing Project'),
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => navigate('usage') }, 'View Credits & Usage')
      ])
    ]);
  };

  DevBridge.Pages.TokenLimit = function renderTokenLimit(navigate) {
    const { el, banner, formatNumber } = DevBridge.UI;
    const summary = DevBridge.TokenService.getSummary();
    return el('div', { className: 'status-hero-card' }, [
      el('span', { className: 'badge badge-error', text: `${formatNumber(summary.remaining)} DevBridge Credits Remaining` }),
      el('h1', { className: 'page-heading', text: 'Insufficient DevBridge credits.' }),
      el('p', {
        className: 'text-muted',
        text: `You currently have ${formatNumber(summary.remaining)} DevBridge credits. At least 500 DevBridge credits are needed to plan a new project, and development pauses safely when credits run out.`
      }),
      banner(
        'warning',
        'Paused safely — no work lost',
        'You can still inspect existing projects and export all your reports. Upgrading to Premium provides additional monthly DevBridge credits after payment verification.'
      ),
      el('div', { className: 'row' }, [
        el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('upgrade') }, 'Upgrade to Premium'),
        el('button', { type: 'button', className: 'btn btn-secondary', onClick: () => navigate('projects') }, 'View Existing Project'),
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => navigate('activity-reports') }, 'Export Reports')
      ])
    ]);
  };
})(window);

