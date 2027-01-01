(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  function openSetupModal(provider) {
    const { el, closeModal, toast } = DevBridge.UI;
    const info = DevBridge.ConnectionService.getSetupInfo(provider);
    DevBridge.UI.openModal({
      title: info.title,
      body: [
        el('div', { className: 'alert alert-info' }, [el('div', { text: info.summary })]),
        el(
          'ol',
          {},
          info.steps.map((step) => el('li', { text: step }))
        ),
        info.command
          ? el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Sign-In Command (Optional)' }),
              el('div', { className: 'meta-value mono text-small', text: info.command })
            ])
          : null
      ],
      footerButtons: [
        info.command
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline',
                onClick: async () => {
                  if (global.navigator && global.navigator.clipboard) {
                    await global.navigator.clipboard.writeText(info.command).catch(() => {});
                    toast('Command copied.');
                  }
                }
              },
              'Copy Command'
            )
          : null,
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary',
            onClick: async () => {
              closeModal();
              const res = await DevBridge.ConnectionService.reconnect(provider);
              toast(res.message);
            }
          },
          'Check Again'
        ),
        el('button', { type: 'button', className: 'btn btn-ghost', onClick: closeModal }, 'Close')
      ]
    });
  }

  function renderChecksSummary(checks) {
    const { el } = DevBridge.UI;
    if (!checks || typeof checks !== 'object') return null;
    const labels = [
      ['codexInstalled', 'Codex App'],
      ['codexAuthenticated', 'Account Login'],
      ['mcpInstalled', 'MCP Tools'],
      ['mcpReachable', 'Ready Check'],
      ['ideDetected', 'Antigravity IDE'],
      ['cliInstalled', 'CLI Tool']
    ];
    const items = labels
      .filter(([k]) => k in checks)
      .map(([k, label]) =>
        el('span', {
          className: `badge ${checks[k] ? 'badge-success' : 'badge-error'}`,
          text: `${label}: ${checks[k] ? 'OK' : 'Missing'}`
        })
      );
    return items.length ? el('div', { className: 'row' }, items) : null;
  }

  function renderSystemAttentionBanner() {
    const { el, banner, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const sys =
      DevBridge.ConnectionService && typeof DevBridge.ConnectionService.getDisplayState === 'function'
        ? DevBridge.ConnectionService.getDisplayState(s, 'bridge')
        : null;
    if (!sys || sys.status === 'Connected' || sys.status === 'Unknown' || sys.status === 'Checking') {
      return null;
    }
    const isSetup = sys.status === 'Setup Required';
    const message = isSetup
      ? 'DevBridge setup is incomplete. Select Repair Setup to continue.'
      : 'DevBridge is reconnecting automatically.';
    return banner(
      'warning',
      isSetup ? 'Setup Required' : 'Reconnecting',
      message,
      el('div', { className: 'row' }, [
        isSetup
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn-primary btn-sm',
                onClick: () => openSetupModal('chatgpt')
              },
              'Repair Setup'
            )
          : null,
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline btn-sm',
            onClick: async () => {
              if (DevBridge.NativeMessagingService) {
                await DevBridge.NativeMessagingService.reconnect().catch(() => {});
              }
              const res = await DevBridge.ConnectionService.refreshAllConnections();
              toast(res.message, res.ok ? 'success' : 'error');
            }
          },
          'Check Again'
        )
      ]),
      sys.technicalDetails || ''
    );
  }

  /**
   * Simplified Connections view: shows ONLY the two AI provider cards
   * (ChatGPT / Codex and Google Antigravity). The unified backend operates
   * automatically via Microsoft Edge Native Messaging.
   */
  DevBridge.Pages.Connections = function renderConnections() {
    const { el, statusBadge, formatDate, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const getDisplay = (key) =>
      DevBridge.ConnectionService && typeof DevBridge.ConnectionService.getDisplayState === 'function'
        ? DevBridge.ConnectionService.getDisplayState(s, key)
        : (s.connections && s.connections[key]) || { status: 'Unknown', version: 'Not checked yet', error: 'Not checked yet.' };

    const cards = [
      {
        key: 'chatgpt',
        title: 'ChatGPT / Codex',
        role: 'Planning & Quality Review',
        guide: 'Connects to your OpenAI Codex CLI login for project planning and final review.',
        connectLabel: 'Connect ChatGPT',
        conn: getDisplay('chatgpt')
      },
      {
        key: 'antigravity',
        title: 'Google Antigravity',
        role: 'Coding, Testing & Local Development',
        guide: 'Connects to Google Antigravity IDE for implementation and automated testing.',
        connectLabel: 'Connect Antigravity',
        conn: getDisplay('antigravity')
      }
    ];

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Connections' }),
          el('p', {
            className: 'page-description',
            text: 'Manage your ChatGPT / Codex and Google Antigravity connections. DevBridge connects automatically in the background.'
          })
        ]),
        DevBridge.ConnectionService && typeof DevBridge.ConnectionService.refreshAllConnections === 'function'
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline btn-sm',
                onClick: async () => {
                  const res = await DevBridge.ConnectionService.refreshAllConnections();
                  toast(res.message, res.ok ? 'success' : 'error');
                }
              },
              'Check Again'
            )
          : null
      ]),
      renderSystemAttentionBanner(),
      el(
        'div',
        { className: 'grid grid-2' },
        cards.map((item) => {
          const isConnected = item.conn.status === 'Connected' && !item.conn.manuallyDisconnected;
          return el('section', { className: 'card stack' }, [
            el('div', { className: 'row-between' }, [
              el('div', {}, [
                el('h2', { className: 'card-title', text: item.title }),
                el('div', { className: 'card-subtitle', text: item.role })
              ]),
              statusBadge(item.conn.displayStatus || item.conn.status)
            ]),
            el('p', { className: 'text-muted', text: item.guide }),
            renderChecksSummary(item.conn.checks),
            el('div', { className: 'meta-list' }, [
              el('div', { className: 'meta-item' }, [
                el('div', { className: 'meta-label', text: 'Last Verified' }),
                el('div', { className: 'meta-value', text: formatDate(item.conn.lastVerified) })
              ]),
              el('div', { className: 'meta-item' }, [
                el('div', { className: 'meta-label', text: 'Status Detail' }),
                el('div', { className: 'meta-value', text: item.conn.version || 'Not checked yet' })
              ])
            ]),
            item.conn.error
              ? DevBridge.UI.banner('warning', 'Connection Notice', item.conn.error, null, item.conn.technicalDetails)
              : null,
            el('div', { className: 'row' }, [
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-primary btn-sm',
                  onClick: async () => {
                    const res = await DevBridge.ConnectionService.reconnect(item.key);
                    toast(res.message);
                  }
                },
                isConnected ? 'Reconnect' : item.connectLabel
              ),
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-outline btn-sm',
                  onClick: async () => {
                    const res = await DevBridge.ConnectionService.testConnection(item.key);
                    toast(res.message);
                  }
                },
                'Test Connection'
              ),
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-secondary btn-sm',
                  onClick: () => openSetupModal(item.key)
                },
                'Technical Details'
              ),
              isConnected
                ? el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-ghost btn-sm',
                      onClick: async () => {
                        await DevBridge.ConnectionService.disconnect(item.key);
                        toast(`${item.title} disconnected.`);
                      }
                    },
                    'Disconnect'
                  )
                : null
            ])
          ]);
        })
      ),
      (function renderLocalCodexCard() {
        const svc = DevBridge.LocalCodexService;
        if (!svc) return null;
        const probeState = global.__dbLocalCodexProbe || null;
        const badgeFor = (val, labelOk, labelFail) => {
          if (val === true) return el('span', { className: 'badge badge-success', text: labelOk });
          if (val === false) return el('span', { className: 'badge badge-error', text: labelFail });
          return el('span', { className: 'badge badge-neutral', text: 'Not checked' });
        };
        return el('section', { className: 'card db-mt-5', id: 'card-local-codex-connections' }, [
          el('div', { className: 'card-header' }, [
            el('div', {}, [
              el('h2', { className: 'card-title', text: 'Automatic Codex (Local · com.devbridge.custom_v1)' }),
              el('p', { className: 'card-subtitle', text: 'Uses your existing ChatGPT CLI login and Windows AppContainer. Antigravity is not required.' })
            ]),
            el(
              'button',
              {
                type: 'button',
                id: 'btn-probe-local-codex',
                className: 'btn btn-primary btn-sm',
                onClick: async () => {
                  toast('Checking Automatic Codex backend...');
                  const res = await svc.probeConnections();
                  global.__dbLocalCodexProbe = res;
                  toast(res.message, res.ok ? 'success' : 'warning');
                  DevBridge.Router.rerender();
                }
              },
              'Test Automatic Codex'
            )
          ]),
          el('div', { className: 'row db-gap-3 db-wrap db-my-3' }, [
            el('span', { className: 'text-small text-muted', text: 'ChatGPT / Codex CLI:' }),
            badgeFor(probeState && probeState.codexReady, 'Ready', 'Unavailable'),
            el('span', { className: 'text-small text-muted', text: 'Native Host (custom_v1):' }),
            badgeFor(probeState && probeState.hostConnected, 'Connected', 'Disconnected'),
            el('span', { className: 'text-small text-muted', text: 'Windows Sandbox:' }),
            badgeFor(probeState && probeState.sandboxReady, 'Available', 'Unavailable'),
            el('span', { className: 'badge badge-neutral', text: 'Antigravity: Not Required' })
          ]),
          probeState && probeState.message
            ? el('p', { className: 'text-small text-muted', text: probeState.message })
            : el('p', { className: 'text-small text-muted', text: 'Click Test Automatic Codex to verify the real com.devbridge.custom_v1 status without generating code.' })
        ]);
      })(),
      (function renderHybridReadinessCard() {
        const hyb = DevBridge.HybridExecutionService;
        if (!hyb) return null;
        const live = global.__dbHybridProbe || null;
        const r = live && live.antigravity ? live : hyb.evaluateHybridReadiness({});
        const ag = r.antigravity || {};
        const runHybridProbe = async (inspectInit, label) => {
          toast(`${label}...`);
          const res = typeof hyb.probeHybridReadiness === 'function'
            ? await hyb.probeHybridReadiness({ inspectInit })
            : hyb.evaluateHybridReadiness({});
          global.__dbHybridProbe = { ...res, checkedAt: new Date().toISOString() };
          toast(
            res.ready
              ? 'Mode 2 Automatic Hybrid is ready.'
              : `Mode 2 blocked (${res.blockingCode || 'HYBRID_NOT_READY'}). Assisted /devbridge-run remains available.`,
            res.ready ? 'success' : 'warning'
          );
          DevBridge.Router.rerender();
        };
        return el('section', { className: 'card db-mt-5', id: 'card-hybrid-readiness' }, [
          el('div', { className: 'card-header' }, [
            el('div', {}, [
              el('h2', { className: 'card-title', text: 'Mode 2 — Automatic Hybrid (Codex + Antigravity CLI)' }),
              el('p', { className: 'card-subtitle', text: 'Codex plans & reviews. Antigravity codes & corrects. DevBridge verifies in AppContainer.' })
            ]),
            el('div', { className: 'row db-gap-2 db-wrap' }, [
              el('button', {
                type: 'button', id: 'btn-test-antigravity-caps', className: 'btn btn-outline btn-sm',
                onClick: () => runHybridProbe(false, 'Checking Antigravity CLI version and OAuth')
              }, 'Test Antigravity Connection'),
              el('button', {
                type: 'button', id: 'btn-test-hybrid-readiness', className: 'btn btn-secondary btn-sm',
                onClick: () => runHybridProbe(true, 'Running non-generative Mode 2 readiness probe')
              }, 'Test Mode 2 Readiness')
            ])
          ]),
          el('div', { className: 'row db-gap-3 db-wrap db-my-3' }, (function () {
            const assisted = typeof hyb.evaluateAssistedReadiness === 'function' && live
              ? hyb.evaluateAssistedReadiness(live)
              : null;
            const ss = live && live.sharedStore ? live.sharedStore : null;
            return [
              el('span', { className: ag.installed ? 'badge badge-success' : 'badge badge-error', text: `CLI: agy.exe ${ag.version || 'missing'}` }),
              el('span', { className: ag.authenticated ? 'badge badge-success' : 'badge badge-warning', text: `Auth: ${ag.authenticated ? (ag.authMethod || 'Google OAuth') : 'Required'}` }),
              el('span', { className: ss && ss.sharedStoreMatched ? 'badge badge-success' : 'badge badge-warning', text: ss ? (ss.sharedStoreMatched ? 'Shared Store: Matched' : 'Shared Store: Mismatch') : 'Shared Store: Unchecked' }),
              el('span', { className: ss && ss.workspaceMatched ? 'badge badge-success' : 'badge badge-warning', text: ss ? (ss.workspaceMatched ? 'Proposal Workspace: Matched' : 'Proposal Workspace: Mismatch') : 'Proposal Workspace: Unchecked' }),
              el('span', { className: ss && ss.sandboxMatched ? 'badge badge-success' : 'badge badge-warning', text: ss ? (ss.sandboxMatched ? 'Sandbox Executable: Verified' : 'Sandbox Executable: Missing') : 'Sandbox Executable: Unchecked' }),
              el('span', { className: assisted && assisted.mcpConnected ? 'badge badge-success' : 'badge badge-neutral', text: assisted ? (assisted.mcpConnected ? 'MCP Server: Connected' : 'MCP Server: Disconnected') : 'MCP Server: Unchecked' }),
              el('span', { className: assisted && assisted.ready ? 'badge badge-success' : 'badge badge-primary', text: assisted && assisted.ready ? 'Assisted Development: Ready' : 'Assisted Development: Check Readiness' }),
              el('span', { className: r.ready ? 'badge badge-success' : 'badge badge-error', text: r.ready ? 'Automatic Coding: Ready' : 'Automatic Coding: Blocked' }),
              el('span', { className: 'badge badge-neutral', text: `Tools advertised: ${ag.advertisedToolCount ?? 'Unknown'}` })
            ];
          })()),
          el('p', { className: 'text-small text-muted', text: ag.blockingReason || 'Run Test Mode 2 Readiness to verify live CLI capabilities.' })
        ]);
      })(),
      (function renderGatewayCard() {
        const gw = DevBridge.GatewayExecutionService;
        if (!gw) return null;
        const probe = global.__dbGatewayProbe || null;
        const runProbe = async (label) => {
          toast(`${label}...`);
          const res = await gw.probeGatewayHealth();
          global.__dbGatewayProbe = { ...res, checkedAt: new Date().toISOString() };
          toast(res.reason, res.ready ? 'success' : 'warning');
          DevBridge.Router.rerender();
        };
        return el('section', { className: 'card db-mt-5', id: 'card-alpha-x-gateway' }, [
          el('div', { className: 'card-header' }, [
            el('div', {}, [
              el('h2', { className: 'card-title', text: 'Mode 3 — Alpha X AI Gateway (127.0.0.1:4000)' }),
              el('p', { className: 'card-subtitle', text: 'Free-only routing via existing DPAPI-protected Alpha X AI Gateway. Zero API keys exposed to the extension.' })
            ]),
            el('div', { className: 'row db-gap-2 db-wrap' }, [
              el('button', { type: 'button', id: 'btn-test-gateway', className: 'btn btn-primary btn-sm', onClick: () => void runProbe('Checking Alpha X Gateway') }, 'Test Gateway Connection'),
              el('button', { type: 'button', id: 'btn-refresh-gateway', className: 'btn btn-outline btn-sm', onClick: () => void runProbe('Refreshing provider status') }, 'Refresh Provider Status'),
              el('button', { type: 'button', id: 'btn-test-mode3', className: 'btn btn-secondary btn-sm', onClick: () => void runProbe('Checking Mode 3 readiness') }, 'Test Mode 3 Readiness')
            ])
          ]),
          el('div', { className: 'row db-gap-3 db-wrap db-my-3' }, [
            el('span', { className: `badge ${probe && probe.ready ? 'badge-success' : 'badge-warning'}`, text: probe ? `Status: ${probe.status}` : 'Status: Not checked' }),
            el('span', { className: `badge ${probe && probe.authenticated ? 'badge-success' : 'badge-neutral'}`, text: probe ? `Auth: ${probe.authenticated ? 'Verified' : 'Unverified'}` : 'Auth: Not checked' }),
            el('span', { className: `badge ${probe && probe.nativeHostConnected ? 'badge-success' : 'badge-neutral'}`, text: probe ? `Native Host: ${probe.nativeHostConnected ? 'Connected' : 'Unavailable'}` : 'Native Host: Not checked' }),
            el('span', { className: 'badge badge-success', text: 'FREE_ONLY=true' }),
            el('span', { className: 'badge badge-neutral', text: `Providers: ${probe && probe.activeProviders ? probe.activeProviders.length : 0}${probe && probe.configuredProviderCount ? `/${probe.configuredProviderCount}` : ''}` }),
            el('span', { className: 'badge badge-neutral', text: `Registered: ${probe ? probe.registeredModels || 0 : 0}` }),
            el('span', { className: 'badge badge-neutral', text: `Eligible Free: ${probe ? probe.eligibleModels || 0 : 0}` }),
            el('span', { className: 'badge badge-neutral', text: `Quota: ${probe ? probe.quotaStatus || 'UNKNOWN' : 'Not checked'}` }),
            (function () {
              const tp = probe && probe.timeoutProfile;
              const active = Boolean(tp && tp.supported && tp.authorized && tp.status === 'ACTIVE');
              return el('span', {
                className: `badge ${active ? 'badge-success' : 'badge-warning'}`,
                text: `Timeout Profile: ${active ? 'Active' : 'Inactive'}`
              });
            })(),
            (function () {
              const tp = probe && probe.timeoutProfile;
              const authOk = Boolean(tp && tp.authorized);
              return el('span', {
                className: `badge ${authOk ? 'badge-success' : 'badge-warning'}`,
                text: `Profile Authorization: ${authOk ? 'Verified' : 'Required'}`
              });
            })(),
            el('span', {
              className: 'badge badge-neutral',
              text: `Max Generation Timeout: ${probe && probe.timeoutProfile && probe.timeoutProfile.javascriptTimeoutSeconds ? `${probe.timeoutProfile.javascriptTimeoutSeconds}s` : '—'}`
            }),
            el('span', {
              className: `badge ${probe && probe.ready && probe.timeoutProfile && probe.timeoutProfile.status === 'ACTIVE' ? 'badge-success' : 'badge-neutral'}`,
              text: `File-by-file Development: ${probe && probe.ready && probe.timeoutProfile && probe.timeoutProfile.status === 'ACTIVE' ? 'Available' : 'Unavailable'}`
            })
          ]),
          el('p', {
            className: 'text-small text-muted',
            text: probe
              ? `${probe.reason} (Last check: ${new Date(probe.checkedAt).toLocaleTimeString()})`
              : 'Click Test Gateway Connection to probe http://127.0.0.1:4000/health without generating code. To start Alpha X Gateway, run .\\scripts\\start_gateway.ps1 inside alpha-x-ai-gateway.'
          })
        ]);
      })(),
      (function () {
        const fsState = DevBridge.Pages._fullstackReadiness || null;
        const fsChecking = Boolean(DevBridge.Pages._fullstackChecking);
        const att = fsState && fsState.attestation ? fsState.attestation : null;
        const caps = fsState && fsState.capabilities ? fsState.capabilities : null;
        const overall = fsState ? (fsState.ok ? 'READY' : (fsState.status || 'BLOCKED')) : 'NOT_CHECKED';
        const badgeCls = (ok) => `badge ${ok === true ? 'badge-success' : ok === false ? 'badge-warning' : 'badge-neutral'}`;
        const runtimeLabel = (att && att.runtimeIdentity) || (caps && caps.runtimeVersion) || 'not checked';
        return el('section', { className: 'card db-mt-4', 'aria-label': 'Full-Stack Runtime Readiness' }, [
          el('div', { className: 'row db-justify-between db-align-center db-wrap db-gap-2' }, [
            el('div', {}, [
              el('h2', { className: 'card-title', text: 'Full-Stack Runtime Readiness' }),
              el('p', {
                className: 'text-small text-muted',
                text: 'Verify local backend execution, SQLite database, secure application isolation and integrated browser testing before building a full-stack project.'
              })
            ]),
            el('button', {
              type: 'button',
              id: 'btn-test-fullstack-readiness',
              className: 'btn btn-secondary',
              disabled: fsChecking,
              onClick: () => {
                if (DevBridge.Pages._fullstackChecking) return;
                DevBridge.Pages._fullstackChecking = true;
                DevBridge.Router.rerender();
                const done = (payload) => {
                  DevBridge.Pages._fullstackChecking = false;
                  DevBridge.Pages._fullstackReadiness = payload;
                  DevBridge.Router.rerender();
                };
                try {
                  const port = chrome.runtime.connectNative('com.devbridge.custom_v1');
                  let settled = false;
                  const timer = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    try { port.disconnect(); } catch {}
                    done({ ok: false, status: 'TIMEOUT', safeMessage: 'Full-stack readiness check timed out.' });
                  }, 20000);
                  port.onMessage.addListener((msg) => {
                    if (msg && msg.type === 'fullstack_readiness' && !settled) {
                      settled = true;
                      clearTimeout(timer);
                      try { port.disconnect(); } catch {}
                      done(msg);
                    }
                  });
                  port.onDisconnect.addListener(() => {
                    if (!settled) {
                      settled = true;
                      clearTimeout(timer);
                      done({ ok: false, status: 'UNAVAILABLE', safeMessage: 'Native host com.devbridge.custom_v1 disconnected.' });
                    }
                  });
                  port.postMessage({ action: 'fullstack_readiness' });
                } catch {
                  done({ ok: false, status: 'UNAVAILABLE', safeMessage: 'Could not connect to com.devbridge.custom_v1.' });
                }
              }
            }, fsChecking ? 'Checking…' : 'Test Full-Stack Readiness')
          ]),
          el('div', { className: 'row db-gap-3 db-wrap db-my-3' }, [
            el('span', { className: badgeCls(fsState ? fsState.ok : null), text: `Overall: ${overall}` }),
            el('span', { className: badgeCls(att ? att.sandboxBinaryPresent : null), text: `AppContainer: ${att ? (att.sandboxBinaryPresent ? 'AVAILABLE' : 'UNAVAILABLE') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(att ? att.filesystemPolicyVerified : null), text: `Filesystem Isolation: ${att ? (att.filesystemPolicyVerified ? 'VERIFIED' : 'BLOCKED') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(att ? att.databaseDirectoryVerified : null), text: `SQLite Persistence: ${att ? (att.databaseDirectoryVerified ? 'VERIFIED' : 'BLOCKED') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(att ? att.networkPolicyVerified : null), text: `Network Containment: ${att ? (att.networkPolicyVerified ? 'VERIFIED' : 'BLOCKED') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(att ? att.credentialIsolationVerified : null), text: `Credential Isolation: ${att ? (att.credentialIsolationVerified ? 'VERIFIED' : 'BLOCKED') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(att ? att.childProcessPolicyVerified : null), text: `Child-Process Policy: ${att ? (att.childProcessPolicyVerified ? 'VERIFIED' : 'BLOCKED') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(att ? att.cleanupVerified : null), text: `Cleanup: ${att ? (att.cleanupVerified ? 'VERIFIED' : 'BLOCKED') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.architecturePlannerReady : null), text: `Architecture Planner: ${caps ? (caps.architecturePlannerReady ? 'READY' : 'UNAVAILABLE') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.planningAdapterAvailable : null), text: `Codex Planning Adapter: ${caps ? (caps.planningAdapterAvailable ? 'AVAILABLE' : 'MISSING') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.groupedGenerationAvailable : null), text: `Grouped Generation: ${caps ? (caps.groupedGenerationAvailable ? 'AVAILABLE' : 'MISSING') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.secureBackendRuntimeAvailable : null), text: `Secure Backend Runtime: ${caps ? (caps.secureBackendRuntimeAvailable ? 'VERIFIED' : 'BLOCKED') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.sqliteEngineAvailable : null), text: `SQLite Engine: ${caps ? (caps.sqliteEngineAvailable ? 'VERIFIED' : 'BLOCKED') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.apiVerificationAvailable : null), text: `API Verification: ${caps ? (caps.apiVerificationAvailable ? 'AVAILABLE' : 'MISSING') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.browserVerificationAvailable : null), text: `Browser Verification: ${caps ? (caps.browserVerificationAvailable ? 'AVAILABLE' : 'MISSING') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.correctionAdapterAvailable : null), text: `Correction Engine: ${caps ? (caps.correctionAdapterAvailable ? 'AVAILABLE' : 'MISSING') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.reviewAdapterAvailable : null), text: `Independent Review: ${caps ? (caps.reviewAdapterAvailable ? 'AVAILABLE' : 'MISSING') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.deliveryAdapterAvailable : null), text: `Atomic Delivery: ${caps ? (caps.deliveryAdapterAvailable ? 'AVAILABLE' : 'MISSING') : 'NOT_CHECKED'}` }),
            el('span', { className: badgeCls(caps ? caps.productionAdaptersConfigured : null), text: `Mode 1 Full-Stack Integration: ${caps ? (caps.productionAdaptersConfigured ? 'READY' : 'BLOCKED') : 'NOT_CHECKED'}` })
          ]),
          el('p', {
            className: 'text-small text-muted',
            text: fsState
              ? `${att ? `Runtime: ${runtimeLabel} · Level: ${att.enforcementLevel}` : fsState.safeMessage || fsState.status}${caps && caps.reviewEngineVersion ? ` · Review Engine: ${caps.reviewEngineVersion}` : ''}${caps ? ` · Live Pilot: ${caps.livePilotVerified ? 'VERIFIED' : 'NOT_YET_RUN'}` : ''}${att && att.verifiedAt ? ` · Checked: ${new Date(att.verifiedAt).toLocaleTimeString()}` : ''}`
              : 'Click Test Full-Stack Readiness to run a non-generative Windows AppContainer canary and adapter capability check (0 Codex requests, 0 Gateway calls, 0 credits).'
          })
        ]);
      })()
    ]);
  };
})(window);
