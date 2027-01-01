(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let lastErrorByProject = {};
  let lastTechnicalErrorByProject = {};
  let liveProgressByProject = {};
  let startingByProject = {};
  let recoveryNudgeByProject = {};
  let pollTimer = null;

  function ensurePollForRunning(project) {
    if (pollTimer) {
      global.clearInterval(pollTimer);
      pollTimer = null;
    }
    if (!project || project.dbStatus !== 'RUNNING') {
      if (project) delete liveProgressByProject[project.id];
      return;
    }
    pollTimer = global.setInterval(async () => {
      const cur = DevBridge.State.get();
      const active = cur && cur.projects ? cur.projects.find((p) => p.id === project.id) : null;
      if (!active || active.dbStatus !== 'RUNNING') {
        global.clearInterval(pollTimer);
        pollTimer = null;
        return;
      }
      if (DevBridge.ProjectService) {
        await DevBridge.ProjectService.syncFromSupabase().catch(() => {});
        if (typeof DevBridge.ProjectService.getWorkerProgress === 'function') {
          const pRes = await DevBridge.ProjectService.getWorkerProgress(project.id).catch(() => null);
          if (pRes && pRes.ok) {
            const prev = liveProgressByProject[project.id];
            const prevProg = prev && prev.progress;
            const nextProg = pRes.progress;
            const changed =
              !prev ||
              prev.schedulerState !== pRes.schedulerState ||
              prev.activeProcessCount !== pRes.activeProcessCount ||
              Boolean(prev.cloudSyncPending) !== Boolean(pRes.cloudSyncPending) ||
              (prev.lastSyncedAt || null) !== (pRes.lastSyncedAt || null) ||
              (prevProg && prevProg.updatedAt) !== (nextProg && nextProg.updatedAt) ||
              (prevProg && prevProg.message) !== (nextProg && nextProg.message);
            liveProgressByProject[project.id] = pRes;
            if (changed && DevBridge.Router && typeof DevBridge.Router.rerender === 'function') {
              DevBridge.Router.rerender();
            }

            // Recover automatically if DB still says RUNNING but bridge scheduler is completely idle (e.g. bridge restarted)
            const cs = DevBridge.State.get();
            const manualDisActive = Boolean(
              cs &&
                cs.connections &&
                ((cs.connections.chatgpt && cs.connections.chatgpt.manuallyDisconnected) ||
                  (cs.connections.antigravity && cs.connections.antigravity.manuallyDisconnected))
            );
            if (
              !manualDisActive &&
              !pRes.orchestratorActive &&
              pRes.schedulerState === 'idle' &&
              Number(pRes.activeProcessCount || 0) === 0 &&
              !recoveryNudgeByProject[project.id] &&
              !startingByProject[project.id]
            ) {
              recoveryNudgeByProject[project.id] = Date.now();
              void DevBridge.ProjectService.runOrchestrationCycle(project.id)
                .then(async (orchRes) => {
                  if (orchRes && orchRes.ok === false) {
                    lastErrorByProject[project.id] = orchRes.message || orchRes.pausedReason || 'Orchestration paused.';
                    if (orchRes.technicalDetails) {
                      lastTechnicalErrorByProject[project.id] = orchRes.technicalDetails;
                    }
                    await DevBridge.ProjectService.syncFromSupabase().catch(() => {});
                    if (DevBridge.Router && typeof DevBridge.Router.rerender === 'function') {
                      DevBridge.Router.rerender();
                    }
                  }
                })
                .catch(() => {})
                .finally(() => {
                  delete recoveryNudgeByProject[project.id];
                });
            }
          }
        }
      }
      if (DevBridge.TokenService) {
        await DevBridge.TokenService.syncWalletAndLedger().catch(() => {});
      }
    }, 4000);
  }

  DevBridge.Pages.ProjectWorkspace = function renderProjectWorkspace(navigate) {
    const { el, banner, staleBanner, statusBadge, progressBar, formatNumber, formatDate, emptyState, toast } =
      DevBridge.UI;
    const s = DevBridge.State.get();
    const hybSvc = DevBridge.HybridExecutionService;
    const hybActive = hybSvc && typeof hybSvc.getSelectedProjectId === 'function'
      ? hybSvc.getSelectedProjectId()
      : null;
    if (hybSvc && hybActive) {
      const wrap = el('div', { className: 'stack', id: 'hybrid-workspace' }, [
        el('p', { className: 'text-small text-muted', text: 'Loading Assisted Hybrid (Mode 2) workspace...' })
      ]);
      const renderHyb = async () => {
        let p = await hybSvc.getProject(hybActive);
        if (!p && typeof hybSvc.syncFromBackend === 'function') {
          await hybSvc.syncFromBackend();
          p = await hybSvc.getProject(hybActive);
        }
        wrap.textContent = '';
        if (!p) {
          wrap.appendChild(emptyState('Mode 2 project not found', 'PROJECT_NOT_FOUND — select a project from My Projects.', [
            el('button', { type: 'button', className: 'btn btn-primary', onClick: () => { hybSvc.selectProject(null); navigate('projects'); } }, 'My Projects')
          ]));
          return;
        }
        const stageLabels = [
          '1. Requirements', '2. Connection Verify', '3. Codex Planning', '4. MCP Task Created',
          '5. Waiting for Antigravity', '6. Antigravity Coding', '7. File Verification',
          '8. Sandbox Testing', '9. Browser Verify', '10. Correction', '11. Codex Review', '12. Final Delivery'
        ];
        wrap.appendChild(
          el('div', { className: 'page-header' }, [
            el('div', {}, [
              el('h1', { className: 'page-heading', text: p.name }),
              el('p', {
                className: 'page-description',
                text: `Mode 2 Assisted Hybrid (${p.kind || 'node'}) · Codex: ${p.codexRequestsUsed || 0}/${p.codexBudget || 3} · Antigravity: ${p.antigravityTasksUsed || 0}/${p.antigravityBudget || 6} · 0 DevBridge credits`
              })
            ]),
            el('span', {
              className: `badge ${p.status === 'COMPLETED' ? 'badge-success' : p.status === 'WAITING_FOR_ANTIGRAVITY' ? 'badge-warning' : 'badge-primary'}`,
              text: p.status
            })
          ])
        );
        if (p.status === 'WAITING_FOR_ANTIGRAVITY') {
          wrap.appendChild(banner(
            'info',
            'Waiting for Antigravity IDE',
            'Your project plan is ready. Open Antigravity IDE and enter /devbridge-run once to begin development.'
          ));
        }
        wrap.appendChild(
          el('div', { className: 'row db-gap-2 db-wrap' },
            stageLabels.map((lbl, i) =>
              el('span', {
                className: `badge ${p.status === 'WAITING_FOR_ANTIGRAVITY' && i === 4 ? 'badge-primary' : p.status === 'COMPLETED' && i === 11 ? 'badge-success' : 'badge-neutral'}`,
                text: lbl
              })
            )
          )
        );
        wrap.appendChild(
          el('section', { className: 'card card-compact db-mt-3' }, [
            el('div', { className: 'stack-sm text-small' }, [
              el('div', { className: 'mono', text: `Project ID: ${p.projectId || p.id}` }),
              p.taskId ? el('div', { className: 'mono', text: `Task ID: ${p.taskId}` }) : null,
              Array.isArray(p.files) && p.files.length ? el('div', { className: 'mono', text: `Target files: ${p.files.join(', ')}` }) : null,
              p.outputFolder ? el('div', { className: 'mono', text: `Output folder: ${p.outputFolder}` }) : null
            ])
          ])
        );
        wrap.appendChild(
          el('div', { className: 'row db-gap-3 db-mt-3' }, [
            el('button', {
              type: 'button',
              id: 'btn-ws-copy-devbridge-run',
              className: 'btn btn-primary btn-sm',
              onClick: async () => {
                try {
                  await navigator.clipboard.writeText('/devbridge-run');
                  toast('Copied /devbridge-run command.', 'success');
                } catch {
                  toast('Enter /devbridge-run in Antigravity IDE.', 'info');
                }
              }
            }, 'Copy /devbridge-run'),
            el('button', {
              type: 'button',
              className: 'btn btn-outline btn-sm',
              onClick: async () => {
                if (typeof hybSvc.syncFromBackend === 'function') await hybSvc.syncFromBackend();
                await renderHyb();
              }
            }, 'Refresh Status'),
            el('button', {
              type: 'button',
              className: 'btn btn-ghost btn-sm',
              onClick: () => { hybSvc.selectProject(null); navigate('projects'); }
            }, 'Back to My Projects')
          ])
        );
      };
      void renderHyb();
      return wrap;
    }
    const gwSvc = DevBridge.GatewayExecutionService;
    const gwActive = gwSvc && typeof gwSvc.getRunState === 'function'
      ? (gwSvc.getRunState().selectedGatewayProjectId || gwSvc.getRunState().activeProjectId)
      : null;
    if (gwSvc && gwActive) {
      const wrap = el('div', { className: 'stack', id: 'gateway-workspace' }, [
        el('p', { className: 'text-small text-muted', text: 'Loading Automatic Gateway (Mode 3) workspace...' })
      ]);
      const fmtElapsed = (iso) => {
        if (!iso) return '0s';
        const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
        const m = Math.floor(sec / 60);
        const s2 = sec % 60;
        return m > 0 ? `${m}m ${s2}s` : `${s2}s`;
      };
      let unsubscribe = null;
      let tickTimer = null;
      const cleanup = () => {
        if (unsubscribe) { unsubscribe(); unsubscribe = null; }
        if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
      };
      const renderGw = async () => {
        const p = await gwSvc.getProject(gwActive);
        wrap.textContent = '';
        if (!p) {
          cleanup();
          wrap.appendChild(emptyState('Mode 3 project not found', 'Select a project from My Projects.', [
            el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('projects') }, 'My Projects')
          ]));
          return;
        }
        const rs = gwSvc.getRunState();
        const stages = [
          'requirements', 'planning', 'design', 'coding', 'validation', 'testing',
          'browser', 'ui_quality', 'correction', 'evidence', 'review', 'delivery'
        ];
        const stageLabels = {
          requirements: '1. Requirements',
          planning: '2. Codex Planning',
          design: '3. UI/UX Design',
          coding: '4. File Generation',
          validation: '5. Static Checks',
          testing: '6. AppContainer Tests',
          browser: '7. Browser Verify',
          ui_quality: '8. Responsive & UI',
          correction: '9. Correction',
          evidence: '10. Evidence Verify',
          review: '11. Codex Review',
          delivery: '12. Final Delivery'
        };
        const isLive = rs.activeProjectId === p.id && (rs.runState === 'running' || rs.runState === 'paused' || rs.runState === 'checking');
        if (!isLive && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
        const tokText = p.tokenUsage && typeof p.tokenUsage === 'object'
          ? `${p.tokenUsage.totalTokens ?? 'Unknown'} (in ${p.tokenUsage.inputTokens ?? '?'} / out ${p.tokenUsage.outputTokens ?? '?'})`
          : String(p.tokenUsage || 'Unknown');
        const reviewReadyState = p.status === 'COMPLETED'
          ? 'REVIEW_ACCEPTED'
          : p.status === 'READY_FOR_REVIEW_APPROVAL'
            ? 'READY_FOR_REVIEW_APPROVAL'
            : p.reviewDecision === 'CHANGES_REQUIRED'
              ? 'CHANGES_REQUIRED'
              : p.reviewDecision === 'REJECTED'
                ? 'REVIEW_REJECTED'
                : (p.testsPassed || 0) > 0
                  ? 'READY_FOR_REVIEW'
                  : 'VERIFICATION_PENDING';

        wrap.appendChild(
          el('div', { className: 'page-header' }, [
            el('div', {}, [
              el('h1', { className: 'page-heading', text: p.name }),
              el('p', {
                className: 'page-description',
                text: `Automatic Gateway (Mode 3 · ${p.kind}) · Codex: ${p.codexRequestsUsed || 0}/${p.codexBudget || 3} · Gateway: ${p.gatewayAttemptsUsed || 0}/${p.gatewayBudget || 6} · 0 DevBridge credits`
              })
            ]),
            el('span', {
              className: `badge ${p.status === 'COMPLETED' ? 'badge-success' : p.status === 'CHANGES_REQUIRED' ? 'badge-warning' : p.status === 'FAILED' ? 'badge-error' : 'badge-primary'}`,
              text: p.stalled ? 'STALLED' : p.status
            })
          ])
        );
        if (p.stalled && p.stallReason) {
          wrap.appendChild(banner('warning', 'Build May Be Stalled', p.stallReason));
        }
        wrap.appendChild(
          el('div', { className: 'row db-gap-2 db-wrap' },
            stages.map((st) =>
              el('span', {
                className: `badge ${p.phase === st ? 'badge-primary' : 'badge-neutral'}`,
                text: stageLabels[st]
              })
            )
          )
        );
        wrap.appendChild(
          el('div', { className: 'row db-gap-3 db-wrap db-mt-3 text-small text-muted' }, [
            el('span', { text: `Provider: ${p.actualProvider || '—'}` }),
            el('span', { text: `Model: ${p.actualModel || 'Auto-selecting…'}` }),
            p.taskCategory ? el('span', { text: `Task: ${p.taskCategory}` }) : null,
            p.currentFile ? el('span', { text: `File: ${p.currentFile}` }) : null,
            el('span', { text: `Started: ${p.startedAt ? new Date(p.startedAt).toLocaleTimeString() : '—'}` }),
            el('span', { text: `Elapsed: ${isLive ? fmtElapsed(p.startedAt) : (p.deliveryReport && p.deliveryReport.elapsedMs ? `${Math.round(p.deliveryReport.elapsedMs / 1000)}s` : fmtElapsed(p.startedAt))}` }),
            el('span', { text: `Last activity: ${p.lastActivityAt ? new Date(p.lastActivityAt).toLocaleTimeString() : '—'}` }),
            el('span', { text: `Tokens: ${tokText}` }),
            el('span', { text: `Credits: ${p.hostedCreditsSpent || 0}` })
          ])
        );
        if (Array.isArray(p.files) && p.files.length) {
          const fsMap = p.fileStatuses || {};
          wrap.appendChild(
            el('section', { className: 'card card-compact db-mt-3' }, [
              el('div', { className: 'form-label', text: 'File Development Status' }),
              el('div', { className: 'stack-sm db-mt-2' },
                p.files.map((f) => {
                  const st = fsMap[f];
                  const statusText = p.status === 'COMPLETED' ? 'Completed' : (st ? st.status : 'Pending');
                  const detail = st && st.model ? ` · ${st.model}${st.elapsed ? ` (${st.elapsed})` : ''}` : '';
                  return el('div', { className: 'row-between text-small' }, [
                    el('span', { className: 'mono', text: f }),
                    el('span', { className: 'text-muted', text: `${statusText}${detail}` })
                  ]);
                })
              )
            ])
          );
        }
        wrap.appendChild(
          el('div', { className: 'row db-gap-3 db-mt-3' }, [
            isLive && rs.runState === 'running'
              ? el('button', { type: 'button', id: 'btn-gw-pause', className: 'btn btn-outline btn-sm', onClick: () => { gwSvc.pause(); void renderGw(); } }, 'Pause')
              : null,
            isLive && rs.runState === 'paused'
              ? el('button', { type: 'button', id: 'btn-gw-resume', className: 'btn btn-primary btn-sm', onClick: () => { gwSvc.resume(); void renderGw(); } }, 'Resume')
              : null,
            isLive
              ? el('button', { type: 'button', id: 'btn-gw-stop', className: 'btn btn-secondary btn-sm', onClick: () => { gwSvc.stop(); void renderGw(); } }, 'Stop Safely')
              : null,
            el('button', {
              type: 'button',
              className: 'btn btn-ghost btn-sm',
              onClick: () => { cleanup(); gwSvc.selectProject(null); navigate('projects'); }
            }, 'Back to My Projects')
          ])
        );
        wrap.appendChild(
          el('section', { className: 'card card-compact db-mt-4' }, [
            el('div', { className: 'form-label', text: 'Review Readiness & Evidence' }),
            el('div', { className: 'row db-gap-2 db-wrap db-mt-2' }, [
              el('span', { className: `badge ${p.status === 'COMPLETED' ? 'badge-success' : 'badge-neutral'}`, text: `State: ${reviewReadyState}` }),
              el('span', { className: 'badge badge-neutral', text: `Evidence: DPAPI HMAC-SHA256` }),
              el('span', { className: 'badge badge-neutral', text: `Codex: ${p.codexRequestsUsed || 0}/${p.codexBudget || 3}` }),
              el('span', { className: 'badge badge-neutral', text: `Gateway: ${p.gatewayAttemptsUsed || 0}/${p.gatewayBudget || 10}` }),
              el('span', { className: 'badge badge-success', text: `Hosted Credits: ${p.hostedCreditsSpent || 0}` })
            ]),
            reviewReadyState === 'READY_FOR_REVIEW_APPROVAL'
              ? el('p', { className: 'text-small text-muted db-mt-2', text: 'Project verification passed. Additional Codex review authorization is required.' })
              : null,
            el('div', { className: 'text-small db-mt-2', text: `Generated files: ${(p.files || []).join(', ')}` }),
            el('div', { className: 'text-small', text: `Tests passed: ${p.testsPassed || 0}` }),
            p.outputFolder ? el('div', { className: 'text-small mono', text: `Output folder: ${p.outputFolder}` }) : null,
            p.deliveryJsonPath ? el('div', { className: 'text-small mono', text: `Delivery receipt: ${p.deliveryJsonPath}` }) : null,
            p.reviewDecision ? el('div', { className: 'text-small', text: `Codex review: ${p.reviewDecision}` }) : null,
            p.lastError ? el('div', { className: 'text-small text-error', text: `Notice: ${p.lastError}` }) : null
          ])
        );
        if ((p.logs || []).length) {
          wrap.appendChild(
            el('section', { className: 'card card-compact db-mt-4' }, [
              el('div', { className: 'form-label', text: 'Activity Log' }),
              el('pre', { className: 'mono text-small db-scroll-log', text: p.logs.slice(-30).join('\n') })
            ])
          );
        }
      };
      unsubscribe = gwSvc.subscribe((ev) => {
        if (!wrap.isConnected) { cleanup(); return; }
        if (ev && (ev.type === 'state' || ev.type === 'runState')) void renderGw();
      });
      tickTimer = setInterval(() => {
        if (!wrap.isConnected) { cleanup(); return; }
        const rs = gwSvc.getRunState();
        if (rs.activeProjectId === gwActive && (rs.runState === 'running' || rs.runState === 'checking')) {
          void renderGw();
        }
      }, 1000);
      void renderGw();
      return wrap;
    }
    const lcSvc = DevBridge.LocalCodexService;
    const lcActive = lcSvc ? (lcSvc.getRunState().selectedLocalProjectId || lcSvc.getRunState().activeProjectId) : null;
    if (lcSvc && lcActive) {
      const wrap = el('div', { className: 'stack', id: 'local-codex-workspace' }, [
        el('p', { className: 'text-small text-muted', text: 'Loading Automatic Codex workspace...' })
      ]);
      const fmtElapsed = (iso) => {
        if (!iso) return '0s';
        const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
        const m = Math.floor(sec / 60);
        const s2 = sec % 60;
        return m > 0 ? `${m}m ${s2}s` : `${s2}s`;
      };
      let unsubscribe = null;
      let tickTimer = null;
      const cleanup = () => {
        if (unsubscribe) { unsubscribe(); unsubscribe = null; }
        if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
      };
      const renderLc = async () => {
        const p = await lcSvc.getProject(lcActive);
        wrap.textContent = '';
        if (!p) {
          cleanup();
          wrap.appendChild(emptyState('Local project not found', 'Select a project from My Projects.', [
            el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('projects') }, 'My Projects')
          ]));
          return;
        }
        const rs = lcSvc.getRunState();
        const stages = ['planning', 'coding', 'testing', 'correction', 'review', 'delivery'];
        const stageLabels = {
          planning: 'Planning',
          coding: 'Coding',
          testing: 'Testing',
          correction: 'Error Correction',
          review: 'AI Review',
          delivery: 'Final Delivery'
        };
        const isLive = rs.activeProjectId === p.id && (rs.runState === 'running' || rs.runState === 'paused' || rs.runState === 'checking');
        if (!isLive && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
        wrap.appendChild(
          el('div', { className: 'page-header' }, [
            el('div', {}, [
              el('h1', { className: 'page-heading', text: p.name }),
              el('p', { className: 'page-description', text: `Automatic Codex (${p.kind}) · 0 DevBridge credits · Requests: ${p.requestsUsed || 0}/${p.requestBudget || 0}` })
            ]),
            el('span', {
              className: `badge ${p.status === 'COMPLETED' ? 'badge-success' : p.status === 'CHANGES_REQUIRED' ? 'badge-warning' : p.status === 'FAILED' ? 'badge-error' : 'badge-primary'}`,
              text: p.stalled ? 'STALLED' : p.status
            })
          ])
        );
        if (p.stalled && p.stallReason) {
          wrap.appendChild(banner('warning', 'Build May Be Stalled', p.stallReason));
        }
        wrap.appendChild(
          el('div', { className: 'row db-gap-2 db-wrap' },
            stages.map((st) =>
              el('span', {
                className: `badge ${p.phase === st ? 'badge-primary' : 'badge-neutral'}`,
                text: stageLabels[st]
              })
            )
          )
        );
        wrap.appendChild(
          el('div', { className: 'row db-gap-3 db-wrap db-mt-3 text-small text-muted' }, [
            el('span', { text: `Started: ${p.startedAt ? new Date(p.startedAt).toLocaleTimeString() : '—'}` }),
            el('span', { text: `Elapsed: ${isLive ? fmtElapsed(p.startedAt) : (p.deliveryReport ? 'Done' : fmtElapsed(p.startedAt))}` }),
            el('span', { text: `Last activity: ${p.lastActivityAt ? new Date(p.lastActivityAt).toLocaleTimeString() : '—'}` }),
            el('span', { text: `Stage: ${stageLabels[p.phase] || p.phase || 'checking'}` }),
            el('span', { text: `Requests: ${p.requestsUsed || 0}/${p.requestBudget || 0}` })
          ])
        );
        wrap.appendChild(
          el('div', { className: 'row db-gap-3 db-mt-3' }, [
            isLive && rs.runState === 'running'
              ? el('button', { type: 'button', id: 'btn-lc-pause', className: 'btn btn-outline btn-sm', onClick: () => { lcSvc.pause(); void renderLc(); } }, 'Pause')
              : null,
            isLive && rs.runState === 'paused'
              ? el('button', { type: 'button', id: 'btn-lc-resume', className: 'btn btn-primary btn-sm', onClick: () => { lcSvc.resume(); void renderLc(); } }, 'Resume')
              : null,
            isLive
              ? el('button', { type: 'button', id: 'btn-lc-stop', className: 'btn btn-secondary btn-sm', onClick: () => { lcSvc.stop(); void renderLc(); } }, 'Stop')
              : null,
            !isLive && p.resumeHash
              ? el('button', {
                  type: 'button',
                  id: 'btn-lc-continue-review',
                  className: 'btn btn-primary btn-sm',
                  onClick: async () => {
                    const r = await (typeof lcSvc.previewAndRouteRecovery === 'function'
                      ? lcSvc.previewAndRouteRecovery(p.id)
                      : { ok: false, message: 'Recovery preview unavailable.' });
                    if (r && r.route === 'ARCHITECTURE_MIGRATION_RECOVERY' && r.preview) {
                      DevBridge.Pages._recoveryPreview = r.preview;
                      toast(r.message, 'warning');
                    } else if (!r.ok) {
                      toast(r.message, 'warning');
                    } else {
                      toast('Continuing from validated classic review recovery...', 'success');
                    }
                    void renderLc();
                  }
                }, 'Continue Development (Review Recovery)')
              : null,
            el('button', {
              type: 'button',
              className: 'btn btn-ghost btn-sm',
              onClick: () => { cleanup(); lcSvc.selectProject(null); navigate('projects'); }
            }, 'Back to My Projects')
          ])
        );
        if (DevBridge.Pages._recoveryPreview) {
          const rp = DevBridge.Pages._recoveryPreview;
          wrap.appendChild(
            el('section', { className: 'card db-mt-4', id: 'mode1-recovery-preview-panel', 'aria-label': 'Full-Stack Recovery Preview' }, [
              el('h3', { className: 'card-title', text: `${rp.name || p.name} — Full-Stack Recovery Preview` }),
              el('div', { className: 'stack-sm text-small db-mt-2' }, [
                el('div', { text: `Status: ${rp.status} · Route: ${rp.route}` }),
                el('div', { text: `Previous Architecture: ${rp.previousArchitecture} · Historical Attempts: ${rp.historicalCodexAttempted}/${rp.historicalApprovedLimit} · Reviews: ${rp.historicalReviewCount}` }),
                el('div', { text: `Proposed Architecture: ${rp.proposedArchitecture} · Roles: ${(rp.architecture && rp.architecture.roles ? rp.architecture.roles.join(', ') : 'admin, teacher')}` }),
                el('div', { text: `Recommended Additional Budget: ${rp.recommendedAdditionalCodexBudget} · Authorized: ${rp.newRequestsAuthorized} · Hosted Credits: ${rp.hostedCreditsSpent || 0}` }),
                el('div', { className: 'mono text-muted', text: `Original Draft: ${rp.originalDraftSha256 || 'n/a'} (Verified: ${rp.originalDraftIntegrityVerified ? 'Yes' : 'No'})` })
              ]),
              el('div', { className: 'row db-gap-3 db-mt-3' }, [
                el('button', {
                  type: 'button',
                  id: 'btn-recovery-approve-disabled',
                  className: 'btn btn-primary btn-sm',
                  disabled: true
                }, 'Approve and Continue Development (Authorization Required)'),
                el('button', {
                  type: 'button',
                  id: 'btn-recovery-cancel',
                  className: 'btn btn-ghost btn-sm',
                  onClick: () => { DevBridge.Pages._recoveryPreview = null; void renderLc(); }
                }, 'Cancel')
              ])
            ])
          );
        }
        wrap.appendChild(
          el('section', { className: 'card card-compact db-mt-4' }, [
            el('div', { className: 'text-small', text: `Generated files: ${(p.files || []).join(', ')}` }),
            p.outputFolder ? el('div', { className: 'text-small mono', text: `Output folder: ${p.outputFolder}` }) : null,
            p.reviewDecision
              ? el('div', { className: 'text-small', text: `Latest review: ${p.reviewDecision}${Array.isArray(p.reviewHistory) && p.reviewHistory.length > 1 ? ` (${p.reviewHistory.length} total reviews)` : ''}` })
              : null,
            p.status !== 'COMPLETED' && p.reviewSummary
              ? el('div', { className: 'text-small', text: `Review feedback: ${p.reviewSummary}` })
              : null,
            p.lastError ? el('div', { className: 'text-small text-error', text: `Notice: ${p.lastError}` }) : null
          ])
        );
        if ((p.logs || []).length) {
          wrap.appendChild(
            el('section', { className: 'card card-compact db-mt-4' }, [
              el('div', { className: 'form-label', text: 'Activity Log' }),
              el('pre', { className: 'mono text-small db-scroll-log', text: p.logs.slice(-25).join('\n') })
            ])
          );
        }
      };
      unsubscribe = lcSvc.subscribe((ev) => {
        if (!wrap.isConnected) { cleanup(); return; }
        if (ev && (ev.type === 'state' || ev.type === 'runState')) void renderLc();
      });
      tickTimer = setInterval(() => {
        if (!wrap.isConnected) { cleanup(); return; }
        const rs = lcSvc.getRunState();
        if (rs.activeProjectId === lcActive && (rs.runState === 'running' || rs.runState === 'checking')) {
          void renderLc();
        }
      }, 1000);
      void renderLc();
      return wrap;
    }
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
    const failedTasks = projectTasks.filter((t) => t.status === 'Failed' || t.status === 'Blocked');
    const currentTask =
      projectTasks.find((t) =>
        ['Running', 'In Progress', 'Testing', 'Waiting for Review', 'Waiting for Approval', 'Blocked', 'Failed'].includes(t.status)
      ) ||
      projectTasks.find((t) => t.status !== 'Completed') ||
      null;
    const projectApprovals = s.approvals.filter((a) => a.projectId === project.id && a.status === 'Pending');
    const projectActivities = s.activities.filter((a) => a.projectId === project.id);

    const isCompleted = project.dbStatus === 'COMPLETED' || project.status === 'Completed';
    ensurePollForRunning(project);

    const handleControl = async (action, fallbackStatus, note) => {
      if (isCompleted && (action === 'start' || action === 'resume')) {
        toast('Completed projects cannot be started or resumed.');
        return;
      }
      if (s.auth && s.auth.status === 'signed_in') {
        delete lastErrorByProject[project.id];
        delete lastTechnicalErrorByProject[project.id];
        if (action === 'stop') {
          const res = await DevBridge.ProjectService.cancelProject(project.id, note);
          if (!res.ok) {
            lastErrorByProject[project.id] = res.message || 'Could not cancel project.';
            toast(lastErrorByProject[project.id]);
            DevBridge.Router.rerender();
            return;
          }
          toast('Project and active tasks cancelled.');
          return;
        }
        if (action === 'pause') {
          const res = await DevBridge.ProjectService.controlLifecycle(project.id, 'pause');
          if (!res.ok) {
            lastErrorByProject[project.id] = res.message || 'Could not pause project.';
            toast(lastErrorByProject[project.id]);
            DevBridge.Router.rerender();
            return;
          }
          toast('Project paused.');
          return;
        }
        if (action === 'start' || action === 'resume') {
          if (startingByProject[project.id]) {
            toast('Start/Resume already in progress...');
            return;
          }
          startingByProject[project.id] = true;
          try {
            if (DevBridge.ConnectionService && typeof DevBridge.ConnectionService.verifyAllConnectionsReady === 'function') {
              const readyRes = await DevBridge.ConnectionService.verifyAllConnectionsReady();
              if (!readyRes.ok) {
                lastErrorByProject[project.id] =
                  readyRes.message || 'Paired local bridge, ChatGPT, and Google Antigravity must all be connected.';
                lastTechnicalErrorByProject[project.id] = readyRes.technicalDetails || '';
                toast(lastErrorByProject[project.id], 'error');
                DevBridge.Router.rerender();
                return;
              }
            } else {
              let pairing =
                DevBridge.ConnectionService && typeof DevBridge.ConnectionService.getActivePairing === 'function'
                  ? DevBridge.ConnectionService.getActivePairing()
                  : null;
              if (!pairing || pairing.userId !== (s.auth.user && s.auth.user.id)) {
                const pairRes = await DevBridge.ConnectionService.testConnection('antigravity');
                if (!pairRes.ok && !pairRes.pairedLocalBridge) {
                  lastErrorByProject[project.id] = pairRes.message || 'DevBridge setup is incomplete. Select Repair Setup to continue.';
                  toast(lastErrorByProject[project.id]);
                  DevBridge.Router.rerender();
                  return;
                }
              }
            }

            const wsRes = await DevBridge.ConnectionService.authorizeWorkspace(project.id, project.folderRef, true);
            if (!wsRes.ok) {
              lastErrorByProject[project.id] = wsRes.message || `Workspace folder error: ${project.folderRef}`;
              toast(lastErrorByProject[project.id]);
              DevBridge.Router.rerender();
              return;
            }

            const res = await DevBridge.ProjectService.controlLifecycle(project.id, action);
            if (!res.ok) {
              lastErrorByProject[project.id] = res.message || `Could not ${action} project.`;
              lastTechnicalErrorByProject[project.id] = res.technicalDetails || '';
              toast(lastErrorByProject[project.id]);
              DevBridge.Router.rerender();
              return;
            }
            if (res.alreadyRunning) {
              toast('AI worker is already running for this project.');
              return;
            }
            if (res.budgetExceeded) {
              toast('Time budget reached — project auto-paused.');
              return;
            }
            toast('Started AI orchestration (Codex planning + Antigravity execution)...');
            void DevBridge.ProjectService.runOrchestrationCycle(project.id)
              .then(async (orchRes) => {
                if (orchRes && orchRes.alreadyRunning) {
                  toast('AI worker is already running for this project.');
                  return;
                }
                if (orchRes && orchRes.ok === false) {
                  lastErrorByProject[project.id] = orchRes.message || orchRes.pausedReason || 'Orchestration stopped.';
                  lastTechnicalErrorByProject[project.id] = orchRes.technicalDetails || '';
                  await DevBridge.ProjectService.syncFromSupabase().catch(() => {});
                  toast(lastErrorByProject[project.id]);
                  DevBridge.Router.rerender();
                } else if (orchRes && orchRes.completedProject) {
                  await DevBridge.ProjectService.syncFromSupabase().catch(() => {});
                  toast('Project completed (100%)!');
                }
              })
              .catch(async (err) => {
                lastErrorByProject[project.id] = err instanceof Error ? err.message : String(err);
                await DevBridge.ProjectService.syncFromSupabase().catch(() => {});
                toast(lastErrorByProject[project.id]);
                DevBridge.Router.rerender();
              });
            return;
          } finally {
            delete startingByProject[project.id];
          }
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
        project.status === 'Completed' && DevBridge.Pages.openLegacyAuditModal
          ? el('button', { type: 'button', id: 'btn-check-original-reqs', className: 'btn btn-outline btn-sm', onClick: () => DevBridge.Pages.openLegacyAuditModal(project) }, 'Check original requirements')
          : null,
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('tasks') }, 'View Tasks'),
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('activity-reports') }, 'View Reports'),
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => navigate('project-memory') }, 'View Project Memory'),
        el('button', { type: 'button', className: 'btn btn-secondary btn-sm', onClick: () => navigate('delivery-report') }, 'Final Delivery Report')
      ])
    ]);

    const liveSnap = liveProgressByProject[project.id] || null;
    const liveProg = liveSnap && liveSnap.progress ? liveSnap.progress : liveSnap;
    const activeWorkers =
      (liveSnap && typeof liveSnap.activeProcessCount === 'number' && liveSnap.activeProcessCount > 0)
        ? liveSnap.activeProcessCount
        : Number(project.activeWorkersCount || 0);
    const schedulerBadge = liveSnap && liveSnap.schedulerState
      ? String(liveSnap.schedulerState).toUpperCase()
      : project.dbStatus === 'RUNNING'
        ? 'RUNNING'
        : String(project.status || 'READY').toUpperCase();
    const getConnDisplay = (key) =>
      DevBridge.ConnectionService && typeof DevBridge.ConnectionService.getDisplayState === 'function'
        ? DevBridge.ConnectionService.getDisplayState(s, key)
        : (s.connections && s.connections[key]) || { status: 'Unknown', displayStatus: 'Unknown', error: 'Not checked yet.' };
    const wsBridgeConn = getConnDisplay('bridge');
    const wsChatGptConn = getConnDisplay('chatgpt');
    const wsAgyConn = getConnDisplay('antigravity');
    const isSignedIn = Boolean(s.auth && s.auth.status === 'signed_in');
    const wsConnectionsReady =
      wsBridgeConn.status === 'Connected' &&
      wsChatGptConn.status === 'Connected' &&
      wsAgyConn.status === 'Connected' &&
      !wsChatGptConn.manuallyDisconnected &&
      !wsAgyConn.manuallyDisconnected;
    const connWarningInfo =
      isSignedIn && !wsConnectionsReady && DevBridge.ConnectionService && typeof DevBridge.ConnectionService.buildUserFacingReadinessError === 'function'
        ? DevBridge.ConnectionService.buildUserFacingReadinessError(
            {
              ok: wsChatGptConn.status === 'Connected',
              status: wsChatGptConn.status,
              manuallyDisconnected: wsChatGptConn.manuallyDisconnected,
              technicalDetails: wsChatGptConn.technicalDetails || wsChatGptConn.error
            },
            {
              ok: wsAgyConn.status === 'Connected',
              status: wsAgyConn.status,
              manuallyDisconnected: wsAgyConn.manuallyDisconnected,
              technicalDetails: wsAgyConn.technicalDetails || wsAgyConn.error
            },
            { bridgeOffline: wsBridgeConn.status === 'Disconnected' && wsChatGptConn.status !== 'Disconnected' && wsAgyConn.status !== 'Disconnected' ? false : wsBridgeConn.status !== 'Connected' && !(wsChatGptConn.manuallyDisconnected || wsAgyConn.manuallyDisconnected) }
          )
        : null;

    const effectiveError =
      lastErrorByProject[project.id] ||
      (project.dbStatus !== 'COMPLETED' && project.dbStatus !== 'RUNNING' ? project.lastBlockingError : null);
    const effectiveTechDetails =
      lastTechnicalErrorByProject[project.id] ||
      (project.dbStatus !== 'COMPLETED' && project.dbStatus !== 'RUNNING' ? project.lastBlockingTechnicalDetails : '') ||
      (connWarningInfo ? connWarningInfo.technicalDetails : '');

    const connActions = [
      el(
        'button',
        {
          type: 'button',
          id: 'btn-ws-manage-connections',
          className: 'btn btn-primary btn-sm',
          onClick: () => navigate('connections')
        },
        'Manage Connections'
      ),
      DevBridge.ConnectionService && typeof DevBridge.ConnectionService.verifyAllConnectionsReady === 'function'
        ? el(
            'button',
            {
              type: 'button',
              id: 'btn-ws-check-again',
              className: 'btn btn-outline btn-sm',
              onClick: async () => {
                const checkRes = await DevBridge.ConnectionService.verifyAllConnectionsReady();
                toast(checkRes.message, checkRes.ok ? 'success' : 'error');
                DevBridge.Router.rerender();
              }
            },
            'Check Again'
          )
        : null
    ];

    const blockingMeta =
      project.lastBlockingMetadata && typeof project.lastBlockingMetadata === 'object'
        ? project.lastBlockingMetadata
        : null;
    const blockingSummaryParts = [];
    if (effectiveError) blockingSummaryParts.push(effectiveError);
    if (blockingMeta) {
      if (Array.isArray(blockingMeta.affectedRequirements) && blockingMeta.affectedRequirements.length > 0) {
        const shown = blockingMeta.affectedRequirements.slice(0, 8).join(', ');
        const extra = blockingMeta.affectedRequirements.length > 8 ? ` (+${blockingMeta.affectedRequirements.length - 8} more)` : '';
        blockingSummaryParts.push(`Affected requirements: ${shown}${extra}.`);
      }
      if (Array.isArray(blockingMeta.expectedPaths) && blockingMeta.expectedPaths.length > 0) {
        blockingSummaryParts.push(`Expected paths: ${blockingMeta.expectedPaths.slice(0, 8).join(', ')}.`);
      }
      if (Array.isArray(blockingMeta.actualPaths) && blockingMeta.actualPaths.length > 0) {
        blockingSummaryParts.push(`Actual paths: ${blockingMeta.actualPaths.slice(0, 8).join(', ')}.`);
      }
      if (blockingMeta.recommendedAction) {
        blockingSummaryParts.push(`Recommended action: ${String(blockingMeta.recommendedAction)}`);
      }
    }
    const blockingBannerMessage = blockingSummaryParts.join(' ');

    const phaseNotice =
      effectiveError
        ? banner(
            project.dbStatus === 'PAUSED' && /disconnected|offline|authentication/i.test(effectiveError)
              ? 'warning'
              : 'error',
            /disconnected|offline|authentication/i.test(effectiveError)
              ? 'Execution Paused — Connection Required'
              : 'Execution Blocked',
            blockingBannerMessage || effectiveError,
            /disconnected|offline|authentication/i.test(effectiveError) ? connActions : null,
            effectiveTechDetails
          )
        : isSignedIn && !wsConnectionsReady && project.dbStatus !== 'COMPLETED'
          ? banner(
              'warning',
              project.dbStatus === 'PAUSED'
                ? 'Execution Paused — Connection Required'
                : 'Connection Required Before Starting',
              (connWarningInfo && connWarningInfo.message) ||
                'Connect ChatGPT and Google Antigravity before starting execution.',
              connActions,
              effectiveTechDetails
            )
          : liveProg && project.dbStatus === 'RUNNING'
            ? banner(
                'info',
                `Live Worker: ${String(liveProg.phase || 'running').toUpperCase()} (${activeWorkers} active · Scheduler ${schedulerBadge})`,
                liveProg.message || ''
              )
            : isSignedIn
              ? null
              : banner(
                  'warning',
                  'Sign In for Live Execution',
                  'Sign in with Google or Email to coordinate ChatGPT / Codex and Google Antigravity automatically.'
                );

    const reqMandatoryTotal = Number(project.totalMandatory || 0);
    const reqMandatoryVerified = Number(project.verifiedMandatory || 0);
    const reqVerifiedPct =
      reqMandatoryTotal > 0 ? Number(project.verificationProgress || 0) : project.progress;
    const reqOptTotal = Number(project.optionalTotal || 0);
    const reqOptVerified = Number(project.optionalVerified || 0);
    const cloudSyncPending = Boolean(
      (liveSnap && liveSnap.cloudSyncPending) ||
      (s.syncStatus && (s.syncStatus.stale || s.syncStatus.cloudSyncPending))
    );
    const effectiveLastSyncedAt =
      (liveSnap && liveSnap.lastSyncedAt) ||
      (s.syncStatus && s.syncStatus.lastSuccessAt) ||
      null;
    const syncNote =
      (cloudSyncPending ? 'Cloud sync pending · ' : '') +
      (effectiveLastSyncedAt
        ? `Last synced: ${formatDate(effectiveLastSyncedAt)}`
        : 'Not synced yet');

    const kpis = el('section', { className: 'grid grid-4' }, [
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'Verified Mandatory Reqs' }),
        el('div', {
          className: 'stat-value',
          text: reqMandatoryTotal > 0 ? `${reqMandatoryVerified} / ${reqMandatoryTotal} (${reqVerifiedPct}%)` : `${project.progress}%`
        }),
        el('div', { className: 'mt-4' }, progressBar(reqVerifiedPct)),
        el('div', {
          className: 'stat-note',
          text: `Release: ${project.releaseStatus || 'UNVERIFIED'}${reqOptTotal > 0 ? ` · Opt: ${reqOptVerified}/${reqOptTotal}` : ''}`
        })
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'Tasks Status' }),
        el('div', { className: 'stat-value', text: `${completedCount} / ${totalCount}` }),
        el('div', {
          className: 'stat-note',
          text: `${activeWorkers > 0 ? `${activeWorkers} worker active · ` : ''}${remainingCount} remaining · Task progress ${project.progress}%`
        })
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', text: 'Time vs Target' }),
        el('div', { className: 'stat-value', text: `${project.elapsedMinutes} min` }),
        el('div', { className: 'stat-note', text: `Target: ${project.targetDuration} · ${syncNote}` })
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
              id: 'btn-ws-start',
              className: 'btn btn-primary btn-sm',
              disabled: isCompleted || (isSignedIn && (!wsConnectionsReady || Boolean(startingByProject[project.id]))),
              onClick: () => handleControl('start', 'In Progress (Demo UI)', 'Started project execution')
            },
            'Start'
          ),
          el(
            'button',
            {
              type: 'button',
              id: 'btn-ws-pause',
              className: 'btn btn-outline btn-sm',
              onClick: () => handleControl('pause', 'Paused (Demo)', 'Paused project safely')
            },
            'Pause'
          ),
          el(
            'button',
            {
              type: 'button',
              id: 'btn-ws-resume',
              className: 'btn btn-secondary btn-sm',
              disabled: isCompleted || (isSignedIn && (!wsConnectionsReady || Boolean(startingByProject[project.id]))),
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
                const targetTask = failedTasks[0];
                const res = await DevBridge.TaskService.retryFailedTask(targetTask.id);
                if (!res || res.ok === false) {
                  if (res && res.code === 'RECOVERY_AUTHORIZATION_REQUIRED' && typeof DevBridge.TaskService.openRecoveryModal === 'function') {
                    await DevBridge.TaskService.openRecoveryModal(targetTask.id, DevBridge.UI);
                    return;
                  }
                  toast((res && res.message) || `Retry refused for ${targetTask.id}.`, 'error');
                  return;
                }
                toast(`Marked ${targetTask.id} Ready for retry.`);
              }
            },
            'Retry / Recover Task'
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
          statusBadge(wsChatGptConn.displayStatus || wsChatGptConn.status)
        ]),
        el('p', {
          className: 'text-muted',
          text:
            wsChatGptConn.status === 'Connected' && !wsChatGptConn.manuallyDisconnected
              ? wsBridgeConn.status === 'Connected'
                ? 'Connected via Codex CLI for planning and review.'
                : wsBridgeConn.error || 'DevBridge is reconnecting automatically.'
              : wsChatGptConn.error || 'ChatGPT is disconnected. Please reconnect to continue your project.'
        })
      ]),
      el('section', { className: 'card stack-sm' }, [
        el('div', { className: 'row-between' }, [
          el('h2', { className: 'card-title', text: 'Google Antigravity Activity (Coding & Testing)' }),
          statusBadge(wsAgyConn.displayStatus || wsAgyConn.status)
        ]),
        el('p', {
          className: 'text-muted',
          text:
            wsAgyConn.status === 'Connected' && !wsAgyConn.manuallyDisconnected
              ? wsBridgeConn.status === 'Connected'
                ? 'Connected via Google Antigravity for code generation, testing, and implementation reports.'
                : wsBridgeConn.error || 'DevBridge is reconnecting automatically.'
              : wsAgyConn.error || 'Google Antigravity is disconnected. Please reconnect to continue your project.'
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
              el('div', { className: 'text-small text-muted', text: `Assigned AI: ${currentTask.assignedAi} · Priority: ${currentTask.priority}` }),
              el('div', { className: 'text-small text-muted', text: `Test Results: ${currentTask.testResult || 'Not reported yet'}` }),
              el('div', {
                className: 'text-small text-muted',
                text: `Review: ${currentTask.reviewDecision ? `${currentTask.reviewDecision}${currentTask.reviewSummary ? ` — ${currentTask.reviewSummary}` : ''}` : 'Not reviewed yet'}`
              }),
              (() => {
                const latestReport = (s.reports || []).find((r) => r.taskId === currentTask.id) || null;
                const reqChecks =
                  latestReport && latestReport.evidence && Array.isArray(latestReport.evidence.requirementChecks)
                    ? latestReport.evidence.requirementChecks
                    : [];
                const failedChecks = reqChecks.filter((c) => !c.passed);
                const corrections = Array.isArray(currentTask.requestedCorrections)
                  ? currentTask.requestedCorrections
                  : Array.isArray(currentTask.requested_corrections)
                    ? currentTask.requested_corrections
                    : [];
                if (failedChecks.length === 0 && corrections.length === 0) return null;
                const briefReqs = project.briefSpec?.requirements || [];
                const reqTextById = new Map(briefReqs.map((r) => [r.id, r.sourceText]));
                return el('div', { className: 'stack-sm mt-2' }, [
                  failedChecks.length > 0
                    ? el('div', {
                        className: 'text-small text-warning',
                        text: `Requirement Checks: ${reqChecks.length - failedChecks.length} passed · ${failedChecks.length} failed/unverified`
                      })
                    : null,
                  failedChecks.length > 0
                    ? el(
                        'ul',
                        {},
                        failedChecks.slice(0, 6).map((c) =>
                          el('li', {
                            className: 'text-small text-muted',
                            text: `[${c.requirementId}]${reqTextById.has(c.requirementId) ? ` ${reqTextById.get(c.requirementId)}` : ''} — ${c.diagnostics || 'Verification failed.'}`
                          })
                        )
                      )
                    : null,
                  corrections.length > 0
                    ? el('div', {
                        className: 'text-small text-muted',
                        text: `Requested Corrections: ${corrections.slice(0, 4).join(' | ')}`
                      })
                    : null
                ]);
              })()
            ])
          : el('p', {
              className: 'text-muted',
              text: 'No tasks queued yet. Click Start or Resume to run Codex planning and Antigravity execution.'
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
      staleBanner(s.syncStatus),
      phaseNotice,
      kpis,
      controlsBar,
      pipelineCard,
      aiActivityGrid,
      bottomGrid
    ]);
  };
})(window);

