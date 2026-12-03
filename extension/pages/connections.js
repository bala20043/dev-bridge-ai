(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  function openSetupGuideModal(provider) {
    const { el, closeModal } = DevBridge.UI;
    const isChatGPT = provider === 'chatgpt';
    DevBridge.UI.openModal({
      title: isChatGPT ? 'Connect ChatGPT (Phase 1 Guide)' : 'Connect Google Antigravity (Phase 1 Guide)',
      body: [
        el('div', { className: 'alert alert-info' }, [
          el('div', {
            text: 'DevBridge AI will provide two dedicated MCP integration packages in Phase 2. No MCP server or external plugin is installed in Phase 1.'
          })
        ]),
        el('ol', {}, [
          el('li', {
            text: isChatGPT
              ? 'Open ChatGPT Connectors / Apps once the official DevBridge ChatGPT MCP package is released in Phase 2.'
              : 'Install the official DevBridge Antigravity MCP connector in Google Antigravity during Phase 2.'
          }),
          el('li', {
            text: isChatGPT
              ? 'Authorize ChatGPT to share project plans and review checklists with DevBridge.'
              : 'Authorize your project folder inside Antigravity so Antigravity can edit files, run tests, and manage project databases (including Supabase via its built-in integration).'
          }),
          el('li', {
            text: 'Return here and click Test Connection to verify the live bridge.'
          })
        ])
      ],
      footerButtons: [
        el('button', { type: 'button', className: 'btn btn-primary', onClick: closeModal }, 'Got It')
      ]
    });
  }

  DevBridge.Pages.Connections = function renderConnections() {
    const { el, banner, statusBadge, formatDate, toast } = DevBridge.UI;
    const s = DevBridge.State.get();

    const cards = [
      {
        key: 'chatgpt',
        title: 'ChatGPT',
        role: 'Planning & Quality Review',
        guide: 'ChatGPT helps turn your plain-language idea into clear tasks and reviews completed test evidence before delivery.',
        conn: s.connections.chatgpt,
        showVersion: false
      },
      {
        key: 'antigravity',
        title: 'Google Antigravity',
        role: 'Coding, Testing & Project Database',
        guide: 'Antigravity writes project files, runs real tests, and manages project databases (including Supabase through Antigravity’s supported integration — no custom Supabase MCP is built by DevBridge).',
        conn: s.connections.antigravity,
        showVersion: true
      }
    ];

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Connections' }),
          el('p', { className: 'page-description', text: 'Manage your links to ChatGPT and Google Antigravity.' })
        ])
      ]),

      banner(
        'info',
        'How ChatGPT and Antigravity work together',
        'ChatGPT handles planning and reviewing, while Google Antigravity handles coding, testing, and project database setup. Both integrations connect via two Phase 2 MCP packages and start as Not Connected in Phase 1.'
      ),

      el(
        'div',
        { className: 'grid grid-2' },
        cards.map((item) =>
          el('section', { className: 'card stack' }, [
            el('div', { className: 'row-between' }, [
              el('div', {}, [
                el('h2', { className: 'card-title', text: item.title }),
                el('div', { className: 'card-subtitle', text: item.role })
              ]),
              statusBadge(item.conn.status)
            ]),
            el('p', { className: 'text-muted', text: item.guide }),
            el('div', { className: 'meta-list' }, [
              el('div', { className: 'meta-item' }, [
                el('div', { className: 'meta-label', text: 'Last Verified' }),
                el('div', { className: 'meta-value', text: formatDate(item.conn.lastVerified) })
              ]),
              item.showVersion
                ? el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Version Information' }),
                    el('div', { className: 'meta-value', text: item.conn.version || 'Not detected' })
                  ])
                : el('div', { className: 'meta-item' }, [
                    el('div', { className: 'meta-label', text: 'Connector Package' }),
                    el('div', { className: 'meta-value', text: 'Phase 2 MCP Bridge' })
                  ])
            ]),
            item.conn.error
              ? el('div', { className: `alert ${item.conn.previewConnected ? 'alert-warning' : 'alert-info'}` }, [
                  el('div', { text: item.conn.error })
                ])
              : null,
            el('div', { className: 'row' }, [
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-primary btn-sm',
                  onClick: () => openSetupGuideModal(item.key)
                },
                `Connect ${item.title === 'Google Antigravity' ? 'Antigravity' : 'ChatGPT'}`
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
                  onClick: async () => {
                    await DevBridge.ConnectionService.togglePreviewState(item.key);
                    toast(`Toggled ${item.title} UI preview badge.`);
                  }
                },
                item.conn.previewConnected ? 'Exit Demo Connected UI' : 'Preview Connected UI'
              ),
              item.conn.previewConnected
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
          ])
        )
      )
    ]);
  };
})(window);

