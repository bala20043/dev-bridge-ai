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
              const res = await DevBridge.ConnectionService.testConnection(provider);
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

    const cards = [
      {
        key: 'chatgpt',
        title: 'ChatGPT / Codex',
        role: 'Planning & Quality Review (MCP v0.2.2)',
        guide: 'Verifies OpenAI Codex CLI subscription login and the devbridge_chatgpt MCP server.',
        conn: s.connections.chatgpt
      },
      {
        key: 'antigravity',
        title: 'Google Antigravity',
        role: 'Coding, Testing & Local Execution (MCP v0.2.2)',
        guide: 'Verifies Antigravity MCP stdio ping, IDE installation, and authorized project folders.',
        conn: s.connections.antigravity
      }
    ];

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Connections' }),
          el('p', {
            className: 'page-description',
            text: 'Independently verify Codex CLI authentication, MCP v0.2.2 availability, Antigravity IDE connectivity, and loopback bridge health.'
          })
        ])
      ]),

      el(
        'div',
        { className: 'grid grid-2' },
        cards.map((item) => {
          const isConnected = item.conn.status === 'Connected';
          return el('section', { className: 'card stack' }, [
            el('div', { className: 'row-between' }, [
              el('div', {}, [
                el('h2', { className: 'card-title', text: item.title }),
                el('div', { className: 'card-subtitle', text: item.role })
              ]),
              statusBadge(item.conn.status)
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
              ? el('div', { className: 'alert alert-warning' }, [
                  el('div', { text: item.conn.error })
                ])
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
