(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let categoryFilter = 'ALL';

  function formatReportMarkdown(report) {
    return [
      `# ${report.title}`,
      `Generated: ${report.createdAt}`,
      '',
      '## Implementation Summary',
      report.summary,
      '',
      '## Modified Files',
      ...(report.modifiedFiles || []).map((f) => `- ${f}`),
      '',
      '## Commands Executed',
      ...(report.commandsExecuted || []).map((c) => `- ${c}`),
      '',
      '## Test Evidence',
      `Passed: ${report.passedTests} | Failed: ${report.failedTests}`,
      report.testEvidence,
      '',
      '## Known Issues',
      ...(report.knownIssues || []).map((i) => `- ${i}`),
      '',
      '## Recommended Next Steps',
      ...(report.nextSteps || []).map((n) => `- ${n}`)
    ].join('\n');
  }

  DevBridge.Pages.ActivityReports = function renderActivityReports(navigate) {
    const { el, banner, staleBanner, statusBadge, formatDate, emptyState, downloadTextFile, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const signedIn = Boolean(s.auth && s.auth.status === 'signed_in');

    const filteredActivities = s.activities.filter(
      (a) => categoryFilter === 'ALL' || a.category === categoryFilter
    );

    const categories = [
      'ALL',
      'Project Creation',
      'Plan Received',
      'Task Assigned',
      'Files Modified',
      'Test Results',
      'Errors',
      'Approval Request',
      'Reviews',
      'Project Completion'
    ];

    const timelineSection = el('section', { className: 'card stack' }, [
      el('div', { className: 'row-between' }, [
        el('div', {}, [
          el('h2', { className: 'card-title', text: 'Activity Timeline' }),
          el('p', { className: 'card-subtitle', text: 'Chronological log of project creation, AI handoffs, tests, and approvals' })
        ]),
        el(
          'select',
          {
            className: 'select filter-select',
            'aria-label': 'Filter activity by category',
            onChange: (e) => {
              categoryFilter = e.target.value;
              DevBridge.Router.rerender();
            }
          },
          categories.map((c) =>
            el('option', { value: c, selected: categoryFilter === c, text: c === 'ALL' ? 'All Event Types' : c })
          )
        )
      ]),
      filteredActivities.length
        ? el(
            'div',
            { className: 'timeline' },
            filteredActivities.map((act) =>
              el('div', { className: 'timeline-item' }, [
                el('span', { className: `timeline-marker is-${act.tone || 'info'}` }),
                el('div', { className: 'flex-1' }, [
                  el('div', { className: 'row-between' }, [
                    el('div', { className: 'row' }, [
                      statusBadge(act.category, act.tone === 'error' ? 'error' : act.tone === 'warning' ? 'warning' : act.tone === 'success' ? 'success' : 'primary'),
                      el('strong', { text: act.actor })
                    ]),
                    el('span', { className: 'text-small text-muted', text: formatDate(act.timestamp) })
                  ]),
                  el('p', { className: 'text-muted mt-4', text: act.message })
                ])
              ])
            )
          )
        : el('p', { className: 'text-muted', text: 'No matching activity events recorded yet.' })
    ]);

    const reportsSection =
      s.reports.length === 0
        ? emptyState(
            'No test or progress reports yet',
            'DevBridge AI never generates false test reports. Reports appear here once tests run.',
            [
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-primary',
                  onClick: () => navigate('create-project')
                },
                'Create Project'
              )
            ]
          )
        : el(
            'div',
            { className: 'stack' },
            s.reports.map((rpt) =>
              el('article', { className: 'card stack' }, [
                el('div', { className: 'row-between' }, [
                  el('div', {}, [
                    el('h2', { className: 'card-title', text: rpt.title || `Execution Report (${rpt.reportKey || rpt.id})` }),
                    el('div', { className: 'card-subtitle', text: `Recorded ${formatDate(rpt.createdAt || rpt.submittedAt)}` })
                  ]),
                  el('div', { className: 'row' }, [
                    el(
                      'button',
                      {
                        type: 'button',
                        className: 'btn btn-outline btn-sm',
                        onClick: () => {
                          downloadTextFile(`${rpt.id}.json`, JSON.stringify(rpt, null, 2), 'application/json');
                          toast('Report exported as JSON.', 'success');
                        }
                      },
                      'Export JSON'
                    ),
                    el(
                      'button',
                      {
                        type: 'button',
                        className: 'btn btn-secondary btn-sm',
                        onClick: () => {
                          downloadTextFile(`${rpt.id}.md`, formatReportMarkdown(rpt), 'text/markdown');
                          toast('Report exported as Markdown.', 'success');
                        }
                      },
                      'Export Markdown'
                    )
                  ])
                ]),
                banner(
                  rpt.failedTests > 0 ? 'warning' : 'info',
                  `Test Summary: ${rpt.passedTests} passed · ${rpt.failedTests} failed${rpt.evidence && Array.isArray(rpt.evidence.testCases) ? ` · ${rpt.evidence.testCases.length} identified case(s)` : ' · (Distinct identities missing)'}${signedIn ? '' : ' (Sample Demo Fixture)'}`,
                  rpt.testEvidence || rpt.testResults || 'Not reported yet'
                ),
                el('div', {}, [
                  el('h3', { className: 'form-label', text: 'Implementation Summary' }),
                  el('p', { className: 'text-muted', text: rpt.summary })
                ]),
                el('div', { className: 'grid grid-2' }, [
                  el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Modified Files' }),
                    el('ul', {}, (rpt.modifiedFiles || []).map((f) => el('li', { className: 'mono text-small', text: f })))
                  ]),
                  el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Commands Executed' }),
                    el('ul', {}, (rpt.commandsExecuted || []).map((c) => el('li', { className: 'mono text-small', text: c })))
                  ]),
                  el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Known Issues' }),
                    el('ul', {}, (rpt.knownIssues || []).map((i) => el('li', { className: 'text-small', text: i })))
                  ]),
                  el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Recommended Next Steps' }),
                    el('ul', {}, (rpt.nextSteps || []).map((n) => el('li', { className: 'text-small', text: n })))
                  ])
                ])
              ])
            )
          );

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Activity & Reports' }),
          el('p', { className: 'page-description', text: 'Review every recorded event, honest test evidence, and export demo reports locally.' })
        ]),
        el('div', { className: 'page-actions' }, [
          el('button', { type: 'button', className: 'btn btn-outline', onClick: () => navigate('delivery-report') }, 'Final Delivery Report')
        ])
      ]),
      staleBanner(s.syncStatus),
      reportsSection,
      timelineSection
    ]);
  };
})(window);

