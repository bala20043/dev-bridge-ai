(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  DevBridge.Pages.Home = function renderHome(navigate) {
    const { el, statusBadge, formatNumber, formatDate, emptyState, toast } = DevBridge.UI;
    const s = DevBridge.State.get();

    const activeProjects = s.projects.filter((p) => !p.archived && p.status !== 'Completed');
    const completedProjects = s.projects.filter((p) => p.status === 'Completed');
    const pendingTasks = s.tasks.filter(
      (t) => !['Completed', 'Cancelled'].includes(t.status)
    );
    const pendingApprovals = s.approvals.filter((a) => a.status === 'Pending');
    const tokenSummary = DevBridge.TokenService.getSummary();

    const header = el('div', { className: 'page-header' }, [
      el('div', {}, [
        el('h1', {
          className: 'page-heading',
          text: `Welcome, ${s.settings?.profileName || s.auth.displayName}`
        }),
        el('p', {
          className: 'page-description',
          text: 'Coordinate your software ideas step by step. Start by connecting your AI apps, describing your project, and tracking progress safely.'
        })
      ]),
      el('div', { className: 'page-actions' }, [
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary',
            onClick: () => navigate('create-project')
          },
          'Create My Project'
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline',
            onClick: () => navigate('connections')
          },
          'Manage Connections'
        )
      ])
    ]);

    const kpis = el('section', { className: 'grid grid-4', 'aria-label': 'Workspace summary' }, [
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'Active Projects' }),
        el('div', { className: 'stat-value', text: String(activeProjects.length) }),
        el('div', { className: 'stat-note', text: s.projects.length ? (s.auth && s.auth.status === 'signed_in' ? 'In your cloud workspace' : 'In your local workspace') : 'No active projects yet' })
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'Completed Projects' }),
        el('div', { className: 'stat-value', text: String(completedProjects.length) }),
        el('div', {
          className: 'stat-note',
          text: activeProjects[0] && activeProjects[0].totalMandatory > 0
            ? `Active reqs verified: ${Number(activeProjects[0].verifiedMandatory || 0)}/${Number(activeProjects[0].totalMandatory || 0)}`
            : 'Finished & verified builds'
        })
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'Pending Tasks' }),
        el('div', { className: 'stat-value', text: String(pendingTasks.length) }),
        el('div', { className: 'stat-note', text: `${s.tasks.length} total tasks recorded` })
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'DevBridge Credits' }),
        el('div', { className: 'stat-value', text: formatNumber(tokenSummary.remaining) }),
        el('div', { className: 'stat-note', text: `${100 - tokenSummary.percentUsed}% of ${formatNumber(tokenSummary.allocated)} credits left` })
      ])
    ]);

    const onboarding = el('section', { className: 'card', 'aria-labelledby': 'onboarding-heading' }, [
      el('div', { className: 'card-header' }, [
        el('div', {}, [
          el('h2', { id: 'onboarding-heading', className: 'card-title', text: 'How DevBridge AI works in 3 simple steps' }),
          el('p', { className: 'card-subtitle', text: 'No coding background required to follow along.' })
        ]),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            onClick: () => navigate('create-project')
          },
          'Start Step 2'
        )
      ]),
      el('div', { className: 'steps-grid' }, [
        el('div', { className: 'step-tile' }, [
          el('span', { className: 'step-num', text: '1' }),
          el('strong', { text: 'Step 1: Connect your AI apps' }),
          el('p', { className: 'text-small text-muted', text: 'Link ChatGPT for planning & review and Google Antigravity for coding & testing.' })
        ]),
        el('div', { className: 'step-tile' }, [
          el('span', { className: 'step-num', text: '2' }),
          el('strong', { text: 'Step 2: Describe your project' }),
          el('p', { className: 'text-small text-muted', text: 'Write in plain English what features you want and choose your target goals.' })
        ]),
        el('div', { className: 'step-tile' }, [
          el('span', { className: 'step-num', text: '3' }),
          el('strong', { text: 'Step 3: Start building' }),
          el('p', { className: 'text-small text-muted', text: 'Watch progress, approve sensitive steps, and read clear test reports.' })
        ])
      ])
    ]);

    const getConnDisplay = (key) =>
      DevBridge.ConnectionService && typeof DevBridge.ConnectionService.getDisplayState === 'function'
        ? DevBridge.ConnectionService.getDisplayState(s, key)
        : (s.connections && s.connections[key]) || { status: 'Unknown', error: 'Not checked yet.' };

    const bridgeState = getConnDisplay('bridge');
    const cgState = getConnDisplay('chatgpt');
    const agState = getConnDisplay('antigravity');
    const allLiveReady =
      bridgeState.status === 'Connected' && cgState.status === 'Connected' && agState.status === 'Connected';

    const connectionsCard = el('section', { className: 'card' }, [
      el('div', { className: 'card-header' }, [
        el('div', {}, [
          el('h2', { className: 'card-title', text: 'AI Connection Status' }),
          el('p', {
            className: 'card-subtitle',
            text:
              s.auth && s.auth.status === 'signed_in'
                ? allLiveReady
                  ? 'Live bridge, ChatGPT / Codex, and Google Antigravity verified for this account'
                  : 'Live status for paired local bridge, ChatGPT / Codex, and Google Antigravity'
                : 'Sign in to verify live local bridge, ChatGPT / Codex, and Google Antigravity status'
          })
        ]),
        el('div', { className: 'row' }, [
          DevBridge.ConnectionService && typeof DevBridge.ConnectionService.refreshAllConnections === 'function'
            ? el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-secondary btn-sm',
                  onClick: async () => {
                    const res = await DevBridge.ConnectionService.refreshAllConnections();
                    toast(res.message, res.ok ? 'success' : 'error');
                  }
                },
                'Check Live Status'
              )
            : null,
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline btn-sm',
              onClick: () => navigate('connections')
            },
            'Open Connections'
          )
        ])
      ]),
      el('div', { className: 'stack-sm' }, [
        el('div', { className: 'row-between meta-item' }, [
          el('div', {}, [
            el('strong', { text: 'Local Bridge' }),
            el('div', {
              className: 'text-small text-muted',
              text:
                bridgeState.status === 'Connected'
                  ? 'Paired on 127.0.0.1:43117'
                  : bridgeState.error || 'Localhost execution bridge status'
            })
          ]),
          statusBadge(bridgeState.displayStatus || bridgeState.status)
        ]),
        el('div', { className: 'row-between meta-item' }, [
          el('div', {}, [
            el('strong', { text: 'ChatGPT' }),
            el('div', {
              className: 'text-small text-muted',
              text:
                cgState.status === 'Connected'
                  ? 'Planning and final review partner'
                  : cgState.error || 'Planning and final review partner'
            })
          ]),
          statusBadge(cgState.displayStatus || cgState.status)
        ]),
        el('div', { className: 'row-between meta-item' }, [
          el('div', {}, [
            el('strong', { text: 'Google Antigravity' }),
            el('div', {
              className: 'text-small text-muted',
              text:
                agState.status === 'Connected'
                  ? 'Coding, testing, and project database'
                  : agState.error || 'Coding, testing, and project database'
            })
          ]),
          statusBadge(agState.displayStatus || agState.status)
        ])
      ])
    ]);

    const approvalsCard = el('section', { className: 'card' }, [
      el('div', { className: 'card-header' }, [
        el('div', {}, [
          el('h2', { className: 'card-title', text: 'Pending Approval Requests' }),
          el('p', { className: 'card-subtitle', text: 'Sensitive actions wait for your permission' })
        ]),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline btn-sm',
            onClick: () => navigate('approvals')
          },
          'View Approvals'
        )
      ]),
      pendingApprovals.length
        ? el(
            'div',
            { className: 'stack-sm' },
            pendingApprovals.slice(0, 3).map((ap) =>
              el('div', { className: 'meta-item row-between' }, [
                el('div', {}, [
                  el('strong', { text: ap.operation }),
                  el('div', { className: 'text-small text-muted', text: `${ap.projectName} · ${ap.requestingAi}` })
                ]),
                statusBadge(ap.riskLevel)
              ])
            )
          )
        : el('p', {
            className: 'text-muted',
            text: 'No pending approval requests right now. Whenever an AI asks to delete files or change sensitive config, it appears here.'
          })
    ]);

    const activitySection =
      s.projects.length === 0
        ? emptyState(
            'No projects yet — ready to build your first one?',
            `You have ${formatNumber(tokenSummary.remaining)} DevBridge credits available. Free accounts can create projects whenever sufficient DevBridge credits are available.`,
            [
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-primary',
                  onClick: () => navigate('create-project')
                },
                'Create My Project'
              )
            ]
          )
        : el('section', { className: 'card' }, [
            el('div', { className: 'card-header' }, [
              el('div', {}, [
                el('h2', { className: 'card-title', text: 'Recent Project Activity' }),
                el('p', { className: 'card-subtitle', text: 'Latest updates from your workspace' })
              ]),
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-outline btn-sm',
                  onClick: () => navigate('activity-reports')
                },
                'View All Activity'
              )
            ]),
            s.activities.length
              ? el(
                  'div',
                  { className: 'timeline' },
                  s.activities.slice(0, 4).map((act) =>
                    el('div', { className: 'timeline-item' }, [
                      el('span', { className: `timeline-marker is-${act.tone || 'info'}` }),
                      el('div', { className: 'flex-1' }, [
                        el('div', { className: 'row-between' }, [
                          el('strong', { text: `${act.category} · ${act.actor}` }),
                          el('span', { className: 'text-small text-muted', text: formatDate(act.timestamp) })
                        ]),
                        el('p', { className: 'text-muted', text: act.message })
                      ])
                    ])
                  )
                )
              : el('p', { className: 'text-muted', text: 'No activity recorded yet.' })
          ]);

    return el('div', { className: 'stack' }, [
      header,
      kpis,
      onboarding,
      el('div', { className: 'grid grid-2' }, [connectionsCard, approvalsCard]),
      activitySection
    ]);
  };
})(window);
