(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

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

    async updateTaskStatus(taskId, nextStatus) {
      const now = new Date().toISOString();
      await DevBridge.State.update((draft) => {
        const task = draft.tasks.find((t) => t.id === taskId);
        if (!task) return;
        task.status = nextStatus;
        if (nextStatus === 'Completed') {
          task.completedAt = now;
        }
        const prj = draft.projects.find((p) => p.id === task.projectId);
        if (prj) {
          const projectTasks = draft.tasks.filter((t) => t.projectId === prj.id);
          prj.totalTasks = projectTasks.length;
          prj.completedTasks = projectTasks.filter((t) => t.status === 'Completed').length;
          prj.progress = prj.totalTasks ? Math.round((prj.completedTasks / prj.totalTasks) * 100) : 0;
          prj.updatedAt = now;
        }
      });
    },

    async retryFailedTask(taskId) {
      const now = new Date().toISOString();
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
    }
  };
})(window);

