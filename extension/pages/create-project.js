(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let step = 1; // 1 = details, 2 = review
  let formErrors = {};
  let draft = null;
  let draftOwnerKey = null;
  let submitting = false;
  let submitPhase = 'idle'; // 'idle' | 'checking-connections' | 'creating-project' | 'planning-queued'
  let submitError = null;
  let statusAnnouncement = '';

  function getAccountScopeKey(s) {
    if (!s || !s.auth || s.auth.status !== 'signed_in') {
      return (s && s.auth && s.auth.status) || 'signed_out';
    }
    return ((s.auth.user && s.auth.user.id) || s.auth.userId || 'signed_in');
  }

  function ensureDraft() {
    const s = DevBridge.State.get();
    const acctKey = getAccountScopeKey(s);
    if (draftOwnerKey !== null && draftOwnerKey !== acctKey) {
      draft = null;
      step = 1;
      formErrors = {};
      submitting = false;
      submitPhase = 'idle';
      submitError = null;
      statusAnnouncement = '';
    }
    draftOwnerKey = acctKey;

    if (!draft) {
      draft = {
        name: '',
        folderRef: '',
        createFolderIfMissing: false,
        folderApproved: false,
        _folderValidatedOnServer: false,
        _pendingProjectKey: null,
        _recoveredProjectRow: null,
        description: '',
        features: '',
        projectType: s.settings?.defaults?.projectType || 'Website',
        languages: '',
        targetDuration: s.settings?.defaults?.duration || 'Let AI recommend',
        customDuration: '90',
        instructions: ''
      };
    }
    return draft;
  }

  function renderStepper() {
    const { el } = DevBridge.UI;
    return el('div', { className: 'wizard-bar', role: 'list', 'aria-label': 'Project creation steps' }, [
      el('div', { className: `wizard-step ${step === 1 ? 'is-current' : 'is-done'}` }, [
        el('span', { className: 'step-num', text: '1' }),
        el('span', { text: 'Project details' })
      ]),
      el('div', { className: `wizard-step ${step === 2 ? 'is-current' : ''}` }, [
        el('span', { className: 'step-num', text: '2' }),
        el('span', { text: 'Review project' })
      ]),
      el('div', { className: 'wizard-step' }, [
        el('span', { className: 'step-num', text: '3' }),
        el('span', { text: 'Project workspace' })
      ])
    ]);
  }

  function renderSubmitErrorBanner(errObj, navigate, onRetryStart, onCheckAgain) {
    const { el, banner } = DevBridge.UI;
    if (!errObj) return null;

    const reason = errObj.reason || 'SERVER_ERROR';
    let title = 'Could Not Start Project';
    const actions = [];

    if (reason === 'BRIDGE_OFFLINE' || reason === 'BRIDGE_PAIRING_REQUIRED' || reason === 'BRIDGE_UNHEALTHY' || reason === 'PROVIDER_NOT_READY') {
      title =
        reason === 'BRIDGE_OFFLINE' || reason === 'BRIDGE_PAIRING_REQUIRED'
          ? 'Local Bridge Attention Needed'
          : 'AI Connection Attention Needed';
      actions.push(
        el(
          'button',
          {
            type: 'button',
            id: 'btn-open-connections',
            className: 'btn btn-primary btn-sm',
            disabled: submitting,
            onClick: () => navigate('connections')
          },
          'Manage Connections'
        ),
        el(
          'button',
          {
            type: 'button',
            id: 'btn-check-connections-again',
            className: 'btn btn-outline btn-sm',
            disabled: submitting,
            onClick: () => onCheckAgain()
          },
          'Check Again'
        )
      );
    } else if (reason === 'SESSION_EXPIRED' || reason === 'NOT_SIGNED_IN') {
      title = 'Sign-In Session Expired';
      actions.push(
        el(
          'button',
          {
            type: 'button',
            id: 'btn-signin-again',
            className: 'btn btn-primary btn-sm',
            onClick: () => navigate('login')
          },
          'Sign In Again'
        )
      );
    } else if (reason === 'INSUFFICIENT_DEVBRIDGE_CREDITS' || reason === 'TOKEN_LIMIT_REACHED') {
      title = 'Insufficient DevBridge Credits';
      actions.push(
        el(
          'button',
          {
            type: 'button',
            id: 'btn-view-usage-credits',
            className: 'btn btn-outline btn-sm',
            onClick: () => navigate('usage')
          },
          'View Credits & Usage'
        ),
        el(
          'button',
          {
            type: 'button',
            id: 'btn-upgrade-credits',
            className: 'btn btn-primary btn-sm',
            onClick: () => navigate('upgrade')
          },
          'Upgrade to Premium'
        )
      );
    } else if (reason === 'MONTHLY_PROJECT_LIMIT_REACHED') {
      title = 'Premium Monthly Project Limit Reached';
      actions.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline btn-sm',
            onClick: () => navigate('projects')
          },
          'My Projects'
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            onClick: () => navigate('upgrade')
          },
          'View Plan Details'
        )
      );
    } else if (reason === 'FREE_ENTITLEMENT_MIGRATION_REQUIRED') {
      title = 'Server Database Migration Required';
    } else if (
      reason === 'REQUEST_TIMEOUT' ||
      reason === 'NETWORK_ERROR' ||
      reason === 'PLANNING_QUEUE_FAILED' ||
      reason === 'SERVER_ERROR'
    ) {
      title =
        reason === 'REQUEST_TIMEOUT' || reason === 'NETWORK_ERROR'
          ? 'Network Timeout — Draft Preserved'
          : reason === 'PLANNING_QUEUE_FAILED'
            ? 'Planning Queue Failed'
            : 'Server Error';
      if (errObj.canRetry !== false) {
        actions.push(
          el(
            'button',
            {
              type: 'button',
              id: 'btn-retry-create-project',
              className: 'btn btn-primary btn-sm',
              disabled: submitting,
              onClick: () => onRetryStart()
            },
            'Retry Creating Project'
          )
        );
      }
    } else {
      title = 'Folder or Validation Error';
      actions.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline btn-sm',
            onClick: () => {
              step = 1;
              submitError = null;
              DevBridge.Router.rerender();
            }
          },
          'Edit Details'
        )
      );
    }

    return banner('error', title, errObj.message || 'Could not complete project creation.', actions, errObj.technicalDetails);
  }

  DevBridge.Pages.CreateProject = function renderCreateProject(navigate) {
    const { el, banner, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const data = ensureDraft();

    const eligibility = DevBridge.ProjectService.checkCreationEligibility();
    if (!eligibility.allowed && step === 1 && !submitting && !submitError) {
      if (eligibility.reason === 'MONTHLY_PROJECT_LIMIT_REACHED') {
        return DevBridge.Pages.FreeProjectLimit(navigate);
      }
      if (eligibility.reason === 'INSUFFICIENT_DEVBRIDGE_CREDITS' || eligibility.reason === 'TOKEN_LIMIT_REACHED') {
        return DevBridge.Pages.TokenLimit(navigate);
      }
    }

    const setStatus = (phase, announcement) => {
      submitPhase = phase;
      statusAnnouncement = announcement;
      if (DevBridge.Router && typeof DevBridge.Router.rerender === 'function') {
        DevBridge.Router.rerender();
      }
    };

    const runCheckAgain = async () => {
      if (submitting) return;
      submitting = true;
      submitError = null;
      setStatus('checking-connections', 'Checking connections…');
      try {
        const curState = DevBridge.State.get();
        const signedIn = Boolean(curState && curState.auth && curState.auth.status === 'signed_in');
        if (signedIn && DevBridge.ConnectionService && typeof DevBridge.ConnectionService.verifyAllConnectionsReady === 'function') {
          const connCheck = await DevBridge.ConnectionService.verifyAllConnectionsReady();
          submitting = false;
          submitPhase = 'idle';
          if (!connCheck.ok) {
            submitError = {
              reason: connCheck.reason || 'PROVIDER_NOT_READY',
              missingProviders: connCheck.missingProviders || [],
              message: connCheck.message || 'Verify local bridge, ChatGPT / Codex, and Google Antigravity before starting.',
              technicalDetails: connCheck.technicalDetails || ''
            };
            statusAnnouncement = submitError.message;
          } else {
            submitError = null;
            statusAnnouncement = 'Connections verified. Ready to start building.';
            toast('Local bridge, ChatGPT, and Google Antigravity are ready.', 'success');
          }
          DevBridge.Router.rerender();
          return;
        }
        submitting = false;
        submitPhase = 'idle';
        DevBridge.Router.rerender();
      } catch (err) {
        submitting = false;
        submitPhase = 'idle';
        submitError = {
          reason: 'BRIDGE_OFFLINE',
          message: (err && err.message) || 'Could not reach local bridge.'
        };
        statusAnnouncement = submitError.message;
        DevBridge.Router.rerender();
      }
    };

    const runStartBuilding = async () => {
      if (submitting) return;
      submitting = true;
      submitError = null;
      setStatus('checking-connections', 'Checking connections…');

      try {
        const curState = DevBridge.State.get();
        const signedIn = Boolean(curState && curState.auth && curState.auth.status === 'signed_in');

        if (signedIn && DevBridge.ConnectionService && typeof DevBridge.ConnectionService.verifyAllConnectionsReady === 'function') {
          const connCheck = await DevBridge.ConnectionService.verifyAllConnectionsReady();
          if (!connCheck.ok) {
            submitting = false;
            submitPhase = 'idle';
            submitError = {
              reason: connCheck.reason || 'PROVIDER_NOT_READY',
              missingProviders: connCheck.missingProviders || [],
              message: connCheck.message || 'Verify local bridge, ChatGPT / Codex, and Google Antigravity before starting.',
              technicalDetails: connCheck.technicalDetails || ''
            };
            statusAnnouncement = submitError.message;
            DevBridge.Router.rerender();
            return;
          }

          if (!data._folderValidatedOnServer && typeof DevBridge.ConnectionService.validateWorkspaceFolder === 'function') {
            const valRes = await DevBridge.ConnectionService.validateWorkspaceFolder(data.folderRef, {
              createIfMissing: Boolean(data.createFolderIfMissing),
              approvedByUser: Boolean(data.folderApproved)
            });
            if (!valRes.ok) {
              submitting = false;
              submitPhase = 'idle';
              submitError = {
                reason: valRes.code || 'INVALID_WORKSPACE_REF',
                message: valRes.message || 'Local workspace folder validation failed.'
              };
              statusAnnouncement = submitError.message;
              DevBridge.Router.rerender();
              return;
            }
            if (valRes.canonicalPath) {
              data.folderRef = valRes.canonicalPath;
            }
            data._folderValidatedOnServer = true;
          }
        }

        setStatus('creating-project', 'Creating project…');
        const res = await DevBridge.ProjectService.createProject(data);
        if (!res.ok) {
          submitting = false;
          submitPhase = 'idle';
          submitError = {
            reason: res.reason || 'SERVER_ERROR',
            canRetry: Boolean(res.canRetry),
            message: res.message || 'Project creation failed.'
          };
          statusAnnouncement = submitError.message;
          DevBridge.Router.rerender();
          return;
        }

        submitting = false;
        submitPhase = 'planning-queued';
        statusAnnouncement = res.planningQueued ? 'Planning queued' : 'Project created';
        draft = null;
        draftOwnerKey = null;
        step = 1;
        formErrors = {};
        submitError = null;
        toast(res.planningQueued ? 'Planning queued' : 'Project created. Opening workspace...', 'success');
        navigate('project-workspace');
      } catch (err) {
        submitting = false;
        submitPhase = 'idle';
        submitError = {
          reason: 'NETWORK_ERROR',
          canRetry: true,
          message: (err && err.message) || 'Unexpected error while creating project. Your draft has been preserved.'
        };
        statusAnnouncement = submitError.message;
        DevBridge.Router.rerender();
      }
    };

    const liveSrRegion = el('div', {
      id: 'create-project-sr-status',
      className: 'sr-only',
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
      text: statusAnnouncement
    });

    if (step === 2) {
      const phaseLabel =
        submitPhase === 'checking-connections'
          ? 'Checking connections…'
          : submitPhase === 'creating-project'
            ? 'Creating project…'
            : submitPhase === 'planning-queued'
              ? 'Planning queued'
              : null;

      const loadingBanner =
        submitting && phaseLabel
          ? el(
              'div',
              {
                id: 'create-project-loading-banner',
                className: 'alert alert-info',
                role: 'status',
                'aria-live': 'polite'
              },
              [
                el('div', { className: 'loading-status' }, [
                  el('span', { className: 'loading-spinner', 'aria-hidden': 'true' }),
                  el('span', { text: phaseLabel })
                ])
              ]
            )
          : null;

      const primaryBtnText = submitting
        ? phaseLabel
        : submitError && submitError.canRetry
          ? 'Retry Creating Project'
          : 'Start Building';

      return el('div', { className: 'stack' }, [
        liveSrRegion,
        el('div', { className: 'page-header' }, [
          el('div', {}, [
            el('h1', { className: 'page-heading', text: 'Review Your Project' }),
            el('p', { className: 'page-description', text: 'Check your project details carefully before verifying connections and creating the workspace.' })
          ])
        ]),
        renderStepper(),
        s.auth && s.auth.status === 'signed_in'
          ? banner(
              'info',
              'Live Connection Check & MCP Planning',
              'Start Building verifies your paired local bridge, ChatGPT / Codex, and Google Antigravity before registering the project and queuing planning.'
            )
          : banner(
              'info',
              'Local Demo Workspace',
              'Sign in to register projects in Supabase and run live Codex + Antigravity orchestration.'
            ),
        loadingBanner,
        renderSubmitErrorBanner(submitError, navigate, runStartBuilding, runCheckAgain),
        el('section', { className: 'card stack' }, [
          el('h2', { className: 'card-title', text: data.name }),
          el('div', { className: 'meta-list' }, [
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Project Objective' }),
              el('div', { className: 'meta-value', text: data.description })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Required Features' }),
              el('div', { className: 'meta-value', text: data.features })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Selected Preferences' }),
              el('div', {
                className: 'meta-value',
                text: `${data.projectType} · Languages: ${data.languages.trim() || 'AI may suggest'}`
              })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Target Development Duration (Goal, Not Guarantee)' }),
              el('div', {
                className: 'meta-value',
                text:
                  data.targetDuration === 'Custom duration'
                    ? `${data.customDuration} minutes (Custom target)`
                    : data.targetDuration
              })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Project Folder Reference' }),
              el('div', { className: 'meta-value', text: data.folderRef })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Additional Instructions' }),
              el('div', { className: 'meta-value', text: data.instructions.trim() || 'None provided' })
            ]),
            (() => {
              if (!DevBridge.BriefParser || typeof (DevBridge.BriefParser.parseProjectBriefSync || DevBridge.BriefParser.parseProjectBrief) !== 'function') {
                return null;
              }
              const previewBrief = (DevBridge.BriefParser.parseProjectBriefSync || DevBridge.BriefParser.parseProjectBrief)({
                name: data.name,
                description: data.description,
                rawFeatures: data.features,
                projectType: data.projectType,
                languages: data.languages,
                instructions: data.instructions
              });
              const backendCount = previewBrief.requirements.filter((r) => r.category === 'backend').length;
              const uiCount = previewBrief.requirements.filter((r) => r.category === 'ui').length;
              const secCount = previewBrief.requirements.filter((r) => r.isConstraint || r.category === 'security').length;
              return el('div', { className: 'meta-item' }, [
                el('div', { className: 'meta-label', text: 'Planned Coverage & Verification Expectations' }),
                el('div', {
                  className: 'meta-value',
                  text: `${previewBrief.mandatoryIds.length} mandatory · ${previewBrief.optionalIds.length} optional (${backendCount} backend/API, ${uiCount} UI/browser, ${secCount} constraint/security check(s))`
                })
              ]);
            })()
          ]),
          el('div', { className: 'row-between' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline',
                disabled: submitting,
                onClick: () => {
                  step = 1;
                  submitError = null;
                  DevBridge.Router.rerender();
                }
              },
              'Edit Details'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-primary btn-lg',
                id: 'btn-confirm-start-building',
                disabled: submitting,
                'aria-disabled': submitting ? 'true' : null,
                'aria-busy': submitting ? 'true' : null,
                onClick: runStartBuilding
              },
              primaryBtnText
            )
          ])
        ])
      ]);
    }

    const fieldError = (key) =>
      formErrors[key] ? el('div', { className: 'form-error', role: 'alert', text: formErrors[key] }) : null;

    const formEl = el(
      'form',
      {
        className: 'card stack',
        noValidate: true,
        onSubmit: async (e) => {
          e.preventDefault();
          const result = DevBridge.Validation.validateProjectStep1(data);
          if (!result.valid) {
            formErrors = result.errors;
            DevBridge.Router.rerender();
            return;
          }
          if (s.auth && s.auth.status === 'signed_in') {
            if (!data.folderApproved) {
              formErrors = { folderRef: 'Please confirm explicit approval for this local workspace folder.' };
              DevBridge.Router.rerender();
              return;
            }
            if (
              DevBridge.ConnectionService &&
              typeof DevBridge.ConnectionService.validateWorkspaceFolder === 'function'
            ) {
              const valRes = await DevBridge.ConnectionService.validateWorkspaceFolder(data.folderRef, {
                createIfMissing: Boolean(data.createFolderIfMissing),
                approvedByUser: true
              });
              const isBridgeOfflineDuringDraft =
                !valRes.ok &&
                ['BRIDGE_OFFLINE', 'BRIDGE_PAIRING_REQUIRED', 'BRIDGE_UNHEALTHY', 'NOT_PAIRED'].includes(valRes.code);
              if (!valRes.ok && !isBridgeOfflineDuringDraft) {
                formErrors = { folderRef: valRes.message || 'Local folder validation failed.' };
                DevBridge.Router.rerender();
                return;
              }
              if (valRes.ok) {
                if (valRes.canonicalPath) {
                  data.folderRef = valRes.canonicalPath;
                }
                data._folderValidatedOnServer = true;
              } else {
                data._folderValidatedOnServer = false;
              }
            }
          }
          formErrors = {};
          submitError = null;
          step = 2;
          DevBridge.Router.rerender();
        }
      },
      [
        Object.keys(formErrors).length
          ? banner('error', 'Please fix the highlighted fields', 'Check the plain-language tips below each box.')
          : null,

        el('div', { className: 'grid grid-2' }, [
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'prj-name' }, [
              'Project Name',
              el('span', { className: 'form-required', text: '*' })
            ]),
            el('input', {
              id: 'prj-name',
              type: 'text',
              className: `input${formErrors.name ? ' is-invalid' : ''}`,
              placeholder: 'e.g., School Homework Tracker',
              value: data.name,
              onInput: (e) => {
                data.name = e.target.value;
              }
            }),
            fieldError('name')
          ]),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'prj-folder' }, [
              'Project Folder Path',
              el('span', { className: 'form-required', text: '*' })
            ]),
            el('div', { className: 'row' }, [
              el('input', {
                id: 'prj-folder',
                type: 'text',
                className: `input${formErrors.folderRef ? ' is-invalid' : ''}`,
                placeholder: 'e.g., C:\\Users\\name\\Projects\\calculator',
                value: data.folderRef,
                onInput: (e) => {
                  data.folderRef = e.target.value;
                  data._folderValidatedOnServer = false;
                }
              }),
              s.auth && s.auth.status === 'signed_in'
                ? el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: async () => {
                        if (!DevBridge.ConnectionService || typeof DevBridge.ConnectionService.browseWorkspaceFolder !== 'function') {
                          return;
                        }
                        const res = await DevBridge.ConnectionService.browseWorkspaceFolder();
                        if (res.ok && res.selectedPath) {
                          data.folderRef = res.selectedPath;
                          data.folderApproved = true;
                          data._folderValidatedOnServer = true;
                          delete formErrors.folderRef;
                          toast(`Selected folder: ${res.selectedPath}`, 'success');
                          DevBridge.Router.rerender();
                        } else if (!res.cancelled) {
                          formErrors.folderRef = res.message || 'Could not browse folders.';
                          toast(formErrors.folderRef);
                          DevBridge.Router.rerender();
                        }
                      }
                    },
                    'Browse Folder'
                  )
                : null
            ]),
            s.auth && s.auth.status === 'signed_in'
              ? el('div', { className: 'stack-sm mt-2' }, [
                  el('label', { className: 'row text-small' }, [
                    el('input', {
                      type: 'checkbox',
                      checked: Boolean(data.createFolderIfMissing),
                      onChange: (e) => {
                        data.createFolderIfMissing = e.target.checked;
                        data._folderValidatedOnServer = false;
                      }
                    }),
                    el('span', { text: 'Create folder automatically if it does not exist yet' })
                  ]),
                  el('label', { className: 'row text-small' }, [
                    el('input', {
                      type: 'checkbox',
                      checked: Boolean(data.folderApproved),
                      onChange: (e) => {
                        data.folderApproved = e.target.checked;
                      }
                    }),
                    el('span', { text: 'I explicitly approve DevBridge AI to read/write files inside this folder' })
                  ])
                ])
              : el('div', {
                  className: 'form-hint',
                  text: 'Enter an absolute local workspace path (sign in to browse or create folders on disk).'
                }),
            fieldError('folderRef')
          ])
        ]),

        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'prj-desc' }, [
            'Project Description',
            el('span', { className: 'form-required', text: '*' })
          ]),
          el('textarea', {
            id: 'prj-desc',
            className: `textarea${formErrors.description ? ' is-invalid' : ''}`,
            placeholder: 'Explain in everyday words what your app should do and who will use it...',
            value: data.description,
            onInput: (e) => {
              data.description = e.target.value;
            }
          }),
          fieldError('description')
        ]),

        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'prj-features' }, [
            'Required Features',
            el('span', { className: 'form-required', text: '*' })
          ]),
          el('textarea', {
            id: 'prj-features',
            className: `textarea${formErrors.features ? ' is-invalid' : ''}`,
            placeholder: 'Example: Add subjects, mark homework done, search tasks, simple dark/light switch...',
            value: data.features,
            onInput: (e) => {
              data.features = e.target.value;
            }
          }),
          fieldError('features')
        ]),

        el('div', { className: 'grid grid-2' }, [
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'prj-type' }, [
              'Project Type',
              el('span', { className: 'form-required', text: '*' })
            ]),
            el(
              'select',
              {
                id: 'prj-type',
                className: `select${formErrors.projectType ? ' is-invalid' : ''}`,
                value: data.projectType,
                onChange: (e) => {
                  data.projectType = e.target.value;
                }
              },
              DevBridge.Config.PROJECT_TYPES.map((t) =>
                el('option', { value: t, selected: data.projectType === t, text: t })
              )
            ),
            fieldError('projectType')
          ]),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'prj-langs', text: 'Preferred Programming Languages (optional)' }),
            el('input', {
              id: 'prj-langs',
              type: 'text',
              className: 'input',
              placeholder: 'e.g., HTML, CSS, JavaScript (or leave blank)',
              value: data.languages,
              onInput: (e) => {
                data.languages = e.target.value;
              }
            })
          ])
        ]),

        el('div', { className: 'grid grid-2' }, [
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'prj-duration', text: 'Target Development Duration (optional)' }),
            el(
              'select',
              {
                id: 'prj-duration',
                className: 'select',
                value: data.targetDuration,
                onChange: (e) => {
                  data.targetDuration = e.target.value;
                  DevBridge.Router.rerender();
                }
              },
              DevBridge.Config.TARGET_DURATIONS.map((d) =>
                el('option', { value: d, selected: data.targetDuration === d, text: d })
              )
            ),
            el('div', {
              className: 'form-hint',
              text: 'This is a target estimate to guide planning, not a guaranteed completion time.'
            })
          ]),
          data.targetDuration === 'Custom duration'
            ? el('div', { className: 'form-field' }, [
                el('label', { className: 'form-label', for: 'prj-custom-duration', text: 'Custom Target (minutes) *' }),
                el('input', {
                  id: 'prj-custom-duration',
                  type: 'number',
                  min: '15',
                  max: '2400',
                  className: `input${formErrors.customDuration ? ' is-invalid' : ''}`,
                  value: data.customDuration,
                  onInput: (e) => {
                    data.customDuration = e.target.value;
                  }
                }),
                fieldError('customDuration')
              ])
            : el('div')
        ]),

        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'prj-instructions', text: 'Additional Instructions (optional)' }),
          el('textarea', {
            id: 'prj-instructions',
            className: 'textarea',
            placeholder: 'Any style notes, colors, or special rules you want followed...',
            value: data.instructions,
            onInput: (e) => {
              data.instructions = e.target.value;
            }
          })
        ]),

        el('div', { className: 'row-between' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline',
              onClick: () => navigate('projects')
            },
            'Cancel'
          ),
          el('button', { type: 'submit', className: 'btn btn-primary btn-lg', id: 'btn-review-project' }, 'Continue to Review')
        ])
      ]
    );

    return el('div', { className: 'stack' }, [
      liveSrRegion,
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Create Project' }),
          el('p', { className: 'page-description', text: 'Tell us what you want to build in plain language.' })
        ])
      ]),
      renderStepper(),
      formEl
    ]);
  };
})(window);
