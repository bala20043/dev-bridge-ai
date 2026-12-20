(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let openHelpTopicId = 'chatgpt-not-connected';
  let diagResults = null;
  let bugDraft = { topic: 'ChatGPT not connected', summary: '', details: '' };
  let bugErrors = {};

  DevBridge.Pages.Settings = function renderSettings(navigate) {
    const { el, banner, confirmDialog, downloadTextFile, toast } = DevBridge.UI;
    const s = DevBridge.State.get();

    const profileNameInput = el('input', {
      id: 'set-profile-name',
      type: 'text',
      className: 'input',
      value: s.auth.displayName || s.settings.profileName || ''
    });

    const roleInput = el('input', {
      id: 'set-role-label',
      type: 'text',
      className: 'input',
      value: s.settings.roleLabel
    });

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Settings' }),
          el('p', { className: 'page-description', text: 'Manage your profile, preferences, local demo data export, and sign-out options.' })
        ])
      ]),

      el('div', { className: 'grid grid-2' }, [
        el('section', { className: 'card stack' }, [
          el('h2', { className: 'card-title', text: 'Account & Profile Information' }),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Account Status' }),
            el('div', {
              className: 'meta-value',
              text: s.auth.status === 'signed_in' ? `Signed In (${s.auth.email})` : 'Signed Out'
            })
          ]),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'set-profile-name', text: 'Display Name' }),
            profileNameInput
          ]),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'set-role-label', text: 'Builder Label' }),
            roleInput
          ]),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-primary btn-sm',
              onClick: async () => {
                await DevBridge.State.update((draft) => {
                  draft.settings.profileName = profileNameInput.value.trim() || draft.auth.displayName || 'DevBridge User';
                  draft.settings.roleLabel = roleInput.value.trim() || 'Builder';
                  draft.auth.displayName = draft.settings.profileName;
                });
                toast('Profile preferences saved locally.', 'success');
              }
            },
            'Save Profile Preferences'
          )
        ]),

        el('section', { className: 'card stack' }, [
          el('h2', { className: 'card-title', text: 'Notifications & Appearance' }),
          el('label', { className: 'checkbox-row' }, [
            el('input', {
              type: 'checkbox',
              checked: Boolean(s.settings.notifications.taskAlerts),
              onChange: async (e) => {
                await DevBridge.State.update((d) => {
                  d.settings.notifications.taskAlerts = e.target.checked;
                });
              }
            }),
            el('span', { text: 'Show alerts when tasks fail or finish' })
          ]),
          el('label', { className: 'checkbox-row' }, [
            el('input', {
              type: 'checkbox',
              checked: Boolean(s.settings.notifications.approvalAlerts),
              onChange: async (e) => {
                await DevBridge.State.update((d) => {
                  d.settings.notifications.approvalAlerts = e.target.checked;
                });
              }
            }),
            el('span', { text: 'Highlight pending AI approval requests' })
          ]),
          el('label', { className: 'checkbox-row' }, [
            el('input', {
              type: 'checkbox',
              checked: Boolean(s.settings.notifications.tokenWarnings),
              onChange: async (e) => {
                await DevBridge.State.update((d) => {
                  d.settings.notifications.tokenWarnings = e.target.checked;
                });
              }
            }),
            el('span', { text: 'Warn when DevBridge tokens drop below 20%' })
          ]),
          el('label', { className: 'checkbox-row' }, [
            el('input', {
              type: 'checkbox',
              checked: Boolean(s.settings.appearance.reducedMotion),
              onChange: async (e) => {
                await DevBridge.State.update((d) => {
                  d.settings.appearance.reducedMotion = e.target.checked;
                });
              }
            }),
            el('span', { text: 'Reduce animations and visual transitions' })
          ])
        ]),

        el('section', { className: 'card stack' }, [
          el('h2', { className: 'card-title', text: 'Default Project Preferences' }),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'def-type', text: 'Default Project Type' }),
            el(
              'select',
              {
                id: 'def-type',
                className: 'select',
                onChange: async (e) => {
                  await DevBridge.State.update((d) => {
                    d.settings.defaults.projectType = e.target.value;
                  });
                  toast('Default project type saved.');
                }
              },
              DevBridge.Config.PROJECT_TYPES.map((t) =>
                el('option', { value: t, selected: s.settings.defaults.projectType === t, text: t })
              )
            )
          ]),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'def-dur', text: 'Default Target Duration' }),
            el(
              'select',
              {
                id: 'def-dur',
                className: 'select',
                onChange: async (e) => {
                  await DevBridge.State.update((d) => {
                    d.settings.defaults.duration = e.target.value;
                  });
                  toast('Default target duration saved.');
                }
              },
              DevBridge.Config.TARGET_DURATIONS.map((d) =>
                el('option', { value: d, selected: s.settings.defaults.duration === d, text: d })
              )
            )
          ])
        ]),

        el('section', { className: 'card stack' }, [
          el('h2', { className: 'card-title', text: 'Privacy, Data Export & Demo Controls' }),
          banner('info', 'Local-Only Demo Storage', 'Only non-sensitive demo preferences and sample projects are kept in local browser storage.'),
          el('div', { className: 'row' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline btn-sm',
                onClick: () => {
                  downloadTextFile(
                    'devbridge-phase1-demo-export.json',
                    JSON.stringify(DevBridge.State.get(), null, 2),
                    'application/json'
                  );
                  toast('Exported local demo workspace JSON.', 'success');
                }
              },
              'Export My Data'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline btn-sm',
                onClick: async () => {
                  await DevBridge.State.resetDemoData();
                  toast('Demo data reset.');
                }
              },
              'Reset Demo Data'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                onClick: async () => {
                  await DevBridge.AuthService.signOut();
                  navigate('login');
                }
              },
              'Sign Out'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-danger btn-sm',
                onClick: () =>
                  confirmDialog({
                    title: 'Request Account Deletion?',
                    message: 'When signed out, this clears your local demo workspace and returns to the login screen. Signed-in account deletion requests are processed securely via your configured account service.',
                    confirmLabel: 'Clear & Delete Demo Data',
                    confirmVariant: 'danger',
                    onConfirm: async () => {
                      const res = await DevBridge.AuthService.requestAccountDeletion();
                      toast(res.message);
                      navigate('login');
                    }
                  })
              },
              'Request Account Deletion'
            )
          ])
        ])
      ])
    ]);
  };

  DevBridge.Pages.Help = function renderHelp(navigate) {
    const { el, banner, statusBadge, downloadTextFile, toast } = DevBridge.UI;

    const runRealDiagnostics = () => {
      const s = DevBridge.State.get();
      const online = typeof navigator !== 'undefined' ? navigator.onLine : false;
      const extStorage = DevBridge.Storage.isChromeExtensionStorage();
      diagResults = [
        {
          check: 'Browser Internet Status',
          status: online ? 'Online' : 'Offline',
          variant: online ? 'success' : 'error',
          detail: online
            ? 'navigator.onLine reports an active network connection.'
            : 'Device reports offline. Check Wi-Fi or Ethernet.'
        },
        {
          check: 'Storage Backend',
          status: extStorage ? 'Chrome Extension Storage' : 'Browser LocalStorage Fallback',
          variant: 'primary',
          detail: extStorage
            ? 'Using chrome.storage.local for non-sensitive demo preferences.'
            : 'Running outside unpacked extension context; using localStorage fallback.'
        },
        {
          check: 'ChatGPT MCP Bridge',
          status: s.connections.chatgpt.status,
          variant: s.connections.chatgpt.status === 'Connected' ? 'success' : 'warning',
          detail: s.connections.chatgpt.error || 'Live status synced from the paired local bridge and Codex CLI verification.'
        },
        {
          check: 'Antigravity MCP Bridge',
          status: s.connections.antigravity.status,
          variant: s.connections.antigravity.status === 'Connected' ? 'success' : 'warning',
          detail: s.connections.antigravity.error || 'Live status synced from the paired local bridge and Antigravity MCP ping.'
        }
      ];
      DevBridge.Router.rerender();
    };

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Help & Recovery' }),
          el('p', { className: 'page-description', text: 'Simple answers when something stops, fails, or disconnects.' })
        ]),
        el('div', { className: 'page-actions' }, [
          el('button', { type: 'button', className: 'btn btn-primary', onClick: runRealDiagnostics }, 'Run Diagnostic Check')
        ])
      ]),

      diagResults
        ? el('section', { className: 'card stack-sm' }, [
            el('div', { className: 'row-between' }, [
              el('h2', { className: 'card-title', text: 'Live Browser & Extension Diagnostics' }),
              el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: runRealDiagnostics }, 'Re-check')
            ]),
            el(
              'div',
              { className: 'stack-sm' },
              diagResults.map((r) =>
                el('div', { className: 'meta-item row-between' }, [
                  el('div', {}, [
                    el('strong', { text: r.check }),
                    el('div', { className: 'text-small text-muted', text: r.detail })
                  ]),
                  statusBadge(r.status, r.variant)
                ])
              )
            )
          ])
        : banner('info', 'No fabricated diagnostics', 'Click "Run Diagnostic Check" to inspect your actual browser connectivity, storage mode, and live bridge states.'),

      el('section', { className: 'stack-sm' }, [
        el('h2', { className: 'card-title', text: 'Common Troubleshooting Topics' }),
        ...DevBridge.Config.HELP_TOPICS.map((topic) => {
          const isOpen = openHelpTopicId === topic.id;
          return el('article', { className: 'accordion-item' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'accordion-trigger',
                'aria-expanded': isOpen ? 'true' : 'false',
                onClick: () => {
                  openHelpTopicId = isOpen ? null : topic.id;
                  DevBridge.Router.rerender();
                }
              },
              [
                el('span', { text: topic.title }),
                el('span', { className: 'badge badge-neutral', text: isOpen ? 'Hide' : 'Open' })
              ]
            ),
            isOpen
              ? el('div', { className: 'accordion-body stack-sm' }, [
                  el('p', { className: 'text-muted', text: topic.summary }),
                  el('ol', {}, topic.steps.map((st) => el('li', { text: st }))),
                  el('div', { className: 'row' }, [
                    el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('connections') }, 'Check Connections'),
                    el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('projects') }, 'Restore Project Session')
                  ])
                ])
              : null
          ]);
        })
      ]),

      el(
        'form',
        {
          className: 'card stack',
          noValidate: true,
          onSubmit: (e) => {
            e.preventDefault();
            const check = DevBridge.Validation.validateBugReport(bugDraft);
            if (!check.valid) {
              bugErrors = check.errors;
              DevBridge.Router.rerender();
              return;
            }
            bugErrors = {};
            const payload = {
              submittedIn: 'Phase 1 Local Demo',
              createdAt: new Date().toISOString(),
              topic: bugDraft.topic,
              summary: bugDraft.summary,
              details: bugDraft.details
            };
            downloadTextFile('devbridge-bug-report.json', JSON.stringify(payload, null, 2), 'application/json');
            toast('Bug report saved locally as JSON (no server configured in Phase 1).', 'success');
            bugDraft = { topic: 'ChatGPT not connected', summary: '', details: '' };
            DevBridge.Router.rerender();
          }
        },
        [
          el('h2', { className: 'card-title', text: 'Report a Problem' }),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'bug-topic', text: 'Topic *' }),
            el(
              'select',
              {
                id: 'bug-topic',
                className: 'select',
                onChange: (e) => {
                  bugDraft.topic = e.target.value;
                }
              },
              DevBridge.Config.HELP_TOPICS.map((t) =>
                el('option', { value: t.title, selected: bugDraft.topic === t.title, text: t.title })
              )
            )
          ]),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'bug-summary', text: 'What happened? *' }),
            el('textarea', {
              id: 'bug-summary',
              className: `textarea${bugErrors.summary ? ' is-invalid' : ''}`,
              placeholder: 'Describe what you clicked and what went wrong...',
              value: bugDraft.summary,
              onInput: (e) => {
                bugDraft.summary = e.target.value;
              }
            }),
            bugErrors.summary ? el('div', { className: 'form-error', text: bugErrors.summary }) : null
          ]),
          el('div', { className: 'row' }, [
            el('button', { type: 'submit', className: 'btn btn-primary' }, 'Export Bug Report Locally')
          ])
        ]
      )
    ]);
  };

  DevBridge.Pages.DeliveryReport = function renderDeliveryReport(navigate) {
    const { el, banner, formatNumber, emptyState, downloadTextFile, closeModal, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const project = s.projects.find((p) => p.id === s.activeProjectId) || s.projects[0] || null;

    if (!project) {
      return el('div', { className: 'stack' }, [
        el('div', { className: 'page-header' }, [
          el('h1', { className: 'page-heading', text: 'Final Project Delivery Report' })
        ]),
        emptyState(
          'No project selected for delivery report',
          'Create or select a project to inspect its delivery summary.',
          [el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('projects') }, 'Go to My Projects')]
        )
      ]);
    }

    const projectTasks = s.tasks.filter((t) => t.projectId === project.id);
    const completed = projectTasks.filter((t) => t.status === 'Completed');
    const incomplete = projectTasks.filter((t) => t.status !== 'Completed');
    const rpt = s.reports.find((r) => r.projectId === project.id);
    const dr = project.deliveryReport || null;
    const reqsComplete =
      !project.totalMandatory ||
      project.releaseStatus === 'LEGACY_COMPLETE' ||
      (project.totalMandatory > 0 && Number(project.verifiedMandatory || 0) === Number(project.totalMandatory || 0));
    const drVerified = !dr || !dr.verificationSummary || Boolean(dr.verificationSummary.canMarkCompleted);
    const isVerifiedComplete =
      Boolean(dr && drVerified && reqsComplete) ||
      (project.status === 'Completed' && projectTasks.length > 0 && incomplete.length === 0 && reqsComplete);

    const passedTotal = dr ? Number(dr.passedTests || 0) : rpt ? Number(rpt.passedTests || 0) : 0;
    const failedTotal = dr ? Number(dr.failedTests || 0) : rpt ? Number(rpt.failedTests || 0) : 0;
    const allModifiedFiles =
      dr && Array.isArray(dr.modifiedFiles)
        ? dr.modifiedFiles
        : rpt && Array.isArray(rpt.modifiedFiles)
          ? rpt.modifiedFiles
          : [];
    const allCommands =
      dr && Array.isArray(dr.commandsExecuted)
        ? dr.commandsExecuted
        : rpt && Array.isArray(rpt.commandsExecuted)
          ? rpt.commandsExecuted
          : [];

    const reportText = [
      `Final Project Delivery Report — ${project.name}`,
      `Status: ${project.status}`,
      `Requirements: ${project.description}`,
      `Features: ${project.features}`,
      `Technologies: ${project.languages}`,
      `Completed Tasks: ${completed.length}/${projectTasks.length}`,
      `Incomplete Tasks: ${incomplete.length}`,
      `Test Results: ${passedTotal} passed, ${failedTotal} failed`,
      `Modified Files: ${allModifiedFiles.length ? allModifiedFiles.join(', ') : 'None modified (verification-only or pending)'}`,
      `Commands Executed: ${allCommands.length ? allCommands.join('; ') : 'Not reported yet'}`,
      `Development Duration: ${project.elapsedMinutes} min (Target: ${project.targetDuration})`,
      `Tokens Consumed: ${project.tokensUsed}`,
      isVerifiedComplete
        ? 'Verification Gate: PASSED — All tasks accepted with real test evidence.'
        : 'Verification Gate: PENDING — Project completion requires verified acceptance tests and review sign-off.'
    ].join('\n');

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Final Project Delivery Report' }),
          el('p', { className: 'page-description', text: project.name })
        ]),
        el('div', { className: 'page-actions' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-primary',
              onClick: () => {
                downloadTextFile(`${project.id}-delivery-report.txt`, reportText, 'text/plain');
                toast('Final delivery report exported locally.', 'success');
              }
            },
            'Export Report'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline',
              onClick: () =>
                DevBridge.UI.openModal({
                  title: 'Project Folder Reference',
                  body: [
                    el('p', { text: `Configured reference: ${project.folderRef}` }),
                    el('p', {
                      className: 'text-muted',
                      text: 'Authorize or validate local project folders through the paired DevBridge Local Bridge from Connections or Project Workspace. Direct OS folder opening from the browser extension requires native messaging integration.'
                    })
                  ],
                  footerButtons: [el('button', { type: 'button', className: 'btn btn-primary', onClick: closeModal }, 'Close')]
                })
            },
            'Open Project Folder'
          ),
          el('button', { type: 'button', className: 'btn btn-outline', onClick: () => navigate('project-workspace') }, 'View Project'),
          el('button', { type: 'button', className: 'btn btn-secondary', onClick: () => navigate('activity-reports') }, 'Review Completion')
        ])
      ]),

      isVerifiedComplete
        ? banner(
            'success',
            'Verified Delivery Complete',
            `All ${completed.length} task(s) passed implementation reports (${passedTotal} passed, ${failedTotal} failed tests) and Codex review acceptance.`
          )
        : banner(
            'warning',
            'Verification Gate',
            'Actual project completion depends on verified acceptance tests and implementation evidence. Incomplete or unreviewed tasks cannot be marked genuinely complete.'
          ),

      el('div', { className: 'grid grid-2' }, [
        el('section', { className: 'card stack-sm' }, [
          el('h2', { className: 'card-title', text: 'Requirements & Features' }),
          el('p', { text: project.description }),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Requested Features' }),
            el('div', { className: 'meta-value', text: project.features })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Technologies Used' }),
            el('div', { className: 'meta-value', text: project.languages })
          ])
        ]),
        el('section', { className: 'card stack-sm' }, [
          el('h2', { className: 'card-title', text: 'Effort & Usage Summary' }),
          el('div', { className: 'meta-list' }, [
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Development Duration' }),
              el('div', { className: 'meta-value', text: `${project.elapsedMinutes} min (Target: ${project.targetDuration})` })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Tokens Consumed' }),
              el('div', { className: 'meta-value', text: formatNumber(project.tokensUsed) })
            ])
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Testing Results' }),
            el('div', {
              className: 'meta-value',
              text:
                dr && dr.testIdentitiesKnown && typeof dr.uniqueFinalTests === 'number'
                  ? `${dr.uniqueFinalTests} unique final test(s) verified (${passedTotal} passed, ${failedTotal} failed; ${Number(dr.historicalTestPasses || passedTotal)} historical pass(es) across ${Number(dr.historicalRunCount || 1)} run(s))`
                  : passedTotal + failedTotal > 0
                    ? `${passedTotal} passed, ${failedTotal} failed (distinct final test count unknown — test identities missing)${rpt && rpt.testEvidence ? ` (${rpt.testEvidence})` : ''}`
                    : 'Not reported yet.'
            })
          ])
        ]),
        el('section', { className: 'card stack-sm' }, [
          el('h2', { className: 'card-title', text: `Completed Features (${completed.length})` }),
          completed.length
            ? el('ul', {}, completed.map((t) => el('li', { text: `${t.id}: ${t.title}` })))
            : el('p', { className: 'text-muted', text: 'No completed tasks yet.' }),
          el('h3', { className: 'card-title mt-4', text: `Incomplete Features (${incomplete.length})` }),
          incomplete.length
            ? el('ul', {}, incomplete.map((t) => el('li', { text: `${t.id}: ${t.title} (${t.status})` })))
            : el('p', { className: 'text-muted', text: 'None remaining.' })
        ]),
        el('section', { className: 'card stack-sm' }, [
          el('h2', { className: 'card-title', text: 'Modified Files, Setup & Limitations' }),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Modified Files' }),
            el('div', {
              className: 'meta-value mono text-small',
              text: allModifiedFiles.length ? allModifiedFiles.join(', ') : 'None modified (verification-only or pending)'
            })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Commands & Tests Executed' }),
            el('div', {
              className: 'meta-value mono text-small',
              text: allCommands.length ? allCommands.join('; ') : 'Not reported yet.'
            })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Accepted Codex Reviews' }),
            el('div', {
              className: 'meta-value text-small',
              text: dr && dr.acceptedReviews
                ? `${dr.acceptedReviews} accepted review(s)${dr.reviewSummaries && dr.reviewSummaries.length ? ` — ${dr.reviewSummaries.join('; ')}` : ''}`
                : completed.length > 0
                  ? `${completed.length} verified task(s) accepted`
                  : 'Pending review acceptance.'
            })
          ])
        ])
      ])
    ]);
  };
})(window);

