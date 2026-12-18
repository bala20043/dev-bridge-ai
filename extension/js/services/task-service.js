(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  function getSupabaseConfig() {
    return (DevBridge.Config && DevBridge.Config.SUPABASE) || null;
  }

  function isSignedIn() {
    const s = DevBridge.State.get();
    return Boolean(s && s.auth && s.auth.status === 'signed_in');
  }

  function mapUiTaskStatusToDb(uiStatus) {
    switch (String(uiStatus || '').trim()) {
      case 'Ready':
        return 'READY';
      case 'In Progress':
        return 'IN_PROGRESS';
      case 'Waiting for Review':
        return 'WAITING_FOR_REVIEW';
      case 'Completed':
        return 'COMPLETED';
      case 'Failed':
        return 'FAILED';
      case 'Blocked':
        return 'BLOCKED';
      case 'Cancelled':
        return 'CANCELLED';
      default:
        return String(uiStatus || '').toUpperCase();
    }
  }

  async function supabasePatchTask(taskId, expectedVersion, accessToken, userId, body) {
    const cfg = getSupabaseConfig();
    if (!cfg || !cfg.URL || !cfg.PUBLISHABLE_KEY) {
      return { ok: false, status: 500, data: { message: 'Supabase configuration missing.' } };
    }
    const versionFilter = typeof expectedVersion === 'number' ? `&version=eq.${expectedVersion}` : '';
    const res = await global.fetch(
      `${cfg.URL}/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(userId)}${versionFilter}`,
      {
        method: 'PATCH',
        headers: {
          apikey: cfg.PUBLISHABLE_KEY,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify(body)
      }
    );
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { message: text };
    }
    return { ok: res.ok, status: res.status, data };
  }

  DevBridge.TaskService = {
    getFilteredTasks(filters) {
      const s = DevBridge.State.get();
      const query = String(filters?.query || '').trim().toLowerCase();
      const status = filters?.status || 'ALL';
      const projectId = filters?.projectId || 'ALL';

      return s.tasks.filter((task) => {
        if (status !== 'ALL' && task.status !== status) return false;
        if (projectId !== 'ALL' && task.projectId !== projectId) return false;
        if (query) {
          const hay = `${task.id} ${task.title} ${task.description} ${task.assignedAi}`.toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      });
    },

    async syncTasksAndReports() {
      if (DevBridge.ProjectService && typeof DevBridge.ProjectService.syncFromSupabase === 'function') {
        return DevBridge.ProjectService.syncFromSupabase();
      }
      return { ok: false, code: 'PROJECT_SERVICE_UNAVAILABLE' };
    },

    async updateTaskStatus(taskId, nextStatus) {
      const now = new Date().toISOString();
      let nextVersion = null;

      if (isSignedIn()) {
        const s = DevBridge.State.get();
        const existing = s.tasks.find((t) => t.id === taskId);
        if (!existing) {
          return { ok: false, code: 'TASK_NOT_FOUND' };
        }
        const session = await DevBridge.AuthService.ensureValidSession();
        if (!session.ok) {
          return { ok: false, code: session.code || 'SESSION_EXPIRED' };
        }
        const dbStatus = mapUiTaskStatusToDb(nextStatus);
        const patchRes = await supabasePatchTask(
          taskId,
          existing.version,
          session.accessToken,
          session.userId,
          { status: dbStatus }
        );
        if (!patchRes.ok) {
          const msg = (patchRes.data && patchRes.data.message) || 'Invalid task state transition.';
          return { ok: false, code: 'INVALID_STATE_TRANSITION', message: msg };
        }
        const rows = Array.isArray(patchRes.data) ? patchRes.data : [];
        if (rows.length === 0) {
          await this.syncTasksAndReports();
          return { ok: false, code: 'CONFLICT_DETECTED', message: 'Task was updated elsewhere; synced latest state.' };
        }
        nextVersion = Number(rows[0].version || (existing.version || 1) + 1);
      }

      await DevBridge.State.update((draft) => {
        const task = draft.tasks.find((t) => t.id === taskId);
        if (!task) return;
        task.status = nextStatus;
        if (nextVersion !== null) {
          task.version = nextVersion;
        }
        if (nextStatus === 'Completed') {
          task.completedAt = now;
        }
        const prj = draft.projects.find((p) => p.id === task.projectId);
        if (prj) {
          const projectTasks = draft.tasks.filter((t) => t.projectId === prj.id);
          prj.totalTasks = projectTasks.length;
          prj.completedTasks = projectTasks.filter((t) => t.status === 'Completed').length;
          const rawTaskPct = prj.totalTasks ? Math.floor((prj.completedTasks / prj.totalTasks) * 100) : 0;
          prj.progress = prj.completedTasks < prj.totalTasks && rawTaskPct >= 100 ? 99 : rawTaskPct;
          prj.updatedAt = now;
        }
      });

      return { ok: true };
    },

    async retryFailedTask(taskId) {
      const now = new Date().toISOString();
      if (isSignedIn()) {
        const res = await this.updateTaskStatus(taskId, 'Ready');
        if (!res.ok) return res;
        await DevBridge.State.update((draft) => {
          const task = draft.tasks.find((t) => t.id === taskId);
          if (task) {
            task.testResult = 'Queued for retry in Supabase.';
          }
          draft.activities.unshift({
            id: `ACT-${Date.now()}`,
            projectId: task ? task.projectId : null,
            category: 'Task Retry',
            tone: 'info',
            actor: 'User',
            message: `Marked ${taskId} as Ready for retry.`,
            timestamp: now
          });
        });
        return { ok: true };
      }

      await DevBridge.State.update((draft) => {
        const task = draft.tasks.find((t) => t.id === taskId);
        if (!task) return;
        task.status = 'Ready';
        task.testResult = 'Queued for retry in Phase 1 UI preview (requires Phase 2 AI bridge to execute).';
        draft.activities.unshift({
          id: `ACT-${Date.now()}`,
          projectId: task.projectId,
          category: 'Task Retry',
          tone: 'info',
          actor: 'User (Demo)',
          message: `Marked ${task.id} ("${task.title}") as Ready for retry (demo UI state).`,
          timestamp: now
        });
      });
      return { ok: true };
    }
  };
})(window);
