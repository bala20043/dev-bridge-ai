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

    const INTERACTIVE_KEY = 'devbridge_interactive_command_draft';
    const statusEl = document.getElementById('popup-interactive-status');
    const noteEl = document.getElementById('popup-interactive-note');
    const readInteractive = () => {
      try { return JSON.parse(global.localStorage.getItem(INTERACTIVE_KEY) || '{}'); }
      catch { return {}; }
    };
    const writeInteractive = (patch) => {
      const next = { ...readInteractive(), ...patch, updatedAt: new Date().toISOString() };
      try { global.localStorage.setItem(INTERACTIVE_KEY, JSON.stringify(next)); } catch {}
      renderInteractive(next);
    };
    const renderInteractive = (st) => {
      if (!statusEl) return;
      const label = st.label || 'IDE command';
      const variant = label === 'Command ready' ? 'success'
        : label === 'Draft paused' ? 'warning'
        : label === 'Draft cleared' ? 'neutral' : 'primary';
      applyBadge(statusEl, label, variant);
      if (noteEl && st.note) noteEl.textContent = st.note;
    };
    renderInteractive(readInteractive());

    const startBtn = document.getElementById('btn-start-dev-antigravity');
    if (startBtn) {
      startBtn.addEventListener('click', () => {
        const st = DevBridge.State.get();
        const active = st.projects.find((p) => p.id === st.activeProjectId && /^[a-zA-Z0-9._-]{1,128}$/.test(p.id));
        if (!active) {
          writeInteractive({ label: 'Waiting for Approval', note: 'Create or select an approved project first.' });
          return;
        }
        writeInteractive({
          label: 'Command ready',
          projectId: active.id,
          briefRevision: active.briefRevision || 1,
          note: 'Check the project ID and paste the copied command into Antigravity IDE chat.'
        });
      });
    }

    const copyBtn = document.getElementById('btn-copy-devbridge-run');
    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        const st = DevBridge.State.get();
        const active = st.projects.find((p) => p.id === st.activeProjectId && /^[a-zA-Z0-9._-]{1,128}$/.test(p.id));
        if (!active) {
          writeInteractive({label:'Select a project',note:'Choose the project to use in Antigravity IDE.'});
          return;
        }
        const cmd = `/devbridge-run ${active.id}`;
        try {
          await global.navigator.clipboard.writeText(cmd);
          if (noteEl) noteEl.textContent = `Copied: ${cmd}`;
        } catch {
          if (noteEl) noteEl.textContent = `Run in Antigravity IDE: ${cmd}`;
        }
      });
    }

    const pauseBtn = document.getElementById('btn-interactive-pause');
    if (pauseBtn) {
      pauseBtn.addEventListener('click', () => writeInteractive({ label: 'Draft paused', note: 'To pause an active run, use Stop in Antigravity IDE.' }));
    }
    const resumeBtn = document.getElementById('btn-interactive-resume');
    if (resumeBtn) {
      resumeBtn.addEventListener('click', () => writeInteractive({ label: 'Command ready', note: 'Copy the command and run it in Antigravity IDE to resume.' }));
    }
    const cancelBtn = document.getElementById('btn-interactive-cancel');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => writeInteractive({ label: 'Draft cleared', projectId: null, briefRevision: null, note: 'An active session continues until you stop it in Antigravity IDE.' }));
    }
  });
})(window);

