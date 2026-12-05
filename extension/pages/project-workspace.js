(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  DevBridge.Pages.ProjectWorkspace = function renderProjectWorkspace(navigate) {
    const { el, banner, statusBadge, progressBar, formatNumber, formatDate, emptyState, toast } =
      DevBridge.UI;
    const s = DevBridge.State.get();
    const project = s.projects.find((p) => p.id === s.activeProjectId) || s.projects[0] || null;

    if (!project) {
      return el('div', { className: 'stack' }, [
        el('div', { className: 'page-header' }, [
          el('div', {}, [
            el('h1', { className: 'page-heading', text: 'Project Workspace' }),
            el('p', { className: 'page-description', text: 'Monitor AI planning, development tasks, testing, and safety approvals.' })
          ])
        ]),
        emptyState(
          'No project selected',
          'Create a new project to open the live monitoring workspace.',
          [
            el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('create-project') }, 'Create Project')
          ]
        )
      ]);
    }

    const projectTasks = s.tasks.filter((t) => t.projectId === project.id);
    const completedCount = projectTasks.length
      ? projectTasks.filter((t) => t.status === 'Completed').length
      : project.completedTasks;
    const totalCount = projectTasks.length || project.totalTasks;
    const remainingCount = Math.max(0, totalCount - completedCount);
    const failedTasks = projectTasks.filter((t) => t.status === 'Failed');
    const currentTask =
      projectTasks.find((t) => ['In Progress', 'Testing', 'Waiting for Approval', 'Failed'].includes(t.status)) ||
      projectTasks.find((t) => t.status !== 'Completed') ||
      null;
    const projectApprovals = s.approvals.filter((a) => a.projectId === project.id && a.status === 'Pending');
    const projectActivities = s.activities.filter((a) => a.projectId === project.id);

    const handleControl = async (action, fallbackStatus, note) => {
      if (s.auth && s.auth.status === 'signed_in') {
        if (action === 'stop') {
          const res = await DevBridge.ProjectService.cancelProject(project.id, note);
          if (!res.ok) {
            toast(res.message || 'Could not cancel project.');
            return;
          }
          toast('Project and active tasks cancelled.');
          return;
        }
        if (['start', 'pause', 'resume'].includes(action)) {
          const res = await DevBridge.ProjectService.controlLifecycle(project.id, action);
          if (!res.ok) {
            toast(res.message || `Could not ${action} project.`);
            return;
          }
          toast(res.budgetExceeded ? 'Time budget reached — project auto-paused.' : note);
          return;
        }
      }
      await DevBridge.ProjectService.updateProjectStatus(project.id, fallbackStatus, note);
      toast(`${note} (Demo UI state only)`);
    };

    const header = el('div', { className: 'page-header' }, [
      el('div', {}, [
        el('div', { className: 'row' }, [
          el('h1', { className: 'page-heading', text: project.name }),
          statusBadge(project.status)
        ]),
        el('p', {
          className: 'page-description',
          text: `${project.projectType} · Folder reference: ${project.folderRef}`
        })
      ]),
      el('div', { className: 'page-actions' }, [
        s.projects.length > 1
          ? el(
              'select',
              {
                className: 'select filter-select',
                'aria-label': 'Switch active project',
                onChange: async (e) => {
                  await DevBridge.ProjectService.setActiveProject(e.target.value);
                }
              },
              s.projects.map((p) =>
                el('option', { value: p.id, selected: p.id === project.id, text: p.name })
              )
            )
          : null,
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => DevBridge.Pages.openEditProjectModal(project) }, 'Edit Project'),
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('tasks') }, 'View Tasks'),
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('activity-reports') }, 'View Reports'),
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('project-memory') }, 'View Project Memory'),
        el('button', { type: 'button', className: 'btn btn-secondary btn-sm', onClick: () => navigate('delivery-report') }, 'Final Delivery Report')
      ])
    ]);

    const phaseNotice =
      s.auth && s.auth.status === 'signed_in'
        ? null
        : banner(
            'warning',
            'Sign In for Live Execution',
            'Sign in with Google or Email to pair your local bridge and run Codex + Antigravity orchestration.'
          );

    const kpis = el('section', { className: 'grid grid-4' }, [
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'Overall Progress' }),
        el('div', { className: 'stat-value', text: `${project.progress}%` }),
        el('div', { className: 'mt-4' }, progressBar(project.progress))
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'Tasks Status' }),
        el('div', { className: 'stat-value', text: `${completedCount} / ${totalCount}` }),
        el('div', { className: 'stat-note', text: `${remainingCount} remaining` })
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'Time vs Target' }),
        el('div', { className: 'stat-value', text: `${project.elapsedMinutes} min` }),
        el('div', { className: 'stat-note', text: `Target: ${project.targetDuration}` })
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'Tokens Consumed' }),
        el('div', { className: 'stat-value', text: formatNumber(project.tokensUsed) }),
        el('div', { className: 'stat-note', text: s.auth && s.auth.status === 'signed_in' ? 'DevBridge credits' : 'Demo counter' })
      ])
    ]);

    const controlsBar = el('section', { className: 'card card-compact' }, [
      el('div', { className: 'row-between' }, [
        el('strong', { text: s.auth && s.auth.status === 'signed_in' ? 'Workspace Execution Controls' : 'Workspace Controls (Demo)' }),
        el('div', { className: 'row' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-primary btn-sm',
              onClick: () => handleControl('start', 'In Progress (Demo UI)', 'Started project execution')
            },
            'Start'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline btn-sm',
              onClick: () => handleControl('pause', 'Paused (Demo)', 'Paused project safely')
            },
            'Pause'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              onClick: () => handleControl('resume', 'In Progress (Demo UI)', 'Resumed project execution')
            },
            'Resume'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-danger btn-sm',
              onClick: () => handleControl('stop', 'Stopped (Demo)', 'Stopped project safely')
            },
            'Stop Safely'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline btn-sm',
              disabled: failedTasks.length === 0,
              onClick: async () => {
                if (!failedTasks[0]) return;
                await DevBridge.TaskService.retryFailedTask(failedTasks[0].id);
                toast(`Marked ${failedTasks[0].id} Ready for retry in demo UI.`);
              }
            },
            'Retry Failed Task'
          )
        ])
      ])
    ]);

    const pipelineCard = el('section', { className: 'card' }, [
      el('div', { className: 'card-header' }, [
        el('div', {}, [
          el('h2', { className: 'card-title', text: '6-Stage Development Workflow' }),
          el('p', { className: 'card-subtitle', text: 'How ChatGPT, DevBridge, and Google Antigravity work together' })
        ])
      ]),
      el(
        'div',
        { className: 'pipeline-flow' },
        DevBridge.Config.PIPELINE_STAGES.map((stage, idx) => {
          const isComplete = idx < (project.currentStageIndex || 0);
          const isActive = idx === (project.currentStageIndex || 0);
          return el(
            'div',
            { className: `pipeline-node${isComplete ? ' is-complete' : isActive ? ' is-active' : ''}` },
            [
              el('span', { className: 'pipeline-step-index', text: `Stage ${idx + 1}` }),
              el('strong', { className: 'pipeline-step-name', text: stage.title }),
              el('span', { className: 'text-small text-muted', text: stage.subtitle })
            ]
          );
        })
      )
    ]);

    const aiActivityGrid = el('div', { className: 'grid grid-2' }, [
      el('section', { className: 'card stack-sm' }, [
        el('div', { className: 'row-between' }, [
          el('h2', { className: 'card-title', text: 'ChatGPT Activity (Planning & Review)' }),
          statusBadge(s.connections.chatgpt.status)
        ]),
        el('p', {
          className: 'text-muted',
          text:
            s.connections.chatgpt.previewConnected
              ? 'Demo UI Preview active. In Phase 2, ChatGPT generates task plans and checks finished work.'
              : 'Not connected in Phase 1. When connected in Phase 2, ChatGPT plans requirements and reviews test results.'
        })
      ]),
      el('section', { className: 'card stack-sm' }, [
        el('div', { className: 'row-between' }, [
          el('h2', { className: 'card-title', text: 'Google Antigravity Activity (Coding & Testing)' }),
          statusBadge(s.connections.antigravity.status)
        ]),
        el('p', {
          className: 'text-muted',
          text:
            s.connections.antigravity.previewConnected
              ? 'Demo UI Preview active. In Phase 2, Antigravity writes code, runs tests, and manages project databases.'
              : 'Not connected in Phase 1. No files on your device are being modified.'
        })
      ])
    ]);

    const bottomGrid = el('div', { className: 'grid grid-2' }, [
      el('section', { className: 'card stack-sm' }, [
        el('h2', { className: 'card-title', text: 'Current Task' }),
        currentTask
          ? el('div', { className: 'meta-item stack-sm' }, [
              el('div', { className: 'row-between' }, [
                el('strong', { text: `${currentTask.id}: ${currentTask.title}` }),
                statusBadge(currentTask.status)
              ]),
              el('p', { className: 'text-muted text-small', text: currentTask.description }),
              el('div', { className: 'text-small text-muted', text: `Assigned AI: ${currentTask.assignedAi} · Priority: ${currentTask.priority}` })
            ])
          : el('p', {
              className: 'text-muted',
              text: 'No tasks queued yet. In Phase 2, ChatGPT will break your requirements into tasks automatically.'
            }),
        el('h3', { className: 'card-title mt-4', text: 'Pending Approval Requests' }),
        projectApprovals.length
          ? el(
              'div',
              { className: 'stack-sm' },
              projectApprovals.map((ap) =>
                el('div', { className: 'meta-item row-between' }, [
                  el('div', {}, [
                    el('strong', { text: ap.operation }),
                    el('div', { className: 'text-small text-muted', text: ap.affectedResource })
                  ]),
                  el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('approvals') }, 'Review')
                ])
              )
            )
          : el('p', { className: 'text-muted', text: 'No pending approvals for this project.' })
      ]),
      el('section', { className: 'card stack-sm' }, [
        el('div', { className: 'row-between' }, [
          el('h2', { className: 'card-title', text: 'Recent Updates' }),
          el('button', { type: 'button', className: 'btn btn-ghost btn-sm', onClick: () => navigate('activity-reports') }, 'All Updates')
        ]),
        projectActivities.length
          ? el(
              'div',
              { className: 'stack-sm' },
              projectActivities.slice(0, 4).map((act) =>
                el('div', { className: 'meta-item' }, [
                  el('div', { className: 'row-between text-small' }, [
                    el('strong', { text: act.category }),
                    el('span', { className: 'text-muted', text: formatDate(act.timestamp) })
                  ]),
                  el('div', { className: 'text-small text-muted', text: act.message })
                ])
              )
            )
          : el('p', { className: 'text-muted', text: 'No updates recorded yet.' })
      ])
    ]);

    return el('div', { className: 'stack' }, [
      header,
      phaseNotice,
      kpis,
      controlsBar,
      pipelineCard,
      aiActivityGrid,
      bottomGrid
    ]);
  };
})(window);

