(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let searchQuery = '';
  let statusFilter = 'ALL';

  function openImportModal(navigate) {
    const { el, closeModal, toast } = DevBridge.UI;
    let nameVal = '';
    let folderVal = '';
    let descVal = '';
    let langVal = '';
    const errBox = el('div', { className: 'hidden' });

    const nameInput = el('input', {
      type: 'text',
      className: 'input',
      placeholder: 'e.g., My Portfolio Website',
      onInput: (e) => {
        nameVal = e.target.value;
      }
    });

    const folderInput = el('input', {
      type: 'text',
      className: 'input',
      placeholder: 'e.g., Projects/portfolio-site',
      onInput: (e) => {
        folderVal = e.target.value;
      }
    });

    const langInput = el('input', {
      type: 'text',
      className: 'input',
      placeholder: 'Optional (e.g., HTML, CSS, JavaScript)',
      onInput: (e) => {
        langVal = e.target.value;
      }
    });

    const descInput = el('textarea', {
      className: 'textarea',
      placeholder: 'Briefly describe what this existing project does and what you want to improve.',
      onInput: (e) => {
        descVal = e.target.value;
      }
    });

    DevBridge.UI.openModal({
      title: 'Import Existing Project (Demo Reference)',
      body: [
        el('div', { className: 'alert alert-info' }, [
          el('div', {
            text: 'In demo mode, the extension saves your folder label only. When signed in, local folder access requires your explicit approval and verification through DevBridge.'
          })
        ]),
        errBox,
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', text: 'Project Name *' }),
          nameInput
        ]),
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', text: 'Project Folder Reference *' }),
          folderInput
        ]),
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', text: 'Technologies (optional)' }),
          langInput
        ]),
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', text: 'What would you like to improve? (optional)' }),
          descInput
        ])
      ],
      footerButtons: [
        el('button', { type: 'button', className: 'btn btn-outline', onClick: closeModal }, 'Cancel'),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary',
            onClick: async () => {
              const check = DevBridge.Validation.validateImportProject({
                name: nameVal,
                folderRef: folderVal
              });
              if (!check.valid) {
                errBox.className = 'alert alert-error';
                errBox.textContent = Object.values(check.errors).join(' ');
                return;
              }
              const res = await DevBridge.ProjectService.importProject({
                name: nameVal,
                folderRef: folderVal,
                description: descVal,
                languages: langVal
              });
              closeModal();
              if (!res.ok) {
                if (res.reason === 'MONTHLY_PROJECT_LIMIT_REACHED') {
                  navigate('free-project-limit');
                } else if (res.reason === 'INSUFFICIENT_DEVBRIDGE_CREDITS' || res.reason === 'TOKEN_LIMIT_REACHED') {
                  navigate('token-limit');
                } else {
                  toast(res.message || 'Could not import project.', 'error');
                }
                return;
              }
              toast('Existing project reference imported.', 'success');
              navigate('project-workspace');
            }
          },
          'Import Project'
        )
      ]
    });
  }

  function parseDurationDraft(targetDuration) {
    const raw = String(targetDuration || '').trim();
    const minToPreset = {
      '30 minutes': '30 minutes',
      '60 minutes': '1 hour',
      '120 minutes': '2 hours',
      '240 minutes': '4 hours',
      '480 minutes': '8 hours'
    };
    if (minToPreset[raw]) {
      return { targetDuration: minToPreset[raw], customDuration: '90' };
    }
    if (DevBridge.Config.TARGET_DURATIONS.includes(raw) && raw !== 'Custom duration') {
      return { targetDuration: raw, customDuration: '90' };
    }
    const match = /^(\d+)\s+minutes/i.exec(raw);
    if (match) {
      return { targetDuration: 'Custom duration', customDuration: match[1] };
    }
    return { targetDuration: 'Let AI recommend', customDuration: '90' };
  }

  function openEditProjectModal(prj) {
    const { el, clear, closeModal, toast } = DevBridge.UI;
    const parsedDur = parseDurationDraft(prj.targetDuration);
    const editData = {
      name: prj.name || '',
      folderRef: prj.folderRef || '',
      description: prj.description || '',
      features: prj.features || '',
      projectType: prj.projectType || 'Website',
      languages:
        prj.languages && prj.languages !== 'Not specified (AI may suggest)' ? prj.languages : '',
      targetDuration: parsedDur.targetDuration,
      customDuration: parsedDur.customDuration,
      instructions: prj.instructions && prj.instructions !== 'None provided' ? prj.instructions : ''
    };

    const errBanner = el('div', { className: 'hidden', role: 'alert' });
    const customWrap = el('div', {
      className: `form-field${editData.targetDuration === 'Custom duration' ? '' : ' hidden'}`
    });

    const customInput = el('input', {
      id: 'edit-prj-custom-duration',
      type: 'number',
      min: '15',
      max: '2400',
      className: 'input',
      value: editData.customDuration,
      onInput: (e) => {
        editData.customDuration = e.target.value;
      }
    });
    customWrap.appendChild(el('label', { className: 'form-label', for: 'edit-prj-custom-duration', text: 'Custom Target (minutes) *' }));
    customWrap.appendChild(customInput);

    const nameInput = el('input', {
      id: 'edit-prj-name',
      type: 'text',
      className: 'input',
      value: editData.name,
      onInput: (e) => {
        editData.name = e.target.value;
      }
    });

    const folderInput = el('input', {
      id: 'edit-prj-folder',
      type: 'text',
      className: 'input',
      value: editData.folderRef,
      onInput: (e) => {
        editData.folderRef = e.target.value;
      }
    });

    const descInput = el('textarea', {
      id: 'edit-prj-desc',
      className: 'textarea',
      value: editData.description,
      onInput: (e) => {
        editData.description = e.target.value;
      }
    });

    const featuresInput = el('textarea', {
      id: 'edit-prj-features',
      className: 'textarea',
      value: editData.features,
      onInput: (e) => {
        editData.features = e.target.value;
      }
    });

    const typeSelect = el(
      'select',
      {
        id: 'edit-prj-type',
        className: 'select',
        onChange: (e) => {
          editData.projectType = e.target.value;
        }
      },
      DevBridge.Config.PROJECT_TYPES.map((t) =>
        el('option', { value: t, selected: editData.projectType === t, text: t })
      )
    );

    const langInput = el('input', {
      id: 'edit-prj-langs',
      type: 'text',
      className: 'input',
      placeholder: 'Optional (e.g., HTML, CSS, JavaScript)',
      value: editData.languages,
      onInput: (e) => {
        editData.languages = e.target.value;
      }
    });

    const durSelect = el(
      'select',
      {
        id: 'edit-prj-duration',
        className: 'select',
        onChange: (e) => {
          editData.targetDuration = e.target.value;
          customWrap.className = `form-field${editData.targetDuration === 'Custom duration' ? '' : ' hidden'}`;
        }
      },
      DevBridge.Config.TARGET_DURATIONS.map((d) =>
        el('option', { value: d, selected: editData.targetDuration === d, text: d })
      )
    );

    const instrInput = el('textarea', {
      id: 'edit-prj-instructions',
      className: 'textarea',
      placeholder: 'Optional preferences, colors, or special notes...',
      value: editData.instructions,
      onInput: (e) => {
        editData.instructions = e.target.value;
      }
    });

    DevBridge.UI.openModal({
      title: `Edit Project — ${prj.name}`,
      body: [
        errBanner,
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'edit-prj-name', text: 'Project Name *' }),
          nameInput
        ]),
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'edit-prj-folder', text: 'Project Folder Reference *' }),
          folderInput
        ]),
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'edit-prj-desc', text: 'Project Description *' }),
          descInput
        ]),
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'edit-prj-features', text: 'Required Features *' }),
          featuresInput
        ]),
        el('div', { className: 'grid grid-2' }, [
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'edit-prj-type', text: 'Project Type *' }),
            typeSelect
          ]),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'edit-prj-langs', text: 'Preferred Languages (optional)' }),
            langInput
          ])
        ]),
        el('div', { className: 'grid grid-2' }, [
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'edit-prj-duration', text: 'Target Duration (Goal, Not Guarantee)' }),
            durSelect
          ]),
          customWrap
        ]),
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'edit-prj-instructions', text: 'Preferences & Additional Instructions (optional)' }),
          instrInput
        ])
      ],
      footerButtons: [
        el('button', { type: 'button', className: 'btn btn-outline', onClick: closeModal }, 'Cancel'),
        el(
          'button',
          {
            type: 'button',
            id: 'btn-save-edit-project',
            className: 'btn btn-primary',
            onClick: async () => {
              const check = DevBridge.Validation.validateProjectStep1(editData);
              if (!check.valid) {
                clear(errBanner);
                errBanner.className = 'alert alert-error';
                errBanner.appendChild(el('div', { text: Object.values(check.errors).join(' ') }));
                return;
              }
              const res = await DevBridge.ProjectService.updateProject(prj.id, editData);
              if (!res || !res.ok) {
                clear(errBanner);
                errBanner.className = 'alert alert-error';
                errBanner.appendChild(el('div', { text: (res && res.message) || 'Could not save project changes.' }));
                return;
              }
              closeModal();
              toast('Project details updated.', 'success');
            }
          },
          'Save Changes'
        )
      ]
    });
  }

  DevBridge.Pages.openEditProjectModal = openEditProjectModal;

  async function openLegacyAuditModal(prj) {
    const { el, banner, statusBadge, closeModal, toast } = DevBridge.UI;
    const res = await DevBridge.ProjectService.checkOriginalRequirements(prj.id);
    if (!res || !res.ok || !res.audit) {
      toast((res && res.message) || 'Could not inspect original requirements.', 'error');
      return;
    }
    const audit = res.audit;
    const gaps = Array.isArray(audit.gaps) ? audit.gaps : [];
    const proposed = Array.isArray(audit.proposedGapPlan) ? audit.proposedGapPlan : [];
    const unknownText =
      audit.coverageStatus === 'UNKNOWN_COVERAGE'
        ? 'Coverage Unknown: This legacy completed build does not have requirement-bound verification evidence stored. Existing records, reports, and DevBridge credits remain untouched.'
        : gaps.length > 0
          ? `${gaps.length} requirement gap(s) identified against the original brief.`
          : 'All original requirements appear covered.';

    DevBridge.UI.openModal({
      title: `Original Requirements Audit (Read-Only) — ${prj.name}`,
      body: [
        banner(
          audit.coverageStatus === 'VERIFIED_COMPLETE' ? 'success' : 'info',
          `Read-Only Coverage Check: ${audit.coverageStatus === 'UNKNOWN_COVERAGE' ? 'Unknown Coverage' : audit.coverageStatus}`,
          unknownText
        ),
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Original Description' }),
          el('div', { className: 'meta-value', text: prj.description || 'None recorded' })
        ]),
        gaps.length
          ? el('div', { className: 'stack-sm mt-2' }, [
              el('h3', { className: 'card-title', text: `Unverified / Gap Items (${gaps.length})` }),
              ...gaps.slice(0, 12).map((g) =>
                el('div', { className: 'meta-item stack-sm' }, [
                  el('div', { className: 'row-between' }, [
                    el('strong', { text: `${g.id}: ${g.title}` }),
                    statusBadge(g.status || 'UNKNOWN')
                  ]),
                  el('div', { className: 'text-small text-muted', text: g.reason || '' })
                ])
              )
            ])
          : null,
        proposed.length
          ? el('div', { className: 'meta-item mt-2' }, [
              el('div', { className: 'meta-label', text: `Proposed Separate Continuation Plan (${proposed.length} step(s) — NOT started or charged)` }),
              el(
                'ul',
                {},
                proposed.slice(0, 8).map((p) =>
                  el('li', { className: 'text-small', text: `${p.taskKey}: ${p.title} (${p.verificationMethod})` })
                )
              )
            ])
          : null
      ],
      footerButtons: [
        el('button', { type: 'button', className: 'btn btn-primary', onClick: closeModal }, 'Close (No Changes)')
      ]
    });
  }

  DevBridge.Pages.openLegacyAuditModal = openLegacyAuditModal;

  DevBridge.Pages.Projects = function renderProjects(navigate) {
    const { el, statusBadge, progressBar, formatDate, formatNumber, emptyState, confirmDialog, toast, banner, staleBanner } =
      DevBridge.UI;
    const s = DevBridge.State.get();
    const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;

    const matchesLocalFilter = (p, modeLabel) => {
      if (statusFilter === 'ARCHIVED') return Boolean(p && p.archived);
      if (statusFilter === 'COMPLETED' && String(p.status || '').toUpperCase() !== 'COMPLETED') return false;
      if (statusFilter === 'ACTIVE' && (p.archived || String(p.status || '').toUpperCase() === 'COMPLETED')) return false;
      const q = searchQuery.trim().toLowerCase();
      if (!q) return true;
      const hay = [p.name, p.kind, p.subMode, p.outputFolder, modeLabel, p.description]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    };

    const filtered = s.projects.filter((prj) => {
      if (statusFilter === 'ACTIVE' && (prj.archived || prj.status === 'Completed')) return false;
      if (statusFilter === 'ARCHIVED' && !prj.archived) return false;
      if (statusFilter === 'COMPLETED' && prj.status !== 'Completed') return false;
      if (searchQuery.trim()) {
        const hay = `${prj.name} ${prj.description} ${prj.projectType} ${prj.folderRef}`.toLowerCase();
        if (!hay.includes(searchQuery.trim().toLowerCase())) return false;
      }
      return true;
    });

    const tokenSummary = DevBridge.TokenService && typeof DevBridge.TokenService.getSummary === 'function'
      ? DevBridge.TokenService.getSummary()
      : { remaining: Math.max(0, Number(s.tokensAllocated || 0) - Number(s.tokensUsed || 0)) };
    const usedAllowanceCount =
      s.plan === 'premium' ? s.monthlyProjectsCreated || 0 : s.lifetimeProjectsCreated || 0;
    const minCredits =
      (DevBridge.ProjectService && DevBridge.ProjectService.MIN_CREDITS_TO_CREATE) || 500;
    const hasEnoughCredits = Number(tokenSummary.remaining || 0) >= minCredits;

    const allowanceBanner =
      s.plan === 'free'
        ? banner(
            hasEnoughCredits ? 'info' : 'warning',
            `Free Plan (Credit-based): ${formatNumber(tokenSummary.remaining)} DevBridge credits available · ${usedAllowanceCount} lifetime project(s) created`,
            hasEnoughCredits
              ? `Free accounts can create another project while at least ${formatNumber(minCredits)} DevBridge credits remain. Archiving or deleting a project preserves lifetime project history.`
              : `At least ${formatNumber(minCredits)} DevBridge credits are required to start planning a new project. Existing projects remain accessible.`,
            !hasEnoughCredits
              ? [
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-primary btn-sm',
                      onClick: () => navigate('usage')
                    },
                    'View Credits & Usage'
                  ),
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: () => navigate('upgrade')
                    },
                    'Upgrade to Premium'
                  )
                ]
              : null
          )
        : banner(
            usedAllowanceCount >= (planCfg.projectsLimit || 10) ? 'warning' : 'info',
            `Premium Monthly Allowance: ${usedAllowanceCount} of ${planCfg.projectsLimit || 10} projects created this month`,
            'Archiving or deleting a project does not restore your monthly project creation allowance.'
          );

    const controls = el('div', { className: 'card card-compact' }, [
      el('div', { className: 'row-between' }, [
        el('div', { className: 'row flex-1' }, [
          el('input', {
            id: 'projects-search-input',
            type: 'search',
            className: 'input filter-search',
            value: searchQuery,
            placeholder: 'Search projects by name, type, or folder...',
            'aria-label': 'Search projects',
            onInput: (e) => {
              const selStart = e.target.selectionStart;
              const selEnd = e.target.selectionEnd;
              searchQuery = e.target.value;
              DevBridge.Router.rerender();
              queueMicrotask(() => {
                const next = document.getElementById('projects-search-input');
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
              'aria-label': 'Filter projects by status',
              value: statusFilter,
              onChange: (e) => {
                statusFilter = e.target.value;
                DevBridge.Router.rerender();
              }
            },
            [
              el('option', { value: 'ALL', selected: statusFilter === 'ALL', text: 'All Statuses' }),
              el('option', { value: 'ACTIVE', selected: statusFilter === 'ACTIVE', text: 'Active / Paused' }),
              el('option', { value: 'COMPLETED', selected: statusFilter === 'COMPLETED', text: 'Completed' }),
              el('option', { value: 'ARCHIVED', selected: statusFilter === 'ARCHIVED', text: 'Archived' })
            ]
          )
        ]),
        el('div', { className: 'row' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline',
              onClick: () => openImportModal(navigate)
            },
            'Import Existing Project'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-primary',
              onClick: () => navigate('create-project')
            },
            'Create Project'
          )
        ])
      ])
    ]);

    const listNode =
      filtered.length === 0
        ? emptyState(
            s.projects.length === 0 ? 'No projects created yet' : 'No matching projects',
            s.projects.length === 0
              ? 'Create your first project in 3 easy steps or load a sample project to preview the workspace.'
              : 'Try clearing your search or status filter.',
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
            { className: 'grid grid-2' },
            filtered.map((prj) =>
              el('article', { className: 'card stack-sm' }, [
                el('div', { className: 'row-between' }, [
                  el('div', {}, [
                    el('h2', { className: 'card-title', text: prj.name }),
                    el('div', { className: 'card-subtitle', text: `${prj.projectType} · ${prj.folderRef}` })
                  ]),
                  statusBadge(prj.status)
                ]),
                el('p', { className: 'text-muted', text: prj.description }),
                prj.lastBlockingError && prj.dbStatus !== 'COMPLETED' && prj.dbStatus !== 'RUNNING'
                  ? banner('error', 'Execution Blocked', prj.lastBlockingError)
                  : null,
                el('div', { className: 'usage-bar-row' }, [
                  el('div', { className: 'row-between text-small' }, [
                    el('span', { text: `Tasks: ${prj.completedTasks}/${prj.totalTasks} · Mand. Reqs: ${Number(prj.verifiedMandatory || 0)}/${Number(prj.totalMandatory || 0)}${Number(prj.optionalTotal || 0) > 0 ? ` (Opt: ${Number(prj.optionalVerified || 0)}/${Number(prj.optionalTotal || 0)})` : ''}` }),
                    el('strong', { text: `${prj.totalMandatory > 0 ? Number(prj.verificationProgress || 0) : prj.progress}%` })
                  ]),
                  progressBar(prj.totalMandatory > 0 ? Number(prj.verificationProgress || 0) : prj.progress),
                  el('div', {
                    className: 'text-small text-muted',
                    text: `Release Status: ${prj.releaseStatus || (prj.status === 'Completed' ? 'LEGACY_COMPLETE' : 'PARTIAL')}`
                  })
                ]),
                el('div', { className: 'meta-list' }, [
                  el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Created' }),
                    el('div', { className: 'meta-value', text: formatDate(prj.createdAt) })
                  ]),
                  el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Last Updated' }),
                    el('div', { className: 'meta-value', text: formatDate(prj.updatedAt) })
                  ]),
                  el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Tokens Used' }),
                    el('div', { className: 'meta-value', text: formatNumber(prj.tokensUsed) })
                  ]),
                  el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Target Duration' }),
                    el('div', { className: 'meta-value', text: prj.targetDuration })
                  ])
                ]),
                el('div', { className: 'row' }, [
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-primary btn-sm',
                      onClick: async () => {
                        await DevBridge.ProjectService.setActiveProject(prj.id);
                        navigate('project-workspace');
                      }
                    },
                    'Open Project'
                  ),
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-secondary btn-sm',
                      onClick: async () => {
                        await DevBridge.ProjectService.setActiveProject(prj.id);
                        navigate('project-workspace');
                      }
                    },
                    'Continue Project'
                  ),
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      dataset: { editProjectId: prj.id },
                      onClick: () => openEditProjectModal(prj)
                    },
                    'Edit Project'
                  ),
                  prj.status === 'Completed'
                    ? el(
                        'button',
                        {
                          type: 'button',
                          className: 'btn btn-outline btn-sm',
                          dataset: { auditProjectId: prj.id },
                          onClick: () => openLegacyAuditModal(prj)
                        },
                        'Check original requirements'
                      )
                    : null,
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: async () => {
                        await DevBridge.ProjectService.toggleArchive(prj.id);
                        toast(prj.archived ? 'Project restored from archive.' : 'Project archived.');
                      }
                    },
                    prj.archived ? 'Unarchive' : 'Archive'
                  ),
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: () =>
                        confirmDialog({
                          title: 'Delete demo project?',
                          message: `Are you sure you want to delete "${prj.name}"? Note: Deleting a project does not reset your Free plan lifetime project counter.`,
                          confirmLabel: 'Delete Project',
                          confirmVariant: 'danger',
                          onConfirm: async () => {
                            await DevBridge.ProjectService.deleteProject(prj.id);
                            toast('Project deleted from local demo storage.');
                          }
                        })
                    },
                    'Delete'
                  )
                ])
              ])
            )
          );

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'My Projects' }),
          el('p', { className: 'page-description', text: 'Manage all your software projects, review progress, or continue building.' })
        ]),
        el('button', {
          type: 'button',
          id: 'btn-sync-backend-history',
          className: 'btn btn-outline btn-sm',
          onClick: async () => {
            const tasks = [];
            if (DevBridge.HybridExecutionService && typeof DevBridge.HybridExecutionService.syncFromBackend === 'function') {
              tasks.push(DevBridge.HybridExecutionService.syncFromBackend());
            }
            if (DevBridge.GatewayExecutionService && typeof DevBridge.GatewayExecutionService.syncFromBackend === 'function') {
              tasks.push(DevBridge.GatewayExecutionService.syncFromBackend());
            }
            await Promise.all(tasks);
            toast('Project history synchronized with native backend.', 'success');
            DevBridge.Router.rerender();
          }
        }, 'Refresh Status')
      ]),
      staleBanner(s.syncStatus),
      allowanceBanner,
      controls,
      (function renderHybridHistory() {
        const svc = DevBridge.HybridExecutionService;
        if (!svc || typeof svc.listProjects !== 'function') return null;
        const container = el('section', { className: 'card db-mb-5', id: 'hybrid-history-section' }, [
          el('div', { className: 'card-header' }, [
            el('div', {}, [
              el('h2', { className: 'card-title', text: 'Mode 2 — Assisted Hybrid Projects (0 Hosted Credits)' }),
              el('p', { className: 'card-subtitle', text: 'Codex plans & reviews · Antigravity IDE MCP (/devbridge-run) develops & corrects.' })
            ])
          ]),
          el('div', { className: 'stack', id: 'hybrid-history-list' }, [
            el('p', { className: 'text-small text-muted', text: 'Loading Mode 2 history...' })
          ])
        ]);
        const renderItems = (allItems) => {
          const items = (allItems || []).filter((p) => matchesLocalFilter(p, 'Mode 2 Assisted Hybrid'));
          const listEl = container.querySelector('#hybrid-history-list');
          if (!listEl) return;
          listEl.textContent = '';
          if (!items.length) {
            listEl.appendChild(el('p', { className: 'text-small text-muted', text: (allItems && allItems.length) ? 'No Mode 2 projects match the active search/filter.' : 'No Assisted Hybrid (Mode 2) projects yet.' }));
            return;
          }
          for (const p of items) {
            const pid = p.projectId || p.id;
            listEl.appendChild(
              el('div', { className: 'card card-compact db-mt-3' }, [
                el('div', { className: 'row-between' }, [
                  el('div', {}, [
                    el('strong', { text: p.name }),
                    el('div', {
                      className: 'text-small text-muted',
                      text: `Mode 2 (${p.subMode || 'assisted'} · ${p.kind || 'node'}) · Codex ${p.codexRequestsUsed || 0}/${p.codexBudget || 3} · Antigravity ${p.antigravityTasksUsed || 0}/${p.antigravityBudget || 6}`
                    })
                  ]),
                  el('span', {
                    className: `badge ${p.status === 'COMPLETED' ? 'badge-success' : p.status === 'WAITING_FOR_ANTIGRAVITY' ? 'badge-warning' : p.status === 'FAILED' ? 'badge-error' : 'badge-primary'}`,
                    text: p.status
                  })
                ]),
                p.taskId ? el('div', { className: 'text-small mono text-muted', text: `Task: ${p.taskId}` }) : null,
                el('div', { className: 'row db-gap-3 db-mt-3' }, [
                  el('button', {
                    type: 'button',
                    className: 'btn btn-outline btn-sm',
                    onClick: () => {
                      if (DevBridge.LocalCodexService) DevBridge.LocalCodexService.selectProject(null);
                      if (DevBridge.GatewayExecutionService) DevBridge.GatewayExecutionService.selectProject(null);
                      svc.selectProject(pid);
                      navigate('project-workspace');
                    }
                  }, 'Open Workspace')
                ])
              ])
            );
          }
        };
        void (async () => {
          const cached = await svc.listProjects();
          renderItems(cached);
          if (typeof svc.syncFromBackend === 'function') {
            const synced = await svc.syncFromBackend();
            if (synced && synced.ok) renderItems(synced.items);
          }
        })();
        return container;
      })(),
      (function renderGatewayHistory() {
        const svc = DevBridge.GatewayExecutionService;
        if (!svc || typeof svc.listProjects !== 'function') return null;
        const container = el('section', { className: 'card db-mb-5', id: 'gateway-history-section' }, [
          el('div', { className: 'card-header' }, [
            el('div', {}, [
              el('h2', { className: 'card-title', text: 'Mode 3 — Automatic Gateway Projects (0 Hosted Credits)' }),
              el('p', { className: 'card-subtitle', text: 'Codex plans & reviews · Alpha X Gateway (Free) generates & corrects.' })
            ])
          ]),
          el('div', { className: 'stack', id: 'gateway-history-list' }, [
            el('p', { className: 'text-small text-muted', text: 'Loading Mode 3 history...' })
          ])
        ]);
        void (async () => {
          const renderGwItems = (allItems) => {
            const items = (allItems || []).filter((p) => matchesLocalFilter(p, 'Mode 3 Automatic Gateway'));
            const listEl = container.querySelector('#gateway-history-list');
            if (!listEl) return;
            listEl.textContent = '';
            if (!items.length) {
              listEl.appendChild(el('p', { className: 'text-small text-muted', text: (allItems && allItems.length) ? 'No Mode 3 projects match the active search/filter.' : 'No Automatic Gateway (Mode 3) projects yet.' }));
              return;
            }
            for (const p of items) {
              listEl.appendChild(
                el('div', { className: 'card card-compact db-mt-3' }, [
                  el('div', { className: 'row-between' }, [
                    el('div', {}, [
                      el('strong', { text: p.name }),
                      el('div', {
                        className: 'text-small text-muted',
                        text: `Mode 3 (${p.kind}) · ${p.actualModel || p.actualProvider || 'Alpha X'} · Codex ${p.codexRequestsUsed || 0}/${p.codexBudget || 3} · Gateway ${p.gatewayAttemptsUsed || 0}/${p.gatewayBudget || 6}`
                      })
                    ]),
                    el('span', {
                      className: `badge ${p.status === 'COMPLETED' ? 'badge-success' : p.status === 'CHANGES_REQUIRED' ? 'badge-warning' : p.status === 'FAILED' ? 'badge-error' : 'badge-primary'}`,
                      text: p.status
                    })
                  ]),
                  p.outputFolder ? el('div', { className: 'text-small mono text-muted', text: `Output: ${p.outputFolder}` }) : null,
                  el('div', { className: 'row db-gap-3 db-mt-3' }, [
                    el('button', {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: () => {
                        if (DevBridge.LocalCodexService) DevBridge.LocalCodexService.selectProject(null);
                        if (DevBridge.HybridExecutionService && typeof DevBridge.HybridExecutionService.selectProject === 'function') {
                          DevBridge.HybridExecutionService.selectProject(null);
                        }
                        svc.selectProject(p.id);
                        navigate('project-workspace');
                      }
                    }, 'Open Workspace')
                  ])
                ])
              );
            }
          };
          renderGwItems(await svc.listProjects());
          if (typeof svc.syncFromBackend === 'function') {
            const synced = await svc.syncFromBackend();
            if (synced && synced.ok) renderGwItems(synced.items);
          }
        })();
        return container;
      })(),
      (function renderLocalCodexHistory() {
        const svc = DevBridge.LocalCodexService;
        if (!svc) return null;
        const container = el('section', { className: 'card db-mb-5', id: 'local-codex-history-section' }, [
          el('div', { className: 'card-header' }, [
            el('div', {}, [
              el('h2', { className: 'card-title', text: 'Local Codex Projects (0 Hosted Credits)' }),
              el('p', { className: 'card-subtitle', text: 'Stored separately from hosted Supabase projects.' })
            ])
          ]),
          el('div', { className: 'stack', id: 'local-codex-history-list' }, [
            el('p', { className: 'text-small text-muted', text: 'Loading local history...' })
          ])
        ]);
        void svc.listProjects().then((allItems) => {
          const items = (allItems || []).filter((p) => matchesLocalFilter(p, 'Mode 1 Automatic Codex'));
          const listEl = container.querySelector('#local-codex-history-list');
          if (!listEl) return;
          listEl.textContent = '';
          if (!items.length) {
            listEl.appendChild(el('p', { className: 'text-small text-muted', text: (allItems && allItems.length) ? 'No Mode 1 local projects match the active search/filter.' : 'No Automatic Codex local projects yet.' }));
            return;
          }
          for (const p of items) {
            listEl.appendChild(
              el('div', { className: 'card card-compact db-mt-3' }, [
                el('div', { className: 'row-between' }, [
                  el('div', {}, [
                    el('strong', { text: p.name }),
                    el('div', {
                      className: 'text-small text-muted',
                      text: `Automatic Codex (${p.kind}) · ${new Date(p.createdAt).toLocaleString()} · Requests: ${p.requestsUsed || 0}/${p.requestBudget || 0}`
                    })
                  ]),
                  el('span', {
                    className: `badge ${p.status === 'COMPLETED' ? 'badge-success' : p.status === 'CHANGES_REQUIRED' ? 'badge-warning' : p.status === 'FAILED' ? 'badge-error' : 'badge-primary'}`,
                    text: p.status
                  })
                ]),
                p.outputFolder
                  ? el('div', { className: 'text-small mono text-muted', text: `Output: ${p.outputFolder}` })
                  : null,
                p.deliveryReport
                  ? el('div', { className: 'text-small text-muted', text: `Delivery: ${p.deliveryReport.reviewDecision} · ${p.deliveryReport.testsPassed} test(s) passed` })
                  : null,
                el('div', { className: 'row db-gap-3 db-mt-3' }, [
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: () => {
                        if (DevBridge.GatewayExecutionService) DevBridge.GatewayExecutionService.selectProject(null);
                        if (DevBridge.HybridExecutionService && typeof DevBridge.HybridExecutionService.selectProject === 'function') {
                          DevBridge.HybridExecutionService.selectProject(null);
                        }
                        svc.selectProject(p.id);
                        navigate('project-workspace');
                      }
                    },
                    'Open Workspace'
                  ),
                  p.resumeHash
                    ? el(
                        'button',
                        {
                          type: 'button',
                          className: 'btn btn-primary btn-sm',
                          onClick: async () => {
                            const r = await (typeof svc.previewAndRouteRecovery === 'function'
                              ? svc.previewAndRouteRecovery(p.id)
                              : { ok: false, message: 'Recovery preview unavailable.' });
                            if (!r.ok) { toast(r.message, 'warning'); return; }
                            toast('Review recovery started from validated classic route.', 'success');
                            navigate('project-workspace');
                          }
                        },
                        'Continue Development'
                      )
                    : null
                ])
              ])
            );
          }
        });
        return container;
      })(),
      listNode
    ]);
  };
})(window);
