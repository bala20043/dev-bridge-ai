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
      ['codexAuthenticated', 'ChatGPT Connected'],
      ['cliInstalled', 'Google Antigravity Connected'],
      ['mcpReachable', 'MCP Connected'],
      ['secureWorkerInstalled', 'Secure Worker Installed'],
      ['workerAuthVerified', 'Worker Authentication Verified'],
      ['personalFilesProtected', 'Personal Files Protected'],
      ['credentialProtectionVerified', 'Credential Protection Verified'],
      ['sandboxAvailable', 'Windows Sandbox Available'],
      ['automaticExecutionReady', 'Automatic Execution Ready']
    ];
    const items = labels
      .filter(([k]) => k in checks)
      .map(([k, label]) =>
        el('span', {
          className: `badge ${checks[k] ? 'badge-success' : 'badge-error'}`,
          text: `${label}: ${checks[k] ? 'OK' : 'Pending'}`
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
      )
    ]);
  };
})(window);
