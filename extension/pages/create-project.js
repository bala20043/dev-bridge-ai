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
        executionMode: 'hosted',
        codexKind: '',
        codexRepair: true,
        codexBudget: 4,
        hybridCodexBudget: 3,
        hybridAgyBudget: 4,
        gwCodexBudget: 3,
        gwAttemptBudget: 10,
        gwTokenBudget: '',
        gwKind: 'web',
        gwApproved: false,
        gwApprovedProviders: ['groq', 'gemini', 'nvidia', 'cloudflare', 'openrouter', 'zai'],
        gwAutoCorrect: true,
        gwAutoReviewRecovery: false,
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

    if (
      reason === 'SHARED_STORE_MISMATCH' ||
      reason === 'PROPOSAL_WORKSPACE_MISMATCH' ||
      reason === 'SANDBOX_EXE_MISMATCH' ||
      reason === 'MCP_UNAVAILABLE' ||
      reason === 'NATIVE_HOST_UNAVAILABLE' ||
      reason === 'READINESS_INCOMPLETE' ||
      reason === 'READINESS_TIMEOUT' ||
      reason === 'OUTDATED_RUNTIME' ||
      reason === 'ASSISTED_STORE_SETUP_REQUIRED' ||
      reason === 'AGY_TOOLS_ADVERTISED' ||
      reason === 'SUBMODE_CHANGE_REJECTED'
    ) {
      const m2Titles = {
        SHARED_STORE_MISMATCH: 'Mode 2 Shared Store Mismatch',
        PROPOSAL_WORKSPACE_MISMATCH: 'Mode 2 Proposal Workspace Mismatch',
        SANDBOX_EXE_MISMATCH: 'Mode 2 Sandbox Executable Mismatch',
        MCP_UNAVAILABLE: 'Mode 2 MCP Server Unavailable',
        NATIVE_HOST_UNAVAILABLE: 'Mode 2 Native Backend Unavailable',
        READINESS_INCOMPLETE: 'Mode 2 Readiness Response Incomplete',
        READINESS_TIMEOUT: 'Mode 2 Readiness Probe Timed Out',
        OUTDATED_RUNTIME: 'Mode 2 Runtime Update Required',
        ASSISTED_STORE_SETUP_REQUIRED: 'Mode 2 Assisted Hybrid Setup Required',
        AGY_TOOLS_ADVERTISED: 'Mode 2 Automatic CLI Restricted',
        SUBMODE_CHANGE_REJECTED: 'Mode 2 Execution Submode Rejected'
      };
      title = m2Titles[reason] || 'Mode 2 Readiness Error';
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
          'Open Connections'
        )
      );
    } else if (reason === 'SETUP_REQUIRED' || reason === 'RECONNECTING' || reason === 'PROVIDER_NOT_READY') {
      title =
        reason === 'SETUP_REQUIRED'
          ? 'DevBridge Setup Required'
          : reason === 'RECONNECTING'
            ? 'Reconnecting Automatically'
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
    } else if (
      reason === 'APPROVAL_REQUIRED' ||
      reason === 'NO_APPROVED_PROVIDERS' ||
      reason === 'GATEWAY_OFFLINE' ||
      reason === 'EXECUTION_BLOCKED' ||
      reason === 'AUTHENTICATION_REQUIRED' ||
      reason === 'PAID_MODEL_BLOCKED' ||
      reason === 'BUILD_IN_PROGRESS' ||
      reason === 'NATIVE_HOST_UNAVAILABLE' ||
      reason === 'NATIVE_HOST_FAILED' ||
      reason === 'GATEWAY_ERROR'
    ) {
      title =
        reason === 'APPROVAL_REQUIRED'
          ? 'Approval Required'
          : reason === 'BUILD_IN_PROGRESS'
            ? 'Build Already Running'
            : reason === 'PAID_MODEL_BLOCKED'
              ? 'Free-Only Policy Blocked Request'
              : 'Mode 3 Gateway Error';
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
        if (data.executionMode !== 'local_codex' && data.executionMode !== 'gateway' && signedIn && DevBridge.ConnectionService && typeof DevBridge.ConnectionService.verifyAllConnectionsReady === 'function') {
          const connCheck = await DevBridge.ConnectionService.verifyAllConnectionsReady();
          submitting = false;
          submitPhase = 'idle';
          if (!connCheck.ok) {
            submitError = {
              reason: connCheck.reason || 'PROVIDER_NOT_READY',
              missingProviders: connCheck.missingProviders || [],
              message: connCheck.message || 'Please connect ChatGPT / Codex and Google Antigravity before starting.',
              technicalDetails: connCheck.technicalDetails || ''
            };
            statusAnnouncement = submitError.message;
          } else {
            submitError = null;
            statusAnnouncement = 'Connections verified. Ready to start building.';
            toast('ChatGPT and Google Antigravity are ready.', 'success');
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
          reason: 'SETUP_REQUIRED',
          message: (err && err.message) || 'DevBridge setup is incomplete. Select Repair Setup to continue.'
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

        if (data.executionMode !== 'local_codex' && data.executionMode !== 'gateway' && signedIn && DevBridge.ConnectionService && typeof DevBridge.ConnectionService.verifyAllConnectionsReady === 'function') {
          const connCheck = await DevBridge.ConnectionService.verifyAllConnectionsReady();
          if (!connCheck.ok) {
            submitting = false;
            submitPhase = 'idle';
            submitError = {
              reason: connCheck.reason || 'PROVIDER_NOT_READY',
              missingProviders: connCheck.missingProviders || [],
              message: connCheck.message || 'Please connect ChatGPT / Codex and Google Antigravity before starting.',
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
        if (data.executionMode === 'gateway') {
          const gw = DevBridge.GatewayExecutionService;
          if (!gw || typeof gw.startProject !== 'function') {
            submitting = false;
            submitPhase = 'idle';
            submitError = { reason: 'EXECUTION_BLOCKED', message: 'Gateway execution service unavailable.' };
            statusAnnouncement = submitError.message;
            DevBridge.Router.rerender();
            return;
          }
          if (!data.gwApproved) {
            submitting = false;
            submitPhase = 'idle';
            submitError = { reason: 'APPROVAL_REQUIRED', message: 'Please confirm explicit project and free-provider approval before starting Mode 3.' };
            statusAnnouncement = submitError.message;
            DevBridge.Router.rerender();
            return;
          }
          const gwRes = await gw.startProject({
            name: data.name,
            kind: data.gwKind || (String(data.projectType || '').toLowerCase().includes('node') ? 'node' : 'web'),
            description: data.description,
            features: data.features,
            instructions: data.instructions,
            repair: data.gwAutoCorrect !== false,
            codexBudget: Number(data.gwCodexBudget) || 3,
            gatewayBudget: Number(data.gwAttemptBudget) || 6,
            approvedProviders: Array.isArray(data.gwApprovedProviders) && data.gwApprovedProviders.length
              ? data.gwApprovedProviders
              : gw.APPROVED_FREE_PROVIDERS,
            approved: true
          });
          submitting = false;
          if (!gwRes.ok) {
            submitPhase = 'idle';
            submitError = {
              reason: gwRes.code || 'GATEWAY_ERROR',
              message: gwRes.message || 'Could not start Automatic Gateway (Mode 3).'
            };
            statusAnnouncement = submitError.message;
            DevBridge.Router.rerender();
            return;
          }
          if (DevBridge.LocalCodexService) DevBridge.LocalCodexService.selectProject(null);
          submitPhase = 'planning-queued';
          draft = null;
          draftOwnerKey = null;
          step = 1;
          formErrors = {};
          submitError = null;
          toast('Automatic Gateway (Mode 3) started (0 DevBridge credits).', 'success');
          navigate('project-workspace');
          return;
        }
        if (data.executionMode === 'hybrid') {
          const hyb = DevBridge.HybridExecutionService;
          const subMode = data.hybridSubMode || 'assisted';
          if (subMode === 'assisted') {
            const assisted = hyb && typeof hyb.checkAssistedReadinessLive === 'function'
              ? await hyb.checkAssistedReadinessLive({ inspectInit: false })
              : { ready: false, blockingCode: 'OUTDATED_RUNTIME', blockingReasons: ['Assisted Hybrid live readiness check is unavailable. Reload the extension.'] };
            global.__dbHybridProbe = assisted.probe || null;
            if (!assisted.ready) {
              submitting = false;
              submitPhase = 'idle';
              submitError = {
                reason: assisted.blockingCode || 'SHARED_STORE_MISMATCH',
                message: assisted.blockingReasons.join(' ')
              };
              statusAnnouncement = submitError.message;
              DevBridge.Router.rerender();
              return;
            }
          }
          if (!hyb || typeof hyb.startHybridProject !== 'function') {
            submitting = false;
            submitPhase = 'idle';
            submitError = { reason: 'HYBRID_NOT_READY', message: 'Hybrid execution service unavailable.' };
            statusAnnouncement = submitError.message;
            DevBridge.Router.rerender();
            return;
          }
          const resolvedHybridKind = data.codexKind || (String(data.projectType || '').toLowerCase().includes('node') ? 'node' : 'web');
          const hybRes = await hyb.startHybridProject({
            name: data.name,
            kind: resolvedHybridKind,
            description: data.description,
            repair: data.codexRepair !== false,
            subMode,
            architectureMode: 'automatic',
            preferredTechnologies: String(data.preferredTechnologies || ''),
            codexBudget: Number(data.hybridCodexBudget) || 3,
            antigravityBudget: Number(data.hybridAgyBudget) || 6
          });
          submitting = false;
          if (!hybRes.ok) {
            submitPhase = 'idle';
            submitError = {
              reason: hybRes.code || 'PROVIDER_NOT_READY',
              message: hybRes.message || 'Automatic Hybrid is blocked.'
            };
            statusAnnouncement = submitError.message;
            DevBridge.Router.rerender();
            return;
          }
          if (DevBridge.LocalCodexService) DevBridge.LocalCodexService.selectProject(null);
          if (DevBridge.GatewayExecutionService) DevBridge.GatewayExecutionService.selectProject(null);
          if (hyb && typeof hyb.selectProject === 'function' && hybRes.projectId) {
            hyb.selectProject(hybRes.projectId);
          }
          submitPhase = 'planning-queued';
          draft = null;
          draftOwnerKey = null;
          step = 1;
          formErrors = {};
          submitError = null;
          toast(subMode === 'assisted' ? 'Assisted Hybrid waiting for /devbridge-run in Antigravity IDE.' : 'Automatic Hybrid started (0 DevBridge credits).', 'success');
          navigate('project-workspace');
          return;
        }
        if (data.executionMode === 'local_codex' && DevBridge.LocalCodexService) {
          const lcRes = await DevBridge.LocalCodexService.startProject({
            name: data.name,
            description: data.description,
            features: data.features,
            instructions: data.instructions,
            repair: data.codexRepair !== false,
            architectureMode: 'automatic',
            preferredTechnologies: String(data.preferredTechnologies || ''),
            requestBudget: Number.isInteger(Number(data.codexBudget)) && Number(data.codexBudget) >= 1
              ? Math.min(12, Number(data.codexBudget))
              : 4
          });
          submitting = false;
          if (!lcRes.ok) {
            submitPhase = 'idle';
            submitError = {
              reason: lcRes.code || 'SERVER_ERROR',
              message: lcRes.message || 'Could not start Automatic Codex.'
            };
            statusAnnouncement = submitError.message;
            DevBridge.Router.rerender();
            return;
          }
          submitPhase = 'planning-queued';
          draft = null;
          draftOwnerKey = null;
          step = 1;
          formErrors = {};
          submitError = null;
          toast('Automatic Codex started (0 DevBridge credits).', 'success');
          navigate('project-workspace');
          return;
        }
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
              'Start Building verifies your ChatGPT / Codex and Google Antigravity connections before registering the project and queuing planning.'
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
          const isMode3 = data.executionMode === 'gateway';
          const isLocalCodex = data.executionMode === 'local_codex';
          if (isMode3 || isLocalCodex) {
            // Mode 3 & Mode 1 use the backend-enforced output folder (com.devbridge.custom_v1).
            // Do not require hosted folder approval or call hosted validateWorkspaceFolder().
            data.folderRef = 'C:\\Users\\balam\\DevBridge-Projects';
          }
          const result = DevBridge.Validation.validateProjectStep1(data);
          if (!result.valid) {
            if (isMode3 || isLocalCodex) delete result.errors.folderRef;
            if (Object.keys(result.errors).length) {
              formErrors = result.errors;
              DevBridge.Router.rerender();
              return;
            }
          }
          if (isMode3 && !data.gwApproved) {
            formErrors = { folderRef: 'Please check the Mode 3 approval box for free-tier Alpha X Gateway generation.' };
            DevBridge.Router.rerender();
            return;
          }
          if (!isMode3 && !isLocalCodex && s.auth && s.auth.status === 'signed_in') {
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
              const isBackendUnavailableDuringDraft =
                !valRes.ok &&
                ['SETUP_REQUIRED', 'HOST_DISCONNECTED', 'HOST_CONNECT_FAILED'].includes(valRes.code);
              if (!valRes.ok && !isBackendUnavailableDuringDraft) {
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

        el('div', { className: 'card card-compact db-mb-4' }, [
          el('div', { className: 'form-label', text: 'Execution Mode' }),
          el('div', { className: 'row db-gap-3 db-wrap db-mt-2' }, [
            el(
              'button',
              {
                type: 'button',
                id: 'btn-mode-local-codex',
                className: `btn btn-sm ${data.executionMode === 'local_codex' ? 'btn-primary' : 'btn-outline'}`,
                onClick: () => {
                  data.executionMode = 'local_codex';
                  DevBridge.Router.rerender();
                }
              },
              'Automatic Codex (Local · 0 Credits)'
            ),
            el(
              'button',
              {
                type: 'button',
                id: 'btn-mode-hybrid',
                className: `btn btn-sm ${data.executionMode === 'hybrid' ? 'btn-primary' : 'btn-outline'}`,
                onClick: () => {
                  data.executionMode = 'hybrid';
                  DevBridge.Router.rerender();
                }
              },
              'Automatic Hybrid (Blocked)'
            ),
            el(
              'button',
              {
                type: 'button',
                id: 'btn-mode-gateway',
                className: `btn btn-sm ${data.executionMode === 'gateway' ? 'btn-primary' : 'btn-outline'}`,
                onClick: () => {
                  data.executionMode = 'gateway';
                  DevBridge.Router.rerender();
                }
              },
              'Automatic Gateway (Alpha X · Free)'
            ),
            el(
              'button',
              {
                type: 'button',
                id: 'btn-mode-hosted',
                className: `btn btn-sm ${data.executionMode !== 'local_codex' && data.executionMode !== 'hybrid' && data.executionMode !== 'gateway' ? 'btn-primary' : 'btn-outline'}`,
                onClick: () => {
                  data.executionMode = 'hosted';
                  DevBridge.Router.rerender();
                }
              },
              'Hosted Execution (Existing Modes)'
            )
          ]),
          data.executionMode === 'gateway'
            ? (function () {
                const gw = DevBridge.GatewayExecutionService;
                const probe = global.__dbGatewayProbe || null;
                return el('div', { className: 'stack db-mt-4' }, [
                  el('p', {
                    className: 'text-small text-muted',
                    text: 'Codex plans and reviews your project. Alpha X AI Gateway generates and corrects the code. DevBridge tests and delivers verified files.'
                  }),
                  el('div', { className: 'row db-gap-2 db-wrap' }, [
                    el('span', { className: 'badge badge-success', text: 'FREE_ONLY=true' }),
                    el('span', { className: 'badge badge-neutral', text: 'Endpoint: http://127.0.0.1:4000 (alpha-ai)' }),
                    el('span', {
                      className: `badge ${probe && probe.ready ? 'badge-success' : 'badge-warning'}`,
                      text: probe ? `Gateway: ${probe.status}` : 'Gateway: Not checked'
                    })
                  ]),
                  el('div', { className: 'grid grid-2 db-gap-3' }, [
                    el('div', { className: 'form-field' }, [
                      el('label', { className: 'form-label', for: 'prj-gw-codex-budget', text: 'Codex Budget (default 3)' }),
                      el('input', {
                        id: 'prj-gw-codex-budget', type: 'number', min: '2', max: '12', className: 'input',
                        value: String(data.gwCodexBudget || 3),
                        onInput: (e) => { data.gwCodexBudget = Math.max(2, Math.min(12, Number(e.target.value) || 3)); }
                      })
                    ]),
                    el('div', { className: 'form-field' }, [
                      el('label', { className: 'form-label', for: 'prj-gw-attempt-budget', text: 'Gateway Attempt Budget (rec: 10 web / 6 node)' }),
                      el('input', {
                        id: 'prj-gw-attempt-budget', type: 'number', min: '1', max: '20', className: 'input',
                        value: String(data.gwAttemptBudget || 10),
                        onInput: (e) => { data.gwAttemptBudget = Math.max(1, Math.min(20, Number(e.target.value) || 10)); }
                      })
                    ]),
                    el('div', { className: 'form-field' }, [
                      el('label', { className: 'form-label', for: 'prj-preferred-tech', text: 'Preferred Technologies (Optional)' }),
                      el('input', {
                        id: 'prj-preferred-tech',
                        type: 'text',
                        className: 'input',
                        placeholder: 'e.g., Use Node.js and SQLite if suitable (leave blank for automatic selection)',
                        value: String(data.preferredTechnologies || ''),
                        onInput: (e) => { data.preferredTechnologies = e.target.value; }
                      }),
                      el('div', {
                        className: 'text-small text-muted',
                        text: 'DevBridge AI automatically plans the frontend, backend, database and technologies required for your project.'
                      })
                    ]),
                    el('div', { className: 'form-field' }, [
                      el('label', { className: 'form-label', for: 'prj-gw-token-budget', text: 'Optional Token Budget' }),
                      el('input', {
                        id: 'prj-gw-token-budget', type: 'number', min: '1000', className: 'input', placeholder: 'Optional cap',
                        value: String(data.gwTokenBudget || ''),
                        onInput: (e) => { data.gwTokenBudget = e.target.value; }
                      })
                    ]),
                    el('div', { className: 'stack' }, [
                      el('label', { className: 'row db-gap-2 db-align-center' }, [
                        el('input', { id: 'prj-gw-autocorrect', type: 'checkbox', checked: data.gwAutoCorrect !== false, onChange: (e) => { data.gwAutoCorrect = Boolean(e.target.checked); } }),
                        el('span', { className: 'text-small', text: 'Automatic test correction' })
                      ]),
                      el('label', { className: 'row db-gap-2 db-align-center' }, [
                        el('input', { id: 'prj-gw-autoreview', type: 'checkbox', checked: Boolean(data.gwAutoReviewRecovery), onChange: (e) => { data.gwAutoReviewRecovery = Boolean(e.target.checked); } }),
                        el('span', { className: 'text-small', text: 'Automatic review correction' })
                      ]),
                      el('label', { className: 'row db-gap-2 db-align-center' }, [
                        el('input', { id: 'prj-gw-approved', type: 'checkbox', checked: Boolean(data.gwApproved), onChange: (e) => { data.gwApproved = Boolean(e.target.checked); } }),
                        el('span', { className: 'text-small', text: 'I approve free-tier Alpha X Gateway generation and isolated output under C:\\Users\\balam\\DevBridge-Projects' })
                      ])
                    ])
                  ]),
                  el('div', { className: 'text-small text-muted', text: `Approved free providers: ${(gw ? gw.APPROVED_FREE_PROVIDERS : []).join(', ')} (SambaNova excluded). Output: C:\\Users\\balam\\DevBridge-Projects.` })
                ]);
              })()
            : null,
          data.executionMode === 'hybrid'
            ? (function () {
                const hyb = DevBridge.HybridExecutionService;
                const r = hyb ? hyb.evaluateHybridReadiness({}) : { ready: false, blockingReasons: ['Hybrid service unavailable.'] };
                return el('div', { className: 'stack db-mt-4' }, [
                  el('p', { className: 'text-small text-muted', text: 'Codex plans and reviews. Antigravity IDE develops and corrects via MCP (/devbridge-run). DevBridge verifies inside Windows AppContainer.' }),
                  banner('warning', 'Assisted Hybrid — One IDE Session Required (Unattended CLI Blocked)', r.blockingReasons.join(' ')),
                  el('div', { className: 'row db-gap-2 db-wrap' }, [
                    el('span', { className: 'badge badge-neutral', text: 'Level 3: ASSISTED_PROJECT' }),
                    el('span', { className: 'badge badge-success', text: 'MCP: 10 tools connected' }),
                    el('button', {
                      type: 'button',
                      id: 'btn-copy-devbridge-run',
                      className: 'btn btn-outline btn-sm',
                      onClick: async () => {
                        try {
                          await navigator.clipboard.writeText(hyb ? hyb.ASSISTED_COMMAND : '/devbridge-run');
                          toast('Copied /devbridge-run command.', 'success');
                        } catch {
                          toast('Run /devbridge-run in Antigravity IDE.', 'info');
                        }
                      }
                    }, 'Copy /devbridge-run')
                  ]),
                  el('div', { className: 'grid grid-2 db-gap-3' }, [
                    el('div', { className: 'form-field' }, [
                      el('label', { className: 'form-label', for: 'prj-hybrid-preferred-tech', text: 'Preferred Technologies (Optional)' }),
                      el('input', {
                        id: 'prj-hybrid-preferred-tech',
                        type: 'text',
                        className: 'input',
                        placeholder: 'e.g., Use Node.js and SQLite if suitable',
                        value: String(data.preferredTechnologies || ''),
                        onInput: (e) => { data.preferredTechnologies = e.target.value; }
                      }),
                      el('div', {
                        className: 'text-small text-muted',
                        text: 'Describe what you want to build. DevBridge AI will plan the necessary frontend, backend, database and supported technologies automatically.'
                      })
                    ]),
                    el('div', { className: 'form-field' }, [
                      el('label', { className: 'form-label', for: 'prj-hybrid-codex-budget', text: 'Codex Budget (default 3)' }),
                      el('input', {
                        id: 'prj-hybrid-codex-budget', type: 'number', min: '2', max: '12', className: 'input',
                        value: String(data.hybridCodexBudget || 3),
                        onInput: (e) => { data.hybridCodexBudget = Math.max(2, Math.min(12, Number(e.target.value) || 3)); }
                      })
                    ]),
                    el('div', { className: 'form-field' }, [
                      el('label', { className: 'form-label', for: 'prj-hybrid-agy-budget', text: 'Antigravity Budget (default 6)' }),
                      el('input', {
                        id: 'prj-hybrid-agy-budget', type: 'number', min: '1', max: '12', className: 'input',
                        value: String(data.hybridAgyBudget || 6),
                        onInput: (e) => { data.hybridAgyBudget = Math.max(1, Math.min(12, Number(e.target.value) || 6)); }
                      })
                    ])
                  ])
                ]);
              })()
            : null,
          data.executionMode === 'local_codex'
            ? el('div', { className: 'grid grid-2 db-mt-4 db-gap-3' }, [
                el('div', { className: 'form-field' }, [
                  el('label', { className: 'form-label', for: 'prj-codex-preferred-tech', text: 'Preferred Technologies (Optional)' }),
                  el('input', {
                    id: 'prj-codex-preferred-tech',
                    type: 'text',
                    className: 'input',
                    placeholder: 'e.g., Use Node.js and SQLite if suitable',
                    value: String(data.preferredTechnologies || ''),
                    onInput: (e) => { data.preferredTechnologies = e.target.value; }
                  }),
                  el('div', {
                    className: 'text-small text-muted',
                    text: 'Describe what you want to build. DevBridge AI will plan the necessary frontend, backend, database and supported technologies automatically.'
                  })
                ]),
                el('div', { className: 'form-field' }, [
                  el('label', { className: 'form-label', for: 'prj-codex-budget', text: 'Approved Request Budget' }),
                  el('input', {
                    id: 'prj-codex-budget',
                    type: 'number',
                    min: '2',
                    max: '12',
                    className: 'input',
                    value: String(data.codexBudget || 4),
                    onInput: (e) => { data.codexBudget = Math.max(2, Math.min(12, Number(e.target.value) || 4)); }
                  })
                ]),
                el('label', { className: 'row db-gap-2 db-align-center' }, [
                  el('input', {
                    id: 'prj-codex-repair',
                    type: 'checkbox',
                    checked: data.codexRepair !== false,
                    onChange: (e) => { data.codexRepair = Boolean(e.target.checked); }
                  }),
                  el('span', { className: 'text-small', text: 'Enable optional automatic correction (sandbox-verified)' })
                ]),
                el('div', { className: 'text-small text-muted', text: 'Output directory (enforced by com.devbridge.custom_v1): C:\\Users\\balam\\DevBridge-Projects. Custom folder selection is unsupported in Automatic Codex mode. Does not require Antigravity or spend hosted credits.' })
              ])
            : null
        ]),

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
