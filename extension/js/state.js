(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  let state = DevBridge.DemoData.createEmptyState();
  const listeners = new Set();

  function notify() {
    for (const listener of listeners) {
      try {
        listener(state);
      } catch (_err) {
        // Keep other listeners running
      }
    }
  }

  async function persist() {
    await DevBridge.Storage.set(DevBridge.Config.STORAGE_KEY, state);
  }

  DevBridge.State = {
    async init() {
      const saved = await DevBridge.Storage.get(DevBridge.Config.STORAGE_KEY);
      if (saved && typeof saved === 'object' && saved.schemaVersion === 1) {
        state = Object.assign(DevBridge.DemoData.createEmptyState(), saved);
      } else {
        state = DevBridge.DemoData.createEmptyState();
      }
      return state;
    },

    get() {
      return state;
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    async update(mutator) {
      const next = deepClone(state);
      mutator(next);
      state = next;
      await persist();
      notify();
      return state;
    },

    async resetDemoData() {
      const fresh = DevBridge.DemoData.createEmptyState();
      // Preserve preview login mode if currently inside workspace so user isn't kicked out unexpectedly unless requested
      fresh.auth = {
        status: state.auth.status,
        displayName: 'Preview User',
        email: 'preview-demo@devbridge.local',
        signedInAt: state.auth.signedInAt
      };
      state = fresh;
      await persist();
      notify();
      return state;
    },

    async loadSampleWorkspace() {
      const sample = DevBridge.DemoData.createSampleWorkspaceData();
      await this.update((draft) => {
        draft.auth.status = 'preview';
        draft.auth.signedInAt = draft.auth.signedInAt || new Date().toISOString();
        draft.plan = 'free';
        draft.lifetimeProjectsCreated = Math.max(draft.lifetimeProjectsCreated, sample.lifetimeProjectsCreated);
        draft.monthlyProjectsCreated = Math.max(draft.monthlyProjectsCreated || 0, sample.monthlyProjectsCreated);
        draft.tokens = sample.tokens;
        draft.activeProjectId = sample.activeProjectId;
        draft.projects = sample.projects;
        draft.tasks = sample.tasks;
        draft.activities = sample.activities;
        draft.reports = sample.reports;
        draft.memoryByProject = sample.memoryByProject;
        draft.approvals = sample.approvals;
        draft.tokenHistory = sample.tokenHistory;
      });
    }
  };
})(window);

