(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});
  DevBridgeAdmin.Pages = DevBridgeAdmin.Pages || {};

  DevBridgeAdmin.Pages.Plans = function renderPlans() {
    const { el, toast } = DevBridgeAdmin.UI;
    const cfg = Object.assign({}, DevBridgeAdmin.DataService.getState().plansConfig);

    const numField = (id, label, key) =>
      el('div', { className: 'form-field' }, [
        el('label', { className: 'form-label', for: id, text: label }),
        el('input', {
          id,
          type: 'number',
          className: 'input',
          value: String(cfg[key]),
          onInput: (e) => {
            cfg[key] = Number(e.target.value);
          }
        })
      ]);

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Plans & Token Limits' }),
          el('p', { className: 'page-description', text: 'Configure proposed Free and Premium allowances (Demo UI only).' })
        ])
      ]),

      el('div', { className: 'alert alert-info' }, [
        el('div', { text: 'Phase 1 Demo Defaults: Saving here updates the in-memory admin preview only. Real plan settings require server-side admin auth in Phase 2.' })
      ]),

      el(
        'form',
        {
          className: 'card stack',
          onSubmit: (e) => {
            e.preventDefault();
            DevBridgeAdmin.DataService.savePlansConfig(cfg);
            toast('Demo plan configuration updated and logged to Audit History.');
          }
        },
        [
          el('div', { className: 'grid grid-2' }, [
            numField('cfg-free-tokens', 'Free Token Allowance', 'freeTokens'),
            numField('cfg-free-projects', 'Free Lifetime Project Limit', 'freeLifetimeProjects'),
            numField('cfg-premium-price', 'Premium Monthly Price (INR)', 'premiumPriceInr'),
            numField('cfg-premium-tokens', 'Premium Monthly Tokens', 'premiumMonthlyTokens'),
            numField('cfg-premium-projects', 'Premium Monthly Project Allowance', 'premiumMonthlyProjects'),
            numField('cfg-free-concurrent', 'Free Concurrent Session Limit', 'freeConcurrentLimit'),
            numField('cfg-prem-concurrent', 'Premium Concurrent Session Limit', 'premiumConcurrentLimit'),
            numField('cfg-sub-days', 'Subscription Duration (Days)', 'subscriptionDays')
          ]),
          el('div', { className: 'row' }, [
            el('button', { type: 'submit', className: 'btn btn-primary' }, 'Save Plan Defaults (Demo)')
          ])
        ]
      )
    ]);
  };
})(window);

