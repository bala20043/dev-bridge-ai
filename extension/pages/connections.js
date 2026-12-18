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
        el('div', { className: 'meta-item' }, [
          el('div', { className: 'meta-label', text: 'Local Bridge Startup Command' }),
          el('div', { className: 'meta-value mono text-small', text: info.command })
        ])
      ],
      footerButtons: [
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline',
            onClick: async () => {
              if (global.navigator && global.navigator.clipboard) {
                await global.navigator.clipboard.writeText(info.command).catch(() => {});
                toast('Bridge command copied.');
              }
            }
          },
          'Copy Command'
        ),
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
          'Verify Now'
        ),
        el('button', { type: 'button', className: 'btn btn-ghost', onClick: closeModal }, 'Close')
      ]
    });
  }

  function renderChecksSummary(checks) {
    const { el } = DevBridge.UI;
    if (!checks || typeof checks !== 'object') return null;
    const labels = [
      ['bridgeHealthy', 'Bridge'],
      ['codexInstalled', 'Codex CLI'],
      ['codexAuthenticated', 'Codex Auth'],
      ['mcpInstalled', 'MCP v0.2.2'],
      ['mcpReachable', 'MCP Ping'],
      ['ideDetected', 'Antigravity IDE']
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

  DevBridge.Pages.Connections = function renderConnections() {
    const { el, statusBadge, formatDate, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const getDisplay = (key) =>
      DevBridge.ConnectionService && typeof DevBridge.ConnectionService.getDisplayState === 'function'
        ? DevBridge.ConnectionService.getDisplayState(s, key)
        : (s.connections && s.connections[key]) || { status: 'Unknown', version: 'Not checked yet', error: 'Not checked yet.' };

    const bridgeConn = getDisplay('bridge');
    const cards = [
      {
        key: 'chatgpt',
        title: 'ChatGPT / Codex',
        role: 'Planning & Quality Review (MCP v0.2.2)',
        guide: 'Verifies OpenAI Codex CLI subscription login and the devbridge_chatgpt MCP server.',
        conn: getDisplay('chatgpt')
      },
      {
        key: 'antigravity',
        title: 'Google Antigravity',
        role: 'Coding, Testing & Local Execution (MCP v0.2.2)',
        guide: 'Verifies Antigravity MCP stdio ping, IDE installation, and authorized project folders.',
        conn: getDisplay('antigravity')
      }
    ];

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Connections' }),
          el('p', {
            className: 'page-description',
            text: 'Live status for your paired local bridge, OpenAI Codex CLI + MCP v0.2.2, and Google Antigravity IDE + MCP v0.2.2.'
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
              'Refresh All Connections'
            )
          : null
      ]),
      el('section', { className: 'card stack-sm' }, [
        el('div', { className: 'row-between' }, [
          el('div', {}, [
            el('h2', { className: 'card-title', text: 'Local Execution Bridge (127.0.0.1:43117)' }),
            el('div', {
              className: 'card-subtitle',
              text:
                bridgeConn.status === 'Connected'
                  ? 'Paired and reachable for the currently signed-in account.'
                  : bridgeConn.error || 'Run node phase2/dist/src/bridge/cli.js and click Refresh All Connections.'
            })
          ]),
          statusBadge(bridgeConn.displayStatus || bridgeConn.status)
        ])
      ]),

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
                el('div', { className: 'meta-label', text: 'Detected Version' }),
                el('div', { className: 'meta-value', text: item.conn.version || 'Not detected' })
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
                isConnected ? 'Reconnect' : `Connect ${item.key === 'chatgpt' ? 'ChatGPT' : 'Antigravity'}`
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
                'Setup Guide'
              ),
              isConnected || DevBridge.ConnectionService.getActivePairing()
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
