(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  function openWorkspacePage(hash) {
    const target = `workspace.html${hash ? `#${hash}` : ''}`;
    if (typeof global.chrome !== 'undefined' && global.chrome.tabs && global.chrome.runtime) {
      const url = global.chrome.runtime.getURL(target);
      global.chrome.tabs.create({ url });
      global.close();
      return;
    }
    global.open(target, '_blank', 'noopener');
  }

  function applyBadge(el, text, variant) {
    el.textContent = text;
    el.className = `badge badge-${variant}`;
  }

  function renderPopup() {
    const s = DevBridge.State.get();
    const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;

    const planBadge = document.getElementById('popup-plan-badge');
    applyBadge(planBadge, planCfg.name, s.plan === 'premium' ? 'success' : 'warning');

    const authEl = document.getElementById('popup-auth-status');
    if (s.auth.status === 'signed_in') {
      applyBadge(authEl, 'Signed In', 'success');
    } else if (s.auth.status === 'preview') {
      applyBadge(authEl, 'Preview Mode', 'primary');
    } else {
      applyBadge(authEl, 'Not Signed In', 'neutral');
    }

    const getConnStatus = (key) => {
      if (DevBridge.ConnectionService && typeof DevBridge.ConnectionService.getDisplayState === 'function') {
        const d = DevBridge.ConnectionService.getDisplayState(s, key);
        return d.displayStatus || d.status || 'Unknown';
      }
      return (s.connections && s.connections[key] && s.connections[key].status) || 'Unknown';
    };

    const sysRow = document.getElementById('popup-system-alert-row');
    const sysEl = document.getElementById('popup-system-alert-status');
    if (sysRow && sysEl) {
      const st = getConnStatus('bridge');
      if (st === 'Setup Required' || st === 'Reconnecting') {
        sysRow.hidden = false;
        applyBadge(sysEl, st, DevBridge.Config.STATUS_BADGE_MAP[st] || 'warning');
      } else {
        sysRow.hidden = true;
      }
    }

    const cgEl = document.getElementById('popup-chatgpt-status');
    const cgSt = getConnStatus('chatgpt');
    applyBadge(
      cgEl,
      cgSt,
      DevBridge.Config.STATUS_BADGE_MAP[cgSt] || 'neutral'
    );

    const agEl = document.getElementById('popup-antigravity-status');
    const agSt = getConnStatus('antigravity');
    applyBadge(
      agEl,
      agSt,
      DevBridge.Config.STATUS_BADGE_MAP[agSt] || 'neutral'
    );

    const activeProject =
      s.projects.find((p) => p.id === s.activeProjectId) || s.projects[0] || null;
    const titleEl = document.getElementById('popup-project-title');
    const subEl = document.getElementById('popup-project-subtitle');
    const prjBadge = document.getElementById('popup-project-badge');
    const progressLabel = document.getElementById('popup-progress-label');
    const progressFill = document.getElementById('popup-progress-fill');
    const progressWrap = document.getElementById('popup-progress-bar-wrap');

    if (activeProject) {
      titleEl.textContent = activeProject.name;
      const hasMand = Number(activeProject.totalMandatory || 0) > 0;
      const reqSummary = hasMand
        ? ` · Reqs: ${Number(activeProject.verifiedMandatory || 0)}/${Number(activeProject.totalMandatory || 0)}`
        : '';
      subEl.textContent = `${activeProject.projectType} · Tasks: ${activeProject.completedTasks}/${activeProject.totalTasks}${reqSummary}`;
      applyBadge(prjBadge, activeProject.status, DevBridge.Config.STATUS_BADGE_MAP[activeProject.status] || 'primary');
      const pct = Math.max(
        0,
        Math.min(100, Number(hasMand ? activeProject.verificationProgress || 0 : activeProject.progress || 0))
      );
      const step = Math.round(pct / 5) * 5;
      progressLabel.textContent = `${pct}%`;
      progressFill.className = `progress-fill w-pct-${step}`;
      progressWrap.setAttribute('aria-valuenow', String(pct));
    } else {
      titleEl.textContent = 'No Active Project';
      subEl.textContent = 'Open the workspace to create your first project.';
      applyBadge(prjBadge, 'Idle', 'neutral');
      progressLabel.textContent = '0%';
      progressFill.className = 'progress-fill w-pct-0';
      progressWrap.setAttribute('aria-valuenow', '0');
    }

    const remaining =
      typeof s.tokens.remaining === 'number'
        ? Math.max(0, s.tokens.remaining)
        : Math.max(0, (s.tokens.allocated || 0) - (s.tokens.used || 0));
    document.getElementById('popup-tokens-remaining').textContent =
      DevBridge.UI.formatNumber(remaining);
    document.getElementById('popup-tokens-note').textContent =
      s.plan === 'premium' ? 'Monthly allowance' : 'DevBridge credits';
  }

  document.addEventListener('DOMContentLoaded', async () => {
    await DevBridge.State.init();
    if (DevBridge.ConnectionService && typeof DevBridge.ConnectionService.hydrateManualPreferences === 'function') {
      await DevBridge.ConnectionService.hydrateManualPreferences().catch(() => {});
    }
    if (typeof DevBridge.State.subscribe === 'function') {
      DevBridge.State.subscribe(() => renderPopup());
    }
    renderPopup();

    const s = DevBridge.State.get();
    if (
      s &&
      s.auth &&
      s.auth.status === 'signed_in' &&
      DevBridge.ConnectionService &&
      typeof DevBridge.ConnectionService.refreshAllConnections === 'function'
    ) {
      void DevBridge.ConnectionService.refreshAllConnections()
        .then(() => renderPopup())
        .catch(() => {});
    }

    document.getElementById('btn-open-workspace').addEventListener('click', () => {
      const s = DevBridge.State.get();
      openWorkspacePage(s.auth.status === 'signed_out' ? 'login' : 'home');
    });

    document.getElementById('btn-create-project').addEventListener('click', () => {
      openWorkspacePage('create-project');
    });

    document.getElementById('btn-upgrade-premium').addEventListener('click', () => {
      openWorkspacePage('upgrade');
    });
  });
})(window);

