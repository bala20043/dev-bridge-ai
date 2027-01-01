(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let query = '';
  let statusFilter = 'ALL';
  let projectFilter = 'ALL';

  function openTaskModal(task) {
    const { el, statusBadge, formatDate, closeModal, toast } = DevBridge.UI;
    let selectedPreviewStatus = task.status;

    DevBridge.UI.openModal({
      title: `${task.id} — ${task.title}`,
      body: [
        el('div', { className: 'row-between' }, [
          statusBadge(task.status),
          el('span', { className: 'text-small text-muted', text: `Priority: ${task.priority}` })
        ]),
        el('p', { text: task.description }),
        el('div', { className: 'meta-list' }, [
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Assigned AI' }),
            el('div', { className: 'meta-value', text: task.assignedAi })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Dependencies' }),
            el('div', { className: 'meta-value', text: task.dependencies || 'None' })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Created Time' }),
            el('div', { className: 'meta-value', text: formatDate(task.createdAt) })
          ]),
          el('div', { className: 'meta-item' }, [
            el('div', { className: 'meta-label', text: 'Completion Time' }),
            el('div', { className: 'meta-value', text: formatDate(task.completedAt) })
          ])
        ]),
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Test Results' }),
          el('div', { className: 'meta-value', text: task.testResult || 'Not reported yet' })
        ]),
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Review Result' }),
          el('div', {
            className: 'meta-value',
            text: task.reviewDecision
              ? `${task.reviewDecision}${task.reviewSummary ? ` — ${task.reviewSummary}` : ''}`
              : 'Not reviewed yet'
          })
        ]),
        (() => {
          const s = DevBridge.State.get();
          const latestReport = (s.reports || []).find((r) => r.taskId === task.id) || null;
          const reqChecks =
            latestReport && latestReport.evidence && Array.isArray(latestReport.evidence.requirementChecks)
              ? latestReport.evidence.requirementChecks
              : [];
          const failedChecks = reqChecks.filter((c) => !c.passed);
          const corrections = Array.isArray(task.requestedCorrections)
            ? task.requestedCorrections
            : Array.isArray(task.requested_corrections)
              ? task.requested_corrections
              : [];
          if (failedChecks.length === 0 && corrections.length === 0) return null;
          const briefReqs =
            (s.projects || []).find((p) => p.id === task.projectId)?.briefSpec?.requirements || [];
          const reqTextById = new Map(briefReqs.map((r) => [r.id, r.sourceText]));
          return el('div', { className: 'meta-item stack-sm' }, [
            failedChecks.length > 0
              ? el('div', { className: 'stack-sm' }, [
                  el('div', {
                    className: 'meta-label',
                    text: `Failed / Unverified Requirements (${failedChecks.length} of ${reqChecks.length})`
                  }),
                  el(
                    'ul',
                    {},
                    failedChecks.slice(0, 15).map((c) =>
                      el('li', {
                        className: 'text-small',
                        text: `[${c.requirementId}]${reqTextById.has(c.requirementId) ? ` ${reqTextById.get(c.requirementId)}` : ''} — ${c.diagnostics || 'Verification failed.'}`
                      })
                    )
                  )
                ])
              : null,
            corrections.length > 0
              ? el('div', { className: 'stack-sm' }, [
                  el('div', { className: 'meta-label', text: `Requested Corrections (${corrections.length})` }),
                  el(
                    'ul',
                    {},
                    corrections.slice(0, 15).map((item) =>
                      el('li', { className: 'text-small', text: String(item) })
                    )
                  )
                ])
              : null
          ]);
        })(),
        el('div', { className: 'form-field mt-4' }, [
          el('label', { className: 'form-label', for: 'task-demo-status-select', text: 'Update Task Status' }),
          el(
            'select',
            {
              id: 'task-demo-status-select',
              className: 'select',
              onChange: (e) => {
                selectedPreviewStatus = e.target.value;
              }
            },
            DevBridge.Config.TASK_STATUSES.map((st) =>
              el('option', { value: st, selected: st === task.status, text: st })
            )
          )
        ])
      ],
      footerButtons: [
        el('button', { type: 'button', className: 'btn btn-outline', onClick: closeModal }, 'Close'),
        task.status === 'Failed' || task.status === 'Blocked'
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn-secondary',
                onClick: async () => {
                  const res = await DevBridge.TaskService.retryFailedTask(task.id);
                  if (!res || res.ok === false) {
                    if (res && res.code === 'RECOVERY_AUTHORIZATION_REQUIRED' && typeof DevBridge.TaskService.openRecoveryModal === 'function') {
                      closeModal();
                      await DevBridge.TaskService.openRecoveryModal(task.id, DevBridge.UI);
                      return;
                    }
                    toast((res && res.message) || `Retry refused for ${task.id}.`, 'error');
                    return;
                  }
                  closeModal();
                  toast(`Task ${task.id} queued for retry.`);
                }
              },
              'Retry / Recover Task'
            )
          : null,
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary',
            onClick: async () => {
              const res = await DevBridge.TaskService.updateTaskStatus(task.id, selectedPreviewStatus);
              if (res && res.ok === false) {
                toast(res.message || 'Transition rejected by server.');
                return;
              }
              closeModal();
              toast(`Task state updated to ${selectedPreviewStatus}.`);
            }
          },
          'Apply Status'
        )
      ]
    });
  }

  DevBridge.Pages.Tasks = function renderTasks(navigate) {
    const { el, statusBadge, banner, staleBanner, emptyState, formatDate, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const filtered = DevBridge.TaskService.getFilteredTasks({
      query,
      status: statusFilter,
      projectId: projectFilter
    });
    const failedTasks = s.tasks.filter((t) => t.status === 'Failed');
    const blockedTasks = s.tasks.filter((t) => t.status === 'Blocked');

    const statusCounts = el(
      'div',
      { className: 'row', role: 'region', 'aria-label': 'Supported task status visual states' },
      DevBridge.Config.TASK_STATUSES.map((st) =>
        el(
          'button',
          {
            type: 'button',
            className: `btn btn-sm ${statusFilter === st ? 'btn-primary' : 'btn-outline'}`,
            onClick: () => {
              statusFilter = statusFilter === st ? 'ALL' : st;
              DevBridge.Router.rerender();
            }
          },
          [statusBadge(st)]
        )
      )
    );

    const filterCard = el('div', { className: 'card card-compact stack-sm' }, [
      el('div', { className: 'row' }, [
        el('input', {
          id: 'tasks-search-input',
          type: 'search',
          className: 'input filter-search',
          value: query,
          placeholder: 'Search tasks by ID, title, or AI...',
          'aria-label': 'Search tasks',
          onInput: (e) => {
            const selStart = e.target.selectionStart;
            const selEnd = e.target.selectionEnd;
            query = e.target.value;
            DevBridge.Router.rerender();
            queueMicrotask(() => {
              const next = document.getElementById('tasks-search-input');
              if (next) {
                next.focus({ preventScroll: true });
                if (typeof selStart === 'number' && typeof selEnd === 'number' && typeof next.setSelectionRange === 'function') {
                  try { next.setSelectionRange(selStart, selEnd); } catch {}
                }
              }
            });
          }
        }),
        el(
          'select',
          {
            className: 'select filter-select',
            'aria-label': 'Filter by task status',
            onChange: (e) => {
              statusFilter = e.target.value;
              DevBridge.Router.rerender();
            }
          },
          [
            el('option', { value: 'ALL', selected: statusFilter === 'ALL', text: 'All 12 Task States' }),
            ...DevBridge.Config.TASK_STATUSES.map((st) =>
              el('option', { value: st, selected: statusFilter === st, text: st })
            )
          ]
        ),
        el(
          'select',
          {
            className: 'select filter-select',
            'aria-label': 'Filter by project',
            onChange: (e) => {
              projectFilter = e.target.value;
              DevBridge.Router.rerender();
            }
          },
          [
            el('option', { value: 'ALL', selected: projectFilter === 'ALL', text: 'All Projects' }),
            ...s.projects.map((p) =>
              el('option', { value: p.id, selected: projectFilter === p.id, text: `${p.name} · ${String(p.id).slice(-6)}` })
            )
          ]
        ),
        statusFilter !== 'ALL' || query || projectFilter !== 'ALL'
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn-ghost btn-sm',
                onClick: () => {
                  query = '';
                  statusFilter = 'ALL';
                  projectFilter = 'ALL';
                  DevBridge.Router.rerender();
                }
              },
              'Clear Filters'
            )
          : null
      ]),
      el('div', { className: 'text-small text-muted', text: 'Quick state filter & visual legend (all 12 task states):' }),
      statusCounts
    ]);

    const failureBanner =
      failedTasks.length > 0
        ? banner(
            'error',
            `${failedTasks.length} failed task${failedTasks.length === 1 ? '' : 's'} require attention`,
            `Task ${failedTasks[0].id} ("${failedTasks[0].title}") failed checks: ${failedTasks[0].testResult || 'Not reported'}`,
            [
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-outline btn-sm',
                  onClick: () => openTaskModal(failedTasks[0])
                },
                'Inspect Failure'
              )
            ]
          )
        : blockedTasks.length > 0
          ? banner(
              'warning',
              `${blockedTasks.length} blocked task${blockedTasks.length === 1 ? '' : 's'} waiting`,
              `Task ${blockedTasks[0].id} ("${blockedTasks[0].title}") is blocked: ${blockedTasks[0].testResult || 'Not reported'}`,
              [
                el(
                  'button',
                  {
                    type: 'button',
                    className: 'btn btn-outline btn-sm',
                    onClick: () => openTaskModal(blockedTasks[0])
                  },
                  'Inspect Blocked Task'
                )
              ]
            )
          : null;

    const tableSection =
      filtered.length === 0
        ? emptyState(
            s.tasks.length === 0 ? 'No development tasks yet' : 'No tasks match your active filters',
            s.tasks.length === 0
              ? 'Tasks appear once a project is planned.'
              : `No tasks match${projectFilter !== 'ALL' ? ' the selected project filter' : ''}${statusFilter !== 'ALL' ? ` (status: ${statusFilter})` : ''}${query ? ` (search: "${query}")` : ''}. Try clearing filters.`,
            s.tasks.length === 0
              ? [
                  el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('create-project') }, 'Create Project')
                ]
              : null
          )
        : el('div', { className: 'table-wrap' }, [
            el('table', { className: 'table' }, [
              el('thead', {}, [
                el('tr', {}, [
                  el('th', { text: 'ID' }),
                  el('th', { text: 'Task & Description' }),
                  el('th', { text: 'Assigned AI' }),
                  el('th', { text: 'Priority & Deps' }),
                  el('th', { text: 'Status' }),
                  el('th', { text: 'Times & Test Result' }),
                  el('th', { text: 'Action' })
                ])
              ]),
              el(
                'tbody',
                {},
                filtered.map((t) =>
                  el('tr', {}, [
                    el('td', { className: 'mono text-small', text: t.id }),
                    el('td', {}, [
                      el('strong', { text: t.title }),
                      el('div', { className: 'text-small text-muted', text: t.description }),
                      Array.isArray(t.requirementIds) && t.requirementIds.length
                        ? el('div', { className: 'text-small text-muted mt-1', text: `Requirements: ${t.requirementIds.join(', ')}${t.verificationMethod ? ` · Check: ${t.verificationMethod}` : ''}` })
                        : null
                    ]),
                    el('td', { className: 'text-small', text: t.assignedAi }),
                    el('td', {}, [
                      statusBadge(t.priority),
                      el('div', { className: 'mono text-small text-muted mt-4', text: `Deps: ${t.dependencies || 'None'}` })
                    ]),
                    el('td', {}, statusBadge(t.status)),
                    el('td', {}, [
                      el('div', { className: 'text-small', text: `Created: ${formatDate(t.createdAt)}` }),
                      el('div', { className: 'text-small text-muted', text: `Done: ${formatDate(t.completedAt)}` }),
                      el('div', { className: 'text-small text-muted', text: `Tests: ${t.testResult || 'Not reported yet'}` }),
                      el('div', { className: 'text-small text-muted', text: `Review: ${t.reviewDecision || 'Not reviewed yet'}` })
                    ]),
                    el('td', {}, [
                      el(
                        'button',
                        {
                          type: 'button',
                          className: 'btn btn-outline btn-sm',
                          onClick: () => openTaskModal(t)
                        },
                        'Details'
                      )
                    ])
                  ])
                )
              )
            ])
          ]);

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Tasks' }),
          el('p', { className: 'page-description', text: 'View every development step, assigned AI, dependencies, and test outcomes.' })
        ])
      ]),
      staleBanner(s.syncStatus),
      failureBanner,
      filterCard,
      tableSection
    ]);
  };
})(window);

