(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});
  DevBridgeAdmin.Pages = DevBridgeAdmin.Pages || {};

  let query = '';

  DevBridgeAdmin.Pages.Audit = function renderAudit() {
    const { el, badge, formatDate, downloadTextFile, toast } = DevBridgeAdmin.UI;
    const s = DevBridgeAdmin.DataService.getState();
    const filtered = s.auditLogs.filter((l) => {
      if (!query.trim()) return true;
      const hay = `${l.action} ${l.affectedAccount} ${l.adminIdentity} ${l.result}`.toLowerCase();
      return hay.includes(query.trim().toLowerCase());
    });

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Admin Audit History (Demo Preview)' }),
          el('p', { className: 'page-description', text: 'Demonstration only: immutable-style administrative action trail (Sample Data).' })
        ]),
        el('div', { className: 'row' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline',
              onClick: () => {
                downloadTextFile('admin-audit-sample.json', JSON.stringify(filtered, null, 2), 'application/json');
                toast('Exported sample audit log JSON.');
              }
            },
            'Export JSON Report'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline',
              onClick: () => {
                const header = 'ID,Action,AffectedAccount,AdminIdentity,Timestamp,PreviousValue,UpdatedValue,Result';
                const rows = filtered.map((l) =>
                  [l.id, l.action, l.affectedAccount, l.adminIdentity, l.timestamp, l.previousValue, l.updatedValue, l.result]
                    .map((v) => `"${String(v).replace(/"/g, '""')}"`)
                    .join(',')
                );
                downloadTextFile('admin-audit-sample.csv', [header, ...rows].join('\n'), 'text/csv');
                toast('Exported sample audit log CSV.');
              }
            },
            'Export CSV'
          )
        ])
      ]),

      el('div', { className: 'card' }, [
        el('input', {
          type: 'search',
          className: 'input filter-search',
          placeholder: 'Filter by action, account, or admin...',
          'aria-label': 'Filter audit history',
          value: query,
          onInput: (e) => {
            query = e.target.value;
            DevBridgeAdmin.App.rerender();
          }
        })
      ]),

      el('div', { className: 'table-wrap' }, [
        el('table', { className: 'table' }, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', { text: 'Action' }),
              el('th', { text: 'Affected Account' }),
              el('th', { text: 'Admin Identity' }),
              el('th', { text: 'Date & Time' }),
              el('th', { text: 'Previous Value' }),
              el('th', { text: 'Updated Value' }),
              el('th', { text: 'Result' })
            ])
          ]),
          el(
            'tbody',
            {},
            filtered.map((l) =>
              el('tr', {}, [
                el('td', { text: l.action }),
                el('td', { text: l.affectedAccount }),
                el('td', { className: 'text-small text-muted', text: l.adminIdentity }),
                el('td', { className: 'text-small', text: formatDate(l.timestamp) }),
                el('td', { className: 'text-small', text: l.previousValue }),
                el('td', { className: 'text-small', text: l.updatedValue }),
                el('td', {}, badge(l.result))
              ])
            )
          )
        ])
      ])
    ]);
  };
})(window);

